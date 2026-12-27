//! The app icon on this Mac (#8158, ADR-0240 D5): six the app carries and those made here, kept on this Mac only.
//!
//! An icon other than the bundle's own is worn while the app runs, through `NSApplication.applicationIconImage`. When the
//! app is not running, the Dock and Finder show the bundle's icon: the bundle is signed, so its files are never touched.
//! The choice is one small file in the app-data folder, put on again at the next launch before any window is made. It is
//! never sent to a server. The pictures made here are next to it (`app_icon_made.rs`).
//!
//! The same file asks for a fresh picture in the Dock after an update (B112): an app replaced in place kept its old icon
//! there until the Dock was restarted. The first launch of another version tells Launch Services about the bundle, wears
//! the bundle's icon for a moment and takes it off, then puts the choice on again. Those calls do reach the Dock; that
//! the Dock then draws the new icon has not been seen yet.
//!
//! Nothing here may keep the app from starting: every failure ends in the bundle's own icon.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use crate::app_icon_made::{self as made, MadeIcon};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

const CHOICE_FILE: &str = "app-icon.json";
/// The version the installed app was last launched as. Apart from the choice, and from the app-run counts, whose switch
/// deletes their file.
const LAUNCH_FILE: &str = "last-launch.json";

/// The icons the app carries, by the names the page uses (core `CUSTOMIZE_MAP.appIcon`). Any other name is refused.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Icon {
    /// The bundle's own icon.
    #[default]
    Night,
    Light,
    Dark,
    Ring,
    Ring2,
    Clear,
}

impl Icon {
    /// The picture to wear, made by `scripts/desktop/render_app_icons.sh`. The bundle's own icon has none: macOS draws
    /// that one itself, with its border and its small sizes, and a copy handed over would lose both.
    fn picture(self) -> Option<&'static [u8]> {
        match self {
            Icon::Night => None,
            Icon::Light => Some(include_bytes!("../icons/choices/mac-light.png")),
            Icon::Dark => Some(include_bytes!("../icons/choices/mac-dark.png")),
            Icon::Ring => Some(include_bytes!("../icons/choices/mac-ring.png")),
            Icon::Ring2 => Some(include_bytes!("../icons/choices/mac-ring2.png")),
            Icon::Clear => Some(include_bytes!("../icons/choices/mac-clear.png")),
        }
    }
}

/// What the app can wear: an icon it carries, or one made here, by the id of the picture it was made of.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Worn {
    Carried(Icon),
    Made(Uuid),
}

impl Default for Worn {
    fn default() -> Self {
        Worn::Carried(Icon::default())
    }
}

impl Worn {
    fn made(self) -> Option<Uuid> {
        match self {
            Worn::Carried(_) => None,
            Worn::Made(id) => Some(id),
        }
    }

    /// `false`: nothing changed. The Dock would not take it, or it was made here and its file is gone or broken.
    fn put_on(self, dir: &Path, dock: &impl Dock) -> bool {
        match self {
            Worn::Carried(icon) => dock.wear(icon.picture()),
            Worn::Made(id) => made::load(dir, id).is_some_and(|icon| dock.wear(Some(&icon))),
        }
    }
}

/// What is worn, and what was worn before it (undo goes there).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    icon: Worn,
    before: Worn,
}

#[derive(Serialize, Deserialize)]
struct Launch {
    version: String,
}

/// What the running app wears now.
#[derive(Default)]
pub struct AppIcon(Mutex<Choice>);

impl AppIcon {
    fn now(&self) -> MutexGuard<'_, Choice> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn start(&self, dir: &Path, version: &str, bundle: Option<&Path>, dock: &impl Dock) {
        *self.now() = launch(dir, version, bundle, dock);
    }

    fn set(&self, dir: &Path, icon: Worn, dock: &impl Dock) -> Result<Worn, String> {
        let mut now = self.now();
        *now = change(dir, *now, icon, dock)?;
        Ok(now.icon)
    }

    fn undo(&self, dir: &Path, dock: &impl Dock) -> Result<Worn, String> {
        let mut now = self.now();
        *now = change(dir, *now, now.before, dock)?;
        Ok(now.icon)
    }

    /// Makes an icon of the picture, keeps it and wears it. A picture that is here already is worn as it is.
    fn add(&self, dir: &Path, id: Uuid, picture: &str, dock: &impl Dock) -> Result<Worn, String> {
        let mut now = self.now();
        let is_new = !made::has(dir, id);
        if is_new {
            let icon = made::cut_base64(picture).ok_or("app-icon-not-a-picture")?;
            made::save(dir, id, &icon).map_err(|_| "app-icon-write-failed")?;
        }
        *now = change(dir, *now, Worn::Made(id), dock).inspect_err(|_| {
            if is_new {
                made::remove(dir, id);
            }
        })?;
        // One is worn, and undo goes back to the other.
        let spared = [now.icon, now.before].map(Worn::made);
        made::keep_six(dir, spared);
        Ok(now.icon)
    }
}

/// What this file does to the system, so the rules can be tested without a Dock.
trait Dock {
    /// The bundle on disk is new: Launch Services reads it again. `false`: it did not take it.
    fn announce(&self, bundle: &Path) -> bool;
    /// Wears the bundle's icon as a picture. Only a worn picture can be taken off: with nothing worn, AppKit keeps a
    /// `wear(None)` to itself and the Dock hears nothing.
    fn wear_bundle(&self);
    /// `None` is the bundle's own icon. `false`: nothing changed (not a picture, or not the main thread).
    fn wear(&self, picture: Option<&[u8]>) -> bool;
}

/// Missing, unreadable, broken or from a newer app: all the same as not there.
fn read<T: DeserializeOwned>(dir: &Path, name: &str) -> Option<T> {
    serde_json::from_slice(&std::fs::read(dir.join(name)).ok()?).ok()
}

fn write<T: Serialize>(dir: &Path, name: &str, value: &T) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let temporary = dir.join(format!("{name}.tmp"));
    std::fs::write(&temporary, serde_json::to_vec(value)?)?;
    std::fs::rename(temporary, dir.join(name))
}

/// Puts the saved icon on and says what the app wears. `bundle` is `installed_bundle`: without one there is nothing to
/// refresh, and the version is not written down, so the app in its own place still refreshes at its first launch.
fn launch(dir: &Path, version: &str, bundle: Option<&Path>, dock: &impl Dock) -> Choice {
    // No record counts as another version: that is every Mac that updates into the first build with this file.
    let is_new = || read::<Launch>(dir, LAUNCH_FILE).is_none_or(|last| last.version != version);
    if let Some(bundle) = bundle.filter(|_| is_new()) {
        // Written first, so a refresh that goes wrong is not tried again at every launch.
        let version = version.to_owned();
        if let Err(e) = write(dir, LAUNCH_FILE, &Launch { version }) {
            eprintln!("[oort] app icon: last launch not saved: {e}");
        }
        dock.announce(bundle);
        // On and off again: the bundle's icon is left to macOS, which draws it with its border.
        dock.wear_bundle();
        dock.wear(None);
    }
    let choice: Choice = read(dir, CHOICE_FILE).unwrap_or_default();
    // The bundle's own icon is there already.
    if choice.icon == Worn::default() || choice.icon.put_on(dir, dock) {
        choice
    } else {
        Choice::default()
    }
}

/// Saves the choice, then wears it. On an error the icon and the file are what they were.
fn change(dir: &Path, now: Choice, icon: Worn, dock: &impl Dock) -> Result<Choice, String> {
    let before = if icon == now.icon {
        now.before
    } else {
        now.icon
    };
    let next = Choice { icon, before };
    write(dir, CHOICE_FILE, &next).map_err(|_| "app-icon-write-failed")?;
    if !icon.put_on(dir, dock) {
        let _ = write(dir, CHOICE_FILE, &now);
        return Err("app-icon-unavailable".into());
    }
    Ok(next)
}

fn folder(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir();
    dir.map_err(|_| "app-icon-write-failed".into())
}

/// Called once, before any window is made.
pub fn start(app: &AppHandle) {
    let Ok(dir) = folder(app) else {
        return;
    };
    let version = app.package_info().version.to_string();
    let exe = std::env::current_exe().ok();
    let bundle = exe.as_deref().and_then(installed_bundle);
    app.state::<AppIcon>()
        .start(&dir, &version, bundle, &SystemDock);
}

// Plain (non-async) commands: they run on the main thread, in the order the page sent them.

/// The icon the app wears now.
#[tauri::command]
pub fn app_icon_read(state: State<'_, AppIcon>) -> Worn {
    state.now().icon
}

/// Wears one of the icons the app carries, or one made here, and remembers it.
#[tauri::command]
pub fn app_icon_set(app: AppHandle, state: State<'_, AppIcon>, icon: Worn) -> Result<Worn, String> {
    state.set(&folder(&app)?, icon, &SystemDock)
}

/// Back to the icon worn before this one.
#[tauri::command]
pub fn app_icon_undo(app: AppHandle, state: State<'_, AppIcon>) -> Result<Worn, String> {
    state.undo(&folder(&app)?, &SystemDock)
}

/// Makes an icon of a picture an agent drew (a PNG in base64, and the picture's id), keeps it here and wears it.
#[tauri::command]
pub fn app_icon_add(
    app: AppHandle,
    state: State<'_, AppIcon>,
    id: Uuid,
    picture: String,
) -> Result<Worn, String> {
    state.add(&folder(&app)?, id, &picture, &SystemDock)
}

/// The icons made here, oldest first. The one command off the main thread: it decodes up to six files and changes nothing.
#[tauri::command(async)]
pub fn app_icon_made(app: AppHandle) -> Vec<MadeIcon> {
    folder(&app).map_or_else(|_| Vec::new(), |dir| made::list(&dir))
}

struct SystemDock;

#[cfg(not(target_os = "macos"))]
impl Dock for SystemDock {
    fn announce(&self, _bundle: &Path) -> bool {
        false
    }
    fn wear_bundle(&self) {}
    fn wear(&self, _picture: Option<&[u8]>) -> bool {
        false
    }
}

#[cfg(target_os = "macos")]
impl Dock for SystemDock {
    fn announce(&self, bundle: &Path) -> bool {
        use core_foundation::base::TCFType;
        use core_foundation::url::{CFURLRef, CFURL};

        #[link(name = "CoreServices", kind = "framework")]
        extern "C" {
            fn LSRegisterURL(url: CFURLRef, update: u8) -> i32;
        }

        let Some(url) = CFURL::from_path(bundle, true) else {
            return false;
        };
        // SAFETY: `url` is a live CFURL for the whole call; the function keeps no reference to it.
        let status = unsafe { LSRegisterURL(url.as_concrete_TypeRef(), 1) };
        if status != 0 {
            eprintln!("[oort] app icon: Launch Services answered {status}");
        }
        status == 0
    }

    fn wear_bundle(&self) {
        use objc2_app_kit::{NSApplication, NSImage, NSImageNameApplicationIcon};

        let Some(mtm) = objc2::MainThreadMarker::new() else {
            return;
        };
        // SAFETY: AppKit's own constant.
        if let Some(image) = NSImage::imageNamed(unsafe { NSImageNameApplicationIcon }) {
            // SAFETY: an image, not `nil`; the app keeps its own reference to it.
            unsafe { NSApplication::sharedApplication(mtm).setApplicationIconImage(Some(&image)) };
        }
    }

    fn wear(&self, picture: Option<&[u8]>) -> bool {
        use objc2_app_kit::NSApplication;

        let Some(mtm) = objc2::MainThreadMarker::new() else {
            return false;
        };
        let image = match picture {
            None => None,
            Some(bytes) => match drawn(bytes) {
                None => return false,
                image => image,
            },
        };
        // SAFETY: `nil` is the documented way back to the bundle's icon; the app keeps its own reference to an image.
        unsafe {
            NSApplication::sharedApplication(mtm).setApplicationIconImage(image.as_deref());
        }
        true
    }
}

/// A PNG as an image, or `None` when any part of it does not decode (`NSImage` alone takes a cut-off file).
#[cfg(target_os = "macos")]
fn drawn(bytes: &[u8]) -> Option<objc2::rc::Retained<objc2_app_kit::NSImage>> {
    use objc2::AllocAnyThread;
    use objc2_app_kit::NSImage;
    use objc2_foundation::NSData;

    // Judged by its size before it is given room: a file on disk can say it is any size.
    made::pixels(bytes, 1..=1024)?;
    NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(bytes))
}

/// `<bundle>.app` for `<bundle>.app/Contents/MacOS/<exe>`. `None` for a bare binary, and for the read-only copy macOS runs
/// a quarantined download from: that path is gone after the run and must not be registered.
fn installed_bundle(exe: &Path) -> Option<&Path> {
    let bundle = exe.ancestors().nth(3)?;
    let translocated = exe
        .components()
        .any(|part| part.as_os_str() == "AppTranslocation");
    (bundle.extension()? == "app" && !translocated).then_some(bundle)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    const ALL: [Icon; 6] = [
        Icon::Night,
        Icon::Light,
        Icon::Dark,
        Icon::Ring,
        Icon::Ring2,
        Icon::Clear,
    ];

    const APP: Option<&str> = Some("/Applications/oort.app");

    /// One launch of the app in its own place.
    fn launch(dir: &Path, version: &str, dock: &FakeDock) -> Choice {
        super::launch(dir, version, APP.map(Path::new), dock)
    }

    /// Picks one of the carried icons.
    fn change(dir: &Path, now: Choice, icon: Icon, dock: &FakeDock) -> Result<Choice, String> {
        super::change(dir, now, Worn::Carried(icon), dock)
    }

    pub(crate) struct Folder(pub(crate) PathBuf);

    impl Folder {
        pub(crate) fn new(tag: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("oort-8158-icon-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            Folder(path)
        }
        pub(crate) fn put(&self, name: &str, bytes: &[u8]) {
            let path = self.0.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, bytes).unwrap();
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Writes down what the Dock was told, by icon name. One of these is one run of the app: taking the icon off when
    /// none is worn tells the Dock nothing (measured in the app, #8158).
    #[derive(Default)]
    struct FakeDock {
        told: RefCell<Vec<String>>,
        worn: Cell<bool>,
        refuses_pictures: bool,
    }

    impl Dock for FakeDock {
        fn announce(&self, bundle: &Path) -> bool {
            self.tell(format!("announce {}", bundle.display()));
            true
        }
        fn wear_bundle(&self) {
            self.worn.set(true);
            self.tell("bundle".into());
        }
        fn wear(&self, picture: Option<&[u8]>) -> bool {
            if picture.is_some() && self.refuses_pictures {
                return false;
            }
            if self.worn.replace(picture.is_some()) || picture.is_some() {
                let icon = ALL.into_iter().find(|icon| icon.picture() == picture);
                self.tell(icon.map_or("made".into(), |icon| format!("{icon:?}")));
            }
            true
        }
    }

    /// Takes a picture only when it decodes, as the real one does.
    #[derive(Default)]
    struct RealPictures(Cell<bool>);

    impl Dock for RealPictures {
        fn announce(&self, _bundle: &Path) -> bool {
            true
        }
        fn wear_bundle(&self) {}
        fn wear(&self, picture: Option<&[u8]>) -> bool {
            let taken = picture.is_none_or(|picture| made::pixels(picture, 1..=1024).is_some());
            self.0.set(taken && picture.is_some());
            taken
        }
    }

    /// A picture as the server sends one.
    fn picture_base64() -> String {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.encode(made::tests::picture(252))
    }

    impl FakeDock {
        fn tell(&self, what: String) {
            self.told.borrow_mut().push(what);
        }
        fn told(&self) -> Vec<String> {
            self.told.take()
        }
    }

    fn choice(icon: Icon, before: Icon) -> Choice {
        Choice {
            icon: Worn::Carried(icon),
            before: Worn::Carried(before),
        }
    }

    #[test]
    fn a_choice_is_worn_now_and_put_on_again_at_the_next_launch() {
        let (dir, dock) = (Folder::new("again"), FakeDock::default());
        let first = launch(&dir.0, "0.1.52", &dock);
        assert_eq!(first, Choice::default());
        dock.told();

        let ring = change(&dir.0, first, Icon::Ring, &dock).unwrap();
        assert_eq!(dock.told(), ["Ring"]);

        // The app ends: the icon lived in the process only. The next one starts from the file.
        assert_eq!(launch(&dir.0, "0.1.52", &dock), ring);
        assert_eq!(dock.told(), ["Ring"]);

        // Night is the bundle's own icon: the Dock is handed nothing to wear, now or at the next launch.
        change(&dir.0, ring, Icon::Night, &dock).unwrap();
        assert_eq!(dock.told(), ["Night"]);
        assert_eq!(launch(&dir.0, "0.1.52", &dock).icon, Worn::default());
        assert_eq!(dock.told(), [""; 0]);
    }

    #[test]
    fn undo_goes_back_to_the_icon_before_even_after_a_restart() {
        let (dir, dock) = (Folder::new("undo"), FakeDock::default());
        let light = change(&dir.0, Choice::default(), Icon::Light, &dock).unwrap();
        let clear = change(&dir.0, light, Icon::Clear, &dock).unwrap();
        // Picking the worn one again is not a step to undo.
        let clear = change(&dir.0, clear, Icon::Clear, &dock).unwrap();
        assert_eq!(clear, choice(Icon::Clear, Icon::Light));

        let restarted = launch(&dir.0, "0.1.52", &dock);
        let back = super::change(&dir.0, restarted, restarted.before, &dock).unwrap();
        assert_eq!(back, choice(Icon::Light, Icon::Clear));
    }

    #[test]
    fn a_broken_choice_file_is_quietly_night() {
        let dock = FakeDock::default();
        for (tag, bytes) in [
            ("empty", &b""[..]),
            ("noise", b"\x89PNG\r\n\x1a\n\0\xff"),
            ("cut", b"{\"icon\":\"ri"),
            ("shape", b"[\"ring\"]"),
            ("unknown", b"{\"icon\":\"gold\",\"before\":\"night\"}"),
            ("path", b"{\"icon\":\"../../ring\",\"before\":\"night\"}"),
            (
                "gone",
                b"{\"icon\":\"00000000-0000-4000-8000-000000008158\",\"before\":\"night\"}",
            ),
        ] {
            let dir = Folder::new(tag);
            dir.put(CHOICE_FILE, bytes);
            dir.put(LAUNCH_FILE, b"{\"version\":\"0.1.52\"}");
            assert_eq!(launch(&dir.0, "0.1.52", &dock), Choice::default(), "{tag}");
            assert_eq!(dock.told(), [""; 0], "{tag}");
        }
        // A folder where the file should be.
        let dir = Folder::new("folder");
        std::fs::create_dir_all(dir.0.join(CHOICE_FILE)).unwrap();
        assert_eq!(launch(&dir.0, "0.1.52", &dock), Choice::default());
    }

    #[test]
    fn a_picture_that_cannot_be_worn_leaves_night_at_launch_and_the_old_icon_on_a_pick() {
        let dir = Folder::new("refused");
        change(&dir.0, Choice::default(), Icon::Ring2, &FakeDock::default()).unwrap();
        let saved = std::fs::read(dir.0.join(CHOICE_FILE)).unwrap();

        let dock = FakeDock {
            refuses_pictures: true,
            ..FakeDock::default()
        };
        assert_eq!(launch(&dir.0, "0.1.52", &dock), Choice::default());
        let worn = choice(Icon::Ring2, Icon::Night);
        assert!(change(&dir.0, worn, Icon::Light, &dock).is_err());
        assert_eq!(std::fs::read(dir.0.join(CHOICE_FILE)).unwrap(), saved);
    }

    #[test]
    fn a_choice_that_cannot_be_saved_is_not_worn() {
        let (dir, dock) = (Folder::new("unsaved"), FakeDock::default());
        // The app-data folder's place is taken by a file.
        std::fs::write(&dir.0, b"x").unwrap();
        assert!(change(&dir.0, Choice::default(), Icon::Ring, &dock).is_err());
        assert_eq!(dock.told(), [""; 0]);
        // And the app still starts.
        assert_eq!(launch(&dir.0, "0.1.52", &dock), Choice::default());
        std::fs::remove_file(&dir.0).unwrap();
    }

    const REFRESH: [&str; 3] = ["announce /Applications/oort.app", "bundle", "Night"];

    #[test]
    fn the_dock_is_refreshed_once_per_version_before_the_choice_goes_on() {
        let dir = Folder::new("version");
        let told = |version: &str| {
            let dock = FakeDock::default();
            launch(&dir.0, version, &dock);
            dock.told()
        };
        // Updating into the first build that keeps this record.
        assert_eq!(told("0.1.52"), REFRESH);
        assert_eq!(told("0.1.52"), [""; 0]);

        change(&dir.0, Choice::default(), Icon::Dark, &FakeDock::default()).unwrap();
        let refreshed_then_dark = [&REFRESH[..], &["Dark"]].concat();
        assert_eq!(told("0.1.53"), refreshed_then_dark);
        assert_eq!(told("0.1.53"), ["Dark"]);

        // A broken record is no record.
        dir.put(LAUNCH_FILE, b"0.1.53");
        assert_eq!(told("0.1.53"), refreshed_then_dark);
    }

    /// A new download opened where it landed, before it replaces the app in its own place.
    #[test]
    fn an_app_out_of_its_place_leaves_the_refresh_to_the_one_in_place() {
        let (dir, dock) = (Folder::new("elsewhere"), FakeDock::default());
        let ring = change(&dir.0, Choice::default(), Icon::Ring, &dock).unwrap();
        let before = b"{\"version\":\"0.1.51\"}";
        dir.put(LAUNCH_FILE, before);
        dock.told();
        assert_eq!(super::launch(&dir.0, "0.1.52", None, &dock), ring);
        assert_eq!(dock.told(), ["Ring"]);
        assert_eq!(std::fs::read(dir.0.join(LAUNCH_FILE)).unwrap(), before);

        launch(&dir.0, "0.1.52", &dock);
        assert_eq!(dock.told()[..3], REFRESH);
    }

    #[test]
    fn the_app_remembers_what_it_put_on_at_launch_on_a_pick_and_on_undo() {
        let (dir, dock) = (Folder::new("state"), FakeDock::default());
        change(&dir.0, choice(Icon::Dark, Icon::Night), Icon::Ring, &dock).unwrap();
        dock.told();

        let state = AppIcon::default();
        state.start(&dir.0, "0.1.52", None, &dock);
        assert_eq!(*state.now(), choice(Icon::Ring, Icon::Dark));

        let [clear, ring] = [Icon::Clear, Icon::Ring].map(Worn::Carried);
        assert_eq!(state.set(&dir.0, clear, &dock), Ok(clear));
        assert_eq!(*state.now(), choice(Icon::Clear, Icon::Ring));
        assert_eq!(state.undo(&dir.0, &dock), Ok(ring));
        assert_eq!(*state.now(), choice(Icon::Ring, Icon::Clear));
        assert_eq!(dock.told(), ["Ring", "Clear", "Ring"]);
        assert_eq!(read(&dir.0, CHOICE_FILE), Some(*state.now()));
    }

    fn id(number: u128) -> Uuid {
        Uuid::from_u128(0x8158_0000_4000_8000_0000_0000_0000 + number)
    }

    fn file_of(dir: &Folder, id: Uuid) -> PathBuf {
        dir.0.join(format!("app-icons/{id}.png"))
    }

    #[test]
    fn an_icon_made_here_is_kept_worn_and_put_on_again_at_the_next_launch() {
        let (dir, dock, state) = (Folder::new("made"), FakeDock::default(), AppIcon::default());
        let (fox, owl) = (id(1), id(2));
        state.set(&dir.0, Worn::Carried(Icon::Ring), &dock).unwrap();
        for icon in [fox, owl] {
            let added = state.add(&dir.0, icon, &picture_base64(), &dock);
            assert_eq!(added, Ok(Worn::Made(icon)));
        }
        assert_eq!(dock.told(), ["Ring", "made", "made"]);

        // The next run reads both from the file, wears the one, and undo knows the other.
        let next = AppIcon::default();
        next.start(&dir.0, "0.1.53", None, &dock);
        assert_eq!(next.now().icon, Worn::Made(owl));
        assert_eq!(next.undo(&dir.0, &dock), Ok(Worn::Made(fox)));
        assert_eq!(
            next.set(&dir.0, Worn::default(), &dock),
            Ok(Worn::default())
        );
        assert_eq!(next.undo(&dir.0, &dock), Ok(Worn::Made(fox)));
        assert_eq!(dock.told(), ["made", "made", "Night", "made"]);

        // The same picture again is the icon that is here, not one more.
        let before = std::fs::metadata(file_of(&dir, owl)).unwrap().modified();
        let again = next.add(&dir.0, owl, &picture_base64(), &dock);
        assert_eq!(again, Ok(Worn::Made(owl)));
        let after = std::fs::metadata(file_of(&dir, owl)).unwrap().modified();
        assert_eq!(before.unwrap(), after.unwrap());
        // …unless its file is broken by now.
        std::fs::write(file_of(&dir, owl), b"cut").unwrap();
        next.add(&dir.0, owl, &picture_base64(), &dock).unwrap();
        assert!(made::has(&dir.0, owl));
    }

    /// Whatever became of the file, the app starts, and it starts as night.
    #[test]
    fn an_app_starts_as_night_when_its_made_icon_is_gone_or_broken() {
        let whole = made::cut_base64(&picture_base64()).unwrap();
        let mut vast = whole.clone();
        vast[16..24].copy_from_slice(&[0, 1, 0, 0, 0, 1, 0, 0]); // says it is 65536 x 65536
        let icon = id(3);
        for (tag, bytes) in [
            ("made-gone", None),
            ("made-empty", Some(&b""[..])),
            ("made-text", Some(b"not a picture")),
            ("made-cut", Some(&whole[..whole.len() / 2])),
            ("made-vast", Some(&vast)),
        ] {
            let dir = Folder::new(tag);
            dir.put(
                CHOICE_FILE,
                format!("{{\"icon\":\"{icon}\",\"before\":\"ring\"}}").as_bytes(),
            );
            if let Some(bytes) = bytes {
                dir.put(&format!("app-icons/{icon}.png"), bytes);
            }
            let dock = RealPictures::default();
            assert_eq!(
                super::launch(&dir.0, "0.1.53", None, &dock),
                Choice::default(),
                "{tag}"
            );
            assert!(!dock.0.get(), "{tag}: nothing is worn");
        }
        // A folder where the picture should be.
        let dir = Folder::new("made-folder");
        dir.put(
            CHOICE_FILE,
            format!("{{\"icon\":\"{icon}\",\"before\":\"ring\"}}").as_bytes(),
        );
        std::fs::create_dir_all(file_of(&dir, icon)).unwrap();
        assert_eq!(
            launch(&dir.0, "0.1.53", &FakeDock::default()),
            Choice::default()
        );
    }

    #[test]
    fn six_made_icons_are_kept_and_never_without_the_worn_one_or_the_one_before() {
        let (dir, dock, state) = (Folder::new("six"), FakeDock::default(), AppIcon::default());
        let add = |number: u128| {
            state
                .add(&dir.0, id(number), &picture_base64(), &dock)
                .unwrap();
            let saved = std::time::UNIX_EPOCH + std::time::Duration::from_secs(number as u64);
            let file = std::fs::File::options()
                .write(true)
                .open(file_of(&dir, id(number)));
            file.unwrap().set_modified(saved).unwrap();
        };
        let kept = || {
            (1..=9)
                .filter(|number| made::has(&dir.0, id(*number)))
                .collect::<Vec<_>>()
        };
        (1..=6).for_each(add);
        assert_eq!(kept(), [1, 2, 3, 4, 5, 6]);
        // The oldest goes…
        add(7);
        assert_eq!(kept(), [2, 3, 4, 5, 6, 7]);
        // …but not when it is worn, and not when undo would go back to it.
        state.set(&dir.0, Worn::Made(id(2)), &dock).unwrap();
        add(8);
        assert_eq!(kept(), [2, 4, 5, 6, 7, 8]);
        assert_eq!(state.undo(&dir.0, &dock), Ok(Worn::Made(id(2))));
        add(9);
        assert_eq!(kept(), [2, 5, 6, 7, 8, 9]);
    }

    #[test]
    fn what_cannot_be_made_or_worn_leaves_nothing_behind() {
        let dir = Folder::new("left");
        let ring = choice(Icon::Ring, Icon::Night);
        let state = AppIcon(Mutex::new(ring));
        let refuses = FakeDock {
            refuses_pictures: true,
            ..FakeDock::default()
        };
        let dock = FakeDock::default();
        assert!(state
            .add(&dir.0, id(1), "bm90IGEgcGljdHVyZQ==", &dock)
            .is_err());
        assert!(state.add(&dir.0, id(1), "not base64!", &dock).is_err());
        assert!(state
            .add(&dir.0, id(1), &picture_base64(), &refuses)
            .is_err());
        assert!(state.set(&dir.0, Worn::Made(id(1)), &dock).is_err());
        assert_eq!(*state.now(), ring);
        assert!(!file_of(&dir, id(1)).exists());
        assert_eq!(dock.told(), [""; 0]);
    }

    /// Tauri makes the config's windows before it calls `setup`, so the place ahead of them is between `build` and
    /// `run`. No test can open a window, so this reads the lines that put it there, for macOS and not commented out.
    #[test]
    fn the_icon_goes_on_between_build_and_run() {
        let source = include_str!("lib.rs").lines().map(str::trim);
        let lines: Vec<&str> = source.filter(|line| !line.starts_with("//")).collect();
        let at = |text: &str| {
            let found = lines.iter().position(|line| *line == text);
            found.unwrap_or_else(|| panic!("no {text}"))
        };
        let start = at("app_icon::start(_app.handle());");
        assert_eq!(lines[start - 1], "#[cfg(target_os = \"macos\")]");
        assert!(at(".build(context())") < start && start < at(".run(|_app, _event| {"));
    }

    #[test]
    fn each_name_wears_the_file_of_that_name() {
        let choices = Path::new(env!("CARGO_MANIFEST_DIR")).join("icons/choices");
        for icon in ALL {
            let name = serde_json::to_value(icon).unwrap();
            let file = choices.join(format!("mac-{}.png", name.as_str().unwrap()));
            // Night has no file: it is the bundle's own icon.
            assert!(
                std::fs::read(file).ok().as_deref() == icon.picture(),
                "{icon:?}"
            );
        }
    }

    /// Launch Services refuses a folder that is not an app, and nothing is registered. An answer without asking is `true`.
    #[cfg(target_os = "macos")]
    #[test]
    fn launch_services_is_really_asked() {
        let dir = Folder::new("not-an-app");
        std::fs::create_dir_all(&dir.0).unwrap();
        assert!(!SystemDock.announce(&dir.0));
        assert!(!SystemDock.announce(&dir.0.join("missing.app")));
    }

    #[test]
    fn only_the_names_the_app_carries_are_accepted() {
        let named = |name: &str| serde_json::from_value::<Icon>(name.into()).ok();
        assert_eq!(
            ["night", "light", "dark", "ring", "ring2", "clear"].map(named),
            ALL.map(Some)
        );
        let worn = |name: &str| serde_json::from_value::<Worn>(name.into()).ok();
        for name in [
            "",
            "Night",
            "NIGHT",
            "ring3",
            "make",
            "night ",
            "../ring",
            "../00000000-0000-4000-8000-000000008158",
            "00000000-0000-4000-8000-000000008158.png",
        ] {
            assert_eq!(named(name), None, "{name}");
            assert_eq!(worn(name), None, "{name}");
        }
        assert_eq!(worn("ring"), Some(Worn::Carried(Icon::Ring)));
        assert_eq!(worn(&id(1).to_string()), Some(Worn::Made(id(1))));
        // The page is told the same names it sends.
        for icon in [Worn::Carried(Icon::Ring2), Worn::Made(id(1))] {
            let name = serde_json::to_value(icon).unwrap();
            assert_eq!(worn(name.as_str().unwrap()), Some(icon));
        }
    }

    #[test]
    fn only_an_installed_bundle_is_announced() {
        let bundle = |exe: &str| {
            installed_bundle(Path::new(exe)).map(|path| path.to_string_lossy().into_owned())
        };
        assert_eq!(
            bundle("/Applications/oort.app/Contents/MacOS/momo-desktop").as_deref(),
            Some("/Applications/oort.app")
        );
        assert_eq!(bundle("/work/target/debug/momo-desktop"), None);
        assert_eq!(bundle("/momo-desktop"), None);
        assert_eq!(
            bundle("/private/var/folders/a/b/T/AppTranslocation/C0/d/oort.app/Contents/MacOS/momo-desktop"),
            None
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn every_carried_picture_draws_and_a_broken_one_does_not() {
        for icon in ALL {
            let Some(picture) = icon.picture() else {
                assert_eq!(icon, Icon::Night);
                continue;
            };
            assert!(drawn(picture).is_some(), "{icon:?}");
            assert!(drawn(&picture[..picture.len() / 2]).is_none(), "{icon:?}");
        }
        assert!(drawn(b"").is_none());
        assert!(drawn(b"not a picture").is_none());
    }

    #[test]
    fn the_commands_answer_the_local_main_window_only() {
        let mut context = crate::context();
        let authority = context.runtime_authority_mut();
        let remote = tauri::ipc::Origin::Remote {
            url: "https://example.invalid".parse().unwrap(),
        };
        for command in [
            "app_icon_read",
            "app_icon_set",
            "app_icon_undo",
            "app_icon_add",
            "app_icon_made",
        ] {
            let allowed = |label: &str, origin: &tauri::ipc::Origin| {
                authority
                    .resolve_access(command, label, label, origin)
                    .is_some()
            };
            assert_eq!(
                allowed("main", &tauri::ipc::Origin::Local),
                cfg!(target_os = "macos"),
                "{command}"
            );
            assert!(!allowed("other", &tauri::ipc::Origin::Local), "{command}");
            assert!(!allowed("main", &remote), "{command}");
        }
    }
}
