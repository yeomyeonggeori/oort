//! ADR-0229 D1-6 · R12 (#7168): the list of doors that answer an agent's name, owner or count
//! (`agent_identity_doors.tsv`) against the router and the identity loaders' call sites.
//!
//! * a GET route whose path looks like an agent-identity door, a production call of an identity
//!   loader, or a credential allow-table line (`momo-auth` · `momo-mcp`) naming an identity path
//!   segment, that the list does not name turns this red;
//! * a `reader:` / `owner:` line whose function body no longer names its verdict turns this red;
//! * the reader verdict is one SQL text: the roster query and the by-id verdict splice it.
//!
//! Blind spot: a new door that answers identity through a loader not in [`LOADERS`] and a path
//! not matched by [`is_identity_path`] is not found here.

use std::fs;
use std::path::{Path, PathBuf};

const DOORS: &str = include_str!("../../agent_identity_doors.tsv");
const LOADERS: [&str; 4] = [
    "list_workspace_roster(",
    "list_workspace_roster_with_status(",
    "load_mention_candidates_in_tx(",
    "load_agent_read_facts_in_tx(",
];

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn read(rel: &str) -> String {
    fs::read_to_string(root().join(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

fn production(text: &str) -> &str {
    text.split("#[cfg(test)]").next().unwrap_or(text)
}

/// (kind, door, place, verdict)
fn doors() -> Vec<[String; 4]> {
    DOORS
        .lines()
        .filter(|line| !line.trim().is_empty() && !line.starts_with('#'))
        .map(|line| {
            let cols: Vec<&str> = line.split('\t').collect();
            assert_eq!(cols.len(), 4, "four tab-separated columns: {line}");
            [0, 1, 2, 3].map(|i| cols[i].to_string())
        })
        .collect()
}

fn is_identity_path(path: &str) -> bool {
    const TAILS: [&str; 7] = [
        "/roster", "/members", "/agents", "/personal-agents", "/agent-grants",
        "/agent-owner-notifications", "/usage/agents",
    ];
    path.contains("{agent}") || TAILS.iter().any(|tail| path.ends_with(tail))
}

/// `GET <path>` → `routes::<module>::<fn>` for every identity-shaped GET route in `lib`.
fn identity_routes(lib: &str) -> Vec<(String, String)> {
    let mut found = Vec::new();
    let chunks: Vec<&str> = lib.split(".route(").skip(1).collect();
    for chunk in chunks {
        let Some(path) = chunk.split('"').nth(1) else { continue };
        if !path.starts_with('/') || !is_identity_path(path) {
            continue;
        }
        for (at, _) in chunk.match_indices("get(") {
            let before = chunk[..at].chars().last().unwrap_or(' ');
            let after = chunk[at + 4..].trim_start();
            if before.is_alphanumeric() || before == '_' || !after.starts_with("routes::") {
                continue;
            }
            let handler: String = after
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == ':')
                .collect();
            found.push((format!("GET {path}"), handler));
        }
    }
    found
}

fn walk(dir: &Path, out: &mut Vec<(String, String)>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            let rel = path.strip_prefix(root()).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            out.push((rel, fs::read_to_string(&path).unwrap_or_default()));
        }
    }
}

fn fn_name(line: &str) -> Option<String> {
    let rest = line.trim_start().split("fn ").nth(1)?;
    let head = line.trim_start().split("fn ").next()?;
    if !head.split_whitespace().all(|w| ["pub", "pub(crate)", "async"].contains(&w)) {
        return None;
    }
    Some(rest.chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect())
}

/// `<file>::<enclosing fn>` of every production call of an identity loader.
fn loader_call_sites() -> Vec<String> {
    let mut sources = Vec::new();
    for group in ["crates", "bins"] {
        for entry in fs::read_dir(root().join(group)).into_iter().flatten().flatten() {
            walk(&entry.path().join("src"), &mut sources);
        }
    }
    let mut sites = Vec::new();
    for (file, text) in &sources {
        let lines: Vec<&str> = production(text).lines().collect();
        for (i, line) in lines.iter().enumerate() {
            let code = !line.trim_start().starts_with("//") && !line.trim_start().starts_with("use ");
            if !code || line.contains("fn ") || !LOADERS.iter().any(|l| line.contains(l)) {
                continue;
            }
            let owner = lines[..=i].iter().rev().find_map(|l| fn_name(l)).unwrap_or_default();
            sites.push(format!("{file}::{owner}"));
        }
    }
    sites
}

/// The body of `fn name` in `text` (brace-matched from the first `{` line end after it).
fn body<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let start = [format!("fn {name}("), format!("fn {name}<")]
        .iter()
        .find_map(|needle| text.find(needle.as_str()))?;
    let open = start + text[start..].find("{\n")?;
    let mut depth = 0;
    for (i, c) in text[open..].char_indices() {
        depth += match c { '{' => 1, '}' => -1, _ => 0 };
        if depth == 0 {
            return Some(&text[start..open + i + 1]);
        }
    }
    None
}

const SEGMENTS: [&str; 4] = ["\"roster\"", "\"members\"", "\"agents\"", "\"personal-agents\""];

/// `<file>::<segment>` for every production line of a credential allow-table crate that names an
/// identity path segment as a string literal.
fn grant_sites() -> Vec<String> {
    let mut sources = Vec::new();
    for krate in ["crates/momo-auth/src", "crates/momo-mcp/src"] {
        walk(&root().join(krate), &mut sources);
    }
    let mut sites = Vec::new();
    for (file, text) in &sources {
        for line in production(text).lines().filter(|l| !l.trim_start().starts_with("//")) {
            for segment in SEGMENTS.iter().filter(|s| line.contains(*s)) {
                sites.push(format!("{file}::{}", segment.trim_matches('"')));
            }
        }
    }
    sites.sort();
    sites.dedup();
    sites
}

fn unlisted(lib: &str, sites: &[String], doors: &[[String; 4]]) -> Vec<String> {
    let mut missing = Vec::new();
    for (door, handler) in identity_routes(lib) {
        if !doors.iter().any(|d| d[0] == "route" && d[1] == door && d[2] == handler) {
            missing.push(format!("{door} {handler}"));
        }
    }
    for site in sites {
        if !doors.iter().any(|d| ["call", "grant"].contains(&d[0].as_str()) && &d[2] == site) {
            missing.push(site.clone());
        }
    }
    missing
}

#[test]
fn every_identity_door_is_listed_and_names_its_verdict() {
    let doors = doors();
    let lib = read("bins/momo-server/src/lib.rs");
    let sites = loader_call_sites();
    assert!(identity_routes(&lib).len() >= 20 && sites.len() >= 15, "the scan found too little");
    let grants = grant_sites();
    assert!(grants.len() >= 3, "the allow-table scan found too little: {grants:?}");
    let sites: Vec<String> = sites.into_iter().chain(grants).collect();
    assert_eq!(unlisted(&lib, &sites, &doors), Vec::<String>::new(), "unlisted identity doors");
    for [kind, _, place, verdict] in &doors {
        if kind == "grant" {
            assert!(verdict.contains(':'), "{place}: verdict");
            continue;
        }
        let (file, name) = match kind.as_str() {
            "route" => {
                let parts: Vec<&str> = place.split("::").collect();
                (format!("bins/momo-server/src/routes/{}.rs", parts[1]), parts[2].to_string())
            }
            _ => {
                let (file, name) = place.rsplit_once("::").expect("file::fn");
                (file.to_string(), name.to_string())
            }
        };
        let text = read(&file);
        let found = body(production(&text), &name).unwrap_or_else(|| panic!("{place}: no fn"));
        let token = verdict.strip_prefix("reader:").or_else(|| verdict.strip_prefix("owner:"));
        match token {
            Some(token) => assert!(found.contains(token), "{place} no longer names {token}"),
            None => assert!(
                verdict.starts_with("deferred:") || verdict.starts_with("internal:"),
                "{place}: unknown verdict {verdict}"
            ),
        }
    }
}

#[test]
fn the_reader_verdict_is_one_sql_text_spliced_by_both_readers() {
    let text = read("crates/momo-messaging/src/identity.rs");
    let prod = production(&text);
    assert_eq!(prod.matches("macro_rules! member_visibility_sql").count(), 1);
    for reader in ["list_workspace_roster_with_status", "members_visible_to_viewer_in_tx"] {
        let found = body(prod, reader).expect(reader);
        assert!(found.contains("member_visibility_sql!()"), "{reader} must splice the verdict");
    }
}

#[test]
fn a_new_unlisted_door_turns_the_scan_red() {
    let doors = doors();
    let lib = r#".route("/v1/workspaces/{ws}/agents/{agent}/card", get(routes::agents::card))"#;
    assert_eq!(unlisted(lib, &[], &doors), vec!["GET /v1/workspaces/{ws}/agents/{agent}/card routes::agents::card"]);
    let listed = r#".route("/v1/workspaces/{ws}/roster", get(routes::roster::roster))"#;
    assert!(unlisted(listed, &[], &doors).is_empty());
    let stray = ["bins/momo-server/src/routes/x.rs::peek".to_string()];
    assert_eq!(unlisted("", &stray, &doors), stray.to_vec());
}
