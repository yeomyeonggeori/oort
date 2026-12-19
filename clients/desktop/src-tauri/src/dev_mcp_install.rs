// Assisted personal MCP connection install for Claude Code on macOS
// (#7459, ADR-0190 D3-j / D3-k, ADR-0216 D30, mcp-E9 contract).
//
// Boundary invariants:
// 1. Exactly two CLI commands in `INSTALL_COMMANDS` (separate from D3-h `agent_port`,
//    D3-a `harness_status`, D3-c `git_read`, and `pty`). Only `claude` is allowlisted.
// 2. Webview input to preview / prepare / execute is a single closed enum field
//    (`tool: "claude_code"`) with `#[serde(deny_unknown_fields)]`.
// 3. Unverified builds (`!ASSIST_BUILD_ENABLED`, compile-time default OFF) refuse all
//    mutating shell commands (`stage_credential`, `execute`, `disconnect`) and refuse to
//    create or approve a preview pin.
// 4. The one-time credential crosses a separate store command (`stage_credential`) and
//    is written to an isolated per-operation staged file inside
//    `~/Library/Application Support/oort/dev-mcp-me/` (dir 0700, file 0600, `create_new`)
//    — never in argv, env, logs, or tool config files, and never overwriting existing
//    entries. All fields are validated before touching state or disk.
// 5. Preview pins `(executable_path, helper_path, endpoint)` inside shell state; prepare
//    re-verifies the pin BEFORE server credential issuance and obtains native OS user
//    confirmation for that single operation; execute consumes the approved pin once and
//    re-verifies both paths again right before running the CLI.
// 6. Execution runs without a shell (`Command::new(abs_path)`), with `Stdio::null()` on
//    stdin/stdout/stderr, reading exit status only, with a bounded timeout.
// 7. Failure is closed: no retry, no overwrite, no `mcp remove` on collision; only staged
//    files created by this operation are removed and cleanup is reported as true only
//    when deletion is verified.
// 8. Status and disconnect enforce `(origin, workspace_id, member_id)` ownership against
//    the shell's active pinned origin; disconnect requires native confirmation and runs
//    `mcp remove` only when `MeStore` holds `added_by_app: true`.
// 9. Two helpers (`agent_port` 1-arg vs `me` 2-arg) use disjoint folders and never
//    cross-read; `me` helper serves a token only for the active entry with
//    `added_by_app: true`.

use std::ffi::OsString;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::agent_port;
use crate::harness_path;

/// Compile-time gate mirroring `VITE_MOMO_CLAUDE_MCP_ASSIST` (ADR-0190 D3-j line 626).
/// Default OFF in unverified builds so mutating shell commands are refused even from local `main`.
pub const ASSIST_BUILD_ENABLED: bool = cfg!(momo_claude_mcp_assist);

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
#[cfg(any(target_os = "macos", test))]
const CONFIRM_MIN_VISIBLE: Duration = Duration::from_millis(700);

/// Closed tool enum accepted by D3-j entrypoints (D3-k #2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallTool {
    ClaudeCode,
}

/// Single-field request accepted by preview, prepare, and execute (D3-k #2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolOnlyRequest {
    pub tool: InstallTool,
}

/// Owner-scoped request accepted by status and disconnect (workspace + member ownership).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScopedToolRequest {
    pub tool: InstallTool,
    pub workspace_id: String,
    pub member_id: String,
}

// No `Debug`: carries the one-time credential value.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageCredentialRequest {
    pub connection_id: String,
    pub credential: String,
    pub workspace_id: String,
    pub member_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ManualReason {
    AssistDisabled,
    UnsupportedTool,
    UnsupportedPlatform,
    EndpointNotAllowed,
    HelperPathNotAllowed,
    LegacyNotRetired,
    CliMissing,
    PreviewMissing,
    PreviewPathChanged,
    ApprovalMissing,
    UserCancelled,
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
pub enum PrepareOutcome {
    Approved,
    #[serde(rename_all = "camelCase")]
    Manual {
        reason: ManualReason,
        store_cleaned: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum StageOutcome {
    Staged,
    #[serde(rename_all = "camelCase")]
    Failed {
        reason: ManualReason,
        store_cleaned: bool,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DisconnectBlockReason {
    AssistDisabled,
    OwnerMismatch,
    UserCancelled,
    NotInstalled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisconnectOutcome {
    pub removed_store: bool,
    pub removed_cli: bool,
    pub cli_required: bool,
    pub connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<DisconnectBlockReason>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StagedSlot {
    stage_id: String,
    connection_id: String,
    workspace_id: String,
    member_id: String,
}

#[derive(Debug, Clone)]
struct PinnedPreview {
    operation_id: String,
    tool: InstallTool,
    executable_path: PathBuf,
    helper_path: PathBuf,
    origin: String,
    endpoint: String,
    approved: bool,
    staged: Option<StagedSlot>,
}

#[derive(Default)]
struct InstallStateInner {
    pin: Option<PinnedPreview>,
    /// Stage file ids whose deletion failed earlier; retried on clear/preview/failure.
    stale_staged: Vec<String>,
}

#[derive(Clone, Default)]
pub struct DevMcpInstallState {
    inner: Arc<Mutex<InstallStateInner>>,
}

impl DevMcpInstallState {
    fn lock_inner(&self) -> std::sync::MutexGuard<'_, InstallStateInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn take_pin_and_stale(&self) -> (Option<PinnedPreview>, Vec<String>) {
        let mut guard = self.lock_inner();
        let pin = guard.pin.take();
        let stale = std::mem::take(&mut guard.stale_staged);
        (pin, stale)
    }

    fn push_stale(&self, failed_ids: Vec<String>) {
        if failed_ids.is_empty() {
            return;
        }
        let mut guard = self.lock_inner();
        for id in failed_ids {
            if !guard.stale_staged.contains(&id) {
                guard.stale_staged.push(id);
            }
        }
    }

    /// Clears any active preview/approval pin and deletes any staged files when the
    /// main webview reloads or navigates away (`lib.rs` `on_page_load`).
    pub fn reset_on_page_load(&self) {
        if let Ok(home) = home_dir() {
            let _ = clear_staged(&home, self);
        } else {
            let mut guard = self.lock_inner();
            if let Some(pin) = guard.pin.take() {
                if let Some(slot) = pin.staged {
                    if !guard.stale_staged.contains(&slot.stage_id) {
                        guard.stale_staged.push(slot.stage_id);
                    }
                }
            }
        }
    }
}

/// Prompt passed to the native macOS confirmation dialog (outside WKWebView).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfirmPrompt<'a> {
    Install {
        executable_path: &'a Path,
        helper_path: &'a Path,
        endpoint: &'a str,
    },
    Disconnect {
        origin: &'a str,
        connection_id: &'a str,
    },
}

// ---------------------------------------------------------------------------
// Validation & JSON building (pure)
// ---------------------------------------------------------------------------

/// Lowercase UUID selector for a personal MCP connection, workspace, member, or stage id.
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
    workspace_id: String,
    member_id: String,
    credential: String,
    /// True only after D3-j `add-json` exited 0. Disconnect and header helper check this marker.
    added_by_app: bool,
}

// No `Debug`: carries the staged credential secret.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
struct StagedEntry {
    connection_id: String,
    origin: String,
    workspace_id: String,
    member_id: String,
    credential: String,
}

pub struct MeStore {
    dir: PathBuf,
}

fn remove_verified(path: &Path) -> bool {
    match std::fs::remove_file(path) {
        Ok(()) => matches!(
            std::fs::symlink_metadata(path),
            Err(err) if err.kind() == ErrorKind::NotFound
        ),
        Err(err) if err.kind() == ErrorKind::NotFound => true,
        Err(_) => false,
    }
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

    fn entry_path(&self, connection_id: &str) -> Option<PathBuf> {
        is_connection_id(connection_id).then(|| self.dir.join(format!("{connection_id}.entry")))
    }

    fn staged_path(&self, stage_id: &str) -> Option<PathBuf> {
        is_connection_id(stage_id).then(|| self.dir.join(format!("staged-{stage_id}.entry")))
    }

    fn active_path(&self) -> PathBuf {
        self.dir.join("oort-me-active")
    }

    /// True if `<connection_id>.entry` already exists (or its state cannot be confirmed absent).
    fn entry_exists(&self, connection_id: &str) -> bool {
        let Some(path) = self.entry_path(connection_id) else {
            return true;
        };
        !matches!(
            std::fs::symlink_metadata(&path),
            Err(err) if err.kind() == ErrorKind::NotFound
        )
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

    /// Writes a brand-new isolated staged file (`staged-<stage_id>.entry`) using `create_new`.
    /// Never overwrites an existing file. Returns `(write_ok, store_cleaned)`.
    #[cfg(unix)]
    fn write_staged_new(&self, stage_id: &str, entry: &StagedEntry) -> (bool, bool) {
        use std::os::unix::fs::OpenOptionsExt;
        let Some(target) = self.staged_path(stage_id) else {
            return (false, true);
        };
        if self.ensure_dir().is_err() {
            return (false, true);
        }
        let Ok(body) = serde_json::to_vec(entry) else {
            return (false, true);
        };
        let Ok(mut file) = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&target)
        else {
            return (false, true);
        };
        let write_result = file.write_all(&body).and_then(|()| file.sync_all());
        drop(file);
        if write_result.is_err() {
            let cleaned = remove_verified(&target);
            return (false, cleaned);
        }
        (true, true)
    }

    #[cfg(not(unix))]
    fn write_staged_new(&self, _stage_id: &str, _entry: &StagedEntry) -> (bool, bool) {
        (false, true)
    }

    fn read_staged(&self, stage_id: &str) -> Option<StagedEntry> {
        let path = self.staged_path(stage_id)?;
        let mut text = Vec::new();
        std::fs::File::open(path)
            .ok()?
            .take(8 * 1024)
            .read_to_end(&mut text)
            .ok()?;
        serde_json::from_slice(&text).ok()
    }

    fn remove_staged(&self, stage_id: &str) -> bool {
        let Some(path) = self.staged_path(stage_id) else {
            return false;
        };
        remove_verified(&path)
    }

    /// Commits a brand-new `<connection_id>.entry` without overwriting any existing entry.
    /// Uses a unique temp file (`0600`) + `hard_link` (atomic `EEXIST` on collision).
    #[cfg(unix)]
    fn write_committed_new(&self, connection_id: &str, entry: &MeEntry) -> std::io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        let target = self
            .entry_path(connection_id)
            .ok_or_else(|| std::io::Error::new(ErrorKind::InvalidInput, "invalid connection id"))?;
        self.ensure_dir()?;
        let temp = self
            .dir
            .join(format!("commit-{}.tmp", Uuid::new_v4().simple()));
        let body = serde_json::to_vec(entry).map_err(std::io::Error::other)?;
        let result = (|| {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)?;
            file.write_all(&body)?;
            file.sync_all()?;
            drop(file);
            std::fs::hard_link(&temp, &target)
        })();
        let _ = remove_verified(&temp);
        result
    }

    #[cfg(not(unix))]
    fn write_committed_new(&self, _connection_id: &str, _entry: &MeEntry) -> std::io::Result<()> {
        Err(std::io::Error::other("unsupported platform"))
    }

    fn read_entry(&self, connection_id: &str) -> Option<MeEntry> {
        let path = self.entry_path(connection_id)?;
        let mut text = Vec::new();
        std::fs::File::open(path)
            .ok()?
            .take(8 * 1024)
            .read_to_end(&mut text)
            .ok()?;
        serde_json::from_slice(&text).ok()
    }

    fn remove_entry(&self, connection_id: &str) -> bool {
        let Some(path) = self.entry_path(connection_id) else {
            return false;
        };
        remove_verified(&path)
    }

    #[cfg(unix)]
    fn write_active(&self, connection_id: &str) -> std::io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        if !is_connection_id(connection_id) {
            return Err(std::io::Error::new(
                ErrorKind::InvalidInput,
                "invalid connection id",
            ));
        }
        self.ensure_dir()?;
        let target = self.active_path();
        let temp = self
            .dir
            .join(format!("oort-me-active-{}.tmp", Uuid::new_v4().simple()));
        let result = (|| {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)?;
            file.write_all(connection_id.as_bytes())?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&temp, &target)
        })();
        if result.is_err() {
            let _ = remove_verified(&temp);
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
        remove_verified(&self.active_path())
    }
}

// ---------------------------------------------------------------------------
// Header helper (`<app> me <connection_id>`)
// ---------------------------------------------------------------------------

/// Computes the exact single-line JSON response for `<app> me <connection_id>`.
/// Returns `None` when `args` do not target this helper.
/// Returns `"{}"` unless the entry is the active, app-installed (`added_by_app: true`)
/// entry with valid metadata and credential. Never reads staged files or `agent-port/`.
pub fn me_header_helper_line(args: &[String], home: Option<&Path>) -> Option<String> {
    let [sub, connection_id] = args else {
        return None;
    };
    if sub != ME_HELPER_SUBCOMMAND || !is_connection_id(connection_id) {
        return None;
    }
    let line = home
        .and_then(|home| {
            let store = MeStore::under_home(home);
            if store.active_id().as_deref() != Some(connection_id.as_str()) {
                return None;
            }
            store.read_entry(connection_id)
        })
        .filter(|entry| {
            entry.added_by_app
                && agent_port::is_connection_value(&entry.credential)
                && allowed_me_endpoint_from_origin(&entry.origin).is_some()
                && is_connection_id(&entry.workspace_id)
                && is_connection_id(&entry.member_id)
        })
        .map(|entry| serde_json::json!({ "Authorization": format!("Bearer {}", entry.credential) }))
        .unwrap_or_else(|| serde_json::json!({}));
    Some(line.to_string())
}

/// Runs the D3-j `headersHelper` when invoked as `<app> me <connection_id>`.
/// Reads ONLY `MeStore` (`dev-mcp-me/`), never `agent-port/`.
/// Prints exactly one JSON line to stdout; writes nothing to stderr or logs.
pub fn run_me_header_helper(args: &[String], home: Option<&Path>) -> Option<i32> {
    let line = me_header_helper_line(args, home)?;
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
    pub assist_enabled: bool,
    pub timeout: Duration,
    pub confirm: &'a dyn Fn(ConfirmPrompt<'_>) -> bool,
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

/// Single shared resolver used by `preview`, `prepare`, and `execute` (`mcp-E9` §6.2 & §6.3).
fn resolve_preconditions(machine: &Machine<'_>) -> Result<ResolvedPreconditions, ManualReason> {
    if !machine.assist_enabled {
        return Err(ManualReason::AssistDisabled);
    }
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

fn cleanup_staged_ids(home: &Path, ids: Vec<String>, state: &DevMcpInstallState) -> bool {
    if ids.is_empty() {
        return true;
    }
    let store = MeStore::under_home(home);
    let mut failed = Vec::new();
    for id in ids {
        if !store.remove_staged(&id) {
            failed.push(id);
        }
    }
    let all_cleaned = failed.is_empty();
    state.push_stale(failed);
    all_cleaned
}

fn clear_pin_and_staged(home: &Path, state: &DevMcpInstallState) -> bool {
    let (pin, mut ids) = state.take_pin_and_stale();
    if let Some(slot) = pin.and_then(|p| p.staged) {
        ids.push(slot.stage_id);
    }
    cleanup_staged_ids(home, ids, state)
}

/// Read-only preview: 0 CLI calls, 0 server calls.
/// Cleans up any prior pin/staged file first, pins validated paths on success, clears pin on failure.
pub fn preview(
    request: &ToolOnlyRequest,
    machine: &Machine<'_>,
    state: &DevMcpInstallState,
) -> PreviewOutcome {
    if !clear_pin_and_staged(machine.home, state) {
        return PreviewOutcome::Manual {
            reason: ManualReason::StoreFailed,
        };
    }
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
            let mut guard = state.lock_inner();
            guard.pin = Some(PinnedPreview {
                operation_id: Uuid::new_v4().to_string(),
                tool: request.tool,
                executable_path: resolved.executable_path,
                helper_path: resolved.helper_path,
                origin: resolved.origin,
                endpoint: resolved.endpoint,
                approved: false,
                staged: None,
            });
            PreviewOutcome::Ready {
                tool: request.tool,
                executable_path,
                helper_path,
                endpoint,
                command_preview,
            }
        }
        Err(reason) => PreviewOutcome::Manual { reason },
    }
}

/// Pre-issuance gate (`mcp-E9` §6.3, #7459): MUST run BEFORE creating a server credential.
/// Re-verifies the pinned preview against fresh path/origin resolution and obtains explicit
/// native OS confirmation for this single operation. Runs 0 CLI commands.
pub fn prepare(
    request: &ToolOnlyRequest,
    machine: &Machine<'_>,
    state: &DevMcpInstallState,
) -> PrepareOutcome {
    if !machine.assist_enabled {
        let store_cleaned = clear_pin_and_staged(machine.home, state);
        return PrepareOutcome::Manual {
            reason: ManualReason::AssistDisabled,
            store_cleaned,
        };
    }
    let snapshot = {
        let guard = state.lock_inner();
        guard.pin.clone()
    };
    let Some(pin) = snapshot else {
        let store_cleaned = clear_pin_and_staged(machine.home, state);
        return PrepareOutcome::Manual {
            reason: ManualReason::PreviewMissing,
            store_cleaned,
        };
    };
    if pin.tool != request.tool {
        let store_cleaned = clear_pin_and_staged(machine.home, state);
        return PrepareOutcome::Manual {
            reason: ManualReason::UnsupportedTool,
            store_cleaned,
        };
    }
    if pin.approved || pin.staged.is_some() {
        let store_cleaned = clear_pin_and_staged(machine.home, state);
        return PrepareOutcome::Manual {
            reason: ManualReason::PreviewMissing,
            store_cleaned,
        };
    }
    let resolved = match resolve_preconditions(machine) {
        Ok(resolved) => resolved,
        Err(reason) => {
            let store_cleaned = clear_pin_and_staged(machine.home, state);
            return PrepareOutcome::Manual {
                reason,
                store_cleaned,
            };
        }
    };
    if resolved.executable_path != pin.executable_path
        || resolved.helper_path != pin.helper_path
        || resolved.endpoint != pin.endpoint
    {
        let store_cleaned = clear_pin_and_staged(machine.home, state);
        return PrepareOutcome::Manual {
            reason: ManualReason::PreviewPathChanged,
            store_cleaned,
        };
    }
    let confirmed = (machine.confirm)(ConfirmPrompt::Install {
        executable_path: &resolved.executable_path,
        helper_path: &resolved.helper_path,
        endpoint: &resolved.endpoint,
    });
    if !confirmed {
        let store_cleaned = clear_pin_and_staged(machine.home, state);
        return PrepareOutcome::Manual {
            reason: ManualReason::UserCancelled,
            store_cleaned,
        };
    }
    let mut guard = state.lock_inner();
    match guard.pin.as_mut() {
        Some(active)
            if active.operation_id == pin.operation_id
                && !active.approved
                && active.staged.is_none() =>
        {
            active.approved = true;
            PrepareOutcome::Approved
        }
        _ => {
            drop(guard);
            let store_cleaned = clear_pin_and_staged(machine.home, state);
            PrepareOutcome::Manual {
                reason: ManualReason::PreviewMissing,
                store_cleaned,
            }
        }
    }
}

/// Separate store path for the one-time credential (ADR-0190 D3-j line 647). Runs 0 CLI commands.
/// Validates all fields BEFORE mutating state or touching disk; writes only an isolated
/// per-operation staged file (`create_new`) and never overwrites or deletes existing entries.
pub fn stage_credential(
    request: &StageCredentialRequest,
    machine: &Machine<'_>,
    state: &DevMcpInstallState,
) -> StageOutcome {
    if !machine.assist_enabled {
        return StageOutcome::Failed {
            reason: ManualReason::AssistDisabled,
            store_cleaned: true,
        };
    }
    if !machine.platform_supported {
        return StageOutcome::Failed {
            reason: ManualReason::UnsupportedPlatform,
            store_cleaned: true,
        };
    }
    // Validate ALL inputs before inspecting/mutating shared state or touching disk.
    if !is_connection_id(&request.connection_id)
        || !agent_port::is_connection_value(&request.credential)
        || !is_connection_id(&request.workspace_id)
        || !is_connection_id(&request.member_id)
    {
        return StageOutcome::Failed {
            reason: ManualReason::StoreFailed,
            store_cleaned: true,
        };
    }
    let Some((current_origin, _)) = machine
        .server_origin
        .and_then(allowed_me_endpoint_from_origin)
    else {
        return StageOutcome::Failed {
            reason: ManualReason::EndpointNotAllowed,
            store_cleaned: true,
        };
    };
    let (operation_id, origin) = {
        let guard = state.lock_inner();
        let Some(pin) = guard.pin.as_ref() else {
            return StageOutcome::Failed {
                reason: ManualReason::PreviewMissing,
                store_cleaned: true,
            };
        };
        if !pin.approved {
            return StageOutcome::Failed {
                reason: ManualReason::ApprovalMissing,
                store_cleaned: true,
            };
        }
        if pin.staged.is_some() {
            return StageOutcome::Failed {
                reason: ManualReason::StoreFailed,
                store_cleaned: true,
            };
        }
        if pin.origin != current_origin {
            return StageOutcome::Failed {
                reason: ManualReason::PreviewPathChanged,
                store_cleaned: true,
            };
        }
        (pin.operation_id.clone(), pin.origin.clone())
    };

    let store = MeStore::under_home(machine.home);
    // Never collide with or overwrite an already-existing committed entry.
    if store.entry_exists(&request.connection_id) {
        return StageOutcome::Failed {
            reason: ManualReason::StoreFailed,
            store_cleaned: true,
        };
    }

    let stage_id = Uuid::new_v4().to_string();
    let staged = StagedEntry {
        connection_id: request.connection_id.clone(),
        origin,
        workspace_id: request.workspace_id.clone(),
        member_id: request.member_id.clone(),
        credential: request.credential.clone(),
    };
    let (written, cleaned) = store.write_staged_new(&stage_id, &staged);
    if !written {
        if !cleaned {
            state.push_stale(vec![stage_id]);
        }
        return StageOutcome::Failed {
            reason: ManualReason::StoreFailed,
            store_cleaned: cleaned,
        };
    }

    let mut guard = state.lock_inner();
    match guard.pin.as_mut() {
        Some(pin) if pin.operation_id == operation_id && pin.approved && pin.staged.is_none() => {
            pin.staged = Some(StagedSlot {
                stage_id,
                connection_id: request.connection_id.clone(),
                workspace_id: request.workspace_id.clone(),
                member_id: request.member_id.clone(),
            });
            StageOutcome::Staged
        }
        _ => {
            drop(guard);
            let cleaned = cleanup_staged_ids(machine.home, vec![stage_id], state);
            StageOutcome::Failed {
                reason: ManualReason::PreviewMissing,
                store_cleaned: cleaned,
            }
        }
    }
}

/// Clears the active preview/approval pin and deletes all staged (not yet installed)
/// files from `MeStore`. Returns `true` ONLY when every staged file is confirmed removed.
pub fn clear_staged(home: &Path, state: &DevMcpInstallState) -> bool {
    clear_pin_and_staged(home, state)
}

/// Executes D3-j Row 1 (`claude mcp add-json --scope user oort <JSON>`).
/// Input is strictly `ToolOnlyRequest`. Consumes the approved pin once and re-verifies
/// both `executable_path` and `helper_path` right before touching the CLI.
pub fn execute(
    request: &ToolOnlyRequest,
    machine: &Machine<'_>,
    state: &DevMcpInstallState,
) -> ExecuteOutcome {
    let store = MeStore::under_home(machine.home);
    let (pin, stale_ids) = state.take_pin_and_stale();

    let cleanup_all = |slot: Option<&StagedSlot>| -> bool {
        let mut ids = stale_ids.clone();
        if let Some(slot) = slot {
            ids.push(slot.stage_id.clone());
        }
        cleanup_staged_ids(machine.home, ids, state)
    };

    let Some(pin) = pin else {
        return ExecuteOutcome::Manual {
            reason: if !machine.assist_enabled {
                ManualReason::AssistDisabled
            } else {
                ManualReason::PreviewMissing
            },
            store_cleaned: cleanup_all(None),
        };
    };

    let slot = pin.staged.as_ref();

    if !machine.assist_enabled {
        return ExecuteOutcome::Manual {
            reason: ManualReason::AssistDisabled,
            store_cleaned: cleanup_all(slot),
        };
    }
    if pin.tool != request.tool {
        return ExecuteOutcome::Manual {
            reason: ManualReason::UnsupportedTool,
            store_cleaned: cleanup_all(slot),
        };
    }
    if !pin.approved {
        return ExecuteOutcome::Manual {
            reason: ManualReason::ApprovalMissing,
            store_cleaned: cleanup_all(slot),
        };
    }
    let resolved = match resolve_preconditions(machine) {
        Ok(resolved) => resolved,
        Err(reason) => {
            return ExecuteOutcome::Manual {
                reason,
                store_cleaned: cleanup_all(slot),
            };
        }
    };
    if resolved.executable_path != pin.executable_path
        || resolved.helper_path != pin.helper_path
        || resolved.endpoint != pin.endpoint
    {
        return ExecuteOutcome::Manual {
            reason: ManualReason::PreviewPathChanged,
            store_cleaned: cleanup_all(slot),
        };
    }
    let Some(slot) = slot else {
        return ExecuteOutcome::Manual {
            reason: ManualReason::StoreFailed,
            store_cleaned: cleanup_all(None),
        };
    };
    let Some(staged) = store.read_staged(&slot.stage_id) else {
        // Staged file was missing or unreadable: still attempt deletion and verify cleanup.
        return ExecuteOutcome::Manual {
            reason: ManualReason::StoreFailed,
            store_cleaned: cleanup_all(Some(slot)),
        };
    };
    if staged.connection_id != slot.connection_id
        || staged.workspace_id != slot.workspace_id
        || staged.member_id != slot.member_id
        || staged.origin != resolved.origin
        || !agent_port::is_connection_value(&staged.credential)
        || store.entry_exists(&slot.connection_id)
    {
        return ExecuteOutcome::Manual {
            reason: ManualReason::StoreFailed,
            store_cleaned: cleanup_all(Some(slot)),
        };
    }

    let json = build_add_json(
        &resolved.endpoint,
        &resolved.helper_path,
        &slot.connection_id,
    );
    match run_exit_only(
        &resolved.executable_path,
        command_row("add"),
        Some(&json),
        machine,
    ) {
        RunResult::Exited(true) => {
            let committed = MeEntry {
                origin: staged.origin,
                workspace_id: staged.workspace_id,
                member_id: staged.member_id,
                credential: staged.credential,
                added_by_app: true,
            };
            if store
                .write_committed_new(&slot.connection_id, &committed)
                .is_err()
            {
                return ExecuteOutcome::Manual {
                    reason: ManualReason::StoreFailed,
                    store_cleaned: cleanup_all(Some(slot)),
                };
            }
            if store.write_active(&slot.connection_id).is_err() {
                let entry_cleaned = store.remove_entry(&slot.connection_id);
                let staged_cleaned = cleanup_all(Some(slot));
                return ExecuteOutcome::Manual {
                    reason: ManualReason::StoreFailed,
                    store_cleaned: entry_cleaned && staged_cleaned,
                };
            }
            // Commit succeeded: remove the temporary staged file (never leak temp copies).
            let _ = cleanup_all(Some(slot));
            ExecuteOutcome::Connected {
                connection_id: slot.connection_id.clone(),
            }
        }
        RunResult::TimedOut => ExecuteOutcome::Manual {
            reason: ManualReason::CliTimeout,
            store_cleaned: cleanup_all(Some(slot)),
        },
        RunResult::Exited(false) | RunResult::SpawnFailed => ExecuteOutcome::Manual {
            reason: ManualReason::CliFailed,
            store_cleaned: cleanup_all(Some(slot)),
        },
    }
}

/// Read-only status of the app-installed Claude Code personal MCP connection,
/// scoped strictly to `(current_origin, workspace_id, member_id)`.
pub fn status(request: &ScopedToolRequest, machine: &Machine<'_>) -> InstallStatus {
    let empty = InstallStatus {
        installed: false,
        connection_id: None,
        origin: None,
    };
    if !is_connection_id(&request.workspace_id) || !is_connection_id(&request.member_id) {
        return empty;
    }
    let Some((current_origin, _)) = machine
        .server_origin
        .and_then(allowed_me_endpoint_from_origin)
    else {
        return empty;
    };
    let store = MeStore::under_home(machine.home);
    let Some(connection_id) = store.active_id() else {
        return empty;
    };
    match store.read_entry(&connection_id) {
        Some(entry)
            if entry.added_by_app
                && entry.origin == current_origin
                && entry.workspace_id == request.workspace_id
                && entry.member_id == request.member_id =>
        {
            InstallStatus {
                installed: true,
                connection_id: Some(connection_id),
                origin: Some(entry.origin),
            }
        }
        _ => empty,
    }
}

/// Removes the `MeStore` entry and runs D3-j Row 2 (`claude mcp remove --scope user oort`)
/// ONLY when:
/// - `machine.assist_enabled` is true,
/// - the active entry belongs to `(current_origin, request.workspace_id, request.member_id)`,
/// - the user confirms the native OS dialog for this disconnect, and
/// - `MeStore` carries `added_by_app: true` (for running `mcp remove`).
///
/// Never checks `agent-port/` markers.
pub fn disconnect(request: &ScopedToolRequest, machine: &Machine<'_>) -> DisconnectOutcome {
    let blocked = |reason: DisconnectBlockReason| DisconnectOutcome {
        removed_store: false,
        removed_cli: false,
        cli_required: false,
        connection_id: None,
        blocked_reason: Some(reason),
    };
    if !machine.assist_enabled {
        return blocked(DisconnectBlockReason::AssistDisabled);
    }
    if !is_connection_id(&request.workspace_id) || !is_connection_id(&request.member_id) {
        return blocked(DisconnectBlockReason::OwnerMismatch);
    }
    let Some((current_origin, _)) = machine
        .server_origin
        .and_then(allowed_me_endpoint_from_origin)
    else {
        return blocked(DisconnectBlockReason::OwnerMismatch);
    };
    let store = MeStore::under_home(machine.home);
    let Some(connection_id) = store.active_id() else {
        return blocked(DisconnectBlockReason::NotInstalled);
    };
    let Some(entry) = store.read_entry(&connection_id) else {
        return blocked(DisconnectBlockReason::OwnerMismatch);
    };
    if entry.origin != current_origin
        || entry.workspace_id != request.workspace_id
        || entry.member_id != request.member_id
    {
        return blocked(DisconnectBlockReason::OwnerMismatch);
    }
    let confirmed = (machine.confirm)(ConfirmPrompt::Disconnect {
        origin: &entry.origin,
        connection_id: &connection_id,
    });
    if !confirmed {
        return blocked(DisconnectBlockReason::UserCancelled);
    }

    let cli_required = entry.added_by_app && machine.platform_supported;
    let mut removed_cli = false;
    if cli_required {
        if let Some(program) = harness_path::find_on_path("claude", machine.search_path) {
            removed_cli = matches!(
                run_exit_only(&program, command_row("remove"), None, machine),
                RunResult::Exited(true)
            );
        }
    }
    let entry_removed = store.remove_entry(&connection_id);
    // Keep `oort-me-active` pointing to the entry if removing the secret file failed,
    // so status does not falsely claim the connection is gone while the secret remains on disk.
    let active_cleared = if entry_removed {
        store.clear_active()
    } else {
        false
    };
    let removed_store = entry_removed && active_cleared;
    DisconnectOutcome {
        removed_store,
        removed_cli,
        cli_required,
        connection_id: Some(connection_id),
        blocked_reason: None,
    }
}

// ---------------------------------------------------------------------------
// Native macOS confirmation dialog (AppKit NSAlert, outside WKWebView)
// ---------------------------------------------------------------------------

#[cfg(any(target_os = "macos", test))]
fn confirm_delay_counts(after: Duration) -> bool {
    after >= CONFIRM_MIN_VISIBLE
}

#[cfg(target_os = "macos")]
struct NativeAlertCopy {
    title: String,
    body: String,
    confirm: String,
    cancel: &'static str,
}

#[cfg(target_os = "macos")]
fn native_alert_copy(locale: &str, prompt: ConfirmPrompt<'_>) -> NativeAlertCopy {
    let cancel = match locale {
        "ko-KR" => "취소",
        "ja-JP" => "キャンセル",
        "zh-Hans" | "zh-Hant" => "取消",
        "es-419" => "Cancelar",
        "fr-FR" => "Annuler",
        _ => "Cancel",
    };
    match prompt {
        ConfirmPrompt::Install {
            executable_path,
            helper_path,
            endpoint,
        } => {
            let exe = executable_path.display();
            let helper = helper_path.display();
            match locale {
                "ko-KR" => NativeAlertCopy {
                    title: "oort: Claude Code에 읽기 연결 넣기".into(),
                    body: format!(
                        "실행 파일: {exe}\n헬퍼: {helper}\n서버 주소: {endpoint}\n\n이 한 건의 Claude Code 연결 등록을 실행할까요?"
                    ),
                    confirm: "연결 실행".into(),
                    cancel,
                },
                "ja-JP" => NativeAlertCopy {
                    title: "oort: Claude Code に読み取り接続を追加".into(),
                    body: format!(
                        "実行ファイル: {exe}\nヘルパー: {helper}\nサーバー: {endpoint}\n\nこの1回の Claude Code 接続登録を実行しますか？"
                    ),
                    confirm: "接続を実行".into(),
                    cancel,
                },
                "zh-Hans" => NativeAlertCopy {
                    title: "oort: 向 Claude Code 添加只读连接".into(),
                    body: format!(
                        "可执行文件: {exe}\n辅助程序: {helper}\n服务器地址: {endpoint}\n\n是否执行这一次 Claude Code 连接配置？"
                    ),
                    confirm: "执行连接".into(),
                    cancel,
                },
                "zh-Hant" => NativeAlertCopy {
                    title: "oort: 向 Claude Code 新增唯讀連線".into(),
                    body: format!(
                        "執行檔: {exe}\n輔助程式: {helper}\n伺服器位址: {endpoint}\n\n是否執行這一次 Claude Code 連線設定？"
                    ),
                    confirm: "執行連線".into(),
                    cancel,
                },
                "es-419" => NativeAlertCopy {
                    title: "oort: Agregar conexión de solo lectura a Claude Code".into(),
                    body: format!(
                        "Ejecutable: {exe}\nAyudante: {helper}\nServidor: {endpoint}\n\n¿Ejecutar esta configuración única de Claude Code?"
                    ),
                    confirm: "Conectar".into(),
                    cancel,
                },
                "fr-FR" => NativeAlertCopy {
                    title: "oort: Ajouter une connexion en lecture seule à Claude Code".into(),
                    body: format!(
                        "Exécutable : {exe}\nAssistant : {helper}\nServeur : {endpoint}\n\nExécuter cette configuration unique de Claude Code ?"
                    ),
                    confirm: "Connecter".into(),
                    cancel,
                },
                _ => NativeAlertCopy {
                    title: "oort: Add read-only connection to Claude Code".into(),
                    body: format!(
                        "Executable: {exe}\nHelper: {helper}\nEndpoint: {endpoint}\n\nRun this single Claude Code connection setup?"
                    ),
                    confirm: "Connect".into(),
                    cancel,
                },
            }
        }
        ConfirmPrompt::Disconnect {
            origin,
            connection_id,
        } => match locale {
            "ko-KR" => NativeAlertCopy {
                title: "oort: Claude Code 연결 끊기".into(),
                body: format!(
                    "서버: {origin}\n연결 id: {connection_id}\n\n이 맥의 앱 저장 항목과 앱이 넣은 Claude Code 항목을 지울까요?"
                ),
                confirm: "연결 끊기".into(),
                cancel,
            },
            "ja-JP" => NativeAlertCopy {
                title: "oort: Claude Code 接続を解除".into(),
                body: format!(
                    "サーバー: {origin}\n接続ID: {connection_id}\n\nこのMacのアプリ保存項目とアプリが追加した Claude Code 項目を削除しますか？"
                ),
                confirm: "接続を解除".into(),
                cancel,
            },
            "zh-Hans" => NativeAlertCopy {
                title: "oort: 断开 Claude Code 连接".into(),
                body: format!(
                    "服务器: {origin}\n连接 ID: {connection_id}\n\n是否删除此 Mac 上的应用存储项以及应用添加的 Claude Code 配置？"
                ),
                confirm: "断开连接".into(),
                cancel,
            },
            "zh-Hant" => NativeAlertCopy {
                title: "oort: 中斷 Claude Code 連線".into(),
                body: format!(
                    "伺服器: {origin}\n連線 ID: {connection_id}\n\n是否刪除此 Mac 上的應用程式儲存項目以及應用程式新增的 Claude Code 設定？"
                ),
                confirm: "中斷連線".into(),
                cancel,
            },
            "es-419" => NativeAlertCopy {
                title: "oort: Desconectar Claude Code".into(),
                body: format!(
                    "Servidor: {origin}\nID de conexión: {connection_id}\n\n¿Eliminar el registro local y la entrada de Claude Code agregada por la app?"
                ),
                confirm: "Desconectar".into(),
                cancel,
            },
            "fr-FR" => NativeAlertCopy {
                title: "oort: Déconnecter Claude Code".into(),
                body: format!(
                    "Serveur : {origin}\nID de connexion : {connection_id}\n\nSupprimer l'entrée locale et la configuration Claude Code ajoutée par l'app ?"
                ),
                confirm: "Déconnecter".into(),
                cancel,
            },
            _ => NativeAlertCopy {
                title: "oort: Disconnect Claude Code".into(),
                body: format!(
                    "Server: {origin}\nConnection id: {connection_id}\n\nRemove the local stored entry and the app-added Claude Code entry on this Mac?"
                ),
                confirm: "Disconnect".into(),
                cancel,
            },
        },
    }
}

#[cfg(target_os = "macos")]
fn ask_native_confirm(app: &tauri::AppHandle, prompt: ConfirmPrompt<'_>) -> bool {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSAlert, NSAlertSecondButtonReturn, NSAlertStyle, NSApplication};
    use objc2_foundation::NSString;
    use tauri::Manager as _;

    let locale = app
        .path()
        .app_data_dir()
        .map(|root| crate::locale::effective_locale_in(&root))
        .unwrap_or("en-US");
    let copy = native_alert_copy(locale, prompt);

    let (tx, rx) = std::sync::mpsc::channel();
    let posted = app.run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            let _ = tx.send(false);
            return;
        };
        let mut accepted = false;
        for _ in 0..5 {
            let shown = Instant::now();
            let alert = NSAlert::new(mtm);
            alert.setAlertStyle(NSAlertStyle::Warning);
            alert.setMessageText(&NSString::from_str(&copy.title));
            alert.setInformativeText(&NSString::from_str(&copy.body));
            let cancel = alert.addButtonWithTitle(&NSString::from_str(copy.cancel));
            cancel.setKeyEquivalent(&NSString::from_str("\u{1b}"));
            let confirm = alert.addButtonWithTitle(&NSString::from_str(&copy.confirm));
            confirm.setKeyEquivalent(&NSString::from_str(""));
            let ns_app = NSApplication::sharedApplication(mtm);
            #[allow(deprecated)]
            ns_app.activateIgnoringOtherApps(true);
            if alert.runModal() != NSAlertSecondButtonReturn {
                accepted = false;
                break;
            }
            if confirm_delay_counts(shown.elapsed()) {
                accepted = true;
                break;
            }
        }
        let _ = tx.send(accepted);
    });
    if posted.is_err() {
        return false;
    }
    rx.recv().unwrap_or(false)
}

#[cfg(not(target_os = "macos"))]
fn ask_native_confirm(_app: &tauri::AppHandle, _prompt: ConfirmPrompt<'_>) -> bool {
    false
}

// ---------------------------------------------------------------------------
// Tauri commands (main webview, local origin, macOS only)
// Every command delegates directly to the exact tested function above.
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

fn with_machine<T>(
    app: &tauri::AppHandle,
    work: impl FnOnce(&Machine<'_>) -> T,
) -> Result<T, String> {
    let home = home_dir()?;
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let exe = std::fs::canonicalize(exe).map_err(|error| error.to_string())?;
    let search_path = harness_path::current_search_path();
    let origin = crate::keychain::active_pinned_origin().ok().flatten();
    let confirm = |prompt: ConfirmPrompt<'_>| ask_native_confirm(app, prompt);
    Ok(work(&Machine {
        home: &home,
        search_path: &search_path,
        exe: &exe,
        uid: current_uid(),
        server_origin: origin.as_deref(),
        platform_supported: cfg!(target_os = "macos"),
        assist_enabled: ASSIST_BUILD_ENABLED,
        timeout: COMMAND_TIMEOUT,
        confirm: &confirm,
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
    app: tauri::AppHandle,
    request: ToolOnlyRequest,
    state: tauri::State<'_, DevMcpInstallState>,
) -> Result<PreviewOutcome, String> {
    let state = state.inner().clone();
    blocking(move || with_machine(&app, |machine| preview(&request, machine, &state))).await
}

#[tauri::command]
pub async fn dev_mcp_install_prepare(
    app: tauri::AppHandle,
    request: ToolOnlyRequest,
    state: tauri::State<'_, DevMcpInstallState>,
) -> Result<PrepareOutcome, String> {
    let state = state.inner().clone();
    blocking(move || with_machine(&app, |machine| prepare(&request, machine, &state))).await
}

#[tauri::command]
pub async fn dev_mcp_install_stage_credential(
    app: tauri::AppHandle,
    request: StageCredentialRequest,
    state: tauri::State<'_, DevMcpInstallState>,
) -> Result<StageOutcome, String> {
    let state = state.inner().clone();
    blocking(move || with_machine(&app, |machine| stage_credential(&request, machine, &state)))
        .await
}

#[tauri::command]
pub async fn dev_mcp_install_clear_staged(
    state: tauri::State<'_, DevMcpInstallState>,
) -> Result<bool, String> {
    let state = state.inner().clone();
    blocking(move || {
        let home = home_dir()?;
        Ok(clear_staged(&home, &state))
    })
    .await
}

#[tauri::command]
pub async fn dev_mcp_install_execute(
    app: tauri::AppHandle,
    request: ToolOnlyRequest,
    state: tauri::State<'_, DevMcpInstallState>,
) -> Result<ExecuteOutcome, String> {
    let state = state.inner().clone();
    blocking(move || with_machine(&app, |machine| execute(&request, machine, &state))).await
}

#[tauri::command]
pub async fn dev_mcp_install_status(
    app: tauri::AppHandle,
    request: ScopedToolRequest,
) -> Result<InstallStatus, String> {
    blocking(move || with_machine(&app, |machine| status(&request, machine))).await
}

#[tauri::command]
pub async fn dev_mcp_install_disconnect(
    app: tauri::AppHandle,
    request: ScopedToolRequest,
) -> Result<DisconnectOutcome, String> {
    blocking(move || with_machine(&app, |machine| disconnect(&request, machine))).await
}

// ---------------------------------------------------------------------------
// Tests (D3-k #1..#10 + mcp-E9 §6.3 + Security Review 1 High #1..#5)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const CONN_ID: &str = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    const CONN_ID_2: &str = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
    const AGENT_ID: &str = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const WS_ID: &str = "11111111-2222-4333-8444-555555555555";
    const WS_OTHER: &str = "22222222-3333-4444-8555-666666666666";
    const MEMBER_ID: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const MEMBER_OTHER: &str = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const SECRET: &str = "momo_dev_v1.FAKE7459SECRET.zzzzzzzzzzzzzzzzzz";
    const SECRET_2: &str = "momo_dev_v1.FAKE7459OTHER.yyyyyyyyyyyyyyyyyy";
    const HTTPS_ORIGIN: &str = "https://oort.example.test";
    const OTHER_ORIGIN: &str = "https://other.example.test";

    fn always_confirm(_: ConfirmPrompt<'_>) -> bool {
        true
    }

    fn always_decline(_: ConfirmPrompt<'_>) -> bool {
        false
    }

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "oort-dev-mcp-install-test-{}",
                Uuid::new_v4().simple()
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
            // Restore write bits so cleanup succeeds even after read-only directory tests.
            let store_dir = self
                .0
                .join("home/Library/Application Support/oort/dev-mcp-me");
            if store_dir.exists() {
                let _ =
                    std::fs::set_permissions(&store_dir, std::fs::Permissions::from_mode(0o700));
            }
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
                assist_enabled: true,
                timeout: Duration::from_secs(5),
                confirm: &always_confirm,
            }
        }
    }

    fn tool_req() -> ToolOnlyRequest {
        ToolOnlyRequest {
            tool: InstallTool::ClaudeCode,
        }
    }

    fn scoped_req(workspace_id: &str, member_id: &str) -> ScopedToolRequest {
        ScopedToolRequest {
            tool: InstallTool::ClaudeCode,
            workspace_id: workspace_id.into(),
            member_id: member_id.into(),
        }
    }

    fn stage_req(connection_id: &str, credential: &str) -> StageCredentialRequest {
        StageCredentialRequest {
            connection_id: connection_id.into(),
            credential: credential.into(),
            workspace_id: WS_ID.into(),
            member_id: MEMBER_ID.into(),
        }
    }

    fn install_connection(
        sb: &Sandbox,
        origin: &str,
        state: &DevMcpInstallState,
        connection_id: &str,
        credential: &str,
    ) {
        let req = tool_req();
        let m = sb.machine(Some(origin));
        assert!(matches!(
            preview(&req, &m, state),
            PreviewOutcome::Ready { .. }
        ));
        assert_eq!(prepare(&req, &m, state), PrepareOutcome::Approved);
        assert_eq!(
            stage_credential(&stage_req(connection_id, credential), &m, state),
            StageOutcome::Staged
        );
        assert_eq!(
            execute(&req, &m, state),
            ExecuteOutcome::Connected {
                connection_id: connection_id.into()
            }
        );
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
        let req = tool_req();
        let m = sb.machine(Some(HTTPS_ORIGIN));

        let prev = preview(&req, &m, &state);
        assert!(matches!(prev, PreviewOutcome::Ready { .. }));
        assert_eq!(prepare(&req, &m, &state), PrepareOutcome::Approved);
        assert_eq!(
            stage_credential(&stage_req(CONN_ID, SECRET), &m, &state),
            StageOutcome::Staged
        );

        // Before execute completes, header helper MUST NOT expose the staged credential.
        assert_eq!(
            me_header_helper_line(&["me".into(), CONN_ID.into()], Some(&sb.home)),
            Some("{}".to_string())
        );

        let exec = execute(&req, &m, &state);
        assert_eq!(
            exec,
            ExecuteOutcome::Connected {
                connection_id: CONN_ID.into()
            }
        );

        // After execute commits `added_by_app: true`, header helper serves the Bearer header.
        let helper_out =
            me_header_helper_line(&["me".into(), CONN_ID.into()], Some(&sb.home)).unwrap();
        assert_eq!(
            helper_out,
            serde_json::json!({ "Authorization": format!("Bearer {SECRET}") }).to_string()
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
        let file_mode = std::fs::metadata(store.entry_path(CONN_ID).unwrap())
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
        assert_eq!(
            me_header_helper_line(&["me".into(), AGENT_ID.into()], Some(&sb.home)),
            Some("{}".to_string())
        );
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

        let req = tool_req();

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
        let req = tool_req();

        // Collision (exit 1): 1 call only, 0 remove, staged entry deleted.
        let sb = Sandbox::new(true);
        sb.install_fake_claude(1, "");
        let state = DevMcpInstallState::default();
        let m = sb.machine(Some(HTTPS_ORIGIN));
        assert!(matches!(
            preview(&req, &m, &state),
            PreviewOutcome::Ready { .. }
        ));
        assert_eq!(prepare(&req, &m, &state), PrepareOutcome::Approved);
        assert_eq!(
            stage_credential(&stage_req(CONN_ID, SECRET), &m, &state),
            StageOutcome::Staged
        );
        let res = execute(&req, &m, &state);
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
        let store = MeStore::under_home(&sb.home);
        assert!(store.read_entry(CONN_ID).is_none());
        assert_eq!(
            std::fs::read_dir(store.dir()).unwrap().count(),
            0,
            "staged temp file must be removed on CLI collision"
        );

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
        assert_eq!(
            prepare(&req, &machine, &state_slow),
            PrepareOutcome::Approved
        );
        assert_eq!(
            stage_credential(&stage_req(CONN_ID, SECRET), &machine, &state_slow),
            StageOutcome::Staged
        );
        let res_slow = execute(&req, &machine, &state_slow);
        assert_eq!(
            res_slow,
            ExecuteOutcome::Manual {
                reason: ManualReason::CliTimeout,
                store_cleaned: true
            }
        );
        let store_slow = MeStore::under_home(&sb_slow.home);
        assert!(store_slow.read_entry(CONN_ID).is_none());
        assert_eq!(
            std::fs::read_dir(store_slow.dir()).unwrap().count(),
            0,
            "staged temp file must be removed on CLI timeout"
        );
    }

    // Security High #1: Rejected input cannot traverse paths, delete outside files, or overwrite/delete existing entries.
    #[test]
    fn high_1_rejected_stage_input_never_deletes_outside_or_existing_entries() {
        let sb = Sandbox::new(true);
        sb.install_fake_claude(0, "");
        let state = DevMcpInstallState::default();
        let req = tool_req();
        let m = sb.machine(Some(HTTPS_ORIGIN));

        // 1) Install an existing valid entry first.
        install_connection(&sb, HTTPS_ORIGIN, &state, CONN_ID, SECRET);
        let store = MeStore::under_home(&sb.home);
        let existing_before = std::fs::read(store.entry_path(CONN_ID).unwrap()).unwrap();

        // 2) Create an outside `.entry` file next to `dev-mcp-me/` (parent dir).
        let outside_victim = store.dir().parent().unwrap().join("victim.entry");
        std::fs::write(&outside_victim, b"do-not-delete").unwrap();

        // 3) Start a fresh approved preview so staging checks run against live state.
        assert!(matches!(
            preview(&req, &m, &state),
            PreviewOutcome::Ready { .. }
        ));
        assert_eq!(prepare(&req, &m, &state), PrepareOutcome::Approved);

        // Traversal id with invalid or valid credential must fail without deleting victim.entry.
        for bad_cred in ["short", SECRET] {
            assert_eq!(
                stage_credential(&stage_req("../victim", bad_cred), &m, &state),
                StageOutcome::Failed {
                    reason: ManualReason::StoreFailed,
                    store_cleaned: true
                }
            );
            assert!(
                outside_victim.exists(),
                "outside .entry file must never be deleted by rejected stage input"
            );
            assert_eq!(std::fs::read(&outside_victim).unwrap(), b"do-not-delete");
        }

        // Existing valid UUID id with invalid credential OR valid credential must fail
        // and leave existing entry byte-for-byte untouched!
        for cred in ["short", SECRET_2] {
            assert_eq!(
                stage_credential(&stage_req(CONN_ID, cred), &m, &state),
                StageOutcome::Failed {
                    reason: ManualReason::StoreFailed,
                    store_cleaned: true
                }
            );
            assert_eq!(
                std::fs::read(store.entry_path(CONN_ID).unwrap()).unwrap(),
                existing_before,
                "existing entry must neither be overwritten nor deleted"
            );
        }

        // Pin must still have no staged slot polluted by rejected inputs.
        assert!(state.lock_inner().pin.as_ref().unwrap().staged.is_none());
    }

    // Security High #2: Unverified build blocks mutating shell commands; execution requires
    // one-time native approval; cancel clears pin & approval.
    #[test]
    fn high_2_unverified_build_and_approval_gate_and_cancel_clear() {
        // Default test build must compile with ASSIST_BUILD_ENABLED == false.
        const { assert!(!ASSIST_BUILD_ENABLED) };

        let sb = Sandbox::new(true);
        sb.install_fake_claude(0, "");
        let state = DevMcpInstallState::default();
        let req = tool_req();

        // Install an existing connection using an enabled test machine so we can test disconnect gating too.
        install_connection(&sb, HTTPS_ORIGIN, &state, CONN_ID, SECRET);
        let _ = std::fs::remove_file(&sb.log);

        // Unverified build (`assist_enabled: false`) refuses preview, prepare, stage, execute, disconnect.
        let mut unverified = sb.machine(Some(HTTPS_ORIGIN));
        unverified.assist_enabled = false;

        assert_eq!(
            preview(&req, &unverified, &state),
            PreviewOutcome::Manual {
                reason: ManualReason::AssistDisabled
            }
        );
        assert_eq!(
            prepare(&req, &unverified, &state),
            PrepareOutcome::Manual {
                reason: ManualReason::AssistDisabled,
                store_cleaned: true
            }
        );
        assert_eq!(
            stage_credential(&stage_req(CONN_ID_2, SECRET_2), &unverified, &state),
            StageOutcome::Failed {
                reason: ManualReason::AssistDisabled,
                store_cleaned: true
            }
        );
        assert_eq!(
            execute(&req, &unverified, &state),
            ExecuteOutcome::Manual {
                reason: ManualReason::AssistDisabled,
                store_cleaned: true
            }
        );
        let disc_disabled = disconnect(&scoped_req(WS_ID, MEMBER_ID), &unverified);
        assert_eq!(
            disc_disabled.blocked_reason,
            Some(DisconnectBlockReason::AssistDisabled)
        );
        assert!(!disc_disabled.removed_store);
        assert!(!disc_disabled.removed_cli);
        assert!(!sb.log.exists(), "unverified build must run 0 CLI commands");
        assert!(MeStore::under_home(&sb.home).read_entry(CONN_ID).is_some());

        // Enabled build: skipping prepare (no native approval) blocks both stage and execute.
        let m = sb.machine(Some(HTTPS_ORIGIN));
        assert!(matches!(
            preview(&req, &m, &state),
            PreviewOutcome::Ready { .. }
        ));
        assert_eq!(
            stage_credential(&stage_req(CONN_ID_2, SECRET_2), &m, &state),
            StageOutcome::Failed {
                reason: ManualReason::ApprovalMissing,
                store_cleaned: true
            }
        );
        assert_eq!(
            execute(&req, &m, &state),
            ExecuteOutcome::Manual {
                reason: ManualReason::ApprovalMissing,
                store_cleaned: true
            }
        );
        assert!(!sb.log.exists());

        // Native confirmation declined on prepare -> UserCancelled, pin cleared, 0 CLI calls.
        let mut declined = sb.machine(Some(HTTPS_ORIGIN));
        declined.confirm = &always_decline;
        assert!(matches!(
            preview(&req, &declined, &state),
            PreviewOutcome::Ready { .. }
        ));
        assert_eq!(
            prepare(&req, &declined, &state),
            PrepareOutcome::Manual {
                reason: ManualReason::UserCancelled,
                store_cleaned: true
            }
        );
        assert!(state.lock_inner().pin.is_none());

        // Cancel (`clear_staged`) clears pin and approval so subsequent prepare/execute fail with PreviewMissing.
        assert!(matches!(
            preview(&req, &m, &state),
            PreviewOutcome::Ready { .. }
        ));
        assert_eq!(prepare(&req, &m, &state), PrepareOutcome::Approved);
        assert!(clear_staged(&sb.home, &state));
        assert_eq!(
            execute(&req, &m, &state),
            ExecuteOutcome::Manual {
                reason: ManualReason::PreviewMissing,
                store_cleaned: true
            }
        );
        assert!(!sb.log.exists());

        // Native confirmation declined on disconnect -> UserCancelled, 0 CLI calls, entry intact.
        let disc_declined = disconnect(&scoped_req(WS_ID, MEMBER_ID), &declined);
        assert_eq!(
            disc_declined.blocked_reason,
            Some(DisconnectBlockReason::UserCancelled)
        );
        assert!(!disc_declined.removed_store);
        assert!(!disc_declined.removed_cli);
        assert!(!sb.log.exists());
        assert!(MeStore::under_home(&sb.home).read_entry(CONN_ID).is_some());

        // Anti-clickjacking visibility window helper check.
        assert!(!confirm_delay_counts(Duration::from_millis(0)));
        assert!(!confirm_delay_counts(Duration::from_millis(699)));
        assert!(confirm_delay_counts(Duration::from_millis(700)));
    }

    // Security High #3 + mcp-E9 §6.3: Pre-issuance (`prepare`) AND pre-execution (`execute`)
    // reject missing preview, executable path drift (front-hijack + deletion fallback), and helper path drift.
    #[test]
    fn mcp_e9_prepare_and_execute_reject_missing_preview_or_drifted_paths() {
        let req = tool_req();
        let sb = Sandbox::new(true);
        sb.install_fake_claude(0, "");
        let state = DevMcpInstallState::default();
        let m = sb.machine(Some(HTTPS_ORIGIN));

        // 1) No preview -> prepare & execute both return PreviewMissing, 0 CLI calls.
        assert_eq!(
            prepare(&req, &m, &state),
            PrepareOutcome::Manual {
                reason: ManualReason::PreviewMissing,
                store_cleaned: true
            }
        );
        assert_eq!(
            execute(&req, &m, &state),
            ExecuteOutcome::Manual {
                reason: ManualReason::PreviewMissing,
                store_cleaned: true
            }
        );
        assert!(!sb.log.exists());

        // 2) Executable path drift (front-of-PATH hijack) BEFORE issuance -> prepare returns PreviewPathChanged.
        assert!(matches!(
            preview(&req, &m, &state),
            PreviewOutcome::Ready { .. }
        ));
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
            prepare(&req, &drifted_machine, &state),
            PrepareOutcome::Manual {
                reason: ManualReason::PreviewPathChanged,
                store_cleaned: true
            }
        );
        assert!(!sb.log.exists());

        // 2b) Executable path drift (first binary deleted, falling back to second folder on PATH)
        //     BEFORE issuance -> prepare returns PreviewPathChanged, 0 CLI calls.
        let fallback_bin = sb._tmp.path().canonicalize().unwrap().join("bin-back");
        std::fs::create_dir_all(&fallback_bin).unwrap();
        let fallback_claude = fallback_bin.join("claude");
        std::fs::write(&fallback_claude, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&fallback_claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut two_folder_path = OsString::from(alt_bin.as_os_str());
        two_folder_path.push(":");
        two_folder_path.push(fallback_bin.as_os_str());
        let mut fallback_machine = sb.machine(Some(HTTPS_ORIGIN));
        fallback_machine.search_path = &two_folder_path;
        assert!(matches!(
            preview(&req, &fallback_machine, &state),
            PreviewOutcome::Ready { .. }
        ));
        std::fs::remove_file(&alt_claude).unwrap();
        assert_eq!(
            prepare(&req, &fallback_machine, &state),
            PrepareOutcome::Manual {
                reason: ManualReason::PreviewPathChanged,
                store_cleaned: true
            }
        );
        assert!(!sb.log.exists());
        // Restore alt_claude for step 4 below.
        std::fs::write(&alt_claude, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&alt_claude, std::fs::Permissions::from_mode(0o755)).unwrap();

        // 3) Helper path drift BEFORE issuance -> prepare returns PreviewPathChanged.
        assert!(matches!(
            preview(&req, &m, &state),
            PreviewOutcome::Ready { .. }
        ));
        let alt_helper_dir = sb._tmp.path().canonicalize().unwrap().join("helper-alt");
        std::fs::create_dir_all(&alt_helper_dir).unwrap();
        std::fs::set_permissions(&alt_helper_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let alt_exe = alt_helper_dir.join("oort");
        std::fs::write(&alt_exe, b"#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&alt_exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut helper_drifted = sb.machine(Some(HTTPS_ORIGIN));
        helper_drifted.exe = &alt_exe;

        assert_eq!(
            prepare(&req, &helper_drifted, &state),
            PrepareOutcome::Manual {
                reason: ManualReason::PreviewPathChanged,
                store_cleaned: true
            }
        );
        assert!(!sb.log.exists());

        // 4) Executable path drift AFTER prepare / BEFORE execute -> execute returns PreviewPathChanged,
        // cleans staged file, 0 CLI calls.
        assert!(matches!(
            preview(&req, &m, &state),
            PreviewOutcome::Ready { .. }
        ));
        assert_eq!(prepare(&req, &m, &state), PrepareOutcome::Approved);
        assert_eq!(
            stage_credential(&stage_req(CONN_ID, SECRET), &m, &state),
            StageOutcome::Staged
        );
        assert_eq!(
            execute(&req, &drifted_machine, &state),
            ExecuteOutcome::Manual {
                reason: ManualReason::PreviewPathChanged,
                store_cleaned: true
            }
        );
        assert!(!sb.log.exists());
        assert_eq!(
            std::fs::read_dir(MeStore::under_home(&sb.home).dir())
                .unwrap()
                .count(),
            0
        );

        // 5) Helper path drift AFTER prepare / BEFORE execute -> execute returns PreviewPathChanged,
        // cleans staged file, 0 CLI calls.
        assert!(matches!(
            preview(&req, &m, &state),
            PreviewOutcome::Ready { .. }
        ));
        assert_eq!(prepare(&req, &m, &state), PrepareOutcome::Approved);
        assert_eq!(
            stage_credential(&stage_req(CONN_ID, SECRET), &m, &state),
            StageOutcome::Staged
        );
        assert_eq!(
            execute(&req, &helper_drifted, &state),
            ExecuteOutcome::Manual {
                reason: ManualReason::PreviewPathChanged,
                store_cleaned: true
            }
        );
        assert!(!sb.log.exists());
        assert_eq!(
            std::fs::read_dir(MeStore::under_home(&sb.home).dir())
                .unwrap()
                .count(),
            0
        );
    }

    // Security High #4: Status and disconnect isolate connections by (origin, workspace_id, member_id).
    #[test]
    fn high_4_status_and_disconnect_enforce_origin_workspace_and_member_ownership() {
        let sb = Sandbox::new(true);
        sb.install_fake_claude(0, "");
        let state = DevMcpInstallState::default();

        install_connection(&sb, HTTPS_ORIGIN, &state, CONN_ID, SECRET);
        let _ = std::fs::remove_file(&sb.log);

        // Owner sees installed status.
        let own = status(
            &scoped_req(WS_ID, MEMBER_ID),
            &sb.machine(Some(HTTPS_ORIGIN)),
        );
        assert!(own.installed);
        assert_eq!(own.connection_id.as_deref(), Some(CONN_ID));
        assert_eq!(own.origin.as_deref(), Some(HTTPS_ORIGIN));

        // Different workspace, different member, or different server origin all see installed: false
        // with NO connection_id or origin leaked, and disconnect is refused with 0 CLI calls.
        let foreign_cases = [
            (scoped_req(WS_OTHER, MEMBER_ID), Some(HTTPS_ORIGIN)),
            (scoped_req(WS_ID, MEMBER_OTHER), Some(HTTPS_ORIGIN)),
            (scoped_req(WS_ID, MEMBER_ID), Some(OTHER_ORIGIN)),
            (scoped_req(WS_ID, MEMBER_ID), None),
        ];
        for (req, origin) in foreign_cases {
            let m = sb.machine(origin);
            let st = status(&req, &m);
            assert!(!st.installed);
            assert!(st.connection_id.is_none());
            assert!(st.origin.is_none());

            let disc = disconnect(&req, &m);
            assert_eq!(
                disc.blocked_reason,
                Some(DisconnectBlockReason::OwnerMismatch)
            );
            assert!(!disc.removed_store);
            assert!(!disc.removed_cli);
            assert!(disc.connection_id.is_none());
        }
        assert!(!sb.log.exists(), "foreign disconnect must run 0 CLI calls");
        assert!(MeStore::under_home(&sb.home).read_entry(CONN_ID).is_some());
    }

    // Security High #5: Cleanup verification on corrupt staged file, preview replacement,
    // header helper added_by_app check, and disconnect CLI/store failure reporting.
    #[test]
    fn high_5_cleanup_is_verified_and_helper_ignores_uninstalled_entries() {
        let sb = Sandbox::new(true);
        sb.install_fake_claude(0, "");
        let state = DevMcpInstallState::default();
        let req = tool_req();
        let m = sb.machine(Some(HTTPS_ORIGIN));

        // 1) New preview cleans up any previous staged temp file instead of stranding it.
        assert!(matches!(
            preview(&req, &m, &state),
            PreviewOutcome::Ready { .. }
        ));
        assert_eq!(prepare(&req, &m, &state), PrepareOutcome::Approved);
        assert_eq!(
            stage_credential(&stage_req(CONN_ID, SECRET), &m, &state),
            StageOutcome::Staged
        );
        let store = MeStore::under_home(&sb.home);
        assert_eq!(std::fs::read_dir(store.dir()).unwrap().count(), 1);
        assert!(matches!(
            preview(&req, &m, &state),
            PreviewOutcome::Ready { .. }
        ));
        assert_eq!(
            std::fs::read_dir(store.dir()).unwrap().count(),
            0,
            "new preview must delete previous staged file"
        );

        // 2) Corrupt/unreadable staged file in execute: MUST still delete the file,
        //    and report store_cleaned: false if deletion itself fails.
        assert_eq!(prepare(&req, &m, &state), PrepareOutcome::Approved);
        assert_eq!(
            stage_credential(&stage_req(CONN_ID, SECRET), &m, &state),
            StageOutcome::Staged
        );
        let stage_id = state
            .lock_inner()
            .pin
            .as_ref()
            .unwrap()
            .staged
            .as_ref()
            .unwrap()
            .stage_id
            .clone();
        let staged_file = store.staged_path(&stage_id).unwrap();
        std::fs::write(&staged_file, b"{corrupt json").unwrap();
        assert_eq!(
            execute(&req, &m, &state),
            ExecuteOutcome::Manual {
                reason: ManualReason::StoreFailed,
                store_cleaned: true
            }
        );
        assert!(
            !staged_file.exists(),
            "unreadable staged file must be removed rather than left behind"
        );

        // 2b) If deleting an unreadable staged file fails (read-only dir), execute reports
        //     `store_cleaned: false` and tracks it so a later `clear_staged` cleans it.
        assert!(matches!(
            preview(&req, &m, &state),
            PreviewOutcome::Ready { .. }
        ));
        assert_eq!(prepare(&req, &m, &state), PrepareOutcome::Approved);
        assert_eq!(
            stage_credential(&stage_req(CONN_ID, SECRET), &m, &state),
            StageOutcome::Staged
        );
        let stage_id_ro = state
            .lock_inner()
            .pin
            .as_ref()
            .unwrap()
            .staged
            .as_ref()
            .unwrap()
            .stage_id
            .clone();
        let staged_file_ro = store.staged_path(&stage_id_ro).unwrap();
        std::fs::write(&staged_file_ro, b"{corrupt json").unwrap();
        std::fs::set_permissions(store.dir(), std::fs::Permissions::from_mode(0o500)).unwrap();
        assert_eq!(
            execute(&req, &m, &state),
            ExecuteOutcome::Manual {
                reason: ManualReason::StoreFailed,
                store_cleaned: false
            }
        );
        assert!(staged_file_ro.exists());
        assert!(!clear_staged(&sb.home, &state));
        std::fs::set_permissions(store.dir(), std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(clear_staged(&sb.home, &state));
        assert!(!staged_file_ro.exists());

        // 3) Header helper refuses an entry whose `added_by_app` is false.
        store
            .write_committed_new(
                CONN_ID,
                &MeEntry {
                    origin: HTTPS_ORIGIN.into(),
                    workspace_id: WS_ID.into(),
                    member_id: MEMBER_ID.into(),
                    credential: SECRET.into(),
                    added_by_app: false,
                },
            )
            .unwrap();
        store.write_active(CONN_ID).unwrap();
        assert_eq!(
            me_header_helper_line(&["me".into(), CONN_ID.into()], Some(&sb.home)),
            Some("{}".to_string())
        );

        // 4) Disconnect reports CLI failure explicitly (`cli_required: true, removed_cli: false`).
        store.remove_entry(CONN_ID);
        store.clear_active();
        install_connection(&sb, HTTPS_ORIGIN, &state, CONN_ID, SECRET);
        sb.install_fake_claude(1, "");
        let disc_cli_fail = disconnect(&scoped_req(WS_ID, MEMBER_ID), &m);
        assert!(disc_cli_fail.cli_required);
        assert!(!disc_cli_fail.removed_cli);
        assert!(disc_cli_fail.removed_store);
        assert!(disc_cli_fail.blocked_reason.is_none());

        // 5) If removing the store file fails (read-only dir), `removed_store` is false and
        //    `oort-me-active` stays intact so status does not lie that it was removed.
        sb.install_fake_claude(0, "");
        install_connection(&sb, HTTPS_ORIGIN, &state, CONN_ID, SECRET);
        std::fs::set_permissions(store.dir(), std::fs::Permissions::from_mode(0o500)).unwrap();
        let disc_store_fail = disconnect(&scoped_req(WS_ID, MEMBER_ID), &m);
        std::fs::set_permissions(store.dir(), std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(!disc_store_fail.removed_store);
        assert!(disc_store_fail.removed_cli);
        assert!(store.active_id().as_deref() == Some(CONN_ID));
        assert!(store.read_entry(CONN_ID).is_some());
    }

    // D3-k #7: Disconnect runs `mcp remove` ONLY when `MeStore` has `added_by_app: true`.
    // Never triggered by `agent-port`'s `added` marker.
    #[test]
    fn d3k_7_disconnect_removes_cli_only_when_app_added_marker_is_present() {
        let sb = Sandbox::new(true);
        sb.install_fake_claude(0, "");
        let m = sb.machine(Some(HTTPS_ORIGIN));
        let owner_req = scoped_req(WS_ID, MEMBER_ID);

        // Case 1: No MeStore marker, even if agent-port has `added: true` -> 0 CLI calls.
        let ap_store = agent_port::Store::under_home(&sb.home);
        std::fs::create_dir_all(ap_store.dir()).unwrap();
        std::fs::write(
            ap_store.dir().join(format!("{AGENT_ID}.entry")),
            r#"{"endpoint":"https://oort.example.test/v1/mcp/agent-port","credential":"agent-only-secret-123456","added":true}"#,
        )
        .unwrap();
        std::fs::write(ap_store.dir().join("oort-owner"), AGENT_ID).unwrap();
        let out_none = disconnect(&owner_req, &m);
        assert!(!out_none.removed_cli);
        assert!(!sb.log.exists());

        // Case 2: MeStore entry with `added_by_app: false` -> 0 CLI calls.
        let me_store = MeStore::under_home(&sb.home);
        me_store
            .write_committed_new(
                CONN_ID,
                &MeEntry {
                    origin: HTTPS_ORIGIN.into(),
                    workspace_id: WS_ID.into(),
                    member_id: MEMBER_ID.into(),
                    credential: SECRET.into(),
                    added_by_app: false,
                },
            )
            .unwrap();
        me_store.write_active(CONN_ID).unwrap();
        let out_false = disconnect(&owner_req, &m);
        assert!(!out_false.removed_cli);
        assert!(!out_false.cli_required);
        assert!(!sb.log.exists());

        // Case 3: Full install -> `added_by_app: true` -> disconnect runs `mcp remove` once.
        let state = DevMcpInstallState::default();
        install_connection(&sb, HTTPS_ORIGIN, &state, CONN_ID, SECRET);
        let st = status(&owner_req, &m);
        assert!(st.installed);
        assert_eq!(st.connection_id.as_deref(), Some(CONN_ID));

        let out_yes = disconnect(&owner_req, &m);
        assert!(out_yes.removed_cli);
        assert!(out_yes.cli_required);
        assert!(out_yes.removed_store);
        assert_eq!(out_yes.connection_id.as_deref(), Some(CONN_ID));
        let log = std::fs::read_to_string(&sb.log).unwrap();
        assert_eq!(log.matches("ARG:remove").count(), 1);
        assert!(!status(&owner_req, &m).installed);
    }
}
