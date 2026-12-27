//! ADR-0162 증보 21 DP2 (#8092) — "this hosted connection is attached" has one spelling.
//!
//! An access token ends after 30 minutes whether or not the connection does, so a statement that
//! reads that end is a door judging a bearer somebody just presented. Whoever asks without one (is
//! this agent there to be called, told, handed work?) splices `momo_wire::hosted_attached_sql!()`
//! or `hosted_credential_stands_sql!()` instead. RED: writing the old condition out by hand in a
//! query that is not one of the doors below.
//!
//! Reads only files inside `server-rust/`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// The statements that name the access class and read its end, by file. A count may go down.
const DOORS: [(&str, usize); 5] = [
    // The job claim.
    ("crates/momo-outbox/src/gateway.rs", 1),
    // The event methods.
    ("crates/momo-webhook/src/agent_events.rs", 1),
    // The inbox page.
    ("crates/momo-messaging/src/hosted_inbox.rs", 1),
    // The proof of a presented credential, and the identity behind a tool call.
    ("crates/momo-auth/src/hosted_connection.rs", 2),
    // Not doors: the quick add's list and its confirmation, still to be moved over.
    ("bins/momo-server/src/routes/hosted_team_quick_add.rs", 2),
];

fn sources(dir: &Path, found: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap_or_else(|error| panic!("{}: {error}", dir.display())) {
        let path = entry.expect("entry").path();
        if path.is_dir() {
            sources(&path, found);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            found.push(path);
        }
    }
}

/// How many string literals of `source` name the access class and read a credential's end.
fn own_spellings(source: &str) -> usize {
    let source = source.replace("\\\n", " ");
    let source = source.split_whitespace().collect::<Vec<_>>().join(" ");
    source
        .split('"')
        .filter(|literal| {
            literal.contains("'hosted_oauth_access'") && literal.contains("expires_at > now()")
        })
        .count()
}

#[test]
fn no_new_statement_judges_a_connection_by_its_access_tokens_end() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut files = Vec::new();
    for tree in ["crates", "bins"] {
        for package in fs::read_dir(root.join(tree)).expect(tree) {
            let src = package.expect("package").path().join("src");
            if src.is_dir() {
                sources(&src, &mut files);
            }
        }
    }
    let mut found = BTreeMap::new();
    for path in files {
        let count = own_spellings(&fs::read_to_string(&path).expect("read a source"));
        if count > 0 {
            let name = path.strip_prefix(&root).expect("inside server-rust");
            found.insert(name.to_string_lossy().into_owned(), count);
        }
    }
    let listed: BTreeMap<String, usize> = DOORS
        .iter()
        .map(|(file, count)| (file.to_string(), *count))
        .collect();
    assert!(
        found.len() >= 4,
        "the scan reads the doors it lists: {found:?}"
    );
    for (file, count) in &found {
        assert!(
            listed.get(file).is_some_and(|allowed| count <= allowed),
            "{file}: {count} statement(s) judge a hosted connection by its access token's own end. \
             If no bearer is being judged there, splice momo_wire::hosted_attached_sql!()."
        );
    }
}

#[test]
fn the_scan_sees_the_old_condition_and_not_the_shared_one() {
    let by_hand = r#"
        sqlx::query("SELECT 1 FROM token t \
             WHERE t.credential_class IN ('hosted_active', 'hosted_oauth_access') \
               AND (t.expires_at IS NULL OR \
                    t.expires_at > now())")
    "#;
    assert_eq!(own_spellings(by_hand), 1);
    let shared = r#"sqlx::query(concat!("SELECT 1 FROM token t WHERE ", momo_wire::hosted_attached_sql!()))"#;
    assert_eq!(own_spellings(shared), 0);
    assert_eq!(own_spellings(momo_wire::hosted_attached_sql!()), 1, "the definition itself");
}
