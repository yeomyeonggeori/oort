// The `oort` command-line tool this app carries (ADR-0190 D3-o, ADR-0216 D11, #8080): where it is, when the app may
// use it, and the menu item that links it into the person's `~/.local/bin`.
//
// **One path, from one place.** The tool is in the app bundle, and its path is worked out from the app's own executable.
// PATH, environment variables, settings and the webview have no say, not even in a debug build. The path ends up in
// people's coding-tool settings, so `HELPER_BUNDLE` and `EXECUTABLE` are a promise (`shell_contract.rs` pins them to
// `tauri.conf.json`; `scripts/tests/test_oort_cli_helper.sh` pins the bundle and its signing).
//
// **The menu item** (「명령줄 도구 설치」) makes one symlink. It asks for no password, replaces nothing, edits no shell
// file and runs nothing. Its words come from the page's catalog with the rest of the menu (`locale.rs`).

use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

use tauri::Manager;

use crate::agent_port;
use crate::locale::CliLabels;

/// The helper bundle, relative to the app's `Contents` folder (`scripts/desktop/build_oort_cli_helper.sh` builds it).
pub const HELPER_BUNDLE: &str = "Helpers/oort-cli.app";
/// The tool's file name in the helper bundle, and the link's.
pub const EXECUTABLE: &str = "oort";
/// Where the menu item puts the link, under the person's home.
pub const LINK_DIR: &str = ".local/bin";
/// The menu item. The tray's menu shares the app's one event stream, and ignores ids it does not know.
pub const MENU_ID: &str = "app.install-oort";

/// Why the app does not use the tool it carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// This build carries none (`cargo tauri dev`).
    Missing,
    /// The app was moved while it runs: its executable is not where it started.
    AppMoved,
    /// macOS runs the app from its read-only temporary place, or it was opened inside a disk image: the path is gone
    /// after the app closes.
    TemporaryPlace,
    /// A folder name a tool's settings could misread, or a file another account can change (ADR-0190 D3-h).
    PathNotAllowed,
}

/// `<app>/Contents/Helpers/oort-cli.app/Contents/MacOS/oort` for the app executable `<app>/Contents/MacOS/<exe>`.
pub fn path_for(app_exe: &Path) -> Option<PathBuf> {
    let contents = app_exe.parent()?.parent()?;
    Some(
        contents
            .join(HELPER_BUNDLE)
            .join("Contents/MacOS")
            .join(EXECUTABLE),
    )
}

/// The tool of the app whose executable is `app_exe`, if the app may run it and write its path into a tool's settings.
pub fn locate_from(
    app_exe: &Path,
    uid: u32,
    read_only: impl Fn(&Path) -> bool,
) -> Result<PathBuf, Refusal> {
    let app_exe = std::fs::canonicalize(app_exe).map_err(|_| Refusal::AppMoved)?;
    let tool = path_for(&app_exe).ok_or(Refusal::Missing)?;
    if std::fs::symlink_metadata(&tool).is_err() {
        return Err(Refusal::Missing);
    }
    // Before the path rule: a temporary place passes it.
    if is_translocated(&tool) || read_only(&tool) {
        return Err(Refusal::TemporaryPlace);
    }
    if !agent_port::helper_location_ok(&tool, uid) {
        return Err(Refusal::PathNotAllowed);
    }
    Ok(tool)
}

/// This app's tool, looked at now.
pub fn locate() -> Result<PathBuf, Refusal> {
    let app_exe = std::env::current_exe().map_err(|_| Refusal::AppMoved)?;
    // SAFETY: `getuid` takes nothing and cannot fail.
    locate_from(&app_exe, unsafe { libc::getuid() }, on_read_only_disk)
}

/// Gatekeeper's App Translocation runs a quarantined app from `…/AppTranslocation/<uuid>/d/<name>.app`.
fn is_translocated(path: &Path) -> bool {
    path.components()
        .any(|part| part == Component::Normal(OsStr::new("AppTranslocation")))
}

fn on_read_only_disk(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut facts = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `path` is NUL-terminated and `facts` is a `statfs` the call fills when it answers 0.
    if unsafe { libc::statfs(path.as_ptr(), facts.as_mut_ptr()) } != 0 {
        return false;
    }
    // SAFETY: filled, by the check above.
    let flags = unsafe { facts.assume_init() }.f_flags;
    flags & libc::MNT_RDONLY as u32 != 0
}

// ---- the menu item -----------------------------------------------------------------------------

/// The words of the menu on screen, for the click.
#[derive(Default)]
pub struct MenuWords(std::sync::Mutex<Option<CliLabels>>);

impl MenuWords {
    pub fn set(&self, words: CliLabels) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(words);
    }

    fn get(&self) -> Option<CliLabels> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Linked,
    /// The link was already there and leads to this app's tool.
    Already,
    Refused(Refusal),
    /// Something else has the name: a file, or a link that leads elsewhere (an app that was moved leaves one).
    Taken,
    /// The folder or the link could not be made.
    NoLink,
}

/// Link `tool` as `~/.local/bin/oort`. What has the name already stays as it is.
pub fn link(tool: &Path, home: &Path) -> Outcome {
    let folder = home.join(LINK_DIR);
    if std::fs::create_dir_all(&folder).is_err() {
        return Outcome::NoLink;
    }
    let link = folder.join(EXECUTABLE);
    match std::os::unix::fs::symlink(tool, &link) {
        Ok(()) => Outcome::Linked,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            match std::fs::read_link(&link) {
                Ok(target) if target == tool => Outcome::Already,
                _ => Outcome::Taken,
            }
        }
        Err(_) => Outcome::NoLink,
    }
}

/// Whether the PATH this app was started with has the link's folder. An app opened from the Finder gets launchd's
/// short PATH and the login shell is not asked (`harness_path.rs`), so "no" only means "not known": the hint is worded
/// for that.
fn known_on_path(home: &Path, inherited: Option<&OsStr>) -> bool {
    let folder = home.join(LINK_DIR);
    inherited.is_some_and(|path| std::env::split_paths(path).any(|dir| dir == folder))
}

/// The answer to the click: a title and at most one line under it.
fn answer(outcome: Outcome, on_path: bool, words: &CliLabels) -> (String, String) {
    let (title, line) = match outcome {
        Outcome::Linked | Outcome::Already => (
            if outcome == Outcome::Linked {
                &words.done
            } else {
                &words.already
            },
            (!on_path).then_some(&words.path_hint),
        ),
        Outcome::Taken => (&words.failed, Some(&words.taken)),
        Outcome::NoLink => (&words.failed, Some(&words.no_link)),
        Outcome::Refused(Refusal::AppMoved) => (&words.failed, Some(&words.reopen_app)),
        Outcome::Refused(Refusal::TemporaryPlace | Refusal::PathNotAllowed) => {
            (&words.failed, Some(&words.move_app))
        }
        // The item is not in the menu then; nothing to add if it was clicked at that very moment.
        Outcome::Refused(Refusal::Missing) => (&words.failed, None),
    };
    (title.clone(), line.cloned().unwrap_or_default())
}

/// The item is in the menu of an app that carries the tool, also where it cannot be used: the click says why.
pub fn in_menu() -> bool {
    locate() != Err(Refusal::Missing)
}

pub fn on_menu_event(app: &tauri::AppHandle, id: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    if id != MENU_ID {
        return;
    }
    let Some(words) = app.state::<MenuWords>().get() else {
        return;
    };
    let home = app.path().home_dir().unwrap_or_default();
    let outcome = match locate() {
        Err(refusal) => Outcome::Refused(refusal),
        Ok(_) if !home.is_absolute() => Outcome::NoLink,
        Ok(tool) => link(&tool, &home),
    };
    let on_path = known_on_path(&home, std::env::var_os("PATH").as_deref());
    let (title, line) = answer(outcome, on_path, &words);
    // `show` returns at once; the blocking form would hold the main thread this runs on.
    app.dialog()
        .message(line)
        .title(title)
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCustom(words.ok))
        .show(|_| {});
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    /// A made-up app in a folder of its own. The temp folder is under `/var`, a link: the path rule wants the real one.
    struct Sandbox(PathBuf);

    impl Sandbox {
        fn new(name: &str) -> Self {
            let root =
                std::env::temp_dir().join(format!("oort-8080-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            Self(root.canonicalize().unwrap())
        }

        /// `<root>/<folder>/oort.app` with an executable and, unless `bare`, the tool; its executable's path.
        fn app(&self, folder: &str, bare: bool) -> PathBuf {
            let exe = self
                .0
                .join(folder)
                .join("oort.app/Contents/MacOS/momo-desktop");
            put(&exe);
            if !bare {
                put(&path_for(&exe).unwrap());
            }
            exe
        }
    }

    impl Drop for Sandbox {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn put(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "#!/bin/sh\nexit 0\n").unwrap();
        mode(path, 0o755);
    }

    fn mode(path: &Path, mode: u32) {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    fn look(exe: &Path) -> Result<PathBuf, Refusal> {
        locate_from(exe, unsafe { libc::getuid() }, |_| false)
    }

    #[test]
    fn the_tool_is_found_from_the_apps_own_executable() {
        let sandbox = Sandbox::new("found");
        let exe = sandbox.app("Applications", false);
        let tool = sandbox
            .0
            .join("Applications/oort.app/Contents/Helpers/oort-cli.app/Contents/MacOS/oort");
        assert_eq!(look(&exe), Ok(tool.clone()));
        // Started through a link: the path is the app's, not the link's.
        let shortcut = sandbox.0.join("shortcut");
        symlink(&exe, &shortcut).unwrap();
        assert_eq!(look(&shortcut), Ok(tool));

        let bare = sandbox.app("dev", true);
        assert_eq!(look(&bare), Err(Refusal::Missing));
    }

    #[test]
    fn an_app_that_moved_while_it_runs_is_refused_and_its_new_place_works() {
        let sandbox = Sandbox::new("moved");
        let started = sandbox.app("Downloads", false);
        assert!(look(&started).is_ok());
        std::fs::rename(sandbox.0.join("Downloads"), sandbox.0.join("Applications")).unwrap();
        assert_eq!(look(&started), Err(Refusal::AppMoved));
        let now = sandbox
            .0
            .join("Applications/oort.app/Contents/MacOS/momo-desktop");
        assert!(look(&now).is_ok());
    }

    #[test]
    fn a_temporary_place_is_refused_although_the_path_rule_takes_it() {
        let sandbox = Sandbox::new("temporary");
        let uid = unsafe { libc::getuid() };
        let exe = sandbox.app("T/AppTranslocation/0A1B/d", false);
        assert!(agent_port::helper_location_ok(
            &path_for(&exe).unwrap(),
            uid
        ));
        assert_eq!(look(&exe), Err(Refusal::TemporaryPlace));

        // Inside a disk image: any name, but nothing can be written there.
        let exe = sandbox.app("Volumes/oort", false);
        assert_eq!(
            locate_from(&exe, uid, |_| true),
            Err(Refusal::TemporaryPlace)
        );
        assert!(look(&exe).is_ok());
    }

    #[test]
    fn a_read_only_disk_is_told_from_a_writable_one() {
        // The sealed system volume, on every Mac.
        assert!(on_read_only_disk(Path::new("/usr/bin/true")));
        assert!(!on_read_only_disk(&std::env::temp_dir()));
    }

    #[test]
    fn a_path_a_tool_could_misread_or_another_account_could_change_is_refused() {
        let sandbox = Sandbox::new("rule");
        for folder in ["My Apps", "a$b", "it's", "앱"] {
            let exe = sandbox.app(folder, false);
            assert_eq!(look(&exe), Err(Refusal::PathNotAllowed), "{folder}");
        }

        let exe = sandbox.app("writable", false);
        mode(&path_for(&exe).unwrap(), 0o775);
        assert_eq!(look(&exe), Err(Refusal::PathNotAllowed));

        let exe = sandbox.app("open", false);
        mode(&sandbox.0.join("open"), 0o777);
        assert_eq!(look(&exe), Err(Refusal::PathNotAllowed));

        let exe = sandbox.app("linked", true);
        let tool = path_for(&exe).unwrap();
        std::fs::create_dir_all(tool.parent().unwrap()).unwrap();
        symlink("/usr/bin/true", &tool).unwrap();
        assert_eq!(look(&exe), Err(Refusal::PathNotAllowed));
    }

    #[test]
    fn the_link_is_made_once_and_leads_to_the_tool() {
        let sandbox = Sandbox::new("link");
        let tool = path_for(&sandbox.app("Applications", false)).unwrap();
        let home = sandbox.0.join("home");
        std::fs::create_dir(&home).unwrap();
        assert_eq!(link(&tool, &home), Outcome::Linked);
        assert_eq!(
            std::fs::read_link(home.join(".local/bin/oort")).unwrap(),
            tool
        );
        assert_eq!(link(&tool, &home), Outcome::Already);
    }

    #[test]
    fn what_has_the_name_already_stays_as_it_is() {
        let sandbox = Sandbox::new("taken");
        let tool = path_for(&sandbox.app("Applications", false)).unwrap();
        let other = path_for(&sandbox.app("Other", false)).unwrap();
        let gone = sandbox
            .0
            .join("Gone/oort.app/Contents/Helpers/oort-cli.app/Contents/MacOS/oort");
        // Another copy of the app, and the place this app was moved from.
        for (name, target) in [("other", &other), ("gone", &gone)] {
            let home = sandbox.0.join(name);
            std::fs::create_dir_all(home.join(LINK_DIR)).unwrap();
            let at = home.join(".local/bin/oort");
            symlink(target, &at).unwrap();
            assert_eq!(link(&tool, &home), Outcome::Taken, "{name}");
            assert_eq!(&std::fs::read_link(&at).unwrap(), target, "{name}");
        }

        let home = sandbox.0.join("file");
        std::fs::create_dir_all(home.join(LINK_DIR)).unwrap();
        std::fs::write(home.join(".local/bin/oort"), "mine").unwrap();
        assert_eq!(link(&tool, &home), Outcome::Taken);
        assert_eq!(
            std::fs::read(home.join(".local/bin/oort")).unwrap(),
            b"mine"
        );

        // `~/.local` is a file: nothing to make the folder in.
        let home = sandbox.0.join("no-folder");
        std::fs::create_dir(&home).unwrap();
        std::fs::write(home.join(".local"), "").unwrap();
        assert_eq!(link(&tool, &home), Outcome::NoLink);
    }

    #[test]
    fn the_hint_is_left_out_only_when_the_folder_is_known_to_be_on_the_path() {
        let home = Path::new("/Users/someone");
        let has = |path: &str| known_on_path(home, Some(OsStr::new(path)));
        assert!(has("/usr/bin:/Users/someone/.local/bin"));
        assert!(!has("/usr/bin:/bin:/usr/sbin:/sbin"));
        assert!(!has("/Users/someone/.local/bin2"));
        assert!(!known_on_path(home, None));
    }

    #[test]
    fn every_answer_says_what_to_do() {
        let words = CliLabels {
            install: "install".into(),
            done: "done".into(),
            already: "already".into(),
            failed: "failed".into(),
            path_hint: "hint".into(),
            taken: "taken".into(),
            move_app: "move".into(),
            reopen_app: "reopen".into(),
            no_link: "no-link".into(),
            ok: "ok".into(),
        };
        for (outcome, on_path, title, line) in [
            (Outcome::Linked, false, "done", "hint"),
            (Outcome::Linked, true, "done", ""),
            (Outcome::Already, false, "already", "hint"),
            (Outcome::Taken, false, "failed", "taken"),
            (Outcome::NoLink, false, "failed", "no-link"),
            (
                Outcome::Refused(Refusal::AppMoved),
                false,
                "failed",
                "reopen",
            ),
            (
                Outcome::Refused(Refusal::TemporaryPlace),
                false,
                "failed",
                "move",
            ),
            (
                Outcome::Refused(Refusal::PathNotAllowed),
                false,
                "failed",
                "move",
            ),
        ] {
            assert_eq!(
                answer(outcome, on_path, &words),
                (title.to_string(), line.to_string()),
                "{outcome:?}"
            );
        }
    }
}
