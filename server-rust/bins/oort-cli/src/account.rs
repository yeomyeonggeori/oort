//! The home folder of the account this process runs as (ADR-0216 증보 D32).
//!
//! The list of attached folders has one place, `<home>/.config/oort`, and that home comes from the operating system's
//! account record. **No environment variable moves it**: the app, a coding tool and a terminal start `oort` with different
//! environments and must all see one list, and a repository's own settings can set variables for what a tool starts.

use std::path::PathBuf;

/// The home in the account record (`getpwuid_r`), whatever `HOME` says. `None` when the record has none: the caller
/// treats that as a list it could not read, never as "take `HOME` instead".
///
/// `std::env::home_dir` asks the account database exactly when `HOME` is not set (its documented behaviour), which is
/// what lets this need neither `unsafe` nor another crate. The variable is out of the environment only for that call, so
/// **this runs once, first thing in `main`, before the process has a second thread** ([`crate::Env::from_process`]).
pub fn home_of_account() -> Option<PathBuf> {
    let kept = std::env::var_os("HOME");
    std::env::remove_var("HOME");
    let home = std::env::home_dir();
    if let Some(kept) = kept {
        std::env::set_var("HOME", kept);
    }
    home.filter(|path| path.is_absolute())
}

/// The tests' stand-in for the account record. It moves this one value and nothing else: every path below it is made by
/// the code that ships.
#[cfg(feature = "test-places")]
pub const TEST_HOME_VAR: &str = "OORT_TEST_ACCOUNT_HOME";

/// The one keychain a build with the switch will touch, under the `HOME` the test gave it (Security.framework finds the
/// default keychain through `HOME`). Nobody's real home has a file of this name.
#[cfg(feature = "test-places")]
pub const TEST_KEYCHAIN: &str = "Library/Keychains/oort-cli-test.keychain-db";

/// A test names a place here to have `oort` stand still at it, so that it can be killed there (ADR-0216 증보 R46). It goes
/// on when [`TEST_GO_ON`] is there, under the account's home.
#[cfg(feature = "test-places")]
pub const TEST_STOP_VAR: &str = "OORT_TEST_STOP_AT";
#[cfg(feature = "test-places")]
pub const TEST_GO_ON: &str = "go-on";

/// One of the places an attaching can be cut off at. Nothing in a build without the switch.
pub(crate) fn stopping_place(_name: &str) {
    #[cfg(feature = "test-places")]
    test_places::stand_still_at(_name);
}

/// Where this process takes the account's home from.
pub(crate) fn home() -> Option<PathBuf> {
    #[cfg(not(feature = "test-places"))]
    {
        home_of_account()
    }
    #[cfg(feature = "test-places")]
    {
        test_places::home()
    }
}

#[cfg(feature = "test-places")]
mod test_places {
    use super::{PathBuf, TEST_HOME_VAR};

    /// A build with the switch never falls back to the person's own home: without the variable it stops.
    pub(super) fn home() -> Option<PathBuf> {
        #[cfg(target_os = "macos")]
        no_windows();
        let given = std::env::var_os(TEST_HOME_VAR)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute());
        if given.is_none() {
            eprintln!("this oort was built for tests and needs {TEST_HOME_VAR}");
            std::process::exit(70);
        }
        given
    }

    /// Say so and wait, if a test asked for this place.
    pub(super) fn stand_still_at(name: &str) {
        if std::env::var_os(super::TEST_STOP_VAR).is_none_or(|wanted| wanted != name) {
            return;
        }
        let go_on = home().map(|home| home.join(super::TEST_GO_ON));
        eprintln!("standing still at {name}");
        while !go_on.as_ref().is_some_and(|path| path.exists()) {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    /// Whatever goes wrong with a keychain is an error here, never a password window on the person's screen.
    #[cfg(target_os = "macos")]
    fn no_windows() {
        use security_framework::os::macos::keychain::SecKeychain;
        std::mem::forget(SecKeychain::disable_user_interaction());
    }
}
