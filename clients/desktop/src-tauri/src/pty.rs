// Local terminal lane (ADR-0190 D1·D2, #2772): the desktop app process opens
// the PTY, the app webview draws it. Six commands plus two channels:
//
//   pty_spawn   { program, cwd?, cols, rows } + onOutput + onExit -> id
//   pty_write   raw bytes (invoke body) + header `x-oort-pty-id`
//   pty_resize  { id, cols, rows }
//   pty_kill    { id }
//   pty_ack     { id, bytes }   output flow control (see `OUTPUT_HIGH_WATER`)
//   pty_in_front { id } -> bool  is a program in front of the shell (read only)
//
// Tauri runs a sync command on the thread that received the IPC request —
// on macOS the main (event loop) thread — and an async one on a worker pool,
// one task per call. So: everything that can block (openpty/fork) is async
// and never on the main thread (#2824 review H1); `pty_write`
// is sync, because input order is the order calls run in and only the main
// thread runs them in arrival order (#2824 R2) — it only enqueues.
//
// The boundary, in the order a request meets it:
//
// 1. **Who may call.** The build declares an app ACL manifest (`build.rs`), so
//    every app command is refused unless a capability grants it. The pty
//    grants live only in `capabilities/pty.json`: the `main` window, local
//    (bundled) origin, no `remote` URLs. A page the webview loaded from the
//    network, or an iframe on another origin, is refused by Tauri before any
//    code here runs. `shell_contract.rs` asks Tauri's resolver.
// 2. **What may run.** The webview names a program kind, never a path or an
//    argv: `shell` is the user's login shell (`$SHELL`, which must be listed
//    in /etc/shells) with `-l`; `harness` is one id from `HARNESSES`, resolved
//    to an absolute path HERE with `harness_path` (inherited PATH + fixed
//    install folders; no login shell is run to ask for its PATH, #2813). No extra arguments pass
//    through — in particular no permission-bypass flag (ADR-0190 D2).
//    `login` is one row of `LOGIN_COMMANDS` (ADR-0190 D3-f, #2816): the
//    official CLI's own sign-in command with its arguments fixed here. The
//    page names a harness and a method, never an argument.
// 3. **Where.** `cwd` must be absolute, free of `..`, and canonicalize to a
//    readable directory inside the user's home (`start_folder::check_folder`).
//    Validation happens before the command builder sees the path: portable-pty
//    silently falls back to $HOME for a cwd that is not a directory.
// 4. **With which environment.** The app's environment minus the account
//    variables ADR-0191 D2 names (`STRIPPED_ENV`), so a key the app inherited
//    does not decide which account a harness runs as. A login shell re-reads
//    the user's rc files, so what the user exports there still applies.
//
// Nothing else in the shell reaches this module: no event listener, no deep
// link, no discovery result and nothing from the server opens, writes or
// resizes a PTY. The one outside caller is `lib.rs`: the command table, and
// ending every session on app exit and when the main page (re)loads.
// `shell_contract.rs` pins that by source (ADR-0190 D1).
// Raw output stays on this machine; it is never sent to the server (D2). The
// reader hands it to the webview unchanged and, in a harness pane, to
// `program_status.rs`, which reads OSC 7501 reports and nothing else (#5579).
//
// Input is the person's: `pty_write`, from the webview. The one exception is
// `AutoReply` (ADR-0190 증보 2026-11-09, #5586): a harness pane answers its
// own program's `OSC 7501 ; ?` with `program_status::REPLY`, fixed bytes,
// through the same queue. No server, link, other pane or page asks for it.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, Weak};
use std::time::Duration;

use crate::harness_path;
use crate::harness_profile;
use crate::pane_signal::{self, PaneSignal, PaneSignalEvent};
use crate::program_status;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};

/// Harness CLIs a pane may start by id (ADR-0190 D3: the local PATH is the
/// source of truth, this list only bounds what may be asked for).
pub const HARNESSES: &[&str] = &["claude", "codex", "grok"];

/// Variables removed from every PTY's environment: the shared list in
/// `harness_path`, which the login-status probe (#2813) strips too.
pub use crate::harness_path::STRIPPED_ENV;

pub const MAX_SESSIONS: usize = 32;
pub const MAX_COLS: u16 = 1000;
pub const MAX_ROWS: u16 = 500;
/// One `pty_write` body. xterm sends keystrokes and pastes; a paste larger
/// than this is split by the web layer.
pub const MAX_WRITE_BYTES: usize = 1 << 20;
pub const ID_HEADER: &str = "x-oort-pty-id";
/// Keystrokes waiting for the child. A write that would push the queue past
/// this is refused whole ("busy") and nothing of it is sent: the web layer
/// retries or tells the user the terminal is not reading.
pub const MAX_QUEUED_WRITE_BYTES: usize = 4 << 20;
/// Output sent to the webview and not yet acknowledged with `pty_ack`. At
/// this mark the reader stops reading the PTY, so the kernel buffer fills and
/// the child blocks on its own writes — memory stays bounded however fast the
/// child prints.
pub const OUTPUT_HIGH_WATER: usize = 1 << 20;

const FALLBACK_LANG: &str = "en_US.UTF-8";
const READ_CHUNK: usize = 16 * 1024;
/// SIGHUP first, then SIGKILL for whatever is left of the process group.
const KILL_GRACE: Duration = Duration::from_millis(500);
/// After the child exits, how long to wait for the reader to drain before
/// reporting the exit anyway (a background job can hold the tty open).
const DRAIN_GRACE: Duration = Duration::from_secs(1);

// ---------------------------------------------------------------------------
// Request and validation (pure; the tests drive these directly)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Program {
    /// The user's login shell.
    Shell,
    /// One of `HARNESSES`, resolved on this machine. `profile` is a label
    /// (#3010, ADR-0191 D1): the account the person chose for new terminal
    /// sessions. The shell turns it into the profile folder exactly as for a
    /// sign-in (`harness_profile::existing_profile`). Absent = the CLI's own
    /// default location on this Mac.
    Harness {
        id: String,
        #[serde(default)]
        profile: Option<String>,
    },
    /// The official CLI's sign-in command: one row of `LOGIN_COMMANDS`.
    /// `profile` is a label (#2878): the shell turns it into the profile
    /// folder (`harness_profile::existing_profile`). Absent = the CLI's own
    /// default location on this Mac.
    Login {
        id: String,
        method: LoginMethod,
        #[serde(default)]
        profile: Option<String>,
    },
    /// The official CLI's sign-in for this Mac's 「원격 작업」 account (#3157,
    /// ADR-0191 D1 A lane): the same `LOGIN_COMMANDS` row, run with the folder
    /// workd keeps that account in. `profile` is only a label — the shell asks
    /// workd for the folder over the code-signed socket (`pty_spawn`) and
    /// believes only the path it computes itself; the webview cannot name one.
    RemoteLogin {
        id: String,
        method: LoginMethod,
        profile: String,
    },
    /// ADR-0190 D3-f A3a: the registration identity is the only input.
    #[cfg(target_os = "macos")]
    WorkHostCodexLogin { owner: crate::work_host::OwnerClaim },
    /// The official CLI's sign-out: one row of `harness_profile::LOGOUT_COMMANDS`
    /// (ADR-0190 D3-f A2·A5). With a `profile` label it signs out of that
    /// checked profile folder. Without one it is the same fixed row run in the
    /// CLI's own default location: the 「내 도구」 card's 「연결 끊기」
    /// (ADR-0198 D3, #3568). The argv is the same allowlisted row either way;
    /// the webview still names a harness id and a label, never a path or args.
    Logout {
        id: String,
        #[serde(default)]
        profile: Option<String>,
    },
}

/// How the CLI finishes its sign-in. `Browser` = the CLI opens the system
/// browser and waits for its own localhost callback; `Device` = a device code
/// the person types on the provider's page (Codex only).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LoginMethod {
    Browser,
    Device,
}

/// One allowlisted sign-in: harness id, method, fixed arguments.
#[derive(Debug, PartialEq, Eq)]
pub struct LoginCommand {
    pub id: &'static str,
    pub method: LoginMethod,
    pub args: &'static [&'static str],
}

/// The complete sign-in allowlist (ADR-0190 D3-f rows A1, A3, A4; checked
/// against `claude` 2.1.280 and `codex-cli` 0.156.1 `--help`). The program is
/// the id itself, resolved like any harness. No API-billing, SSO, e-mail,
/// key or token variant, and no config override: a login that takes a key or
/// token on stdin is not on this path. The CLI opens the browser, receives
/// the callback and keeps what it receives in its own store; this process
/// only moves the terminal's bytes to the page and never looks at them.
pub const LOGIN_COMMANDS: &[LoginCommand] = &[
    LoginCommand {
        id: "claude",
        method: LoginMethod::Browser,
        args: &["auth", "login", "--claudeai"],
    },
    LoginCommand {
        id: "codex",
        method: LoginMethod::Browser,
        args: &["login"],
    },
    LoginCommand {
        id: "codex",
        method: LoginMethod::Device,
        args: &["login", "--device-auth"],
    },
];

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpawnRequest {
    pub program: Program,
    /// Absolute folder inside the user's home. Absent = home.
    #[serde(default)]
    pub cwd: Option<String>,
    pub cols: u16,
    pub rows: u16,
}

/// What this machine looks like to the validator. Built once from the real
/// process in `HostFacts::current`, by hand in tests.
#[derive(Debug, Clone)]
pub struct HostFacts {
    /// Canonical home directory: the only allowed folder root.
    pub home: PathBuf,
    /// `$SHELL` as the app inherited it.
    pub shell: Option<PathBuf>,
    /// Lines of /etc/shells.
    pub allowed_shells: Vec<PathBuf>,
    /// The PATH a harness runs with (`harness_path::search_path`).
    pub path: OsString,
    /// The A-lane folder and variable a remote-account sign-in runs with
    /// (#3157), asked of workd by `pty_spawn` before planning. `None` for
    /// every other program.
    pub remote_profile: Option<(&'static str, PathBuf)>,
}

/// A validated spawn: an absolute program, its fixed argv, a checked folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnPlan {
    pub program: PathBuf,
    pub args: Vec<&'static str>,
    pub cwd: PathBuf,
    pub size: (u16, u16),
    /// PATH to set for the child; `None` keeps the inherited one (a login
    /// shell rebuilds its own).
    pub path: Option<OsString>,
    /// The harness whose status this pane takes (one of `HARNESSES`), or
    /// `None`. `Some` wires its status hooks (#2776: the three `OORT_PANE_*`
    /// variables and `pane_signal::harness_hook_args`) and reads its OSC 7501
    /// reports, which must name this harness in `app` when they name one at
    /// all (#5579, `program_status.rs`). Harness panes only: a shell or a
    /// sign-in has nothing to report.
    pub hooks: Option<&'static str>,
    /// A profile folder's variable (#2878): `CLAUDE_CONFIG_DIR` or
    /// `CODEX_HOME` → the folder `harness_profile` decided and checked.
    pub profile: Option<(&'static str, PathBuf)>,
}

pub fn plan_spawn(request: &SpawnRequest, host: &HostFacts) -> Result<SpawnPlan, String> {
    let size = check_size(request.cols, request.rows)?;
    let cwd = check_cwd(request.cwd.as_deref(), &host.home)?;
    match &request.program {
        #[cfg(target_os = "macos")]
        Program::WorkHostCodexLogin { .. } => Err("work_host_check_required".into()),
        Program::Shell => {
            let shell = check_shell(host)?;
            Ok(SpawnPlan {
                program: shell,
                args: vec!["-l"],
                cwd,
                size,
                path: None,
                hooks: None,
                profile: None,
            })
        }
        Program::Login {
            id,
            method,
            profile,
        } => {
            if request.cwd.is_some() {
                return Err("refused: a sign-in runs in the home folder".into());
            }
            let row = LOGIN_COMMANDS
                .iter()
                .find(|row| row.id == id.as_str() && row.method == *method)
                .ok_or_else(|| format!("refused: no {method:?} sign-in for {id:?}"))?;
            let profile = match profile {
                Some(label) => Some(profile_env(host, row.id, label)?),
                None => None,
            };
            let program = harness_path::find_on_path(row.id, &host.path)
                .ok_or_else(|| format!("refused: {id} is not installed on this machine"))?;
            Ok(SpawnPlan {
                program,
                args: row.args.to_vec(),
                cwd,
                size,
                path: Some(host.path.clone()),
                hooks: None,
                profile,
            })
        }
        Program::RemoteLogin { id, method, .. } => {
            if request.cwd.is_some() {
                return Err("refused: a sign-in runs in the home folder".into());
            }
            let row = LOGIN_COMMANDS
                .iter()
                .find(|row| row.id == id.as_str() && row.method == *method)
                .ok_or_else(|| format!("refused: no {method:?} sign-in for {id:?}"))?;
            // No folder from workd = no sign-in: never the CLI's own default
            // location (a silent sign-in to the wrong account).
            let profile = host
                .remote_profile
                .clone()
                .ok_or_else(|| "refused: no remote-work account folder".to_string())?;
            let program = harness_path::find_on_path(row.id, &host.path)
                .ok_or_else(|| format!("refused: {id} is not installed on this machine"))?;
            Ok(SpawnPlan {
                program,
                args: row.args.to_vec(),
                cwd,
                size,
                path: Some(host.path.clone()),
                hooks: None,
                profile: Some(profile),
            })
        }
        Program::Logout { id, profile } => {
            if request.cwd.is_some() {
                return Err("refused: a sign-out runs in the home folder".into());
            }
            let row = harness_profile::LOGOUT_COMMANDS
                .iter()
                .find(|row| row.id == id.as_str())
                .ok_or_else(|| format!("refused: no sign-out for {id:?}"))?;
            // Checked before PATH: a missing or tampered profile folder is
            // refused, never quietly replaced by the default sign-out.
            let profile = match profile {
                Some(label) => Some(profile_env(host, row.id, label)?),
                None => None,
            };
            let program = harness_path::find_on_path(row.id, &host.path)
                .ok_or_else(|| format!("refused: {id} is not installed on this machine"))?;
            Ok(SpawnPlan {
                program,
                args: row.args.to_vec(),
                cwd,
                size,
                path: Some(host.path.clone()),
                hooks: None,
                profile,
            })
        }
        Program::Harness { id, profile } => {
            if !HARNESSES.contains(&id.as_str()) {
                return Err(format!("refused: unknown harness {id:?}"));
            }
            // Checked before PATH: a missing or tampered profile folder is
            // refused, never quietly replaced by the default sign-in.
            let profile = match profile {
                Some(label) => Some(profile_env(host, id, label)?),
                None => None,
            };
            let program = harness_path::find_on_path(id, &host.path)
                .ok_or_else(|| format!("refused: {id} is not installed on this machine"))?;
            Ok(SpawnPlan {
                program,
                args: Vec::new(),
                cwd,
                size,
                path: Some(host.path.clone()),
                hooks: HARNESSES.iter().copied().find(|h| *h == id.as_str()),
                profile,
            })
        }
    }
}

/// A profile label → its checked folder and variable. The folder must exist
/// and pass `harness_profile::check_on_disk` (no symlink, under the root, not
/// a CLI's default folder).
fn profile_env(host: &HostFacts, id: &str, label: &str) -> Result<(&'static str, PathBuf), String> {
    let (dir, env) = harness_profile::existing_profile(&host.home, id, label)?;
    Ok((env, dir))
}

pub fn check_size(cols: u16, rows: u16) -> Result<(u16, u16), String> {
    if !(2..=MAX_COLS).contains(&cols) || !(1..=MAX_ROWS).contains(&rows) {
        return Err(format!("refused: size {cols}x{rows} out of range"));
    }
    Ok((cols, rows))
}

pub fn check_cwd(cwd: Option<&str>, home: &Path) -> Result<PathBuf, String> {
    let Some(raw) = cwd else {
        return Ok(home.to_path_buf());
    };
    // The one folder rule, shared with the new-session picker (#2775).
    crate::start_folder::check_folder(raw, home)
}

pub fn check_shell(host: &HostFacts) -> Result<PathBuf, String> {
    let shell = host
        .shell
        .as_ref()
        .ok_or_else(|| "refused: no login shell ($SHELL unset)".to_string())?;
    if !shell.is_absolute() || !host.allowed_shells.iter().any(|s| s == shell) {
        return Err(format!(
            "refused: {} is not listed in /etc/shells",
            shell.display()
        ));
    }
    Ok(shell.clone())
}

/// The command the PTY runs: the plan's program and argv, the environment
/// policy applied on top of `base` (the app's own environment in production).
pub fn build_command(
    plan: &SpawnPlan,
    base: impl IntoIterator<Item = (OsString, OsString)>,
) -> CommandBuilder {
    let mut cmd = CommandBuilder::new(&plan.program);
    cmd.args(&plan.args);
    cmd.cwd(&plan.cwd);
    // Start from exactly `base`, not from whatever portable-pty captured.
    cmd.env_clear();
    for (key, value) in base {
        cmd.env(key, value);
    }
    for key in STRIPPED_ENV {
        cmd.env_remove(key);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "oort");
    // A Finder-launched app has no locale; without one zsh treats 한글 as
    // raw bytes. Only fill the gap — never override the user's choice.
    if cmd.get_env("LANG").is_none() && cmd.get_env("LC_ALL").is_none() {
        cmd.env("LANG", FALLBACK_LANG);
    }
    if let Some(path) = &plan.path {
        cmd.env("PATH", path);
    }
    if let Some((key, dir)) = &plan.profile {
        cmd.env(key, dir);
    }
    cmd
}

/// A3a: the same helper and private work-host folder as `run`. Only the
/// helper may resolve the CLI and select its environment after validation.
#[cfg(target_os = "macos")]
fn work_host_codex_command(
    request: &SpawnRequest,
    sidecar: &Path,
    root: &Path,
) -> Result<(SpawnPlan, CommandBuilder), String> {
    if request.cwd.is_some() {
        return Err("work_host_cwd_refused".into());
    }
    let plan = SpawnPlan {
        program: sidecar.to_owned(),
        args: vec!["codex-login"],
        cwd: root.to_owned(),
        size: check_size(request.cols, request.rows)?,
        // The same folders `run` gets: the adapter is a node script, and node
        // is often installed somewhere else.
        path: Some(crate::harness_path::current_search_path()),
        hooks: None,
        profile: None,
    };
    let cmd = build_command(&plan, []);
    Ok((plan, cmd))
}

impl HostFacts {
    /// This machine, as `program` needs it. Runs nothing: a harness's PATH
    /// is the shared search path (inherited PATH + install folders, #2813).
    pub fn current(program: &Program) -> Result<Self, String> {
        // The same home `harness_profile` uses, so a profile folder is the
        // same string here and in the status probe.
        let home = harness_profile::current_home()?;
        let shell = std::env::var_os("SHELL").map(PathBuf::from);
        let allowed_shells = std::fs::read_to_string("/etc/shells")
            .unwrap_or_default()
            .lines()
            .map(str::trim)
            .filter(|l| l.starts_with('/'))
            .map(PathBuf::from)
            .collect();
        let mut facts = Self {
            home,
            shell,
            allowed_shells,
            path: OsString::new(),
            remote_profile: None,
        };
        if matches!(
            program,
            Program::Harness { .. }
                | Program::Login { .. }
                | Program::RemoteLogin { .. }
                | Program::Logout { .. }
        ) {
            facts.path =
                harness_path::search_path(Some(&facts.home), std::env::var_os("PATH").as_ref());
        }
        Ok(facts)
    }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyExit {
    pub id: u32,
    /// `None` when the process was ended by a signal.
    pub code: Option<u32>,
    pub signal: Option<String>,
}

/// Where a session's bytes and its exit go. The Tauri channels in production,
/// an in-memory recorder in tests.
pub trait PtySink: Send + Sync + 'static {
    fn output(&self, bytes: Vec<u8>);
    // wait() returned, but the reader is still draining. During this gap
    // neither running nor ended is a confirmed result for a remote stop.
    fn draining(&self) {}
    fn input(&self) {}
    fn exit(&self, exit: PtyExit);
    /// A harness hook's status signal for this session (#2776,
    /// `pane_signal.rs`). Never derived from output.
    fn signal(&self, _signal: PaneSignal) {}
    /// The pane program's own OSC 7501 report (#5579, `program_status.rs`):
    /// a signal, or `None` when it withdrew its report (`state=clear`).
    fn report(&self, _signal: Option<PaneSignal>) {}
}

/// Output credit: bytes handed to the sink and not yet acknowledged.
#[derive(Default)]
struct Flow {
    unacked: Mutex<usize>,
    wake: Condvar,
    closed: AtomicBool,
}

impl Flow {
    /// Block the reader (never a command) while the webview is behind.
    fn wait_for_credit(&self) {
        let mut unacked = self.unacked.lock().unwrap();
        while *unacked >= OUTPUT_HIGH_WATER && !self.closed.load(Ordering::Acquire) {
            unacked = self
                .wake
                .wait_timeout(unacked, Duration::from_millis(200))
                .unwrap()
                .0;
        }
    }
    fn sent(&self, n: usize) {
        *self.unacked.lock().unwrap() += n;
    }
    fn ack(&self, n: usize) {
        let mut unacked = self.unacked.lock().unwrap();
        *unacked = unacked.saturating_sub(n);
        self.wake.notify_all();
    }
    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.wake.notify_all();
    }
}

struct Session {
    master: Box<dyn MasterPty + Send>,
    /// Keystrokes go to the session's writer thread; a command only enqueues.
    /// Only the session keeps the sender (a send borrows it for a moment;
    /// `AutoReply` holds it weakly), so the writer thread ends with the
    /// session, as before #5586.
    input: Arc<mpsc::Sender<Vec<u8>>>,
    queued: Arc<AtomicUsize>,
    flow: Arc<Flow>,
    /// Session leader = session id (portable-pty calls setsid).
    pid: i32,
    /// The checked folder the session started in (`SpawnPlan::cwd`). The
    /// local git reads (ADR-0190 D3-c, #2855) run here and nowhere else: the
    /// webview names a pane, never a folder.
    folder: PathBuf,
    /// Where this session's hook signals go (#2776), and the token a hook
    /// line must carry to reach it. Empty token = no hooks wired.
    sink: Arc<dyn PtySink>,
    token: String,
}

#[derive(Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<u32, Session>>>,
    /// Sessions spawned or being spawned; reserved before spawning so two
    /// concurrent spawns cannot both pass the cap.
    live: Arc<AtomicUsize>,
    next_id: AtomicU32,
    /// The pane-signal socket, once it is listening (#2776). Harness panes
    /// spawned before that (or if binding failed) simply get no hooks.
    hook_socket: std::sync::OnceLock<PathBuf>,
}

impl PtyManager {
    pub fn spawn(
        &self,
        plan: &SpawnPlan,
        cmd: CommandBuilder,
        sink: Arc<dyn PtySink>,
    ) -> Result<u32, String> {
        if self.live.fetch_add(1, Ordering::AcqRel) >= MAX_SESSIONS {
            self.live.fetch_sub(1, Ordering::AcqRel);
            return Err(format!("refused: {MAX_SESSIONS} terminals already open"));
        }
        self.spawn_reserved(plan, cmd, sink).inspect_err(|_| {
            self.live.fetch_sub(1, Ordering::AcqRel);
        })
    }

    fn spawn_reserved(
        &self,
        plan: &SpawnPlan,
        cmd: CommandBuilder,
        sink: Arc<dyn PtySink>,
    ) -> Result<u32, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let mut cmd = cmd;
        let token = match (plan.hooks, self.hook_socket.get()) {
            (Some(_), Some(sock)) => {
                let token = pane_signal::new_token().map_err(|e| format!("token: {e}"))?;
                cmd.env(pane_signal::ENV_SOCK, sock);
                cmd.env(pane_signal::ENV_PANE, id.to_string());
                cmd.env(pane_signal::ENV_TOKEN, &token);
                token
            }
            _ => String::new(),
        };
        let pair = native_pty_system()
            .openpty(pty_size(plan.size))
            .map_err(|e| format!("openpty: {e}"))?;
        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("spawn: {e}"))?;
        // Only the child holds the slave now, so the reader sees EOF when the
        // child's session lets go of the terminal.
        drop(pair.slave);
        let pid = child.process_id().map(|p| p as i32).unwrap_or(-1);
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("reader: {e}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("writer: {e}"))?;

        let (input, keystrokes) = mpsc::channel::<Vec<u8>>();
        let input = Arc::new(input);
        let queued = Arc::new(AtomicUsize::new(0));
        let flow = Arc::new(Flow::default());

        {
            let queued = queued.clone();
            std::thread::Builder::new()
                .name(format!("pty-{id}-write"))
                .spawn(move || write_loop(writer, keystrokes, queued))
                .map_err(|e| format!("writer thread: {e}"))?;
        }
        let (drained_tx, drained_rx) = mpsc::channel::<()>();
        {
            let (flow, sink) = (flow.clone(), sink.clone());
            // A harness pane's program reports its status in band (#5579).
            // Only that harness's own reports count (`app`, design-review M1).
            // There, and only there, the pane answers the program's query
            // (#5586): a pane that does not read reports must not say it does.
            let harness = plan.hooks.map(str::as_bytes);
            let status = harness.map(|harness| {
                let reply = AutoReply::new(&input, &queued);
                (program_status::Scanner::for_harness(harness), reply)
            });
            std::thread::Builder::new()
                .name(format!("pty-{id}-read"))
                .spawn(move || read_loop(reader, sink, flow, status, drained_tx))
                .map_err(|e| format!("reader thread: {e}"))?;
        }
        self.sessions.lock().unwrap().insert(
            id,
            Session {
                master: pair.master,
                input,
                queued,
                flow: flow.clone(),
                pid,
                folder: plan.cwd.clone(),
                sink: sink.clone(),
                token,
            },
        );

        let sessions = self.sessions.clone();
        let live = self.live.clone();
        std::thread::Builder::new()
            .name(format!("pty-{id}-wait"))
            .spawn(move || {
                let status = child.wait();
                sink.draining();
                // The leader is gone; whatever it left in its session (a
                // job that ignores SIGHUP, a disowned background job) goes
                // too, or it would keep the terminal — and the reader — open
                // with no session left to reach it.
                end_session(pid);
                flow.close();
                let _ = drained_rx.recv_timeout(DRAIN_GRACE);
                sessions.lock().unwrap().remove(&id);
                live.fetch_sub(1, Ordering::AcqRel);
                let (code, signal) = match status {
                    Ok(s) => match s.signal() {
                        Some(sig) => (None, Some(sig.to_string())),
                        None => (Some(s.exit_code()), None),
                    },
                    Err(_) => (None, None),
                };
                sink.exit(PtyExit { id, code, signal });
            })
            .map_err(|e| format!("waiter thread: {e}"))?;
        Ok(id)
    }

    /// Queue keystrokes for the child. Never blocks: a child that is not
    /// reading fills the queue and further writes are refused whole.
    pub fn write(&self, id: u32, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > MAX_WRITE_BYTES {
            return Err("refused: write too large".into());
        }
        let (input, queued, sink) = self
            .sessions
            .lock()
            .unwrap()
            .get(&id)
            .map(|s| (s.input.clone(), s.queued.clone(), s.sink.clone()))
            .ok_or_else(|| unknown(id))?;
        let before = queued.fetch_add(bytes.len(), Ordering::AcqRel);
        if before + bytes.len() > MAX_QUEUED_WRITE_BYTES {
            queued.fetch_sub(bytes.len(), Ordering::AcqRel);
            return Err("busy: the terminal is not reading its input".into());
        }
        input.send(bytes.to_vec()).map_err(|_| {
            queued.fetch_sub(bytes.len(), Ordering::AcqRel);
            unknown(id)
        })?;
        if !bytes.is_empty() {
            sink.input();
        }
        Ok(())
    }

    /// The folder session `id` started in, if it is still open. Read-only:
    /// the only thing `git_read.rs` may ask of a session (#2855).
    pub fn folder_of(&self, id: u32) -> Option<PathBuf> {
        self.sessions
            .lock()
            .ok()?
            .get(&id)
            .map(|s| s.folder.clone())
    }

    /// Is something other than the shell in front of session `id`'s terminal
    /// (#8126)? The page asks before it ends a session: an idle shell closes at
    /// once, a running command is asked about first. Read-only — one
    /// `tcgetpgrp`, and no word about what the program is. The process the
    /// session started leads it, so an idle shell is in front as itself. A
    /// terminal that cannot be read is an error, and the page then asks.
    pub fn in_front(&self, id: u32) -> Result<bool, String> {
        let sessions = self.sessions.lock().unwrap();
        let session = sessions.get(&id).ok_or_else(|| unknown(id))?;
        #[cfg(unix)]
        if let Some(group) = session.master.process_group_leader() {
            return Ok(group != session.pid);
        }
        Err("the terminal did not say".to_string())
    }

    /// Start handing harness panes the hook environment (#2776).
    pub fn set_hook_socket(&self, path: PathBuf) {
        let _ = self.hook_socket.set(path);
    }

    pub fn hook_socket(&self) -> Option<&Path> {
        self.hook_socket.get().map(PathBuf::as_path)
    }

    /// A hook line reached the socket: hand its signal to session `id` if the
    /// token is the one that session was spawned with. Anything else is
    /// dropped without a word — the hook client exits 0 either way.
    pub fn deliver_signal(&self, id: u32, token: &str, signal: PaneSignal) -> bool {
        let sink = {
            let sessions = self.sessions.lock().unwrap();
            match sessions.get(&id) {
                Some(s) if !s.token.is_empty() && tokens_match(&s.token, token) => s.sink.clone(),
                _ => return false,
            }
        };
        sink.signal(signal);
        true
    }

    /// The webview drew `bytes` more of this session's output.
    pub fn ack(&self, id: u32, bytes: usize) -> Result<(), String> {
        let flow = self
            .sessions
            .lock()
            .unwrap()
            .get(&id)
            .map(|s| s.flow.clone())
            .ok_or_else(|| unknown(id))?;
        flow.ack(bytes);
        Ok(())
    }

    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<(), String> {
        let size = check_size(cols, rows)?;
        let sessions = self.sessions.lock().unwrap();
        let session = sessions.get(&id).ok_or_else(|| unknown(id))?;
        session
            .master
            .resize(pty_size(size))
            .map_err(|e| format!("resize: {e}"))
    }

    /// Hang up every process in the session — the shell and each job's
    /// process group — then SIGKILL what ignored that. The exit arrives on
    /// the session's exit channel.
    pub fn kill(&self, id: u32) -> Result<(), String> {
        let pid = self
            .sessions
            .lock()
            .unwrap()
            .get(&id)
            .map(|s| s.pid)
            .ok_or_else(|| unknown(id))?;
        signal_session(pid, SIG_HUP);
        std::thread::spawn(move || {
            std::thread::sleep(KILL_GRACE);
            // Re-enumerated by session id: a pid reused since is not in it.
            signal_session(pid, SIG_KILL);
        });
        Ok(())
    }

    /// App exit and page reload: every session goes, synchronously.
    pub fn kill_all(&self) {
        let pids: Vec<i32> = self
            .sessions
            .lock()
            .map(|s| s.values().map(|s| s.pid).collect())
            .unwrap_or_default();
        if pids.is_empty() {
            return;
        }
        pids.iter().for_each(|&pid| signal_session(pid, SIG_HUP));
        std::thread::sleep(Duration::from_millis(150));
        pids.iter().for_each(|&pid| signal_session(pid, SIG_KILL));
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.sessions.lock().map(|s| s.len()).unwrap_or(0)
    }
}

impl Drop for PtyManager {
    fn drop(&mut self) {
        self.kill_all();
    }
}

fn write_loop(
    mut writer: Box<dyn Write + Send>,
    keystrokes: mpsc::Receiver<Vec<u8>>,
    queued: Arc<AtomicUsize>,
) {
    let mut broken = false;
    // Ends when the session (the only sender) is dropped.
    for chunk in keystrokes {
        if !broken {
            broken = writer
                .write_all(&chunk)
                .and_then(|_| writer.flush())
                .is_err();
        }
        queued.fetch_sub(chunk.len(), Ordering::AcqRel);
    }
}

/// The one PTY write that is not the person's (ADR-0190 증보 2026-11-09,
/// #5586): `program_status::REPLY`, the fixed answer to the pane program's
/// own `OSC 7501 ; ?`. It joins the person's keystrokes in the session's
/// queue, so the writer thread stays the only thing that writes and order is
/// queue order. It never passes through the page, so nothing there counts it
/// as the person's input (「응답 필요」 stays, no 「사람이 푼」 mark).
struct AutoReply {
    /// Weak: once the session is gone the reply has nowhere to go.
    input: Weak<mpsc::Sender<Vec<u8>>>,
    queued: Arc<AtomicUsize>,
}

impl AutoReply {
    fn new(input: &Arc<mpsc::Sender<Vec<u8>>>, queued: &Arc<AtomicUsize>) -> Self {
        Self {
            input: Arc::downgrade(input),
            queued: queued.clone(),
        }
    }

    /// Queue the reply under `PtyManager::write`'s bound. A child that is not
    /// reading its input gets none, which it reads as "unsupported".
    fn send(&self) {
        let Some(input) = self.input.upgrade() else {
            return;
        };
        let len = program_status::REPLY.len();
        let before = self.queued.fetch_add(len, Ordering::AcqRel);
        if before + len > MAX_QUEUED_WRITE_BYTES
            || input.send(program_status::REPLY.to_vec()).is_err()
        {
            self.queued.fetch_sub(len, Ordering::AcqRel);
        }
    }
}

/// The bytes go to the webview unchanged. A harness pane's bytes also go
/// through its `program_status::Scanner`, whose closed reports are the only
/// thing this loop derives from output (ADR-0190 D4-b, #5579), and whose
/// queries it answers (#5586).
///
/// A query is answered **before** the page gets the bytes: a program asks
/// `OSC 7501 ; ?` and then DA1 (`CSI c`), and takes DA1's answer (xterm's,
/// through the page and `pty_write`) arriving first as "unsupported" (spec
/// revision 0.4, Feature detection; Claude Code's probe). Queued first, the
/// reply reaches the child first.
fn read_loop(
    mut reader: Box<dyn Read + Send>,
    sink: Arc<dyn PtySink>,
    flow: Arc<Flow>,
    mut status: Option<(program_status::Scanner, AutoReply)>,
    drained: mpsc::Sender<()>,
) {
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        flow.wait_for_credit();
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                flow.sent(n);
                let mut reports = Vec::new();
                if let Some((scanner, reply)) = status.as_mut() {
                    for seen in scanner.feed(&buf[..n]) {
                        match seen {
                            program_status::Seen::Query => reply.send(),
                            program_status::Seen::Report(report) => reports.push(report),
                        }
                    }
                }
                sink.output(buf[..n].to_vec());
                for report in reports {
                    sink.report(program_status::signal_for(report));
                }
            }
        }
    }
    let _ = drained.send(());
}

/// Compare without stopping at the first different byte.
fn tokens_match(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

fn pty_size((cols, rows): (u16, u16)) -> PtySize {
    PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn unknown(id: u32) -> String {
    format!("no terminal {id}")
}

#[cfg(unix)]
const SIG_HUP: i32 = libc::SIGHUP;
#[cfg(unix)]
const SIG_KILL: i32 = libc::SIGKILL;
#[cfg(not(unix))]
const SIG_HUP: i32 = 1;
#[cfg(not(unix))]
const SIG_KILL: i32 = 9;

/// The leader's exit: hang up what is left of its session, SIGKILL the rest.
fn end_session(sid: i32) {
    if session_members(sid).is_empty() {
        return;
    }
    signal_session(sid, SIG_HUP);
    let deadline = std::time::Instant::now() + KILL_GRACE;
    while std::time::Instant::now() < deadline && !session_members(sid).is_empty() {
        std::thread::sleep(Duration::from_millis(25));
    }
    signal_session(sid, SIG_KILL);
}

/// Signal every process whose session id is `sid`. An interactive login shell
/// runs each job in its own process group (job control), so signalling only
/// the leader's group would miss them (#2824 review M1).
#[cfg(unix)]
fn signal_session(sid: i32, signal: i32) {
    if sid <= 0 {
        return;
    }
    // Twice: a member may fork between the listing and the signal. Only
    // members are signalled — never a bare group id, which may have been
    // reused once the session is gone (#2824 review L2).
    for _ in 0..2 {
        for pid in session_members(sid) {
            unsafe {
                libc::kill(pid, signal);
            }
        }
    }
}

/// Live pids in session `sid`.
#[cfg(target_os = "macos")]
fn session_members(sid: i32) -> Vec<i32> {
    if sid <= 0 {
        return Vec::new();
    }
    let mut pids = vec![0i32; 8192];
    let bytes = (pids.len() * std::mem::size_of::<i32>()) as libc::c_int;
    let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    if n <= 0 {
        return vec![sid];
    }
    pids.truncate(n as usize);
    pids.into_iter()
        .filter(|&pid| pid > 0 && unsafe { libc::getsid(pid) } == sid)
        .collect()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn session_members(sid: i32) -> Vec<i32> {
    if sid <= 0 {
        return Vec::new();
    }
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return vec![sid];
    };
    dir.filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok())
        .filter(|&pid| unsafe { libc::getsid(pid) } == sid)
        .collect()
}

// The terminal lane ships on macOS (ADR-0190 D1). Elsewhere the commands
// exist but a session cannot be signalled by id; dropping the master still
// hangs the console up.
#[cfg(not(unix))]
fn signal_session(_sid: i32, _signal: i32) {}
#[cfg(not(unix))]
fn session_members(_sid: i32) -> Vec<i32> {
    Vec::new()
}

// ---------------------------------------------------------------------------
// Tauri commands — all async, see the module header
// ---------------------------------------------------------------------------

use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::State;

#[derive(Default)]
pub struct PtyState(pub Arc<PtyManager>);

struct ChannelSink {
    #[cfg(target_os = "macos")]
    life: Option<Arc<crate::work_host::panes::Life>>,
    output: Channel<InvokeResponseBody>,
    exit: Channel<PtyExit>,
    signal: Channel<PaneSignalEvent>,
}

impl PtySink for ChannelSink {
    fn input(&self) {
        #[cfg(target_os = "macos")]
        if let Some(life) = &self.life {
            life.input();
        }
    }
    fn output(&self, bytes: Vec<u8>) {
        // Bounded by `OUTPUT_HIGH_WATER`: the reader stops until the page
        // acknowledges, so Tauri's channel queue cannot grow without limit.
        let _ = self.output.send(InvokeResponseBody::Raw(bytes));
    }
    fn draining(&self) {
        #[cfg(target_os = "macos")]
        if let Some(life) = &self.life {
            life.draining();
        }
    }
    fn exit(&self, exit: PtyExit) {
        #[cfg(target_os = "macos")]
        if let Some(life) = &self.life {
            life.exit(exit.code.is_some() || exit.signal.is_some());
        }
        let _ = self.exit.send(exit);
    }
    fn signal(&self, signal: PaneSignal) {
        #[cfg(target_os = "macos")]
        if let Some(life) = &self.life {
            life.signal(Some(signal), false);
        }
        let _ = self.signal.send(PaneSignalEvent::hook(signal));
    }
    fn report(&self, signal: Option<PaneSignal>) {
        #[cfg(target_os = "macos")]
        if let Some(life) = &self.life {
            life.signal(signal, true);
        }
        let _ = self.signal.send(PaneSignalEvent::report(signal));
    }
}

#[cfg(target_os = "macos")]
fn personal_tool(program: &Program) -> Option<&'static str> {
    match program {
        Program::Shell => Some("shell"),
        Program::Harness { id, .. } => Some(match id.as_str() {
            "claude" => "claude_code",
            "codex" => "codex",
            _ => "shell",
        }),
        Program::Login { .. }
        | Program::RemoteLogin { .. }
        | Program::Logout { .. }
        | Program::WorkHostCodexLogin { .. } => None,
    }
}

/// Open one PTY. Output arrives on `on_output` as raw bytes (`ArrayBuffer`)
/// and must be acknowledged with `pty_ack`; the exit arrives once on
/// `on_exit`; a harness pane's status signals arrive on `on_signal`, each
/// saying whether a hook or the program's OSC 7501 report sent it.
#[tauri::command]
pub async fn pty_spawn(
    app: tauri::AppHandle,
    state: State<'_, PtyState>,
    request: SpawnRequest,
    on_output: Channel<InvokeResponseBody>,
    on_exit: Channel<PtyExit>,
    on_signal: Channel<PaneSignalEvent>,
) -> Result<u32, String> {
    let manager = state.0.clone();
    // openpty/fork block; keep them off the async workers as well as off the
    // main thread.
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let tool = personal_tool(&request.program);
        #[cfg(target_os = "macos")]
        let life = tool.map(|_| Arc::new(crate::work_host::panes::Life::default()));
        let sink = Arc::new(ChannelSink {
            #[cfg(target_os = "macos")]
            life: life.clone(),
            output: on_output,
            exit: on_exit,
            signal: on_signal,
        });
        #[cfg(target_os = "macos")]
        if let Program::WorkHostCodexLogin { owner } = &request.program {
            use tauri::Manager as _;
            let state = app.state::<crate::work_host::WorkHostState>();
            let service =
                crate::work_host::service(&app, &state).map_err(|_| "work_host_unavailable")?;
            return service.with_codex_login(owner, |sidecar, root| {
                let (plan, cmd) = work_host_codex_command(&request, sidecar, root)?;
                manager
                    .spawn(&plan, cmd, sink)
                    .map_err(|_| "login_unavailable".into())
            });
        }
        let mut host = HostFacts::current(&request.program)?;
        // A remote-account sign-in runs in the folder workd keeps it in: the
        // shell asks (code-signed socket), the webview only names the label.
        if let Program::RemoteLogin { id, profile, .. } = &request.program {
            host.remote_profile =
                Some(crate::work_host::remote_profile_for_pty(&app, id, profile)?);
        }
        let plan = plan_spawn(&request, &host)?;
        let mut cmd = build_command(&plan, std::env::vars_os());
        // The hook wiring is the only argv a harness gets, and it is fixed
        // here: this binary's own path and a closed event list (#2776).
        if let (Program::Harness { id, .. }, Some(_)) = (&request.program, plan.hooks) {
            if manager.hook_socket().is_some() {
                if let Some(args) = std::env::current_exe()
                    .ok()
                    .and_then(|exe| pane_signal::harness_hook_args(id, &exe))
                {
                    cmd.args(&args);
                }
            }
        }
        let id = manager.spawn(&plan, cmd, sink)?;
        #[cfg(target_os = "macos")]
        if let (Some(tool), Some(life)) = (tool, life) {
            use tauri::Manager;
            let weak = Arc::downgrade(&manager);
            app.state::<crate::work_host::WorkHostState>().panes.attach(
                id,
                tool,
                life,
                move || weak.upgrade().is_some_and(|m| m.kill(id).is_ok()),
            );
        }
        Ok(id)
    })
    .await
    .map_err(|e| format!("spawn did not run: {e}"))?
}

/// Keystrokes and pastes: raw bytes in the invoke body, the session id in
/// `x-oort-pty-id`. Raw bodies need the `ipc:` transport the CSP keeps open.
/// Queued, never written inline; `busy` when the child is not reading.
///
/// **Deliberately sync** (#2824 R2): an async command is spawned per call on
/// a multi-thread runtime, so two keystrokes can be enqueued in the wrong
/// order — measured 1,2xx adjacent swaps and a lost tail in 3,000 unawaited
/// writes. Sync commands run in IPC arrival order on the main thread, which
/// is safe here because `PtyManager::write` only enqueues (a short map lock,
/// one copy of at most 1 MiB, a channel send) and never touches the PTY.
#[tauri::command]
pub fn pty_write(state: State<'_, PtyState>, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("refused: expected raw bytes".to_string());
    };
    let id = request
        .headers()
        .get(ID_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u32>().ok())
        .ok_or_else(|| format!("refused: missing {ID_HEADER}"))?;
    state.0.write(id, bytes)
}

#[tauri::command]
pub async fn pty_resize(
    state: State<'_, PtyState>,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state.0.resize(id, cols, rows)
}

#[tauri::command]
pub async fn pty_kill(state: State<'_, PtyState>, id: u32) -> Result<(), String> {
    state.0.kill(id)
}

/// The page drew `bytes` more of session `id`'s output.
#[tauri::command]
pub async fn pty_ack(state: State<'_, PtyState>, id: u32, bytes: u32) -> Result<(), String> {
    state.0.ack(id, bytes as usize)
}

/// Is a program running in front of session `id`'s shell? See `PtyManager::in_front`.
#[tauri::command]
pub async fn pty_in_front(state: State<'_, PtyState>, id: u32) -> Result<bool, String> {
    state.0.in_front(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn home() -> PathBuf {
        PathBuf::from(std::env::var_os("HOME").unwrap())
            .canonicalize()
            .unwrap()
    }

    fn host(path: OsString) -> HostFacts {
        HostFacts {
            home: home(),
            shell: Some("/bin/zsh".into()),
            allowed_shells: vec!["/bin/sh".into(), "/bin/zsh".into()],
            path,
            remote_profile: None,
        }
    }

    fn shell_request(cwd: Option<&str>) -> SpawnRequest {
        SpawnRequest {
            program: Program::Shell,
            cwd: cwd.map(str::to_string),
            cols: 80,
            rows: 24,
        }
    }

    fn harness_request(id: &str) -> SpawnRequest {
        SpawnRequest {
            program: Program::Harness {
                id: id.into(),
                profile: None,
            },
            cwd: None,
            cols: 80,
            rows: 24,
        }
    }

    /// A folder on PATH holding a fake `claude` and a fake `sh-like` binary.
    fn fake_bin() -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("oort-pty-bin-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["claude", "bash-evil"] {
            let file = dir.join(name);
            std::fs::write(&file, "#!/bin/sh\necho fake\n").unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        dir
    }

    // --- the request shape -------------------------------------------------

    #[test]
    fn the_request_carries_no_path_and_no_argv() {
        let ok: SpawnRequest = serde_json::from_str(
            r#"{"program":{"kind":"harness","id":"claude"},"cols":80,"rows":24}"#,
        )
        .unwrap();
        assert_eq!(
            ok.program,
            Program::Harness {
                id: "claude".into(),
                profile: None,
            }
        );
        for extra in [
            r#"{"program":{"kind":"shell"},"cols":80,"rows":24,"args":["-c","id"]}"#,
            r#"{"program":{"kind":"shell"},"cols":80,"rows":24,"env":{"A":"1"}}"#,
            r#"{"program":{"kind":"harness","id":"claude","args":["--dangerously-skip-permissions"]},"cols":80,"rows":24}"#,
            r#"{"program":{"kind":"harness","id":"claude","path":"/bin/sh"},"cols":80,"rows":24}"#,
            r#"{"program":{"kind":"exec","path":"/bin/sh"},"cols":80,"rows":24}"#,
        ] {
            assert!(
                serde_json::from_str::<SpawnRequest>(extra).is_err(),
                "accepted {extra}"
            );
        }
    }

    // --- program -----------------------------------------------------------

    #[test]
    fn a_harness_is_one_allowlisted_id_resolved_here() {
        let bin = fake_bin();
        let host = host(bin.clone().into_os_string());
        let plan = plan_spawn(&harness_request("claude"), &host).unwrap();
        assert_eq!(plan.program, bin.join("claude"));
        assert!(plan.args.is_empty(), "no argv passthrough: {:?}", plan.args);
        assert_eq!(plan.path.as_deref(), Some(host.path.as_os_str()));
        // On PATH but not on the list; a path; a traversal; a list entry that
        // is not installed.
        for id in ["bash-evil", "/bin/sh", "../claude", "claude ", "codex"] {
            let err = plan_spawn(&harness_request(id), &host).unwrap_err();
            assert!(err.starts_with("refused"), "{id}: {err}");
        }
    }

    #[test]
    fn the_shell_is_the_login_shell_listed_in_etc_shells() {
        let host = host(OsString::new());
        let plan = plan_spawn(&shell_request(None), &host).unwrap();
        assert_eq!(plan.program, PathBuf::from("/bin/zsh"));
        assert_eq!(plan.args, ["-l"]);
        assert_eq!(plan.cwd, home());

        for shell in [Some("/tmp/zsh"), Some("zsh"), None] {
            let mut h = host.clone();
            h.shell = shell.map(PathBuf::from);
            let err = plan_spawn(&shell_request(None), &h).unwrap_err();
            assert!(err.starts_with("refused"), "{shell:?}: {err}");
        }
    }

    #[test]
    fn a_harness_path_is_the_shared_search_path_and_runs_nothing() {
        // No login-shell probe any more (#2813): building the PATH executes
        // nothing, so a hostile `$SHELL` has nothing to be run by.
        let production = include_str!("pty.rs")
            .split("#[cfg(test)]\nmod tests")
            .next()
            .unwrap();
        for needle in ["std::process::Command", "Command::new(", "\"-c\""] {
            assert!(!production.contains(needle), "pty.rs has {needle}");
        }
        let facts = HostFacts::current(&Program::Harness {
            id: "claude".into(),
            profile: None,
        })
        .unwrap();
        assert_eq!(
            facts.path,
            crate::harness_path::search_path(Some(&facts.home), std::env::var_os("PATH").as_ref())
        );
    }

    // --- folder --------------------------------------------------------------

    #[test]
    fn the_folder_must_be_a_real_directory_inside_home() {
        let host = host(OsString::new());
        let home = home();
        let inside = home.to_string_lossy().into_owned();
        assert_eq!(
            plan_spawn(&shell_request(Some(&inside)), &host)
                .unwrap()
                .cwd,
            home
        );

        let escape = format!("{inside}/..");
        let missing = format!("{inside}/oort-pty-does-not-exist-{}", std::process::id());
        let file = std::env::current_exe().unwrap();
        let file = file.to_string_lossy().into_owned();
        // /tmp is /private/tmp on macOS: outside home after canonicalization.
        for cwd in [
            "relative/dir",
            "/",
            "/tmp",
            "/etc",
            &escape,
            &missing,
            &file,
        ] {
            let err = plan_spawn(&shell_request(Some(cwd)), &host).unwrap_err();
            assert!(err.starts_with("refused"), "{cwd}: {err}");
        }
    }

    #[test]
    fn the_size_is_bounded() {
        let host = host(OsString::new());
        for (cols, rows) in [
            (0, 24),
            (1, 24),
            (80, 0),
            (MAX_COLS + 1, 24),
            (80, MAX_ROWS + 1),
        ] {
            let mut r = shell_request(None);
            r.cols = cols;
            r.rows = rows;
            assert!(plan_spawn(&r, &host).is_err(), "{cols}x{rows}");
        }
        assert!(check_size(MAX_COLS, MAX_ROWS).is_ok());
    }

    // --- environment ---------------------------------------------------------

    fn env_of(cmd: &CommandBuilder) -> HashMap<String, String> {
        cmd.iter_full_env_as_str()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn base(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).into(), (*v).into()))
            .collect()
    }

    #[test]
    fn account_variables_are_removed_and_the_rest_is_kept() {
        let plan = plan_spawn(&shell_request(None), &host(OsString::new())).unwrap();
        let mut pairs = vec![
            ("HOME", "/Users/x"),
            ("EDITOR", "vim"),
            ("LANG", "ko_KR.UTF-8"),
        ];
        pairs.extend(STRIPPED_ENV.iter().map(|k| (*k, "sk-sentinel")));
        let env = env_of(&build_command(&plan, base(&pairs)));
        for key in STRIPPED_ENV {
            assert!(!env.contains_key(*key), "{key} leaked: {env:?}");
        }
        assert!(!env.values().any(|v| v == "sk-sentinel"));
        assert_eq!(env["EDITOR"], "vim");
        assert_eq!(env["LANG"], "ko_KR.UTF-8", "the user's locale wins");
        assert_eq!(env["TERM"], "xterm-256color");
        // ADR-0191 D2's four lead the list; the rest came from the #2824
        // review. A shorter list is a regression.
        assert_eq!(
            STRIPPED_ENV[..4],
            [
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "CLAUDE_CODE_OAUTH_TOKEN",
                "OPENAI_API_KEY"
            ]
        );
        for key in [
            "XAI_API_KEY",
            "GROK_API_KEY",
            "CODEX_API_KEY",
            "ANTHROPIC_BASE_URL",
            "CLAUDECODE",
            // #2878 security review H-1: keychain/profile redirects.
            "CLAUDE_SECURESTORAGE_CONFIG_DIR",
            "ANTHROPIC_CONFIG_DIR",
            "ANTHROPIC_PROFILE",
        ] {
            assert!(STRIPPED_ENV.contains(&key), "{key}");
        }
        assert_eq!(STRIPPED_ENV.len(), 22);
    }

    #[test]
    fn a_missing_locale_becomes_utf8_and_a_harness_gets_the_login_path() {
        let bin = fake_bin();
        let host = host(bin.clone().into_os_string());
        let plan = plan_spawn(&harness_request("claude"), &host).unwrap();
        let env = env_of(&build_command(&plan, base(&[("PATH", "/usr/bin")])));
        assert_eq!(env["LANG"], FALLBACK_LANG);
        assert_eq!(env["PATH"], bin.to_string_lossy());

        let env = env_of(&build_command(&plan, base(&[("LC_ALL", "C.UTF-8")])));
        assert!(!env.contains_key("LANG"), "LC_ALL already decides: {env:?}");
    }

    // --- sessions (real PTYs) ------------------------------------------------

    #[derive(Default)]
    struct Recorder {
        bytes: Mutex<Vec<u8>>,
        exit: Mutex<Option<PtyExit>>,
        signals: Mutex<Vec<PaneSignal>>,
        reports: Mutex<Vec<Option<PaneSignal>>>,
    }

    impl PtySink for Recorder {
        fn output(&self, bytes: Vec<u8>) {
            self.bytes.lock().unwrap().extend(bytes);
        }
        fn exit(&self, exit: PtyExit) {
            *self.exit.lock().unwrap() = Some(exit);
        }
        fn signal(&self, signal: PaneSignal) {
            self.signals.lock().unwrap().push(signal);
        }
        fn report(&self, signal: Option<PaneSignal>) {
            self.reports.lock().unwrap().push(signal);
        }
    }

    impl Recorder {
        fn text(&self) -> String {
            String::from_utf8_lossy(&self.bytes.lock().unwrap()).into_owned()
        }
        fn wait_for(&self, needle: &str, timeout: Duration) {
            let start = Instant::now();
            while !self.text().contains(needle) {
                assert!(
                    start.elapsed() < timeout,
                    "no {needle:?} within {timeout:?}; output: {:?}",
                    self.text()
                );
                std::thread::sleep(Duration::from_millis(25));
            }
        }
        fn wait_exit(&self, timeout: Duration) -> PtyExit {
            let start = Instant::now();
            loop {
                if let Some(exit) = self.exit.lock().unwrap().clone() {
                    return exit;
                }
                assert!(start.elapsed() < timeout, "no exit within {timeout:?}");
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }

    fn alive(pid: i32) -> bool {
        unsafe { libc::kill(pid, 0) == 0 }
    }

    fn wait_dead(pid: i32, timeout: Duration) {
        let start = Instant::now();
        while alive(pid) {
            assert!(start.elapsed() < timeout, "pid {pid} still alive");
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    const SLOW: Duration = Duration::from_secs(20);

    /// spawn → 한글 echo → resize → kill, through the user's real login shell.
    #[test]
    fn a_login_shell_round_trips_hangul_resizes_and_dies_on_kill() {
        let host = HostFacts::current(&Program::Shell).unwrap();
        let plan = plan_spawn(&shell_request(None), &host).unwrap();
        let cmd = build_command(&plan, std::env::vars_os());
        let manager = PtyManager::default();
        let sink = Arc::new(Recorder::default());
        let id = manager.spawn(&plan, cmd, sink.clone()).unwrap();
        let pid = manager.sessions.lock().unwrap()[&id].pid;
        assert!(alive(pid));

        // The typed line is echoed back, so look for what only the shell's
        // arithmetic can produce.
        manager
            .write(id, "echo 한글-$((40+2))\r".as_bytes())
            .unwrap();
        sink.wait_for("한글-42", SLOW);

        manager.resize(id, 100, 40).unwrap();
        manager.write(id, b"stty size\r").unwrap();
        sink.wait_for("40 100", SLOW);
        assert!(manager.resize(id, 0, 0).is_err());

        manager.kill(id).unwrap();
        let exit = sink.wait_exit(SLOW);
        assert_eq!(exit.id, id);
        assert!(exit.code != Some(0) || exit.signal.is_some(), "{exit:?}");
        wait_dead(pid, SLOW);
        assert_eq!(manager.len(), 0);
        assert!(
            manager.write(id, b"x").is_err(),
            "a dead session takes no input"
        );
    }

    /// The environment policy holds in a real child, not only in the builder.
    #[test]
    fn a_child_does_not_see_the_account_variables() {
        let plan = SpawnPlan {
            program: "/bin/sh".into(),
            args: vec![
                "-c",
                "echo K=${ANTHROPIC_API_KEY:-gone} T=${CLAUDE_CODE_OAUTH_TOKEN:-gone} E=$EDITOR",
            ],
            cwd: home(),
            size: (80, 24),
            path: None,
            hooks: None,
            profile: None,
        };
        let cmd = build_command(
            &plan,
            base(&[
                ("PATH", "/usr/bin:/bin"),
                ("EDITOR", "vim"),
                ("ANTHROPIC_API_KEY", "sk-sentinel"),
                ("CLAUDE_CODE_OAUTH_TOKEN", "sk-sentinel"),
            ]),
        );
        let manager = PtyManager::default();
        let sink = Arc::new(Recorder::default());
        manager.spawn(&plan, cmd, sink.clone()).unwrap();
        let exit = sink.wait_exit(SLOW);
        assert_eq!(exit.code, Some(0));
        let text = sink.text();
        assert!(text.contains("K=gone T=gone E=vim"), "{text:?}");
        assert!(!text.contains("sk-sentinel"));
    }

    /// App exit: dropping the manager (what `RunEvent::Exit` does through
    /// `kill_all`) ends every session's process group, including a child that
    /// ignores SIGHUP.
    #[test]
    fn closing_the_app_kills_every_session() {
        let plan = SpawnPlan {
            program: "/bin/sh".into(),
            args: vec!["-c", "trap '' HUP; sleep 600 & echo ready; wait"],
            cwd: home(),
            size: (80, 24),
            path: None,
            hooks: None,
            profile: None,
        };
        let manager = PtyManager::default();
        let sink = Arc::new(Recorder::default());
        let id = manager
            .spawn(
                &plan,
                build_command(&plan, base(&[("PATH", "/usr/bin:/bin")])),
                sink.clone(),
            )
            .unwrap();
        sink.wait_for("ready", SLOW);
        let pid = manager.sessions.lock().unwrap()[&id].pid;
        drop(manager);
        wait_dead(pid, Duration::from_secs(5));
        // The background `sleep` shared the group and went with it.
        let pgrp_left = std::process::Command::new("/bin/ps")
            .args(["-o", "pid=", "-g", &pid.to_string()])
            .output()
            .unwrap();
        assert!(
            String::from_utf8_lossy(&pgrp_left.stdout).trim().is_empty(),
            "group {pid} still has {:?}",
            String::from_utf8_lossy(&pgrp_left.stdout)
        );
    }

    /// The git reads (#2855) run in the folder a session started in; the
    /// table answers for open sessions only, and forgets a session that ended.
    /// #8126: ending a session asks first only when something runs in it. An
    /// idle shell answers false, a command in front answers true, and false
    /// again once it is over.
    #[test]
    fn a_shell_says_whether_a_program_is_in_front_of_it() {
        let host = HostFacts::current(&Program::Shell).unwrap();
        let plan = plan_spawn(&shell_request(None), &host).unwrap();
        let cmd = build_command(&plan, std::env::vars_os());
        let manager = PtyManager::default();
        let sink = Arc::new(Recorder::default());
        let id = manager.spawn(&plan, cmd, sink.clone()).unwrap();
        let settles = |want: bool| {
            let end = Instant::now() + Duration::from_secs(20);
            while manager.in_front(id) != Ok(want) {
                assert!(
                    Instant::now() < end,
                    "never became {want}: {:?}",
                    manager.in_front(id)
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        manager.write(id, b"echo rea\"\"dy\r").unwrap();
        sink.wait_for("ready", Duration::from_secs(20));
        settles(false);
        manager.write(id, b"sleep 60\r").unwrap();
        settles(true);
        manager.write(id, b"\x03").unwrap();
        settles(false);
        manager.kill(id).unwrap();
        sink.wait_exit(Duration::from_secs(20));
        assert!(
            manager.in_front(id).is_err(),
            "an ended session has nothing to say"
        );
    }

    #[test]
    fn a_session_remembers_its_folder_until_it_ends() {
        let plan = SpawnPlan {
            program: "/bin/sh".into(),
            args: vec!["-c", "echo ready; read _"],
            cwd: home(),
            size: (80, 24),
            path: None,
            hooks: None,
            profile: None,
        };
        let manager = PtyManager::default();
        let sink = Arc::new(Recorder::default());
        let id = manager
            .spawn(
                &plan,
                build_command(&plan, base(&[("PATH", "/usr/bin:/bin")])),
                sink.clone(),
            )
            .unwrap();
        sink.wait_for("ready", SLOW);
        assert_eq!(manager.folder_of(id), Some(home()));
        assert_eq!(manager.folder_of(id + 1000), None);
        manager.kill(id).unwrap();
        sink.wait_exit(SLOW);
        assert_eq!(manager.folder_of(id), None);
    }

    #[test]
    fn unknown_sessions_and_oversized_writes_are_refused() {
        let manager = PtyManager::default();
        assert!(manager.write(999, b"x").is_err());
        assert!(manager.resize(999, 80, 24).is_err());
        assert!(manager.kill(999).is_err());
        assert!(manager
            .write(999, &vec![b'a'; MAX_WRITE_BYTES + 1])
            .unwrap_err()
            .contains("too large"));
    }

    fn sh(script: &'static str) -> SpawnPlan {
        SpawnPlan {
            program: "/bin/sh".into(),
            args: vec!["-c", script],
            cwd: home(),
            size: (80, 24),
            path: None,
            hooks: None,
            profile: None,
        }
    }

    /// `/bin/zsh -f -i`: interactive, so job control is on and every job gets
    /// its own process group — what a real login shell pane does.
    fn interactive_zsh() -> SpawnPlan {
        SpawnPlan {
            program: "/bin/zsh".into(),
            args: vec!["-f", "-i"],
            cwd: home(),
            size: (80, 24),
            path: None,
            hooks: None,
            profile: None,
        }
    }

    fn path_env() -> Vec<(OsString, OsString)> {
        base(&[("PATH", "/usr/bin:/bin")])
    }

    /// First `<tag>=<digits>` in the output (the typed line only has `$$`).
    fn number_after(text: &str, tag: &str) -> Option<i32> {
        let needle = format!("{tag}=");
        text.match_indices(&needle).find_map(|(at, _)| {
            let digits: String = text[at + needle.len()..]
                .chars()
                .take_while(char::is_ascii_digit)
                .collect();
            digits.parse().ok()
        })
    }

    fn wait_number(sink: &Recorder, tag: &str) -> i32 {
        let start = Instant::now();
        loop {
            if let Some(n) = number_after(&sink.text(), tag) {
                return n;
            }
            assert!(start.elapsed() < SLOW, "no {tag}=<pid>: {:?}", sink.text());
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    /// A child that is not reading its input (a build, `sleep`, a frozen TUI)
    /// fills the tty and a blocking write would hang whoever called it — on
    /// the real app, the main thread (#2824 review H1). Writes only enqueue:
    /// each returns at once, and past `MAX_QUEUED_WRITE_BYTES` they are
    /// refused whole with `busy`.
    #[test]
    fn a_write_to_a_child_that_is_not_reading_never_blocks() {
        let plan = sh("echo ready; sleep 600");
        let manager = PtyManager::default();
        let sink = Arc::new(Recorder::default());
        let id = manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        sink.wait_for("ready", SLOW);
        let paste = "a\n".repeat(32 * 1024).into_bytes(); // 64 KiB of lines
        let mut accepted = 0usize;
        let busy = loop {
            let start = Instant::now();
            let result = manager.write(id, &paste);
            let took = start.elapsed();
            assert!(took < Duration::from_millis(100), "write took {took:?}");
            match result {
                Ok(()) => accepted += paste.len(),
                Err(e) => break e,
            }
            assert!(
                accepted <= MAX_QUEUED_WRITE_BYTES + (64 << 10),
                "never refused"
            );
        };
        assert!(busy.starts_with("busy"), "{busy}");
        assert!(
            accepted >= MAX_QUEUED_WRITE_BYTES - (64 << 10),
            "{accepted}"
        );

        let start = Instant::now();
        manager.kill(id).unwrap();
        assert!(start.elapsed() < Duration::from_millis(100));
        sink.wait_exit(SLOW);
    }

    /// Queued input reaches the child in order and in full: 3,000 writes
    /// fired back to back arrive as 0..2999, nothing lost (#2824 R2 — the
    /// dispatch half of this is the app smoke in the PR).
    #[test]
    fn queued_input_arrives_in_order_and_in_full() {
        let dir = std::env::temp_dir().join(format!("oort-pty-order-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("order.txt");
        let _ = std::fs::remove_file(&file);
        let script: &'static str = Box::leak(
            format!("stty -echo; echo ready; cat > '{}'", file.display()).into_boxed_str(),
        );
        let plan = sh(script);
        let manager = PtyManager::default();
        let sink = Arc::new(Recorder::default());
        let id = manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        sink.wait_for("ready", SLOW);
        for i in 0..3000 {
            manager.write(id, format!("{i}\n").as_bytes()).unwrap();
        }
        manager.write(id, b"\x04").unwrap();
        sink.wait_exit(SLOW);
        let got: Vec<usize> = std::fs::read_to_string(&file)
            .unwrap()
            .lines()
            .map(|l| l.parse().unwrap())
            .collect();
        assert_eq!(got, (0..3000).collect::<Vec<_>>());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Kill reaches a job the interactive shell put in its own process group,
    /// even one that ignores SIGHUP (#2824 review M1).
    #[test]
    fn kill_ends_every_job_of_an_interactive_shell() {
        let plan = interactive_zsh();
        let manager = PtyManager::default();
        let sink = Arc::new(Recorder::default());
        let id = manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        let shell = manager.sessions.lock().unwrap()[&id].pid;
        manager
            .write(id, b"sh -c 'trap \"\" HUP; echo JOB=$$; exec sleep 600'\r")
            .unwrap();
        let job = wait_number(&sink, "JOB");
        let job_group = unsafe { libc::getpgid(job) };
        assert_ne!(job_group, shell, "job control put the job in its own group");
        assert!(alive(job));

        manager.kill(id).unwrap();
        sink.wait_exit(SLOW);
        wait_dead(job, Duration::from_secs(5));
    }

    /// A shell that exits on its own takes what it left behind — here a
    /// disowned background job that ignores SIGHUP. Otherwise the job keeps
    /// the terminal (and the reader thread) alive with no session to reach it.
    #[test]
    fn a_shell_that_exits_takes_its_leftover_jobs() {
        let plan = interactive_zsh();
        let manager = PtyManager::default();
        let sink = Arc::new(Recorder::default());
        let id = manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        manager
            .write(id, b"(trap '' HUP; exec sleep 600) & echo BG=$!; disown\r")
            .unwrap();
        let job = wait_number(&sink, "BG");
        assert!(alive(job));
        manager.write(id, b"exit\r").unwrap();
        sink.wait_exit(SLOW);
        wait_dead(job, Duration::from_secs(5));
        assert_eq!(manager.len(), 0);
    }

    /// Counts output without keeping it (the flow tests move 100 MB).
    #[derive(Default)]
    struct Counter {
        bytes: AtomicUsize,
        exit: Mutex<Option<PtyExit>>,
    }

    impl PtySink for Counter {
        fn output(&self, bytes: Vec<u8>) {
            self.bytes.fetch_add(bytes.len(), Ordering::AcqRel);
        }
        fn exit(&self, exit: PtyExit) {
            *self.exit.lock().unwrap() = Some(exit);
        }
    }

    /// Output that nobody acknowledges stops at the high-water mark: the
    /// reader pauses, the child blocks, nothing piles up in memory (#2824
    /// review M3). Acknowledging lets output flow again.
    #[test]
    fn unacknowledged_output_stops_at_the_high_water_mark() {
        let plan = sh("yes | head -c 100000000; echo; echo DONE");
        let manager = PtyManager::default();
        let sink = Arc::new(Counter::default());
        let id = manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        let start = Instant::now();
        while sink.bytes.load(Ordering::Acquire) < OUTPUT_HIGH_WATER {
            assert!(start.elapsed() < SLOW, "never reached the mark");
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(800));
        let held = sink.bytes.load(Ordering::Acquire);
        assert!(
            held <= OUTPUT_HIGH_WATER + READ_CHUNK,
            "{held} bytes unacked"
        );
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(
            sink.bytes.load(Ordering::Acquire),
            held,
            "reader kept going"
        );
        assert!(
            sink.exit.lock().unwrap().is_none(),
            "child should be blocked"
        );

        // Now draw what arrives: output flows again, 20 MB of it, and the
        // window never exceeds the mark.
        let mut acked = 0usize;
        let start = Instant::now();
        while acked < 20_000_000 {
            assert!(
                start.elapsed() < Duration::from_secs(60),
                "stalled at {acked}"
            );
            let now = sink.bytes.load(Ordering::Acquire);
            assert!(
                now - acked <= OUTPUT_HIGH_WATER + READ_CHUNK,
                "{}",
                now - acked
            );
            if now > acked {
                manager.ack(id, now - acked).unwrap();
                acked = now;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        manager.kill(id).unwrap();
        let start = Instant::now();
        while sink.exit.lock().unwrap().is_none() {
            assert!(start.elapsed() < SLOW, "no exit after kill");
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    #[test]
    fn the_harness_list_is_pinned_and_ids_are_names() {
        // Widening this list is a product decision (ADR-0190 D3), not a patch.
        assert_eq!(HARNESSES, ["claude", "codex", "grok"]);
        let bin = fake_bin().into_os_string();
        for name in ["/bin/sh", "../claude", "a/claude", "", ".."] {
            assert!(harness_path::find_on_path(name, &bin).is_none(), "{name:?}");
        }
        assert!(harness_path::find_on_path("claude", &bin).is_some());
    }

    #[test]
    fn the_session_cap_is_enforced() {
        let manager = PtyManager::default();
        manager.live.store(MAX_SESSIONS, Ordering::Release);
        let plan = sh("true");
        let err = manager
            .spawn(
                &plan,
                build_command(&plan, path_env()),
                Arc::new(Recorder::default()),
            )
            .unwrap_err();
        assert!(err.contains("already open"), "{err}");
        assert_eq!(manager.live.load(Ordering::Acquire), MAX_SESSIONS);
    }

    // --- sign-in (ADR-0190 D3-f, #2816) --------------------------------------

    fn login_request(id: &str, method: LoginMethod) -> SpawnRequest {
        SpawnRequest {
            program: Program::Login {
                id: id.into(),
                method,
                profile: None,
            },
            cwd: None,
            cols: 80,
            rows: 24,
        }
    }

    /// Production part of this file.
    fn production() -> &'static str {
        include_str!("pty.rs")
            .split("#[cfg(test)]\nmod tests")
            .next()
            .unwrap()
    }

    #[test]
    fn the_sign_in_list_is_exactly_three_fixed_commands() {
        // Widening this list is an ADR change (ADR-0190 D3-f), not a patch.
        assert_eq!(
            LOGIN_COMMANDS,
            &[
                LoginCommand {
                    id: "claude",
                    method: LoginMethod::Browser,
                    args: &["auth", "login", "--claudeai"],
                },
                LoginCommand {
                    id: "codex",
                    method: LoginMethod::Browser,
                    args: &["login"],
                },
                LoginCommand {
                    id: "codex",
                    method: LoginMethod::Device,
                    args: &["login", "--device-auth"],
                },
            ]
        );
        // Every sign-in program is a harness a pane may start anyway.
        assert!(LOGIN_COMMANDS.iter().all(|row| HARNESSES.contains(&row.id)));
    }

    #[test]
    fn the_sign_in_request_names_a_harness_and_a_method_only() {
        let ok: SpawnRequest = serde_json::from_str(
            r#"{"program":{"kind":"login","id":"codex","method":"device"},"cols":80,"rows":24}"#,
        )
        .unwrap();
        assert_eq!(
            ok.program,
            login_request("codex", LoginMethod::Device).program
        );
        for extra in [
            r#"{"program":{"kind":"login","id":"claude","method":"browser","args":["--console"]},"cols":80,"rows":24}"#,
            r#"{"program":{"kind":"login","id":"claude","method":"browser","env":{"CLAUDE_CONFIG_DIR":"/tmp"}},"cols":80,"rows":24}"#,
            r#"{"program":{"kind":"login","id":"claude","method":"console"},"cols":80,"rows":24}"#,
            r#"{"program":{"kind":"login","id":"claude"},"cols":80,"rows":24}"#,
        ] {
            assert!(
                serde_json::from_str::<SpawnRequest>(extra).is_err(),
                "accepted {extra}"
            );
        }
    }

    #[test]
    fn a_sign_in_resolves_one_row_here_and_refuses_the_rest() {
        let bin = login_bin("plan");
        let host = host(bin.clone().into_os_string());
        let plan = plan_spawn(&login_request("claude", LoginMethod::Browser), &host).unwrap();
        assert_eq!(plan.program, bin.join("claude"));
        assert_eq!(plan.args, ["auth", "login", "--claudeai"]);
        assert_eq!(plan.cwd, home());
        assert_eq!(plan.path.as_deref(), Some(host.path.as_os_str()));
        let plan = plan_spawn(&login_request("codex", LoginMethod::Device), &host).unwrap();
        assert_eq!(plan.args, ["login", "--device-auth"]);

        // Claude has no device flow here; grok has no sign-in; ids are names.
        for (id, method) in [
            ("claude", LoginMethod::Device),
            ("grok", LoginMethod::Browser),
            ("../claude", LoginMethod::Browser),
            ("/bin/sh", LoginMethod::Browser),
            ("sh", LoginMethod::Browser),
        ] {
            let err = plan_spawn(&login_request(id, method), &host).unwrap_err();
            assert!(err.starts_with("refused"), "{id} {method:?}: {err}");
        }
        // A sign-in always runs in home; the page cannot pick the folder.
        let mut with_cwd = login_request("claude", LoginMethod::Browser);
        with_cwd.cwd = Some(home().to_string_lossy().into_owned());
        assert!(plan_spawn(&with_cwd, &host)
            .unwrap_err()
            .starts_with("refused"));
        // Not installed.
        let empty = self::host(OsString::from("/nonexistent-2816"));
        assert!(
            plan_spawn(&login_request("codex", LoginMethod::Browser), &empty)
                .unwrap_err()
                .contains("not installed")
        );
        std::fs::remove_dir_all(bin).ok();
    }

    /// The shell source names none of the sign-in variants D3-f keeps off
    /// this path, and never prints or logs: terminal bytes go to the page's
    /// channel and nowhere else.
    #[test]
    fn no_other_sign_in_flag_and_no_logging_in_the_shell_source() {
        let src = production();
        for needle in [
            "--console",
            "--sso",
            "--email",
            "--with-api-key",
            "--with-access-token",
            "--dangerously",
            "\"-c\"",
            "\"--config\"",
            "\"logout\"",
        ] {
            assert!(!src.contains(needle), "pty.rs names {needle}");
        }
        for needle in [
            "println!",
            "eprintln!",
            "print!(",
            "eprint!(",
            "dbg!(",
            "log::",
            "tracing::",
            "std::fs::write",
            "File::create",
        ] {
            assert!(!src.contains(needle), "pty.rs uses {needle}");
        }
    }

    const FAKE_URL: &str = "https://claude.ai/oauth/authorize?code_challenge=FAKE2816";
    const FAKE_TOKEN: &str = "sk-ant-oat01-FAKE2816TOKENvalue";
    const FAKE_CODE: &str = "PASTED-2816-code";

    /// A folder with fake `claude` and `codex` sign-in commands: each checks
    /// its exact argv, prints URL- and token-shaped lines, then either waits
    /// for a pasted code (`claude`) or finishes as if the browser called
    /// back (`codex`).
    fn login_bin(tag: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("oort-2816-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let claude = format!(
            "#!/bin/sh\n\
             [ \"$#\" = 3 ] && [ \"$1\" = auth ] && [ \"$2\" = login ] && [ \"$3\" = --claudeai ] || exit 9\n\
             echo 'Opening browser: {FAKE_URL}'\n\
             printf 'Paste code here if prompted > '\n\
             read code\n\
             [ \"$code\" = '{FAKE_CODE}' ] || exit 3\n\
             echo 'token {FAKE_TOKEN}'\n\
             echo 'Login successful.'\n"
        );
        let codex = format!(
            "#!/bin/sh\n\
             if [ \"$#\" = 1 ] && [ \"$1\" = login ]; then echo 'browser {FAKE_URL}'; exit 0; fi\n\
             if [ \"$#\" = 2 ] && [ \"$1\" = login ] && [ \"$2\" = --device-auth ]; then echo 'code ABCD-EFGH'; exit 0; fi\n\
             exit 9\n"
        );
        for (name, body) in [("claude", claude), ("codex", codex)] {
            let file = dir.join(name);
            std::fs::write(&file, body).unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        dir
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn work_host_codex_login_rejects_web_paths_and_runs_only_the_fixed_row() {
        use serde_json::json;
        use std::os::unix::fs::PermissionsExt as _;
        let mut wire = json!({
            "program": {"kind": "workHostCodexLogin", "owner": {
                "slot": 1, "generation": "first", "workspaceId": "ws",
                "memberId": "me", "hostId": "here", "origin": "https://team.example"
            }},
            "cols": 80, "rows": 24
        });
        let request: SpawnRequest = serde_json::from_value(wire.clone()).unwrap();
        for (key, extra) in [
            ("path", json!("/bin/sh")),
            ("args", json!(["--device-auth"])),
            ("env", json!({"CODEX_HOME": "/other"})),
            ("profile", json!("other")),
            ("method", json!("device")),
            ("id", json!("claude")),
        ] {
            let mut bad = wire.clone();
            bad["program"][key] = extra;
            assert!(
                serde_json::from_value::<SpawnRequest>(bad).is_err(),
                "accepted {key}"
            );
        }

        let bin = std::env::temp_dir().join(format!("login helper {}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&bin).unwrap();
        let sidecar = bin.join("momo-workd");
        std::fs::write(
            &sidecar,
            r#"#!/bin/sh
[ "$#" = 1 ] && [ "$1" = codex-login ] || exit 9
[ -z "$CODEX_HOME$OPENAI_API_KEY$MOMO_WORKD_APP_DATA_DIR" ] || exit 8
exit 37
"#,
        )
        .unwrap();
        std::fs::set_permissions(&sidecar, std::fs::Permissions::from_mode(0o700)).unwrap();
        wire["cwd"] = json!(bin);
        let changed = serde_json::from_value(wire).unwrap();
        assert!(work_host_codex_command(&changed, &sidecar, &bin).is_err());
        let (plan, cmd) = work_host_codex_command(&request, &sidecar, &bin).unwrap();
        assert_eq!(plan.program, sidecar);
        assert_eq!(plan.args, ["codex-login"]);
        assert_eq!(plan.cwd, bin);
        assert!(plan.hooks.is_none() && plan.profile.is_none());
        assert_eq!(plan.path, Some(crate::harness_path::current_search_path()));
        for (key, _) in cmd.iter_extra_env_as_str() {
            assert!(
                matches!(key, "PATH" | "TERM" | "COLORTERM" | "TERM_PROGRAM" | "LANG"),
                "{key}"
            );
        }
        let manager = PtyManager::default();
        let sink = Arc::new(Recorder::default());
        manager.spawn(&plan, cmd, sink.clone()).unwrap();
        assert_eq!(sink.wait_exit(SLOW).code, Some(37));
        std::fs::remove_dir_all(bin).unwrap();
    }

    #[test]
    fn a_fake_sign_in_runs_with_its_fixed_argv_and_takes_a_pasted_code() {
        let bin = login_bin("code");
        let host = host(bin.clone().into_os_string());
        let manager = PtyManager::default();

        // Claude: waits at the prompt until the page writes the pasted code.
        let plan = plan_spawn(&login_request("claude", LoginMethod::Browser), &host).unwrap();
        let sink = Arc::new(Recorder::default());
        let id = manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        sink.wait_for("Paste code", SLOW);
        manager
            .write(id, format!("{FAKE_CODE}\r").as_bytes())
            .unwrap();
        let exit = sink.wait_exit(SLOW);
        assert_eq!(exit.code, Some(0), "output: {:?}", sink.text());
        // The bytes reached the page's sink (to be drawn only if asked).
        assert!(sink.text().contains(FAKE_TOKEN));

        // Codex, both methods: argv is exactly the row's.
        for method in [LoginMethod::Browser, LoginMethod::Device] {
            let plan = plan_spawn(&login_request("codex", method), &host).unwrap();
            let sink = Arc::new(Recorder::default());
            manager
                .spawn(&plan, build_command(&plan, path_env()), sink.clone())
                .unwrap();
            assert_eq!(
                sink.wait_exit(SLOW).code,
                Some(0),
                "{method:?}: {:?}",
                sink.text()
            );
        }
        std::fs::remove_dir_all(bin).ok();
    }

    #[test]
    fn a_wrong_code_fails_and_cancel_ends_a_waiting_sign_in() {
        let bin = login_bin("cancel");
        let host = host(bin.clone().into_os_string());
        let manager = PtyManager::default();
        let plan = plan_spawn(&login_request("claude", LoginMethod::Browser), &host).unwrap();

        let sink = Arc::new(Recorder::default());
        let id = manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        sink.wait_for("Paste code", SLOW);
        manager.write(id, b"not-the-code\r").unwrap();
        assert_eq!(sink.wait_exit(SLOW).code, Some(3));

        // Cancel (and the page's timeout, which calls the same kill).
        let sink = Arc::new(Recorder::default());
        let id = manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        sink.wait_for("Paste code", SLOW);
        manager.kill(id).unwrap();
        let exit = sink.wait_exit(SLOW);
        assert_ne!(exit.code, Some(0), "{exit:?}");
        std::fs::remove_dir_all(bin).ok();
    }

    // --- profiles: sign-in and sign-out (#2878, ADR-0190 D3-f A1·A2·A3·A5) ---

    /// A throwaway home holding one profile per harness, and a host whose
    /// PATH is `bin`. Never the real home.
    fn profile_host(tag: &str, bin: &Path) -> HostFacts {
        let home = std::env::temp_dir().join(format!("oort-2878-pty-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let home = home.canonicalize().unwrap();
        harness_profile::create_profile(&home, "claude", "회사").unwrap();
        harness_profile::create_profile(&home, "codex", "개인").unwrap();
        HostFacts {
            home,
            shell: Some("/bin/zsh".into()),
            allowed_shells: vec!["/bin/zsh".into()],
            path: bin.as_os_str().to_owned(),
            remote_profile: None,
        }
    }

    fn remote_login_request(id: &str, method: LoginMethod, profile: &str) -> SpawnRequest {
        SpawnRequest {
            program: Program::RemoteLogin {
                id: id.into(),
                method,
                profile: profile.into(),
            },
            cwd: None,
            cols: 80,
            rows: 24,
        }
    }

    /// #3157: a remote-account sign-in runs the same official command with the
    /// folder workd named (`host.remote_profile`), never the CLI's default
    /// location, and the wire form carries a label — a `path` field is not a
    /// thing the webview can send.
    #[test]
    fn a_remote_account_sign_in_runs_in_the_folder_workd_named_or_not_at_all() {
        let bin = fake_bin();
        let mut host = profile_host("remote-login", &bin);
        // No folder from workd: refused, not a quiet default sign-in.
        let error = plan_spawn(
            &remote_login_request("claude", LoginMethod::Browser, "회사"),
            &host,
        )
        .unwrap_err();
        assert!(error.contains("no remote-work account folder"), "{error}");

        let folder = host.home.join("workd-state/profiles/claude/회사");
        host.remote_profile = Some(("CLAUDE_CONFIG_DIR", folder.clone()));
        let plan = plan_spawn(
            &remote_login_request("claude", LoginMethod::Browser, "회사"),
            &host,
        )
        .unwrap();
        assert_eq!(plan.profile, Some(("CLAUDE_CONFIG_DIR", folder.clone())));
        assert_eq!(plan.args, vec!["auth", "login", "--claudeai"]);
        assert_eq!(plan.hooks, None);
        // The folder rides the child's environment as the CLI's config dir.
        let env = env_of(&build_command(&plan, base(&[("PATH", "/usr/bin")])));
        assert_eq!(env["CLAUDE_CONFIG_DIR"], folder.to_string_lossy());

        // A sign-in that does not exist stays refused; so does a working folder.
        assert!(plan_spawn(
            &remote_login_request("claude", LoginMethod::Device, "회사"),
            &host
        )
        .is_err());
        let mut with_cwd = remote_login_request("claude", LoginMethod::Browser, "회사");
        with_cwd.cwd = Some("/tmp".into());
        assert!(plan_spawn(&with_cwd, &host).is_err());

        // Wire form: label only. A path field is refused by the parser.
        let ok: Program = serde_json::from_str(
            r#"{"kind":"remoteLogin","id":"claude","method":"browser","profile":"회사"}"#,
        )
        .unwrap();
        assert!(matches!(ok, Program::RemoteLogin { .. }));
        assert!(serde_json::from_str::<Program>(
            r#"{"kind":"remoteLogin","id":"claude","method":"browser","profile":"회사","path":"/tmp/x"}"#
        )
        .is_err());
        std::fs::remove_dir_all(bin).ok();
    }

    fn logout_request(id: &str, profile: &str) -> SpawnRequest {
        SpawnRequest {
            program: Program::Logout {
                id: id.into(),
                profile: Some(profile.into()),
            },
            cwd: None,
            cols: 80,
            rows: 24,
        }
    }

    fn profile_login_request(id: &str, method: LoginMethod, profile: &str) -> SpawnRequest {
        SpawnRequest {
            program: Program::Login {
                id: id.into(),
                method,
                profile: Some(profile.into()),
            },
            cwd: None,
            cols: 80,
            rows: 24,
        }
    }

    fn profile_harness_request(id: &str, profile: &str) -> SpawnRequest {
        SpawnRequest {
            program: Program::Harness {
                id: id.into(),
                profile: Some(profile.into()),
            },
            cwd: None,
            cols: 80,
            rows: 24,
        }
    }

    /// #3010 (ADR-0191 D1): a new terminal session opens the account chosen in
    /// 기본 AI — the profile folder's variable reaches the harness, over
    /// whatever the app inherited. Without a profile none is set.
    #[test]
    fn a_harness_session_runs_in_the_chosen_profile_folder() {
        let ok: SpawnRequest = serde_json::from_str(
            r#"{"program":{"kind":"harness","id":"claude","profile":"회사"},"cols":80,"rows":24}"#,
        )
        .unwrap();
        assert_eq!(
            ok.program,
            profile_harness_request("claude", "회사").program
        );

        let bin = login_bin("profile-harness");
        let host = profile_host("harness", &bin);
        let claude_dir = harness_profile::profile_root(&host.home).join("claude/회사");
        let plan = plan_spawn(&profile_harness_request("claude", "회사"), &host).unwrap();
        assert_eq!(plan.program, bin.join("claude"));
        assert_eq!(plan.hooks, Some("claude"));
        assert_eq!(
            plan.profile,
            Some(("CLAUDE_CONFIG_DIR", claude_dir.clone()))
        );
        let env = env_of(&build_command(
            &plan,
            base(&[
                ("PATH", "/usr/bin"),
                ("CLAUDE_CONFIG_DIR", "/somewhere/else"),
            ]),
        ));
        assert_eq!(
            env.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            Some(claude_dir.to_str().unwrap())
        );

        let plain = plan_spawn(&harness_request("claude"), &host).unwrap();
        assert_eq!(plain.profile, None);
        std::fs::remove_dir_all(&host.home).ok();
        std::fs::remove_dir_all(bin).ok();
    }

    /// #3010: a chosen account that is gone (or never was) is refused, not
    /// swapped for this Mac's default sign-in. The web layer says so and opens
    /// a shell instead (core `resolveRow`).
    #[test]
    fn a_harness_session_refuses_a_profile_that_is_not_there() {
        let bin = login_bin("profile-harness-refuse");
        let host = profile_host("harness-refuse", &bin);
        for (id, profile) in [
            ("claude", "없는계정"),
            ("claude", ""),
            ("claude", "../codex/개인"),
            // Grok has no profile folder (ADR-0191 D1: spike first).
            ("grok", "회사"),
        ] {
            assert!(
                plan_spawn(&profile_harness_request(id, profile), &host).is_err(),
                "accepted {id} {profile:?}"
            );
        }
        std::fs::remove_dir_all(&host.home).ok();
        std::fs::remove_dir_all(bin).ok();
    }

    /// ADR-0190 D3-g: the sign-in and sign-out lists are separate. A row that
    /// moved from one to the other, or a sign-out that crept into the
    /// sign-in list, fails here.
    #[test]
    fn the_sign_out_list_is_not_the_sign_in_list() {
        assert_eq!(harness_profile::LOGOUT_COMMANDS.len(), 2);
        for row in harness_profile::LOGOUT_COMMANDS {
            assert!(HARNESSES.contains(&row.id));
            assert!(!LOGIN_COMMANDS.iter().any(|login| login.args == row.args));
        }
        for row in LOGIN_COMMANDS {
            assert!(!row.args.iter().any(|a| a.ends_with("logout")));
        }
    }

    #[test]
    fn the_sign_out_request_names_a_harness_and_a_profile_label_only() {
        let ok: SpawnRequest = serde_json::from_str(
            r#"{"program":{"kind":"logout","id":"claude","profile":"회사"},"cols":80,"rows":24}"#,
        )
        .unwrap();
        assert_eq!(ok.program, logout_request("claude", "회사").program);
        let ok: SpawnRequest = serde_json::from_str(
            r#"{"program":{"kind":"login","id":"codex","method":"browser","profile":"개인"},"cols":80,"rows":24}"#,
        )
        .unwrap();
        assert_eq!(
            ok.program,
            profile_login_request("codex", LoginMethod::Browser, "개인").program
        );
        // The default location (ADR-0198 D3): no label, or an explicit null.
        for default in [
            r#"{"program":{"kind":"logout","id":"claude"},"cols":80,"rows":24}"#,
            r#"{"program":{"kind":"logout","id":"codex","profile":null},"cols":80,"rows":24}"#,
        ] {
            let parsed: SpawnRequest = serde_json::from_str(default).unwrap();
            assert!(matches!(
                parsed.program,
                Program::Logout { profile: None, .. }
            ));
        }
        for bad in [
            r#"{"program":{"kind":"logout","id":"claude","profile":"a","path":"/tmp"},"cols":80,"rows":24}"#,
            r#"{"program":{"kind":"logout","id":"claude","profile":"a","args":["--all"]},"cols":80,"rows":24}"#,
        ] {
            assert!(
                serde_json::from_str::<SpawnRequest>(bad).is_err(),
                "accepted {bad}"
            );
        }
    }

    /// ADR-0198 D3 (#3568): the 「연결 끊기」 of this Mac's default sign-in runs
    /// the same allowlisted row with no folder variable, so the CLI signs out of
    /// its own default location. Still refuses a cwd, an unknown harness and a
    /// harness that is not installed.
    #[test]
    fn the_default_sign_out_is_the_fixed_row_without_a_folder_variable() {
        let bin = login_bin("default-logout");
        let host = profile_host("default-logout", &bin);
        for (id, args) in [
            ("claude", vec!["auth", "logout"]),
            ("codex", vec!["logout"]),
        ] {
            let plan = plan_spawn(
                &SpawnRequest {
                    program: Program::Logout {
                        id: id.into(),
                        profile: None,
                    },
                    cwd: None,
                    cols: 80,
                    rows: 24,
                },
                &host,
            )
            .unwrap();
            assert_eq!(plan.args, args);
            assert_eq!(plan.profile, None);
            assert_eq!(plan.program, bin.join(id));
        }
        for (id, cwd) in [("grok", None), ("sh", None), ("claude", Some("/tmp"))] {
            let err = plan_spawn(
                &SpawnRequest {
                    program: Program::Logout {
                        id: id.into(),
                        profile: None,
                    },
                    cwd: cwd.map(String::from),
                    cols: 80,
                    rows: 24,
                },
                &host,
            )
            .unwrap_err();
            assert!(err.starts_with("refused"), "{id}: {err}");
        }
        std::fs::remove_dir_all(&host.home).ok();
        std::fs::remove_dir_all(bin).ok();
    }

    #[test]
    fn a_profile_sign_in_and_sign_out_get_the_same_folder_variable() {
        let bin = login_bin("profile-plan");
        let host = profile_host("plan", &bin);
        let claude_dir = harness_profile::profile_root(&host.home).join("claude/회사");
        let codex_dir = harness_profile::profile_root(&host.home).join("codex/개인");

        let login = plan_spawn(
            &profile_login_request("claude", LoginMethod::Browser, "회사"),
            &host,
        )
        .unwrap();
        let logout = plan_spawn(&logout_request("claude", "회사"), &host).unwrap();
        assert_eq!(login.args, ["auth", "login", "--claudeai"]);
        assert_eq!(logout.args, ["auth", "logout"]);
        assert_eq!(logout.program, bin.join("claude"));
        assert_eq!(
            login.profile,
            Some(("CLAUDE_CONFIG_DIR", claude_dir.clone()))
        );
        // Byte-identical: Claude Code names its keychain item after this string.
        assert_eq!(login.profile, logout.profile);

        let logout = plan_spawn(&logout_request("codex", "개인"), &host).unwrap();
        assert_eq!(logout.args, ["logout"]);
        assert_eq!(logout.profile, Some(("CODEX_HOME", codex_dir.clone())));

        // The variable reaches the child, over whatever the app inherited.
        let env = env_of(&build_command(
            &logout,
            base(&[("PATH", "/usr/bin"), ("CODEX_HOME", "/somewhere/else")]),
        ));
        assert_eq!(
            env.get("CODEX_HOME").map(String::as_str),
            Some(codex_dir.to_str().unwrap())
        );
        // A plain sign-in sets none.
        let plain = plan_spawn(&login_request("claude", LoginMethod::Browser), &host).unwrap();
        assert_eq!(plain.profile, None);
        std::fs::remove_dir_all(&host.home).ok();
        std::fs::remove_dir_all(bin).ok();
    }

    #[test]
    fn a_sign_out_refuses_anything_but_an_existing_checked_profile() {
        let bin = login_bin("profile-refuse");
        let host = profile_host("refuse", &bin);
        // A stand-in for the CLI's default folder inside the throwaway home,
        // and a profile entry that is a symlink to it.
        let default = host.home.join(".claude");
        std::fs::create_dir_all(&default).unwrap();
        std::os::unix::fs::symlink(
            &default,
            harness_profile::profile_root(&host.home).join("claude/evil"),
        )
        .unwrap();
        for (id, profile) in [
            ("claude", ""),
            ("claude", ".."),
            ("claude", "../../../../../.claude"),
            ("claude", "/tmp/x"),
            ("claude", "없는 계정"),
            ("claude", "evil"),
            ("grok", "회사"),
            ("sh", "회사"),
        ] {
            let err = plan_spawn(&logout_request(id, profile), &host).unwrap_err();
            assert!(err.starts_with("refused"), "{id} {profile:?}: {err}");
            let err = plan_spawn(
                &profile_login_request(id, LoginMethod::Browser, profile),
                &host,
            )
            .unwrap_err();
            assert!(err.starts_with("refused"), "login {id} {profile:?}: {err}");
        }
        let mut with_cwd = logout_request("claude", "회사");
        with_cwd.cwd = Some(host.home.to_string_lossy().into_owned());
        assert!(plan_spawn(&with_cwd, &host)
            .unwrap_err()
            .starts_with("refused"));
        assert!(default.is_dir());
        std::fs::remove_dir_all(&host.home).ok();
        std::fs::remove_dir_all(bin).ok();
    }

    /// A fake CLI checks its argv and the folder variable, then signs out.
    #[test]
    fn a_fake_sign_out_runs_with_its_fixed_argv_in_that_folder() {
        use std::os::unix::fs::PermissionsExt;
        let bin = std::env::temp_dir().join(format!("oort-2878-logout-bin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&bin);
        std::fs::create_dir_all(&bin).unwrap();
        let host = profile_host("run", &bin);
        let dir = harness_profile::profile_root(&host.home).join("claude/회사");
        let claude = format!(
            "#!/bin/sh\n\
             [ \"$#\" = 2 ] && [ \"$1\" = auth ] && [ \"$2\" = logout ] || exit 9\n\
             [ \"$CLAUDE_CONFIG_DIR\" = '{}' ] || exit 8\n\
             echo 'Successfully logged out'\n",
            dir.display()
        );
        std::fs::write(bin.join("claude"), claude).unwrap();
        std::fs::set_permissions(bin.join("claude"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        let manager = PtyManager::default();
        let plan = plan_spawn(&logout_request("claude", "회사"), &host).unwrap();
        let sink = Arc::new(Recorder::default());
        manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        assert_eq!(sink.wait_exit(SLOW).code, Some(0), "{:?}", sink.text());
        std::fs::remove_dir_all(&host.home).ok();
        std::fs::remove_dir_all(bin).ok();
    }

    // --- pane signals (#2776) -------------------------------------------------

    /// A harness pane gets the socket, its id and a token; a hook line with
    /// that token reaches this pane's sink, and a line with another token, or
    /// one aimed at a shell pane, reaches nothing. Output that looks like a
    /// permission prompt is not a signal (ADR-0190 D4-b).
    #[test]
    fn a_hook_line_reaches_its_own_pane_and_output_never_does() {
        let dir = std::env::temp_dir().join(format!("oort-pty-sig-{}", std::process::id()));
        let sock = dir.join("hook.sock");
        let listener = pane_signal::bind(&sock).unwrap();
        let manager = Arc::new(PtyManager::default());
        manager.set_hook_socket(sock.clone());
        pane_signal::serve(listener, manager.clone());

        // The pane prints a fake permission prompt (output), then sends one
        // good line and one line carrying a wrong token, both via nc -U.
        let script = r#"echo 'Notification permission_prompt: Allow Bash? sk-ant-XXXX'
line() { printf '{"pane":%s,"token":"%s","source":"claude","event":"%s","detail":"permission_prompt"}\n' "$OORT_PANE_ID" "$1" "$2" | /usr/bin/nc -U "$OORT_PANE_HOOK_SOCK"; }
line "$OORT_PANE_TOKEN" Notification
line "not-the-token" Stop
echo "id=$OORT_PANE_ID tlen=${#OORT_PANE_TOKEN} done"
"#;
        let mut plan = sh(script);
        plan.hooks = Some("claude");
        let sink = Arc::new(Recorder::default());
        let id = manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        sink.wait_exit(SLOW);
        let text = sink.text();
        assert!(text.contains(&format!("id={id} tlen=32 done")), "{text:?}");
        let start = Instant::now();
        while sink.signals.lock().unwrap().is_empty() && start.elapsed() < SLOW {
            std::thread::sleep(Duration::from_millis(25));
        }
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(
            *sink.signals.lock().unwrap(),
            [PaneSignal::WaitingPermission],
            "only the line with this pane's token"
        );
        assert!(
            sink.reports.lock().unwrap().is_empty(),
            "a printed prompt is not a report"
        );

        // A shell pane gets no hook environment at all.
        let plan = sh(r#"echo "sock=[${OORT_PANE_HOOK_SOCK}] tok=[${OORT_PANE_TOKEN}]""#);
        let shell_sink = Arc::new(Recorder::default());
        manager
            .spawn(&plan, build_command(&plan, path_env()), shell_sink.clone())
            .unwrap();
        shell_sink.wait_exit(SLOW);
        assert!(
            shell_sink.text().contains("sock=[] tok=[]"),
            "{:?}",
            shell_sink.text()
        );
        pane_signal::remove(&sock);
    }

    /// #5579: a harness pane's program reports its status in band (OSC 7501,
    /// as Codex writes it: ST, and BEL as Claude Code writes it). The reader
    /// hands every byte to the page unchanged and only the scanner's closed
    /// reports to the sink. A title that spells a state is not a report, a
    /// report naming another program is not this pane's (design-review M1),
    /// and a shell pane printing the same bytes reports nothing (ADR-0190 D4-b).
    #[test]
    fn a_harness_pane_report_reaches_its_sink_and_the_bytes_stay() {
        let script = r#"printf 'start\033]7501;state=idle:app=codex\033\\'
printf '\033]7501;state=working:app=codex\033\\'
printf '\033]7501;state=blocked:app=codex:kind=permission\033\\'
printf 'Allow command? \033]0;state=done\007\n'
printf '\033]7501;state=done:app=claude-code\007'
printf '\033]7501;state=done\007'
printf '\033]7501;state=error:app=codex\033\\'
printf '\033]7501;state=clear\033\\end\n'
"#;
        let run = |hooks: bool| {
            let mut plan = sh(script);
            plan.hooks = hooks.then_some("codex");
            let manager = PtyManager::default();
            let sink = Arc::new(Recorder::default());
            manager
                .spawn(&plan, build_command(&plan, path_env()), sink.clone())
                .unwrap();
            assert_eq!(sink.wait_exit(SLOW).code, Some(0));
            sink
        };
        let harness = run(true);
        assert_eq!(
            *harness.reports.lock().unwrap(),
            [
                Some(PaneSignal::Ready),
                Some(PaneSignal::Working),
                Some(PaneSignal::WaitingPermission),
                // `done:app=claude-code` is another program's: dropped.
                Some(PaneSignal::TurnDone),
                Some(PaneSignal::TurnFailed),
                None,
            ]
        );
        assert!(harness.signals.lock().unwrap().is_empty(), "no hook path");
        let text = harness.text();
        for raw in [
            "start\x1b]7501;state=idle:app=codex\x1b\\",
            "\x1b]7501;state=blocked:app=codex:kind=permission\x1b\\",
            "Allow command? \x1b]0;state=done\x07",
            "\x1b]7501;state=clear\x1b\\end",
        ] {
            assert!(text.contains(raw), "{raw:?} not passed through: {text:?}");
        }

        let shell = run(false);
        assert!(shell.reports.lock().unwrap().is_empty(), "a shell pane");
        assert_eq!(shell.text(), text, "the same bytes either way");
    }

    /// xterm.js 6's answer to DA1 (`CSI c`).
    const DA1_ANSWER: &[u8] = b"\x1b[?1;2c";

    /// The page's xterm, as far as a program's probe can tell: it answers
    /// each DA1 through `PtyManager::write` synchronously inside `output`, so
    /// its answer follows the bytes the shell hands over. A reply the shell
    /// queued only after handing them over would come second.
    #[derive(Default)]
    struct Xterm {
        session: std::sync::OnceLock<(Weak<PtyManager>, u32)>,
        answered: Mutex<usize>,
        seen: Recorder,
    }

    impl PtySink for Xterm {
        fn output(&self, bytes: Vec<u8>) {
            self.seen.output(bytes);
            let asked = {
                let all = self.seen.bytes.lock().unwrap();
                all.windows(3).filter(|w| *w == b"\x1b[c").count()
            };
            let mut answered = self.answered.lock().unwrap();
            let Some((manager, id)) = self.session.get() else {
                return;
            };
            let Some(manager) = manager.upgrade() else {
                return;
            };
            while *answered < asked {
                let _ = manager.write(*id, DA1_ANSWER);
                *answered += 1;
            }
        }
        fn exit(&self, exit: PtyExit) {
            self.seen.exit(exit);
        }
        fn signal(&self, signal: PaneSignal) {
            self.seen.signal(signal);
        }
        fn report(&self, signal: Option<PaneSignal>) {
            self.seen.report(signal);
        }
    }

    /// A raw, echo-less program prints `probe` (printf text) once told to,
    /// then keeps the first `want` bytes of its input (or what came within
    /// 5 s). `harness` = a Claude pane, else a shell pane.
    fn probe(tag: &str, harness: bool, probe: &str, want: usize) -> (Vec<u8>, Arc<Xterm>) {
        let dir = std::env::temp_dir().join(format!("oort-pty-7501q-{}-{tag}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("input.bin");
        let script: &'static str = Box::leak(
            format!(
                "stty raw -echo min 0 time 50; printf 'ready'; head -c 1 >/dev/null; printf '{probe}'; head -c {want} > '{}'; printf 'read'",
                file.display()
            )
            .into_boxed_str(),
        );
        let mut plan = sh(script);
        plan.hooks = harness.then_some("claude");
        let manager = Arc::new(PtyManager::default());
        let sink = Arc::new(Xterm::default());
        let id = manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        let _ = sink.session.set((Arc::downgrade(&manager), id));
        sink.seen.wait_for("ready", SLOW);
        manager.write(id, b"g").unwrap();
        let exit = sink.seen.wait_exit(SLOW);
        assert_eq!(exit.code, Some(0), "{:?}", sink.seen.text());
        let got = std::fs::read(&file).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        (got, sink)
    }

    /// #5586: a harness pane answers its program's `OSC 7501 ; ?` with the
    /// fixed reply, once per query, and ahead of the page's DA1 answer (the
    /// order Claude Code's probe needs). The query's bytes still reach the
    /// page unchanged, and a query is neither a hook signal nor a report.
    #[test]
    fn a_harness_pane_answers_each_query_once_before_the_pages_da1() {
        let reply = program_status::REPLY;
        let (got, sink) = probe(
            "one",
            true,
            "\\033]7501;?\\007\\033[c",
            reply.len() + DA1_ANSWER.len(),
        );
        assert_eq!(
            got,
            [reply, DA1_ANSWER].concat(),
            "{:?}",
            String::from_utf8_lossy(&got)
        );
        assert!(
            sink.seen.text().contains("\x1b]7501;?\x07\x1b[c"),
            "passed through"
        );
        assert!(
            sink.seen.reports.lock().unwrap().is_empty(),
            "a query is no report"
        );
        assert!(
            sink.seen.signals.lock().unwrap().is_empty(),
            "nor a hook signal"
        );

        // Two queries (BEL, ST), two replies, then DA1.
        let (got, _) = probe(
            "two",
            true,
            "\\033]7501;?\\007\\033]7501;?\\033\\\\\\033[c",
            2 * reply.len() + DA1_ANSWER.len(),
        );
        assert_eq!(
            got,
            [reply, reply, DA1_ANSWER].concat(),
            "{:?}",
            String::from_utf8_lossy(&got)
        );
    }

    /// #5586: anything but the exact query gets no answer, a terminal-style
    /// reply included; and a shell pane, which reads no reports, never says
    /// it does. The program's first input is the page's DA1 answer.
    #[test]
    fn other_queries_and_shell_panes_get_no_answer() {
        let (got, _) = probe(
            "other",
            true,
            "\\033]7501;??\\007\\033]7501;?x\\007\\033]7501;?:states=idle\\007\\033]7500;?\\007\\033]10;?\\007\\033]7501;?\\030\\033[c",
            DA1_ANSWER.len(),
        );
        assert_eq!(got, DA1_ANSWER, "{:?}", String::from_utf8_lossy(&got));
        let (got, sink) = probe("shell", false, "\\033]7501;?\\007\\033[c", DA1_ANSWER.len());
        assert_eq!(got, DA1_ANSWER, "{:?}", String::from_utf8_lossy(&got));
        assert!(sink.seen.text().contains("\x1b]7501;?\x07\x1b[c"));
    }

    /// The reply joins the input queue under the same bound and accounting
    /// as the person's keystrokes, and holds it weakly: once the session is
    /// gone it writes nothing and the writer's channel closes as before.
    #[test]
    fn an_auto_reply_is_counted_bounded_and_ends_with_the_session() {
        let (input, keystrokes) = mpsc::channel::<Vec<u8>>();
        let input = Arc::new(input);
        let queued = Arc::new(AtomicUsize::new(0));
        let reply = AutoReply::new(&input, &queued);
        reply.send();
        assert_eq!(keystrokes.try_recv().unwrap(), program_status::REPLY);
        assert_eq!(queued.load(Ordering::Acquire), program_status::REPLY.len());
        // A child that is not reading: the queue is full, no reply.
        queued.store(MAX_QUEUED_WRITE_BYTES, Ordering::Release);
        reply.send();
        assert!(keystrokes.try_recv().is_err());
        assert_eq!(queued.load(Ordering::Acquire), MAX_QUEUED_WRITE_BYTES);
        queued.store(0, Ordering::Release);
        // The session drops its sender: the channel closes, the reply is gone.
        drop(input);
        assert!(matches!(
            keystrokes.try_recv(),
            Err(mpsc::TryRecvError::Disconnected)
        ));
        reply.send();
        assert_eq!(queued.load(Ordering::Acquire), 0);
    }

    /// #5586 brief 3: once answered, a Claude pane can say the same wait by
    /// both paths (a hook line and its OSC 7501 report). The shell keeps the
    /// two apart, each tagged by its path; the page lets the report win and
    /// notifies once (`paneStatus.test.ts` 「Claude 모양」, unchanged here).
    #[test]
    fn a_claude_pane_reports_by_both_paths_and_the_shell_keeps_them_apart() {
        let dir = std::env::temp_dir().join(format!("oort-pty-7501both-{}", std::process::id()));
        let sock = dir.join("hook.sock");
        let listener = pane_signal::bind(&sock).unwrap();
        let manager = Arc::new(PtyManager::default());
        manager.set_hook_socket(sock.clone());
        pane_signal::serve(listener, manager.clone());
        let script: &'static str = Box::leak(
            format!(
                r#"stty raw -echo min 0 time 50
line() {{ printf '{{"pane":%s,"token":"%s","source":"claude","event":"%s","detail":"%s"}}\n' "$OORT_PANE_ID" "$OORT_PANE_TOKEN" "$1" "$2" | /usr/bin/nc -U "$OORT_PANE_HOOK_SOCK"; }}
printf 'ready'; head -c 1 >/dev/null
printf '\033]7501;?\007\033[c'; head -c {} >/dev/null
line PermissionRequest none
printf '\033]7501;state=blocked:app=claude-code:kind=permission:msg=QWxsb3cgQmFzaD8=\007'
printf '\033]7501;state=working:app=claude-code\007'
line Notification permission_prompt
printf '\033]7501;state=done:app=claude-code\007'
line Stop none
printf 'end'
"#,
                program_status::REPLY.len() + DA1_ANSWER.len()
            )
            .into_boxed_str(),
        );
        let mut plan = sh(script);
        plan.hooks = Some("claude");
        let sink = Arc::new(Xterm::default());
        let id = manager
            .spawn(&plan, build_command(&plan, path_env()), sink.clone())
            .unwrap();
        let _ = sink.session.set((Arc::downgrade(&manager), id));
        sink.seen.wait_for("ready", SLOW);
        manager.write(id, b"g").unwrap();
        assert_eq!(
            sink.seen.wait_exit(SLOW).code,
            Some(0),
            "{:?}",
            sink.seen.text()
        );
        let start = Instant::now();
        while sink.seen.signals.lock().unwrap().len() < 3 && start.elapsed() < SLOW {
            std::thread::sleep(Duration::from_millis(25));
        }
        use PaneSignal::*;
        assert_eq!(
            *sink.seen.signals.lock().unwrap(),
            [WaitingPermission, WaitingPermission, TurnDone],
            "hook lines, on the hook path"
        );
        assert_eq!(
            *sink.seen.reports.lock().unwrap(),
            [Some(WaitingPermission), Some(Working), Some(TurnDone)],
            "OSC 7501, on the report path"
        );
        pane_signal::remove(&sock);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn personal_panes_never_register_sign_in_or_sign_out() {
        for program in [
            Program::Login {
                id: "codex".into(),
                method: LoginMethod::Device,
                profile: None,
            },
            Program::RemoteLogin {
                id: "codex".into(),
                method: LoginMethod::Browser,
                profile: "work".into(),
            },
            Program::Logout {
                id: "claude".into(),
                profile: None,
            },
            serde_json::from_value(serde_json::json!({
                "kind": "workHostCodexLogin", "owner": {
                    "slot": 1, "generation": "first", "workspaceId": "ws",
                    "memberId": "me", "hostId": "here", "origin": "https://team.example"
                }
            }))
            .unwrap(),
        ] {
            assert_eq!(personal_tool(&program), None);
        }
        assert_eq!(personal_tool(&Program::Shell), Some("shell"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn personal_panes_input_clears_only_hook_waits() {
        let plan = plan_spawn(&shell_request(None), &host("/bin".into())).unwrap();
        let manager = PtyManager::default();
        let life = Arc::new(crate::work_host::panes::Life::default());
        let sink = Arc::new(ChannelSink {
            life: Some(life.clone()),
            output: Channel::new(|_| Ok(())),
            exit: Channel::new(|_| Ok(())),
            signal: Channel::new(|_| Ok(())),
        });
        let id = manager
            .spawn(&plan, CommandBuilder::new("/bin/cat"), sink.clone())
            .unwrap();
        sink.signal(PaneSignal::WaitingPermission);
        manager.write(id, b"n").unwrap();
        let hook = life.test_activity();
        sink.report(Some(PaneSignal::WaitingInput));
        manager.write(id, b"n").unwrap();
        manager.kill(id).unwrap();
        assert_eq!(hook, Some("working"));
        assert_eq!(life.test_activity(), Some("needs_input"));
    }

    /// The page tells a hook from a report by the channel message alone
    /// (#5579): the shape `parsePaneSignalEvent` reads.
    #[test]
    fn the_channel_sink_tags_hooks_and_reports() {
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = seen.clone();
        let sink = ChannelSink {
            #[cfg(target_os = "macos")]
            life: None,
            output: Channel::new(|_| Ok(())),
            exit: Channel::new(|_| Ok(())),
            signal: Channel::new(move |body| {
                if let InvokeResponseBody::Json(json) = body {
                    log.lock().unwrap().push(json);
                }
                Ok(())
            }),
        };
        sink.signal(PaneSignal::WaitingPermission);
        sink.report(Some(PaneSignal::WaitingInput));
        sink.report(None);
        assert_eq!(
            *seen.lock().unwrap(),
            [
                r#"{"from":"hook","signal":"waiting-permission"}"#,
                r#"{"from":"report","signal":"waiting-input"}"#,
                r#"{"from":"report","signal":null}"#,
            ]
        );
    }

    #[test]
    fn a_signal_for_a_closed_or_unknown_pane_goes_nowhere() {
        let manager = PtyManager::default();
        assert!(!manager.deliver_signal(1, "", PaneSignal::TurnDone));
        assert!(!manager.deliver_signal(99, "abc", PaneSignal::TurnDone));
        assert!(tokens_match("abc", "abc"));
        assert!(!tokens_match("abc", "abd"));
        assert!(!tokens_match("abc", "abcd"));
    }
}
