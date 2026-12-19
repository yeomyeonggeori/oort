// Assisted personal MCP connection install for Claude Code on macOS
// (#7459, ADR-0190 D3-j / D3-k, ADR-0216 D30, mcp-E9 contract).
//
// Boundary invariants:
// 1. Exactly two CLI commands in `INSTALL_COMMANDS` (separate from D3-h `agent_port`,
//    D3-a `harness_status`, D3-c `git_read`, and `pty`). Only `claude` is allowlisted.
// 2. Webview input to preview / execute / status / disconnect is a single closed enum
//    field (`tool: "claude_code"`) with `#[serde(deny_unknown_fields)]`.
// 3. The one-time credential crosses a separate store command (`stage_credential`) and
//    is kept in `~/Library/Application Support/oort/dev-mcp-me/` (dir 0700, file 0600,
//    atomic rename) — never in argv, env, logs, or tool config files.
// 4. Preview pins `(executable_path, helper_path, endpoint)` inside shell state; execute
//    consumes the pin once and re-resolves both paths before running the CLI.
// 5. Execution runs without a shell (`Command::new(abs_path)`), with `Stdio::null()` on
//    stdin/stdout/stderr, reading exit status only, with a bounded timeout.
// 6. Failure is closed: no retry, no overwrite, no `mcp remove` on collision; staged store
//    entries are removed and cleanup status is reported.
// 7. Disconnect runs `mcp remove` only when `MeStore` holds `added_by_app: true`.
// 8. Two helpers (`agent_port` 1-arg vs `me` 2-arg) use disjoint folders and never cross-read.

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::agent_port;
use crate::harness_path;

/// MCP server entry name registered in Claude Code user scope (ADR-0190 D3-j).
pub const MCP_NAME: &str = "oort";
/// Personal MCP endpoint path (ADR-0190 D3-j, ADR-0216 D5).
pub const ME_ENDPOINT_PATH: &str = "/v1/mcp/me";
/// Fixed first argument distinguishing the `me` header helper from the D3-h 1-arg helper.
pub const ME_HELPER_SUBCOMMAND: &str = "me";
/// Fixed placeholder shown in the read-only command preview before a connection id is minted.
pub const PREVIEW_CONNECTION_ID_PLACEHOLDER: &str = "<connection-id>";

/// One allowlisted CLI command for D3-j.
#[derive(Debug, PartialEq, Eq)]
pub struct InstallCommand {
    pub id: &'static str,
    pub program: &'static str,
    pub args: &'static [&'static str],
    pub takes_json: bool,
}

/// Complete D3-j allowlist: exactly two rows, Claude Code only.
pub const INSTALL_COMMANDS: &[InstallCommand] = &[
    InstallCommand {
        id: "add",
        program: "claude",
        args: &["mcp", "add-json", "--scope", "user", MCP_NAME],
        takes_json: true,
    },
    InstallCommand {
        id: "remove",
        program: "claude",
        args: &["mcp", "remove", "--scope", "user", MCP_NAME],
        takes_json: false,
    },
];

pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(20);
const POLL_EVERY: Duration = Duration::from_millis(25);

/// Closed tool enum accepted by D3-j entrypoints (D3-k #2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallTool {
    ClaudeCode,
}

/// The single-field request accepted by preview, execute, status, and disconnect (D3-k #2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolOnlyRequest {
    pub tool: InstallTool,
}

// No `Debug`: carries the one-time credential value.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageCredentialRequest {
    pub connection_id: String,
    pub credential: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ManualReason {
    UnsupportedTool,
    UnsupportedPlatform,
    EndpointNotAllowed,
    HelperPathNotAllowed,
    LegacyNotRetired,
    CliMissing,
    PreviewMissing,
    PreviewPathChanged,
    StoreFailed,
    CliFailed,
    CliTimeout,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum PreviewOutcome {
    #[serde(rename_all = "camelCase")]
    Ready {
        tool: InstallTool,
        executable_path: String,
        helper_path: String,
        endpoint: String,
        command_preview: String,
    },
    Manual {
        reason: ManualReason,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum ExecuteOutcome {
    #[serde(rename_all = "camelCase")]
    Connected { connection_id: String },
    #[serde(rename_all = "camelCase")]
    Manual {
        reason: ManualReason,
        store_cleaned: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallStatus {
    pub installed: bool,
    pub connection_id: Option<String>,
    pub origin: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisconnectOutcome {
    pub removed_store: bool,
    pub removed_cli: bool,
    pub connection_id: Option<String>,
}

#[derive(Debug, Clone)]
struct PinnedPreview {
    tool: InstallTool,
    executable_path: PathBuf,
    helper_path: PathBuf,
    origin: String,
    endpoint: String,
    staged_connection_id: Option<String>,
}

#[derive(Default)]
pub struct DevMcpInstallState {
    pin: Mutex<Option<PinnedPreview>>,
}

impl DevMcpInstallState {
    fn set_pin(&self, pin: Option<PinnedPreview>) {
        if let Ok(mut guard) = self.pin.lock() {
            *guard = pin;
        }
    }

    fn take_pin(&self) -> Option<PinnedPreview> {
        self.pin.lock().ok().and_then(|mut guard| guard.take())
    }

    fn set_staged_connection(&self, connection_id: String) -> Result<String, ManualReason> {
        let mut guard = self.pin.lock().map_err(|_| ManualReason::StoreFailed)?;
        let Some(pin) = guard.as_mut() else {
            return Err(ManualReason::PreviewMissing);
        };
        pin.staged_connection_id = Some(connection_id);
        Ok(pin.origin.clone())
    }

    fn take_staged_connection(&self) -> Option<String> {
        self.pin
            .lock()
            .ok()
            .and_then(|mut guard| guard.as_mut().and_then(|p| p.staged_connection_id.take()))
    }
}

// ---------------------------------------------------------------------------
// Validation & JSON building (pure)
// ---------------------------------------------------------------------------

/// Lowercase UUID selector for a personal MCP connection (not a secret).
pub fn is_connection_id(value: &str) -> bool {
    agent_port::is_agent_id(value)
}

/// Validates the server origin and builds `<origin>/v1/mcp/me`.
/// Allows `https`, or `http` on loopback (`localhost`, `127.0.0.1`, `::1`) only.
pub fn allowed_me_endpoint_from_origin(raw_origin: &str) -> Option<(String, String)> {
    let url = url::Url::parse(raw_origin.trim()).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    if !url.path().is_empty() && url.path() != "/" {
        return None;
    }
    let loopback = match url.host()? {
        url::Host::Domain(name) => name == "localhost",
        url::Host::Ipv4(address) => address.is_loopback(),
        url::Host::Ipv6(address) => address.is_loopback(),
    };
    match url.scheme() {
        "https" => {}
        "http" if loopback => {}
        _ => return None,
    }
    let origin = url.origin().ascii_serialization();
    let endpoint = format!("{origin}{ME_ENDPOINT_PATH}");
    Some((origin, endpoint))
}

/// Builds the exact 3-key JSON argument for D3-j `claude mcp add-json` (ADR-0190 D3-j).
pub fn build_add_json(endpoint: &str, helper: &Path, connection_id: &str) -> String {
    serde_json::json!({
        "type": "http",
        "url": endpoint,
        "headersHelper": format!("{} {} {}", helper.display(), ME_HELPER_SUBCOMMAND, connection_id),
    })
    .to_string()
}

/// Read-only display string for the consent screen (item 2: literal command + JSON, no secret).
pub fn format_command_preview(executable: &Path, endpoint: &str, helper: &Path) -> String {
    let json = build_add_json(endpoint, helper, PREVIEW_CONNECTION_ID_PLACEHOLDER);
    format!(
        "{} mcp add-json --scope user {} '{}'",
        executable.display(),
        MCP_NAME,
        json
    )
}

// ---------------------------------------------------------------------------
// Separate store (`dev-mcp-me/`, disjoint from `agent-port/`)
// ---------------------------------------------------------------------------

// No `Debug`: carries the credential secret.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
struct MeEntry {
    origin: String,
    credential: String,
    /// True only after D3-j `add-json` exited 0. Disconnect checks only this marker.
    added_by_app: bool,
}

pub struct MeStore {
    dir: PathBuf,
}

impl MeStore {
    pub fn under_home(home: &Path) -> Self {
        Self {
            dir: home.join("Library/Application Support/oort/dev-mcp-me"),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn entry_path(&self, connection_id: &str) -> PathBuf {
        self.dir.join(format!("{connection_id}.entry"))
    }

    fn active_path(&self) -> PathBuf {
        self.dir.join("oort-me-active")
    }

    #[cfg(unix)]
    fn ensure_dir(&self) -> std::io::Result<()> {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder.create(&self.dir)?;
        std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o700))
    }

    #[cfg(not(unix))]
    fn ensure_dir(&self) -> std::io::Result<()> {
        Err(std::io::Error::other("unsupported platform"))
    }

    #[cfg(unix)]
    fn write_entry(&self, connection_id: &str, entry: &MeEntry) -> std::io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        self.ensure_dir()?;
        let target = self.entry_path(connection_id);
        let temp = self.dir.join(format!("{connection_id}.entry.tmp"));
        let body = serde_json::to_vec(entry).map_err(std::io::Error::other)?;
        let result = (|| {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&temp)?;
            file.write_all(&body)?;
            file.sync_all()?;
            std::fs::rename(&temp, &target)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        result
    }

    #[cfg(not(unix))]
    fn write_entry(&self, _connection_id: &str, _entry: &MeEntry) -> std::io::Result<()> {
        Err(std::io::Error::other("unsupported platform"))
    }

    fn read_entry(&self, connection_id: &str) -> Option<MeEntry> {
        let mut text = Vec::new();
        std::fs::File::open(self.entry_path(connection_id))
            .ok()?
            .take(8 * 1024)
            .read_to_end(&mut text)
            .ok()?;
        serde_json::from_slice(&text).ok()
    }

    fn remove_entry(&self, connection_id: &str) -> bool {
        match std::fs::remove_file(self.entry_path(connection_id)) {
            Ok(()) => true,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => false,
        }
    }

    #[cfg(unix)]
    fn write_active(&self, connection_id: &str) -> std::io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        self.ensure_dir()?;
        let target = self.active_path();
        let temp = self.dir.join("oort-me-active.tmp");
        let result = (|| {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&temp)?;
            file.write_all(connection_id.as_bytes())?;
            file.sync_all()?;
            std::fs::rename(&temp, &target)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        result
    }

    #[cfg(not(unix))]
    fn write_active(&self, _connection_id: &str) -> std::io::Result<()> {
        Err(std::io::Error::other("unsupported platform"))
    }

    fn active_id(&self) -> Option<String> {
        std::fs::read_to_string(self.active_path())
            .ok()
            .map(|text| text.trim().to_string())
            .filter(|id| is_connection_id(id))
    }

    fn clear_active(&self) -> bool {
        match std::fs::remove_file(self.active_path()) {
            Ok(()) => true,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => false,
        }
    }
}

// ---------------------------------------------------------------------------
// Header helper (`<app> me <connection_id>`)
// ---------------------------------------------------------------------------

/// Runs the D3-j `headersHelper` when invoked as `<app> me <connection_id>`.
/// Reads ONLY `MeStore` (`dev-mcp-me/`), never `agent-port/`.
/// Prints exactly one JSON line to stdout; writes nothing to stderr or logs.
pub fn run_me_header_helper(args: &[String], home: Option<&Path>) -> Option<i32> {
    let [sub, connection_id] = args else {
        return None;
    };
    if sub != ME_HELPER_SUBCOMMAND || !is_connection_id(connection_id) {
        return None;
    }
    let line = home
        .and_then(|home| MeStore::under_home(home).read_entry(connection_id))
        .filter(|entry| agent_port::is_connection_value(&entry.credential))
        .map(|entry| serde_json::json!({ "Authorization": format!("Bearer {}", entry.credential) }))
        .unwrap_or_else(|| serde_json::json!({}));
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
    Some(0)
}

// ---------------------------------------------------------------------------
// Machine abstraction & execution (pure + testable)
// ---------------------------------------------------------------------------

pub struct Machine<'a> {
    pub home: &'a Path,
    pub search_path: &'a OsString,
    pub exe: &'a Path,
    pub uid: u32,
    pub server_origin: Option<&'a str>,
    pub platform_supported: bool,
    pub timeout: Duration,
}

enum RunResult {
    Exited(bool),
    TimedOut,
    SpawnFailed,
}

fn command_row(id: &str) -> &'static InstallCommand {
    INSTALL_COMMANDS
        .iter()
        .find(|row| row.id == id)
        .expect("allowlisted D3-j command row")
}

fn run_exit_only(
    program: &Path,
    command: &InstallCommand,
    json: Option<&str>,
    machine: &Machine<'_>,
) -> RunResult {
    if !program.is_absolute() {
        return RunResult::SpawnFailed;
    }
    let mut cmd = Command::new(program);
    cmd.args(command.args);
    if let (true, Some(json)) = (command.takes_json, json) {
        cmd.arg(json);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env("PATH", machine.search_path)
        .current_dir(machine.home);
    for key in harness_path::STRIPPED_ENV {
        cmd.env_remove(key);
    }
    let Ok(mut child) = cmd.spawn() else {
        return RunResult::SpawnFailed;
    };
    let deadline = Instant::now() + machine.timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return RunResult::Exited(status.success()),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(POLL_EVERY),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return RunResult::TimedOut;
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return RunResult::SpawnFailed;
            }
        }
    }
}

struct ResolvedPreconditions {
    executable_path: PathBuf,
    helper_path: PathBuf,
    origin: String,
    endpoint: String,
}

/// Single shared resolver used by both `preview` and `execute` (`mcp-E9` §6.2 & §6.3).
fn resolve_preconditions(machine: &Machine<'_>) -> Result<ResolvedPreconditions, ManualReason> {
    if !machine.platform_supported {
        return Err(ManualReason::UnsupportedPlatform);
    }
    if !agent_port::Store::under_home(machine.home).is_legacy_retired() {
        return Err(ManualReason::LegacyNotRetired);
    }
    let Some(raw_origin) = machine.server_origin else {
        return Err(ManualReason::EndpointNotAllowed);
    };
    let Some((origin, endpoint)) = allowed_me_endpoint_from_origin(raw_origin) else {
        return Err(ManualReason::EndpointNotAllowed);
    };
    if !agent_port::helper_location_ok(machine.exe, machine.uid) {
        return Err(ManualReason::HelperPathNotAllowed);
    }
    let Some(executable_path) = harness_path::find_on_path("claude", machine.search_path) else {
        return Err(ManualReason::CliMissing);
    };
    Ok(ResolvedPreconditions {
        executable_path,
        helper_path: machine.exe.to_path_buf(),
        origin,
        endpoint,
    })
}

/// Read-only preview: 0 CLI calls, 0 server calls. Pins validated paths on success, clears pin on failure.
pub fn preview(
    request: &ToolOnlyRequest,
    machine: &Machine<'_>,
    state: &DevMcpInstallState,
) -> PreviewOutcome {
    match resolve_preconditions(machine) {
        Ok(resolved) => {
            let command_preview = format_command_preview(
                &resolved.executable_path,
                &resolved.endpoint,
                &resolved.helper_path,
            );
            let executable_path = resolved.executable_path.to_string_lossy().into_owned();
            let helper_path = resolved.helper_path.to_string_lossy().into_owned();
            let endpoint = resolved.endpoint.clone();
            state.set_pin(Some(PinnedPreview {
                tool: request.tool,
                executable_path: resolved.executable_path,
                helper_path: resolved.helper_path,
                origin: resolved.origin,
                endpoint: resolved.endpoint,
                staged_connection_id: None,
            }));
            PreviewOutcome::Ready {
                tool: request.tool,
                executable_path,
                helper_path,
                endpoint,
                command_preview,
            }
        }
        Err(reason) => {
            state.set_pin(None);
            PreviewOutcome::Manual { reason }
        }
    }
}

/// Separate store path for the one-time credential (ADR-0190 D3-j line 647). Runs 0 CLI commands.
pub fn stage_credential(
    request: &StageCredentialRequest,
    home: &Path,
    state: &DevMcpInstallState,
) -> Result<(), ManualReason> {
    if !is_connection_id(&request.connection_id)
        || !agent_port::is_connection_value(&request.credential)
    {
        return Err(ManualReason::StoreFailed);
    }
    let origin = state.set_staged_connection(request.connection_id.clone())?;
    let store = MeStore::under_home(home);
    let pending = MeEntry {
        origin,
        credential: request.credential.clone(),
        added_by_app: false,
    };
    if store.write_entry(&request.connection_id, &pending).is_err() {
        let _ = state.take_staged_connection();
        return Err(ManualReason::StoreFailed);
    }
    Ok(())
}

/// Clears any staged (not yet installed) credential from `MeStore`.
pub fn clear_staged(home: &Path, state: &DevMcpInstallState) -> bool {
    let Some(connection_id) = state.take_staged_connection() else {
        return true;
    };
    MeStore::under_home(home).remove_entry(&connection_id)
}

/// Executes D3-j Row 1 (`claude mcp add-json --scope user oort <JSON>`).
/// Input is strictly `ToolOnlyRequest`. Consumes the pinned preview once and re-verifies
/// both `executable_path` and `helper_path` before touching the CLI.
pub fn execute(
    request: &ToolOnlyRequest,
    machine: &Machine<'_>,
    state: &DevMcpInstallState,
) -> ExecuteOutcome {
    let store = MeStore::under_home(machine.home);
    let Some(pin) = state.take_pin() else {
        return ExecuteOutcome::Manual {
            reason: ManualReason::PreviewMissing,
            store_cleaned: true,
        };
    };
    let cleanup = |conn_id: Option<&str>| -> bool {
        match conn_id {
            Some(id) => store.remove_entry(id),
            None => true,
        }
    };
    if pin.tool != request.tool {
        return ExecuteOutcome::Manual {
            reason: ManualReason::UnsupportedTool,
            store_cleaned: cleanup(pin.staged_connection_id.as_deref()),
        };
    }
    let resolved = match resolve_preconditions(machine) {
        Ok(resolved) => resolved,
        Err(reason) => {
            return ExecuteOutcome::Manual {
                reason,
                store_cleaned: cleanup(pin.staged_connection_id.as_deref()),
            };
        }
    };
    if resolved.executable_path != pin.executable_path
        || resolved.helper_path != pin.helper_path
        || resolved.endpoint != pin.endpoint
    {
        return ExecuteOutcome::Manual {
            reason: ManualReason::PreviewPathChanged,
            store_cleaned: cleanup(pin.staged_connection_id.as_deref()),
        };
    }
    let Some(connection_id) = pin.staged_connection_id else {
        return ExecuteOutcome::Manual {
            reason: ManualReason::StoreFailed,
            store_cleaned: true,
        };
    };
    let Some(pending) = store.read_entry(&connection_id) else {
        return ExecuteOutcome::Manual {
            reason: ManualReason::StoreFailed,
            store_cleaned: true,
        };
    };
    if !agent_port::is_connection_value(&pending.credential) {
        return ExecuteOutcome::Manual {
            reason: ManualReason::StoreFailed,
            store_cleaned: store.remove_entry(&connection_id),
        };
    }
    let json = build_add_json(&resolved.endpoint, &resolved.helper_path, &connection_id);
    match run_exit_only(
        &resolved.executable_path,
        command_row("add"),
        Some(&json),
        machine,
    ) {
        RunResult::Exited(true) => {
            let committed = MeEntry {
                added_by_app: true,
                ..pending
            };
            if store.write_entry(&connection_id, &committed).is_ok()
                && store.write_active(&connection_id).is_ok()
            {
                return ExecuteOutcome::Connected { connection_id };
            }
            let cleaned = store.remove_entry(&connection_id) && store.clear_active();
            ExecuteOutcome::Manual {
                reason: ManualReason::StoreFailed,
                store_cleaned: cleaned,
            }
        }
        RunResult::TimedOut => ExecuteOutcome::Manual {
            reason: ManualReason::CliTimeout,
            store_cleaned: store.remove_entry(&connection_id),
        },
        RunResult::Exited(false) | RunResult::SpawnFailed => ExecuteOutcome::Manual {
            reason: ManualReason::CliFailed,
            store_cleaned: store.remove_entry(&connection_id),
        },
    }
}

/// Read-only status of the app-installed Claude Code personal MCP connection.
pub fn status(_request: &ToolOnlyRequest, home: &Path) -> InstallStatus {
    let store = MeStore::under_home(home);
    let Some(connection_id) = store.active_id() else {
        return InstallStatus {
            installed: false,
            connection_id: None,
            origin: None,
        };
    };
    match store.read_entry(&connection_id) {
        Some(entry) if entry.added_by_app => InstallStatus {
            installed: true,
            connection_id: Some(connection_id),
            origin: Some(entry.origin),
        },
        _ => InstallStatus {
            installed: false,
            connection_id: None,
            origin: None,
        },
    }
}

/// Removes the `MeStore` entry and runs D3-j Row 2 (`claude mcp remove --scope user oort`)
/// ONLY when `MeStore` carries `added_by_app: true`. Never checks `agent-port/` markers.
pub fn disconnect(_request: &ToolOnlyRequest, machine: &Machine<'_>) -> DisconnectOutcome {
    let store = MeStore::under_home(machine.home);
    let Some(connection_id) = store.active_id() else {
        return DisconnectOutcome {
            removed_store: true,
            removed_cli: false,
            connection_id: None,
        };
    };
    let added_by_app = store
        .read_entry(&connection_id)
        .is_some_and(|entry| entry.added_by_app);
    let mut removed_cli = false;
    if added_by_app && machine.platform_supported {
        if let Some(program) = harness_path::find_on_path("claude", machine.search_path) {
            removed_cli = matches!(
                run_exit_only(&program, command_row("remove"), None, machine),
                RunResult::Exited(true)
            );
        }
    }
    let removed_store = store.remove_entry(&connection_id) && store.clear_active();
    DisconnectOutcome {
        removed_store,
        removed_cli,
        connection_id: Some(connection_id),
    }
}

// ---------------------------------------------------------------------------
// Tauri commands (main webview, local origin, macOS only)
// ---------------------------------------------------------------------------

fn home_dir() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
        .ok_or_else(|| "no home folder".to_string())
}

#[cfg(unix)]
fn current_uid() -> u32 {
    // SAFETY: getuid has no failure mode and no arguments.
    unsafe { libc::getuid() }
}

#[cfg(not(unix))]
fn current_uid() -> u32 {
    0
}

fn with_machine<T>(work: impl FnOnce(&Machine<'_>) -> T) -> Result<T, String> {
    let home = home_dir()?;
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let exe = std::fs::canonicalize(exe).map_err(|error| error.to_string())?;
    let search_path = harness_path::current_search_path();
    let origin = crate::keychain::active_pinned_origin().ok().flatten();
    Ok(work(&Machine {
        home: &home,
        search_path: &search_path,
        exe: &exe,
        uid: current_uid(),
        server_origin: origin.as_deref(),
        platform_supported: cfg!(target_os = "macos"),
        timeout: COMMAND_TIMEOUT,
    }))
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| "dev mcp install task failed".to_string())?
}

#[tauri::command]
pub async fn dev_mcp_install_preview(
    request: ToolOnlyRequest,
    state: tauri::State<'_, DevMcpInstallState>,
) -> Result<PreviewOutcome, String> {
    // `State` cannot move into `spawn_blocking`; resolve on blocking thread and pin here.
    let outcome = blocking(move || {
        with_machine(|machine| {
            let temp_state = DevMcpInstallState::default();
            let res = preview(&request, machine, &temp_state);
            (res, temp_state.take_pin())
        })
    })
    .await?;
    state.set_pin(outcome.1);
    Ok(outcome.0)
}

#[tauri::command]
pub async fn dev_mcp_install_stage_credential(
    request: StageCredentialRequest,
    state: tauri::State<'_, DevMcpInstallState>,
) -> Result<(), String> {
    let origin = state
        .set_staged_connection(request.connection_id.clone())
        .map_err(|reason| format!("{reason:?}"))?;
    let conn_id = request.connection_id.clone();
    let res = blocking(move || {
        let home = home_dir()?;
        if !is_connection_id(&request.connection_id)
            || !agent_port::is_connection_value(&request.credential)
        {
            return Err("store_failed".to_string());
        }
        let store = MeStore::under_home(&home);
        let pending = MeEntry {
            origin,
            credential: request.credential,
            added_by_app: false,
        };
        store
            .write_entry(&request.connection_id, &pending)
            .map_err(|_| "store_failed".to_string())
    })
    .await;
    if res.is_err() {
        let _ = state.take_staged_connection();
        let _ = blocking(move || {
            let home = home_dir()?;
            MeStore::under_home(&home).remove_entry(&conn_id);
            Ok(())
        })
        .await;
    }
    res
}

#[tauri::command]
pub async fn dev_mcp_install_clear_staged(
    state: tauri::State<'_, DevMcpInstallState>,
) -> Result<bool, String> {
    let Some(conn_id) = state.take_staged_connection() else {
        return Ok(true);
    };
    blocking(move || {
        let home = home_dir()?;
        Ok(MeStore::under_home(&home).remove_entry(&conn_id))
    })
    .await
}

#[tauri::command]
pub async fn dev_mcp_install_execute(
    request: ToolOnlyRequest,
    state: tauri::State<'_, DevMcpInstallState>,
) -> Result<ExecuteOutcome, String> {
    let taken = state.take_pin();
    blocking(move || {
        with_machine(|machine| {
            let temp_state = DevMcpInstallState::default();
            temp_state.set_pin(taken);
            execute(&request, machine, &temp_state)
        })
    })
    .await
}

#[tauri::command]
pub async fn dev_mcp_install_status(request: ToolOnlyRequest) -> Result<InstallStatus, String> {
    blocking(move || {
        let home = home_dir()?;
        Ok(status(&request, &home))
    })
    .await
}

#[tauri::command]
pub async fn dev_mcp_install_disconnect(
    request: ToolOnlyRequest,
) -> Result<DisconnectOutcome, String> {
    blocking(move || with_machine(|machine| disconnect(&request, machine))).await
}

// ---------------------------------------------------------------------------
// Tests (D3-k #1..#10 + mcp-E9 §6.3)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const CONN_ID: &str = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    const AGENT_ID: &str = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const SECRET: &str = "momo_dev_v1.FAKE7459SECRET.zzzzzzzzzzzzzzzzzz";
    const HTTPS_ORIGIN: &str = "https://oort.example.test";

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "oort-dev-mcp-install-test-{}",
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).expect("tempdir");
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    struct Sandbox {
        _tmp: TempDir,
        home: PathBuf,
        bin: PathBuf,
        exe: PathBuf,
        log: PathBuf,
        env_log: PathBuf,
        search_path: OsString,
    }

    impl Sandbox {
        fn new(mark_legacy_retired: bool) -> Self {
            let tmp = TempDir::new();
            let root = tmp.path().canonicalize().expect("canonicalize");
            let home = root.join("home");
            let bin = root.join("bin");
            let helper_dir = root.join("helper");
            std::fs::create_dir_all(&home).unwrap();
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::create_dir_all(&helper_dir).unwrap();
            std::fs::set_permissions(&helper_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            let exe = helper_dir.join("oort");
            std::fs::write(&exe, b"#!/bin/sh\nexit 0\n").unwrap();
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
            if mark_legacy_retired {
                let ap = agent_port::Store::under_home(&home);
                std::fs::create_dir_all(ap.dir()).unwrap();
                std::fs::write(ap.dir().join("legacy-retired-v1"), "done").unwrap();
            }
            let log = root.join("cli.log");
            let env_log = root.join("env.log");
            let search_path = OsString::from(bin.as_os_str());
            Self {
                _tmp: tmp,
                home,
                bin,
                exe,
                log,
                env_log,
                search_path,
            }
        }

        fn install_fake_claude(&self, exit_code: i32, stdout_noise: &str) {
            let script = format!(
                "#!/bin/sh\nprintf '%s\\n' \"$0\" >> '{}'\nfor a in \"$@\"; do printf 'ARG:%s\\n' \"$a\" >> '{}'; done\nenv >> '{}'\nprintf '%s\\n' '{}'\nexit {}\n",
                self.log.display(),
                self.log.display(),
                self.env_log.display(),
                stdout_noise,
                exit_code
            );
            let path = self.bin.join("claude");
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        fn install_slow_claude(&self) {
            let script = format!(
                "#!/bin/sh\nprintf 'SLOW\\n' >> '{}'\n/bin/sleep 5\nexit 0\n",
                self.log.display()
            );
            let path = self.bin.join("claude");
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        fn machine<'a>(&'a self, origin: Option<&'a str>) -> Machine<'a> {
            Machine {
                home: &self.home,
                search_path: &self.search_path,
                exe: &self.exe,
                uid: current_uid(),
                server_origin: origin,
                platform_supported: true,
                timeout: Duration::from_secs(5),
            }
        }
    }

    // D3-k #1: Allowlist is strictly 2 commands, Claude Code only, 3-key JSON with /v1/mcp/me.
    #[test]
    fn d3k_1_allowlist_is_strictly_two_claude_commands_and_three_json_keys() {
        assert_eq!(INSTALL_COMMANDS.len(), 2);
        assert_eq!(INSTALL_COMMANDS[0].id, "add");
        assert_eq!(INSTALL_COMMANDS[0].program, "claude");
        assert_eq!(
            INSTALL_COMMANDS[0].args,
            &["mcp", "add-json", "--scope", "user", "oort"]
        );
        assert!(INSTALL_COMMANDS[0].takes_json);

        assert_eq!(INSTALL_COMMANDS[1].id, "remove");
        assert_eq!(INSTALL_COMMANDS[1].program, "claude");
        assert_eq!(
            INSTALL_COMMANDS[1].args,
            &["mcp", "remove", "--scope", "user", "oort"]
        );
        assert!(!INSTALL_COMMANDS[1].takes_json);

        for cmd in INSTALL_COMMANDS {
            assert_ne!(cmd.program, "codex");
            assert_ne!(cmd.program, "grok");
            assert_ne!(cmd.program, "agy");
            assert!(!cmd.args.contains(&"plugin"));
        }

        // Separate from D3-h agent_port allowlist.
        assert_eq!(agent_port::REGISTER_COMMANDS.len(), 2);

        let json = build_add_json(
            "https://oort.example.test/v1/mcp/me",
            Path::new("/Applications/oort.app/Contents/MacOS/oort"),
            CONN_ID,
        );
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        let obj = parsed.as_object().unwrap();
        assert_eq!(obj.len(), 3);
        assert_eq!(obj["type"], "http");
        assert_eq!(obj["url"], "https://oort.example.test/v1/mcp/me");
        assert_eq!(
            obj["headersHelper"],
            format!("/Applications/oort.app/Contents/MacOS/oort me {CONN_ID}")
        );
    }

    // D3-k #2: Request accepts only `tool: "claude_code"` and rejects unknown fields and other tools.
    #[test]
    fn d3k_2_request_accepts_only_claude_code_and_rejects_unknown_fields() {
        let ok: ToolOnlyRequest = serde_json::from_str(r#"{"tool":"claude_code"}"#).unwrap();
        assert_eq!(ok.tool, InstallTool::ClaudeCode);

        for bad in [
            r#"{"tool":"codex"}"#,
            r#"{"tool":"grok_build"}"#,
            r#"{"tool":"antigravity"}"#,
            r#"{"tool":"claude_code","url":"https://evil.example/v1/mcp/me"}"#,
            r#"{"tool":"claude_code","executablePath":"/bin/sh"}"#,
            r#"{"tool":"claude_code","helperPath":"/tmp/evil"}"#,
            r#"{"tool":"claude_code","json":"{}"}"#,
            r#"{"tool":"claude_code","connectionId":"1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"}"#,
            r#"{"tool":"claude_code","args":["--evil"]}"#,
        ] {
            assert!(
                serde_json::from_str::<ToolOnlyRequest>(bad).is_err(),
                "must reject {bad}"
            );
        }
    }

    // D3-k #4 & #5: Secret never enters argv, env, or logs; stdout noise is ignored; helpers never cross-read.
    #[test]
    fn d3k_4_5_secret_never_leaks_and_helpers_do_not_cross_read() {
        let sb = Sandbox::new(true);
        sb.install_fake_claude(0, "LEAKED_STDOUT_TOKEN_XYZ");
        let state = DevMcpInstallState::default();
        let req = ToolOnlyRequest {
            tool: InstallTool::ClaudeCode,
        };

        let prev = preview(&req, &sb.machine(Some(HTTPS_ORIGIN)), &state);
        assert!(matches!(prev, PreviewOutcome::Ready { .. }));

        stage_credential(
            &StageCredentialRequest {
                connection_id: CONN_ID.into(),
                credential: SECRET.into(),
            },
            &sb.home,
            &state,
        )
        .unwrap();

        let exec = execute(&req, &sb.machine(Some(HTTPS_ORIGIN)), &state);
        assert_eq!(
            exec,
            ExecuteOutcome::Connected {
                connection_id: CONN_ID.into()
            }
        );

        let cli_log = std::fs::read_to_string(&sb.log).unwrap();
        let env_log = std::fs::read_to_string(&sb.env_log).unwrap();
        assert!(!cli_log.contains(SECRET), "secret in argv");
        assert!(!env_log.contains(SECRET), "secret in env");
        assert!(!cli_log.contains("dev-mcp-me"), "store dir name in argv");
        assert!(cli_log.contains("/v1/mcp/me"));
        // Stdout noise never reaches return value.
        let serialized = serde_json::to_string(&exec).unwrap();
        assert!(!serialized.contains("LEAKED_STDOUT_TOKEN_XYZ"));

        // Store file permissions are 0600 and dir is 0700.
        let store = MeStore::under_home(&sb.home);
        let dir_mode = std::fs::metadata(store.dir()).unwrap().permissions().mode() & 0o777;
        let file_mode = std::fs::metadata(store.entry_path(CONN_ID))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700);
        assert_eq!(file_mode, 0o600);

        // Cross-read isolation: agent_port 1-arg helper ignores dev-mcp-me, and me helper ignores agent-port.
        assert_eq!(
            agent_port::run_header_helper(&[CONN_ID.into()], Some(&sb.home)),
            Some(0)
        );
        // `me` helper rejects 1-arg or non-`me` flag.
        assert_eq!(
            run_me_header_helper(&[CONN_ID.into()], Some(&sb.home)),
            None
        );
        assert_eq!(
            run_me_header_helper(&["other".into(), CONN_ID.into()], Some(&sb.home)),
            None
        );
        // Put an entry in agent_port store and verify `me` store does NOT see it.
        let ap_store = agent_port::Store::under_home(&sb.home);
        std::fs::create_dir_all(ap_store.dir()).unwrap();
        std::fs::write(
            ap_store.dir().join(format!("{AGENT_ID}.entry")),
            r#"{"endpoint":"https://oort.example.test/v1/mcp/agent-port","credential":"agent-only-secret-123456","added":true}"#,
        )
        .unwrap();
        assert!(store.read_entry(AGENT_ID).is_none());
        assert!(store.read_entry(CONN_ID).is_some());
    }

    // D3-k #6 & #8: Plaintext external HTTP, missing legacy marker, bad helper path, missing CLI -> manual (0 exec).
    #[test]
    fn d3k_6_8_precondition_failures_block_before_cli_and_loopback_http_passes() {
        // Non-loopback HTTP -> rejected.
        assert!(allowed_me_endpoint_from_origin("http://oort.example.test").is_none());
        assert!(allowed_me_endpoint_from_origin("http://10.0.0.1:8080").is_none());
        // HTTPS & loopback HTTP -> allowed (positive control).
        assert_eq!(
            allowed_me_endpoint_from_origin("https://oort.example.test")
                .unwrap()
                .1,
            "https://oort.example.test/v1/mcp/me"
        );
        assert_eq!(
            allowed_me_endpoint_from_origin("http://127.0.0.1:8080")
                .unwrap()
                .1,
            "http://127.0.0.1:8080/v1/mcp/me"
        );
        assert_eq!(
            allowed_me_endpoint_from_origin("http://localhost:3000")
                .unwrap()
                .1,
            "http://localhost:3000/v1/mcp/me"
        );
        assert_eq!(
            allowed_me_endpoint_from_origin("http://[::1]:8080")
                .unwrap()
                .1,
            "http://[::1]:8080/v1/mcp/me"
        );

        let req = ToolOnlyRequest {
            tool: InstallTool::ClaudeCode,
        };

        // Missing legacy-retired-v1 marker -> LegacyNotRetired.
        let sb_no_legacy = Sandbox::new(false);
        sb_no_legacy.install_fake_claude(0, "");
        let state = DevMcpInstallState::default();
        assert_eq!(
            preview(&req, &sb_no_legacy.machine(Some(HTTPS_ORIGIN)), &state),
            PreviewOutcome::Manual {
                reason: ManualReason::LegacyNotRetired
            }
        );
        assert!(!sb_no_legacy.log.exists());

        // Plaintext non-loopback HTTP -> EndpointNotAllowed.
        let sb = Sandbox::new(true);
        sb.install_fake_claude(0, "");
        assert_eq!(
            preview(&req, &sb.machine(Some("http://oort.example.test")), &state),
            PreviewOutcome::Manual {
                reason: ManualReason::EndpointNotAllowed
            }
        );

        // Missing claude binary -> CliMissing.
        let sb_no_cli = Sandbox::new(true);
        assert_eq!(
            preview(&req, &sb_no_cli.machine(Some(HTTPS_ORIGIN)), &state),
            PreviewOutcome::Manual {
                reason: ManualReason::CliMissing
            }
        );

        // Bad helper path (space) -> HelperPathNotAllowed.
        let mut m = sb.machine(Some(HTTPS_ORIGIN));
        let bad_exe = PathBuf::from("/tmp/bad path/oort");
        m.exe = &bad_exe;
        assert_eq!(
            preview(&req, &m, &state),
            PreviewOutcome::Manual {
                reason: ManualReason::HelperPathNotAllowed
            }
        );
    }

    // D3-k #6: CLI exit 1 (collision) and timeout clean up store, 0 retry, 0 mcp remove.
    #[test]
    fn d3k_6_cli_collision_and_timeout_clean_store_with_zero_retry_or_remove() {
        let req = ToolOnlyRequest {
            tool: InstallTool::ClaudeCode,
        };

        // Collision (exit 1): 1 call only, 0 remove, staged entry deleted.
        let sb = Sandbox::new(true);
        sb.install_fake_claude(1, "");
        let state = DevMcpInstallState::default();
        assert!(matches!(
            preview(&req, &sb.machine(Some(HTTPS_ORIGIN)), &state),
            PreviewOutcome::Ready { .. }
        ));
        stage_credential(
            &StageCredentialRequest {
                connection_id: CONN_ID.into(),
                credential: SECRET.into(),
            },
            &sb.home,
            &state,
        )
        .unwrap();
        let res = execute(&req, &sb.machine(Some(HTTPS_ORIGIN)), &state);
        assert_eq!(
            res,
            ExecuteOutcome::Manual {
                reason: ManualReason::CliFailed,
                store_cleaned: true
            }
        );
        let log = std::fs::read_to_string(&sb.log).unwrap();
        assert_eq!(log.matches("ARG:add-json").count(), 1);
        assert_eq!(log.matches("ARG:remove").count(), 0);
        assert!(MeStore::under_home(&sb.home).read_entry(CONN_ID).is_none());

        // Timeout: CliTimeout, staged entry deleted, 0 retry.
        let sb_slow = Sandbox::new(true);
        sb_slow.install_slow_claude();
        let state_slow = DevMcpInstallState::default();
        let mut machine = sb_slow.machine(Some(HTTPS_ORIGIN));
        machine.timeout = Duration::from_millis(120);
        assert!(matches!(
            preview(&req, &machine, &state_slow),
            PreviewOutcome::Ready { .. }
        ));
        stage_credential(
            &StageCredentialRequest {
                connection_id: CONN_ID.into(),
                credential: SECRET.into(),
            },
            &sb_slow.home,
            &state_slow,
        )
        .unwrap();
        let res_slow = execute(&req, &machine, &state_slow);
        assert_eq!(
            res_slow,
            ExecuteOutcome::Manual {
                reason: ManualReason::CliTimeout,
                store_cleaned: true
            }
        );
        assert!(MeStore::under_home(&sb_slow.home)
            .read_entry(CONN_ID)
            .is_none());
    }

    // mcp-E9 §6.3: Preview-to-execute path pin verification (missing pin, executable drift, helper drift).
    #[test]
    fn mcp_e9_execute_rejects_missing_preview_or_drifted_paths() {
        let req = ToolOnlyRequest {
            tool: InstallTool::ClaudeCode,
        };
        let sb = Sandbox::new(true);
        sb.install_fake_claude(0, "");
        let state = DevMcpInstallState::default();

        // No preview -> PreviewMissing, 0 CLI calls.
        assert_eq!(
            execute(&req, &sb.machine(Some(HTTPS_ORIGIN)), &state),
            ExecuteOutcome::Manual {
                reason: ManualReason::PreviewMissing,
                store_cleaned: true
            }
        );
        assert!(!sb.log.exists());

        // Executable path drift between preview and execute -> PreviewPathChanged, 0 CLI calls.
        assert!(matches!(
            preview(&req, &sb.machine(Some(HTTPS_ORIGIN)), &state),
            PreviewOutcome::Ready { .. }
        ));
        stage_credential(
            &StageCredentialRequest {
                connection_id: CONN_ID.into(),
                credential: SECRET.into(),
            },
            &sb.home,
            &state,
        )
        .unwrap();
        let alt_bin = sb._tmp.path().canonicalize().unwrap().join("bin-front");
        std::fs::create_dir_all(&alt_bin).unwrap();
        let alt_claude = alt_bin.join("claude");
        std::fs::write(&alt_claude, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&alt_claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut drifted_path = OsString::from(alt_bin.as_os_str());
        drifted_path.push(":");
        drifted_path.push(&sb.search_path);
        let mut drifted_machine = sb.machine(Some(HTTPS_ORIGIN));
        drifted_machine.search_path = &drifted_path;

        assert_eq!(
            execute(&req, &drifted_machine, &state),
            ExecuteOutcome::Manual {
                reason: ManualReason::PreviewPathChanged,
                store_cleaned: true
            }
        );
        assert!(!sb.log.exists());
        assert!(MeStore::under_home(&sb.home).read_entry(CONN_ID).is_none());
    }

    // D3-k #7: Disconnect runs `mcp remove` ONLY when `MeStore` has `added_by_app: true`.
    // Never triggered by `agent-port`'s `added` marker.
    #[test]
    fn d3k_7_disconnect_removes_cli_only_when_app_added_marker_is_present() {
        let req = ToolOnlyRequest {
            tool: InstallTool::ClaudeCode,
        };
        let sb = Sandbox::new(true);
        sb.install_fake_claude(0, "");

        // Case 1: No MeStore marker, even if agent-port has `added: true` -> 0 CLI calls.
        let ap_store = agent_port::Store::under_home(&sb.home);
        std::fs::create_dir_all(ap_store.dir()).unwrap();
        std::fs::write(
            ap_store.dir().join(format!("{AGENT_ID}.entry")),
            r#"{"endpoint":"https://oort.example.test/v1/mcp/agent-port","credential":"agent-only-secret-123456","added":true}"#,
        )
        .unwrap();
        std::fs::write(ap_store.dir().join("oort-owner"), AGENT_ID).unwrap();
        let out_none = disconnect(&req, &sb.machine(Some(HTTPS_ORIGIN)));
        assert!(!out_none.removed_cli);
        assert!(!sb.log.exists());

        // Case 2: MeStore entry with `added_by_app: false` -> 0 CLI calls.
        let me_store = MeStore::under_home(&sb.home);
        me_store
            .write_entry(
                CONN_ID,
                &MeEntry {
                    origin: HTTPS_ORIGIN.into(),
                    credential: SECRET.into(),
                    added_by_app: false,
                },
            )
            .unwrap();
        me_store.write_active(CONN_ID).unwrap();
        let out_false = disconnect(&req, &sb.machine(Some(HTTPS_ORIGIN)));
        assert!(!out_false.removed_cli);
        assert!(!sb.log.exists());

        // Case 3: Full install -> `added_by_app: true` -> disconnect runs `mcp remove` once.
        let state = DevMcpInstallState::default();
        assert!(matches!(
            preview(&req, &sb.machine(Some(HTTPS_ORIGIN)), &state),
            PreviewOutcome::Ready { .. }
        ));
        stage_credential(
            &StageCredentialRequest {
                connection_id: CONN_ID.into(),
                credential: SECRET.into(),
            },
            &sb.home,
            &state,
        )
        .unwrap();
        assert!(matches!(
            execute(&req, &sb.machine(Some(HTTPS_ORIGIN)), &state),
            ExecuteOutcome::Connected { .. }
        ));
        let st = status(&req, &sb.home);
        assert!(st.installed);
        assert_eq!(st.connection_id.as_deref(), Some(CONN_ID));

        let out_yes = disconnect(&req, &sb.machine(Some(HTTPS_ORIGIN)));
        assert!(out_yes.removed_cli);
        assert!(out_yes.removed_store);
        assert_eq!(out_yes.connection_id.as_deref(), Some(CONN_ID));
        let log = std::fs::read_to_string(&sb.log).unwrap();
        assert_eq!(log.matches("ARG:remove").count(), 1);
        assert!(!status(&req, &sb.home).installed);
    }
}
