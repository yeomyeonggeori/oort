//! ADR-0190 D3-f A3a. Internal macOS PTY entry, with no path arguments,
//! stdin protocol, logging, or fallback to the user's normal Codex home.

use std::ffi::OsString;
use std::os::unix::process::CommandExt as _;
use std::path::Path;
use std::process::Command;

use momo_workd::config::{HostState, WorkdConfig, SERVED_SCOPE};
use momo_workd::control_socket::APP_SIGNING_IDENTIFIER;
use momo_workd::policy::CodexHome;

const REFUSED: i32 = 1;
const BAD_ARGS: i32 = 2;

pub(super) fn run(mut extra: impl Iterator<Item = OsString>) -> ! {
    if extra.next().is_some() {
        std::process::exit(BAD_ARGS);
    }
    // As in oort-cli's home_of_account, before any other threads exist:
    // ask macOS for the account home. Neither HOME nor PWD chooses a file.
    std::env::remove_var("HOME");
    let Some(home) = std::env::home_dir().filter(|path| path.is_absolute()) else {
        std::process::exit(REFUSED);
    };
    std::env::set_var("HOME", &home);
    exec(&home);
}

fn exec(home: &Path) -> ! {
    if let Some(mut command) = login_command(home) {
        // A successful exec keeps the PTY, process group, signals and exit
        // status. On error never print the path or try another executable.
        let _ = command.exec();
    }
    std::process::exit(REFUSED);
}

fn login_command(home: &Path) -> Option<Command> {
    // The app sets cwd from work_host::Layout::root, the same layout used
    // for run --config. Require that exact desktop location even if invoked
    // manually in a different directory containing its own workd.json.
    let root = std::env::current_dir().ok()?;
    let app_data = home
        .join("Library/Application Support")
        .join(APP_SIGNING_IDENTIFIER);
    if root != app_data.join("work-host") {
        return None;
    }
    let config = WorkdConfig::load_with_profile(&root.join("workd.json"), false).ok()?;
    if config.state_path != root.join("state/host.json") {
        return None;
    }
    let state = HostState::load(&config.state_path).ok()?;
    state.check_matches(&config).ok()?;
    if state.scope != SERVED_SCOPE {
        return None;
    }

    // Sign in with the very codex that will answer: `codex-acp cli` runs the
    // one it bundles (see policy::CODEX_FEATURES_PROBE), so a `codex` installed
    // somewhere else, or not at all, makes no difference. CODEX_PATH is never
    // passed and the configured adapter arguments are not login arguments.
    let adapter = &config.tools.get("codex")?.executable;
    // The adapter is a node script. Its own folder first, then the absolute
    // folders the app gives `run` (node may live elsewhere), then the system's.
    let inherited = std::env::var_os("PATH").unwrap_or_default();
    let path = std::env::join_paths(
        std::iter::once(adapter.parent()?.to_owned())
            .chain(std::env::split_paths(&inherited).filter(|dir| dir.is_absolute()))
            .chain(["/usr/bin".into(), "/bin".into()]),
    )
    .ok()?;
    let codex = CodexHome::for_desktop_login(&config)?;
    let mut command = Command::new(adapter);
    command
        .args(["cli", "login"])
        .current_dir(&codex.tmp)
        .env_clear()
        .env("CODEX_HOME", codex.home)
        .env("HOME", codex.user_home)
        .env("TMPDIR", codex.tmp)
        .env("PATH", path)
        .env("TERM", "xterm-256color")
        .env("COLORTERM", "truecolor")
        .env("TERM_PROGRAM", "oort")
        .env("LANG", "en_US.UTF-8");
    Some(command)
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_workd::config::write_private_file;
    use momo_workd::policy::{prepare_codex_home, Refusal};
    use serde_json::json;
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt as _};
    use std::path::PathBuf;
    use std::process::Stdio;
    use uuid::Uuid;

    struct Fixture {
        home: PathBuf,
        root: PathBuf,
        state: PathBuf,
        codex: CodexHome,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.home).unwrap();
        }
    }

    impl Fixture {
        fn new() -> Self {
            let home = std::env::temp_dir().join(format!("login {}", Uuid::new_v4()));
            fs::create_dir(&home).unwrap();
            let home = home.canonicalize().unwrap();
            let root = home.join("Library/Application Support/app.momo.desktop/work-host");
            let state = root.join("state/host.json");
            let codex = CodexHome::beside(&state).with_owner_home(Some(home.clone()));
            let bin = home.join("bin");
            let work = home.join("work");
            fs::create_dir(&bin).unwrap();
            fs::create_dir(&work).unwrap();
            let workspace = Uuid::new_v4();
            let config = json!({
                "server_url": "https://team.example", "workspace_id": workspace,
                "display_name": "Mac", "state_path": state, "working_directory": work,
                "tools": {"codex": {"adapter": "codex", "executable": bin.join("codex-acp"),
                                    "args": ["--ignored"]}}
            });
            let registration = json!({
                "server_url": "https://team.example", "workspace_id": workspace,
                "host_id": Uuid::new_v4(), "owner_member_id": Uuid::new_v4(),
                "scope": "member", "public_key": "fixture"
            });
            write_private_file(&root.join("workd.json"), config.to_string().as_bytes()).unwrap();
            write_private_file(&state, registration.to_string().as_bytes()).unwrap();
            assert_eq!(
                prepare_codex_home(&codex, &work),
                Err(Refusal::CodexLoginRequired)
            );
            let fake = bin.join("codex-acp");
            fs::write(&fake, r#"#!/bin/sh
bin=${0%/*}
printf '%s' "$$" >> "$bin/called"
[ "$#" = 2 ] && [ "$1" = cli ] && [ "$2" = login ] || exit 10
state="${bin%/*}/Library/Application Support/app.momo.desktop/work-host/state"
[ "$CODEX_HOME" = "$state/codex-home" ] && [ "$HOME" = "$state/codex-user-home" ] || exit 11
[ "$TMPDIR" = "$state/codex-tmp" ] && [ "$PWD" = "$TMPDIR" ] || exit 12
[ "$PATH" = "$bin:/other:/usr/bin:/bin" ] && [ "$TERM_PROGRAM" = oort ] || exit 13
[ "$TERM" = xterm-256color ] && [ "$COLORTERM" = truecolor ] && [ "$LANG" = en_US.UTF-8 ] || exit 14
[ -z "$OPENAI_API_KEY$CODEX_PATH$MOMO_WORKD_APP_DATA_DIR$CODEX_CONFIG$MOMO_WORKD_REGISTER_TOKEN" ] || exit 15
exit 37
"#).unwrap();
            fs::set_permissions(fake, fs::Permissions::from_mode(0o700)).unwrap();
            Self {
                home,
                root,
                state,
                codex,
            }
        }

        // Run the test binary again so even a bad exec cannot replace the
        // test runner. Only this test supplies a stand-in for the OS account.
        #[track_caller]
        fn check(&self, expected: i32, extra: &str) {
            let marker = self.home.join("bin/called");
            let child = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "codex_login::tests::login_contract", "--quiet"])
                .current_dir(&self.root)
                .env_clear()
                .env("HOME", &self.home)
                .env("TEST_LOGIN_CHILD", extra)
                .env("PATH", "here::/other:../up")
                .env("OPENAI_API_KEY", "fixture")
                .env("MOMO_WORKD_REGISTER_TOKEN", "fixture")
                .env("CODEX_CONFIG", "other")
                .env("CODEX_HOME", "/other")
                .env("CODEX_PATH", "/other")
                .env("MOMO_WORKD_APP_DATA_DIR", "/other")
                .stdin(Stdio::from(
                    fs::File::open(self.root.join("workd.json")).unwrap(),
                ))
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let pid = child.id();
            let output = child.wait_with_output().unwrap();
            assert!(output.stderr.is_empty(), "{output:?}");
            assert!(!String::from_utf8_lossy(&output.stdout).contains(self.home.to_str().unwrap()));
            if expected == 37 {
                assert_eq!(output.status.code(), Some(37), "{output:?}");
                assert_eq!(fs::read_to_string(&marker).unwrap(), pid.to_string());
                fs::remove_file(marker).unwrap();
            } else {
                assert!(!marker.exists(), "unexpected exec");
                assert_eq!(output.status.code(), Some(expected), "{output:?}");
            }
        }
    }

    #[test]
    fn login_contract() {
        if let Some(extra) = std::env::var_os("TEST_LOGIN_CHILD") {
            if !extra.is_empty() {
                run(std::iter::once(extra));
            }
            exec(&PathBuf::from(std::env::var_os("HOME").unwrap()));
        }

        let f = Fixture::new();
        f.check(37, "");
        for extra in ["--config", "--help", "/other", "--device-auth"] {
            f.check(BAD_ARGS, extra);
        }
        let refused = || f.check(REFUSED, "");
        let profiles = f.state.with_file_name("remote-profiles.json");
        for value in [r#"{"codex":"other"}"#, "broken"] {
            write_private_file(&profiles, value.as_bytes()).unwrap();
            refused();
        }
        fs::remove_file(profiles).unwrap();

        let auth = f.codex.home.join("auth.json");
        for path in [
            f.codex.home.join("AGENTS.md"),
            f.codex.home.join("hooks.json"),
            f.codex.user_home.join(".zshrc"),
            auth.clone(),
        ] {
            write_private_file(&path, b"fixture").unwrap();
            refused();
            fs::remove_file(path).unwrap();
        }
        symlink(f.home.join("missing"), &auth).unwrap();
        refused();
        fs::remove_file(auth).unwrap();

        let kept = f.home.join("kept");
        for path in [&f.codex.home, &f.codex.tmp, &f.codex.user_home] {
            fs::set_permissions(path, fs::Permissions::from_mode(0o750)).unwrap();
            refused();
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
            fs::rename(path, &kept).unwrap();
            refused();
            symlink(&kept, path).unwrap();
            refused();
            fs::remove_file(path).unwrap();
            fs::rename(&kept, path).unwrap();
        }
        let work = f.home.join("work");
        fs::remove_dir(&work).unwrap();
        symlink(f.state.parent().unwrap(), &work).unwrap();
        refused();
        fs::remove_file(&work).unwrap();
        fs::create_dir(work).unwrap();
        let settings = f.codex.home.join("config.toml");
        fs::rename(&settings, &kept).unwrap();
        write_private_file(&settings, b"changed").unwrap();
        refused();
        assert_eq!(fs::read(&settings).unwrap(), b"changed");
        fs::remove_file(&settings).unwrap();
        symlink(&kept, &settings).unwrap();
        refused();
        fs::remove_file(&settings).unwrap();
        fs::rename(&kept, settings).unwrap();
        for file in [&f.state, &f.root.join("workd.json")] {
            fs::rename(file, &kept).unwrap();
            symlink(&kept, file).unwrap();
            refused();
            fs::remove_file(file).unwrap();
            fs::rename(&kept, file).unwrap();
        }
        let config_path = f.root.join("workd.json");
        let raw = fs::read(&config_path).unwrap();
        for (key, value) in [
            ("workspace_id", json!(Uuid::new_v4())),
            ("state_path", json!(f.root.join("state/another.json"))),
            (
                "tools",
                json!({"claude": {"adapter":"claude", "executable": f.home.join("bin/claude")}}),
            ),
        ] {
            let mut config: serde_json::Value = serde_json::from_slice(&raw).unwrap();
            config[key] = value;
            write_private_file(&config_path, config.to_string().as_bytes()).unwrap();
            refused();
        }
        write_private_file(&config_path, &raw).unwrap();
        f.check(37, "");
        fs::remove_file(&f.state).unwrap();
        refused();
    }
}
