// Local harness detection (#2813, ADR-0190 D3-a·D3-b, ADR-0193 D3; expanded
// to four tools by #6494, ADR-0228 D1 · 상한 · 로1).
//
// For each tool on the allowlist below the shell reports three wire fields to
// the webview: tool id, whether the CLI is installed on this Mac, and the
// three-value login state (`logged_in` | `needs_login` | `unknown`). Nothing
// else crosses: no path, no version, no account, no command output.
//
//   detect_local_harnesses  (no arguments)  -> LocalHarnessProbe[]
//       { id: "claude" | "codex" | "grok" | "antigravity",
//         installed: bool,
//         auth: "logged_in" | "needs_login" | "unknown" }
//
// The boundary:
//
// 1. **Exactly two status commands + two install-only tools.**
//    `STATUS_COMMANDS` is the whole executable allowlist: `claude auth status`
//    and `codex login status`. `INSTALL_ONLY_TOOLS` (`grok`, `antigravity`) are
//    checked for PATH presence only and never executed (zero status commands).
//    Program names and arguments are literals here; the webview sends nothing
//    (the command has no parameters), and no event listener, deep link or
//    server message calls into this module. `run_status` is the only place in
//    this file that builds a `Command`, and it only accepts rows in
//    `STATUS_COMMANDS`.
// 2. **Absolute path, no shell.** The program is resolved with
//    `harness_path::find_on_path` and run by that absolute path, directly
//    (never through `sh -c`). The child's PATH is the same search path, so an
//    npm-installed CLI whose first line is `#!/usr/bin/env node` finds `node`
//    even when the app was launched from Finder. The variables in
//    `harness_path::STRIPPED_ENV` (ADR-0191 D2 and the #2824 review) are
//    removed from the child's environment (their values are never read), so the answer matches what a local terminal pane would
//    see. cwd is `$HOME`, not the GUI's `/`.
// 3. **Exit code only.** stdin, stdout and stderr are all `Stdio::null()`.
//    `claude auth status` prints JSON that can name the account; none of it
//    is read. 0 = the CLI says it is logged in; the CLI ran and exited
//    non-zero = needs login; could not start, did not run (126/127, e.g. no
//    `node` for an npm install), killed by a signal or did not finish within
//    `STATUS_TIMEOUT` = unknown. Known
//    loss (ADR-0190 D3-a): a broken CLI config also exits non-zero and so
//    shows as "needs login"; opening the CLI shows the real error.
// 4. **No credential files.** This crate never opens a harness's config
//    folder, its token file, the keychain entries of other apps, or reads an
//    environment variable's value to decide login. The `shell_source` tests
//    below pin the absence of those path strings across the whole shell
//    source.
//
// A timed-out child is killed (the direct child only) and reaped.

use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::harness_path;

/// The complete status-command allowlist: harness id, program name on PATH,
/// fixed arguments. Exactly two commands (ADR-0190 D3-a, ADR-0228 로1).
/// Keep ids in lockstep with `LOCAL_HARNESS_IDS` in momo-core `detect.ts`.
pub const STATUS_COMMANDS: &[StatusCommand] = &[
    StatusCommand {
        id: "claude",
        program: "claude",
        args: &["auth", "status"],
    },
    StatusCommand {
        id: "codex",
        program: "codex",
        args: &["login", "status"],
    },
];

/// Install-only CLI tools (ADR-0228 D1 · 상한 · 로1): checked on PATH for
/// presence only. Zero status commands are executed for these rows.
///
/// Executable names are collected as literals in this single table so an
/// integrator can audit them in one place:
/// - `grok`: Grok Build CLI (matches `pty.rs` `HARNESSES`)
/// - `antigravity` -> `agy`: the Antigravity command-line launcher (Homebrew
///   cask `antigravity-cli`). The first row whose id and executable differ;
///   `probe_install_only` looks up `program`, the wire carries `id`.
///
/// Keep ids in lockstep with `INSTALL_ONLY_TOOL_IDS` in momo-core `detect.ts`.
pub const INSTALL_ONLY_TOOLS: &[InstallOnlyTool] = &[
    InstallOnlyTool {
        id: "grok",
        program: "grok",
    },
    InstallOnlyTool {
        id: "antigravity",
        program: "agy",
    },
];

/// Upper bound for one status command. Both run in parallel, so the whole
/// probe takes at most this long. A cold Node start is about a second; the
/// rest is room for a slow disk or a busy machine.
pub const STATUS_TIMEOUT: Duration = Duration::from_secs(6);

const POLL_EVERY: Duration = Duration::from_millis(25);

#[derive(Debug, PartialEq, Eq)]
pub struct StatusCommand {
    pub id: &'static str,
    pub program: &'static str,
    pub args: &'static [&'static str],
}

#[derive(Debug, PartialEq, Eq)]
pub struct InstallOnlyTool {
    pub id: &'static str,
    pub program: &'static str,
}

/// What the CLI said, reduced to three values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessAuth {
    LoggedIn,
    NeedsLogin,
    Unknown,
}

/// One allowlisted harness, observed. Never carries a path, output or account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHarnessProbe {
    pub id: &'static str,
    pub installed: bool,
    pub auth: HarnessAuth,
}

/// Exit codes that mean "the program did not run", not "the CLI answered":
/// 126 = found but not executable, 127 = not found — what `env` returns when
/// a `#!/usr/bin/env node` script cannot find `node`.
pub const DID_NOT_RUN_CODES: &[i32] = &[126, 127];

/// Exit status → login state. `None` = did not start or did not finish.
///
/// ADR-0190 D3-a's "non-zero = needs login" is read as "the CLI ran and
/// answered non-zero" (#2813 integration decision): a program that never ran
/// (126/127) or was ended by a signal gave no answer, so it is `Unknown`.
pub fn auth_from_exit(status: Option<ExitStatus>) -> HarnessAuth {
    match status.map(|status| (status.success(), status.code())) {
        Some((true, _)) => HarnessAuth::LoggedIn,
        Some((false, Some(code))) if !DID_NOT_RUN_CODES.contains(&code) => HarnessAuth::NeedsLogin,
        _ => HarnessAuth::Unknown,
    }
}

/// Run one allowlisted command by absolute path and wait at most `timeout`.
fn run_status(
    program: &Path,
    command: &StatusCommand,
    search_path: &std::ffi::OsString,
    home: Option<&Path>,
    profile: Option<(&str, &Path)>,
    timeout: Duration,
) -> Option<ExitStatus> {
    if !program.is_absolute() || !STATUS_COMMANDS.contains(command) {
        return None;
    }
    let mut cmd = Command::new(program);
    cmd.args(command.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env("PATH", search_path);
    for key in harness_path::STRIPPED_ENV {
        cmd.env_remove(key);
    }
    // A profile (#2878): the CLI's own variable pointing at the checked
    // folder `harness_profile` decided. Without one, the inherited value.
    if let Some((key, dir)) = profile {
        cmd.env(key, dir);
    }
    if let Some(home) = home {
        cmd.current_dir(home);
    }
    let mut child = cmd.spawn().ok()?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(POLL_EVERY),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// Probe one allowlisted harness: resolve on `search_path`, run its status
/// command if found.
pub fn probe_one(
    command: &'static StatusCommand,
    search_path: &std::ffi::OsString,
    home: Option<&Path>,
    timeout: Duration,
) -> LocalHarnessProbe {
    probe_with(command, search_path, home, None, timeout)
}

fn probe_with(
    command: &'static StatusCommand,
    search_path: &std::ffi::OsString,
    home: Option<&Path>,
    profile: Option<(&str, &Path)>,
    timeout: Duration,
) -> LocalHarnessProbe {
    match harness_path::find_on_path(command.program, search_path) {
        None => LocalHarnessProbe {
            id: command.id,
            installed: false,
            auth: HarnessAuth::Unknown,
        },
        Some(program) => LocalHarnessProbe {
            id: command.id,
            installed: true,
            auth: auth_from_exit(run_status(
                &program,
                command,
                search_path,
                home,
                profile,
                timeout,
            )),
        },
    }
}

/// Check presence on `search_path` without executing the binary (ADR-0228 로1).
/// `auth` is always `HarnessAuth::Unknown`: zero status commands run.
pub fn probe_install_only(
    tool: &'static InstallOnlyTool,
    search_path: &std::ffi::OsString,
) -> LocalHarnessProbe {
    LocalHarnessProbe {
        id: tool.id,
        installed: harness_path::find_on_path(tool.program, search_path).is_some(),
        auth: HarnessAuth::Unknown,
    }
}

/// Probe every allowlisted tool in allowlist order:
/// - `STATUS_COMMANDS` (`claude`, `codex`): install check + login status in parallel
/// - `INSTALL_ONLY_TOOLS` (`grok`, `antigravity`): install check only (0 commands run)
pub fn probe_all(
    search_path: &std::ffi::OsString,
    home: Option<&Path>,
    timeout: Duration,
) -> Vec<LocalHarnessProbe> {
    let mut probes = std::thread::scope(|scope| {
        let handles: Vec<_> = STATUS_COMMANDS
            .iter()
            .map(|command| scope.spawn(move || probe_one(command, search_path, home, timeout)))
            .collect();
        handles
            .into_iter()
            .zip(STATUS_COMMANDS)
            .map(|(handle, command)| {
                handle.join().unwrap_or(LocalHarnessProbe {
                    id: command.id,
                    installed: false,
                    auth: HarnessAuth::Unknown,
                })
            })
            .collect::<Vec<_>>()
    });
    for tool in INSTALL_ONLY_TOOLS {
        probes.push(probe_install_only(tool, search_path));
    }
    probes
}

fn probe_live() -> Vec<LocalHarnessProbe> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    probe_all(
        &harness_path::current_search_path(),
        home.as_deref(),
        STATUS_TIMEOUT,
    )
}

/// The same status command against one profile folder (#2878, ADR-0190 D3-f
/// 「완료 판정은 D3-a 상태 명령이다」). `harness_profile` resolves and checks the
/// folder; this only runs the allowlisted row with that folder's variable.
pub fn probe_profile(
    harness: &str,
    env: &str,
    dir: &Path,
    home: &Path,
) -> Result<LocalHarnessProbe, String> {
    let command = STATUS_COMMANDS
        .iter()
        .find(|row| row.id == harness)
        .ok_or_else(|| format!("refused: no status command for {harness:?}"))?;
    Ok(probe_with(
        command,
        &harness_path::current_search_path(),
        Some(home),
        Some((env, dir)),
        STATUS_TIMEOUT,
    ))
}

/// Best-effort; never an error. Takes no arguments on purpose: the webview
/// cannot name a program, an argument or a path.
#[tauri::command]
pub async fn detect_local_harnesses() -> Vec<LocalHarnessProbe> {
    tauri::async_runtime::spawn_blocking(probe_live)
        .await
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    /// Production part of this file (everything before the test module).
    fn production_source() -> &'static str {
        include_str!("harness_status.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("production source")
    }

    // ① The status-command allowlist is exactly two commands.
    #[test]
    fn allowlist_is_exactly_claude_auth_status_and_codex_login_status() {
        assert_eq!(
            STATUS_COMMANDS,
            &[
                StatusCommand {
                    id: "claude",
                    program: "claude",
                    args: &["auth", "status"],
                },
                StatusCommand {
                    id: "codex",
                    program: "codex",
                    args: &["login", "status"],
                },
            ]
        );
    }

    // ① Install-only allowlist is exactly grok + antigravity (executable `agy`),
    // and combined order is 4 tools (ADR-0228 증보 2026-12-10 A2 · A7).
    #[test]
    fn install_only_allowlist_is_exactly_grok_and_antigravity_without_status_commands() {
        assert_eq!(
            INSTALL_ONLY_TOOLS,
            &[
                InstallOnlyTool {
                    id: "grok",
                    program: "grok",
                },
                InstallOnlyTool {
                    id: "antigravity",
                    program: "agy",
                },
            ]
        );
        let all_ids: Vec<&str> = STATUS_COMMANDS
            .iter()
            .map(|c| c.id)
            .chain(INSTALL_ONLY_TOOLS.iter().map(|t| t.id))
            .collect();
        assert_eq!(all_ids, vec!["claude", "codex", "grok", "antigravity"]);
        for tool in INSTALL_ONLY_TOOLS {
            assert!(
                !STATUS_COMMANDS
                    .iter()
                    .any(|c| c.id == tool.id || c.program == tool.program),
                "install-only tool {} must never enter STATUS_COMMANDS",
                tool.id
            );
        }
        // `run_status` is called only from `probe_with` (which accepts only `StatusCommand`).
        let src = production_source();
        assert_eq!(src.matches("run_status(").count(), 2); // fn definition + probe_with call
        assert!(
            src.contains("!STATUS_COMMANDS.contains(command)"),
            "run_status must guard against commands outside STATUS_COMMANDS"
        );
    }

    // ① A second command cannot be added beside the table either: this file
    // builds exactly one `Command`, never a shell.
    #[test]
    fn one_command_builder_and_no_shell() {
        let src = production_source();
        assert_eq!(src.matches("Command::new(").count(), 1);
        for needle in ["\"sh\"", "\"/bin/sh\"", "\"-c\"", "\"zsh\"", "\"bash\""] {
            assert!(
                !src.contains(needle),
                "status probe must not mention {needle}"
            );
        }
    }

    // ③ (source half) Output is discarded, never read.
    #[test]
    fn output_is_discarded_not_read() {
        let src = production_source();
        for needle in [
            ".stdout(Stdio::null())",
            ".stderr(Stdio::null())",
            ".stdin(Stdio::null())",
        ] {
            assert!(src.contains(needle), "missing {needle}");
        }
        for needle in [
            "Stdio::piped",
            "Stdio::inherit",
            ".output()",
            "read_to_string",
            "read_to_end",
        ] {
            assert!(!src.contains(needle), "status probe must not use {needle}");
        }
    }

    #[test]
    fn exit_code_is_the_whole_verdict() {
        assert_eq!(auth_from_exit(None), HarnessAuth::Unknown);
        assert_eq!(
            serde_json::to_value(HarnessAuth::NeedsLogin).unwrap(),
            serde_json::json!("needs_login")
        );
        let value = serde_json::to_value(LocalHarnessProbe {
            id: "claude",
            installed: true,
            auth: HarnessAuth::LoggedIn,
        })
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "id": "claude", "installed": true, "auth": "logged_in" })
        );
        // Exactly three fields on the wire (serde_json orders map keys by name).
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["auth", "id", "installed"]);
    }

    /// This Mac, for real: the two allowlisted status commands plus the two
    /// install-only checks. Prints only the three-field wire form. Run by hand:
    /// `PATH=/usr/bin:/bin:/usr/sbin:/sbin cargo test live_probe -- --ignored --nocapture`
    /// (the launchd PATH a Finder-launched app gets).
    #[test]
    #[ignore = "runs the real claude/codex status commands and checks grok/agy presence"]
    fn live_probe_on_this_mac() {
        let started = Instant::now();
        let probes = probe_live();
        println!(
            "live probes ({} ms): {}",
            started.elapsed().as_millis(),
            serde_json::to_string(&probes).unwrap()
        );
        assert_eq!(probes.len(), 4);
    }

    // Whole-shell source pins (ADR-0190 D3-b). Kept here rather than in
    // `shell_contract.rs` so the local terminal lane (#2772), which also
    // appends there, merges without a conflict.
    mod shell_source {
        /// Every production source file of the shell: `src/*.rs` minus the
        /// test-only `shell_contract.rs`, each cut at its unit-test module
        /// (`#[cfg(test)]` + `mod tests`; `lib.rs` also carries
        /// `#[cfg(test)] mod shell_contract;` mid-file). Read from disk so a
        /// module added later is covered without editing this list.
        fn production_sources() -> Vec<(String, String)> {
            let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/src");
            let mut out = Vec::new();
            for entry in std::fs::read_dir(dir).expect("src dir") {
                let path = entry.expect("src entry").path();
                let name = path.file_name().unwrap().to_string_lossy().into_owned();
                if !name.ends_with(".rs") || name == "shell_contract.rs" {
                    continue;
                }
                let src = std::fs::read_to_string(&path).expect("read source");
                let production = src
                    .split("#[cfg(test)]\nmod tests")
                    .next()
                    .unwrap_or("")
                    .to_string();
                out.push((name, production));
            }
            assert!(out.iter().any(|(name, _)| name == "harness_status.rs"));
            out
        }

        /// ② The shell never names a harness's credential store: its config folder,
        /// its token file, or a credentials file (including Grok Build & Antigravity,
        /// whose config folder sits under the Gemini one; ADR-0190 D3-b · ADR-0228
        /// 로1 · 증보 2026-12-10 A7).
        #[test]
        fn the_shell_source_names_no_harness_credential_file() {
            let needles = [
                format!("{}{}", ".claude", "/"),
                format!("{}{}", "auth", ".json"),
                format!("{}{}", "creden", "tials"),
                format!("{}{}", ".grok", "/"),
                format!("{}{}", ".xai", "/"),
                format!("{}{}", ".gemini", "/"),
                format!("{}{}", "oauth_creds", ".json"),
                format!("{}{}", "google_accounts", ".json"),
                format!("{}{}", "mcp_config", ".json"),
            ];
            for (name, src) in production_sources() {
                for needle in &needles {
                    assert!(
                        !src.contains(needle.as_str()),
                        "{name} mentions {needle} (ADR-0190 D3-b · ADR-0228 로1)"
                    );
                }
            }
        }

        /// ② `harness_status.rs` never reads API-key / auth environment variables
        /// or keychain items to decide login (ADR-0191 D2 · ADR-0228 로1).
        #[test]
        fn harness_status_never_reads_env_or_keychain_for_login() {
            let (_, src) = production_sources()
                .into_iter()
                .find(|(name, _)| name == "harness_status.rs")
                .expect("harness_status.rs");
            let code: String = src
                .lines()
                .filter(|line| !line.trim_start().starts_with("//"))
                .collect::<Vec<_>>()
                .join("\n");
            // Only `HOME` is read via `var_os` in `probe_live` for cwd.
            assert_eq!(code.matches("var_os(").count(), 1);
            assert!(code.contains("var_os(\"HOME\")"));
            for forbidden in [
                "env::var(",
                "env::vars(",
                "env::vars_os(",
                "keychain",
                "keyring",
                "SecItem",
                "ANTHROPIC_",
                "OPENAI_",
                "XAI_",
                "GROK_",
                "GEMINI_",
                "GOOGLE_",
                "AGY_",
            ] {
                assert!(
                    !code.contains(forbidden),
                    "harness_status.rs must not reference {forbidden}"
                );
            }
        }

        /// The status probe is reachable from the webview command only: no deep link,
        /// discovery result, notification or other module calls into it, and the
        /// command takes no parameters the webview could fill.
        #[test]
        fn only_the_command_table_reaches_the_harness_status_probe() {
            for (name, src) in production_sources() {
                if name == "harness_status.rs" {
                    continue;
                }
                let calls = src.matches("harness_status::").count();
                // lib.rs: the command. harness_profile.rs (#2878): the probe
                // type and the D3-a probe of one checked profile folder (#3157:
                // the type in three signatures; still exactly one probe call).
                let allowed = match name.as_str() {
                    "lib.rs" => 1,
                    "harness_profile.rs" => 4,
                    _ => 0,
                };
                assert_eq!(calls, allowed, "{name} calls into harness_status {calls}x");
                if name == "harness_profile.rs" {
                    assert_eq!(src.matches("harness_status::probe_profile(").count(), 1);
                }
                for needle in [
                    "detect_local_harnesses",
                    "probe_all",
                    "probe_one",
                    "probe_install_only",
                    "STATUS_COMMANDS",
                    "INSTALL_ONLY_TOOLS",
                ] {
                    let hits = src.matches(needle).count();
                    let allowed =
                        usize::from(name == "lib.rs" && needle == "detect_local_harnesses");
                    assert_eq!(hits, allowed, "{name} mentions {needle}");
                }
            }
            let status = include_str!("harness_status.rs");
            assert!(
                status.contains("pub async fn detect_local_harnesses() -> Vec<LocalHarnessProbe>")
            );
            assert!(include_str!("lib.rs").contains("harness_status::detect_local_harnesses,"));
        }
    }

    #[cfg(unix)]
    mod fake_cli {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        const TOKEN: &str = "sk-ant-oat01-FAKE2813TOKENvalueXYZ";

        struct Bin(PathBuf);

        impl Bin {
            fn new(tag: &str) -> Self {
                let dir =
                    std::env::temp_dir().join(format!("oort-2813-{tag}-{}", std::process::id()));
                let _ = std::fs::remove_dir_all(&dir);
                std::fs::create_dir_all(&dir).unwrap();
                Bin(dir)
            }

            fn script(&self, name: &str, body: &str) {
                let path = self.0.join(name);
                std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            }

            fn path(&self) -> OsString {
                std::env::join_paths([self.0.clone()]).unwrap()
            }
        }

        impl Drop for Bin {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        // ③ A CLI that prints a token and exits 0 is "logged in" — and the
        // token is nowhere in what the webview receives. Install-only tools
        // (`grok`, `agy`) are never executed even when present on PATH, and the
        // retired `gemini` executable is neither run nor reported (A3 · A7 옛 값).
        #[test]
        fn token_on_stdout_and_stderr_never_reaches_the_webview_value() {
            let bin = Bin::new("token");
            let body = format!(
                "echo '{{\"loggedIn\":true,\"email\":\"someone@example.com\",\"token\":\"{TOKEN}\"}}'\n\
                 echo '{TOKEN}' >&2\nexit 0"
            );
            bin.script("claude", &body);
            bin.script("codex", &body);
            let grok_marker = bin.0.join("grok-ran");
            let agy_marker = bin.0.join("agy-ran");
            let gemini_marker = bin.0.join("gemini-ran");
            bin.script(
                "grok",
                &format!(": > '{}' && echo '{TOKEN}'", grok_marker.display()),
            );
            bin.script(
                "agy",
                &format!(": > '{}' && echo '{TOKEN}'", agy_marker.display()),
            );
            bin.script(
                "gemini",
                &format!(": > '{}' && echo '{TOKEN}'", gemini_marker.display()),
            );
            let probes = probe_all(&bin.path(), None, Duration::from_secs(10));
            let wire = serde_json::to_string(&probes).unwrap();
            assert!(!wire.contains(TOKEN), "wire = {wire}");
            assert!(!wire.contains("someone@example.com"), "wire = {wire}");
            assert!(
                !wire.contains(&bin.0.display().to_string()),
                "wire = {wire}"
            );
            assert!(
                !grok_marker.exists(),
                "grok must never be executed during detection"
            );
            assert!(
                !agy_marker.exists(),
                "agy must never be executed during detection"
            );
            assert!(
                !gemini_marker.exists(),
                "the retired gemini executable must never be executed"
            );
            assert!(!wire.contains("gemini"), "wire = {wire}");
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&wire).unwrap(),
                serde_json::json!([
                    { "id": "claude", "installed": true, "auth": "logged_in" },
                    { "id": "codex", "installed": true, "auth": "logged_in" },
                    { "id": "grok", "installed": true, "auth": "unknown" },
                    { "id": "antigravity", "installed": true, "auth": "unknown" },
                ])
            );
        }

        #[test]
        fn the_fixed_arguments_are_what_the_cli_receives() {
            let bin = Bin::new("args");
            bin.script(
                "claude",
                "[ \"$#\" = 2 ] && [ \"$1\" = auth ] && [ \"$2\" = status ]",
            );
            bin.script(
                "codex",
                "[ \"$#\" = 2 ] && [ \"$1\" = login ] && [ \"$2\" = status ]",
            );
            let probes = probe_all(&bin.path(), None, Duration::from_secs(10));
            assert_eq!(probes.len(), 4);
            assert!(
                probes[..2].iter().all(|p| p.auth == HarnessAuth::LoggedIn),
                "{probes:?}"
            );
            assert!(
                probes[2..]
                    .iter()
                    .all(|p| !p.installed && p.auth == HarnessAuth::Unknown),
                "{probes:?}"
            );
        }

        #[test]
        fn non_zero_is_needs_login_and_a_hang_is_unknown() {
            let bin = Bin::new("verdicts");
            bin.script("claude", "echo 'Not logged in' >&2\nexit 1");
            // `exec` so the killed child is the sleeper itself; PATH is only the
            // fake bin folder, hence the absolute path.
            bin.script("codex", "exec /bin/sleep 30");
            let started = Instant::now();
            // 2 s: long enough that a loaded machine still sees `exit 1`
            // finish, far below the sleeper's 30 s.
            let probes = probe_all(&bin.path(), None, Duration::from_secs(2));
            assert!(
                started.elapsed() < Duration::from_secs(10),
                "timeout not enforced"
            );
            assert_eq!(
                probes,
                vec![
                    LocalHarnessProbe {
                        id: "claude",
                        installed: true,
                        auth: HarnessAuth::NeedsLogin,
                    },
                    LocalHarnessProbe {
                        id: "codex",
                        installed: true,
                        auth: HarnessAuth::Unknown,
                    },
                    LocalHarnessProbe {
                        id: "grok",
                        installed: false,
                        auth: HarnessAuth::Unknown,
                    },
                    LocalHarnessProbe {
                        id: "antigravity",
                        installed: false,
                        auth: HarnessAuth::Unknown,
                    },
                ]
            );
        }

        #[test]
        fn a_cli_that_did_not_run_is_unknown_not_needs_login() {
            let bin = Bin::new("didnotrun");
            // What `env` does when the interpreter is missing, and when it is
            // not executable.
            bin.script("claude", "exit 127");
            bin.script("codex", "exit 126");
            let probes = probe_all(&bin.path(), None, Duration::from_secs(10));
            assert_eq!(probes.len(), 4);
            assert!(
                probes[..2]
                    .iter()
                    .all(|p| p.installed && p.auth == HarnessAuth::Unknown),
                "{probes:?}"
            );
            // Control: an ordinary non-zero is still the CLI's answer.
            bin.script("claude", "exit 2");
            let probes = probe_all(&bin.path(), None, Duration::from_secs(10));
            assert_eq!(probes[0].auth, HarnessAuth::NeedsLogin);
        }

        #[test]
        fn permission_denied_and_start_failure_are_unknown_not_login() {
            let bin = Bin::new("perm-start-fail");
            // Permission denied: non-executable file passed to `run_status`.
            let non_exec = bin.0.join("claude");
            std::fs::write(&non_exec, "#!/bin/sh\nexit 0\n").unwrap();
            std::fs::set_permissions(&non_exec, std::fs::Permissions::from_mode(0o644)).unwrap();
            let denied = run_status(
                &non_exec,
                &STATUS_COMMANDS[0],
                &bin.path(),
                None,
                None,
                Duration::from_secs(5),
            );
            assert_eq!(auth_from_exit(denied), HarnessAuth::Unknown);

            // Start failure: executable file with missing interpreter (ENOENT on spawn).
            let bad_interp = bin.0.join("codex");
            std::fs::write(&bad_interp, "#!/nonexistent-oort-6494-interp\nexit 0\n").unwrap();
            std::fs::set_permissions(&bad_interp, std::fs::Permissions::from_mode(0o755)).unwrap();
            let probes = probe_all(&bin.path(), None, Duration::from_secs(5));
            assert_eq!(
                probes[1],
                LocalHarnessProbe {
                    id: "codex",
                    installed: true,
                    auth: HarnessAuth::Unknown,
                }
            );
        }

        #[test]
        fn install_only_tools_are_detected_with_zero_status_commands() {
            let bin = Bin::new("install-only");
            let claude_marker = bin.0.join("claude-ran");
            let grok_marker = bin.0.join("grok-ran");
            let agy_marker = bin.0.join("agy-ran");
            bin.script(
                "claude",
                &format!(": > '{}'\nexit 0", claude_marker.display()),
            );
            bin.script("grok", &format!(": > '{}'\nexit 0", grok_marker.display()));
            bin.script("agy", &format!(": > '{}'\nexit 0", agy_marker.display()));
            let probes = probe_all(&bin.path(), None, Duration::from_secs(10));
            assert_eq!(
                probes,
                vec![
                    LocalHarnessProbe {
                        id: "claude",
                        installed: true,
                        auth: HarnessAuth::LoggedIn,
                    },
                    LocalHarnessProbe {
                        id: "codex",
                        installed: false,
                        auth: HarnessAuth::Unknown,
                    },
                    LocalHarnessProbe {
                        id: "grok",
                        installed: true,
                        auth: HarnessAuth::Unknown,
                    },
                    LocalHarnessProbe {
                        id: "antigravity",
                        installed: true,
                        auth: HarnessAuth::Unknown,
                    },
                ]
            );
            // Positive control: claude status command actually ran.
            assert!(claude_marker.exists(), "claude status command should run");
            // Negative control: grok & agy status commands ran 0 times.
            assert!(!grok_marker.exists(), "grok must run 0 status commands");
            assert!(!agy_marker.exists(), "agy must run 0 status commands");

            // Removing agy flips only its installed flag; grok remains installed.
            std::fs::remove_file(bin.0.join("agy")).unwrap();
            let after = probe_all(&bin.path(), None, Duration::from_secs(10));
            assert!(after[2].installed);
            assert_eq!(after[2].auth, HarnessAuth::Unknown);
            assert!(!after[3].installed);
            assert_eq!(after[3].auth, HarnessAuth::Unknown);
        }

        #[test]
        fn non_allowlisted_command_is_refused_by_run_status() {
            let bin = Bin::new("non-allowlisted");
            let rogue_marker = bin.0.join("rogue-ran");
            bin.script("grok", &format!(": > '{}'\nexit 0", rogue_marker.display()));
            let rogue = StatusCommand {
                id: "grok",
                program: "grok",
                args: &["auth", "status"],
            };
            let result = run_status(
                &bin.0.join("grok"),
                &rogue,
                &bin.path(),
                None,
                None,
                Duration::from_secs(5),
            );
            assert!(result.is_none(), "non-allowlisted command must be refused");
            assert!(
                !rogue_marker.exists(),
                "non-allowlisted executable must never be spawned"
            );
        }

        #[test]
        fn missing_cli_is_not_installed_and_unknown() {
            let bin = Bin::new("missing");
            bin.script("codex", "exit 0");
            let probes = probe_all(&bin.path(), None, Duration::from_secs(10));
            assert_eq!(
                probes,
                vec![
                    LocalHarnessProbe {
                        id: "claude",
                        installed: false,
                        auth: HarnessAuth::Unknown,
                    },
                    LocalHarnessProbe {
                        id: "codex",
                        installed: true,
                        auth: HarnessAuth::LoggedIn,
                    },
                    LocalHarnessProbe {
                        id: "grok",
                        installed: false,
                        auth: HarnessAuth::Unknown,
                    },
                    LocalHarnessProbe {
                        id: "antigravity",
                        installed: false,
                        auth: HarnessAuth::Unknown,
                    },
                ]
            );
        }

        #[test]
        fn account_variables_do_not_reach_the_child() {
            let bin = Bin::new("env");
            // Exits 0 only when none of the account variables is set.
            let check = harness_path::STRIPPED_ENV
                .iter()
                .map(|key| format!("[ -z \"${{{key}+x}}\" ]"))
                .collect::<Vec<_>>()
                .join(" && ");
            bin.script("claude", &check);
            bin.script("codex", &check);
            // The child would inherit these from this test process unless
            // `run_status` removes them. Dummy values, removed again below.
            for key in harness_path::STRIPPED_ENV {
                std::env::set_var(key, "dummy-for-test");
            }
            let status = run_status(
                &bin.0.join("claude"),
                &STATUS_COMMANDS[0],
                &bin.path(),
                None,
                None,
                Duration::from_secs(10),
            );
            for key in harness_path::STRIPPED_ENV {
                std::env::remove_var(key);
            }
            assert_eq!(auth_from_exit(status), HarnessAuth::LoggedIn);
        }

        // #2878: a profile probe hands the CLI exactly its own variable and
        // the folder, and the plain probe hands it none.
        #[test]
        fn a_profile_probe_points_the_cli_at_that_folder_only() {
            let bin = Bin::new("profile");
            let dir = bin.0.join("prof 회사");
            std::fs::create_dir_all(&dir).unwrap();
            bin.script(
                "claude",
                &format!(
                    "[ \"$CLAUDE_CONFIG_DIR\" = '{}' ] && [ -z \"${{CODEX_HOME+x}}\" ] || exit 1",
                    dir.display()
                ),
            );
            bin.script(
                "codex",
                &format!(
                    "[ \"$CODEX_HOME\" = '{}' ] && [ -z \"${{CLAUDE_CONFIG_DIR+x}}\" ] || exit 1",
                    dir.display()
                ),
            );
            for (row, env) in [(0, "CLAUDE_CONFIG_DIR"), (1, "CODEX_HOME")] {
                let probe = probe_with(
                    &STATUS_COMMANDS[row],
                    &bin.path(),
                    None,
                    Some((env, &dir)),
                    Duration::from_secs(10),
                );
                assert_eq!(probe.auth, HarnessAuth::LoggedIn, "{env}");
                // Without the profile the same CLI answers "not signed in".
                let plain = probe_one(
                    &STATUS_COMMANDS[row],
                    &bin.path(),
                    None,
                    Duration::from_secs(10),
                );
                assert_eq!(plain.auth, HarnessAuth::NeedsLogin, "{env} plain");
            }
            assert!(probe_profile("grok", "X", &dir, &bin.0).is_err());
            assert!(probe_profile("antigravity", "X", &dir, &bin.0).is_err());
            assert!(probe_profile("agy", "X", &dir, &bin.0).is_err());
        }
    }
}
