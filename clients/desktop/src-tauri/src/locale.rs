//! Installation-wide language in the existing app-data root (ADR-0213 §5).
//! No account data, paths or UI copy are accepted from the webview.
use serde::Deserialize;
use std::path::Path;
use tauri::{
    menu::{Menu, PredefinedMenuItem as Item, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID},
    Manager,
};

const PREFERENCE_FILE: &str = "locale-preference.json";

pub(crate) const SUPPORTED_LOCALES: [&str; 7] = [
    "ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR",
];

fn valid_preference(value: &str) -> bool {
    value == "system" || SUPPORTED_LOCALES.contains(&value)
}

/// Match a single BCP-47 language tag (or POSIX locale like `en_US.UTF-8`) onto
/// one of the seven supported catalogs, using the same rules as core `i18n/locale.ts`.
pub(crate) fn match_locale_tag(tag: &str) -> Option<&'static str> {
    let cleaned = tag.split(['.', '@']).next()?.trim();
    if cleaned.is_empty() {
        return None;
    }
    let parts: Vec<&str> = cleaned
        .split(['-', '_'])
        .filter(|p| !p.is_empty())
        .collect();
    let lang = parts.first()?.to_ascii_lowercase();
    match lang.as_str() {
        "ko" => Some("ko-KR"),
        "en" => Some("en-US"),
        "ja" => Some("ja-JP"),
        "es" => Some("es-419"),
        "fr" => Some("fr-FR"),
        "zh" => {
            let is_hant = parts.iter().skip(1).any(|part| {
                part.eq_ignore_ascii_case("hant")
                    || part.eq_ignore_ascii_case("tw")
                    || part.eq_ignore_ascii_case("hk")
                    || part.eq_ignore_ascii_case("mo")
            });
            Some(if is_hant { "zh-Hant" } else { "zh-Hans" })
        }
        _ => None,
    }
}

/// Resolve the stored preference (`"system"` or one of the 7 locales) and OS
/// preferred languages to an exact supported catalog locale, defaulting to `"en-US"`.
pub(crate) fn resolve_effective_locale(
    preference: &str,
    system_languages: &[String],
) -> &'static str {
    if let Some(&explicit) = SUPPORTED_LOCALES.iter().find(|&&loc| loc == preference) {
        return explicit;
    }
    for tag in system_languages {
        if let Some(matched) = match_locale_tag(tag) {
            return matched;
        }
    }
    "en-US"
}

#[cfg(target_os = "macos")]
fn system_preferred_languages() -> Vec<String> {
    use objc2::rc::Retained;
    use objc2::runtime::AnyClass;
    use objc2_foundation::{NSArray, NSString};

    let mut out = Vec::new();
    if let Some(cls) = AnyClass::get(c"NSLocale") {
        // SAFETY: `+[NSLocale preferredLanguages]` is a standard Foundation class
        // method returning an `NSArray<NSString *> *` (never mutates global state).
        let langs: Option<Retained<NSArray<NSString>>> =
            unsafe { objc2::msg_send![cls, preferredLanguages] };
        if let Some(array) = langs {
            for item in array.iter() {
                out.push(item.to_string());
            }
        }
    }
    if out.is_empty() {
        for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(val) = std::env::var(key) {
                if !val.trim().is_empty() {
                    out.push(val);
                }
            }
        }
    }
    out
}

#[cfg(not(target_os = "macos"))]
fn system_preferred_languages() -> Vec<String> {
    let mut out = Vec::new();
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(key) {
            if !val.trim().is_empty() {
                out.push(val);
            }
        }
    }
    out
}

/// Read `locale-preference.json` from `root` and resolve it to one of the 7
/// supported locales without trusting any text from the webview.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn effective_locale_in(root: &Path) -> &'static str {
    let pref = read_preference(root).unwrap_or_else(|_| "system".into());
    resolve_effective_locale(&pref, &system_preferred_languages())
}

pub(crate) fn read_preference(root: &Path) -> Result<String, String> {
    let bytes = match std::fs::read(root.join(PREFERENCE_FILE)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok("system".into()),
        Err(_) => return Err("locale-read-failed".into()),
    };
    let preference: String = serde_json::from_slice(&bytes).map_err(|_| "locale-read-failed")?;
    Ok(if valid_preference(&preference) {
        preference
    } else {
        "system".into()
    })
}

fn write_preference(root: &Path, preference: &str) -> Result<(), String> {
    if !valid_preference(preference) {
        return Err("invalid-locale".into());
    }
    std::fs::create_dir_all(root).map_err(|_| "locale-write-failed")?;
    let temporary = root.join("locale-preference.tmp");
    let bytes = serde_json::to_vec(preference).map_err(|_| "locale-write-failed")?;
    std::fs::write(&temporary, bytes).map_err(|_| "locale-write-failed")?;
    std::fs::rename(temporary, root.join(PREFERENCE_FILE)).map_err(|_| "locale-write-failed".into())
}

// Sync commands execute in IPC order on the main thread: a single fixed preference file.
#[tauri::command]
pub fn locale_preference_read(app: tauri::AppHandle) -> Result<String, String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|_| "locale-read-failed")?;
    read_preference(&root)
}

#[tauri::command]
pub fn locale_preference_write(app: tauri::AppHandle, preference: String) -> Result<(), String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|_| "locale-write-failed")?;
    write_preference(&root, &preference)
}

/// The page formats these from core's desktop catalog. Native services/about are OS-owned.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MenuLabels {
    file: String,
    edit: String,
    view: String,
    window: String,
    help: String,
    undo: String,
    redo: String,
    cut: String,
    copy: String,
    paste: String,
    select_all: String,
    minimize: String,
    maximize: String,
    close: String,
    fullscreen: String,
    hide: String,
    hide_others: String,
    quit: String,
    cli: CliLabels,
}

/// The words of 「명령줄 도구 설치」 and its answers (`bundled_oort.rs`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CliLabels {
    pub install: String,
    pub done: String,
    pub already: String,
    pub failed: String,
    /// What to do when the terminal does not look in `~/.local/bin`.
    pub path_hint: String,
    pub taken: String,
    pub move_app: String,
    pub reopen_app: String,
    pub no_link: String,
    pub ok: String,
}

fn words_fit(labels: &MenuLabels) -> bool {
    let texts = [
        &labels.file,
        &labels.edit,
        &labels.view,
        &labels.window,
        &labels.help,
        &labels.undo,
        &labels.redo,
        &labels.cut,
        &labels.copy,
        &labels.paste,
        &labels.select_all,
        &labels.minimize,
        &labels.maximize,
        &labels.close,
        &labels.fullscreen,
        &labels.hide,
        &labels.hide_others,
        &labels.quit,
        &labels.cli.install,
        &labels.cli.done,
        &labels.cli.already,
        &labels.cli.failed,
        &labels.cli.path_hint,
        &labels.cli.taken,
        &labels.cli.move_app,
        &labels.cli.reopen_app,
        &labels.cli.no_link,
        &labels.cli.ok,
    ];
    !texts.iter().any(|text| {
        text.trim().is_empty() || text.len() > 256 || text.chars().any(char::is_control)
    })
}

#[tauri::command]
pub fn locale_menu_set(app: tauri::AppHandle, labels: MenuLabels) -> Result<(), String> {
    if !words_fit(&labels) {
        return Err("invalid-menu-label".into());
    }
    build_menu(&app, &labels).map_err(|_| "locale-menu-failed")?;
    #[cfg(target_os = "macos")]
    app.state::<crate::bundled_oort::MenuWords>()
        .set(labels.cli);
    Ok(())
}

fn build_menu(app: &tauri::AppHandle, labels: &MenuLabels) -> tauri::Result<()> {
    // Match Tauri's default native menu, retaining predefined OS actions/shortcuts.
    let window = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        &labels.window,
        true,
        &[
            &Item::minimize(app, Some(&labels.minimize))?,
            &Item::maximize(app, Some(&labels.maximize))?,
            &Item::close_window(app, Some(&labels.close))?,
        ],
    )?;
    let help = Submenu::with_id_and_items(
        app,
        HELP_SUBMENU_ID,
        &labels.help,
        true,
        &[
            #[cfg(not(target_os = "macos"))]
            &Item::about(app, None, None)?,
        ],
    )?;
    #[cfg(target_os = "macos")]
    let app_menu = Submenu::with_items(
        app,
        app.package_info().name.clone(),
        true,
        &[
            &Item::about(app, None, None)?,
            &Item::separator(app)?,
            &Item::services(app, None)?,
            &Item::separator(app)?,
            &Item::hide(app, Some(&labels.hide))?,
            &Item::hide_others(app, Some(&labels.hide_others))?,
            &Item::separator(app)?,
            &Item::quit(app, Some(&labels.quit))?,
        ],
    )?;
    // 「명령줄 도구 설치」 under About, only in an app that carries the tool (#8080, ADR-0216 D11).
    #[cfg(target_os = "macos")]
    if crate::bundled_oort::in_menu() {
        let install = tauri::menu::MenuItem::with_id(
            app,
            crate::bundled_oort::MENU_ID,
            &labels.cli.install,
            true,
            None::<&str>,
        )?;
        app_menu.insert_items(&[&install, &Item::separator(app)?], 2)?;
    }
    let menu = Menu::with_items(
        app,
        &[
            #[cfg(target_os = "macos")]
            &app_menu,
            &Submenu::with_items(
                app,
                &labels.file,
                true,
                &[
                    &Item::close_window(app, Some(&labels.close))?,
                    #[cfg(not(target_os = "macos"))]
                    &Item::quit(app, Some(&labels.quit))?,
                ],
            )?,
            &Submenu::with_items(
                app,
                &labels.edit,
                true,
                &[
                    &Item::undo(app, Some(&labels.undo))?,
                    &Item::redo(app, Some(&labels.redo))?,
                    &Item::separator(app)?,
                    &Item::cut(app, Some(&labels.cut))?,
                    &Item::copy(app, Some(&labels.copy))?,
                    &Item::paste(app, Some(&labels.paste))?,
                    &Item::select_all(app, Some(&labels.select_all))?,
                ],
            )?,
            #[cfg(target_os = "macos")]
            &Submenu::with_items(
                app,
                &labels.view,
                true,
                &[&Item::fullscreen(app, Some(&labels.fullscreen))?],
            )?,
            &window,
            &help,
        ],
    )?;
    app.set_menu(menu)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preference_survives_reopening_and_rejects_invalid_values() {
        let root = std::env::temp_dir().join(format!("oort-locale-test-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        assert_eq!(read_preference(&root).unwrap(), "system");
        write_preference(&root, "en-US").unwrap();
        assert_eq!(read_preference(&root).unwrap(), "en-US");
        assert!(write_preference(&root, "../other").is_err());
        assert_eq!(read_preference(&root).unwrap(), "en-US");
        std::fs::remove_file(root.join(PREFERENCE_FILE)).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn resolve_effective_locale_maps_all_seven_languages_and_system_fallback() {
        for loc in SUPPORTED_LOCALES {
            assert_eq!(resolve_effective_locale(loc, &["ko-KR".into()]), loc);
        }
        assert_eq!(
            resolve_effective_locale("system", &["en-US".into()]),
            "en-US"
        );
        assert_eq!(
            resolve_effective_locale("system", &["ko-KR".into()]),
            "ko-KR"
        );
        assert_eq!(
            resolve_effective_locale("system", &["ja-JP".into()]),
            "ja-JP"
        );
        assert_eq!(
            resolve_effective_locale("system", &["zh-CN".into()]),
            "zh-Hans"
        );
        assert_eq!(
            resolve_effective_locale("system", &["zh-TW".into()]),
            "zh-Hant"
        );
        assert_eq!(
            resolve_effective_locale("system", &["zh-Hant-HK".into()]),
            "zh-Hant"
        );
        assert_eq!(
            resolve_effective_locale("system", &["es-MX".into()]),
            "es-419"
        );
        assert_eq!(
            resolve_effective_locale("system", &["fr-CA".into()]),
            "fr-FR"
        );
        assert_eq!(
            resolve_effective_locale("system", &["de-DE".into()]),
            "en-US"
        );
        assert_eq!(resolve_effective_locale("system", &[]), "en-US");

        // Stored preference file wins over OS language.
        let root =
            std::env::temp_dir().join(format!("oort-locale-effective-test-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        write_preference(&root, "en-US").unwrap();
        assert_eq!(effective_locale_in(&root), "en-US");
        std::fs::remove_file(root.join(PREFERENCE_FILE)).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    /// The page's test reads the same file (`desktopMenu.test.ts`): what is taken here is what it sends.
    #[test]
    fn the_menu_takes_exactly_the_words_the_page_sends() {
        let sent: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/menu_labels.json")).unwrap();
        let take = |value: &serde_json::Value| {
            serde_json::from_value::<MenuLabels>(value.clone())
                .is_ok_and(|labels| words_fit(&labels))
        };
        assert!(take(&sent));
        // Every word is needed, none may be empty, and nothing else is taken.
        for group in ["", "/cli"] {
            let words = sent.pointer(group).unwrap().as_object().unwrap();
            for name in words.keys() {
                let mut less = sent.clone();
                let words = less.pointer_mut(group).unwrap().as_object_mut().unwrap();
                words.remove(name);
                assert!(!take(&less), "{group}/{name} left out");
                if sent
                    .pointer(&format!("{group}/{name}"))
                    .unwrap()
                    .is_string()
                {
                    let mut blank = sent.clone();
                    blank.pointer_mut(group).unwrap()[name] = " ".into();
                    assert!(!take(&blank), "{group}/{name} blank");
                }
            }
            let mut more = sent.clone();
            more.pointer_mut(group).unwrap()["path"] = "/tmp/oort".into();
            assert!(!take(&more), "{group}/path added");
        }
    }

    #[test]
    fn preference_commands_are_local_main_only() {
        let mut context = crate::context();
        let authority = context.runtime_authority_mut();
        for command in [
            "locale_preference_read",
            "locale_preference_write",
            "locale_menu_set",
        ] {
            assert!(authority
                .resolve_access(command, "main", "main", &tauri::ipc::Origin::Local)
                .is_some());
            assert!(authority
                .resolve_access(command, "other", "other", &tauri::ipc::Origin::Local)
                .is_none());
            assert!(authority
                .resolve_access(
                    command,
                    "main",
                    "main",
                    &tauri::ipc::Origin::Remote {
                        url: "https://example.invalid".parse().unwrap()
                    }
                )
                .is_none());
        }
    }
}
