// This Mac as a work host (ADR-0188 D2 · R1, #2778).
//
// The app carries `momo-workd` in a helper bundle,
// `Contents/Helpers/momo-workd.app` (`tauri.conf.json > bundle > macOS >
// files`, #3084), and starts its executable as its child. The helper has its
// own App ID and provisioning profile so a signed workd can hold the
// keychain-access-groups entitlement its data-protection host key needs,
// apart from this app's device-key group (ADR-0146 D-3). Five commands, all for the main webview's bundled
// origin only (`capabilities/work-host.json`):
//
//   work_host_status    what this Mac is: sidecar present, registered as which
//                       host, running, the heartbeat's last outcome, which ACP
//                       adapters were found
//   work_host_register  write the host config, `momo-workd register --token-stdin`
//                       with the owner's access token on the CHILD'S STDIN (never
//                       argv, env, a file or a log line), then start
//   work_host_start     `momo-workd run --control-socket …` if registered
//   work_host_stop      `shutdown` over the control socket, SIGTERM fallback
//   work_host_forget    stop, then `momo-workd forget` (key + state) and the
//                       config; the web has already revoked the row
//
// App ↔ workd is the user-only Unix socket `momo-workd` binds in a 0700
// folder, and nothing else (no TCP). workd checks the app's code signature on
// every connection; the app checks the other way by **pid**: the socket's peer
// (`LOCAL_PEERPID`) must be the child this app started from its own bundle,
// whose binary the app's signature seals. A process squatting on the path is
// not that child and is not believed.
//
// Every request also carries the run's control secret (#5619): `start` makes
// 32 random bytes for each child and writes them as one line on the CHILD'S
// STDIN (never argv, env, a file or a log line); the app adds them to a
// request only after the peer check above, so they never reach anyone but
// that child. workd acts on no request without them.
//
// Development builds (`debug_assertions`) are unsigned, so they keep the host
// key in a 0600 dev file and start workd with `--dev-unsigned-peer`. A release
// build never does either: its host key is the ThisDeviceOnly keychain item
// (ADR-0188 D2) and its workd checks this app's signature.

use std::io::{Read as _, Write as _};
use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _, PermissionsExt as _};
use std::os::unix::io::AsRawFd as _;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Manager;
use uuid::Uuid;

pub(crate) mod panes;

/// The sidecar's executable name (`CFBundleExecutable` of the helper bundle).
pub const SIDECAR_NAME: &str = "momo-workd";

/// The helper bundle, relative to the app's `Contents` folder
/// (`scripts/desktop/build_workd_sidecar.sh` builds it).
pub const HELPER_BUNDLE: &str = "Helpers/momo-workd.app";

/// One allowlist row: tool key the server names, workd adapter kind,
/// executable, fixed arguments (ADR-0188 §8.14 X2).
pub type AdapterRow = (
    &'static str,
    &'static str,
    &'static str,
    &'static [&'static str],
);

/// The ACP adapters workd can drive, by the executable name each installs.
/// Resolved on this Mac's PATH; only the absolute path goes into the config.
/// A row's arguments come from this table alone: `build_config` takes none,
/// so no webview request, server event or deep link can add any. A tool gets
/// a row only after its host adapter has passed measurement (ADR-0188 §8.14
/// X3) — Grok Build and Antigravity have none yet, and the shell still never
/// runs either (`harness_status.rs` sees them installed only).
pub const ADAPTERS: &[AdapterRow] = &[
    ("claude", "claude", "claude-agent-acp", &[]),
    ("codex", "codex", "codex-acp", &[]),
];

/// The folder remote sessions may open until a folder picker lands: a project
/// folder of its own under the home folder (ADR-0188 D6 허용 폴더; workd
/// refuses `/`, the home folder and anything above it).
pub const DEFAULT_WORK_FOLDER: &str = "oort-work";

/// Longest wait for `momo-workd register` (one HTTPS round trip plus a
/// keychain write that may show a system prompt).
const REGISTER_TIMEOUT: Duration = Duration::from_secs(90);
/// `momo-workd forget` after a register that did not finish.
const FORGET_TIMEOUT: Duration = Duration::from_secs(20);
const SOCKET_TIMEOUT: Duration = Duration::from_secs(2);
/// `share_session` waits for workd's own HTTP call to the server (workd times that out at
/// 30 s). A shorter wait here would reject while the request is still in flight, and a later
/// `{shared:false}` could be overtaken by that late summary (#2867 security review).
const SHARE_SOCKET_TIMEOUT: Duration = Duration::from_secs(35);
const STOP_TIMEOUT: Duration = Duration::from_secs(8);

/// Names the app's data folder to `momo-workd run`, which closes it to the
/// agents it starts (`server-rust/bins/momo-workd/src/protected.rs`). In the
/// environment, not an argument: a helper that does not know it still starts.
const APP_DATA_ENV: &str = "MOMO_WORKD_APP_DATA_DIR";

/// Where everything lives, under the app's data folder.
#[derive(Debug, Clone)]
pub struct Layout {
    pub app_data: PathBuf,
    pub root: PathBuf,
    pub config: PathBuf,
    pub state: PathBuf,
    /// Which account registered this Mac (ADR-0227 마3-23): its slot (2..9),
    /// the generation that filled the slot, and the host id it was written
    /// for. No file: slot 1 or a registration made before account slots — the
    /// registration's own owner identity then decides alone.
    pub owner_slot: PathBuf,
    pub dev_key: PathBuf,
    pub socket: PathBuf,
    pub log: PathBuf,
    pub work_folder: PathBuf,
}

impl Layout {
    pub fn new(app_data: &Path, home: &Path) -> Self {
        let root = app_data.join("work-host");
        Self {
            app_data: app_data.to_path_buf(),
            config: root.join("workd.json"),
            state: root.join("state").join("host.json"),
            owner_slot: root.join("owner-slot"),
            dev_key: root.join("keys").join("host.key"),
            socket: root.join("workd.sock"),
            log: root.join("workd.log"),
            work_folder: home.join(DEFAULT_WORK_FOLDER),
            root,
        }
    }

    /// Create the private folder (0700) — the control socket's fence 1.
    fn ensure_root(&self) -> Result<(), String> {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.root)
            .map_err(|error| format!("work-host folder: {error}"))?;
        std::fs::set_permissions(&self.root, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("work-host folder: {error}"))
    }
}

/// What registration left behind (`momo-workd`'s state file), as far as the
/// webview needs it. Never the public key.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Registered {
    pub host_id: String,
    pub workspace_id: String,
    pub owner_member_id: String,
    pub server_url: String,
    /// The account slot and its generation that registered it (ADR-0227
    /// 마3-23), when a record of them belongs to this registration; `None`
    /// otherwise (slot 1, a registration from before account slots, or a
    /// record that cannot be read) — the owner identity above then decides.
    pub account_slot: Option<u8>,
    pub account_generation: Option<String>,
    /// An owner record is there and cannot be read (code r3 High 6): no
    /// account passes for the owner, and clearing is all that is taken.
    pub owner_record_unreadable: bool,
}

/// The account a work-host command comes from (ADR-0227 마3-23, #6176): its
/// slot, the generation that filled the slot, and its identity. A slot number
/// is reused by the next account added; the generation and the identity are
/// not, so another account in a reused slot never passes for the owner.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OwnerClaim {
    pub slot: u8,
    pub generation: String,
    pub workspace_id: String,
    pub member_id: String,
    /// The server origin the account signed in on (code r3 High 5): an
    /// account on another server with the same ids is not the owner.
    pub origin: String,
    /// The registration the screen judged this command against, when it
    /// names one: a registration replaced since is refused, not acted on.
    #[serde(default)]
    pub host_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdapterFound {
    pub key: String,
    pub executable: String,
    pub found: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Heartbeat {
    pub last_ok_at_ms: Option<i64>,
    pub failing: bool,
}

/// `work_host_status`'s answer.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalStatus {
    /// This build carries a real `momo-workd` next to the app.
    pub sidecar: bool,
    pub registered: Option<Registered>,
    /// A state file that is there and cannot be read (code r3 High 6): not
    /// "not registered" — a new registration is refused, clearing is taken.
    pub registration_unreadable: bool,
    pub running: bool,
    /// The heartbeat as workd reports it; `None` when it is not running or
    /// did not answer on the control socket.
    pub heartbeat: Option<Heartbeat>,
    pub adapters: Vec<AdapterFound>,
    /// The tool keys configured in `workd.json` when this Mac is registered (#7463).
    /// `None` when not registered or the config file cannot be read (`unknown` in readiness).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
    pub work_folder: String,
    pub display_name_suggestion: String,
}

/// `work_host_sync_tools`'s answer (#7704): tool keys only and whether the
/// host is running. Never paths, versions, or account identifiers.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolsSynced {
    pub allowed_tools: Vec<String>,
    pub running: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterRequest {
    pub server_url: String,
    pub workspace_id: String,
    pub display_name: String,
    /// The owner's access token. Handed to the child's environment for the one
    /// `register` request and dropped.
    pub access_token: String,
    /// The account registering this Mac (ADR-0227 마3-23). Absent: the
    /// single-login build's call, slot 1.
    #[serde(default)]
    pub owner: Option<OwnerClaim>,
}

/// Never prints the token (#2778 security review M3).
impl std::fmt::Debug for RegisterRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RegisterRequest")
            .field("server_url", &self.server_url)
            .field("workspace_id", &self.workspace_id)
            .field("display_name", &self.display_name)
            .field("owner", &self.owner)
            .field("access_token", &"<redacted>")
            .finish()
    }
}

impl std::fmt::Debug for WorkHostState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("WorkHostState")
    }
}

/// The running child, if any, and the one-registration-at-a-time lock (two
/// concurrent registers would both pass `already_registered`; security L5).
#[derive(Default)]
pub struct WorkHostState {
    pub(crate) panes: std::sync::Arc<panes::Registry>,
    child: Mutex<Option<Running>>,
    registering: Mutex<()>,
}

/// The child and the control secret it was handed (#5619).
struct Running {
    child: Child,
    secret: String,
}

/// Who a control-socket request is for: the child's pid, which the socket's
/// peer must be, and the secret the request carries once it is (#5619). No
/// `Debug`: the secret is never formatted.
pub struct WorkdPeer {
    pub pid: u32,
    secret: String,
}

impl WorkdPeer {
    pub fn new(pid: u32, secret: String) -> Self {
        Self { pid, secret }
    }
}

impl WorkHostState {
    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Running>> {
        self.child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The running child, reaping one that has exited.
    fn running(&self) -> Option<WorkdPeer> {
        let mut guard = self.lock();
        let alive = match guard.as_mut() {
            Some(running) => matches!(running.child.try_wait(), Ok(None)),
            None => false,
        };
        if !alive {
            *guard = None;
        }
        guard
            .as_ref()
            .map(|running| WorkdPeer::new(running.child.id(), running.secret.clone()))
    }

    /// SIGTERM and wait; used when the app exits.
    pub fn stop_now(&self) {
        if let Some(Running { mut child, .. }) = self.lock().take() {
            // SAFETY: plain syscall on our own child.
            unsafe {
                libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
            }
            let deadline = Instant::now() + STOP_TIMEOUT;
            while Instant::now() < deadline {
                if !matches!(child.try_wait(), Ok(None)) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

// ---- pure pieces (tested) -----------------------------------------------------

/// A Mach-O (thin or universal) rather than a build placeholder script.
pub fn is_mach_o(path: &Path) -> bool {
    let mut magic = [0u8; 4];
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    if file.read_exact(&mut magic).is_err() {
        return false;
    }
    matches!(
        u32::from_be_bytes(magic),
        0xfeed_facf | 0xcffa_edfe | 0xcafe_babe | 0xbeba_feca | 0xfeed_face | 0xcefa_edfe
    )
}

/// `momo-workd` inside this app's helper bundle. A debug build that runs
/// outside a bundle (`cargo tauri dev`) may name a built binary with
/// `MOMO_WORKD_BIN`; a release build never reads that variable.
pub fn sidecar_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let path = helper_executable(&exe)?;
    if is_mach_o(&path) {
        return Some(path);
    }
    if cfg!(debug_assertions) {
        let dev = PathBuf::from(std::env::var_os("MOMO_WORKD_BIN")?);
        return (dev.is_absolute() && is_mach_o(&dev)).then_some(dev);
    }
    None
}

/// `<app>/Contents/Helpers/momo-workd.app/Contents/MacOS/momo-workd` for the
/// app executable `<app>/Contents/MacOS/<exe>`.
pub fn helper_executable(exe: &Path) -> Option<PathBuf> {
    let contents = exe.parent()?.parent()?;
    Some(
        contents
            .join(HELPER_BUNDLE)
            .join("Contents/MacOS")
            .join(SIDECAR_NAME),
    )
}

pub fn find_adapters(search_path: &std::ffi::OsString) -> Vec<AdapterFound> {
    ADAPTERS
        .iter()
        .map(|(key, _, executable, _)| {
            let found = crate::harness_path::find_on_path(executable, search_path);
            AdapterFound {
                key: key.to_string(),
                executable: found
                    .as_ref()
                    .map(|path| path.display().to_string())
                    .unwrap_or_else(|| executable.to_string()),
                found: found.is_some(),
            }
        })
        .collect()
}

/// `https://…` origin, or `http://` to loopback — workd's own rule, checked
/// here first so the person gets the sentence before a child is started.
pub fn validate_server_url(raw: &str) -> Result<String, String> {
    let url = url::Url::parse(raw.trim()).map_err(|_| "server_url_invalid".to_string())?;
    let loopback = matches!(
        url.host_str(),
        Some("localhost") | Some("127.0.0.1") | Some("[::1]")
    );
    // Plain http to loopback is a development server only: in a release build
    // another local user could listen there and take the owner's token
    // (#2778 security review L1).
    let scheme_ok =
        url.scheme() == "https" || (url.scheme() == "http" && loopback && cfg!(debug_assertions));
    let origin_only = (url.path().is_empty() || url.path() == "/")
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none();
    if !scheme_ok || !origin_only {
        return Err("server_url_invalid".to_string());
    }
    Ok(url.origin().ascii_serialization())
}

/// The config `momo-workd` reads. Everything in it is the owner's own
/// statement about this Mac; nothing comes from the server.
pub fn build_config(
    layout: &Layout,
    server_url: &str,
    workspace_id: &str,
    display_name: &str,
    adapters: &[AdapterFound],
) -> Result<Value, String> {
    let workspace_id = uuid_shape(workspace_id).ok_or("workspace_id_invalid")?;
    let name = display_name.trim();
    if !(1..=80).contains(&name.chars().count()) {
        return Err("display_name_invalid".to_string());
    }
    let tools = configured_tools(adapters)?;
    Ok(json!({
        "server_url": validate_server_url(server_url)?,
        "workspace_id": workspace_id,
        "display_name": name,
        "state_path": layout.state,
        "working_directory": layout.work_folder,
        "tools": tools,
    }))
}

fn configured_tools(adapters: &[AdapterFound]) -> Result<serde_json::Map<String, Value>, String> {
    let tools = allowed_tools(ADAPTERS, adapters);
    if tools.is_empty() {
        return Err("no_acp_adapter".to_string());
    }
    Ok(tools)
}

/// Rewrite only `tools` in an existing `workd.json` using the closed `ADAPTERS`
/// table (#7704). Refuses when the resulting allowlist would be empty, leaving
/// the existing config untouched.
fn rewrite_config_tools(
    existing: &str,
    adapters: &[AdapterFound],
) -> Result<(Value, Vec<String>), String> {
    let mut value: Value =
        serde_json::from_str(existing).map_err(|_| "work_host_config_unreadable".to_string())?;
    let Some(fields) = value.as_object_mut() else {
        return Err("work_host_config_unreadable".to_string());
    };
    let tools = configured_tools(adapters).map_err(|_| "sync_tools_empty".to_string())?;
    let mut keys: Vec<String> = tools.keys().cloned().collect();
    keys.sort();
    fields.insert("tools".into(), Value::Object(tools));
    Ok((value, keys))
}

/// The config's `tools`: each row of `table` whose adapter was found, with
/// the row's own fixed arguments (none: no `args` key, as before).
fn allowed_tools(
    table: &[AdapterRow],
    adapters: &[AdapterFound],
) -> serde_json::Map<String, Value> {
    let mut tools = serde_json::Map::new();
    for (key, kind, _, fixed_args) in table {
        if let Some(found) = adapters.iter().find(|a| a.key == *key && a.found) {
            let mut line = json!({"adapter": kind, "executable": found.executable});
            if !fixed_args.is_empty() {
                line["args"] = json!(fixed_args);
            }
            tools.insert(key.to_string(), line);
        }
    }
    tools
}

fn uuid_shape(raw: &str) -> Option<String> {
    let raw = raw.trim().to_ascii_lowercase();
    let groups: Vec<&str> = raw.split('-').collect();
    let lengths = [8, 4, 4, 4, 12];
    (groups.len() == 5
        && groups
            .iter()
            .zip(lengths)
            .all(|(g, n)| g.len() == n && g.chars().all(|c| c.is_ascii_hexdigit())))
    .then_some(raw)
}

/// The arguments `run` gets. Development builds add the two dev flags; a
/// release build never does.
pub fn run_args(layout: &Layout, development: bool) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = vec![
        "run".into(),
        "--config".into(),
        layout.config.clone().into(),
        "--control-socket".into(),
        layout.socket.clone().into(),
    ];
    if development {
        args.extend([
            "--dev-key-file".into(),
            layout.dev_key.clone().into(),
            "--dev-unsigned-peer".into(),
        ]);
    }
    args
}

fn key_args(layout: &Layout, development: bool) -> Vec<std::ffi::OsString> {
    if development {
        vec!["--dev-key-file".into(), layout.dev_key.clone().into()]
    } else {
        Vec::new()
    }
}

/// The child's whole environment: the few variables workd needs, and PATH so
/// the adapters (Node scripts) find `node`. Nothing else of the app's.
fn child_env() -> Vec<(String, std::ffi::OsString)> {
    let mut env: Vec<(String, std::ffi::OsString)> =
        ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG"]
            .iter()
            .filter_map(|name| std::env::var_os(name).map(|value| (name.to_string(), value)))
            .collect();
    env.push(("PATH".into(), crate::harness_path::current_search_path()));
    env.push(("MOMO_WORKD_LOG".into(), "info".into()));
    env
}

fn read_registered(layout: &Layout) -> Option<Registered> {
    match registration(layout) {
        Registration::Present(registered) => Some(registered),
        Registration::Absent | Registration::Unreadable => None,
    }
}

/// What the state file says (ADR-0227 마3-23): nothing registered, a
/// registration, or a file that is there and cannot be read — which is not
/// "nothing registered" (I-5).
enum Registration {
    Absent,
    Present(Registered),
    Unreadable,
}

fn read_configured_tools(layout: &Layout) -> Option<Vec<String>> {
    let raw = std::fs::read_to_string(&layout.config).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let fields = value.get("tools").and_then(Value::as_object)?;
    let mut keys: Vec<String> = fields.keys().cloned().collect();
    keys.sort();
    Some(keys)
}

fn registration(layout: &Layout) -> Registration {
    let raw = match std::fs::read_to_string(&layout.state) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Registration::Absent,
        Err(_) => return Registration::Unreadable,
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return Registration::Unreadable;
    };
    let field = |name: &str| value.get(name)?.as_str().map(str::to_string);
    let (Some(host_id), Some(workspace_id), Some(owner_member_id), Some(server_url)) = (
        field("host_id"),
        field("workspace_id"),
        field("owner_member_id"),
        field("server_url"),
    ) else {
        return Registration::Unreadable;
    };
    let (account_slot, account_generation, owner_record_unreadable) =
        match read_owner_record(layout, &host_id) {
            OwnerRecord::Slot { slot, generation } => (Some(slot), Some(generation), false),
            OwnerRecord::None => (None, None, false),
            OwnerRecord::Unreadable => (None, None, true),
        };
    Registration::Present(Registered {
        host_id,
        workspace_id,
        owner_member_id,
        server_url,
        account_slot,
        account_generation,
        owner_record_unreadable,
    })
}

/// The owner record next to a registration (ADR-0227 마3-23).
#[derive(Debug, Clone, PartialEq, Eq)]
enum OwnerRecord {
    /// No record for this registration: slot 1, a registration from before
    /// account slots, or a record left by an earlier registration.
    None,
    Slot {
        slot: u8,
        generation: String,
    },
    /// There, and not readable as one: no account is taken for its owner.
    Unreadable,
}

fn read_owner_record(layout: &Layout, host_id: &str) -> OwnerRecord {
    let raw = match std::fs::read_to_string(&layout.owner_slot) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return OwnerRecord::None,
        Err(_) => return OwnerRecord::Unreadable,
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return OwnerRecord::Unreadable;
    };
    let slot = value
        .get("slot")
        .and_then(Value::as_u64)
        .and_then(|slot| u8::try_from(slot).ok())
        .filter(|slot| (2..=9).contains(slot));
    let generation = value
        .get("generation")
        .and_then(Value::as_str)
        .filter(|generation| !generation.is_empty());
    match (
        slot,
        generation,
        value.get("hostId").and_then(Value::as_str),
    ) {
        // Written for another registration (a build without account slots
        // forgot and registered again since): not this registration's owner.
        (_, _, Some(recorded)) if !recorded.eq_ignore_ascii_case(host_id) => OwnerRecord::None,
        (Some(slot), Some(generation), Some(_)) => OwnerRecord::Slot {
            slot,
            generation: generation.to_string(),
        },
        _ => OwnerRecord::Unreadable,
    }
}

/// The work-host commands run only for the account that registered this Mac
/// (ADR-0227 마3-23): the caller's identity must be the registration's owner,
/// and where the owner's slot and generation are recorded, those too — so an
/// account added later into the same slot number is refused. `orphan` is
/// forget only: clearing a registration whose account is no longer on this
/// device, from any account, the one thing a non-owner may do. Nothing
/// registered: nothing to guard. A state file that cannot be read: only that
/// clearing.
fn check_owner(layout: &Layout, claim: Option<&OwnerClaim>) -> Result<(), String> {
    if claim.is_some_and(|claim| !(1..=9).contains(&claim.slot)) {
        return Err("account_slot_invalid".to_string());
    }
    let registered = match registration(layout) {
        Registration::Absent => return Ok(()),
        Registration::Unreadable => return Err("work_host_unreadable".to_string()),
        Registration::Present(registered) => registered,
    };
    // The registration the screen judged the command against (code r3 High
    // 5): one replaced since is not acted on. A clearing must name it.
    let named = claim.and_then(|claim| claim.host_id.as_deref());
    if named.is_some_and(|named| !named.eq_ignore_ascii_case(&registered.host_id)) {
        return Err("work_host_changed".to_string());
    }
    if claim.is_some_and(|account| owns_registration(account, &registered)) {
        Ok(())
    } else {
        Err("work_host_other_account".into())
    }
}

fn owns_registration(account: &OwnerClaim, registered: &Registered) -> bool {
    !registered.owner_record_unreadable
        && origin_of(&account.origin)
            .is_some_and(|origin| Some(origin) == origin_of(&registered.server_url))
        && account
            .workspace_id
            .eq_ignore_ascii_case(&registered.workspace_id)
        && account
            .member_id
            .eq_ignore_ascii_case(&registered.owner_member_id)
        && registered
            .account_generation
            .as_ref()
            .is_none_or(|generation| {
                registered.account_slot == Some(account.slot) && generation == &account.generation
            })
}

/// Unlike registration, A3a requires an existing, named host. Refuse
/// links before reading either record, including a dangling legacy slot.
fn check_login_owner(layout: &Layout, owner: &OwnerClaim) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt as _;

    if owner.generation.is_empty()
        || owner
            .host_id
            .as_deref()
            .and_then(|id| Uuid::parse_str(id).ok())
            .is_none()
    {
        return Err("work_host_changed".into());
    }
    // SAFETY: geteuid has no preconditions.
    let uid = unsafe { libc::geteuid() };
    for path in [&layout.state, &layout.owner_slot] {
        match std::fs::symlink_metadata(path) {
            Ok(meta) if meta.is_file() && meta.uid() == uid && meta.mode() & 0o022 == 0 => {}
            Err(error)
                if path == &layout.owner_slot && error.kind() == std::io::ErrorKind::NotFound => {}
            _ => return Err("work_host_unreadable".into()),
        }
    }
    check_owner(layout, Some(owner))
}

fn check_orphan(
    layout: &Layout,
    host_id: Option<&str>,
    read_accounts: impl FnOnce() -> Result<Vec<OwnerClaim>, String>,
) -> Result<(), String> {
    match registration(layout) {
        Registration::Present(registered) => {
            if !host_id.is_some_and(|id| id.eq_ignore_ascii_case(&registered.host_id)) {
                return Err("work_host_changed".into());
            }
            if !registered.owner_record_unreadable
                && read_accounts()?
                    .iter()
                    .any(|account| owns_registration(account, &registered))
            {
                return Err("work_host_changed".into());
            }
        }
        Registration::Absent => return Err("work_host_changed".into()),
        Registration::Unreadable if host_id.is_some() => return Err("work_host_changed".into()),
        Registration::Unreadable => {}
    }
    Ok(())
}

/// The origin of an absolute URL, or `None`.
fn origin_of(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw.trim()).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

/// A new control secret for one `run` (#5619): 32 bytes from the OS random
/// source as 64 lower-case hex digits, the shape workd accepts.
fn control_secret() -> std::io::Result<String> {
    let mut bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(hex::encode(bytes))
}

/// The pid behind a connected Unix socket (macOS `LOCAL_PEERPID`).
fn peer_pid(stream: &UnixStream) -> Option<u32> {
    let mut pid: libc::pid_t = 0;
    let mut length = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    // SAFETY: a connected AF_UNIX socket and a writable pid_t.
    let status = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut length,
        )
    };
    (status == 0 && pid > 0).then_some(pid as u32)
}

/// One request on the control socket, believed only if the peer is `peer`.
pub fn ask_workd(socket: &Path, peer: &WorkdPeer, op: &str) -> Result<Value, String> {
    ask_workd_request(socket, peer, &json!({ "op": op })).map_err(|error| match error {
        WorkdError::Refused(_) => "socket_refused".to_string(),
        WorkdError::Socket(code) => code,
    })
}

/// Why a control-socket request failed: the socket itself, or workd's own
/// `{"ok":false,"error":…}` (R2 needs the reason: `root_already_pinned`,
/// `revocation_signature_invalid`, …).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkdError {
    Socket(String),
    Refused(String),
}

impl WorkdError {
    pub fn code(&self) -> String {
        match self {
            WorkdError::Socket(code) => code.clone(),
            WorkdError::Refused(code) => format!("workd_refused: {code}"),
        }
    }
}

/// One JSON request on the control socket (ADR-0146 개정 D-6·D-7 `pin_root`,
/// `revoke_device`), believed only if the peer is `peer`.
pub fn ask_workd_request(
    socket: &Path,
    peer: &WorkdPeer,
    request: &Value,
) -> Result<Value, WorkdError> {
    ask_workd_request_within(socket, peer, request, SOCKET_TIMEOUT)
}

/// [`ask_workd_request`] with an explicit wait, for the one op that outlasts a local read.
pub fn ask_workd_request_within(
    socket: &Path,
    peer: &WorkdPeer,
    request: &Value,
    timeout: Duration,
) -> Result<Value, WorkdError> {
    let socket_error = |code: &str| WorkdError::Socket(code.to_string());
    let mut stream = UnixStream::connect(socket).map_err(|_| socket_error("socket_unavailable"))?;
    if peer_pid(&stream) != Some(peer.pid) {
        return Err(socket_error("socket_peer_not_our_child"));
    }
    // #5619: the secret goes on only now, to the peer just checked.
    let mut request = request.clone();
    let Some(fields) = request.as_object_mut() else {
        return Err(socket_error("socket_write_failed"));
    };
    fields.insert("auth".into(), Value::String(peer.secret.clone()));
    stream.set_read_timeout(Some(timeout)).ok();
    stream.set_write_timeout(Some(timeout)).ok();
    let mut line = serde_json::to_vec(&request).map_err(|_| socket_error("socket_write_failed"))?;
    line.push(b'\n');
    stream
        .write_all(&line)
        .map_err(|_| socket_error("socket_write_failed"))?;
    let mut out = String::new();
    stream
        .take(64 * 1024)
        .read_to_string(&mut out)
        .map_err(|_| socket_error("socket_read_failed"))?;
    let value: Value =
        serde_json::from_str(out.trim()).map_err(|_| socket_error("socket_no_answer"))?;
    if value.get("ok") != Some(&Value::Bool(true)) {
        let reason = value
            .get("error")
            .and_then(Value::as_str)
            .filter(|code| {
                !code.is_empty()
                    && code.len() <= 64
                    && code.chars().all(|c| c.is_ascii_lowercase() || c == '_')
            })
            .unwrap_or("unknown");
        return Err(WorkdError::Refused(reason.to_string()));
    }
    Ok(value)
}

/// The folder workd keeps a remote-work account in: `<state>/profiles/<harness>/<label>`
/// (`state` = beside `host.json`, ADR-0191 D1 A lane). Pure; the disk is
/// workd's to make and check.
pub fn expected_remote_profile_dir(layout: &Layout, harness: &str, label: &str) -> PathBuf {
    layout
        .root
        .join("state")
        .join("profiles")
        .join(harness)
        .join(label)
}

fn set_remote_profile_request(harness: &str, label: Option<&str>) -> Value {
    json!({ "op": "set_remote_profile", "harness": harness, "label": label })
}

/// `prepare_remote_profile`'s `path`, believed only when it is exactly the
/// folder this app computes itself.
fn accepted_remote_profile_dir(
    layout: &Layout,
    harness: &str,
    label: &str,
    answer: &Value,
) -> Result<PathBuf, WorkdError> {
    let expected = expected_remote_profile_dir(layout, harness, label);
    match answer.get("path").and_then(Value::as_str) {
        Some(path) if Path::new(path) == expected => Ok(expected),
        _ => Err(WorkdError::Socket("profile_path_unexpected".into())),
    }
}

/// What the webview may name: a harness that has profiles and a label the
/// local profile rules accept. Refused here with workd's own words, so a bad
/// value never reaches the socket.
fn check_remote_profile_args(harness: &str, label: Option<&str>) -> Result<(), WorkdError> {
    if crate::harness_profile::harness_env(harness).is_err() {
        return Err(WorkdError::Refused("unknown_harness".into()));
    }
    if let Some(label) = label {
        if crate::harness_profile::check_label(label).is_err() {
            return Err(WorkdError::Refused("invalid_label".into()));
        }
    }
    Ok(())
}

/// The A-lane folder and its variable for a sign-in PTY or a status probe:
/// `prepare_remote_profile` through the code-signed socket, then only the
/// path this app computed itself.
pub fn remote_profile_for_pty(
    app: &tauri::AppHandle,
    harness: &str,
    label: &str,
) -> Result<(&'static str, PathBuf), String> {
    let env = crate::harness_profile::harness_env(harness)?;
    let state = app.state::<WorkHostState>();
    let service = service(app, &state)?;
    let dir = service
        .prepare_remote_profile(harness, label)
        .map_err(|error| error_code(&error))?;
    Ok((env, dir))
}

/// What the webview branches on: workd's refusal label, or the socket code.
fn error_code(error: &WorkdError) -> String {
    match error {
        WorkdError::Socket(code) | WorkdError::Refused(code) => code.clone(),
    }
}

/// What the running workd says about R2 trust (`status.humanSignatures`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostTrust {
    pub host_id: String,
    pub workspace_id: String,
    pub owner_member_id: String,
    /// `None`: nothing pinned yet (or a workd from before #3024).
    pub root_key_id: Option<String>,
    /// The pinned root's public key (#3078). `None`: nothing pinned, or a
    /// workd from before #3078 (then only the id can be compared).
    pub root_public_key: Option<String>,
    /// Whether this host enforces device signatures now (#3117).
    pub signatures_required: bool,
    /// What the server last said (`humanControlSignatureRequired`); `None`
    /// before its first answer, or a workd from before #3117.
    pub server_requires_signatures: Option<bool>,
    /// Why it enforces: `config` · `server` · `unreadable` (#3117). `None`
    /// when it does not, or a workd from before #3117.
    pub signatures_required_by: Option<String>,
}

impl HostTrust {
    /// R2 on this host, as the app should say it (#3117):
    /// `enforced` — the host refuses unsigned spawns, inputs and allows;
    /// `server_only` — the server requires signatures, this host does not
    /// enforce them yet (no root pinned here; it latches after `pin_root`);
    /// `off` — neither.
    pub fn signature_enforcement(&self) -> &'static str {
        if self.signatures_required {
            "enforced"
        } else if self.server_requires_signatures == Some(true) {
            "server_only"
        } else {
            "off"
        }
    }
}

pub fn host_trust_of(status: &Value) -> Option<HostTrust> {
    let field = |name: &str| status.get(name)?.as_str().map(str::to_string);
    Some(HostTrust {
        host_id: field("hostId")?,
        workspace_id: field("workspaceId")?,
        owner_member_id: field("ownerMemberId")?,
        root_key_id: status["humanSignatures"]["rootKeyId"]
            .as_str()
            .map(str::to_string),
        root_public_key: status["humanSignatures"]["rootPublicKey"]
            .as_str()
            .map(str::to_string),
        signatures_required: status["humanSignatures"]["required"].as_bool() == Some(true),
        server_requires_signatures: status["humanSignatures"]["serverRequired"].as_bool(),
        signatures_required_by: status["humanSignatures"]["requiredBy"]
            .as_str()
            .filter(|by| matches!(*by, "config" | "server" | "unreadable"))
            .map(str::to_string),
    })
}

fn heartbeat_of(status: &Value) -> Heartbeat {
    Heartbeat {
        last_ok_at_ms: status["heartbeat"]["lastOkAtMs"].as_i64(),
        failing: status["heartbeat"]["failing"].as_bool().unwrap_or(true),
    }
}

fn host_name() -> String {
    let mut buffer = [0u8; 256];
    // SAFETY: a writable buffer of the stated length.
    let status = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) };
    if status != 0 {
        return "Mac".to_string();
    }
    let end = buffer.iter().position(|b| *b == 0).unwrap_or(buffer.len());
    let name = String::from_utf8_lossy(&buffer[..end]).to_string();
    let name = name.trim_end_matches(".local").trim();
    if name.is_empty() {
        "Mac".to_string()
    } else {
        name.chars().take(80).collect()
    }
}

// ---- the service -------------------------------------------------------------

pub struct Service<'a> {
    pub layout: Layout,
    pub sidecar: Option<PathBuf>,
    pub development: bool,
    pub state: &'a WorkHostState,
}

impl Service<'_> {
    pub fn status(&self) -> LocalStatus {
        let running = self.state.running();
        let heartbeat = running
            .as_ref()
            .and_then(|peer| ask_workd(&self.layout.socket, peer, "status").ok())
            .map(|status| heartbeat_of(&status));
        // Absent, a registration, or a state file that cannot be read — three
        // answers the screen tells apart (code r3 High 6).
        let (registered, registration_unreadable) = match registration(&self.layout) {
            Registration::Absent => (None, false),
            Registration::Present(registered) => (Some(registered), false),
            Registration::Unreadable => (None, true),
        };
        let allowed_tools = if registered.is_some() {
            read_configured_tools(&self.layout)
        } else {
            None
        };
        LocalStatus {
            sidecar: self.sidecar.is_some(),
            registered,
            registration_unreadable,
            running: running.is_some(),
            heartbeat,
            adapters: find_adapters(&crate::harness_path::current_search_path()),
            allowed_tools,
            work_folder: self.layout.work_folder.display().to_string(),
            display_name_suggestion: host_name(),
        }
    }

    /// The running workd's R2 view, or `None` when it is not running.
    pub fn host_trust(&self) -> Result<Option<HostTrust>, WorkdError> {
        let Some(peer) = self.state.running() else {
            return Ok(None);
        };
        let status = ask_workd_request(&self.layout.socket, &peer, &json!({ "op": "status" }))?;
        Ok(host_trust_of(&status))
    }

    /// `pin_root` (ADR-0146 D-6 ①): the root's public half, once. `Ok(true)`
    /// pinned now, `Ok(false)` the same key was already pinned.
    pub fn pin_root(&self, key_id: &str, public_key: &str) -> Result<bool, WorkdError> {
        let peer = self
            .state
            .running()
            .ok_or_else(|| WorkdError::Socket("not_running".into()))?;
        let answer = ask_workd_request(
            &self.layout.socket,
            &peer,
            &json!({ "op": "pin_root", "keyId": key_id, "alg": "p256", "publicKey": public_key }),
        )?;
        Ok(answer.get("pinned") == Some(&Value::Bool(true)))
    }

    /// `revoke_device` (ADR-0146 D-7): a root-signed letter, straight to the
    /// host — the server cannot hide it.
    pub fn revoke_device(&self, revocation: &Value) -> Result<(), WorkdError> {
        let peer = self
            .state
            .running()
            .ok_or_else(|| WorkdError::Socket("not_running".into()))?;
        ask_workd_request(
            &self.layout.socket,
            &peer,
            &json!({ "op": "revoke_device", "revocation": revocation }),
        )
        .map(|_| ())
    }

    /// `reset_signature_requirement` (#3117): lower the latch the server's
    /// word set. Answers whether the host still requires signatures (its own
    /// config can). Called only after the native dialog
    /// ([`crate::device_key::reset_after_confirm`], #3129).
    pub fn reset_signature_requirement(&self) -> Result<bool, WorkdError> {
        let peer = self
            .state
            .running()
            .ok_or_else(|| WorkdError::Socket("not_running".into()))?;
        let answer = ask_workd_request(
            &self.layout.socket,
            &peer,
            &json!({ "op": "reset_signature_requirement" }),
        )?;
        Ok(answer.get("required") == Some(&Value::Bool(true)))
    }

    /// `set_remote_profile` (#3033/#3157): this Mac's 「원격 작업」 account for
    /// one harness (`None` clears it). The choice lives in workd's state, never
    /// in a spawn request. `Ok(true)`: the choice file was unreadable and the
    /// clear reset every harness to no choice.
    pub fn set_remote_profile(
        &self,
        harness: &str,
        label: Option<&str>,
    ) -> Result<bool, WorkdError> {
        check_remote_profile_args(harness, label)?;
        let peer = self
            .state
            .running()
            .ok_or_else(|| WorkdError::Socket("not_running".into()))?;
        let answer = ask_workd_request(
            &self.layout.socket,
            &peer,
            &set_remote_profile_request(harness, label),
        )?;
        Ok(answer.get("reset") == Some(&Value::Bool(true)))
    }

    /// `prepare_remote_profile` (#3033/#3157): workd makes the account's
    /// `0700` folder under its state and names it. The answer is believed only
    /// when it is exactly the folder this app computes for that harness and
    /// label under its own work-host state: a workd (or a squatter) cannot
    /// point the sign-in anywhere else. The webview never sees or sends it.
    pub fn prepare_remote_profile(
        &self,
        harness: &str,
        label: &str,
    ) -> Result<PathBuf, WorkdError> {
        check_remote_profile_args(harness, Some(label))?;
        let peer = self
            .state
            .running()
            .ok_or_else(|| WorkdError::Socket("not_running".into()))?;
        let answer = ask_workd_request(
            &self.layout.socket,
            &peer,
            &json!({ "op": "prepare_remote_profile", "harness": harness, "label": label }),
        )?;
        accepted_remote_profile_dir(&self.layout, harness, label, &answer)
    }

    /// `share_session` (#2867): workd signs and sends `PATCH …/work-sessions/{id}/share`
    /// as this host. The webview names a session and an S1 body; the key, the
    /// path and the signature stay in workd. Refused here, before the socket,
    /// when the id is not a uuid or the body is not a JSON object.
    pub fn share_session(&self, session_id: &str, body: &Value) -> Result<(), WorkdError> {
        let session_id = share_session_id(session_id)?;
        if !body.is_object() {
            return Err(WorkdError::Refused("invalid_request".into()));
        }
        let peer = self
            .state
            .running()
            .ok_or_else(|| WorkdError::Socket("not_running".into()))?;
        ask_workd_request_within(
            &self.layout.socket,
            &peer,
            &json!({ "op": "share_session", "sessionId": session_id, "body": body }),
            SHARE_SOCKET_TIMEOUT,
        )
        .map(|_| ())
    }

    /// Where this Mac is registered, if it is.
    pub fn registered(&self) -> Option<Registered> {
        read_registered(&self.layout)
    }

    fn sidecar(&self) -> Result<&Path, String> {
        self.sidecar
            .as_deref()
            .ok_or_else(|| "sidecar_missing".to_string())
    }

    /// `sign` answers the child's request for the root key's `host_register`
    /// signature (#3120); the command wires it to the device key worker.
    pub fn register(
        &self,
        request: RegisterRequest,
        sign: &mut dyn FnMut(&HostKeyAsk) -> Result<RegistrationAnswer, String>,
    ) -> Result<LocalStatus, String> {
        let adapters = find_adapters(&crate::harness_path::current_search_path());
        self.register_within(request, sign, &adapters, REGISTER_TIMEOUT)
    }

    fn register_within(
        &self,
        request: RegisterRequest,
        sign: &mut dyn FnMut(&HostKeyAsk) -> Result<RegistrationAnswer, String>,
        adapters: &[AdapterFound],
        timeout: Duration,
    ) -> Result<LocalStatus, String> {
        let sidecar = self.sidecar()?.to_path_buf();
        if request
            .owner
            .as_ref()
            .is_some_and(|owner| !(1..=9).contains(&owner.slot))
        {
            return Err("account_slot_invalid".to_string());
        }
        let owner = request.owner.clone();
        let _one_at_a_time = self.hold_registration();
        // A state file that cannot be read is not "nothing registered" (code
        // r3 High 6): nothing registers over it; clearing it comes first.
        match registration(&self.layout) {
            Registration::Absent => {}
            Registration::Present(_) => return Err("already_registered".to_string()),
            Registration::Unreadable => return Err("work_host_unreadable".to_string()),
        }
        let config = build_config(
            &self.layout,
            &request.server_url,
            &request.workspace_id,
            &request.display_name,
            adapters,
        )?;
        if request.access_token.trim().is_empty() {
            return Err("not_signed_in".to_string());
        }
        self.layout.ensure_root()?;
        self.prepare_owner_record(owner.as_ref())?;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.layout.work_folder)
            .map_err(|error| format!("work folder: {error}"))?;
        write_private(
            &self.layout.config,
            &serde_json::to_vec_pretty(&config).expect("config serializes"),
        )?;

        let workspace_id = Uuid::parse_str(request.workspace_id.trim())
            .map_err(|_| "invalid_workspace_id".to_string())?;
        let label = request.display_name.trim().to_string();
        let mut command = Command::new(&sidecar);
        command
            .arg("register")
            .arg("--token-stdin")
            .arg("--sign-stdin")
            .arg("--config")
            .arg(&self.layout.config)
            .args(key_args(&self.layout, self.development))
            .env_clear()
            .envs(child_env())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // The token crosses a pipe, not the child's environment: another
        // same-user process can read a running child's environment (#2778
        // security review M3), not its stdin.
        let output = match run_register(
            command,
            timeout,
            request.access_token.trim(),
            &mut |child_ask| {
                // The workspace and the label are this shell's own (what it
                // just wrote to the config), never the child's to choose; the
                // child supplies the one thing only it knows, its public key.
                sign(&HostKeyAsk {
                    workspace_id,
                    label: label.clone(),
                    host_public_key: child_ask.host_public_key.clone(),
                    instance_id: child_ask.instance_id.clone(),
                    server_time_ms: child_ask.server_time_ms,
                })
            },
        ) {
            Ok(output) => output,
            Err(error) => {
                // A child killed at the deadline never ran its own cleanup,
                // and it made its key before it did anything else (#3155
                // review): take the key and its state out now, and the config
                // this call wrote, so the next attempt starts clean.
                self.abandon_failed_register();
                return Err(error);
            }
        };
        if !output.0 {
            // The last line of workd's stderr: it never carries the token
            // (workd_conformance_pg `register`), and it says why.
            let reason = output
                .2
                .lines()
                .rev()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("register failed")
                .chars()
                .take(300)
                .collect::<String>();
            return Err(format!("register_failed: {reason}"));
        }
        // A slot 2..9 record that fails to land leaves the pending one (code
        // r3 High 5): the registration then takes nothing but a clearing, and
        // the host is not started for an owner the shell cannot recognise.
        if self.record_owner(owner.as_ref()).is_err() {
            return Err("owner_record_failed".to_string());
        }
        self.start()?;
        Ok(self.status())
    }

    /// ADR-0190 D3-f A3a. Keep registration, forget and profile selection
    /// serialized with the last local check through creation of the child.
    pub(crate) fn with_codex_login<T>(
        &self,
        owner: &OwnerClaim,
        open: impl FnOnce(&Path, &Path) -> Result<T, String>,
    ) -> Result<T, String> {
        let _held = self.hold_registration();
        self.state.running().ok_or("not_running")?;
        check_login_owner(&self.layout, owner)?;
        open(self.sidecar()?, &self.layout.root)
    }

    /// The commands' doors (ADR-0227 마3-23): every work-host command runs
    /// only for the account that registered this Mac (`check_owner`). The
    /// Tauri commands call these and nothing else.
    pub fn start_as(&self, owner: Option<&OwnerClaim>) -> Result<LocalStatus, String> {
        let _held = self.hold_registration();
        check_owner(&self.layout, owner)?;
        self.start()?;
        Ok(self.status())
    }

    /// The registration lock, held from a command's owner check through its
    /// run (code r3 High 5): no registration is replaced or cleared between
    /// the check and what it allowed.
    fn hold_registration(&self) -> std::sync::MutexGuard<'_, ()> {
        self.state
            .registering
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn stop_as(&self, owner: Option<&OwnerClaim>) -> Result<LocalStatus, String> {
        let _held = self.hold_registration();
        check_owner(&self.layout, owner)?;
        self.stop();
        Ok(self.status())
    }

    /// Re-scan the closed adapter table on PATH, rewrite `workd.json`'s `tools`
    /// while preserving host identity (key + registration state), and restart
    /// `momo-workd` (#7704). Refuses unregistered Macs, non-owners, unreadable
    /// config, and empty results with zero side effects.
    pub fn sync_tools_as(&self, owner: Option<&OwnerClaim>) -> Result<ToolsSynced, String> {
        let adapters = find_adapters(&crate::harness_path::current_search_path());
        self.sync_tools_with(owner, &adapters)
    }

    fn sync_tools_with(
        &self,
        owner: Option<&OwnerClaim>,
        adapters: &[AdapterFound],
    ) -> Result<ToolsSynced, String> {
        let _held = self.hold_registration();
        check_owner(&self.layout, owner)?;
        match registration(&self.layout) {
            Registration::Present(_) => {}
            Registration::Absent => return Err("not_registered".into()),
            Registration::Unreadable => return Err("work_host_unreadable".into()),
        }
        let _sidecar = self.sidecar()?;
        let raw = std::fs::read_to_string(&self.layout.config)
            .map_err(|_| "work_host_config_unreadable".to_string())?;
        let (updated, allowed_tools) = rewrite_config_tools(&raw, adapters)?;
        write_private(
            &self.layout.config,
            &serde_json::to_vec_pretty(&updated).expect("config serializes"),
        )
        .map_err(|_| "config_write_failed".to_string())?;
        self.stop();
        self.start()
            .map_err(|error| closed_sync_tools_error(&error))?;
        Ok(ToolsSynced {
            allowed_tools,
            running: self.state.running().is_some(),
        })
    }

    /// `orphan`: the registering account is no longer on this device; any
    /// account may clear this Mac's registration (and nothing else).
    fn forget_as(
        &self,
        owner: Option<&OwnerClaim>,
        orphan: bool,
        host_id: Option<&str>,
        read_accounts: impl FnOnce() -> Result<Vec<OwnerClaim>, String>,
    ) -> Result<LocalStatus, String> {
        let _held = self.hold_registration();
        if orphan {
            check_orphan(&self.layout, host_id, read_accounts)?;
        } else {
            check_owner(&self.layout, owner)?;
        }
        self.forget()
    }

    pub fn share_session_as(
        &self,
        owner: Option<&OwnerClaim>,
        session_id: &str,
        body: &Value,
    ) -> Result<(), WorkdError> {
        let _held = self.hold_registration();
        check_owner(&self.layout, owner).map_err(WorkdError::Refused)?;
        self.share_session(session_id, body)
    }

    pub fn set_remote_profile_as(
        &self,
        owner: Option<&OwnerClaim>,
        harness: &str,
        label: Option<&str>,
    ) -> Result<bool, WorkdError> {
        let _held = self.hold_registration();
        check_owner(&self.layout, owner).map_err(WorkdError::Refused)?;
        self.set_remote_profile(harness, label)
    }

    pub fn prepare_remote_profile_as(
        &self,
        owner: Option<&OwnerClaim>,
        harness: &str,
        label: &str,
    ) -> Result<PathBuf, WorkdError> {
        let _held = self.hold_registration();
        check_owner(&self.layout, owner).map_err(WorkdError::Refused)?;
        self.prepare_remote_profile(harness, label)
    }

    /// Before the child registers anything (code r3 High 5): a slot 2..9
    /// writes its slot and generation with no host id yet — read back as an
    /// unreadable record, so a registration whose record never got its host id
    /// takes nothing but a clearing. Slot 1 clears a stale record. A record
    /// that cannot be prepared stops the registration before it starts.
    fn prepare_owner_record(&self, owner: Option<&OwnerClaim>) -> Result<(), String> {
        if let Some(owner) = owner.filter(|owner| owner.slot != 1) {
            write_private(
                &self.layout.owner_slot,
                json!({ "slot": owner.slot, "generation": owner.generation })
                    .to_string()
                    .as_bytes(),
            )
            .map_err(|_| "owner_record_failed".to_string())?;
        }
        Ok(())
    }

    fn record_owner(&self, owner: Option<&OwnerClaim>) -> Result<(), String> {
        let Some(owner) = owner.filter(|owner| owner.slot != 1) else {
            let _ = std::fs::remove_file(&self.layout.owner_slot);
            return Ok(());
        };
        let registered = match registration(&self.layout) {
            Registration::Present(value) if uuid::Uuid::parse_str(&value.host_id).is_ok() => value,
            Registration::Absent => return Err("not_registered".into()),
            _ => return Err("work_host_unreadable".into()),
        };
        write_private(
            &self.layout.owner_slot,
            json!({ "slot": owner.slot, "generation": owner.generation, "hostId": registered.host_id })
                .to_string().as_bytes(),
        )
    }

    /// `momo-workd forget` for a registration that did not finish, then the
    /// config it read. Best effort: the failure being reported is the
    /// register's, not this. (A row the killed child may already have made on
    /// the server holds a key that no longer exists; the owner revokes it from
    /// the host list.)
    fn abandon_failed_register(&self) {
        if let Ok(sidecar) = self.sidecar() {
            let mut command = Command::new(sidecar);
            command
                .arg("forget")
                .arg("--config")
                .arg(&self.layout.config)
                .args(key_args(&self.layout, self.development))
                .env_clear()
                .envs(child_env())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let _ = run_with_timeout(command, FORGET_TIMEOUT, None);
        }
        let _ = std::fs::remove_file(&self.layout.config);
    }

    pub fn start(&self) -> Result<(), String> {
        let sidecar = self.sidecar()?.to_path_buf();
        match registration(&self.layout) {
            Registration::Present(_) => {}
            Registration::Absent => return Err("not_registered".into()),
            Registration::Unreadable => return Err("work_host_unreadable".into()),
        }
        if self.state.running().is_some() {
            return Ok(());
        }
        self.layout.ensure_root()?;
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&self.layout.log)
            .map_err(|error| format!("workd log: {error}"))?;
        let secret = control_secret().map_err(|error| format!("start_failed: {error}"))?;
        let mut child = Command::new(&sidecar)
            .args(run_args(&self.layout, self.development))
            .env_clear()
            .envs(child_env())
            .env(APP_DATA_ENV, &self.layout.app_data)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(log)
            .spawn()
            .map_err(|error| format!("start_failed: {error}"))?;
        // #5619: the run's control secret, one line on the child's stdin; the
        // pipe closes right after it.
        let handed_over = child
            .stdin
            .take()
            .map(|mut stdin| stdin.write_all(format!("{secret}\n").as_bytes()));
        if !matches!(handed_over, Some(Ok(()))) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("start_failed: control secret".to_string());
        }
        *self.state.lock() = Some(Running { child, secret });
        Ok(())
    }

    pub fn stop(&self) {
        if let Some(peer) = self.state.running() {
            let _ = ask_workd(&self.layout.socket, &peer, "shutdown");
            let deadline = Instant::now() + STOP_TIMEOUT;
            while Instant::now() < deadline && self.state.running().is_some() {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        self.state.stop_now();
    }

    pub fn forget(&self) -> Result<LocalStatus, String> {
        self.stop();
        if self.layout.config.exists() {
            let sidecar = self.sidecar()?.to_path_buf();
            let mut command = Command::new(&sidecar);
            command
                .arg("forget")
                .arg("--config")
                .arg(&self.layout.config)
                .args(key_args(&self.layout, self.development))
                .env_clear()
                .envs(child_env())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());
            let output = run_with_timeout(command, REGISTER_TIMEOUT, None)?;
            if !output.0 {
                return Err("forget_failed".to_string());
            }
            std::fs::remove_file(&self.layout.config)
                .map_err(|error| format!("config: {error}"))?;
        }
        // Nothing is registered any more: no account owns this Mac.
        let _ = std::fs::remove_file(&self.layout.owner_slot);
        Ok(self.status())
    }
}

/// A new 0600 file (replacing an old one), written through a sibling.
fn write_private(path: &Path, body: &[u8]) -> Result<(), String> {
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&temporary);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)
        .map_err(|error| format!("config: {error}"))?;
    file.write_all(body)
        .and_then(|()| file.sync_all())
        .map_err(|error| format!("config: {error}"))?;
    std::fs::rename(&temporary, path).map_err(|error| format!("config: {error}"))
}

/// (success, stdout, stderr), killing the child past `timeout`.
fn run_with_timeout(
    mut command: Command,
    timeout: Duration,
    stdin_line: Option<&str>,
) -> Result<(bool, String, String), String> {
    let mut child = command
        .spawn()
        .map_err(|error| format!("start_failed: {error}"))?;
    if let Some(line) = stdin_line {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(format!("{line}\n").as_bytes());
            // Dropped here: EOF after the one line.
        }
    }
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut stdout = String::new();
                let mut stderr = String::new();
                if let Some(mut out) = child.stdout.take() {
                    let _ = out.read_to_string(&mut stdout);
                }
                if let Some(mut err) = child.stderr.take() {
                    let _ = err.read_to_string(&mut stderr);
                }
                return Ok((status.success(), stdout, stderr));
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("timeout".to_string());
            }
        }
    }
}

/// What `momo-workd register --sign-stdin` prints when it wants the owner's
/// root key to vouch for its host key (#3120).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildSigningAsk {
    pub host_public_key: String,
    pub instance_id: Option<String>,
    pub server_time_ms: Option<i64>,
}

pub use crate::device_key::HostRegisterAnswer as RegistrationAnswer;
/// The shell's question to the device key worker: [`ChildSigningAsk`] plus
/// the workspace and label the shell itself registers.
pub use crate::device_key::HostRegisterAsk as HostKeyAsk;

/// One stdout line of the register child, if it is the signing request.
pub(crate) fn parse_signing_request(line: &str) -> Option<ChildSigningAsk> {
    let value: Value = serde_json::from_str(line.trim()).ok()?;
    if value.get("momoWorkd")?.as_str()? != "host_register_request" {
        return None;
    }
    Some(ChildSigningAsk {
        host_public_key: value.get("hostPublicKey")?.as_str()?.to_string(),
        instance_id: value
            .get("instanceId")
            .and_then(Value::as_str)
            .map(str::to_string),
        server_time_ms: value.get("serverTimeMs").and_then(Value::as_i64),
    })
}

/// The line the shell answers the child with.
pub(crate) fn signing_answer_line(answer: &Result<RegistrationAnswer, String>) -> String {
    match answer {
        Ok(RegistrationAnswer::Signed(registration)) => json!({ "registration": registration }),
        Ok(RegistrationAnswer::Unsigned) => json!({ "unsigned": true }),
        Err(why) => json!({ "declined": why.chars().take(120).collect::<String>() }),
    }
    .to_string()
}

/// `momo-workd register --token-stdin --sign-stdin`: token line in, at most
/// one signing request out and one answer back, then wait for exit. The clock
/// runs from the start and again from the answer: the person deciding in the
/// dialog is not the child hanging.
fn run_register(
    mut command: Command,
    timeout: Duration,
    token: &str,
    on_request: &mut dyn FnMut(&ChildSigningAsk) -> Result<RegistrationAnswer, String>,
) -> Result<(bool, String, String), String> {
    use std::sync::{mpsc, Arc};
    let mut child = command
        .spawn()
        .map_err(|error| format!("start_failed: {error}"))?;
    let mut stdin = child.stdin.take().ok_or("start_failed: no stdin")?;
    stdin
        .write_all(format!("{token}\n").as_bytes())
        .map_err(|error| format!("start_failed: {error}"))?;
    // stderr is drained while we wait on stdout: a chatty child must not
    // fill the pipe and stall.
    let stderr_text = Arc::new(Mutex::new(String::new()));
    if let Some(mut err) = child.stderr.take() {
        let sink = stderr_text.clone();
        std::thread::spawn(move || {
            let mut buffer = [0u8; 4096];
            while let Ok(n) = err.read(&mut buffer) {
                if n == 0 {
                    break;
                }
                let mut text = sink.lock().unwrap_or_else(|p| p.into_inner());
                if text.len() < 64 * 1024 {
                    text.push_str(&String::from_utf8_lossy(&buffer[..n]));
                }
            }
        });
    }
    let (lines_tx, lines_rx) = mpsc::channel::<String>();
    if let Some(out) = child.stdout.take() {
        std::thread::spawn(move || {
            use std::io::BufRead as _;
            for line in std::io::BufReader::new(out).lines().map_while(Result::ok) {
                if lines_tx.send(line).is_err() {
                    break;
                }
            }
        });
    }
    let mut stdout = String::new();
    let mut deadline = Instant::now() + timeout;
    let mut stdin = Some(stdin);
    loop {
        let wait = deadline.saturating_duration_since(Instant::now());
        match lines_rx.recv_timeout(wait.min(Duration::from_millis(200))) {
            Ok(line) => {
                if let (Some(ask), Some(pipe)) = (parse_signing_request(&line), stdin.as_mut()) {
                    let answer = on_request(&ask);
                    let _ =
                        pipe.write_all(format!("{}\n", signing_answer_line(&answer)).as_bytes());
                    let _ = pipe.flush();
                    // One request per registration: EOF after the answer.
                    stdin = None;
                    deadline = Instant::now() + timeout;
                } else {
                    stdout.push_str(&line);
                    stdout.push('\n');
                }
                continue;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            // stdout closed: the child is finishing.
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                std::thread::sleep(Duration::from_millis(50))
            }
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                // Lines that arrived between the last poll and the exit.
                std::thread::sleep(Duration::from_millis(50));
                while let Ok(line) = lines_rx.try_recv() {
                    stdout.push_str(&line);
                    stdout.push('\n');
                }
                let stderr = stderr_text
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .clone();
                return Ok((status.success(), stdout, stderr));
            }
            Ok(None) if Instant::now() < deadline => {}
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("timeout".to_string());
            }
        }
    }
}

// ---- commands -----------------------------------------------------------------

pub(crate) fn service<'a>(
    app: &tauri::AppHandle,
    state: &'a WorkHostState,
) -> Result<Service<'a>, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("app data folder: {error}"))?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
        .ok_or_else(|| "no_home".to_string())?;
    Ok(Service {
        layout: Layout::new(&app_data, &home),
        sidecar: sidecar_path(),
        development: cfg!(debug_assertions),
        state,
    })
}

async fn blocking<T: Send + 'static>(
    app: tauri::AppHandle,
    work: impl FnOnce(&Service<'_>) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<WorkHostState>();
        let service = service(&app, &state)?;
        work(&service)
    })
    .await
    .map_err(|error| format!("task: {error}"))?
}

#[tauri::command]
pub async fn work_host_status(app: tauri::AppHandle) -> Result<LocalStatus, String> {
    blocking(app, |service| Ok(service.status())).await
}

#[tauri::command]
pub async fn work_host_register(
    app: tauri::AppHandle,
    request: RegisterRequest,
) -> Result<LocalStatus, String> {
    let signer = app.clone();
    let status = blocking(app.clone(), move |service| {
        service.register(request, &mut |ask| {
            crate::device_key::sign_host_register(&signer, ask.clone())
        })
    })
    .await?;
    // Registration starts the host; pin a root bound before it existed (#3025).
    crate::device_key::pin_after_start(&app);
    Ok(status)
}

#[tauri::command]
pub async fn work_host_start(
    app: tauri::AppHandle,
    owner: Option<OwnerClaim>,
) -> Result<LocalStatus, String> {
    let status = blocking(app.clone(), move |service| service.start_as(owner.as_ref())).await?;
    // R2 (#3025): a root bound before this host existed is pinned now.
    crate::device_key::pin_after_start(&app);
    Ok(status)
}

#[tauri::command]
pub async fn work_host_stop(
    app: tauri::AppHandle,
    owner: Option<OwnerClaim>,
) -> Result<LocalStatus, String> {
    blocking(app, move |service| service.stop_as(owner.as_ref())).await
}

// Read the non-secret ledger on demand, after acquiring the registration lock.
// A missing ledger with session evidence, malformed data or a silent webview cannot attest absence.
fn live_accounts(app: &tauri::AppHandle) -> Result<Vec<OwnerClaim>, String> {
    #[derive(Deserialize)]
    struct Row {
        #[serde(flatten)]
        account: OwnerClaim,
        #[serde(default)]
        removing: bool,
    }
    #[derive(Deserialize)]
    struct Ledger {
        version: u8,
        rows: Vec<Row>,
    }
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    let unknown = || "work_host_changed".to_string();
    use tauri::{Emitter, Listener};
    let nonce = uuid::Uuid::new_v4().to_string();
    let event = format!("momo:account-ledger-{nonce}");
    let listener = app.once(event, move |answer| {
        let _ = send.send(answer.payload().to_owned());
    });
    let reply = app
        .emit_to("main", "momo:read-account-ledger", &nonce)
        .map_err(|_| unknown())
        .and_then(|()| {
            receive
                .recv_timeout(Duration::from_secs(2))
                .map_err(|_| unknown())
        });
    app.unlisten(listener);
    let raw = reply?;
    let ledger: Ledger = serde_json::from_str(&raw).map_err(|_| unknown())?;
    if ledger.version != 1
        || ledger.rows.iter().any(|row| {
            !(1..=9).contains(&row.account.slot)
                || row.account.generation.is_empty()
                || row.account.workspace_id.is_empty()
                || row.account.member_id.is_empty()
                || origin_of(&row.account.origin).is_none()
        })
    {
        return Err(unknown());
    }
    Ok(ledger
        .rows
        .into_iter()
        .filter(|row| !row.removing)
        .map(|row| row.account)
        .collect())
}

#[tauri::command]
pub async fn work_host_forget(
    app: tauri::AppHandle,
    owner: Option<OwnerClaim>,
    orphan: Option<bool>,
    host_id: Option<String>,
) -> Result<LocalStatus, String> {
    blocking(app.clone(), move |service| {
        service.forget_as(
            owner.as_ref(),
            orphan == Some(true),
            host_id.as_deref(),
            || live_accounts(&app),
        )
    })
    .await
}

/// `set_remote_profile`'s answer for the webview: only whether the choice file
/// had to be reset.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProfileSet {
    pub reset: bool,
}

/// This Mac's 「원격 작업」 account for one harness (`label: null` clears it).
/// Errors are workd's refusal labels (`profile_not_found`, `profile_refused`,
/// …) or a socket code (`not_running`, `socket_unavailable`).
#[tauri::command]
pub async fn work_host_set_remote_profile(
    app: tauri::AppHandle,
    harness: String,
    label: Option<String>,
    owner: Option<OwnerClaim>,
) -> Result<RemoteProfileSet, String> {
    blocking(app, move |service| {
        service
            .set_remote_profile_as(owner.as_ref(), &harness, label.as_deref())
            .map(|reset| RemoteProfileSet { reset })
            .map_err(|error| error_code(&error))
    })
    .await
}

/// Make the account's folder ready to sign in to. Answers nothing: the path is
/// used by the shell's own sign-in terminal, never handed to the webview.
#[tauri::command]
pub async fn work_host_prepare_remote_profile(
    app: tauri::AppHandle,
    harness: String,
    label: String,
    owner: Option<OwnerClaim>,
) -> Result<(), String> {
    blocking(app, move |service| {
        service
            .prepare_remote_profile_as(owner.as_ref(), &harness, &label)
            .map(|_| ())
            .map_err(|error| error_code(&error))
    })
    .await
}

/// A session id as workd's path wants it: a canonical lowercase uuid, never a
/// string a webview could stretch into another path.
fn share_session_id(raw: &str) -> Result<String, WorkdError> {
    uuid::Uuid::parse_str(raw)
        .map(|id| id.to_string())
        .map_err(|_| WorkdError::Refused("invalid_request".into()))
}

/// 「채널에 공유」·「공유 끄기」(#2867): hand workd a shared pane's S1 body to sign
/// and send as this host. Errors are workd's closed `share_*` labels or a socket
/// code; the server's message never reaches the webview.
#[tauri::command]
pub async fn work_host_share(
    app: tauri::AppHandle,
    session_id: String,
    body: Value,
    owner: Option<OwnerClaim>,
) -> Result<(), String> {
    blocking(app, move |service| {
        service
            .share_session_as(owner.as_ref(), &session_id, &body)
            .map_err(|error| error_code(&error))
    })
    .await
}

/// Narrow `work_host_sync_tools` errors to closed codes so raw OS/IO messages
/// (which can contain paths or details) never cross the IPC boundary (#7704).
fn closed_sync_tools_error(error: &str) -> String {
    match error {
        "account_slot_invalid"
        | "not_registered"
        | "work_host_unreadable"
        | "work_host_changed"
        | "work_host_other_account"
        | "sidecar_missing"
        | "work_host_config_unreadable"
        | "sync_tools_empty"
        | "config_write_failed"
        | "start_failed" => error.to_string(),
        _ if error.starts_with("config:") => "config_write_failed".to_string(),
        _ if error.starts_with("start_failed:")
            || error.starts_with("workd log:")
            || error.starts_with("work-host folder:") =>
        {
            "start_failed".to_string()
        }
        _ => "sync_tools_failed".to_string(),
    }
}

/// Re-match this Mac's registered allowlist (`workd.json` `tools`) against the
/// closed `ADAPTERS` table on PATH and restart `momo-workd` (#7704). Invoked
/// only on explicit user click; returns tool keys and running state only.
#[tauri::command]
pub async fn work_host_sync_tools(
    app: tauri::AppHandle,
    owner: Option<OwnerClaim>,
) -> Result<ToolsSynced, String> {
    let synced = blocking(app.clone(), move |service| {
        service.sync_tools_as(owner.as_ref())
    })
    .await
    .map_err(|error| closed_sync_tools_error(&error))?;
    // Restarted host: pin a root bound before it existed (#3025).
    crate::device_key::pin_after_start(&app);
    Ok(synced)
}

/// At launch: a registered host starts with the app (ADR-0188 D2 첫 단계).
pub fn start_if_registered(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<WorkHostState>();
        if let Ok(service) = service(&app, &state) {
            let _held = service.hold_registration();
            if read_registered(&service.layout).is_some_and(|row| !row.owner_record_unreadable)
                && service.sidecar.is_some()
                && service.start().is_ok()
            {
                crate::device_key::pin_after_start(&app);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout(dir: &Path) -> Layout {
        Layout::new(&dir.join("data"), &dir.join("home"))
    }

    fn found(key: &str) -> AdapterFound {
        AdapterFound {
            key: key.into(),
            executable: format!("/opt/bin/{key}-acp"),
            found: true,
        }
    }

    /// ADR-0188 §8.14 X2 · X3 (#7216): the allowlist is Claude and Codex with
    /// no fixed arguments (workd takes no fixed line for them), and every kind
    /// is one workd's `AdapterKind` reads. A row for a tool whose host adapter
    /// has not passed measurement turns this red.
    #[test]
    fn the_allowlist_is_claude_and_codex_without_arguments_until_measured() {
        let none: &[&str] = &[];
        assert_eq!(
            ADAPTERS,
            [
                ("claude", "claude", "claude-agent-acp", none),
                ("codex", "codex", "codex-acp", none),
            ]
        );
        let policy = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../../server-rust/bins/momo-workd/src/policy.rs"),
        )
        .unwrap();
        let body = policy.split("pub enum AdapterKind {").nth(1).unwrap();
        let kinds: Vec<String> = body[..body.find('}').unwrap()]
            .lines()
            .map(|line| line.trim().trim_end_matches(','))
            .filter(|line| !line.is_empty() && !line.starts_with("//"))
            .map(str::to_lowercase)
            .collect();
        for (_, kind, _, _) in ADAPTERS {
            assert!(kinds.contains(&kind.to_string()), "{kind} not in {kinds:?}");
        }
    }

    /// The arguments come from the table only: a register request that carries
    /// `args` or `tools` writes the same config as one that does not
    /// (negative), and a row's own fixed arguments reach its line (positive).
    #[test]
    fn arguments_come_from_the_table_and_never_from_a_request() {
        let layout = layout(Path::new("/x"));
        let plain: RegisterRequest = serde_json::from_value(json!({
            "serverUrl": "https://t.example",
            "workspaceId": "0f8fad5b-d9cb-469f-a165-70867728950e",
            "displayName": "m",
            "accessToken": "t",
        }))
        .unwrap();
        let smuggled: RegisterRequest = serde_json::from_value(json!({
            "serverUrl": "https://t.example",
            "workspaceId": "0f8fad5b-d9cb-469f-a165-70867728950e",
            "displayName": "m",
            "accessToken": "t",
            "args": ["--always-approve"],
            "tools": {"claude": {"args": ["--dangerously-skip-permissions"]}},
        }))
        .unwrap();
        let config = |r: &RegisterRequest| {
            build_config(
                &layout,
                &r.server_url,
                &r.workspace_id,
                &r.display_name,
                &[found("claude"), found("codex")],
            )
            .unwrap()
        };
        assert_eq!(config(&plain), config(&smuggled));
        let text = config(&smuggled).to_string();
        assert!(
            !text.contains("always-approve") && !text.contains("dangerously"),
            "{text}"
        );
        assert!(config(&plain)["tools"]["claude"].get("args").is_none());
        // The request's shape is closed and only `allowed_tools` writes `args`,
        // from `ADAPTERS`: a field or a second writer added later turns this red.
        let src = include_str!("work_host.rs");
        let code = &src[..src.find("#[cfg(test)]").unwrap()];
        let body = code.split("pub struct RegisterRequest {").nth(1).unwrap();
        let fields: Vec<&str> = body[..body.find("\n}").unwrap()]
            .lines()
            .filter_map(|line| line.trim().strip_prefix("pub "))
            .map(|line| line.split(':').next().unwrap())
            .collect();
        assert_eq!(
            fields,
            [
                "server_url",
                "workspace_id",
                "display_name",
                "access_token",
                "owner"
            ]
        );
        assert_eq!(code.matches("\"args\"").count(), 1, "one writer of args");
        assert_eq!(code.matches("allowed_tools(").count(), 2);
        assert!(code.contains("let tools = allowed_tools(ADAPTERS, adapters);"));
        // Positive: a (test-only) row with fixed arguments writes exactly them.
        let row: AdapterRow = ("codex", "codex", "codex-acp", &["--fixed-a", "--fixed-b"]);
        let tools = allowed_tools(&[row], &[found("codex")]);
        assert_eq!(tools["codex"]["args"], json!(["--fixed-a", "--fixed-b"]));
        assert_eq!(tools["codex"]["executable"], "/opt/bin/codex-acp");
    }

    #[test]
    fn a_release_build_never_passes_the_dev_flags() {
        let layout = layout(Path::new("/x"));
        let release: Vec<String> = run_args(&layout, false)
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            release,
            [
                "run",
                "--config",
                "/x/data/work-host/workd.json",
                "--control-socket",
                "/x/data/work-host/workd.sock"
            ]
        );
        assert!(key_args(&layout, false).is_empty());
        let development: Vec<String> = run_args(&layout, true)
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(development.contains(&"--dev-unsigned-peer".to_string()));
        assert!(development.contains(&"--dev-key-file".to_string()));
    }

    #[test]
    fn the_token_is_never_an_argument_or_in_the_config() {
        let layout = layout(Path::new("/x"));
        let config = build_config(
            &layout,
            "https://team.example",
            "0F8FAD5B-D9CB-469F-A165-70867728950E",
            "작업실 맥",
            &[found("claude")],
        )
        .unwrap();
        let text = config.to_string();
        assert!(!text.contains("token"), "{text}");
        assert_eq!(config["server_url"], "https://team.example");
        assert_eq!(
            config["workspace_id"],
            "0f8fad5b-d9cb-469f-a165-70867728950e"
        );
        assert_eq!(config["tools"]["claude"]["adapter"], "claude");
        assert!(
            config["tools"].get("codex").is_none(),
            "not found → not allowed"
        );
        assert_eq!(config["working_directory"], "/x/home/oort-work");
        // The token goes to the child's stdin only: never an argument, never
        // the child's environment, never Debug output.
        let src = include_str!("work_host.rs");
        let code = &src[..src.find("#[cfg(test)]").unwrap()];
        assert_eq!(
            code.matches("request.access_token").count(),
            2,
            "the empty check and the stdin line"
        );
        assert!(
            code.contains("            request.access_token.trim(),\n            &mut |child_ask|")
        );
        assert!(code.contains(".arg(\"--token-stdin\")"));
        assert!(!code.contains("MOMO_WORKD_REGISTER_TOKEN"));
        let request = RegisterRequest {
            server_url: "https://t.example".into(),
            workspace_id: "w".into(),
            display_name: "n".into(),
            access_token: "secret-token-value".into(),
            owner: None,
        };
        assert!(!format!("{request:?}").contains("secret-token-value"));
    }

    #[test]
    fn config_inputs_are_checked_before_any_child_runs() {
        let layout = layout(Path::new("/x"));
        let ok = |url: &str, ws: &str, name: &str, adapters: &[AdapterFound]| {
            build_config(&layout, url, ws, name, adapters)
        };
        let ws = "0f8fad5b-d9cb-469f-a165-70867728950e";
        assert_eq!(
            ok("https://t.example", ws, "m", &[]).unwrap_err(),
            "no_acp_adapter"
        );
        for url in [
            "http://team.example",
            "https://t.example/path",
            "https://u:p@t.example",
            "ftp://t.example",
            "not a url",
        ] {
            assert_eq!(
                ok(url, ws, "m", &[found("claude")]).unwrap_err(),
                "server_url_invalid",
                "{url}"
            );
        }
        assert!(ok("http://127.0.0.1:8080", ws, "m", &[found("claude")]).is_ok());
        assert_eq!(
            ok("https://t.example", "nope", "m", &[found("claude")]).unwrap_err(),
            "workspace_id_invalid"
        );
        assert_eq!(
            ok("https://t.example", ws, "  ", &[found("claude")]).unwrap_err(),
            "display_name_invalid"
        );
    }

    #[test]
    fn only_a_mach_o_counts_as_the_sidecar() {
        let dir = std::env::temp_dir().join(format!("wh-macho-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("placeholder");
        std::fs::write(&script, "#!/bin/sh\nexit 78\n").unwrap();
        assert!(!is_mach_o(&script));
        assert!(!is_mach_o(&dir.join("missing")));
        assert!(is_mach_o(&std::env::current_exe().unwrap()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A secret of the right shape, made at run time.
    fn test_secret() -> String {
        control_secret().unwrap()
    }

    /// The app believes the socket only when its peer is the child it
    /// started: a process squatting on the path is refused, and never sees
    /// the run's control secret (#5619). The child itself gets it on every
    /// request.
    #[test]
    fn a_socket_whose_peer_is_not_our_child_is_not_believed() {
        let dir = PathBuf::from(format!("/tmp/wh-sock-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("workd.sock");
        let _ = std::fs::remove_file(&socket);
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            let mut lines = Vec::new();
            for stream in listener.incoming().take(3) {
                let mut stream = stream.unwrap();
                let mut line = String::new();
                let _ =
                    std::io::BufRead::read_line(&mut std::io::BufReader::new(&stream), &mut line);
                let _ = stream.write_all(
                    b"{\"ok\":true,\"heartbeat\":{\"lastOkAtMs\":1,\"failing\":false}}\n",
                );
                lines.push(line);
            }
            lines
        });
        let secret = test_secret();
        // The squatter here is this very process, not a child we started.
        let impostor = WorkdPeer::new(std::process::id() + 1, secret.clone());
        assert_eq!(
            ask_workd(&socket, &impostor, "status").unwrap_err(),
            "socket_peer_not_our_child"
        );
        let child = WorkdPeer::new(std::process::id(), secret.clone());
        let answer = ask_workd(&socket, &child, "status").unwrap();
        assert!(!heartbeat_of(&answer).failing);
        drop(UnixStream::connect(&socket));
        let lines = server.join().unwrap();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0], "", "the impostor was sent nothing");
        let sent: Value = serde_json::from_str(lines[1].trim()).unwrap();
        assert_eq!(sent, json!({"op": "status", "auth": secret}));
        assert!(
            lines.iter().filter(|line| line.contains(&secret)).count() == 1,
            "the secret went to the believed peer only"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #3157: the account ops take a harness and a label and nothing else;
    /// `null` clears; workd's refusal comes back as its own label; and the
    /// folder workd names is believed only if it is the one this app computes.
    #[test]
    fn the_remote_account_ops_carry_labels_and_believe_only_the_expected_folder() {
        assert_eq!(
            set_remote_profile_request("claude", Some("회사")),
            json!({"op":"set_remote_profile","harness":"claude","label":"회사"})
        );
        assert_eq!(
            set_remote_profile_request("codex", None),
            json!({"op":"set_remote_profile","harness":"codex","label":null})
        );
        // Names the webview may not send never reach the socket.
        for (harness, label, code) in [
            ("grok", Some("a"), "unknown_harness"),
            ("claude", Some("../x"), "invalid_label"),
            ("claude", Some(".hidden"), "invalid_label"),
            ("claude", Some("a\u{034F}b"), "invalid_label"),
            ("claude", Some("a\u{2800}b"), "invalid_label"),
            ("claude", Some("a\u{FE0F}"), "invalid_label"),
            ("claude", Some("a\u{E0041}"), "invalid_label"),
            ("claude", Some(""), "invalid_label"),
        ] {
            assert_eq!(
                check_remote_profile_args(harness, label),
                Err(WorkdError::Refused(code.into())),
                "{harness} {label:?}"
            );
        }
        assert_eq!(check_remote_profile_args("claude", None), Ok(()));
        assert_eq!(check_remote_profile_args("codex", Some("회사")), Ok(()));

        let dir = PathBuf::from("/tmp/wh-remote-profile");
        let layout = Layout::new(&dir, &dir);
        let good = expected_remote_profile_dir(&layout, "claude", "회사");
        assert_eq!(good, dir.join("work-host/state/profiles/claude/회사"));
        assert_eq!(
            accepted_remote_profile_dir(
                &layout,
                "claude",
                "회사",
                &json!({"ok":true,"path": good.display().to_string()})
            ),
            Ok(good)
        );
        // A workd (or a squatter) that names another folder is not believed.
        for path in [
            json!("/Users/someone/.claude"),
            json!("/tmp/wh-remote-profile/work-host/state/profiles/claude/other"),
            json!("/tmp/wh-remote-profile/work-host/state/profiles/claude/회사/../.."),
            json!(7),
            Value::Null,
        ] {
            assert_eq!(
                accepted_remote_profile_dir(
                    &layout,
                    "claude",
                    "회사",
                    &json!({"ok":true,"path": path})
                ),
                Err(WorkdError::Socket("profile_path_unexpected".into())),
                "{path}"
            );
        }
    }

    /// workd's refusal reaches the webview as its bare label.
    #[test]
    fn a_workd_refusal_is_the_label_the_webview_branches_on() {
        let dir = PathBuf::from(format!("/tmp/wh-refuse-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("workd.sock");
        let _ = std::fs::remove_file(&socket);
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            let _ = std::io::BufRead::read_line(&mut std::io::BufReader::new(&stream), &mut line);
            assert!(line.contains("set_remote_profile") && line.contains("\"label\":\"회사\""));
            let _ = stream.write_all(b"{\"ok\":false,\"error\":\"profile_not_found\"}\n");
        });
        let error = ask_workd_request(
            &socket,
            &WorkdPeer::new(std::process::id(), test_secret()),
            &set_remote_profile_request("claude", Some("회사")),
        )
        .unwrap_err();
        assert_eq!(error, WorkdError::Refused("profile_not_found".into()));
        assert_eq!(error_code(&error), "profile_not_found");
        let _ = server.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_share_relay_waits_longer_than_workds_own_http_timeout() {
        // workd's `REQUEST_TIMEOUT` is 30 s. An app-side wait that ends first would reject while the
        // summary is still in flight, and a later `{shared:false}` could be overtaken by it.
        assert!(SHARE_SOCKET_TIMEOUT > Duration::from_secs(30));
        assert!(SHARE_SOCKET_TIMEOUT > SOCKET_TIMEOUT);
    }

    #[test]
    fn a_slow_answer_fails_the_default_wait_and_succeeds_within_a_longer_one() {
        let dir = std::env::temp_dir().join(format!("wh-slow-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("workd.sock");
        let _ = std::fs::remove_file(&socket);
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut line = String::new();
                let _ =
                    std::io::BufRead::read_line(&mut std::io::BufReader::new(&stream), &mut line);
                std::thread::sleep(Duration::from_millis(2_600));
                let _ = stream.write_all(b"{\"ok\":true}\n");
            }
        });
        let request = json!({"op": "share_session"});
        let peer = WorkdPeer::new(std::process::id(), test_secret());
        let default = ask_workd_request(&socket, &peer, &request).unwrap_err();
        assert_eq!(default, WorkdError::Socket("socket_read_failed".into()));
        assert!(ask_workd_request_within(&socket, &peer, &request, Duration::from_secs(6)).is_ok());
        let _ = server.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_share_session_id_is_a_uuid_or_nothing_reaches_the_socket() {
        assert_eq!(
            share_session_id("0194E0B2-8F5A-7C3D-9A11-2B3C4D5E6F70").unwrap(),
            "0194e0b2-8f5a-7c3d-9a11-2b3c4d5e6f70"
        );
        for bad in [
            "",
            "../../work-hosts",
            "0194e0b2-8f5a-7c3d-9a11-2b3c4d5e6f70/x",
            "x",
        ] {
            assert_eq!(
                share_session_id(bad).unwrap_err(),
                WorkdError::Refused("invalid_request".into()),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn the_registration_state_is_read_without_its_key() {
        let dir = std::env::temp_dir().join(format!("wh-state-{}", std::process::id()));
        let layout = layout(&dir);
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        std::fs::write(
            &layout.state,
            r#"{"server_url":"https://t.example","workspace_id":"w","host_id":"h","owner_member_id":"o","public_key":"PK","scope":"member"}"#,
        )
        .unwrap();
        let registered = read_registered(&layout).unwrap();
        assert_eq!(registered.host_id, "h");
        assert!(!serde_json::to_string(&registered).unwrap().contains("PK"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The real sidecar as the app's child: start → the control socket answers
    /// the app (peer pid = our child) → stop → forget deletes key, state and
    /// config. Needs the momo-workd binary:
    ///
    /// ```text
    /// cargo build -p momo-workd --manifest-path server-rust/Cargo.toml
    /// MOMO_WORKD_BIN=$PWD/server-rust/target/debug/momo-workd \
    ///   cargo test --manifest-path clients/desktop/src-tauri/Cargo.toml \
    ///   work_host::tests::the_real_sidecar -- --ignored
    /// ```
    #[test]
    #[ignore = "needs MOMO_WORKD_BIN (a built momo-workd)"]
    fn the_real_sidecar_starts_answers_its_parent_and_is_forgotten() {
        let bin = PathBuf::from(std::env::var_os("MOMO_WORKD_BIN").expect("MOMO_WORKD_BIN"));
        assert!(is_mach_o(&bin), "MOMO_WORKD_BIN is a Mach-O");
        let dir = PathBuf::from(format!("/tmp/wh-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let layout = layout(&dir);
        layout.ensure_root().unwrap();
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&layout.work_folder)
            .unwrap();
        // A registration as `register` would leave it (no server here: the
        // heartbeat fails, which the status reports).
        let config = build_config(
            &layout,
            "http://127.0.0.1:9",
            "00000000-0000-0000-0000-00000000000c",
            "e2e",
            &[AdapterFound {
                key: "claude".into(),
                executable: "/usr/bin/true".into(),
                found: true,
            }],
        )
        .unwrap();
        write_private(&layout.config, config.to_string().as_bytes()).unwrap();
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(layout.dev_key.parent().unwrap())
            .unwrap();
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(layout.state.parent().unwrap())
            .unwrap();
        // workd's dev key file: the base64 seed, 0600. Seed [7; 32] and its
        // Ed25519 public key (RFC 8032 derivation, precomputed).
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&layout.dev_key)
            .unwrap()
            .write_all(b"BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=\n")
            .unwrap();
        let state = WorkHostState::default();
        let service = Service {
            layout: layout.clone(),
            sidecar: Some(bin),
            development: true,
            state: &state,
        };
        assert_eq!(service.start().unwrap_err(), "not_registered");
        let public_key = "6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw=";
        write_private(
            &layout.state,
            json!({
                "server_url": "http://127.0.0.1:9",
                "workspace_id": "00000000-0000-0000-0000-00000000000c",
                "host_id": "00000000-0000-0000-0000-00000000000b",
                "owner_member_id": "00000000-0000-0000-0000-00000000000d",
                "public_key": public_key,
                "scope": "member",
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();
        service.start().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut status = service.status();
        while status.heartbeat.is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
            status = service.status();
        }
        let log = std::fs::read_to_string(&layout.log).unwrap_or_default();
        assert!(status.running, "{log}");
        assert_eq!(
            status.registered.as_ref().map(|r| r.host_id.as_str()),
            Some("00000000-0000-0000-0000-00000000000b")
        );
        let heartbeat = status
            .heartbeat
            .expect("workd answered its parent on the socket");
        assert!(heartbeat.failing, "no server behind 127.0.0.1:9");
        service.stop();
        assert!(!service.status().running);
        assert!(!layout.socket.exists(), "workd removed its socket");
        let after = service.forget().unwrap();
        assert!(after.registered.is_none());
        assert!(!layout.dev_key.exists() && !layout.state.exists() && !layout.config.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- #3120: the register child's signing request ---------------------------

    #[test]
    fn the_signing_request_is_read_from_one_stdout_line_and_only_that_shape() {
        let ask = parse_signing_request(
            r#"{"momoWorkd":"host_register_request","hostPublicKey":"K","instanceId":"i","serverTimeMs":5,"hostRegisterSignatureRequired":true}"#,
        )
        .unwrap();
        assert_eq!(ask.host_public_key, "K");
        assert_eq!(ask.instance_id.as_deref(), Some("i"));
        assert_eq!(ask.server_time_ms, Some(5));
        assert!(parse_signing_request(r#"{"hostId":"x"}"#).is_none());
        assert!(parse_signing_request("not json").is_none());
        assert!(parse_signing_request(r#"{"momoWorkd":"other"}"#).is_none());
    }

    fn fake_child(script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command
            .arg("-c")
            .arg(script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    /// The child prints its request, reads the answer and echoes it on
    /// stderr; the token is the first stdin line.
    const ASKING_CHILD: &str = r#"read token; echo "token:$token" >&2
printf '%s\n' '{"momoWorkd":"host_register_request","hostPublicKey":"K","instanceId":"i","serverTimeMs":5}'
read answer; echo "answer:$answer" >&2
echo '{"hostId":"h"}'"#;

    #[test]
    fn the_answer_reaches_the_child_and_its_result_comes_back() {
        let mut seen = None;
        let (ok, stdout, stderr) = run_register(
            fake_child(ASKING_CHILD),
            Duration::from_secs(10),
            "tok",
            &mut |ask| {
                seen = Some(ask.clone());
                Ok(RegistrationAnswer::Signed(
                    json!({"hostId": "h", "signature": "S"}),
                ))
            },
        )
        .unwrap();
        assert!(ok, "{stderr}");
        assert_eq!(seen.unwrap().host_public_key, "K");
        assert!(stderr.contains("token:tok"), "{stderr}");
        assert!(
            stderr.contains(r#"answer:{"registration":{"hostId":"h","signature":"S"}}"#),
            "{stderr}"
        );
        assert_eq!(stdout.trim(), r#"{"hostId":"h"}"#);
    }

    #[test]
    fn a_declined_dialog_is_told_to_the_child_which_then_registers_nothing() {
        let (_, _, stderr) = run_register(
            fake_child(ASKING_CHILD),
            Duration::from_secs(10),
            "tok",
            &mut |_| Err("device_key_declined".into()),
        )
        .unwrap();
        assert!(
            stderr.contains(r#"answer:{"declined":"device_key_declined"}"#),
            "{stderr}"
        );
    }

    #[test]
    fn a_child_that_never_asks_is_still_waited_for() {
        let mut asked = false;
        let (ok, stdout, _) = run_register(
            fake_child(r#"read token; echo '{"hostId":"h"}'"#),
            Duration::from_secs(10),
            "tok",
            &mut |_| {
                asked = true;
                Ok(RegistrationAnswer::Unsigned)
            },
        )
        .unwrap();
        assert!(ok && !asked);
        assert_eq!(stdout.trim(), r#"{"hostId":"h"}"#);
    }

    #[test]
    fn a_hung_child_is_killed_at_the_deadline() {
        let started = Instant::now();
        let error = run_register(
            fake_child("read token; sleep 30"),
            Duration::from_millis(400),
            "tok",
            &mut |_| Ok(RegistrationAnswer::Unsigned),
        )
        .unwrap_err();
        assert_eq!(error, "timeout");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    /// A sidecar that hangs on `register` and records what else it is asked.
    fn fake_sidecar(dir: &Path, marks: &Path) -> PathBuf {
        let bin = dir.join("fake-workd");
        std::fs::write(
            &bin,
            format!(
                "#!/bin/sh\ncase \"$1\" in\n  register) read token; sleep 30 ;;\n  *) echo \"$@\" >> '{}' ;;\nesac\n",
                marks.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        bin
    }

    #[test]
    fn a_register_that_times_out_takes_its_key_and_config_with_it() {
        let dir = std::env::temp_dir().join(format!("oort-reg-timeout-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let marks = dir.join("marks");
        let layout = layout(&dir);
        let state = WorkHostState::default();
        let service = Service {
            layout: layout.clone(),
            sidecar: Some(fake_sidecar(&dir, &marks)),
            development: true,
            state: &state,
        };
        let error = service
            .register_within(
                RegisterRequest {
                    server_url: "https://oort.example.com".into(),
                    workspace_id: "00000000-0000-0000-0000-00000000000c".into(),
                    display_name: "맥".into(),
                    access_token: "tok".into(),
                    owner: None,
                },
                &mut |_| Ok(RegistrationAnswer::Unsigned),
                &[found("claude")],
                Duration::from_millis(400),
            )
            .unwrap_err();
        assert_eq!(error, "timeout");
        let asked = std::fs::read_to_string(&marks).unwrap_or_default();
        assert!(
            asked.starts_with("forget --config "),
            "the killed child's key is forgotten: {asked:?}"
        );
        assert!(
            !layout.config.exists(),
            "the config this attempt wrote is gone"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- ADR-0227 마3-23 (#6176): the account that registered this Mac -------------

    #[test]
    fn pending_owner_survives_until_registration_can_be_confirmed() {
        let dir = std::env::temp_dir().join(format!(
            "oort-pending_owner_survives_until_registration_can_be_confirmed-{}",
            std::process::id()
        ));
        let layout = layout(&dir);
        layout.ensure_root().unwrap();
        let state = WorkHostState::default();
        let service = Service {
            layout,
            sidecar: None,
            development: true,
            state: &state,
        };
        let owner = OwnerClaim {
            slot: 2,
            generation: "two".into(),
            workspace_id: "ws".into(),
            member_id: "member".into(),
            origin: "https://team.example".into(),
            host_id: None,
        };
        service.prepare_owner_record(Some(&owner)).unwrap();
        let pending = std::fs::read(&service.layout.owner_slot).unwrap();
        for bytes in [None, Some(b"{}".as_slice())] {
            if let Some(bytes) = bytes {
                std::fs::create_dir_all(service.layout.state.parent().unwrap()).unwrap();
                write_private(&service.layout.state, bytes).unwrap();
            }
            assert!(service.record_owner(Some(&owner)).is_err());
            assert_eq!(std::fs::read(&service.layout.owner_slot).unwrap(), pending);
        }
        write_private(
            &service.layout.state,
            br#"{"host_id":"00000000-0000-0000-0000-00000000000b","workspace_id":"ws","owner_member_id":"member","server_url":"https://team.example"}"#,
        ).unwrap();
        let scratch = service
            .layout
            .owner_slot
            .with_extension(format!("tmp-{}", std::process::id()));
        std::fs::create_dir(scratch).unwrap();
        assert!(service.record_owner(Some(&owner)).is_err());
        assert_eq!(std::fs::read(&service.layout.owner_slot).unwrap(), pending);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn first_slot_registration_tolerates_a_residual_owner_file() {
        let dir = std::env::temp_dir().join(format!(
            "oort-first_slot_registration_tolerates_a_residual_owner_file-{}",
            std::process::id()
        ));
        let layout = layout(&dir);
        layout.ensure_root().unwrap();
        std::fs::create_dir(&layout.owner_slot).unwrap();
        let ws = "00000000-0000-0000-0000-00000000000c";
        let host = "00000000-0000-0000-0000-00000000000b";
        let registration = json!({ "server_url": "https://team.example", "workspace_id": ws, "host_id": host, "owner_member_id": "member" });
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        let bin = dir.join("workd-fixture");
        std::fs::write(
            &bin,
            format!(
                "#!/bin/sh\nread line\nif [ \"$1\" = register ]; then echo '{}' > '{}'; fi\n",
                registration,
                layout.state.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
        let state = WorkHostState::default();
        let service = Service {
            layout,
            sidecar: Some(bin),
            development: true,
            state: &state,
        };
        let status = service
            .register_within(
                RegisterRequest {
                    server_url: "https://team.example".into(),
                    workspace_id: ws.into(),
                    display_name: "Mac".into(),
                    access_token: "sample".into(),
                    owner: None,
                },
                &mut |_| Ok(RegistrationAnswer::Unsigned),
                &[found("claude")],
                Duration::from_secs(2),
            )
            .unwrap();
        assert_eq!(status.registered.unwrap().host_id, host);
        state.stop_now();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn work_host_codex_login_requires_the_registered_owner() {
        use std::os::unix::fs::symlink;
        let dir = std::env::temp_dir().join(format!("codex-login-{}", Uuid::new_v4()));
        let layout = layout(&dir);
        layout.ensure_root().unwrap();
        let owner = OwnerClaim {
            slot: 1,
            generation: "first".into(),
            workspace_id: Uuid::new_v4().to_string(),
            member_id: Uuid::new_v4().to_string(),
            origin: "https://team.example".into(),
            host_id: Some(Uuid::new_v4().to_string()),
        };
        let state = json!({
            "server_url": owner.origin, "workspace_id": owner.workspace_id,
            "host_id": owner.host_id, "owner_member_id": owner.member_id,
            "scope": "member", "public_key": "fixture"
        });
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        let check = || check_login_owner(&layout, &owner);
        assert!(check().is_err(), "unregistered");
        write_private(&layout.state, state.to_string().as_bytes()).unwrap();
        check().unwrap();
        symlink(dir.join("missing"), &layout.owner_slot).unwrap();
        assert!(check().is_err());
        std::fs::remove_file(&layout.owner_slot).unwrap();
        for wrong in [
            OwnerClaim {
                member_id: Uuid::new_v4().to_string(),
                ..owner.clone()
            },
            OwnerClaim {
                host_id: None,
                ..owner.clone()
            },
            OwnerClaim {
                host_id: Some(Uuid::new_v4().to_string()),
                ..owner.clone()
            },
            OwnerClaim {
                origin: "https://other.example".into(),
                ..owner.clone()
            },
        ] {
            assert!(check_login_owner(&layout, &wrong).is_err());
        }
        let state = WorkHostState::default();
        let service = Service {
            layout,
            sidecar: None,
            development: false,
            state: &state,
        };
        assert_eq!(
            service
                .with_codex_login(&owner, |_, _| -> Result<(), String> { panic!("stopped") })
                .unwrap_err(),
            "not_running"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_the_registering_account_may_run_the_work_host_commands() {
        let dir = std::env::temp_dir().join(format!("oort-owner-slot-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let layout = layout(&dir);
        layout.ensure_root().unwrap();
        let claim = |slot: u8, generation: &str, member: &str| OwnerClaim {
            slot,
            generation: generation.to_string(),
            workspace_id: "00000000-0000-0000-0000-00000000000C".to_string(),
            member_id: member.to_string(),
            origin: "https://oort.example.com".to_string(),
            host_id: None,
        };
        const OWNER: &str = "00000000-0000-0000-0000-00000000000d";
        const OTHER: &str = "00000000-0000-0000-0000-00000000000e";
        const HOST: &str = "00000000-0000-0000-0000-00000000000b";
        // Nothing registered: nothing to guard, but a slot is still 1..9.
        assert_eq!(check_owner(&layout, Some(&claim(2, "g", OTHER))), Ok(()));
        for invalid in [0, 10] {
            assert_eq!(
                check_owner(&layout, Some(&claim(invalid, "g", OWNER))).unwrap_err(),
                "account_slot_invalid"
            );
        }
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        // A state file that cannot be read is not "nothing registered": only clearing it is taken.
        write_private(&layout.state, b"{ not json").unwrap();
        assert_eq!(
            check_owner(&layout, Some(&claim(1, "g", OWNER))).unwrap_err(),
            "work_host_unreadable"
        );
        assert!(check_orphan(&layout, None, || unreachable!()).is_ok());
        write_private(
            &layout.state,
            json!({
                "server_url": "https://oort.example.com",
                "workspace_id": "00000000-0000-0000-0000-00000000000c",
                "host_id": HOST,
                "owner_member_id": OWNER,
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();
        // A registration from before account slots (or slot 1's): its owner identity decides —
        // another account in slot 1 after a sign-out is refused, the owner in any slot is not.
        assert_eq!(read_registered(&layout).unwrap().account_slot, None);
        assert_eq!(check_owner(&layout, Some(&claim(1, "g1", OWNER))), Ok(()));
        assert_eq!(
            check_owner(&layout, Some(&claim(1, "g1", OTHER))).unwrap_err(),
            "work_host_other_account"
        );
        assert_eq!(
            check_owner(&layout, None).unwrap_err(),
            "work_host_other_account"
        );
        // Registered from slot 2: the slot and its generation are recorded with the host id.
        let state = WorkHostState::default();
        let service = Service {
            layout: layout.clone(),
            sidecar: None,
            development: true,
            state: &state,
        };
        service.record_owner(Some(&claim(2, "g2", OWNER))).unwrap();
        let registered = read_registered(&layout).unwrap();
        assert_eq!(
            (
                registered.account_slot,
                registered.account_generation.as_deref()
            ),
            (Some(2), Some("g2"))
        );
        assert_eq!(check_owner(&layout, Some(&claim(2, "g2", OWNER))), Ok(()));
        // Slot 2 emptied and refilled: the same number with another generation is not the owner.
        assert_eq!(
            check_owner(&layout, Some(&claim(2, "g9", OWNER))).unwrap_err(),
            "work_host_other_account"
        );
        assert_eq!(
            check_owner(&layout, Some(&claim(2, "g2", OTHER))).unwrap_err(),
            "work_host_other_account"
        );
        // Every command's door refuses another account before anything runs (not "not running").
        let other = claim(1, "g1", OTHER);
        for refused in [
            service.start_as(Some(&other)),
            service.stop_as(Some(&other)),
            service.forget_as(Some(&other), false, None, || unreachable!()),
        ] {
            assert_eq!(refused.unwrap_err(), "work_host_other_account");
        }
        assert_eq!(
            service
                .share_session_as(Some(&other), HOST, &json!({}))
                .unwrap_err()
                .code(),
            "workd_refused: work_host_other_account"
        );
        assert_eq!(
            service
                .set_remote_profile_as(Some(&other), "claude", None)
                .unwrap_err()
                .code(),
            "workd_refused: work_host_other_account"
        );
        assert_eq!(
            service
                .prepare_remote_profile_as(Some(&other), "claude", "work")
                .unwrap_err()
                .code(),
            "workd_refused: work_host_other_account"
        );
        assert!(layout.state.exists() && layout.owner_slot.exists());
        assert!(service.stop_as(Some(&claim(2, "g2", OWNER))).is_ok());
        // A record left by an earlier registration (another build registered again since) is not this one's owner.
        write_private(
            &layout.owner_slot,
            json!({ "slot": 3, "generation": "old", "hostId": "another-host" })
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        assert_eq!(check_owner(&layout, Some(&claim(1, "g1", OWNER))), Ok(()));
        // A record that cannot be read names no account: the owner is refused too, clearing is not.
        write_private(&layout.owner_slot, b"not a record").unwrap();
        assert_eq!(
            check_owner(&layout, Some(&claim(2, "g2", OWNER))).unwrap_err(),
            "work_host_other_account"
        );
        // A clearing names the registration it was judged against (code r3 High 5).
        let clearing = OwnerClaim {
            host_id: Some(HOST.to_string()),
            ..other.clone()
        };
        assert!(check_orphan(&layout, clearing.host_id.as_deref(), || unreachable!()).is_ok());
        // Slot 1 registering leaves no record, exactly as a single-login build did.
        service.record_owner(Some(&claim(1, "g1", OWNER))).unwrap();
        assert!(!layout.owner_slot.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Code r3 High 5 · 6 (#6176): a command is bound to the registration and
    /// the server it was judged against, and a registration that cannot be
    /// read is told apart from none — from the status up.
    #[test]
    fn a_command_is_bound_to_the_registration_and_server_it_was_judged_against() {
        let dir = std::env::temp_dir().join(format!("oort-owner-bound-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let layout = layout(&dir);
        layout.ensure_root().unwrap();
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        const WS: &str = "00000000-0000-0000-0000-00000000000c";
        const OWNER: &str = "00000000-0000-0000-0000-00000000000d";
        const HOST: &str = "00000000-0000-0000-0000-00000000000b";
        const NEXT_HOST: &str = "00000000-0000-0000-0000-0000000000b2";
        let register = |host: &str| {
            write_private(
                &layout.state,
                json!({ "server_url": "https://oort.example.com", "workspace_id": WS, "host_id": host, "owner_member_id": OWNER })
                    .to_string()
                    .as_bytes(),
            )
            .unwrap();
        };
        let claim = |origin: &str, host: Option<&str>| OwnerClaim {
            slot: 1,
            generation: "g1".to_string(),
            workspace_id: WS.to_string(),
            member_id: OWNER.to_string(),
            origin: origin.to_string(),
            host_id: host.map(str::to_string),
        };
        let state = WorkHostState::default();
        let service = Service {
            layout: layout.clone(),
            sidecar: None,
            development: true,
            state: &state,
        };
        register(HOST);
        // The owner, on its own server, naming this registration.
        let owner = claim("https://oort.example.com", Some(HOST));
        assert_eq!(check_owner(&layout, Some(&owner)), Ok(()));
        assert_eq!(
            service
                .forget_as(None, true, Some(HOST), || Ok(vec![owner.clone()]))
                .unwrap_err(),
            "work_host_changed"
        );
        // The same ids on another server are another account.
        assert_eq!(
            check_owner(
                &layout,
                Some(&claim("https://elsewhere.example.com", Some(HOST)))
            )
            .unwrap_err(),
            "work_host_other_account"
        );
        // The registration was replaced after the screen judged it: neither a command nor a clearing acts on the new one.
        register(NEXT_HOST);
        for refused in [
            service.start_as(Some(&owner)),
            service.stop_as(Some(&owner)),
            service.forget_as(Some(&owner), false, None, || unreachable!()),
        ] {
            assert_eq!(refused.unwrap_err(), "work_host_changed");
        }
        assert_eq!(
            check_orphan(&layout, owner.host_id.as_deref(), || unreachable!()).unwrap_err(),
            "work_host_changed"
        );
        // A clearing must name the registration it was judged against.
        assert_eq!(
            check_orphan(&layout, None, || unreachable!()).unwrap_err(),
            "work_host_changed"
        );
        assert_eq!(
            check_orphan(&layout, Some(NEXT_HOST), || Ok(Vec::new())),
            Ok(())
        );
        // An owner record that cannot be read — one a registration left before it could name its host
        // included — is reported as such, and only a clearing passes.
        write_private(
            &layout.owner_slot,
            json!({ "slot": 2, "generation": "g2" })
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        let status = service.status();
        assert!(status
            .registered
            .as_ref()
            .is_some_and(|registered| registered.owner_record_unreadable));
        assert!(!status.registration_unreadable);
        assert_eq!(
            check_owner(
                &layout,
                Some(&claim("https://oort.example.com", Some(NEXT_HOST)))
            )
            .unwrap_err(),
            "work_host_other_account"
        );
        // A state file that cannot be read: the status says so (not "not registered"), and nothing registers over it.
        write_private(&layout.state, b"{ not json").unwrap();
        let status = service.status();
        assert_eq!(
            (status.registered.is_none(), status.registration_unreadable),
            (true, true)
        );
        let marks = dir.join("marks");
        let with_sidecar = Service {
            layout: layout.clone(),
            sidecar: Some(fake_sidecar(&dir, &marks)),
            development: true,
            state: &state,
        };
        let refused = with_sidecar.register_within(
            RegisterRequest {
                server_url: "https://oort.example.com".to_string(),
                workspace_id: WS.to_string(),
                display_name: "도현 맥북".to_string(),
                access_token: "unused".to_string(),
                owner: Some(claim("https://oort.example.com", None)),
            },
            &mut |_| Err("never asked".to_string()),
            &[found("claude")],
            Duration::from_secs(5),
        );
        assert_eq!(refused.unwrap_err(), "work_host_unreadable");
        assert!(!marks.exists(), "no child ran");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_answer_lines_are_closed_shapes() {
        assert_eq!(
            signing_answer_line(&Ok(RegistrationAnswer::Unsigned)),
            r#"{"unsigned":true}"#
        );
        assert!(signing_answer_line(&Err("x".repeat(500))).len() < 160);
    }

    #[test]
    fn status_reports_configured_tools_only_when_registered() {
        const WS: &str = "00000000-0000-7000-8000-000000000001";
        const HOST: &str = "00000000-0000-7000-8000-00000000f001";
        const OWNER: &str = "00000000-0000-7000-8000-00000000000a";
        let dir =
            std::env::temp_dir().join(format!("oort-configured-tools-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let layout = Layout::new(&dir.join("app"), &dir.join("home"));
        std::fs::create_dir_all(&layout.root).unwrap();
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        let state = WorkHostState::default();
        let service = Service {
            layout: layout.clone(),
            sidecar: None,
            development: true,
            state: &state,
        };
        assert_eq!(service.status().allowed_tools, None);

        let config = build_config(
            &layout,
            "https://oort.example.com",
            WS,
            "Mac",
            &[found("codex"), found("claude")],
        )
        .unwrap();
        write_private(
            &layout.config,
            serde_json::to_string(&config).unwrap().as_bytes(),
        )
        .unwrap();
        // Not registered yet: config alone does not claim allowed tools.
        assert_eq!(service.status().allowed_tools, None);

        let host_state = json!({
            "host_id": HOST,
            "workspace_id": WS,
            "owner_member_id": OWNER,
            "server_url": "https://oort.example.com",
        });
        write_private(&layout.state, host_state.to_string().as_bytes()).unwrap();
        assert_eq!(
            service.status().allowed_tools,
            Some(vec!["claude".to_string(), "codex".to_string()])
        );

        // Unreadable config fails closed to None (unknown).
        write_private(&layout.config, b"{ bad json").unwrap();
        assert_eq!(service.status().allowed_tools, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn every_start_names_the_apps_data_folder_to_workd() {
        let dir = std::env::temp_dir().join(format!("oort-app-data-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let layout = layout(&dir);
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        let registration = json!({
            "server_url": "https://oort.example.com",
            "workspace_id": "00000000-0000-7000-8000-00000000000c",
            "host_id": "00000000-0000-7000-8000-00000000000b",
            "owner_member_id": "00000000-0000-7000-8000-00000000000d",
        });
        write_private(&layout.state, registration.to_string().as_bytes()).unwrap();
        let (bin, told) = (dir.join("fake-workd-env"), dir.join("told"));
        let script = format!(
            "#!/bin/sh\nread secret\nprintf %s \"$MOMO_WORKD_APP_DATA_DIR\" > '{0}.part'\nmv '{0}.part' '{0}'\nsleep 30\n",
            told.display()
        );
        std::fs::write(&bin, script).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
        let state = WorkHostState::default();
        let service = Service {
            layout,
            sidecar: Some(bin),
            development: false,
            state: &state,
        };
        service.start().unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        while !told.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        state.stop_now();
        let heard = std::fs::read_to_string(&told).unwrap_or_default();
        assert_eq!(Path::new(&heard), dir.join("data"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- #7704: work_host_sync_tools -------------------------------------------

    fn long_running_fake_sidecar(
        dir: &Path,
        registration_json: &str,
        state_path: &Path,
        runs_log: &Path,
    ) -> PathBuf {
        let bin = dir.join("fake-workd-sync");
        std::fs::write(
            &bin,
            format!(
                "#!/bin/sh\ncase \"$1\" in\n  register) read line; echo '{}' > '{}' ;;\n  run) read secret; echo run >> '{}'; trap 'exit 0' TERM; sleep 30 ;;\nesac\n",
                registration_json,
                state_path.display(),
                runs_log.display(),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
        bin
    }

    #[test]
    fn sync_tools_adds_later_installed_tool_keeps_identity_and_restarts() {
        const WS: &str = "00000000-0000-7000-8000-00000000000c";
        const HOST: &str = "00000000-0000-7000-8000-00000000000b";
        const OWNER: &str = "00000000-0000-7000-8000-00000000000d";
        let dir = std::env::temp_dir().join(format!("oort-sync-tools-ok-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let layout = layout(&dir);
        layout.ensure_root().unwrap();
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        std::fs::create_dir_all(layout.dev_key.parent().unwrap()).unwrap();
        write_private(&layout.dev_key, b"dev-key-seed-unchanged\n").unwrap();
        let registration_json = json!({
            "server_url": "https://oort.example.com",
            "workspace_id": WS,
            "host_id": HOST,
            "owner_member_id": OWNER,
        })
        .to_string();
        let runs_log = dir.join("runs.log");
        let bin = long_running_fake_sidecar(&dir, &registration_json, &layout.state, &runs_log);
        let state = WorkHostState::default();
        let service = Service {
            layout: layout.clone(),
            sidecar: Some(bin),
            development: true,
            state: &state,
        };
        let owner = OwnerClaim {
            slot: 1,
            generation: "g1".into(),
            workspace_id: WS.into(),
            member_id: OWNER.into(),
            origin: "https://oort.example.com".into(),
            host_id: Some(HOST.into()),
        };

        // Register with only `claude` installed.
        let initial = service
            .register_within(
                RegisterRequest {
                    server_url: "https://oort.example.com".into(),
                    workspace_id: WS.into(),
                    display_name: "Mac".into(),
                    access_token: "sample".into(),
                    owner: Some(owner.clone()),
                },
                &mut |_| Ok(RegistrationAnswer::Unsigned),
                &[found("claude")],
                Duration::from_secs(5),
            )
            .unwrap();
        assert_eq!(initial.allowed_tools, Some(vec!["claude".to_string()]));
        assert!(initial.running);

        // Before resync, repeated status reads still report only `claude`.
        assert_eq!(
            service.status().allowed_tools,
            Some(vec!["claude".to_string()])
        );
        let state_before = std::fs::read(&layout.state).unwrap();
        let key_before = std::fs::read(&layout.dev_key).unwrap();
        let pid_before = state.running().unwrap().pid;

        // Now `codex` is also installed: explicit sync rewrites `workd.json` and restarts.
        let synced = service
            .sync_tools_with(
                Some(&owner),
                &[found("claude"), found("codex"), found("grok")],
            )
            .unwrap();
        assert_eq!(
            synced.allowed_tools,
            vec!["claude".to_string(), "codex".to_string()],
            "closed table only: unknown tool `grok` is never added"
        );
        assert!(synced.running);
        // The wire payload carries tool keys and running state only: zero paths, versions, or account ids.
        let wire = serde_json::to_string(&synced).unwrap();
        assert!(!wire.contains('/'), "no path in wire payload: {wire}");
        assert!(
            !wire.contains(OWNER),
            "no account id in wire payload: {wire}"
        );
        assert!(!wire.contains(HOST), "no host id in wire payload: {wire}");
        assert!(
            !wire.contains(WS),
            "no workspace id in wire payload: {wire}"
        );

        assert_eq!(
            service.status().allowed_tools,
            Some(vec!["claude".to_string(), "codex".to_string()])
        );
        // Host identity (state + key) is preserved byte-for-byte.
        assert_eq!(std::fs::read(&layout.state).unwrap(), state_before);
        assert_eq!(std::fs::read(&layout.dev_key).unwrap(), key_before);
        // Sidecar was restarted (new child pid).
        let pid_after = state.running().unwrap().pid;
        assert_ne!(pid_before, pid_after);

        state.stop_now();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_tools_refuses_non_owner_unregistered_other_workspace_and_empty_with_zero_changes() {
        const WS: &str = "00000000-0000-7000-8000-00000000000c";
        const OTHER_WS: &str = "00000000-0000-7000-8000-000000000099";
        const HOST: &str = "00000000-0000-7000-8000-00000000000b";
        const OWNER: &str = "00000000-0000-7000-8000-00000000000d";
        const OTHER: &str = "00000000-0000-7000-8000-00000000000e";
        let dir = std::env::temp_dir().join(format!("oort-sync-tools-deny-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let layout = layout(&dir);
        layout.ensure_root().unwrap();
        let state = WorkHostState::default();
        let runs_log = dir.join("runs.log");
        let bin = long_running_fake_sidecar(&dir, "{}", &layout.state, &runs_log);
        let service = Service {
            layout: layout.clone(),
            sidecar: Some(bin),
            development: true,
            state: &state,
        };
        let owner = OwnerClaim {
            slot: 1,
            generation: "g1".into(),
            workspace_id: WS.into(),
            member_id: OWNER.into(),
            origin: "https://oort.example.com".into(),
            host_id: Some(HOST.into()),
        };

        // 1. Unregistered Mac: refused, zero changes.
        assert_eq!(
            service
                .sync_tools_with(Some(&owner), &[found("claude")])
                .unwrap_err(),
            "not_registered"
        );
        assert!(!layout.config.exists());
        assert!(state.running().is_none());

        // Set up a registered Mac with only `claude`.
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        write_private(
            &layout.state,
            json!({
                "server_url": "https://oort.example.com",
                "workspace_id": WS,
                "host_id": HOST,
                "owner_member_id": OWNER,
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();
        let config = build_config(
            &layout,
            "https://oort.example.com",
            WS,
            "Mac",
            &[found("claude")],
        )
        .unwrap();
        write_private(&layout.config, &serde_json::to_vec_pretty(&config).unwrap()).unwrap();
        let config_before = std::fs::read(&layout.config).unwrap();

        // 2. Other account, other workspace, other server, missing owner, wrong host_id: all refused with zero changes.
        let other_account = OwnerClaim {
            member_id: OTHER.into(),
            ..owner.clone()
        };
        let other_workspace = OwnerClaim {
            workspace_id: OTHER_WS.into(),
            ..owner.clone()
        };
        let other_origin = OwnerClaim {
            origin: "https://elsewhere.example.com".into(),
            ..owner.clone()
        };
        let wrong_host = OwnerClaim {
            host_id: Some("00000000-0000-7000-8000-00000000ffff".into()),
            ..owner.clone()
        };
        for (claim, expected) in [
            (Some(&other_account), "work_host_other_account"),
            (Some(&other_workspace), "work_host_other_account"),
            (Some(&other_origin), "work_host_other_account"),
            (None, "work_host_other_account"),
            (Some(&wrong_host), "work_host_changed"),
        ] {
            assert_eq!(
                service
                    .sync_tools_with(claim, &[found("claude"), found("codex")])
                    .unwrap_err(),
                expected
            );
            assert_eq!(std::fs::read(&layout.config).unwrap(), config_before);
            assert!(state.running().is_none());
        }

        // 3. Empty resulting allowlist (0 found adapters): refused with zero changes.
        assert_eq!(
            service.sync_tools_with(Some(&owner), &[]).unwrap_err(),
            "sync_tools_empty"
        );
        assert_eq!(std::fs::read(&layout.config).unwrap(), config_before);
        assert!(state.running().is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_tools_refuses_corrupt_config_and_corrupt_owner_slot_with_zero_changes() {
        const WS: &str = "00000000-0000-7000-8000-00000000000c";
        const HOST: &str = "00000000-0000-7000-8000-00000000000b";
        const OWNER: &str = "00000000-0000-7000-8000-00000000000d";
        let dir =
            std::env::temp_dir().join(format!("oort-sync-tools-corrupt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let layout = layout(&dir);
        layout.ensure_root().unwrap();
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        write_private(
            &layout.state,
            json!({
                "server_url": "https://oort.example.com",
                "workspace_id": WS,
                "host_id": HOST,
                "owner_member_id": OWNER,
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();
        let state = WorkHostState::default();
        let runs_log = dir.join("runs.log");
        let bin = long_running_fake_sidecar(&dir, "{}", &layout.state, &runs_log);
        let service = Service {
            layout: layout.clone(),
            sidecar: Some(bin),
            development: true,
            state: &state,
        };
        let owner = OwnerClaim {
            slot: 1,
            generation: "g1".into(),
            workspace_id: WS.into(),
            member_id: OWNER.into(),
            origin: "https://oort.example.com".into(),
            host_id: Some(HOST.into()),
        };

        // 1. Corrupt `workd.json` (malformed JSON and non-object JSON): refused with zero changes.
        for corrupt in [b"{not-valid-json".as_slice(), b"[]".as_slice()] {
            write_private(&layout.config, corrupt).unwrap();
            assert_eq!(
                service
                    .sync_tools_with(Some(&owner), &[found("claude"), found("codex")])
                    .unwrap_err(),
                "work_host_config_unreadable"
            );
            assert_eq!(std::fs::read(&layout.config).unwrap(), corrupt);
            assert!(state.running().is_none());
        }

        // 2. Missing `workd.json`: refused with zero changes.
        std::fs::remove_file(&layout.config).unwrap();
        assert_eq!(
            service
                .sync_tools_with(Some(&owner), &[found("claude"), found("codex")])
                .unwrap_err(),
            "work_host_config_unreadable"
        );
        assert!(!layout.config.exists());
        assert!(state.running().is_none());

        // 3. Corrupt `owner-slot`: owner_record_unreadable -> refused as other account with zero changes.
        let valid_config = build_config(
            &layout,
            "https://oort.example.com",
            WS,
            "Mac",
            &[found("claude")],
        )
        .unwrap();
        write_private(
            &layout.config,
            &serde_json::to_vec_pretty(&valid_config).unwrap(),
        )
        .unwrap();
        let config_before = std::fs::read(&layout.config).unwrap();
        let corrupt_owner = b"{broken-owner-slot";
        write_private(&layout.owner_slot, corrupt_owner).unwrap();

        assert_eq!(
            service
                .sync_tools_with(Some(&owner), &[found("claude"), found("codex")])
                .unwrap_err(),
            "work_host_other_account"
        );
        assert_eq!(std::fs::read(&layout.config).unwrap(), config_before);
        assert_eq!(std::fs::read(&layout.owner_slot).unwrap(), corrupt_owner);
        assert!(state.running().is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_tools_narrows_io_and_start_errors_to_closed_codes() {
        const WS: &str = "00000000-0000-7000-8000-00000000000c";
        const HOST: &str = "00000000-0000-7000-8000-00000000000b";
        const OWNER: &str = "00000000-0000-7000-8000-00000000000d";
        let dir =
            std::env::temp_dir().join(format!("oort-sync-tools-closed-err-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let layout = layout(&dir);
        layout.ensure_root().unwrap();
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        write_private(
            &layout.state,
            json!({
                "server_url": "https://oort.example.com",
                "workspace_id": WS,
                "host_id": HOST,
                "owner_member_id": OWNER,
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();
        let config = build_config(
            &layout,
            "https://oort.example.com",
            WS,
            "Mac",
            &[found("claude")],
        )
        .unwrap();
        write_private(&layout.config, &serde_json::to_vec_pretty(&config).unwrap()).unwrap();
        let owner = OwnerClaim {
            slot: 1,
            generation: "g1".into(),
            workspace_id: WS.into(),
            member_id: OWNER.into(),
            origin: "https://oort.example.com".into(),
            host_id: Some(HOST.into()),
        };

        // 1. Write failure on read-only root -> closed code `config_write_failed`, zero raw OS text.
        let state = WorkHostState::default();
        let service = Service {
            layout: layout.clone(),
            sidecar: Some(dir.join("missing-sidecar")),
            development: true,
            state: &state,
        };
        let config_before = std::fs::read(&layout.config).unwrap();
        std::fs::set_permissions(&layout.root, std::fs::Permissions::from_mode(0o500)).unwrap();
        let write_err = service
            .sync_tools_with(Some(&owner), &[found("claude"), found("codex")])
            .unwrap_err();
        std::fs::set_permissions(&layout.root, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(write_err, "config_write_failed");
        assert!(!write_err.contains(':') && !write_err.contains('/'));
        assert_eq!(std::fs::read(&layout.config).unwrap(), config_before);
        assert!(state.running().is_none());

        // 2. Restart failure (missing sidecar executable) -> closed code `start_failed`, zero raw OS text.
        let start_err = service
            .sync_tools_with(Some(&owner), &[found("claude"), found("codex")])
            .unwrap_err();
        assert_eq!(start_err, "start_failed");
        assert!(!start_err.contains(':') && !start_err.contains('/'));
        assert!(state.running().is_none());

        // 3. `closed_sync_tools_error` strips raw paths/details from every wrapper prefix.
        assert_eq!(
            closed_sync_tools_error("config: Permission denied (os error 13) /Users/me/workd.json"),
            "config_write_failed"
        );
        assert_eq!(
            closed_sync_tools_error("workd log: Permission denied /Users/me/workd.log"),
            "start_failed"
        );
        assert_eq!(
            closed_sync_tools_error("work-host folder: Read-only file system"),
            "start_failed"
        );
        assert_eq!(
            closed_sync_tools_error("start_failed: No such file or directory (os error 2)"),
            "start_failed"
        );
        assert_eq!(
            closed_sync_tools_error("app data folder: /Users/me/Library"),
            "sync_tools_failed"
        );
        assert_eq!(
            closed_sync_tools_error("task: join error"),
            "sync_tools_failed"
        );
        assert_eq!(
            closed_sync_tools_error("sync_tools_empty"),
            "sync_tools_empty"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_tools_is_never_called_by_status_or_app_start() {
        // 1. Static source check across `Service::status`, `Service::start`,
        //    `work_host_status`, and `start_if_registered`.
        let src = include_str!("work_host.rs");
        let code = &src[..src.find("#[cfg(test)]").unwrap()];
        let status_fn = code
            .split("pub fn status(&self)")
            .nth(1)
            .unwrap()
            .split("pub fn host_trust")
            .next()
            .unwrap();
        let service_start_fn = code
            .split("pub fn start(&self)")
            .nth(1)
            .unwrap()
            .split("pub fn stop(&self)")
            .next()
            .unwrap();
        let command_status_fn = code
            .split("pub async fn work_host_status(")
            .nth(1)
            .unwrap()
            .split("pub async fn work_host_register(")
            .next()
            .unwrap();
        let app_start_fn = code.split("pub fn start_if_registered(").nth(1).unwrap();

        for (name, body) in [
            ("Service::status", status_fn),
            ("Service::start", service_start_fn),
            ("work_host_status", command_status_fn),
            ("start_if_registered", app_start_fn),
        ] {
            assert!(!body.trim().is_empty(), "{name} slice must be non-empty");
            assert!(
                !body.contains("sync_tools")
                    && !body.contains("rewrite_config_tools")
                    && !body.contains("write_private"),
                "{name} must never sync or rewrite tools without explicit user action"
            );
        }

        // 2. Runtime negative control: in a registered temp directory with a
        //    running sidecar, `start()` and `status()` leave `workd.json` bytes
        //    and the running child pid completely untouched.
        const WS: &str = "00000000-0000-7000-8000-00000000000c";
        const HOST: &str = "00000000-0000-7000-8000-00000000000b";
        const OWNER: &str = "00000000-0000-7000-8000-00000000000d";
        let dir = std::env::temp_dir().join(format!("oort-sync-tools-noop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let layout = layout(&dir);
        layout.ensure_root().unwrap();
        std::fs::create_dir_all(layout.state.parent().unwrap()).unwrap();
        let registration_json = json!({
            "server_url": "https://oort.example.com",
            "workspace_id": WS,
            "host_id": HOST,
            "owner_member_id": OWNER,
        })
        .to_string();
        write_private(&layout.state, registration_json.as_bytes()).unwrap();
        let config = build_config(
            &layout,
            "https://oort.example.com",
            WS,
            "Mac",
            &[found("claude")],
        )
        .unwrap();
        write_private(&layout.config, &serde_json::to_vec_pretty(&config).unwrap()).unwrap();
        let config_before = std::fs::read(&layout.config).unwrap();

        let runs_log = dir.join("runs.log");
        let bin = long_running_fake_sidecar(&dir, &registration_json, &layout.state, &runs_log);
        let state = WorkHostState::default();
        let service = Service {
            layout: layout.clone(),
            sidecar: Some(bin),
            development: true,
            state: &state,
        };

        service.start().unwrap();
        let pid_before = state.running().unwrap().pid;
        assert_eq!(std::fs::read(&layout.config).unwrap(), config_before);

        let status = service.status();
        assert_eq!(status.allowed_tools, Some(vec!["claude".to_string()]));
        assert!(status.running);
        assert_eq!(std::fs::read(&layout.config).unwrap(), config_before);
        assert_eq!(state.running().unwrap().pid, pid_before);

        state.stop_now();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
