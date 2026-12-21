// The OS's own notification decision on macOS (#2684, the #2676 gap).
//
// `tauri-plugin-notification`'s desktop half answers `Granted` to every permission question
// without asking anyone. macOS keeps the real answer per bundle identifier, and it is the same
// answer the plugin's banners are held to: `usernoted` logged the legacy banner path's records as
// ineligible with `UNNotificationSettings … authorizationStatus: Denied` after 허용 안 함, and set
// "modern authorization" for that same identifier on the first banner (measured 2026-09-24,
// #2676). So reading and requesting through `UNUserNotificationCenter` here speaks for the banners
// `notification.rs` shows. `runtime-unverified` in this tree: no bundle was built and driven.
//
// Two things this module refuses to do:
//   * Touch the notification centre outside an app bundle. `currentNotificationCenter` raises an
//     Objective-C exception in a process LaunchServices does not know as an app (a test binary, a
//     dev binary run straight from `target/`), and an exception crossing into Rust aborts. So
//     [`readable`] looks at where the executable is first; outside a `.app` the caller keeps the
//     plugin's answer. No test calls the centre.
//   * Wait without a bound. The settings read normally answers in milliseconds; the request
//     answers only when the person does. Both waits end ([`READ_WAIT`], [`REQUEST_WAIT`]) and
//     both run on a blocking thread the caller provides, never on the main thread.

use std::path::Path;
use std::ptr::NonNull;
use std::sync::mpsc;
use std::time::Duration;

use block2::RcBlock;
use objc2::runtime::Bool;
use objc2_foundation::NSError;
use objc2_user_notifications::{
    UNAuthorizationOptions, UNNotificationSettings, UNUserNotificationCenter,
};

use crate::notification::{permission_from_status, NotificationPermission};

/// How long a settings read may take before the caller treats the state as undecided (`default`).
pub const READ_WAIT: Duration = Duration::from_secs(2);

/// How long a permission request waits for the person to answer the OS alert. An alert nobody
/// answers leaves the state `default` (the caller then reads it again); the web side asks at most
/// once a run. Not decided by any document; see the #2684 handoff.
pub const REQUEST_WAIT: Duration = Duration::from_secs(120);

/// `…/<name>.app/Contents/MacOS/<binary>`: the only place an executable is an app to
/// LaunchServices, and so the only place the notification centre may be asked.
pub fn in_app_bundle(exe: &Path) -> bool {
    let Some(macos) = exe.parent() else {
        return false;
    };
    let Some(contents) = macos.parent() else {
        return false;
    };
    let Some(app) = contents.parent() else {
        return false;
    };
    macos.file_name().is_some_and(|name| name == "MacOS")
        && contents.file_name().is_some_and(|name| name == "Contents")
        && app.extension().is_some_and(|ext| ext == "app")
}

/// Whether this process may ask the notification centre at all.
pub fn readable() -> bool {
    std::env::current_exe().is_ok_and(|exe| in_app_bundle(&exe))
}

/// Waits up to `wait` for a raw `UNAuthorizationStatus` value from the completion handler.
/// Returns `None` on timeout or disconnect so the caller stays undecided (`default`) instead of
/// falling back to the plugin's always-`Granted` desktop answer (#7992).
fn recv_permission(
    receiver: &mpsc::Receiver<isize>,
    wait: Duration,
) -> Option<NotificationPermission> {
    receiver.recv_timeout(wait).ok().map(permission_from_status)
}

/// The current decision, without prompting. `None` when the centre did not answer within
/// [`READ_WAIT`]. Blocks: call it from a blocking thread, and only when [`readable`].
pub fn read() -> Option<NotificationPermission> {
    let center = UNUserNotificationCenter::currentNotificationCenter();
    let (sender, receiver) = mpsc::sync_channel::<isize>(1);
    let handler = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
        // SAFETY: the centre passes a valid settings object for the duration of the call.
        let status = unsafe { settings.as_ref() }.authorizationStatus();
        let _ = sender.try_send(status.0);
    });
    center.getNotificationSettingsWithCompletionHandler(&handler);
    recv_permission(&receiver, READ_WAIT)
}

/// Asks for alert, sound and badge (what the first banner's implicit request asked for, #2676)
/// and answers with the state read after the request ends. The request's own `granted` flag is
/// not trusted: an unsigned bundle can come back with an error and `false` while the stored
/// decision says otherwise. `None` only when the read after it did not answer. Blocks: call it
/// from a blocking thread, and only when [`readable`].
pub fn request_and_read() -> Option<NotificationPermission> {
    let center = UNUserNotificationCenter::currentNotificationCenter();
    let (sender, receiver) = mpsc::sync_channel::<()>(1);
    let handler = RcBlock::new(move |_granted: Bool, _error: *mut NSError| {
        let _ = sender.try_send(());
    });
    center.requestAuthorizationWithOptions_completionHandler(
        UNAuthorizationOptions::Alert
            | UNAuthorizationOptions::Sound
            | UNAuthorizationOptions::Badge,
        &handler,
    );
    // An unanswered alert is not an error: the read below then says `default`.
    let _ = receiver.recv_timeout(REQUEST_WAIT);
    read()
}

#[cfg(test)]
mod tests {
    use super::{in_app_bundle, recv_permission};
    use crate::notification::NotificationPermission;
    use std::path::Path;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn an_executable_inside_an_app_bundle_may_ask() {
        assert!(in_app_bundle(Path::new(
            "/Applications/oort.app/Contents/MacOS/momo-desktop"
        )));
    }

    /// Every one of these would make `currentNotificationCenter` raise and abort the process.
    #[test]
    fn anything_else_keeps_the_plugin_answer() {
        for exe in [
            "/Users/x/src/target/debug/momo-desktop",
            "/Users/x/src/target/debug/deps/momo_desktop_lib-0123456789abcdef",
            "/Applications/oort/Contents/MacOS/momo-desktop",
            "/Applications/oort.app/Contents/Resources/momo-desktop",
            "/Applications/oort.app/MacOS/momo-desktop",
            "momo-desktop",
            "/",
        ] {
            assert!(!in_app_bundle(Path::new(exe)), "{exe}");
        }
    }

    /// The test binary itself is not inside an app bundle, so no test here or elsewhere reaches
    /// the notification centre through the commands.
    #[test]
    fn this_test_binary_is_not_readable() {
        assert!(!super::readable());
    }

    /// When the notification centre does not answer within the wait limit, `recv_permission`
    /// returns `None` (timed out) rather than `Some(Granted)`.
    #[test]
    fn recv_permission_returns_none_on_timeout_and_disconnect() {
        let (_sender, receiver) = mpsc::sync_channel::<isize>(1);
        assert_eq!(recv_permission(&receiver, Duration::from_millis(5)), None);

        let (sender, receiver) = mpsc::sync_channel::<isize>(1);
        drop(sender);
        assert_eq!(recv_permission(&receiver, Duration::from_millis(5)), None);
    }

    /// Positive control: a status delivered within the wait limit maps to the OS decision.
    #[test]
    fn recv_permission_maps_timely_os_statuses() {
        for (raw, expected) in [
            (0, NotificationPermission::Default),
            (1, NotificationPermission::Denied),
            (2, NotificationPermission::Granted),
        ] {
            let (sender, receiver) = mpsc::sync_channel::<isize>(1);
            sender.try_send(raw).unwrap();
            assert_eq!(
                recv_permission(&receiver, Duration::from_millis(5)),
                Some(expected),
                "status {raw}"
            );
        }
    }
}
