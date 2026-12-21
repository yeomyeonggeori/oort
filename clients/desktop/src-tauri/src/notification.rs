// Native notifications (ADR-0133 P2, MOMO-603).
//
// The web bundle cannot use the browser Notification API inside the shell — the
// webview origin is `tauri://localhost`, which no notification centre knows how
// to attribute — so mentions and approval requests go out through the OS via
// `tauri-plugin-notification` instead.
//
// These are thin app commands rather than the plugin's own JS bindings on
// purpose: the web side then needs exactly ONE npm dependency
// (`@tauri-apps/api`) for the whole desktop bridge, and the permission dance
// stays a single call the React tree can await instead of a plugin-shaped
// multi-step protocol.
//
// A click on a banner is the one thing the plugin cannot report: its desktop
// `show()` is fire-and-forget. `notification_show_clickable` is the path that
// can, on macOS (`notification_click.rs`, #5059); everything else, and every
// banner that cannot wait, goes through the plugin as before.
//
// The permission is the OS's own answer where the shell can read it (#2684). The plugin's desktop
// half answers `Granted` without asking anyone, so on macOS it said "granted" after 허용 안 함 and
// the first banner of a new install was spent on the OS permission alert (#2676, measured). On
// macOS, inside an app bundle, the permission paths below read and request through
// `UNUserNotificationCenter` instead (`notification_auth.rs`). If that read times out (or its
// blocking task fails), they stay `Default` (undecided) rather than falling back to the plugin's
// `Granted`, and `permission_granted` re-reads once after a timeout before confirming `Granted`
// (#7992). Everywhere else (another OS, or a binary outside a `.app`) they keep the plugin's
// answer, which is what they did before.

use serde::Serialize;
use tauri::plugin::PermissionState;
use tauri::{AppHandle, Runtime};
use tauri_plugin_notification::NotificationExt;

/// Web-facing permission vocabulary, matching the browser Notification API so
/// the consuming code reads the same in both runtimes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NotificationPermission {
    Granted,
    Denied,
    /// Not decided yet — ask before the first notification matters to someone.
    Default,
}

impl From<PermissionState> for NotificationPermission {
    fn from(state: PermissionState) -> Self {
        match state {
            PermissionState::Granted => Self::Granted,
            PermissionState::Denied => Self::Denied,
            // Both prompt variants mean the same thing to the caller: ask.
            _ => Self::Default,
        }
    }
}

/// `UNAuthorizationStatus`'s raw value in the web vocabulary (#2684). A pure function so the mapping
/// is tested on every OS: NotDetermined (0) → `default`, Denied (1) → `denied`, Authorized (2),
/// Provisional (3) and Ephemeral (4) → `granted`. A value a later macOS adds reads as `default`:
/// the web side then asks, and asking an app whose answer is already decided returns at once
/// without a dialog, so the worst case is one extra read.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn permission_from_status(raw: isize) -> NotificationPermission {
    match raw {
        1 => NotificationPermission::Denied,
        2..=4 => NotificationPermission::Granted,
        _ => NotificationPermission::Default,
    }
}

/// Outcome of consulting the OS notification centre (#2684, #7992).
///
/// Kept separate from [`OsPermission::Unavailable`] so a timed-out or failed OS read inside a
/// macOS `.app` bundle never falls through to `tauri-plugin-notification` (whose desktop half
/// always answers `Granted`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
enum OsPermission {
    /// Another OS, or a macOS binary outside a `.app` bundle where `UNUserNotificationCenter`
    /// cannot be asked at all. Only here may the caller keep the plugin's answer.
    Unavailable,
    /// Inside a macOS `.app` bundle, and the OS answered within the wait limit.
    Answered(NotificationPermission),
    /// Inside a macOS `.app` bundle, and the OS read timed out (or its blocking task failed).
    /// Resolves to `Default` (undecided), never to the plugin's `Granted`.
    TimedOut,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn os_lookup_from_join<E>(joined: Result<Option<NotificationPermission>, E>) -> OsPermission {
    match joined {
        Ok(Some(permission)) => OsPermission::Answered(permission),
        Ok(None) | Err(_) => OsPermission::TimedOut,
    }
}

/// Resolves an OS lookup into the web-facing permission state (#2684, #7992).
///
/// Only [`OsPermission::Unavailable`] delegates to `plugin`. Inside a macOS `.app` bundle,
/// [`OsPermission::TimedOut`] stays [`NotificationPermission::Default`] (undecided) instead of
/// falling back to the plugin's always-`Granted` answer.
fn resolve_permission<F>(os: OsPermission, plugin: F) -> Result<NotificationPermission, String>
where
    F: FnOnce() -> Result<NotificationPermission, String>,
{
    match os {
        OsPermission::Answered(permission) => Ok(permission),
        OsPermission::TimedOut => Ok(NotificationPermission::Default),
        OsPermission::Unavailable => plugin(),
    }
}

/// Confirms whether notifications are granted right now (#2684, #7992).
///
/// Inside a macOS `.app` bundle, a timed-out OS read is never treated as `Granted` and never
/// falls back to the plugin; before deciding on a banner, it re-reads from the OS once and only
/// returns `Ok(true)` when the OS explicitly answers `Granted`.
async fn confirm_permission_granted<Read, Fut, Plugin>(
    mut read_os: Read,
    plugin: Plugin,
) -> Result<bool, String>
where
    Read: FnMut() -> Fut,
    Fut: std::future::Future<Output = OsPermission>,
    Plugin: FnOnce() -> Result<NotificationPermission, String>,
{
    let lookup = match read_os().await {
        OsPermission::TimedOut => read_os().await,
        other => other,
    };
    resolve_permission(lookup, plugin)
        .map(|permission| permission == NotificationPermission::Granted)
}

/// The OS's own answer inside a macOS `.app` bundle, [`OsPermission::TimedOut`] when that read
/// did not finish in time, or [`OsPermission::Unavailable`] where this shell cannot ask the OS.
/// The read waits on a completion handler, so it runs on a blocking thread, never on the main
/// thread a synchronous command would hold.
async fn os_permission() -> OsPermission {
    #[cfg(target_os = "macos")]
    if crate::notification_auth::readable() {
        return os_lookup_from_join(
            tauri::async_runtime::spawn_blocking(crate::notification_auth::read).await,
        );
    }
    OsPermission::Unavailable
}

async fn os_request_permission() -> OsPermission {
    #[cfg(target_os = "macos")]
    if crate::notification_auth::readable() {
        return os_lookup_from_join(
            tauri::async_runtime::spawn_blocking(crate::notification_auth::request_and_read).await,
        );
    }
    OsPermission::Unavailable
}

fn plugin_permission<R: Runtime>(app: &AppHandle<R>) -> Result<NotificationPermission, String> {
    app.notification()
        .permission_state()
        .map(NotificationPermission::from)
        .map_err(|error| error.to_string())
}

/// What `notification_permission` answers: the OS's word inside a macOS `.app` bundle (with a
/// timed-out read resolved to `Default`), and the plugin's answer elsewhere.
async fn current_permission<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<NotificationPermission, String> {
    resolve_permission(os_permission().await, || plugin_permission(app))
}

/// Current permission, without prompting.
///
/// `async` (#2684): on macOS the answer comes from a completion handler, and a synchronous command
/// would wait for it on the main thread.
#[tauri::command]
pub async fn notification_permission<R: Runtime>(
    app: AppHandle<R>,
) -> Result<NotificationPermission, String> {
    current_permission(&app).await
}

/// Requests permission, prompting if the platform needs it, and answers with the state after it.
///
/// On macOS inside an app bundle this is the OS permission alert itself (#2684), so the web side
/// can ask before the first banner instead of the first banner being spent on the alert. The wait
/// is bounded (`notification_auth::REQUEST_WAIT`): an alert nobody answers, or a post-request read
/// that times out, leaves `default` rather than falling back to the plugin (#7992).
/// Asking an app whose answer is already decided shows nothing and returns that answer.
/// Elsewhere the plugin's answer, as before (desktop: `granted`, no prompt).
#[tauri::command]
pub async fn notification_request_permission<R: Runtime>(
    app: AppHandle<R>,
) -> Result<NotificationPermission, String> {
    resolve_permission(os_request_permission().await, || {
        app.notification()
            .request_permission()
            .map(NotificationPermission::from)
            .map_err(|error| error.to_string())
    })
}

/// Shows one native notification.
///
/// Returns `Ok(false)` when permission is not granted — a refused notification is
/// a normal state, not a failure, and the caller should not have to distinguish
/// "the user said no" from "the notification centre broke" in a catch block.
///
/// "Granted" is the OS's answer on macOS inside an app bundle (#2684): after 허용 안 함, with
/// oort switched off in 시스템 설정 › 알림, or if the OS read times out even after a re-read
/// (#7992), this is `Ok(false)` instead of a banner macOS drops.
/// Where the shell cannot ask the OS at all (another OS or outside a `.app`), the plugin's
/// `Granted` stands, as before (#2676).
#[tauri::command]
pub async fn notification_show<R: Runtime>(
    app: AppHandle<R>,
    title: String,
    body: Option<String>,
) -> Result<bool, String> {
    if !permission_granted(&app).await? {
        return Ok(false);
    }
    show_plain(&app, title, body)?;
    Ok(true)
}

async fn permission_granted<R: Runtime>(app: &AppHandle<R>) -> Result<bool, String> {
    confirm_permission_granted(os_permission, || plugin_permission(app)).await
}

/// One banner through the plugin: fire-and-forget, no way to learn of a click. The fallback for
/// every banner that cannot be a clickable one (`notification_show_clickable`).
pub(crate) fn show_plain<R: Runtime>(
    app: &AppHandle<R>,
    title: String,
    body: Option<String>,
) -> Result<(), String> {
    let mut builder = app.notification().builder().title(title);
    if let Some(body) = body {
        builder = builder.body(body);
    }
    builder.show().map_err(|error| error.to_string())
}

/// What `notification_show_clickable` did with a banner (#5059).
#[cfg(desktop)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ClickableOutcome {
    /// Shown, and a click on it arrives as a `momo:notification-click` event carrying the
    /// request's `id` and `target`.
    Clickable,
    /// Shown, but a click on it cannot be reported (another OS, too many banners already waiting,
    /// a malformed click request). The web layer must not expect an event for it.
    Plain,
    /// Not shown: permission is not granted.
    Refused,
}

/// Whether this shell can report a banner click at all: macOS, where the shell keeps the banner's
/// handle (`notification_click.rs`). The web layer asks once per run; it decides whether the
/// old "the window came to the front within 20 s" approximation stays armed. A shell that does
/// not have this command (an older build) fails the call, which the web layer reads as "no".
#[cfg(desktop)]
#[tauri::command]
pub fn notification_click_supported() -> bool {
    cfg!(target_os = "macos")
}

/// Shows one native notification and, where the shell can, reports its click (#5059).
///
/// `id` is a token the web layer minted for this banner and `target` the app route a click
/// should open; both come back unchanged in `momo:notification-click`, and only on a click. The
/// answer says whether that will happen: [`ClickableOutcome::Clickable`] only after the wait is
/// really started, so the web layer never expects an event that cannot come.
///
/// Anything that cannot be waited on is shown the plain way instead of being dropped: another
/// OS, a banner past `MAX_PENDING_CLICKS`, a thread that could not start, a malformed `id` or
/// `target`. Losing a banner would cost the person a mention; losing its click costs one
/// sidebar click.
#[cfg(desktop)]
#[tauri::command]
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
pub async fn notification_show_clickable<R: Runtime>(
    app: AppHandle<R>,
    title: String,
    body: Option<String>,
    id: String,
    target: String,
) -> Result<ClickableOutcome, String> {
    if !permission_granted(&app).await? {
        return Ok(ClickableOutcome::Refused);
    }

    #[cfg(target_os = "macos")]
    if let Some(click) = crate::notification_click::parse_click(id, target) {
        if crate::notification_click::show_with_click(&app, title.clone(), body.clone(), click) {
            return Ok(ClickableOutcome::Clickable);
        }
    }

    show_plain(&app, title, body)?;
    Ok(ClickableOutcome::Plain)
}

/// Largest number the Dock tile shows. Past this the web side's own count is
/// still exact in the app; the tile just stops growing (macOS draws any digits,
/// but a four-digit badge is unreadable and means "a lot" either way).
#[cfg(desktop)]
const DOCK_BADGE_MAX: u32 = 999;

/// Sets the Dock/taskbar badge to the web side's 「나에게 필요한 일」 count
/// (#3339). `0` removes the badge. The count is computed once in the web
/// bundle (`useNeedsMeCount`); this command only draws it.
///
/// Acts on the calling window, so a capability that grants it to `main` only is
/// enough: no other window can set it, and no window label crosses the IPC
/// boundary. No notification permission is involved; macOS draws the badge on
/// the app icon without one.
#[cfg(desktop)]
#[tauri::command]
pub fn dock_badge_set<R: Runtime>(
    window: tauri::WebviewWindow<R>,
    count: u32,
) -> Result<(), String> {
    window
        .set_badge_count(badge_value(count))
        .map_err(|error| error.to_string())
}

/// System Settings' notification pane (#2684). Fixed, so the page cannot choose what is opened.
#[cfg(desktop)]
const NOTIFICATION_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.Notifications-Settings.extension";

/// The address `notification_settings_open` hands to `open`: the notification pane, at this app's
/// row when the identifier is a plain bundle identifier (letters, digits, `.` and `-`, at most
/// 255 bytes). Anything else opens the pane without the row rather than putting it in a URL.
/// The `?id=` form is `runtime-unverified` on a real Mac; the pane itself opens either way.
#[cfg(desktop)]
fn notification_settings_url(identifier: &str) -> String {
    let plain = !identifier.is_empty()
        && identifier.len() <= 255
        && identifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
    if plain {
        format!("{NOTIFICATION_SETTINGS_URL}?id={identifier}")
    } else {
        NOTIFICATION_SETTINGS_URL.to_string()
    }
}

/// Opens 시스템 설정 › 알림 at oort (#2684): the way back after 허용 안 함, which macOS never asks
/// again. No arguments — the address is fixed and the identifier is the shell's own
/// (`tauri.conf.json`), so a page cannot use it to open anything else. `async` and
/// `spawn_blocking` for the same reason as `open_external_url`. macOS only; elsewhere an error
/// the settings panel reads as "nothing opened".
#[cfg(desktop)]
#[tauri::command]
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
pub async fn notification_settings_open<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let url = notification_settings_url(&app.config().identifier);
        let status = tauri::async_runtime::spawn_blocking(move || {
            std::process::Command::new("/usr/bin/open")
                .arg("--")
                .arg(url)
                .status()
        })
        .await
        .map_err(|error| format!("settings launcher did not run: {error}"))?;
        match status {
            Ok(status) if status.success() => Ok(()),
            Ok(status) => Err(format!("settings launcher failed: {status}")),
            Err(error) => Err(format!("settings launcher failed: {error}")),
        }
    }
    #[cfg(not(target_os = "macos"))]
    Err("notification settings: macOS only".to_string())
}

/// `None` clears the badge; anything else is clamped to [`DOCK_BADGE_MAX`].
#[cfg(desktop)]
fn badge_value(count: u32) -> Option<i64> {
    if count == 0 {
        None
    } else {
        Some(i64::from(count.min(DOCK_BADGE_MAX)))
    }
}

#[cfg(all(test, desktop))]
mod click_tests {
    use super::{notification_click_supported, ClickableOutcome};

    /// The web layer reads these three words; a rename here is a silent "refused" there.
    #[test]
    fn the_outcome_words_are_the_ones_the_web_layer_reads() {
        for (outcome, word) in [
            (ClickableOutcome::Clickable, "clickable"),
            (ClickableOutcome::Plain, "plain"),
            (ClickableOutcome::Refused, "refused"),
        ] {
            assert_eq!(serde_json::to_value(outcome).unwrap(), word);
        }
    }

    /// Only macOS keeps the banner's handle; the other desktops stay on the plain path, where
    /// the web layer keeps its focus approximation.
    #[test]
    fn only_macos_reports_clicks() {
        // A literal per platform rather than `cfg!(..)` echoed back: the function is defined
        // as that expression, so comparing it with itself could never fail.
        #[cfg(target_os = "macos")]
        assert!(notification_click_supported());
        #[cfg(not(target_os = "macos"))]
        assert!(!notification_click_supported());
    }
}

#[cfg(test)]
mod permission_tests {
    use super::{
        confirm_permission_granted, os_lookup_from_join, permission_from_status,
        resolve_permission, NotificationPermission, OsPermission,
    };
    use std::cell::Cell;
    use std::collections::VecDeque;

    /// The three words the web side reads, from each `UNAuthorizationStatus` value. A status read
    /// as `granted` that is really `denied` is the #2676 bug again; one read as `denied` that is
    /// really `granted` would silence every banner.
    #[test]
    fn os_statuses_map_to_the_web_words() {
        for (raw, expected, word) in [
            (0, NotificationPermission::Default, "default"),
            (1, NotificationPermission::Denied, "denied"),
            (2, NotificationPermission::Granted, "granted"),
            (3, NotificationPermission::Granted, "granted"),
            (4, NotificationPermission::Granted, "granted"),
        ] {
            let permission = permission_from_status(raw);
            assert_eq!(permission, expected, "status {raw}");
            assert_eq!(serde_json::to_value(permission).unwrap(), word);
        }
    }

    /// A status a later macOS adds is not taken as a yes.
    #[test]
    fn an_unknown_status_is_not_granted() {
        for raw in [-1, 5, 99] {
            assert_eq!(
                permission_from_status(raw),
                NotificationPermission::Default,
                "status {raw}"
            );
        }
    }

    /// Negative control (#7992): a timed-out OS read or failed blocking task maps to `TimedOut`,
    /// never `Unavailable`, so it never falls back to the plugin's always-`Granted` answer.
    #[test]
    fn timed_out_or_failed_join_stays_undecided_not_plugin_granted() {
        for joined in [Ok(None), Err("join failed")] {
            let lookup = os_lookup_from_join(joined);
            assert_eq!(lookup, OsPermission::TimedOut);

            let plugin_called = Cell::new(false);
            let resolved = resolve_permission(lookup, || {
                plugin_called.set(true);
                Ok(NotificationPermission::Granted)
            });
            assert_eq!(resolved, Ok(NotificationPermission::Default));
            assert!(
                !plugin_called.get(),
                "timed-out OS lookup must never fall back to plugin"
            );
        }
    }

    /// Negative + positive controls on `resolve_permission`: answered OS states are returned
    /// verbatim without calling the plugin; only `Unavailable` keeps the plugin's answer.
    #[test]
    fn only_unavailable_os_delegates_to_plugin() {
        for answer in [
            NotificationPermission::Denied,
            NotificationPermission::Default,
            NotificationPermission::Granted,
        ] {
            let plugin_called = Cell::new(false);
            let resolved = resolve_permission(os_lookup_from_join::<()>(Ok(Some(answer))), || {
                plugin_called.set(true);
                Ok(NotificationPermission::Granted)
            });
            assert_eq!(resolved, Ok(answer));
            assert!(!plugin_called.get());
        }

        let plugin_called = Cell::new(false);
        let resolved = resolve_permission(OsPermission::Unavailable, || {
            plugin_called.set(true);
            Ok(NotificationPermission::Granted)
        });
        assert_eq!(resolved, Ok(NotificationPermission::Granted));
        assert!(plugin_called.get());
    }

    /// Negative control (#7992): when checking `permission_granted`, a timed-out read re-reads
    /// once from the OS and refuses (`Ok(false)`) if the re-read still times out or answers
    /// `Denied`/`Default` — never falling back to the plugin's `Granted`.
    #[test]
    fn permission_granted_rereads_on_timeout_and_refuses_without_plugin_fallback() {
        for second in [
            OsPermission::TimedOut,
            OsPermission::Answered(NotificationPermission::Denied),
            OsPermission::Answered(NotificationPermission::Default),
        ] {
            let mut responses = VecDeque::from([OsPermission::TimedOut, second]);
            let reads = Cell::new(0usize);
            let plugin_called = Cell::new(false);

            let granted = tauri::async_runtime::block_on(confirm_permission_granted(
                || {
                    reads.set(reads.get() + 1);
                    let next = responses.pop_front().expect("unexpected extra read");
                    async move { next }
                },
                || {
                    plugin_called.set(true);
                    Ok(NotificationPermission::Granted)
                },
            ));

            assert_eq!(granted, Ok(false), "second read {second:?}");
            assert_eq!(reads.get(), 2, "must re-read once after timeout");
            assert!(
                !plugin_called.get(),
                "must never fall back to plugin on timeout"
            );
        }
    }

    /// Positive control (#7992): after a timeout, a re-read that explicitly answers `Granted`
    /// confirms `Ok(true)`; an immediate `Granted` or `Denied` does not perform a redundant read.
    #[test]
    fn permission_granted_confirms_after_reread_and_skips_reread_when_answered() {
        let mut responses = VecDeque::from([
            OsPermission::TimedOut,
            OsPermission::Answered(NotificationPermission::Granted),
        ]);
        let reads = Cell::new(0usize);
        let plugin_called = Cell::new(false);

        let granted = tauri::async_runtime::block_on(confirm_permission_granted(
            || {
                reads.set(reads.get() + 1);
                let next = responses.pop_front().expect("unexpected extra read");
                async move { next }
            },
            || {
                plugin_called.set(true);
                Ok(NotificationPermission::Denied)
            },
        ));

        assert_eq!(granted, Ok(true));
        assert_eq!(reads.get(), 2);
        assert!(!plugin_called.get());

        for (answer, expected) in [
            (NotificationPermission::Granted, true),
            (NotificationPermission::Denied, false),
            (NotificationPermission::Default, false),
        ] {
            let reads = Cell::new(0usize);
            let result = tauri::async_runtime::block_on(confirm_permission_granted(
                || {
                    reads.set(reads.get() + 1);
                    async move { OsPermission::Answered(answer) }
                },
                || unreachable!("answered OS state must not call plugin"),
            ));
            assert_eq!(result, Ok(expected), "answer {answer:?}");
            assert_eq!(reads.get(), 1, "answered state needs only one read");
        }

        // Positive control for non-macOS / outside `.app`: plugin decides without a second OS read.
        let reads = Cell::new(0usize);
        let plugin_called = Cell::new(false);
        let result = tauri::async_runtime::block_on(confirm_permission_granted(
            || {
                reads.set(reads.get() + 1);
                async { OsPermission::Unavailable }
            },
            || {
                plugin_called.set(true);
                Ok(NotificationPermission::Granted)
            },
        ));
        assert_eq!(result, Ok(true));
        assert_eq!(reads.get(), 1);
        assert!(plugin_called.get());
    }
}

#[cfg(all(test, desktop))]
mod settings_url_tests {
    use super::notification_settings_url;

    #[test]
    fn the_app_row_is_named_by_its_bundle_identifier() {
        assert_eq!(
            notification_settings_url("app.momo.desktop"),
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=app.momo.desktop"
        );
    }

    /// Only the fixed pane is ever opened: an identifier that is not a plain bundle identifier
    /// never reaches the URL.
    #[test]
    fn anything_but_a_plain_identifier_opens_the_pane_only() {
        let long = "a".repeat(256);
        for identifier in [
            "",
            "app.momo&x=1",
            "app momo",
            "app/../x",
            "app?id=x",
            long.as_str(),
        ] {
            assert_eq!(
                notification_settings_url(identifier),
                "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
                "{identifier:?}"
            );
        }
    }
}

#[cfg(all(test, desktop))]
mod badge_tests {
    use super::badge_value;

    #[test]
    fn zero_clears_the_badge() {
        assert_eq!(badge_value(0), None);
    }

    #[test]
    fn counts_pass_through_and_cap() {
        assert_eq!(badge_value(4), Some(4));
        assert_eq!(badge_value(999), Some(999));
        assert_eq!(badge_value(5000), Some(999));
    }
}
