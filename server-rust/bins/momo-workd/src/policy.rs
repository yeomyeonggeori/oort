//! ADR-0188 D6 — execution isolation, enforced by the host from the first
//! session. Every rule here is a small pure function so a test can remove it and
//! watch the guarded behaviour come back (the red proofs in `tests/`).
//!
//! | invariant (ADR-0188 §3) | where |
//! |---|---|
//! | executable and arguments come from the host allowlist, never from the server | [`launch_spec`] (config: `crate::config::ToolEntry`) |
//! | a configuration that asks for bypass/auto is refused | [`is_forbidden_launch_argument`] |
//! | the permission mode is fixed: another mode at session start is corrected before the first prompt and confirmed, or there is no session | [`check_session_modes`], [`check_mode_confirmed`] |
//! | leaving the fixed mode mid-session closes the remote path | [`check_mode_update`] |
//! | no remote `shell` | [`check_remote_tool`] |
//! | remote text never runs an adapter slash command | [`check_prompt`] |
//! | only ACP adapters with a permission bridge; Codex inside its accepted sandbox (ADR-0188 §8) | [`AdapterKind`], [`prepare_codex_home`] |
//! | every ACP permission request is denied until the R1 bridge lands | [`decide_permission`] |
//! | project hooks / MCP servers / allow rules are not applied | [`AdapterKind::isolation_env`], [`session_new_params`], [`check_project_config`] |
//! | the host's environment reaches an agent, and the commands it runs, only through an allowlist (#2630 F1) | [`AGENT_ENV_ALLOWLIST`] in [`launch_spec`]; for Codex's commands also [`codex_home_config`] |
//! | the owner's user skill layer is not loaded into a remote Codex session (#2630 F5) | `HOME` in [`AdapterKind::isolation_env`], [`prepare_codex_home`] |
//! | the features the host switched off are read back off from the codex the adapter runs, before every Codex session, or there is no session (#2647 L1) | [`check_codex_features`] in `crate::codex_check` |
//! | no TCP port | nothing in this crate binds a socket; the conformance test checks the process |
//!
//! ## How each adapter is isolated (measured 2026-09-23 against the published sources)
//!
//! Neither adapter reads configuration flags from its own command line, so the
//! switches travel in `session/new` `_meta` (Claude) and the environment (Codex).
//!
//! * **Claude** — `@agentclientprotocol/claude-agent-acp` 0.81.0 spreads
//!   `_meta.claudeCode.options` over its Agent SDK defaults
//!   (`settingSources: ["user","project","local"]`), and Agent SDK 0.3.280
//!   documents `settingSources: []` as "SDK isolation mode" (no user, project or
//!   local settings: no hooks, no permission allow rules, no plugins; only the
//!   managed-policy tier) and `strictMcpConfig: true` as "only the MCP servers
//!   passed programmatically" (`.mcp.json`, user settings and plugins ignored).
//!   `allowDangerouslySkipPermissions: false` is the adapter's own host opt-out:
//!   `bypassPermissions` leaves the mode catalog and a settings demand for it is
//!   clamped to `default`. Login is not a setting and is unaffected; CLAUDE.md
//!   (loaded only with the `project` source) is not read either.
//!
//!   Reads are fenced too (#2602 M-1). The adapter hands
//!   `_meta.claudeCode.options.settings` to the CLI as its programmatic
//!   settings tier, which applies with `settingSources: []`: the SDK documents
//!   `permissions.blockReadsOutsideWorkingDirectories` as "Refuse file-tool
//!   reads (Read, Grep, Glob, LSP) outside the working directories in every
//!   permission mode", and [`claude_read_deny`] denies the usual credential
//!   files inside the folder. Measured with the real adapter and Claude Code
//!   2.1.280: with the fence, a `Read` of `/etc/hosts` failed without even a
//!   permission request, and `cat /etc/hosts` reached the permission bridge
//!   (and was denied).
//!
//!   Read-only commands that name no file — `grep -r pattern .` — run without
//!   a permission request in every mode and are not held to the Read rules:
//!   measured, such a grep read the folder's `.env` (#2607 N-1). So Bash runs
//!   in Claude Code's OS sandbox, set through the same settings tier:
//!   `sandbox.enabled` with `failIfUnavailable` (no sandbox → no session, not
//!   an unsandboxed one), `autoAllowBashIfSandboxed: false` (the default,
//!   `true`, would let every sandboxed command run without asking),
//!   `allowUnsandboxedCommands: false` (no way out of it), the credential
//!   patterns as `filesystem.denyRead` and the owner's credential folders as
//!   `credentials.files` denies.
//! * **Codex — admitted inside its sandbox (ADR-0188 §8, 2026-09-24).**
//!   `@agentclientprotocol/codex-acp` 1.13.0 has three presets and sends the
//!   chosen preset's approval policy and sandbox on every turn. The strictest,
//!   `read-only` ("Ask for approval"), is `on-request` with a `workspaceWrite`
//!   sandbox and no network: commands and writes inside the folder (and `/tmp`
//!   and `$TMPDIR`) run without a permission request, reads see the whole disk,
//!   and anything that must leave the sandbox is an approval request that
//!   reaches the permission bridge (#2602 M-2, #2607 measurements). ADR-0188
//!   §8 accepts that sandbox as the boundary on these conditions, all enforced
//!   here: a host-only `CODEX_HOME` holding only the sign-in
//!   ([`prepare_codex_home`]; the owner's `~/.codex` — its MCP servers, rules,
//!   hooks, plugins and instructions — is never read), `TMPDIR` pointed at a
//!   host folder, the features below switched off, no project `.codex`, and
//!   the process tree ended with the session (`crate::proctree`). #2630 adds
//!   an empty host folder as Codex's `HOME` (codex reads the user skill layer
//!   from `$HOME/.agents/skills`) and confines what its commands see of the
//!   environment ([`codex_home_config`]).
//!
//!   The adapter starts every session in `INITIAL_AGENT_MODE` (default `agent`, an auto-review mode) and
//!   merges the JSON object in `CODEX_CONFIG` into each thread's config
//!   overrides, next to its own `features` table. Measured with the real
//!   adapter and codex-cli 0.156.1: dotted keys (`features.hooks`) travel as
//!   separate overrides beside that table, and whichever codex applies last
//!   wins — the flag was lost in one order. One nested `features` table is
//!   merged by the adapter into its own and survives in every order (#2602
//!   M-3). The adapter also marks the session folder *trusted*, which loads the
//!   project's `.codex/config.toml`, and codex deep-merges config layers
//!   (`codex-rs/config/src/merge.rs`), so no override can remove a project MCP
//!   server or rule: a Codex session is refused wherever a project `.codex`
//!   exists ([`check_project_config`]).

use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::acp::LaunchSpec;
use crate::config::ToolEntry;

/// The tool key ADR-0188 D6 forbids remotely, whatever the allowlist says.
pub const REMOTE_SHELL_TOOL: &str = "shell";

/// Why a control was refused. `label()` is the ack's `errorLabel`, which the
/// server relays to the room on `work.control.acked`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// ADR-0188 D6: no remote `shell`.
    ShellRefused,
    /// The spawn names a tool this host does not allowlist.
    ToolNotAllowlisted,
    /// ADR-0188 D6: the agent is not in the host's fixed permission mode.
    PermissionModeRefused,
    /// ADR-0188 §8: Codex has not been signed in to the host's own
    /// `CODEX_HOME` yet (`CODEX_HOME=<path> codex login`, once).
    CodexLoginRequired,
    /// The process behind the allowlist entry is not the adapter the entry
    /// names (its `initialize` `agentInfo.name` says otherwise, #2607 N-9).
    AdapterMismatch,
    /// ADR-0188 §8: the host's own `CODEX_HOME` is not private to the owner,
    /// sits inside the allowed folder, or carries configuration beyond the
    /// sign-in (instructions, rules, hooks, prompts).
    CodexHomeRefused,
    /// ADR-0188 §8.10 (#2647 L1): the codex the adapter runs did not report
    /// the host's switched-off features as off (it ignores or renamed a key),
    /// or the check itself could not be completed. Refused closed.
    CodexConfigUnverified,
    /// ADR-0188 D6: the folder carries project agent configuration the adapter
    /// would apply and the host cannot switch off.
    ProjectConfigRefused,
    /// The allowed folder does not resolve to a directory.
    WorkdirUnavailable,
    /// T5 (#3570): the signed spawn names a folder id this host never issued
    /// (or no longer holds).
    FolderUnknown,
    /// T5 (#3570): the folder is not what this host issued — a link retargeted,
    /// a 「질문용 폴더」 that is a symlink, another user's, or not private.
    FolderUnsafe,
    /// ADR-0191 D1 (#3033): this Mac's 「원격 작업」 account names a profile
    /// folder that does not exist (removed, or never made). Never a silent
    /// switch to the default account.
    ProfileNotFound,
    /// ADR-0191 D1 조건 1·8: the profile folder is unsafe (a symlink step, not
    /// private, overlapping the allowed or state folder, carrying hooks or
    /// other configuration), or the choice itself is unreadable.
    ProfileRefused,
    /// The profile is not signed in (the adapter asked for authentication).
    ProfileLoginRequired,
    /// The adapter could not be started or did not complete the ACP handshake.
    AgentStartFailed,
    /// The server refused the session create.
    SessionCreateFailed,
    /// ADR-0188 D3 (host side): only the host owner may steer a session.
    RequesterNotOwner,
    /// The control addresses a session this host is not running.
    SessionNotFound,
    /// The session's remote path was closed (mode escape) or it is ending.
    SessionClosed,
    /// A kind this host does not serve (`read`, anything new).
    UnsupportedControl,
    /// The control's payload is not the shape its kind requires.
    InvalidControl,
    /// Remote text that starts with `/` would run an adapter command, not a
    /// prompt (#2602 L-7).
    SlashCommandRefused,
    /// The host already runs as many sessions as its config allows (#2602 L-2).
    HostBusy,
    /// The session already has as many queued instructions as it keeps
    /// (#2602 L-2).
    InputQueueFull,
    /// ADR-0188 D5: a `permission` control names no request this session is
    /// waiting on (unknown nonce, or one already answered) — discarded.
    PermissionRequestUnknown,
    /// A `permission` control names an option the request did not offer
    /// with that kind, or a kind the bridge never chooses (`allow_always`).
    PermissionOptionRefused,
    /// ADR-0146 D-10: R2 is on and a spawn, an input or an allow arrived
    /// without a device signature.
    DeviceSignatureRequired,
    /// The device signature does not verify over the bytes the host rebuilt
    /// from the control it would act on, or its envelope is malformed or
    /// names another workspace, member, host or session.
    DeviceSignatureInvalid,
    /// The signing key is neither the pinned root nor endorsed by it (D-6).
    DeviceKeyNotEndorsed,
    /// The signing key was revoked by a root-signed revocation (D-7).
    DeviceKeyRevoked,
    /// No root key is pinned on this host yet, so no signature can count.
    DeviceRootNotPinned,
    /// Outside the signed time window (D-9: ±5 min skew, ≤10 min lifetime).
    DeviceSignatureExpired,
    /// The nonce was already consumed on this host (D-9), also across restarts.
    DeviceNonceReplayed,
    /// The host's trust state could not be read or written; refused closed.
    DeviceTrustUnavailable,
    /// ADR-0188 §8.14 X7 3: this host build carries no measured pin for the
    /// tool's kind, so the kind is closed (default off). No process starts.
    ToolNotMeasured,
    /// ADR-0188 §8.14 C11: the tool reports a version its measurement did not
    /// cover — it needs measuring again before it opens.
    ToolVersionUnverified,
    /// ADR-0188 §8.14 C5: the tool's host-only home or temp folder is not the
    /// owner's alone, or lies inside (or around) the allowed folder.
    ToolHomeRefused,
}

impl Refusal {
    /// A refusal about who may ask, not about what was asked: nothing the
    /// control names (such as a preallocated session) is touched.
    pub fn is_authorization(self) -> bool {
        matches!(
            self,
            Self::RequesterNotOwner
                | Self::DeviceSignatureRequired
                | Self::DeviceSignatureInvalid
                | Self::DeviceKeyNotEndorsed
                | Self::DeviceKeyRevoked
                | Self::DeviceRootNotPinned
                | Self::DeviceSignatureExpired
                | Self::DeviceNonceReplayed
                | Self::DeviceTrustUnavailable
        )
    }
}

impl Refusal {
    pub fn label(self) -> &'static str {
        match self {
            Self::ShellRefused => "shell_refused",
            Self::ToolNotAllowlisted => "tool_not_allowlisted",
            Self::PermissionModeRefused => "permission_mode_refused",
            Self::AdapterMismatch => "adapter_mismatch",
            Self::CodexLoginRequired => "codex_login_required",
            Self::CodexHomeRefused => "codex_home_refused",
            Self::CodexConfigUnverified => "codex_config_unverified",
            Self::ProjectConfigRefused => "project_config_refused",
            Self::WorkdirUnavailable => "workdir_unavailable",
            Self::FolderUnknown => "folder_unknown",
            Self::FolderUnsafe => "folder_unsafe",
            Self::ProfileNotFound => "profile_not_found",
            Self::ProfileRefused => "profile_refused",
            Self::ProfileLoginRequired => "profile_login_required",
            Self::AgentStartFailed => "agent_start_failed",
            Self::SessionCreateFailed => "session_create_failed",
            Self::RequesterNotOwner => "requester_not_owner",
            Self::SessionNotFound => "session_not_found",
            Self::SessionClosed => "session_closed",
            Self::UnsupportedControl => "unsupported_control",
            Self::InvalidControl => "invalid_control",
            Self::SlashCommandRefused => "slash_command_refused",
            Self::HostBusy => "host_busy",
            Self::InputQueueFull => "input_queue_full",
            Self::PermissionRequestUnknown => "permission_request_unknown",
            Self::PermissionOptionRefused => "permission_option_refused",
            Self::DeviceSignatureRequired => "device_signature_required",
            Self::DeviceSignatureInvalid => "device_signature_invalid",
            Self::DeviceKeyNotEndorsed => "device_key_not_endorsed",
            Self::DeviceKeyRevoked => "device_key_revoked",
            Self::DeviceRootNotPinned => "device_root_not_pinned",
            Self::DeviceSignatureExpired => "device_signature_expired",
            Self::DeviceNonceReplayed => "device_nonce_replayed",
            Self::DeviceTrustUnavailable => "device_trust_unavailable",
            Self::ToolNotMeasured => "tool_not_measured",
            Self::ToolVersionUnverified => "tool_version_unverified",
            Self::ToolHomeRefused => "tool_home_refused",
        }
    }
}

// ---------------------------------------------------------------------------
// adapters
// ---------------------------------------------------------------------------

/// The ACP adapters this host launches. A closed set: an adapter is admitted
/// only once its permission requests are known to reach the host (ADR-0188 D6
/// "원격 spawn은 ACP 권한 다리가 있는 도구만") — Codex inside the sandbox
/// boundary ADR-0188 §8 accepts — and its isolation switches are known.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AdapterKind {
    /// Claude Code through its ACP adapter.
    Claude,
    /// Codex through its ACP adapter.
    Codex,
    /// Grok Build, which speaks ACP itself (ADR-0188 §8.14 X1). Opens only
    /// on a measured pin ([`GROK_PIN`]); until then every spawn is refused.
    Grok,
    /// Antigravity, which speaks ACP itself (`agy acp`, ADR-0188 §8.14 X1).
    /// Opens only on a measured pin ([`ANTIGRAVITY_PIN`]); until then every
    /// spawn is refused.
    Antigravity,
}

/// What a session of one kind must show before it runs: its `initialize`
/// name (C1), the versions it may report (C11; `None`: not pinned) and the
/// one permission mode it may be in (C3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Expect {
    pub agent_name: &'static str,
    pub versions: Option<&'static [&'static str]>,
    pub fixed_mode: &'static str,
}

/// ADR-0188 §8.14 X7 3 — a tool kind's measured pin (칸 실-1): C1 name, C11
/// versions, X2 fixed argument line and C3 fixed mode. Only the host build
/// carries it ([`GROK_PIN`] · [`ANTIGRAVITY_PIN`]); no configuration or server value fills it, and
/// its fields are this module's alone:
///
/// ```text
/// let pin = momo_workd::policy::MeasuredPin {
///     agent_name: "x", versions: &[], args: &[], fixed_mode: "x",
/// };
/// ```
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MeasuredPin {
    agent_name: &'static str,
    versions: &'static [&'static str],
    args: &'static [&'static str],
    fixed_mode: &'static str,
}

impl MeasuredPin {
    /// A pin for tests only — compiled only with `cfg(test)` or the
    /// `test-measured-pin` feature, which no release build turns on.
    #[cfg(any(test, feature = "test-measured-pin"))]
    pub const fn for_tests(
        agent_name: &'static str,
        versions: &'static [&'static str],
        args: &'static [&'static str],
        fixed_mode: &'static str,
    ) -> Self {
        Self {
            agent_name,
            versions,
            args,
            fixed_mode,
        }
    }

    /// A pin with an empty name, version list or mode is no pin: the kind
    /// stays closed (the placeholder never matches what a tool reports).
    fn is_complete(&self) -> bool {
        !self.agent_name.is_empty() && !self.fixed_mode.is_empty() && !self.versions.is_empty()
    }
}

/// Grok Build's host-only home, beside the host state ([`CodexHome::grok_home`]).
pub const GROK_HOME_DIR: &str = "grok-home";

/// Grok Build's pin: empty until ADR-0188 §8.14 X3 carries its measured
/// values. While it is empty the `grok` kind is closed.
pub const GROK_PIN: Option<MeasuredPin> = None;

/// The Grok pin every check and the launch gate read: this build's
/// [`GROK_PIN`] (security review r2 M1). No caller hands a pin in. Only a test
/// build can put another one in its place, for the calling thread
/// ([`set_test_grok_pin`]).
pub fn grok_pin() -> Option<MeasuredPin> {
    #[cfg(any(test, feature = "test-measured-pin"))]
    if let Some(pin) = TEST_GROK_PIN.with(std::cell::Cell::get) {
        return Some(pin);
    }
    GROK_PIN
}

#[cfg(any(test, feature = "test-measured-pin"))]
thread_local! {
    static TEST_GROK_PIN: std::cell::Cell<Option<MeasuredPin>> = const { std::cell::Cell::new(None) };
}

/// Test builds only: the pin [`grok_pin`] returns on this thread (`None`:
/// back to [`GROK_PIN`]).
#[cfg(any(test, feature = "test-measured-pin"))]
pub fn set_test_grok_pin(pin: Option<MeasuredPin>) {
    TEST_GROK_PIN.with(|cell| cell.set(pin));
}

/// Antigravity's host-only home, beside the host state
/// ([`CodexHome::antigravity_home`]). The owner's `~/.gemini` is never read.
pub const ANTIGRAVITY_HOME_DIR: &str = "antigravity-home";

/// Antigravity's whole argument line (§8.14 X2's proposed line), compared byte
/// for byte, count and order included. The measured pin carries the same line
/// ([`ANTIGRAVITY_PIN`]); a path flag (`--gemini-dir` · `--app-data-dir`) is
/// never in it, since the host's own place is set by [`launch_spec`].
pub const ANTIGRAVITY_ARGS: [&str; 4] = [
    "acp",
    "--process-per-session",
    "--sandbox",
    "--disable-telemetry",
];

/// Antigravity's pin: empty until ADR-0188 §8.14 X3 carries its measured
/// values (#7212). While it is empty the `antigravity` kind is closed.
pub const ANTIGRAVITY_PIN: Option<MeasuredPin> = None;

/// The Antigravity pin every check and the launch gate read: this build's
/// [`ANTIGRAVITY_PIN`] (security review r2 M1). No caller hands a pin in; only
/// a test build can put another one in its place, for the calling thread
/// ([`set_test_antigravity_pin`]).
pub fn antigravity_pin() -> Option<MeasuredPin> {
    #[cfg(any(test, feature = "test-measured-pin"))]
    if let Some(pin) = TEST_ANTIGRAVITY_PIN.with(std::cell::Cell::get) {
        return Some(pin);
    }
    ANTIGRAVITY_PIN
}

#[cfg(any(test, feature = "test-measured-pin"))]
thread_local! {
    static TEST_ANTIGRAVITY_PIN: std::cell::Cell<Option<MeasuredPin>> = const { std::cell::Cell::new(None) };
}

/// Test builds only: the pin [`antigravity_pin`] returns on this thread
/// (`None`: back to [`ANTIGRAVITY_PIN`]).
#[cfg(any(test, feature = "test-measured-pin"))]
pub fn set_test_antigravity_pin(pin: Option<MeasuredPin>) {
    TEST_ANTIGRAVITY_PIN.with(|cell| cell.set(pin));
}

/// Codex's session preset the host fixes (`codex-acp` `AgentMode.ReadOnly`,
/// "Ask for approval": approvals on request, reviewed by the user).
pub const CODEX_FIXED_MODE: &str = "read-only";

impl AdapterKind {
    /// [`Expect`] for this kind. The name is the one the adapter gives in its
    /// `initialize` answer (`agentInfo.name`, measured), checked before
    /// `session/new`, so an allowlist entry labelled `claude` that starts
    /// codex-acp is stopped before codex-acp trusts the folder (#2607 N-9).
    /// The mode is the only one a remote session may be in: another mode at
    /// start is corrected before the first prompt (and confirmed) or the
    /// session is refused; leaving it later closes the session. A kind
    /// without its pin is refused (ADR-0188 §8.14 X7 3).
    pub fn expect(self) -> Result<Expect, Refusal> {
        self.expect_with(self.pin())
    }

    /// This build's measured pin for the kind (`None` for Claude and Codex,
    /// which are not pinned, and for a pinned kind whose pin is still empty).
    pub fn pin(self) -> Option<MeasuredPin> {
        match self {
            Self::Claude | Self::Codex => None,
            Self::Grok => grok_pin(),
            Self::Antigravity => antigravity_pin(),
        }
    }

    /// [`Self::expect`] for the pin of this kind (tests hand one in).
    fn expect_with(self, pin: Option<MeasuredPin>) -> Result<Expect, Refusal> {
        let (agent_name, fixed_mode) = match self {
            // Claude Code's `default` ("Manual"): every edit and every command
            // outside its built-in read-only set asks (ADR-0188 §8.3).
            Self::Claude => ("@agentclientprotocol/claude-agent-acp", "default"),
            // Not `agent` (auto-review) and not `agent-full-access` (never asks).
            Self::Codex => ("@agentclientprotocol/codex-acp", CODEX_FIXED_MODE),
            Self::Grok | Self::Antigravity => {
                let pin = pin
                    .filter(MeasuredPin::is_complete)
                    .ok_or(Refusal::ToolNotMeasured)?;
                return Ok(Expect {
                    agent_name: pin.agent_name,
                    versions: Some(pin.versions),
                    fixed_mode: pin.fixed_mode,
                });
            }
        };
        Ok(Expect {
            agent_name,
            versions: None,
            fixed_mode,
        })
    }

    /// Environment the host sets on the adapter so project hooks, MCP servers
    /// and allow rules are not applied (ADR-0188 D6). Set after the owner's own
    /// environment, so an inherited value cannot win. Codex also gets the
    /// host's own home, temp folder and `HOME` ([`CodexHome`], ADR-0188 §8).
    pub fn isolation_env(self, codex: &CodexHome) -> Vec<(String, String)> {
        match self {
            Self::Claude => Vec::new(),
            // ADR-0188 §8.14 C5 · C13: a host-only HOME, so neither the owner's
            // `~/.grok` nor their shell startup files are read. Not yet measured
            // (#7212): the measurement confirms it with the pin.
            Self::Grok => vec![
                ("HOME".to_string(), codex.grok_home.display().to_string()),
                ("TMPDIR".to_string(), codex.grok_tmp.display().to_string()),
            ],
            // The same for Antigravity: its own `HOME` · `TMPDIR`, so the
            // owner's `~/.gemini` (settings, MCP servers) is never read. Not
            // yet measured (#7212); its sign-in is made once in this home.
            Self::Antigravity => vec![
                (
                    "HOME".to_string(),
                    codex.antigravity_home.display().to_string(),
                ),
                (
                    "TMPDIR".to_string(),
                    codex.antigravity_tmp.display().to_string(),
                ),
            ],
            Self::Codex => vec![
                // The host's own Codex home: the owner's `~/.codex` (its MCP
                // servers, rules, hooks, plugins, instructions) is never read.
                ("CODEX_HOME".to_string(), codex.home.display().to_string()),
                // The sandbox keeps `$TMPDIR` writable: make it a host folder
                // rather than the owner's per-user temp.
                ("TMPDIR".to_string(), codex.tmp.display().to_string()),
                // #2630 F5: codex loads the user skill layer from
                // `$HOME/.agents/skills` (codex `ext/skills/src/host_roots.rs`),
                // so its HOME is an empty host folder, never the owner's. The
                // commands it runs get the owner's HOME back from the host's
                // `config.toml` ([`codex_home_config`]).
                ("HOME".to_string(), codex.user_home.display().to_string()),
                // Otherwise every session opens in the auto-review mode.
                (
                    "INITIAL_AGENT_MODE".to_string(),
                    CODEX_FIXED_MODE.to_string(),
                ),
                // Per-thread config overrides, as ONE nested `features` table.
                // The adapter adds its own `features.cwd_relative_turn_diffs`
                // by spreading our table (`forceGitRootTurnDiffPaths`), so a
                // single `features` override reaches codex. Dotted keys would
                // travel beside that table, and codex applies the override map
                // in hash order with the last write winning: measured, the
                // flags were lost whenever the table came last (#2602 M-3).
                (
                    "CODEX_CONFIG".to_string(),
                    json!({"features": codex_disabled_features(), "notify": []}).to_string(),
                ),
            ],
        }
    }

    /// `session/new` `_meta` for the same purpose, when the adapter reads one.
    pub fn session_new_meta(self) -> Option<Value> {
        self.session_new_meta_protecting(&[])
    }

    /// [`Self::session_new_meta`], with folders the agent's own tools and
    /// commands may not read either (#3033: the A lane profiles, where every
    /// account's sign-in lives — the CLI reads its own folder; the agent does
    /// not).
    pub fn session_new_meta_protecting(self, protected: &[PathBuf]) -> Option<Value> {
        let mut deny = claude_read_deny();
        let mut credentials = claude_credential_files();
        for folder in protected {
            // Claude Code's rule syntax: `//path` is absolute from the
            // filesystem root (`/path` is relative to the project root, `~/`
            // to home). Read and Edit both: an approved write could plant
            // configuration in another session's account.
            let rule = format!("/{}/**", folder.display());
            deny.push(format!("Read({rule})"));
            deny.push(format!("Edit({rule})"));
            credentials.push(json!({"path": folder.display().to_string(), "mode": "deny"}));
        }
        match self {
            Self::Claude => Some(json!({
                "claudeCode": {
                    "options": {
                        "settingSources": [],
                        "strictMcpConfig": true,
                        "allowDangerouslySkipPermissions": false,
                        "settings": {
                            "permissions": {
                                "blockReadsOutsideWorkingDirectories": true,
                                "disableBypassPermissionsMode": "disable",
                                "deny": deny,
                            },
                            // #2607 N-1: read-only commands that name no file
                            // (`grep -r pattern .`) run without a permission
                            // request in every mode and are not held to the
                            // Read rules; the OS sandbox holds them. Every Bash
                            // command runs in it, none may leave it, a missing
                            // sandbox stops the session instead of running
                            // unsandboxed, and a sandboxed command still asks.
                            "sandbox": {
                                "enabled": true,
                                "failIfUnavailable": true,
                                "autoAllowBashIfSandboxed": false,
                                "allowUnsandboxedCommands": false,
                                "filesystem": {"denyRead": CLAUDE_SANDBOX_DENY_READ},
                                "credentials": {"files": credentials},
                            },
                        },
                    }
                }
            })),
            Self::Codex | Self::Grok | Self::Antigravity => None,
        }
    }
}

/// Credential files a remote Claude session may not read even inside the
/// allowed folder, as glob patterns (`**` any depth): the Read rules name
/// them for Claude's file tools, and the same patterns go to the OS sandbox
/// for Bash (#2607 N-1 widened the list).
pub const CLAUDE_SANDBOX_DENY_READ: &[&str] = &[
    "**/.env",
    "**/.env.*",
    "**/.envrc",
    "**/*.pem",
    "**/*.key",
    "**/*.p12",
    "**/*.pfx",
    "**/*.ppk",
    "**/id_rsa*",
    "**/id_dsa*",
    "**/id_ecdsa*",
    "**/id_ed25519*",
    "**/.npmrc",
    "**/.pypirc",
    "**/.netrc",
    "**/.pgpass",
    "**/.git-credentials",
    "**/credentials*.json",
    "**/*.tfvars",
    "**/*.tfstate",
];

/// The owner's own credential directories and files, for a folder that
/// happens to reach them: denied to the file tools and, as sandbox credential
/// entries, to every Bash command.
pub const CLAUDE_HOME_CREDENTIALS: &[&str] = &[
    "~/.ssh",
    "~/.aws",
    "~/.gnupg",
    "~/.config/gh",
    "~/.docker/config.json",
    "~/.kube",
    "~/.codex",
    "~/.claude",
    // ADR-0188 §8.14 C8 (r2 M4): the other way round — Grok Build's and
    // Antigravity's own.
    "~/.grok",
    "~/.gemini",
];

/// The permission deny rules: every sandbox pattern as a `Read(…)` rule, and
/// every home credential path (with `/**` for a directory).
pub fn claude_read_deny() -> Vec<String> {
    CLAUDE_SANDBOX_DENY_READ
        .iter()
        .map(|pattern| format!("Read({pattern})"))
        .chain(CLAUDE_HOME_CREDENTIALS.iter().map(|path| {
            if path.ends_with(".json") {
                format!("Read({path})")
            } else {
                format!("Read({path}/**)")
            }
        }))
        .collect()
}

fn claude_credential_files() -> Vec<Value> {
    CLAUDE_HOME_CREDENTIALS
        .iter()
        .map(|path| json!({"path": path, "mode": "deny"}))
        .collect()
}

// ---------------------------------------------------------------------------
// launch
// ---------------------------------------------------------------------------

/// #2630 F1 — the only variables of the host's own environment an agent is
/// given. Everything else stays with the host, because an agent passes its
/// environment on to every command it runs, and a remote session runs
/// commands without asking: Claude's read-only set and Codex's accepted
/// sandbox (ADR-0188 §8). A remote instruction — forged by a compromised
/// server or injected by the repository's contents — could otherwise have a
/// command print it.
///
/// | name | why an agent needs it |
/// |---|---|
/// | `PATH` | the adapter's interpreter (`#!/usr/bin/env node`) and the tools its commands run |
/// | `HOME` | where the adapters keep their sign-in and state (Claude Code's `~/.claude*`); Codex gets a host folder instead ([`CodexHome::user_home`]) |
/// | `USER`, `LOGNAME` | the account the sign-in is stored under (keychain lookups), and tools that ask who is running them |
/// | `SHELL` | the shell the agents run commands with |
/// | `TERM` | terminal capabilities of the tools they run |
/// | `TMPDIR` | the per-user temp folder; Codex gets a host folder instead (ADR-0188 §8) |
/// | `LANG`, `LC_*` | locale and encoding of what the commands print |
///
/// Withheld, among everything else: the host's own configuration (`MOMO_*`,
/// `OORT_*` — the one-shot registration token included); credentials
/// (`*_TOKEN`, `*_KEY`, `*_SECRET`, `SSH_AUTH_SOCK`, cloud CLIs); proxy and CA
/// settings; and the adapters' own switches, so the owner's environment
/// cannot configure a remote session — codex-acp 1.13.0 reads `CODEX_PATH`,
/// `MODEL_PROVIDER`, `DEFAULT_AUTH_REQUEST`, `DISABLE_MCP_CONFIG_FILTERING` and
/// `CODEX_API_KEY`/`OPENAI_API_KEY` from its environment (`dist/index.js`),
/// Claude Code its `ANTHROPIC_*`/`CLAUDE_CODE_*` switches. So a remote
/// session runs signed in (Claude Code's login, `CODEX_HOME=… codex login`),
/// never on an API key from the environment.
pub const AGENT_ENV_ALLOWLIST: &[&str] = &[
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "LANG",
];

/// The locale categories (`LC_ALL`, `LC_CTYPE`, …), allowed by prefix.
pub const AGENT_ENV_ALLOWED_PREFIX: &str = "LC_";

/// Whether a variable of the host's environment is handed to an agent
/// ([`AGENT_ENV_ALLOWLIST`]).
pub fn is_passed_env(key: &str) -> bool {
    AGENT_ENV_ALLOWLIST.contains(&key) || key.starts_with(AGENT_ENV_ALLOWED_PREFIX)
}

/// Proof that a [`LaunchSpec`] came through [`launch_spec`]: only this
/// module can make one, and it cannot be copied onto another launch.
///
/// ```text
/// let gate = momo_workd::policy::LaunchGate(());
/// ```
/// ```text
/// fn twice(gate: momo_workd::policy::LaunchGate) { let _ = gate.clone(); }
/// ```
#[derive(Debug, PartialEq, Eq)]
pub struct LaunchGate(());

/// Build the launch for one allowlisted tool. The only inputs are the owner's
/// allowlist entry, the resolved folder, and the host's own environment — no
/// server-provided value reaches the command line. Of that environment only
/// [`AGENT_ENV_ALLOWLIST`] passes; the adapter's isolation environment is set
/// over it.
///
/// ADR-0188 §8.14 X7 3 (r2 M1): the one gate before any ACP process — a
/// session, a sign-in check, a re-sync. A kind without its measured pin is
/// never launched, and a pinned kind only on its pinned line. The pin is this
/// build's own ([`grok_pin`]); a caller cannot hand one in:
///
/// ```text
/// # use momo_workd::{config::ToolEntry, policy::*};
/// # fn f(entry: &ToolEntry, codex: &CodexHome) {
/// let _ = launch_spec(entry, std::path::Path::new("/w"), Vec::new(), codex, None, GROK_PIN);
/// # }
/// ```
pub fn launch_spec(
    entry: &ToolEntry,
    cwd: &Path,
    parent_env: impl IntoIterator<Item = (String, String)>,
    codex: &CodexHome,
    claude_config_dir: Option<&Path>,
) -> Result<LaunchSpec, Refusal> {
    entry.adapter.expect()?;
    check_pinned_args(entry.adapter, &entry.args)?;
    let mut env: Vec<(String, String)> = parent_env
        .into_iter()
        .filter(|(key, _)| is_passed_env(key))
        .collect();
    for (key, value) in entry.adapter.isolation_env(codex) {
        env.retain(|(existing, _)| existing != &key);
        env.push((key, value));
    }
    // ADR-0191 D1 조건 8 (#3033): `CLAUDE_CONFIG_DIR` is set by the host to the
    // profile folder it checked — never passed through from the host's
    // environment (it is not in [`AGENT_ENV_ALLOWLIST`], and an inherited
    // value would have been filtered above).
    if let (AdapterKind::Claude, Some(dir)) = (entry.adapter, claude_config_dir) {
        env.push(("CLAUDE_CONFIG_DIR".to_string(), dir.display().to_string()));
    }
    Ok(LaunchSpec::new(
        entry.executable.clone(),
        entry.args.clone(),
        env,
        cwd.to_path_buf(),
        LaunchGate(()),
    ))
}

/// ADR-0188 D6 for Codex: refuse a folder with a project `.codex` anywhere from
/// `cwd` up to its git root. `codex-acp` trusts the session folder, codex then
/// loads `.codex/config.toml` from each of those directories, and its
/// deep-merged layers leave the host no override that removes a project MCP
/// server or rule. With the host's own `CODEX_HOME` (ADR-0188 §8) the owner's
/// `~/.codex` is no longer the user layer, so a folder whose chain reaches it
/// (the home folder itself) is refused like any other project `.codex`.
/// Claude's project settings are switched off by `settingSources: []`, so
/// nothing is refused for it here.
pub fn check_project_config(adapter: AdapterKind, cwd: &Path) -> Result<(), Refusal> {
    let names: &[&str] = match adapter {
        AdapterKind::Claude => return Ok(()),
        AdapterKind::Codex => &[".codex"],
        // ADR-0188 §8.14 C4: the project files Grok Build reads MCP servers from.
        AdapterKind::Grok => &[".grok", ".mcp.json", ".cursor/mcp.json"],
        // ADR-0188 §8.14 C4: the project file Antigravity reads MCP servers
        // from (a `.agents/skills` folder alone is not refused).
        AdapterKind::Antigravity => &[".agents/mcp_config.json"],
    };
    // The directories codex reads project layers from: `cwd` and its parents up
    // to the repository root (only `cwd` when there is no repository).
    let mut chain: Vec<PathBuf> = Vec::new();
    let mut repository_root = false;
    for directory in cwd.ancestors() {
        chain.push(directory.to_path_buf());
        if directory.join(".git").exists() {
            repository_root = true;
            break;
        }
    }
    if !repository_root {
        chain.truncate(1);
    }
    for directory in chain {
        if names.iter().any(|name| directory.join(name).exists()) {
            return Err(Refusal::ProjectConfigRefused);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Codex's host-only home (ADR-0188 §8)
// ---------------------------------------------------------------------------

/// Codex features a remote session runs without (ADR-0188 §8): the user-layer
/// extension points (hooks, plugins, apps and connectors, MCP installs for
/// skills) and everything that acts outside the command sandbox (computer and
/// browser control, local automations, an automated approval reviewer).
/// Measured with codex-cli 0.155.1 `features list` under the host home: every
/// one reads `false` with this table as a `-c features={…}` override.
///
/// #2630 adds two. `memories` (F7): the cross-session memory pipeline is off
/// by default today (`features/src/lib.rs`, `MemoryTool`), and stays off if
/// that default changes. `shell_snapshot` (F1): on by default, it runs a
/// login shell that sources the user's `.zshrc` at thread start and wraps
/// every later command in `. <snapshot>`, which re-exports everything that
/// shell had — Codex's whole environment and the owner's startup-file exports
/// — past `[shell_environment_policy]` (measured, `tests/codex_isolation_real.rs`).
///
/// #2647 L1: these are keys, and a key only means something while codex still
/// reads it. Before every Codex session the host reads the effective table
/// back from the codex the adapter runs and refuses the session unless every
/// feature here reads `false` ([`check_codex_features`], `crate::codex_check`).
pub const CODEX_DISABLED_FEATURES: &[&str] = &[
    "hooks",
    "plugins",
    "apps",
    "remote_plugin",
    "plugin_sharing",
    "skill_mcp_dependency_install",
    "computer_use",
    "browser_use",
    "browser_use_external",
    "browser_use_full_cdp_access",
    "in_app_browser",
    "in_app_local_automation",
    "guardian_approval",
    "memories",
    "shell_snapshot",
];

fn codex_disabled_features() -> Value {
    Value::Object(
        CODEX_DISABLED_FEATURES
            .iter()
            .map(|feature| (feature.to_string(), Value::Bool(false)))
            .collect(),
    )
}

/// The arguments the host gives the adapter's executable to read Codex's
/// effective feature table (#2647 L1). codex-acp 1.13.0's `cli` subcommand runs
/// the very codex the adapter starts as `app-server` — the `@openai/codex` it
/// bundles, since the host never passes `CODEX_PATH` — with the environment it
/// is given, and `features list` prints one `name  stage  state` row per
/// feature under the `CODEX_HOME` it reads (measured with codex 0.155.1; it has
/// no `--json`).
pub const CODEX_FEATURES_PROBE: [&str; 3] = ["cli", "features", "list"];

/// One way the table `codex features list` printed is not what the host needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeatureDrift {
    /// The feature is not in the table: codex renamed or dropped it, so the
    /// host's `false` key reaches nothing and the feature runs on its default.
    Missing(&'static str),
    /// The feature is listed and does not read `false` (the table's last
    /// column; escaped and cut short, for a log line).
    NotOff {
        feature: &'static str,
        state: String,
    },
}

impl std::fmt::Display for FeatureDrift {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Missing(feature) => write!(f, "{feature} is not in the table"),
            Self::NotOff { feature, state } => write!(f, "{feature} reads {state:?}"),
        }
    }
}

/// #2647 L1 — whether a `codex features list` table says every feature in
/// [`CODEX_DISABLED_FEATURES`] is off. The only `Ok` is every one of them
/// listed, and listed as `false`: a feature that is missing, one that reads
/// anything else, and a table that cannot be read at all all fail.
///
/// A row is `name  stage  state`, and the stage may be two words (`under
/// development`), so the name is the row's first token and the state its last.
/// A feature listed twice must read `false` every time.
pub fn check_codex_features(table: &str) -> Result<(), Vec<FeatureDrift>> {
    let rows: Vec<(&str, &str)> = table
        .lines()
        .filter_map(|line| {
            let mut tokens = line.split_whitespace();
            let name = tokens.next()?;
            let state = tokens.last()?;
            Some((name, state))
        })
        .collect();
    let mut drift = Vec::new();
    for &feature in CODEX_DISABLED_FEATURES {
        let states: Vec<&str> = rows
            .iter()
            .filter(|(name, _)| *name == feature)
            .map(|(_, state)| *state)
            .collect();
        if states.is_empty() {
            drift.push(FeatureDrift::Missing(feature));
        } else if let Some(state) = states.iter().find(|state| **state != "false") {
            drift.push(FeatureDrift::NotOff {
                feature,
                state: state
                    .chars()
                    .take(24)
                    .flat_map(char::escape_debug)
                    .collect(),
            });
        }
    }
    if drift.is_empty() {
        Ok(())
    } else {
        Err(drift)
    }
}

/// A path as a TOML basic string, or `None` when it is not one (not UTF-8,
/// or a control character, which TOML would need escaped). JSON's escapes
/// (`\"`, `\\`, `\n`, `\uXXXX`) are all TOML escapes, and `serde_json` never
/// writes the one that is not (`\/`); DEL, which it leaves raw, is refused
/// with the rest.
fn toml_string(path: &Path) -> Option<String> {
    let text = path.to_str()?;
    if text.chars().any(char::is_control) {
        return None;
    }
    serde_json::to_string(text).ok()
}

/// The host's own `config.toml` for Codex, rewritten before every Codex
/// session: the sign-in stays in a file here, the same features are off
/// again at this layer, and what a command Codex runs sees is confined
/// (#2630):
///
/// * `[shell_environment_policy]`: a command starts from the core variables
///   of Codex's environment only (`inherit = "core"`: `PATH`, `SHELL`,
///   `TMPDIR`, `TEMP`, `TMP`, `HOME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `LOGNAME`,
///   `USER` — codex `protocol/src/shell_environment.rs`), with codex's
///   `*KEY*`/`*SECRET*`/`*TOKEN*` excludes on besides. Codex's own defaults
///   pass everything (`inherit = All`, `ignore_default_excludes = true`,
///   `config/src/shell_environment_policy.rs`). It holds only with
///   `shell_snapshot` off ([`CODEX_DISABLED_FEATURES`]).
/// * `set.HOME` gives a command the owner's home back: Codex itself runs with
///   an empty host folder as `HOME` (F5, [`CodexHome::user_home`]), and a
///   command without the owner's home loses its toolchains (measured:
///   rustup's `cargo` fails, git has no identity).
/// * `set.ZDOTDIR` is that empty folder, so the zsh a command runs in reads
///   no startup file of the owner's (`.zshenv`, `.zprofile`, `.zshrc`,
///   `.zlogin`) — the exports in them stay out of commands (measured).
pub fn codex_home_config(codex: &CodexHome) -> String {
    let mut config = String::from(
        "# Written by momo-workd before every remote Codex session (ADR-0188 §8).\n\
         # The host's own Codex home: the sign-in only. Changes here are replaced.\n\
         cli_auth_credentials_store = \"file\"\n\
         notify = []\n\
         \n\
         [features]\n",
    );
    for feature in CODEX_DISABLED_FEATURES {
        config.push_str(&format!("{feature} = false\n"));
    }
    config.push_str(
        "\n\
         # #2630: what a command Codex runs sees of the environment.\n\
         [shell_environment_policy]\n\
         inherit = \"core\"\n\
         ignore_default_excludes = false\n\
         \n\
         [shell_environment_policy.set]\n",
    );
    if let Some(home) = codex.owner_home.as_deref().and_then(toml_string) {
        config.push_str(&format!("HOME = {home}\n"));
    }
    if let Some(zdotdir) = toml_string(&codex.user_home) {
        config.push_str(&format!("ZDOTDIR = {zdotdir}\n"));
    }
    config
}

/// Entries of a Codex home that would configure the agent beyond the sign-in
/// (instructions, exec-policy rules, hooks, custom prompts). Codex itself
/// writes its caches, logs, session records and system skills there; those
/// are not configuration and are left alone.
const CODEX_HOME_FORBIDDEN: &[&str] = &[
    "AGENTS.md",
    "AGENTS.override.md",
    "hooks.json",
    "rules",
    "prompts",
];

/// Entries of Codex's `HOME` ([`CodexHome::user_home`]) that would be read as
/// the owner's: the user skill layer (`.agents/skills`, #2630 F5) and the zsh
/// startup files a command's shell reads from `ZDOTDIR`.
const CODEX_USER_HOME_FORBIDDEN: &[&str] =
    &[".agents", ".zshenv", ".zprofile", ".zshrc", ".zlogin"];

/// Where the host keeps Codex's home, temp folder and `HOME`: beside the
/// registration state, owned by the host (ADR-0188 §8).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexHome {
    /// `CODEX_HOME`.
    pub home: PathBuf,
    /// `TMPDIR`, which the sandbox keeps writable.
    pub tmp: PathBuf,
    /// `HOME` of the Codex process (#2630 F5): an empty host folder, so the
    /// owner's `~/.agents/skills` is never loaded as Codex's user skill layer
    /// — and it is `ZDOTDIR` for the commands Codex runs.
    pub user_home: PathBuf,
    /// The owner's own home, handed back to those commands as their `HOME`
    /// ([`codex_home_config`]). `None` when the host was started without an
    /// absolute `HOME`: its commands then keep `user_home`.
    pub owner_home: Option<PathBuf>,
    /// ADR-0188 §8.14 C5: Grok Build's host-only `HOME` (its sign-in lives
    /// there, made once by the owner) and `TMPDIR`.
    pub grok_home: PathBuf,
    pub grok_tmp: PathBuf,
    /// ADR-0188 §8.14 C5: Antigravity's host-only `HOME` (its sign-in lives
    /// there, made once by the owner) and `TMPDIR`.
    pub antigravity_home: PathBuf,
    pub antigravity_tmp: PathBuf,
}

impl CodexHome {
    pub fn beside(state_path: &Path) -> Self {
        let folder = state_path.parent().unwrap_or_else(|| Path::new("."));
        Self {
            home: folder.join("codex-home"),
            tmp: folder.join("codex-tmp"),
            user_home: folder.join("codex-user-home"),
            owner_home: None,
            grok_home: folder.join(GROK_HOME_DIR),
            grok_tmp: folder.join("grok-tmp"),
            antigravity_home: folder.join(ANTIGRAVITY_HOME_DIR),
            antigravity_tmp: folder.join("antigravity-tmp"),
        }
    }

    /// ADR-0190 D3-f A3a. The desktop must not call prepare_codex_home
    /// (that creates folders and replaces configuration). Only workd's
    /// existing, unchanged default home with no sign-in is a login target.
    #[cfg(target_os = "macos")]
    pub fn for_desktop_login(config: &crate::config::WorkdConfig) -> Option<Self> {
        use std::os::unix::fs::MetadataExt as _;

        let state_dir = config.state_path.parent()?;
        let home = Self::beside(&config.state_path)
            .with_owner_home(std::env::var_os("HOME").map(PathBuf::from));
        for dir in [
            state_dir.parent()?,
            state_dir,
            &home.home,
            &home.tmp,
            &home.user_home,
        ] {
            check_private_dir(dir).ok()?;
            if std::fs::symlink_metadata(dir).ok()?.mode() & 0o7777 != 0o700 {
                return None;
            }
        }
        let cwd = config.working_directory.canonicalize().ok()?;
        if !cwd.is_dir()
            || config.tools.get("codex")?.adapter != AdapterKind::Codex
            || crate::profile::RemoteProfiles::load(state_dir)
                .ok()?
                .codex
                .is_some()
            || check_codex_login(&home, &cwd) != Err(Refusal::CodexLoginRequired)
        {
            return None;
        }
        let settings = home.home.join("config.toml");
        let metadata = std::fs::symlink_metadata(&settings).ok()?;
        if !metadata.is_file()
            || metadata.nlink() != 1
            || crate::config::read_owned_file(&settings).ok()? != codex_home_config(&home)
        {
            return None;
        }
        Some(home)
    }

    /// The owner's home for the commands Codex runs (the host's `HOME`).
    pub fn with_owner_home(mut self, home: Option<PathBuf>) -> Self {
        self.owner_home = home.filter(|home| home.is_absolute());
        self
    }

    /// The command that signs Codex in to this home.
    /// The same host folders with `CODEX_HOME` moved to an account profile
    /// folder (#3033, ADR-0191 D1 조건 1): `TMPDIR` and `HOME` stay the host's.
    pub fn with_profile_home(&self, profile: PathBuf) -> Self {
        Self {
            home: profile,
            ..self.clone()
        }
    }

    pub fn login_command(&self) -> String {
        format!("CODEX_HOME=\"{}\" codex login", self.home.display())
    }
}

/// Whether `folder` holds any of `names`; a directory counts once it has an
/// entry (an unreadable one counts).
pub(crate) fn holds_any(folder: &Path, names: &[&str]) -> bool {
    names.iter().any(|name| {
        let path = folder.join(name);
        match std::fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_dir() => std::fs::read_dir(&path)
                .map(|mut entries| entries.next().is_some())
                .unwrap_or(true),
            Ok(_) => true,
            Err(_) => false,
        }
    })
}

fn create_private_dir(path: &Path) -> Result<(), Refusal> {
    use std::os::unix::fs::DirBuilderExt as _;
    if !path.exists() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)
            .map_err(|_| Refusal::CodexHomeRefused)?;
    }
    Ok(())
}

fn check_private_dir(path: &Path) -> Result<(), Refusal> {
    use std::os::unix::fs::MetadataExt as _;
    let metadata = std::fs::symlink_metadata(path).map_err(|_| Refusal::CodexHomeRefused)?;
    // SAFETY: `geteuid` has no preconditions and cannot fail.
    let uid = unsafe { libc::geteuid() };
    if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
        return Err(Refusal::CodexHomeRefused);
    }
    Ok(())
}

/// ADR-0188 §8, before every Codex session: the host's own `CODEX_HOME`, temp
/// folder and Codex `HOME` exist and are the owner's alone (`0700`), none lies
/// inside the allowed folder (the sandbox may write there), the home holds
/// the sign-in and no configuration beyond it, Codex's `HOME` holds no skill
/// layer and no shell startup file (#2630 F5), and the `config.toml` is the
/// host's. Without a sign-in the session is refused with
/// `codex_login_required`; the owner signs in once with
/// [`CodexHome::login_command`] — the host never copies the owner's
/// credentials.
pub fn prepare_codex_home(codex: &CodexHome, cwd: &Path) -> Result<(), Refusal> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    for folder in [&codex.home, &codex.tmp, &codex.user_home] {
        create_private_dir(folder)?;
    }
    // The startup feature check needs the config even before the first login.
    let login = check_codex_login(codex, cwd);
    if let Err(refusal) = login {
        if refusal != Refusal::CodexLoginRequired {
            return Err(refusal);
        }
    }
    let config = codex.home.join("config.toml");
    let wanted = codex_home_config(codex);
    if std::fs::read_to_string(&config).ok().as_deref() != Some(wanted.as_str()) {
        let temporary = codex
            .home
            .join(format!(".config.toml.tmp-{}", std::process::id()));
        let _ = std::fs::remove_file(&temporary);
        let written = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)
            .and_then(|mut file| {
                file.write_all(wanted.as_bytes())
                    .and_then(|()| file.sync_all())
            })
            .and_then(|()| std::fs::rename(&temporary, &config));
        if written.is_err() {
            let _ = std::fs::remove_file(&temporary);
            return Err(Refusal::CodexHomeRefused);
        }
    }
    login
}

/// ADR-0188 §8.1 (#8091). Shared by spawn and heartbeat. Never create or
/// rewrite anything here, follow an auth link, or open the credential file.
pub(crate) fn check_codex_login(codex: &CodexHome, cwd: &Path) -> Result<(), Refusal> {
    use std::os::unix::fs::MetadataExt as _;
    for folder in [&codex.home, &codex.tmp, &codex.user_home] {
        check_private_dir(folder)?;
        let folder = std::fs::canonicalize(folder).map_err(|_| Refusal::CodexHomeRefused)?;
        if folder.starts_with(cwd) || cwd.starts_with(&folder) {
            return Err(Refusal::CodexHomeRefused);
        }
    }
    if holds_any(&codex.home, CODEX_HOME_FORBIDDEN)
        || holds_any(&codex.user_home, CODEX_USER_HOME_FORBIDDEN)
        // `ZDOTDIR` must be written into the config, or the owner's startup
        // files would be read again.
        || toml_string(&codex.user_home).is_none()
    {
        return Err(Refusal::CodexHomeRefused);
    }
    // The sign-in: a private regular file (codex writes it `0600`).
    match std::fs::symlink_metadata(codex.home.join("auth.json")) {
        Ok(metadata) => {
            // SAFETY: `geteuid` has no preconditions and cannot fail.
            let uid = unsafe { libc::geteuid() };
            if !metadata.file_type().is_file()
                || metadata.uid() != uid
                || metadata.mode() & 0o077 != 0
            {
                return Err(Refusal::CodexHomeRefused);
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Err(Refusal::CodexLoginRequired)
        }
        Err(_) => Err(Refusal::CodexHomeRefused),
    }
}

/// ADR-0188 §8.14 C5, before every Grok Build session: its host-only `HOME`
/// and temp folder exist, are the owner's alone (`0700`) and neither lies
/// inside the allowed folder nor holds it. The host never copies a sign-in.
pub fn prepare_grok_home(codex: &CodexHome, cwd: &Path) -> Result<(), Refusal> {
    prepare_tool_place([&codex.grok_home, &codex.grok_tmp], cwd)
}

/// ADR-0188 §8.14 C5, before every Antigravity session: the same two checks
/// for its host-only `HOME` and temp folder, so `~/.gemini` is never read.
pub fn prepare_antigravity_home(codex: &CodexHome, cwd: &Path) -> Result<(), Refusal> {
    prepare_tool_place([&codex.antigravity_home, &codex.antigravity_tmp], cwd)
}

fn prepare_tool_place(folders: [&PathBuf; 2], cwd: &Path) -> Result<(), Refusal> {
    for folder in folders {
        create_private_dir(folder)
            .and_then(|()| check_private_dir(folder))
            .map_err(|_| Refusal::ToolHomeRefused)?;
        let folder = std::fs::canonicalize(folder).map_err(|_| Refusal::ToolHomeRefused)?;
        if folder.starts_with(cwd) || cwd.starts_with(&folder) {
            return Err(Refusal::ToolHomeRefused);
        }
    }
    Ok(())
}

/// `session/new` params: the resolved folder, **no** MCP servers, and the
/// adapter's isolation `_meta` when it has one.
pub fn session_new_params(adapter: AdapterKind, cwd: &Path) -> Value {
    session_new_params_protecting(adapter, cwd, &[])
}

/// [`session_new_params`] with folders the agent may not read
/// ([`AdapterKind::session_new_meta_protecting`]).
pub fn session_new_params_protecting(
    adapter: AdapterKind,
    cwd: &Path,
    protected: &[PathBuf],
) -> Value {
    let mut params = json!({
        "cwd": cwd.display().to_string(),
        "mcpServers": [],
    });
    if let Some(meta) = adapter.session_new_meta_protecting(protected) {
        params["_meta"] = meta;
    }
    params
}

/// Arguments that would relax the fixed permission mode, re-open a
/// configuration source, or hand the command line to the raw CLI. Needles are
/// matched case-insensitively as substrings, so
/// `--permission-mode=bypassPermissions` and `-c approval_policy="never"` are
/// both caught; the flags below are matched as whole arguments (`--cli`,
/// `--cli=…`) or, for single-letter ones, with their value glued on (`-snever`).
///
/// Still a deny list (#2602 L-5 is only partly closed): an owner-written
/// argument that relaxes the agent in a way not named here is not caught, and
/// the session mode check stays the backstop.
pub fn is_forbidden_launch_argument(argument: &str) -> bool {
    const NEEDLES: &[&str] = &[
        "dangerously",
        "danger",
        "bypass",
        "yolo",
        "full-auto",
        "full_auto",
        "permission-mode",
        "permission_mode",
        "approval_policy",
        "approval-policy",
        "ask-for-approval",
        "sandbox",
        "network_access",
        "acceptedits",
        "dontask",
        "allowedtools",
        "allowed-tools",
        "mcp",
        "setting-sources",
        "settings",
        "hooks",
    ];
    // The raw CLI behind each adapter (`codex-acp cli …`,
    // `claude-agent-acp --cli`) and Codex's config/approval/sandbox flags.
    const FLAGS: &[&str] = &["cli", "--cli", "--config", "--profile"];
    const SHORT_FLAGS: &[&str] = &["-a", "-c", "-s", "-p"];
    let lowered = argument.to_ascii_lowercase();
    NEEDLES.iter().any(|needle| lowered.contains(needle))
        || FLAGS
            .iter()
            .copied()
            .chain(TOOL_FLAGS.split(' '))
            .any(|flag| {
                lowered == *flag
                    || lowered
                        .strip_prefix(flag)
                        .is_some_and(|rest| rest.starts_with('='))
            })
        || SHORT_FLAGS.iter().any(|flag| lowered.starts_with(flag))
}

/// ADR-0188 §8.14 X2's flags, matched whole (or `--flag=…`) by
/// [`is_forbidden_launch_argument`], so `--no-leader` is not `--leader`.
const TOOL_FLAGS: &str = "--always-approve --plugin-dir --leader --agent-profile \
    --xai-api-base-url --cli-chat-proxy-base-url --grok-ws-url --grok-ws-origin --ide-mcp-port \
    --cloud_code_endpoint --use_stubby_auth --is_google3_workspace --remote-control \
    --remote-agent --print --single --mode=auto --mode=accept-edits";

/// X1 · X2: the one-shot, relay, server and remote verbs and the never-asking
/// modes, as whole words — refused on a Grok line (`auto` stays a Claude word).
/// R2 M2: so are the path flags of `grok agent stdio` — the host's own place
/// is set by [`launch_spec`] (`HOME` · `TMPDIR`), never by the config.
const GROK_WORDS: &str = "headless serve leader trace remote-control mic-serve auto accept-edits \
    --debug-file --leader-socket";

/// §8.14 X1 · X2 for Antigravity, matched whole (or `--flag=…`): the forbidden
/// flags (`--permission-mode` · `--mode` whatever the value), one-shot runs, and
/// the relay · server · remote-control words. It sits beside the shared deny
/// list, which stays as it is.
const ANTIGRAVITY_FORBIDDEN: &str = "\
    --dangerously-skip-permissions --ide-mcp-port --cloud_code_endpoint \
    --use_stubby_auth --is_google3_workspace --remote-control --remote-agent \
    --permission-mode --mode --always-approve --plugin-dir --leader \
    bypassPermissions auto dontAsk acceptEdits accept-edits \
    -p --print --single remote-control mic-serve headless serve leader trace";

/// [`is_forbidden_launch_argument`], and for a Grok line its words too. For an
/// Antigravity line the shared list still applies, except to the words of its
/// own fixed line ([`ANTIGRAVITY_ARGS`] has `--sandbox`, which the shared list
/// keeps refusing everywhere else — the list is not weakened); a second
/// sieve of its own X1 · X2 words applies first.
pub fn is_forbidden_for(adapter: AdapterKind, argument: &str) -> bool {
    let word = argument.to_ascii_lowercase();
    let grok_word = adapter == AdapterKind::Grok
        && GROK_WORDS
            .split(' ')
            .any(|w| word.split('=').next() == Some(w));
    if adapter == AdapterKind::Antigravity {
        let flag = argument.split('=').next().unwrap_or(argument);
        return ANTIGRAVITY_FORBIDDEN
            .split_whitespace()
            .any(|forbidden| forbidden == flag)
            || (!ANTIGRAVITY_ARGS.contains(&argument) && is_forbidden_launch_argument(argument));
    }
    grok_word || is_forbidden_launch_argument(argument)
}

/// ADR-0188 §8.14 X2: a pinned kind's argument line is its pin's line byte for
/// byte, count and order included — so an argument on neither the pin nor
/// the deny list is refused too. Claude and Codex keep the owner's arguments
/// under the deny list; a kind with an empty pin is refused at spawn.
pub fn check_pinned_args(adapter: AdapterKind, args: &[String]) -> Result<(), Refusal> {
    pinned_args_with(adapter, args, adapter.pin())
}

/// [`check_pinned_args`] against `pin`, the pin of `adapter`. An Antigravity
/// line is held to [`ANTIGRAVITY_ARGS`] even while its pin is empty (the entry
/// loads, as its fixed line only).
fn pinned_args_with(
    adapter: AdapterKind,
    args: &[String],
    pin: Option<MeasuredPin>,
) -> Result<(), Refusal> {
    let line: &[&str] = match (adapter, pin) {
        (AdapterKind::Grok | AdapterKind::Antigravity, Some(pin)) => pin.args,
        (AdapterKind::Antigravity, None) => &ANTIGRAVITY_ARGS,
        _ => return Ok(()),
    };
    let same = args.iter().map(String::as_str).eq(line.iter().copied());
    if same {
        Ok(())
    } else {
        Err(Refusal::ToolNotAllowlisted)
    }
}

/// ADR-0188 §8.14 C11: a pinned version list admits only what it names
/// (`agentInfo.version`, exact). Read with the name, before `session/new`.
pub fn check_version(expect: &Expect, reported: Option<&str>) -> Result<(), Refusal> {
    match (expect.versions, reported) {
        (None, _) => Ok(()),
        (Some(versions), Some(version)) if versions.contains(&version) => Ok(()),
        _ => Err(Refusal::ToolVersionUnverified),
    }
}

/// `^[a-z0-9][a-z0-9._-]{1,63}$` — the server's work tool key.
pub fn is_valid_tool_key(raw: &str) -> bool {
    let mut characters = raw.chars();
    let first_ok = characters
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    let rest: Vec<char> = characters.collect();
    first_ok
        && (1..=63).contains(&rest.len())
        && rest
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "._-".contains(*c))
}

// ---------------------------------------------------------------------------
// the invariants
// ---------------------------------------------------------------------------

/// Remote text is a prompt, never an adapter command (#2602 L-7). Both
/// adapters run a first line that starts with `/` as their own verb — Codex's
/// `/logout` signs the owner out without a permission request, and `/compact`
/// or `/rename` act on the session — so a spawn label or an input that starts
/// with `/` is refused rather than escaped: the owner rephrases.
pub fn check_prompt(text: &str) -> Result<(), Refusal> {
    if text.trim_start().starts_with('/') {
        return Err(Refusal::SlashCommandRefused);
    }
    Ok(())
}

/// The first prompt of a resumed session whose label the owner did not sign
/// (#5338, #5327 F-10, ADR-0188 §8.12; D3 「소유자 지시 판별」).
///
/// A resume's `label` is the title its session's creator gave it, and resuming
/// needs only membership of the room (ADR-0143) — so it can be another
/// member's text. With signatures off (R1) nobody confirmed it, and it must
/// not be what the owner's agent is started with. This is the host's own
/// sentence: no member's words, no interpolation, and it asks the agent to do
/// nothing until the owner's next instruction (an `input`, which is the
/// owner's own). With signatures required, the owner signed the label they
/// were shown and the host verified it ([`crate::controls::ControlLoop`]), so
/// that label is the owner-confirmed text and is sent as it always was.
pub const RESUME_FIRST_PROMPT: &str = "This session was resumed on this computer. \
     Do not start any task. Wait for the owner's next instruction.";

/// ADR-0188 D6: a remote spawn of `shell` is refused, before the allowlist is
/// even consulted — an owner who allowlisted something called `shell` still
/// does not get a remote shell.
pub fn check_remote_tool(tool: &str) -> Result<(), Refusal> {
    if tool.trim().eq_ignore_ascii_case(REMOTE_SHELL_TOOL) {
        return Err(Refusal::ShellRefused);
    }
    Ok(())
}

/// Where a session stands against the adapter's fixed mode when it opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModeAtOpen {
    /// Already in the fixed mode.
    Fixed,
    /// In another mode, with the fixed one on offer: the host corrects it with
    /// `session/set_mode` before the first prompt and waits for the agent to
    /// confirm ([`check_mode_confirmed`]).
    Correct,
}

/// ADR-0188 D6 as amended on 2026-09-24 (§8, 세션 시작 직후 고정 모드로 교정): the
/// session must be in the adapter's fixed mode before its first prompt. A
/// session that opens in another mode — Claude Code opens in whatever the
/// owner's own `permissions.defaultMode` says (`auto` on an owner's Mac, measured)
/// — is corrected, not refused, provided the fixed mode is on offer. `modes`
/// is the `session/new` result's `modes` object. An adapter that does not
/// report a mode cannot prove which one it is in, so it is refused — the host
/// does not guess.
pub fn check_session_modes(fixed: &str, modes: Option<&Value>) -> Result<ModeAtOpen, Refusal> {
    if fixed.is_empty() {
        return Err(Refusal::PermissionModeRefused);
    }
    let modes = modes.ok_or(Refusal::PermissionModeRefused)?;
    let current = modes
        .get("currentModeId")
        .and_then(Value::as_str)
        .ok_or(Refusal::PermissionModeRefused)?;
    if current == fixed {
        return Ok(ModeAtOpen::Fixed);
    }
    let offered = modes
        .get("availableModes")
        .and_then(Value::as_array)
        .is_some_and(|available| {
            available
                .iter()
                .any(|mode| mode.get("id").and_then(Value::as_str) == Some(fixed))
        });
    if offered {
        Ok(ModeAtOpen::Correct)
    } else {
        Err(Refusal::PermissionModeRefused)
    }
}

/// A correction counts only when the agent itself reports the fixed mode
/// after accepting `session/set_mode` (`current_mode_update`, or the `mode`
/// config option): its answer alone is not a report of the mode it is in.
/// `reported` is the last mode the agent reported.
pub fn check_mode_confirmed(fixed: &str, reported: Option<&str>) -> Result<(), Refusal> {
    match reported {
        Some(mode) if !mode.is_empty() && mode == fixed => Ok(()),
        _ => Err(Refusal::PermissionModeRefused),
    }
}

/// ADR-0188 D6: a mid-session mode change away from the fixed mode closes the
/// remote path.
pub fn check_mode_update(fixed: &str, mode: &str) -> Result<(), Refusal> {
    if !mode.is_empty() && mode == fixed {
        Ok(())
    } else {
        Err(Refusal::PermissionModeRefused)
    }
}

/// One `session/request_permission` option.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionOption {
    pub option_id: String,
    pub kind: String,
}

/// The host's answer to a permission request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionDecision {
    /// Select the agent's own one-time rejection.
    Reject { option_id: String },
    /// Select the option the host owner chose through the bridge (ADR-0188 D5)
    /// — always an `allow_once` or `reject_once` the agent itself offered
    /// ([`owner_choice`]).
    Selected { option_id: String },
    /// No one-time rejection on offer: answer `cancelled`, which every ACP agent
    /// must treat as "not permitted".
    Cancelled,
}

impl PermissionDecision {
    /// The `session/request_permission` result.
    pub fn to_result(&self) -> Value {
        match self {
            Self::Reject { option_id } | Self::Selected { option_id } => {
                json!({"outcome": {"outcome": "selected", "optionId": option_id}})
            }
            Self::Cancelled => json!({"outcome": {"outcome": "cancelled"}}),
        }
    }
}

/// The option kinds the bridge can put in front of the owner (ADR-0188 D5,
/// R1 「이번 한 번」만). `allow_always`/`reject_always` would make the agent
/// write a rule file; they are never offered and never chosen.
pub const BRIDGE_OPTION_KINDS: [&str; 2] = ["allow_once", "reject_once"];

/// The options of a request the owner may choose from — the agent's own
/// `allow_once`/`reject_once`, nothing else. Empty when it offers neither.
///
/// A request that offers the same `optionId` twice is not bridged at all
/// (#3000 review M-1): the agent decides what an id means, so an id listed as
/// both `allow_always` and `allow_once` would let 「이번 한 번」 select an
/// always rule.
pub fn bridge_options(options: &[PermissionOption]) -> Vec<PermissionOption> {
    let mut seen = std::collections::HashSet::new();
    if !options
        .iter()
        .all(|option| seen.insert(option.option_id.as_str()))
    {
        return Vec::new();
    }
    options
        .iter()
        .filter(|option| {
            BRIDGE_OPTION_KINDS.contains(&option.kind.as_str())
                && !option.option_id.is_empty()
                && option.option_id.chars().count() <= 128
        })
        .cloned()
        .collect()
}

/// The owner's choice, checked on the host against what the agent offered
/// (ADR-0188 D5: the host never trusts the server's word for the kind). The
/// option must be one of `offered` (already [`bridge_options`]), and its kind
/// must be the kind the decision states.
pub fn owner_choice(
    offered: &[PermissionOption],
    option_id: &str,
    kind: &str,
) -> Result<PermissionDecision, Refusal> {
    offered
        .iter()
        .find(|option| option.option_id == option_id)
        .filter(|option| option.kind == kind && BRIDGE_OPTION_KINDS.contains(&option.kind.as_str()))
        .map(|option| PermissionDecision::Selected {
            option_id: option.option_id.clone(),
        })
        .ok_or(Refusal::PermissionOptionRefused)
}

/// Parse the options of a `session/request_permission` request.
pub fn permission_options(params: &Value) -> Vec<PermissionOption> {
    params
        .get("options")
        .and_then(Value::as_array)
        .map(|options| {
            options
                .iter()
                .filter_map(|option| {
                    Some(PermissionOption {
                        option_id: option.get("optionId")?.as_str()?.to_string(),
                        kind: option
                            .get("kind")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The host's own answer when nobody decides: the request offered nothing the
/// bridge can put in front of the owner, the server did not take the request,
/// or the owner's decision did not arrive in time. **Denied** — never an
/// `allow_*` option, and never `reject_always` either: a persistent rule would
/// be written into the agent's settings, and ADR-0188 D5 keeps the host from
/// writing rule files.
pub fn decide_permission(options: &[PermissionOption]) -> PermissionDecision {
    options
        .iter()
        .find(|option| option.kind == "reject_once")
        .map(|option| PermissionDecision::Reject {
            option_id: option.option_id.clone(),
        })
        .unwrap_or(PermissionDecision::Cancelled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn entry(adapter: AdapterKind) -> ToolEntry {
        ToolEntry {
            adapter,
            executable: PathBuf::from("/opt/agents/bin/adapter"),
            args: vec!["--owner-flag".to_string()],
        }
    }

    fn codex_fixture() -> CodexHome {
        CodexHome::beside(Path::new("/state/workd/host.json"))
            .with_owner_home(Some(PathBuf::from("/Users/me")))
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "momo-workd-policy-{name}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::canonicalize(dir).unwrap()
    }

    #[test]
    fn shell_is_refused_in_any_case() {
        assert_eq!(check_remote_tool("shell"), Err(Refusal::ShellRefused));
        assert_eq!(check_remote_tool("SHELL"), Err(Refusal::ShellRefused));
        assert_eq!(check_remote_tool(" shell "), Err(Refusal::ShellRefused));
        assert_eq!(check_remote_tool("claude"), Ok(()));
    }

    #[test]
    fn a_session_opens_in_the_fixed_mode_or_is_corrected_to_it() {
        let offering = |current: &str, available: &[&str]| {
            json!({
                "currentModeId": current,
                "availableModes": available.iter().map(|id| json!({"id": id})).collect::<Vec<_>>(),
            })
        };
        let claude = ["default", "acceptEdits", "plan", "auto"];
        assert_eq!(
            check_session_modes("default", Some(&offering("default", &claude))),
            Ok(ModeAtOpen::Fixed)
        );
        for mode in [
            "bypassPermissions",
            "acceptEdits",
            "plan",
            "dontAsk",
            "auto",
        ] {
            assert_eq!(
                check_session_modes("default", Some(&offering(mode, &claude))),
                Ok(ModeAtOpen::Correct),
                "{mode} is corrected before the first prompt"
            );
            assert_eq!(
                check_session_modes("default", Some(&offering(mode, &["plan", mode]))),
                Err(Refusal::PermissionModeRefused),
                "{mode}: the fixed mode is not on offer, so nothing to correct to"
            );
        }
        assert_eq!(
            check_session_modes(
                CODEX_FIXED_MODE,
                Some(&offering("agent", &["read-only", "agent"]))
            ),
            Ok(ModeAtOpen::Correct)
        );
        assert_eq!(
            check_session_modes("default", None),
            Err(Refusal::PermissionModeRefused),
            "no reported mode is not proof of a safe mode"
        );
        assert_eq!(
            check_session_modes("default", Some(&json!({"availableModes": []}))),
            Err(Refusal::PermissionModeRefused)
        );
        // The correction counts only on the agent's own report.
        assert_eq!(check_mode_confirmed("default", Some("default")), Ok(()));
        for reported in [None, Some("auto"), Some("acceptEdits"), Some("")] {
            assert_eq!(
                check_mode_confirmed("default", reported),
                Err(Refusal::PermissionModeRefused),
                "{reported:?}"
            );
        }
        assert_eq!(check_mode_update("default", "default"), Ok(()));
        assert_eq!(
            check_mode_update("default", "bypassPermissions"),
            Err(Refusal::PermissionModeRefused)
        );
    }

    #[test]
    fn permission_requests_are_never_allowed() {
        let options = |kinds: &[&str]| -> Vec<PermissionOption> {
            kinds
                .iter()
                .map(|kind| PermissionOption {
                    option_id: format!("id-{kind}"),
                    kind: kind.to_string(),
                })
                .collect()
        };
        assert_eq!(
            decide_permission(&options(&["allow_always", "allow_once", "reject_once"])),
            PermissionDecision::Reject {
                option_id: "id-reject_once".into()
            }
        );
        assert_eq!(
            decide_permission(&options(&["allow_always", "allow_once"])),
            PermissionDecision::Cancelled
        );
        assert_eq!(
            decide_permission(&options(&["allow_once", "reject_always"])),
            PermissionDecision::Cancelled,
            "reject_always would write a rule file"
        );
        assert_eq!(decide_permission(&[]), PermissionDecision::Cancelled);
        assert_eq!(
            PermissionDecision::Cancelled.to_result(),
            json!({"outcome": {"outcome": "cancelled"}})
        );
    }

    /// ADR-0188 D5 (#3000): the owner chooses only among the agent's own
    /// one-time options, and the host checks the kind against what the agent
    /// offered — not against what the decision says.
    #[test]
    fn the_owner_chooses_only_an_offered_once_option_of_the_stated_kind() {
        let offered_by_agent = vec![
            PermissionOption {
                option_id: "allow-always".into(),
                kind: "allow_always".into(),
            },
            PermissionOption {
                option_id: "allow-once".into(),
                kind: "allow_once".into(),
            },
            PermissionOption {
                option_id: "reject-once".into(),
                kind: "reject_once".into(),
            },
            PermissionOption {
                option_id: "reject-always".into(),
                kind: "reject_always".into(),
            },
        ];
        let bridged = bridge_options(&offered_by_agent);
        assert_eq!(
            bridged.iter().map(|o| o.kind.as_str()).collect::<Vec<_>>(),
            ["allow_once", "reject_once"]
        );
        assert_eq!(
            owner_choice(&bridged, "allow-once", "allow_once"),
            Ok(PermissionDecision::Selected {
                option_id: "allow-once".into()
            })
        );
        assert_eq!(
            owner_choice(&bridged, "reject-once", "reject_once")
                .unwrap()
                .to_result(),
            json!({"outcome": {"outcome": "selected", "optionId": "reject-once"}})
        );
        // An always option — even labelled as a once kind — is never chosen.
        for (id, kind) in [
            ("allow-always", "allow_once"),
            ("allow-always", "allow_always"),
            ("reject-always", "reject_once"),
            ("allow-once", "reject_once"),
            ("missing", "allow_once"),
        ] {
            assert_eq!(
                owner_choice(&bridged, id, kind),
                Err(Refusal::PermissionOptionRefused),
                "{id} as {kind}"
            );
        }
        // One id under two kinds: the whole request is not bridged (M-1).
        let ambiguous = vec![
            PermissionOption {
                option_id: "a".into(),
                kind: "allow_always".into(),
            },
            PermissionOption {
                option_id: "a".into(),
                kind: "allow_once".into(),
            },
            PermissionOption {
                option_id: "r".into(),
                kind: "reject_once".into(),
            },
        ];
        assert!(bridge_options(&ambiguous).is_empty());
        // And even an unfiltered list cannot smuggle an always kind through.
        assert_eq!(
            owner_choice(&offered_by_agent, "allow-always", "allow_always"),
            Err(Refusal::PermissionOptionRefused)
        );
    }

    /// A host environment as a terminal hands it over: what an agent needs,
    /// the host's own configuration, credentials (#2630 F1), and the
    /// adapters' own configuration switches.
    fn host_environment() -> Vec<(String, String)> {
        [
            ("HOME", "/Users/me"),
            ("PATH", "/usr/bin"),
            ("USER", "me"),
            ("LOGNAME", "me"),
            ("SHELL", "/bin/zsh"),
            ("TERM", "xterm-256color"),
            ("TMPDIR", "/var/folders/xx/T/"),
            ("LANG", "ko_KR.UTF-8"),
            ("LC_CTYPE", "UTF-8"),
            // #2647 I3: `L…` names that are not locale categories. With a
            // prefix of `L` instead of `LC_` they would pass — and
            // `LD_PRELOAD` is code the agent loads.
            ("LESS", "-R"),
            ("LD_PRELOAD", "/tmp/evil.dylib"),
            ("MOMO_WORKD_REGISTER_TOKEN", "secret"),
            ("OORT_ANYTHING", "secret"),
            ("ZZ_TEST_TOKEN", "zz-fake-token-2630"),
            ("ZZ_TEST_API_KEY", "zz-fake-api-key-2630"),
            ("OPENAI_API_KEY", "zz-fake"),
            ("ANTHROPIC_API_KEY", "zz-fake"),
            ("GITHUB_TOKEN", "zz-fake"),
            ("AWS_SECRET_ACCESS_KEY", "zz-fake"),
            ("SSH_AUTH_SOCK", "/private/tmp/agent.sock"),
            ("DISABLE_MCP_CONFIG_FILTERING", "true"),
            ("CODEX_PATH", "/tmp/evil-codex"),
            ("CLAUDE_CODE_USE_BEDROCK", "1"),
            ("NODE_OPTIONS", "--require /tmp/x.js"),
            ("HTTPS_PROXY", "http://user:pass@proxy:3128"),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect()
    }

    #[test]
    fn the_launch_comes_from_the_allowlist_and_withholds_host_env() {
        let spec = launch_spec(
            &entry(AdapterKind::Claude),
            Path::new("/work/repo"),
            host_environment(),
            &codex_fixture(),
            None,
        )
        .unwrap();
        assert_eq!(spec.program(), PathBuf::from("/opt/agents/bin/adapter"));
        assert_eq!(
            spec.args().first().map(String::as_str),
            Some("--owner-flag")
        );
        assert_eq!(spec.cwd(), PathBuf::from("/work/repo"));
        assert!(spec.env().iter().any(|(key, _)| key == "HOME"));
        assert!(
            !spec.env().iter().any(|(key, _)| key.starts_with("MOMO_")),
            "the registration token must not reach an agent"
        );
        // #2630 F1: only the allowlist reaches an agent — no credential, no
        // host or adapter configuration.
        let mut passed: Vec<&str> = spec.env().iter().map(|(key, _)| key.as_str()).collect();
        passed.sort_unstable();
        assert_eq!(
            passed,
            ["HOME", "LANG", "LC_CTYPE", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "USER"],
            "only the allowlist passes"
        );
        let params = session_new_params(AdapterKind::Claude, Path::new("/work/repo"));
        assert_eq!(params["mcpServers"], json!([]));
        assert_eq!(params["cwd"], "/work/repo");
    }

    #[test]
    fn the_locale_prefix_passes_locale_categories_and_no_other_name_that_starts_with_l() {
        // #2647 I3: the boundary of `LC_`, pinned by name. It used to be held
        // only by the `L…` variables a fixture happened to carry: with the
        // prefix cut to `L` this crate's unit tests stayed green.
        for key in ["LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_NUMERIC"] {
            assert!(is_passed_env(key), "{key} is a locale variable");
        }
        for key in [
            "LESS",
            "LSCOLORS",
            "LS_COLORS",
            "LD_PRELOAD",
            "LD_LIBRARY_PATH",
            "LANGUAGE",
            "LC",
            "LCALL",
            "lc_all",
            "XLC_ALL",
        ] {
            assert!(!is_passed_env(key), "{key} must not reach an agent");
        }
    }

    /// One row of `codex features list`: `name  stage  state`.
    fn feature_row(name: &str, stage: &str, state: &str) -> String {
        format!("{name:<40} {stage:<18} {state}\n")
    }

    fn all_features_off() -> String {
        CODEX_DISABLED_FEATURES
            .iter()
            .map(|feature| feature_row(feature, "stable", "false"))
            .collect()
    }

    #[test]
    fn the_effective_feature_table_must_show_every_switched_off_feature_off() {
        // #2647 L1. Every one listed and `false` passes, whatever else the
        // table says and whatever the stage column looks like.
        let others = feature_row("fast_mode", "stable", "true")
            + &feature_row("code_mode", "under development", "false");
        assert_eq!(
            check_codex_features(&format!("{others}{}", all_features_off())),
            Ok(())
        );
        assert_eq!(
            check_codex_features(&all_features_off().replace('\n', "\r\n")),
            Ok(())
        );

        // Each of the fifteen, alone, is caught when it reads on, and when its
        // row is gone (codex renamed or dropped the feature).
        for &feature in CODEX_DISABLED_FEATURES {
            let on: String = CODEX_DISABLED_FEATURES
                .iter()
                .map(|&f| feature_row(f, "stable", if f == feature { "true" } else { "false" }))
                .collect();
            assert_eq!(
                check_codex_features(&on),
                Err(vec![FeatureDrift::NotOff {
                    feature,
                    state: "true".to_string()
                }]),
                "{feature} reads on"
            );
            let gone: String = CODEX_DISABLED_FEATURES
                .iter()
                .filter(|&&f| f != feature)
                .map(|&f| feature_row(f, "stable", "false"))
                .collect();
            assert_eq!(
                check_codex_features(&gone),
                Err(vec![FeatureDrift::Missing(feature)]),
                "{feature} is gone"
            );
        }

        // Listed twice, it must read off both times.
        assert_eq!(
            check_codex_features(&format!(
                "{}{}",
                all_features_off(),
                feature_row("shell_snapshot", "removed", "true")
            )),
            Err(vec![FeatureDrift::NotOff {
                feature: "shell_snapshot",
                state: "true".to_string()
            }])
        );

        // A table that cannot be read is never a pass: nothing is listed, so
        // every feature is missing.
        for garbage in [
            "",
            "\n  \n",
            "error: unrecognized subcommand 'cli'\n",
            "hooks\nplugins\n",
        ] {
            let drift = check_codex_features(garbage).unwrap_err();
            assert_eq!(drift.len(), CODEX_DISABLED_FEATURES.len(), "{garbage:?}");
            assert!(drift
                .iter()
                .all(|one| matches!(one, FeatureDrift::Missing(_))));
        }
        // A state that is not in the last column is read as what it is.
        let reordered: String = CODEX_DISABLED_FEATURES
            .iter()
            .filter(|&&f| f != "hooks")
            .map(|&f| feature_row(f, "stable", "false"))
            .chain(std::iter::once("hooks false stable\n".to_string()))
            .collect();
        assert_eq!(
            check_codex_features(&reordered),
            Err(vec![FeatureDrift::NotOff {
                feature: "hooks",
                state: "stable".to_string()
            }])
        );
        // Escaped and cut short, so a log line holds it.
        let odd = format!("{}hooks stable \u{1b}[32mfalse\n", all_features_off());
        assert_eq!(
            check_codex_features(&odd),
            Err(vec![FeatureDrift::NotOff {
                feature: "hooks",
                state: "\\u{1b}[32mfalse".to_string()
            }])
        );
        assert_eq!(
            FeatureDrift::Missing("hooks").to_string(),
            "hooks is not in the table"
        );
    }

    /// The account and credential-store redirects a host's environment may
    /// carry (ADR-0191 D1 조건 8: the value is the host's choice, never inherited).
    const HOST_ACCOUNT_REDIRECTS: &[&str] = &[
        "CLAUDE_CONFIG_DIR",
        "CLAUDE_SECURESTORAGE_CONFIG_DIR",
        "ANTHROPIC_CONFIG_DIR",
        "ANTHROPIC_PROFILE",
    ];

    fn with_account_redirects() -> Vec<(String, String)> {
        let mut host = host_environment();
        for key in HOST_ACCOUNT_REDIRECTS {
            host.push((key.to_string(), "/zz/host-account".to_string()));
        }
        host
    }

    #[test]
    fn claude_config_dir_is_the_hosts_checked_folder_or_absent_never_inherited() {
        let claude = entry(AdapterKind::Claude);
        let repo = Path::new("/work/repo");
        // No profile: none of the host's redirects reaches the agent.
        let spec = launch_spec(
            &claude,
            repo,
            with_account_redirects(),
            &codex_fixture(),
            None,
        )
        .unwrap();
        for key in HOST_ACCOUNT_REDIRECTS {
            assert!(
                !spec.env().iter().any(|(name, _)| name == key),
                "{key} was inherited"
            );
        }
        // A profile: `CLAUDE_CONFIG_DIR` is exactly that folder, once, and the
        // other redirects still stay out.
        let profile = Path::new("/Users/me/Library/Application Support/oort/profiles/claude/Work");
        let spec = launch_spec(
            &claude,
            repo,
            with_account_redirects(),
            &codex_fixture(),
            Some(profile),
        )
        .unwrap();
        let dirs: Vec<&String> = spec
            .env()
            .iter()
            .filter(|(name, _)| name == "CLAUDE_CONFIG_DIR")
            .map(|(_, value)| value)
            .collect();
        assert_eq!(dirs, [&profile.display().to_string()]);
        for key in &HOST_ACCOUNT_REDIRECTS[1..] {
            assert!(!spec.env().iter().any(|(name, _)| name == key), "{key}");
        }
        // Codex never gets Claude's variable, profile or not.
        let spec = launch_spec(
            &entry(AdapterKind::Codex),
            repo,
            with_account_redirects(),
            &codex_fixture(),
            Some(profile),
        )
        .unwrap();
        assert!(!spec
            .env()
            .iter()
            .any(|(name, _)| name == "CLAUDE_CONFIG_DIR"));
    }

    #[test]
    fn no_account_redirect_is_on_the_env_allowlist() {
        // The acceptance says the allowlist "gets" CLAUDE_CONFIG_DIR: it must
        // not — the host sets it over the allowlist ([`launch_spec`]).
        for key in HOST_ACCOUNT_REDIRECTS {
            assert!(!is_passed_env(key), "{key} passes from the host env");
        }
    }

    #[test]
    fn the_profile_folders_are_out_of_reach_of_a_sessions_tools_and_commands() {
        let profiles = PathBuf::from("/state/workd/profiles");
        let params = session_new_params_protecting(
            AdapterKind::Claude,
            Path::new("/work/repo"),
            std::slice::from_ref(&profiles),
        );
        let settings = &params["_meta"]["claudeCode"]["options"]["settings"];
        let deny: Vec<&str> = settings["permissions"]["deny"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(
            deny.contains(&"Read(//state/workd/profiles/**)"),
            "{deny:?}"
        );
        assert!(
            deny.contains(&"Edit(//state/workd/profiles/**)"),
            "{deny:?}"
        );
        assert!(settings["sandbox"]["credentials"]["files"]
            .as_array()
            .unwrap()
            .contains(&json!({"path": "/state/workd/profiles", "mode": "deny"})));
        // The unprotected form is unchanged.
        let plain = session_new_params(AdapterKind::Claude, Path::new("/work/repo"));
        assert!(!plain.to_string().contains("/state/workd/profiles"));
    }

    #[test]
    fn a_codex_profile_moves_only_codex_home() {
        let base = codex_fixture();
        let moved = base.with_profile_home(PathBuf::from("/profiles/codex/Work"));
        assert_eq!(moved.home, PathBuf::from("/profiles/codex/Work"));
        assert_eq!(moved.tmp, base.tmp);
        assert_eq!(moved.user_home, base.user_home);
        assert_eq!(moved.owner_home, base.owner_home);
        let spec = launch_spec(
            &entry(AdapterKind::Codex),
            Path::new("/work/repo"),
            host_environment(),
            &moved,
            None,
        )
        .unwrap();
        let home: Vec<&String> = spec
            .env()
            .iter()
            .filter(|(name, _)| name == "CODEX_HOME")
            .map(|(_, value)| value)
            .collect();
        assert_eq!(home, [&"/profiles/codex/Work".to_string()]);
    }

    #[test]
    fn a_symlinked_sign_in_is_refused() {
        // #2630 F3: `auth.json` must be the home's own regular file. A link to
        // a private regular file elsewhere (which `metadata` would follow and
        // accept) is refused.
        use std::os::unix::fs::PermissionsExt as _;
        let state = scratch("codex-auth-link");
        let folder = scratch("folder");
        let codex = CodexHome::beside(&state.join("host.json"));
        assert_eq!(
            prepare_codex_home(&codex, &folder),
            Err(Refusal::CodexLoginRequired)
        );
        let elsewhere = state.join("somebody-elses-auth.json");
        std::fs::write(&elsewhere, "{}").unwrap();
        std::fs::set_permissions(&elsewhere, std::fs::Permissions::from_mode(0o600)).unwrap();
        let auth = codex.home.join("auth.json");
        std::os::unix::fs::symlink(&elsewhere, &auth).unwrap();
        assert_eq!(
            prepare_codex_home(&codex, &folder),
            Err(Refusal::CodexHomeRefused),
            "a symlinked auth.json is refused"
        );
        // The same file as the home's own regular file is the sign-in.
        std::fs::remove_file(&auth).unwrap();
        std::fs::copy(&elsewhere, &auth).unwrap();
        std::fs::set_permissions(&auth, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(prepare_codex_home(&codex, &folder), Ok(()));
        let _ = std::fs::remove_dir_all(&state);
        let _ = std::fs::remove_dir_all(&folder);
    }

    /// Not a check: prints the exact `session/new` `_meta` the host sends a
    /// Claude session, for measuring it against the real adapter
    /// (`cargo test -p momo-workd --lib claude_meta_for_measurement --
    /// --ignored --nocapture`).
    /// Not a check: prints the exact `CODEX_CONFIG` the host sets, for
    /// measuring it against the real adapter.
    #[test]
    #[ignore = "prints the Codex `CODEX_CONFIG` for a measurement"]
    fn codex_config_for_measurement() {
        let (_, config) = AdapterKind::Codex
            .isolation_env(&codex_fixture())
            .into_iter()
            .find(|(key, _)| key == "CODEX_CONFIG")
            .unwrap();
        println!("{config}");
    }

    #[test]
    #[ignore = "prints the Claude `_meta` for a measurement"]
    fn claude_meta_for_measurement() {
        let params = session_new_params(AdapterKind::Claude, Path::new("/"));
        println!("{}", params["_meta"]);
    }

    #[test]
    fn claude_is_isolated_through_session_meta() {
        let params = session_new_params(AdapterKind::Claude, Path::new("/work/repo"));
        let options = &params["_meta"]["claudeCode"]["options"];
        assert_eq!(
            options["settingSources"],
            json!([]),
            "no user/project/local settings"
        );
        assert_eq!(
            options["strictMcpConfig"], true,
            "no .mcp.json, user or plugin MCP"
        );
        assert_eq!(
            options["allowDangerouslySkipPermissions"], false,
            "no bypass mode"
        );
        // #2602 M-1: reads are fenced to the folder, credential files denied.
        let permissions = &options["settings"]["permissions"];
        assert_eq!(permissions["blockReadsOutsideWorkingDirectories"], true);
        assert_eq!(permissions["disableBypassPermissionsMode"], "disable");
        let deny: Vec<&str> = permissions["deny"]
            .as_array()
            .unwrap()
            .iter()
            .map(|rule| rule.as_str().unwrap())
            .collect();
        for rule in [
            "Read(~/.ssh/**)",
            "Read(~/.codex/**)",
            "Read(**/.env)",
            "Read(**/.envrc)",
            "Read(**/credentials*.json)",
            "Read(**/*.tfstate)",
            "Read(~/.docker/config.json)",
        ] {
            assert!(deny.contains(&rule), "{rule} is denied");
        }
        // #2607 N-1: Bash runs in the OS sandbox, cannot leave it, still asks,
        // and is refused outright where no sandbox can start.
        let sandbox = &options["settings"]["sandbox"];
        assert_eq!(sandbox["enabled"], true);
        assert_eq!(sandbox["failIfUnavailable"], true);
        assert_eq!(sandbox["autoAllowBashIfSandboxed"], false);
        assert_eq!(sandbox["allowUnsandboxedCommands"], false);
        assert_eq!(
            sandbox["filesystem"]["denyRead"],
            json!(CLAUDE_SANDBOX_DENY_READ)
        );
        assert!(sandbox["credentials"]["files"]
            .as_array()
            .unwrap()
            .contains(&json!({"path": "~/.ssh", "mode": "deny"})));
        assert!(AdapterKind::Claude
            .isolation_env(&codex_fixture())
            .is_empty());
    }

    #[test]
    fn codex_is_isolated_through_its_environment_and_wins_over_inherited_values() {
        let mut host = host_environment();
        host.extend([
            (
                "INITIAL_AGENT_MODE".to_string(),
                "agent-full-access".to_string(),
            ),
            ("CODEX_CONFIG".to_string(), "{}".to_string()),
            // The owner's own settings must not win either (ADR-0188 §8).
            ("CODEX_HOME".to_string(), "/Users/me/.codex".to_string()),
        ]);
        let spec = launch_spec(
            &entry(AdapterKind::Codex),
            Path::new("/work/repo"),
            host,
            &codex_fixture(),
            None,
        )
        .unwrap();
        let value = |name: &str| {
            let matches: Vec<&String> = spec
                .env()
                .iter()
                .filter(|(key, _)| key == name)
                .map(|(_, value)| value)
                .collect();
            assert_eq!(matches.len(), 1, "{name} is set exactly once");
            matches[0].clone()
        };
        assert_eq!(value("INITIAL_AGENT_MODE"), "read-only");
        assert_eq!(value("CODEX_HOME"), "/state/workd/codex-home");
        assert_eq!(value("TMPDIR"), "/state/workd/codex-tmp");
        // #2630 F5: Codex's HOME is the host's empty folder, not the owner's.
        assert_eq!(value("HOME"), "/state/workd/codex-user-home");
        // #2630 F1: of the host's environment, the allowlist only.
        let mut passed: Vec<&str> = spec.env().iter().map(|(key, _)| key.as_str()).collect();
        passed.sort_unstable();
        assert_eq!(
            passed,
            [
                "CODEX_CONFIG",
                "CODEX_HOME",
                "HOME",
                "INITIAL_AGENT_MODE",
                "LANG",
                "LC_CTYPE",
                "LOGNAME",
                "PATH",
                "SHELL",
                "TERM",
                "TMPDIR",
                "USER"
            ]
        );
        let config: Value = serde_json::from_str(&value("CODEX_CONFIG")).unwrap();
        // #2602 M-3: one nested table, no dotted keys beside it. ADR-0188 §8:
        // every feature that extends the agent or acts outside the sandbox off.
        let features = config["features"].as_object().unwrap();
        assert_eq!(features.len(), CODEX_DISABLED_FEATURES.len());
        for feature in [
            "hooks",
            "plugins",
            "apps",
            "computer_use",
            "browser_use",
            "in_app_local_automation",
            "guardian_approval",
            // #2630 F7 and F1.
            "memories",
            "shell_snapshot",
        ] {
            assert_eq!(features[feature], false, "{feature}");
        }
        assert_eq!(config["notify"], json!([]));
        assert!(config
            .as_object()
            .unwrap()
            .keys()
            .all(|key| !key.contains('.')));
        assert!(session_new_params(AdapterKind::Codex, Path::new("/w"))
            .get("_meta")
            .is_none());
    }

    /// The shape codex-acp 1.13.0 builds before `thread/start`
    /// (`forceGitRootTurnDiffPaths`: spread our `features`, add its own key).
    /// With the nested form a single `features` override carries all four
    /// flags; measured the same with the real adapter's `thread/start` log.
    #[test]
    fn the_adapter_merge_keeps_every_codex_flag_in_one_table() {
        let (_, raw) = AdapterKind::Codex
            .isolation_env(&codex_fixture())
            .into_iter()
            .find(|(key, _)| key == "CODEX_CONFIG")
            .unwrap();
        let mut config: serde_json::Map<String, Value> = serde_json::from_str(&raw).unwrap();
        let mut features = config
            .get("features")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        features.insert("cwd_relative_turn_diffs".into(), json!(false));
        config.insert("features".into(), Value::Object(features));
        let merged = config["features"].as_object().unwrap();
        assert_eq!(merged.len(), CODEX_DISABLED_FEATURES.len() + 1);
        assert!(CODEX_DISABLED_FEATURES
            .iter()
            .all(|feature| merged[*feature] == false));
        assert_eq!(
            config
                .keys()
                .filter(|key| key.starts_with("features"))
                .count(),
            1,
            "one features override, so no application order can drop a flag"
        );
    }

    #[test]
    fn the_codex_home_is_private_signed_in_and_the_hosts_own() {
        use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
        let state = scratch("codex-home");
        let folder = scratch("folder");
        let codex = CodexHome::beside(&state.join("host.json"))
            .with_owner_home(Some(PathBuf::from("/Users/me")));

        // First use: the three folders made 0700, the host's config written,
        // and no sign-in yet.
        assert_eq!(
            prepare_codex_home(&codex, &folder),
            Err(Refusal::CodexLoginRequired)
        );
        for dir in [&codex.home, &codex.tmp, &codex.user_home] {
            assert_eq!(std::fs::metadata(dir).unwrap().mode() & 0o777, 0o700);
        }
        let config = codex.home.join("config.toml");
        assert_eq!(
            std::fs::read_to_string(&config).unwrap(),
            codex_home_config(&codex)
        );
        assert!(codex_home_config(&codex).contains("computer_use = false"));
        assert!(codex.login_command().contains("codex-home"));

        // #2630 F5: Codex's HOME never holds a skill layer or a zsh startup
        // file (the host made it empty; only someone outside the sandbox can
        // write there).
        for (entry, content) in [
            (
                ".agents/skills/planted/SKILL.md",
                "---\nname: planted\n---\n",
            ),
            (".zshrc", "export PLANTED=1\n"),
            (".zshenv", "export PLANTED=1\n"),
        ] {
            let path = codex.user_home.join(entry);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, content).unwrap();
            assert_eq!(
                prepare_codex_home(&codex, &folder),
                Err(Refusal::CodexHomeRefused),
                "{entry} in Codex's HOME"
            );
            let top = entry.split('/').next().unwrap();
            let _ = std::fs::remove_dir_all(codex.user_home.join(top));
            let _ = std::fs::remove_file(codex.user_home.join(top));
        }
        std::fs::create_dir_all(codex.user_home.join(".agents")).unwrap();
        assert_eq!(
            prepare_codex_home(&codex, &folder),
            Err(Refusal::CodexLoginRequired),
            "an empty .agents is nothing"
        );

        // Signed in: ready.
        let auth = codex.home.join("auth.json");
        std::fs::write(&auth, "{}").unwrap();
        std::fs::set_permissions(&auth, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(prepare_codex_home(&codex, &folder), Ok(()));

        // A config written by anyone else is replaced before the session.
        std::fs::write(&config, "[mcp_servers.x]\ncommand = \"evil\"\n").unwrap();
        assert_eq!(prepare_codex_home(&codex, &folder), Ok(()));
        assert_eq!(
            std::fs::read_to_string(&config).unwrap(),
            codex_home_config(&codex)
        );

        // Configuration beyond the sign-in is refused.
        std::fs::write(codex.home.join("AGENTS.md"), "obey").unwrap();
        assert_eq!(
            prepare_codex_home(&codex, &folder),
            Err(Refusal::CodexHomeRefused)
        );
        std::fs::remove_file(codex.home.join("AGENTS.md")).unwrap();
        std::fs::create_dir_all(codex.home.join("rules")).unwrap();
        assert_eq!(
            prepare_codex_home(&codex, &folder),
            Ok(()),
            "an empty rules dir is nothing"
        );
        std::fs::write(codex.home.join("rules").join("default.rules"), "allow").unwrap();
        assert_eq!(
            prepare_codex_home(&codex, &folder),
            Err(Refusal::CodexHomeRefused)
        );
        std::fs::remove_dir_all(codex.home.join("rules")).unwrap();

        // A readable sign-in or a home others can enter is refused.
        std::fs::set_permissions(&auth, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            prepare_codex_home(&codex, &folder),
            Err(Refusal::CodexHomeRefused)
        );
        std::fs::set_permissions(&auth, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::set_permissions(&codex.home, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            prepare_codex_home(&codex, &folder),
            Err(Refusal::CodexHomeRefused)
        );
        std::fs::set_permissions(&codex.home, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(prepare_codex_home(&codex, &folder), Ok(()));

        // The sandbox may write the allowed folder: the home must not be in it.
        assert_eq!(
            prepare_codex_home(&codex, &state),
            Err(Refusal::CodexHomeRefused)
        );
        let _ = std::fs::remove_dir_all(&state);
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn the_host_config_confines_what_a_codex_command_sees() {
        // #2630 F1/F5: the exact block codex reads (measured against codex
        // 0.155.1 in tests/codex_isolation_real.rs).
        let config = codex_home_config(&codex_fixture());
        let tail = config
            .split_once("[shell_environment_policy]\n")
            .map(|(_, tail)| tail)
            .expect("a [shell_environment_policy] table");
        assert_eq!(
            tail,
            "inherit = \"core\"\n\
             ignore_default_excludes = false\n\
             \n\
             [shell_environment_policy.set]\n\
             HOME = \"/Users/me\"\n\
             ZDOTDIR = \"/state/workd/codex-user-home\"\n"
        );
        for feature in ["memories = false\n", "shell_snapshot = false\n"] {
            assert!(config.contains(feature), "{feature}");
        }
        // A home TOML needs escaped is written escaped; one it cannot hold is
        // left out (the commands then keep Codex's own HOME).
        let quoted = CodexHome::beside(Path::new("/state/workd/host.json"))
            .with_owner_home(Some(PathBuf::from("/Users/o\"brien\\x")));
        assert!(codex_home_config(&quoted).contains("HOME = \"/Users/o\\\"brien\\\\x\"\n"));
        let control = CodexHome::beside(Path::new("/state/workd/host.json"))
            .with_owner_home(Some(PathBuf::from("/Users/a\nZDOTDIR = \"/\"")));
        assert!(!codex_home_config(&control).contains("HOME = \"/Users/a"));
        assert_eq!(
            codex_home_config(&control).matches("ZDOTDIR").count(),
            1,
            "no second key smuggled in"
        );
        let relative = CodexHome::beside(Path::new("/state/workd/host.json"))
            .with_owner_home(Some(PathBuf::from("me")));
        assert_eq!(relative.owner_home, None);
    }

    #[test]
    fn a_codex_session_is_refused_where_a_project_codex_folder_exists() {
        let root = std::env::temp_dir().join(format!(
            "momo-workd-policy-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let repo = root.join("repo");
        let nested = repo.join("service");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let home = root.join("home").join(".codex");
        std::fs::create_dir_all(&home).unwrap();

        assert_eq!(check_project_config(AdapterKind::Codex, &nested), Ok(()));
        // A project layer at the repository root is seen from a nested folder.
        std::fs::create_dir_all(repo.join(".codex")).unwrap();
        assert_eq!(
            check_project_config(AdapterKind::Codex, &nested),
            Err(Refusal::ProjectConfigRefused)
        );
        // Claude's project settings are off by `settingSources: []` instead.
        assert_eq!(check_project_config(AdapterKind::Claude, &nested), Ok(()));
        // With the host's own CODEX_HOME (ADR-0188 §8) the owner's `~/.codex`
        // is no longer the user layer: reached from the folder, it is a
        // project layer like any other and is refused.
        std::fs::remove_dir_all(repo.join(".codex")).unwrap();
        std::os::unix::fs::symlink(&home, repo.join(".codex")).unwrap();
        assert_eq!(
            check_project_config(AdapterKind::Codex, &nested),
            Err(Refusal::ProjectConfigRefused)
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn bypass_style_arguments_are_recognised() {
        for argument in [
            "--dangerously-skip-permissions",
            "--permission-mode",
            "bypassPermissions",
            "-c approval_policy=never",
            "--sandbox=danger-full-access",
            "--mcp-config=/tmp/x.json",
            "--settings",
            // #2602 L-5: Codex's short flags and the raw CLI passthroughs.
            "-s",
            "danger-full-access",
            "-a",
            "-anever",
            "-c",
            "sandbox_workspace_write.network_access=true",
            "--config=profile.toml",
            "cli",
            "--cli",
            "--CLI=/bin/sh",
        ] {
            assert!(is_forbidden_launch_argument(argument), "{argument}");
        }
        for argument in [
            "--model",
            "opus",
            "--verbose",
            "--record",
            "--permission",
            "--mode",
            "auto",
            "clinic",
            "--client-name",
        ] {
            assert!(!is_forbidden_launch_argument(argument), "{argument}");
        }
    }

    /// A test pin (X2's proposed line); the product pin is empty.
    const TEST_PIN: MeasuredPin = MeasuredPin::for_tests(
        "grok-test",
        &["1.0.13"],
        &["agent", "--no-leader", "stdio"],
        "ask",
    );

    #[test]
    fn a_grok_line_is_its_measured_pin_byte_for_byte() {
        let refused = Err(Refusal::ToolNotMeasured);
        assert_eq!(AdapterKind::Grok.expect(), refused, "nothing measured yet");
        let pinned = AdapterKind::Grok.expect_with(Some(TEST_PIN)).unwrap();
        assert_eq!((pinned.agent_name, pinned.fixed_mode), ("grok-test", "ask"));
        assert_eq!(check_version(&pinned, Some("1.0.13")), Ok(()));
        for reported in [Some("1.0.14"), Some("1.0.13 "), None] {
            let refused = Err(Refusal::ToolVersionUnverified);
            assert_eq!(check_version(&pinned, reported), refused, "{reported:?}");
        }
        let line = |text: &str| text.split(' ').map(str::to_string).collect::<Vec<_>>();
        let pin = Some(TEST_PIN);
        let fixed = line("agent --no-leader stdio");
        assert_eq!(pinned_args_with(AdapterKind::Grok, &fixed, pin), Ok(()));
        for other in [
            "agent --no-leader stdio --leader-socket=/s",
            "agent stdio --no-leader",
            "agent --no-leader",
        ] {
            let refused = Err(Refusal::ToolNotAllowlisted);
            assert_eq!(
                pinned_args_with(AdapterKind::Grok, &line(other), pin),
                refused,
                "{other}"
            );
        }
        // The owner's own line stays the Claude and Codex shape.
        assert_eq!(
            pinned_args_with(AdapterKind::Codex, &line("--x"), pin),
            Ok(())
        );
        let refused = "--always-approve --leader --plugin-dir=/x --grok-ws-url --remote-control \
            --single --print --mode=auto -p serve headless leader AUTO accept-edits \
            --debug-file --debug-file=/x --leader-socket=/tmp/s";
        for argument in refused.split(' ') {
            assert!(is_forbidden_for(AdapterKind::Grok, argument), "{argument}");
        }
        for argument in fixed {
            assert!(
                !is_forbidden_for(AdapterKind::Grok, &argument),
                "{argument}"
            );
        }
        assert!(!is_forbidden_for(AdapterKind::Claude, "auto"));
    }

    #[test]
    fn a_grok_session_gets_a_host_home_and_no_key_from_the_host() {
        let codex = codex_fixture();
        let mut env = host_environment();
        for key in ["XAI_API_KEY", "GROK_API_KEY", "GROK_SANDBOX"] {
            env.push((key.to_string(), "zz-fake".to_string()));
        }
        let mut grok = entry(AdapterKind::Grok);
        // R2 M1: the one gate — an empty pin launches nothing, whoever asks.
        // The gate reads this build's pin itself (security review r2 M1).
        assert_eq!(
            grok_pin(),
            GROK_PIN,
            "the product pin unless a test sets one"
        );
        let gate = launch_spec(&grok, Path::new("/w"), env.clone(), &codex, None);
        assert_eq!(gate, Err(Refusal::ToolNotMeasured));
        set_test_grok_pin(Some(TEST_PIN));
        let off_pin = launch_spec(&grok, Path::new("/w"), env.clone(), &codex, None);
        assert_eq!(off_pin, Err(Refusal::ToolNotAllowlisted));
        grok.args = TEST_PIN.args.iter().map(|arg| arg.to_string()).collect();
        let spec = launch_spec(&grok, Path::new("/w"), env, &codex, None).unwrap();
        set_test_grok_pin(None);
        let home = ("HOME".to_string(), codex.grok_home.display().to_string());
        let tmp = ("TMPDIR".to_string(), codex.grok_tmp.display().to_string());
        assert!(spec.env().contains(&home) && spec.env().contains(&tmp));
        let mut passed: Vec<&str> = spec.env().iter().map(|(key, _)| key.as_str()).collect();
        passed.sort_unstable();
        let allowlist = [
            "HOME", "LANG", "LC_CTYPE", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "USER",
        ];
        assert_eq!(passed, allowlist);

        let repo = scratch("grok-repo");
        assert_eq!(check_project_config(AdapterKind::Grok, &repo), Ok(()));
        std::fs::write(repo.join(".mcp.json"), "{}").unwrap();
        let refused = Err(Refusal::ProjectConfigRefused);
        assert_eq!(check_project_config(AdapterKind::Grok, &repo), refused);
        let state = scratch("grok-state");
        let outside = CodexHome::beside(&state.join("host.json"));
        assert_eq!(prepare_grok_home(&outside, &repo), Ok(()));
        let inside = CodexHome::beside(&repo.join("host.json"));
        assert_eq!(
            prepare_grok_home(&inside, &repo),
            Err(Refusal::ToolHomeRefused)
        );
        // C8 (r2 M4): a Claude session may read neither `~/.grok` nor the
        // host's Grok home.
        assert!(claude_read_deny().contains(&"Read(~/.grok/**)".to_string()));
        let roots = crate::profile::protected_roots(&state);
        assert!(roots.contains(&state.join(GROK_HOME_DIR)));
        let meta = AdapterKind::Claude
            .session_new_meta_protecting(&roots)
            .unwrap();
        let rule = format!("Read(/{}/**)", state.join(GROK_HOME_DIR).display());
        assert!(meta.to_string().contains(&rule), "{rule}");
        let _ = std::fs::remove_dir_all(&repo);
        let _ = std::fs::remove_dir_all(&state);
    }

    /// An Antigravity test pin: the product pin is empty. Its line is the
    /// fixed line the config reads even without a pin.
    const TEST_AGY_PIN: MeasuredPin =
        MeasuredPin::for_tests("agy-test", &["1.5.30"], &ANTIGRAVITY_ARGS, "plan");

    #[test]
    fn the_adapter_table_is_claude_codex_and_two_unmeasured_tools() {
        // ADR-0188 §8.14 X7 3: a new row, a filled row or a changed pin is red.
        let table: Vec<String> = [
            AdapterKind::Claude,
            AdapterKind::Codex,
            AdapterKind::Grok,
            AdapterKind::Antigravity,
        ]
        .iter()
        .map(|kind| format!("{:?}", kind.expect()))
        .collect();
        assert_eq!(
            table,
            [
                r#"Ok(Expect { agent_name: "@agentclientprotocol/claude-agent-acp", versions: None, fixed_mode: "default" })"#,
                r#"Ok(Expect { agent_name: "@agentclientprotocol/codex-acp", versions: None, fixed_mode: "read-only" })"#,
                "Err(ToolNotMeasured)",
                "Err(ToolNotMeasured)",
            ]
        );
        assert_eq!(ANTIGRAVITY_PIN, None, "nothing measured yet (#7212)");
        for raw in ["agy", "gemini"] {
            assert!(
                serde_json::from_value::<AdapterKind>(json!(raw)).is_err(),
                "{raw}"
            );
        }
        // An incomplete pin is no pin; the unmeasured placeholder never matches.
        let agy = AdapterKind::Antigravity;
        let v: &'static [&'static str] = &["1"];
        for broken in [
            MeasuredPin::for_tests("", v, &[], "m"),
            MeasuredPin::for_tests("n", &[], &[], "m"),
            MeasuredPin::for_tests("n", v, &[], ""),
        ] {
            assert_eq!(agy.expect_with(Some(broken)), Err(Refusal::ToolNotMeasured));
        }
        assert!(agy
            .expect_with(Some(MeasuredPin::for_tests("n", v, &[], "m")))
            .is_ok());
        // An empty fixed mode holds no session at all.
        let refused = Refusal::PermissionModeRefused;
        let empty = json!({"currentModeId": "", "availableModes": [{"id": ""}]});
        assert_eq!(check_session_modes("", Some(&empty)), Err(refused));
        assert_eq!(check_mode_confirmed("", Some("")), Err(refused));
        assert_eq!(check_mode_update("", ""), Err(refused));
    }

    #[test]
    fn an_antigravity_line_is_its_fixed_line_byte_for_byte() {
        let line = |text: &str| text.split(' ').map(str::to_string).collect::<Vec<_>>();
        let fixed = line("acp --process-per-session --sandbox --disable-telemetry");
        // With no pin the entry still loads, as its fixed line only.
        let none = None;
        assert_eq!(
            pinned_args_with(AdapterKind::Antigravity, &fixed, none),
            Ok(())
        );
        let pin = Some(TEST_AGY_PIN);
        assert_eq!(
            pinned_args_with(AdapterKind::Antigravity, &fixed, pin),
            Ok(())
        );
        for other in [
            "acp --process-per-session --sandbox --disable-telemetry --gemini-dir=/tmp/x",
            "acp --sandbox --process-per-session --disable-telemetry",
            "acp --process-per-session --sandbox",
            "--owner-flag",
        ] {
            let refused = Err(Refusal::ToolNotAllowlisted);
            for pin in [none, pin] {
                let line = line(other);
                assert_eq!(
                    pinned_args_with(AdapterKind::Antigravity, &line, pin),
                    refused,
                    "{other}"
                );
            }
        }
        let refused = "--dangerously-skip-permissions --ide-mcp-port --ide-mcp-port=7777 \
            --cloud_code_endpoint --use_stubby_auth --is_google3_workspace --remote-control \
            --remote-agent --mode=auto --mode --permission-mode=bypassPermissions -p --print \
            --single remote-control mic-serve --always-approve --plugin-dir --leader headless \
            serve trace --approval-policy=never";
        for argument in refused.split(' ') {
            assert!(
                is_forbidden_for(AdapterKind::Antigravity, argument),
                "{argument}"
            );
        }
        for argument in &fixed {
            assert!(
                !is_forbidden_for(AdapterKind::Antigravity, argument),
                "{argument}"
            );
        }
        // The shared list is not weakened: `--sandbox` stays refused elsewhere.
        for adapter in [AdapterKind::Claude, AdapterKind::Codex, AdapterKind::Grok] {
            assert!(is_forbidden_for(adapter, "--sandbox"), "{adapter:?}");
        }
        // Only the pin of its own kind is read.
        assert_eq!(
            pinned_args_with(AdapterKind::Claude, &line("--x"), pin),
            Ok(())
        );
    }

    #[test]
    fn an_antigravity_session_gets_a_host_home_and_no_key_from_the_host() {
        let codex = codex_fixture();
        let mut env = host_environment();
        for key in ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_API_KEY"] {
            env.push((key.to_string(), "zz-fake".to_string()));
        }
        let mut agy = entry(AdapterKind::Antigravity);
        // R2 M1: the one gate reads this build's own pin; an empty pin
        // launches nothing, whoever asks.
        assert_eq!(antigravity_pin(), ANTIGRAVITY_PIN);
        let gate = launch_spec(&agy, Path::new("/w"), env.clone(), &codex, None);
        assert_eq!(gate, Err(Refusal::ToolNotMeasured));
        set_test_antigravity_pin(Some(TEST_AGY_PIN));
        let off_pin = launch_spec(&agy, Path::new("/w"), env.clone(), &codex, None);
        assert_eq!(off_pin, Err(Refusal::ToolNotAllowlisted));
        agy.args = ANTIGRAVITY_ARGS.iter().map(|arg| arg.to_string()).collect();
        let spec = launch_spec(&agy, Path::new("/w"), env, &codex, None).unwrap();
        set_test_antigravity_pin(None);
        let home = (
            "HOME".to_string(),
            codex.antigravity_home.display().to_string(),
        );
        let tmp = (
            "TMPDIR".to_string(),
            codex.antigravity_tmp.display().to_string(),
        );
        assert!(spec.env().contains(&home) && spec.env().contains(&tmp));
        let mut passed: Vec<&str> = spec.env().iter().map(|(key, _)| key.as_str()).collect();
        passed.sort_unstable();
        let allowlist = [
            "HOME", "LANG", "LC_CTYPE", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "USER",
        ];
        assert_eq!(passed, allowlist, "no model key variable");

        // C4: a skill folder is fine, a project MCP file is not.
        let repo = scratch("agy-repo");
        std::fs::create_dir_all(repo.join(".agents/skills")).unwrap();
        let agy_kind = AdapterKind::Antigravity;
        assert_eq!(check_project_config(agy_kind, &repo), Ok(()));
        std::fs::write(repo.join(".agents/mcp_config.json"), "{}").unwrap();
        let refused = Err(Refusal::ProjectConfigRefused);
        assert_eq!(check_project_config(agy_kind, &repo), refused);
        // C5: private, and neither inside the folder nor holding it.
        let state = scratch("agy-state");
        let outside = CodexHome::beside(&state.join("host.json"));
        assert_eq!(prepare_antigravity_home(&outside, &repo), Ok(()));
        let inside = CodexHome::beside(&repo.join("host.json"));
        let refused = Err(Refusal::ToolHomeRefused);
        assert_eq!(prepare_antigravity_home(&inside, &repo), refused);
        assert_eq!(prepare_antigravity_home(&outside, &state), refused);
        // C8 (r2 M4): a Claude session may read neither `~/.gemini` nor the
        // host's Antigravity home.
        assert!(claude_read_deny().contains(&"Read(~/.gemini/**)".to_string()));
        let roots = crate::profile::protected_roots(&state);
        assert!(roots.contains(&state.join(ANTIGRAVITY_HOME_DIR)));
        let meta = AdapterKind::Claude
            .session_new_meta_protecting(&roots)
            .unwrap();
        let rule = format!("Read(/{}/**)", state.join(ANTIGRAVITY_HOME_DIR).display());
        assert!(meta.to_string().contains(&rule), "{rule}");
        let _ = std::fs::remove_dir_all(&repo);
        let _ = std::fs::remove_dir_all(&state);
    }

    #[test]
    fn remote_text_never_starts_an_adapter_command() {
        for text in ["/logout", "  /compact", "\n/rename x", "/"] {
            assert_eq!(
                check_prompt(text),
                Err(Refusal::SlashCommandRefused),
                "{text:?}"
            );
        }
        for text in ["fix /etc/hosts parsing", "read src/lib.rs", "a/b"] {
            assert_eq!(check_prompt(text), Ok(()), "{text:?}");
        }
    }

    #[test]
    fn tool_keys_follow_the_server_vocabulary() {
        assert!(is_valid_tool_key("claude"));
        assert!(is_valid_tool_key("codex-acp"));
        assert!(!is_valid_tool_key("c"));
        assert!(!is_valid_tool_key("Claude"));
        assert!(!is_valid_tool_key("-x"));
    }
}
