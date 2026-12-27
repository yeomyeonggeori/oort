//! Where the list of attached folders lives is the account's home, and no variable moves it (ADR-0216 증보 D32). Every
//! other test stands in for that home; this one asks the system for the real one — the path only, nothing in it is opened.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `the_home_is_the_account_records_whatever_home_says` | the home comes from the account record under a wrong, an empty and a missing `HOME`, and `HOME` is put back afterwards | `HOME` is believed, or is lost for the keychain that needs it |

use std::process::{Command, Stdio};

const ASKED: &str = "OORT_TEST_SAY_ACCOUNT_HOME";

/// The account's home as the system's own tool prints it.
fn from_the_system() -> String {
    let id = Command::new("id").arg("-u").output().expect("run id");
    let id = String::from_utf8(id.stdout).expect("a number");
    let record = if cfg!(target_os = "macos") {
        Command::new("/usr/bin/id").arg("-P").output()
    } else {
        Command::new("getent").args(["passwd", id.trim()]).output()
    };
    let record = String::from_utf8(record.expect("the record").stdout).expect("text");
    let fields: Vec<&str> = record.trim().split(':').collect();
    // The home and the shell are the last two in both.
    fields[fields.len() - 2].to_string()
}

#[test]
fn the_home_is_the_account_records_whatever_home_says() {
    if std::env::var_os(ASKED).is_some() {
        // The child: one question, and then what `HOME` still says.
        let before = std::env::var_os("HOME");
        let home = oort_cli::account::home_of_account().expect("a home");
        assert_eq!(std::env::var_os("HOME"), before, "put back");
        println!("\nHOME-IS {}", home.display());
        return;
    }
    let wanted = from_the_system();
    assert!(wanted.starts_with('/'));
    for says in [Some("/somewhere/else"), Some("relative"), Some(""), None] {
        let mut child = Command::new(std::env::current_exe().expect("this test"));
        child
            .args([
                "the_home_is_the_account_records_whatever_home_says",
                "--exact",
                "--nocapture",
            ])
            .env_remove("HOME")
            .env(ASKED, "1")
            .stdin(Stdio::null());
        if let Some(says) = says {
            child.env("HOME", says);
        }
        let out = child.output().expect("run");
        let text = String::from_utf8(out.stdout).expect("text");
        assert!(out.status.success(), "{says:?}");
        let home = text.lines().find_map(|line| line.strip_prefix("HOME-IS "));
        assert!(home == Some(wanted.as_str()), "HOME={says:?} was believed");
    }
}
