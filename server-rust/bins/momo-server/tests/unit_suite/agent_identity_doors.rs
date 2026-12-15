//! ADR-0229 D1-6 · R12 (#7168 · #7424): the single inventory of doors that answer an agent's
//! name, owner, photo, audit or count (`agent_identity_doors.tsv`) checked against four sources:
//!
//! 1. the HTTP router (`bins/momo-server/src/lib.rs`) for every identity-shaped GET route;
//! 2. every production call site of an identity loader or the shared reader verdict (`LOADERS`);
//! 3. credential allow-tables (`crates/momo-auth/src`, `crates/momo-mcp/src`, `DEV_ROUTE_TABLE`);
//! 4. external Agent Port (`momo_mcp::TOOL_CATALOG`), Human MCP (`HUMAN_TOOL_CATALOG`), and
//!    Team AI helper (`READ_TOOL_NAMES` + `TOOL_READ_ATTACHMENT`) tool registries.
//!
//! * Any unlisted route, loader call, credential allow-table entry, or registered tool turns this
//!   test RED.
//! * Any `reader:` / `owner:` entry whose function body no longer names its verdict turns this
//!   test RED.
//! * The reader verdict is one SQL text (`macro_rules! member_visibility_sql`) spliced by both
//!   `list_workspace_roster_with_status` and `members_visible_to_viewer_in_tx`.

use std::fs;
use std::path::{Path, PathBuf};

const DOORS: &str = include_str!("../../agent_identity_doors.tsv");
const LOADERS: [&str; 5] = [
    "list_workspace_roster(",
    "list_workspace_roster_with_status(",
    "load_mention_candidates_in_tx(",
    "load_agent_read_facts_in_tx(",
    "members_visible_to_viewer_in_tx(",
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
    const TAILS: [&str; 9] = [
        "/roster",
        "/members",
        "/agents",
        "/personal-agents",
        "/agent-grants",
        "/agent-owner-notifications",
        "/usage/agents",
        "/usage/summary",
        "/search/messages",
    ];
    path.contains("{agent}")
        || (path.contains("{member}") && path.ends_with("/avatar/content"))
        || TAILS.iter().any(|tail| path.ends_with(tail))
}

/// `GET <path>` → `routes::<module>::<fn>` for every identity-shaped GET route in `lib`.
fn identity_routes(lib: &str) -> Vec<(String, String)> {
    let mut found = Vec::new();
    let chunks: Vec<&str> = lib.split(".route(").skip(1).collect();
    for chunk in chunks {
        let Some(path) = chunk.split('"').nth(1) else {
            continue;
        };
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
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            let rel = path
                .strip_prefix(root())
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, fs::read_to_string(&path).unwrap_or_default()));
        }
    }
}

fn fn_name(line: &str) -> Option<String> {
    let rest = line.trim_start().split("fn ").nth(1)?;
    let head = line.trim_start().split("fn ").next()?;
    if !head
        .split_whitespace()
        .all(|w| ["pub", "pub(crate)", "async"].contains(&w))
    {
        return None;
    }
    Some(
        rest.chars()
            .take_while(|c| c.is_alphanumeric() || *c == '_')
            .collect(),
    )
}

/// `<file>::<enclosing fn>` of every production call of an identity loader or reader verdict.
fn loader_call_sites() -> Vec<String> {
    let mut sources = Vec::new();
    for group in ["crates", "bins"] {
        for entry in fs::read_dir(root().join(group))
            .into_iter()
            .flatten()
            .flatten()
        {
            walk(&entry.path().join("src"), &mut sources);
        }
    }
    let mut sites = Vec::new();
    for (file, text) in &sources {
        let lines: Vec<&str> = production(text).lines().collect();
        for (i, line) in lines.iter().enumerate() {
            let code =
                !line.trim_start().starts_with("//") && !line.trim_start().starts_with("use ");
            if !code || line.contains("fn ") || !LOADERS.iter().any(|l| line.contains(l)) {
                continue;
            }
            let owner = lines[..=i]
                .iter()
                .rev()
                .find_map(|l| fn_name(l))
                .unwrap_or_default();
            sites.push(format!("{file}::{owner}"));
        }
    }
    sites.sort();
    sites.dedup();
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
        depth += match c {
            '{' => 1,
            '}' => -1,
            _ => 0,
        };
        if depth == 0 {
            return Some(&text[start..open + i + 1]);
        }
    }
    None
}

const SEGMENTS: [&str; 4] = [
    "\"roster\"",
    "\"members\"",
    "\"agents\"",
    "\"personal-agents\"",
];

/// `<file>::<segment>` for every production line of a credential allow-table crate that names an
/// identity path segment as a string literal, plus identity-shaped routes in `DEV_ROUTE_TABLE`.
fn grant_sites() -> Vec<(String, String)> {
    let mut sources = Vec::new();
    for krate in ["crates/momo-auth/src", "crates/momo-mcp/src"] {
        walk(&root().join(krate), &mut sources);
    }
    let mut sites = Vec::new();
    for (file, text) in &sources {
        for line in production(text)
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
        {
            for segment in SEGMENTS.iter().filter(|s| line.contains(*s)) {
                sites.push((
                    "-".to_string(),
                    format!("{file}::{}", segment.trim_matches('"')),
                ));
            }
        }
    }
    for route in momo_auth::dev_token::DEV_ROUTE_TABLE {
        if is_identity_path(route.template) {
            sites.push((
                "dev-route".to_string(),
                format!("{} {}", route.method, route.template),
            ));
        }
    }
    sites.sort();
    sites.dedup();
    sites
}

/// Every registered tool across Agent Port, Human MCP, and Team AI helper registries.
fn registered_tools() -> Vec<(String, String)> {
    let mut tools = Vec::new();
    for entry in &momo_mcp::TOOL_CATALOG {
        tools.push(("agent-port".to_string(), entry.name.to_string()));
    }
    for entry in &momo_mcp::human::HUMAN_TOOL_CATALOG {
        tools.push(("human-mcp".to_string(), entry.name.to_string()));
    }
    for name in momo_workspace_actions::team_ai_tools::READ_TOOL_NAMES {
        tools.push(("helper".to_string(), name.to_string()));
    }
    tools.push((
        "helper".to_string(),
        momo_workspace_actions::team_ai_tools::TOOL_READ_ATTACHMENT.to_string(),
    ));
    tools
}

fn unlisted(
    lib: &str,
    call_sites: &[String],
    grants: &[(String, String)],
    tools: &[(String, String)],
    doors: &[[String; 4]],
) -> Vec<String> {
    let mut missing = Vec::new();
    for (door, handler) in identity_routes(lib) {
        if !doors
            .iter()
            .any(|d| d[0] == "route" && d[1] == door && d[2] == handler)
        {
            missing.push(format!("route {door} {handler}"));
        }
    }
    for site in call_sites {
        if !doors.iter().any(|d| d[0] == "call" && &d[2] == site) {
            missing.push(format!("call {site}"));
        }
    }
    for (door, place) in grants {
        if !doors
            .iter()
            .any(|d| d[0] == "grant" && &d[1] == door && &d[2] == place)
        {
            missing.push(format!("grant {door} {place}"));
        }
    }
    for (registry, name) in tools {
        if !doors
            .iter()
            .any(|d| d[0] == "tool" && &d[1] == registry && &d[2] == name)
        {
            missing.push(format!("tool {registry} {name}"));
        }
    }
    missing
}

fn check_verdict_in_body(place: &str, verdict: &str, fn_body: &str) -> Result<(), String> {
    let token = verdict
        .strip_prefix("reader:")
        .or_else(|| verdict.strip_prefix("owner:"));
    match token {
        Some(token) if fn_body.contains(token) => Ok(()),
        Some(token) => Err(format!("{place} no longer names {token}")),
        None if verdict.starts_with("deferred:") || verdict.starts_with("internal:") => Ok(()),
        None => Err(format!("{place}: unknown verdict {verdict}")),
    }
}

#[test]
fn every_identity_door_is_listed_and_names_its_verdict() {
    let doors = doors();
    let lib = read("bins/momo-server/src/lib.rs");
    let calls = loader_call_sites();
    let grants = grant_sites();
    let tools = registered_tools();
    assert!(
        identity_routes(&lib).len() >= 23 && calls.len() >= 19,
        "the scan found too little: routes={} calls={}",
        identity_routes(&lib).len(),
        calls.len()
    );
    assert!(
        grants.len() >= 5,
        "the allow-table scan found too little: {grants:?}"
    );
    assert!(
        tools.len() >= 38,
        "the tool registry scan found too little: {}",
        tools.len()
    );
    assert_eq!(
        unlisted(&lib, &calls, &grants, &tools, &doors),
        Vec::<String>::new(),
        "unlisted identity doors"
    );
    for [kind, door, place, verdict] in &doors {
        if kind == "grant" || kind == "tool" {
            assert!(verdict.contains(':'), "{kind} {door} {place}: verdict");
            // Any Agent Port tool must never open a direct workspace roster (ADR-0229 R12).
            if kind == "tool" && door == "agent-port" {
                assert!(
                    !place.contains("roster") && !place.contains("members"),
                    "Agent Port must not expose workspace roster: {place}"
                );
            }
            continue;
        }
        let (file, name) = match kind.as_str() {
            "route" => {
                let parts: Vec<&str> = place.split("::").collect();
                (
                    format!("bins/momo-server/src/routes/{}.rs", parts[1]),
                    parts[2].to_string(),
                )
            }
            _ => {
                let (file, name) = place.rsplit_once("::").expect("file::fn");
                (file.to_string(), name.to_string())
            }
        };
        let text = read(&file);
        let found = body(production(&text), &name).unwrap_or_else(|| panic!("{place}: no fn"));
        if let Err(err) = check_verdict_in_body(place, verdict, found) {
            panic!("{err}");
        }
    }
}

#[test]
fn the_reader_verdict_is_one_sql_text_spliced_by_both_readers() {
    let text = read("crates/momo-messaging/src/identity.rs");
    let prod = production(&text);
    assert_eq!(
        prod.matches("macro_rules! member_visibility_sql").count(),
        1
    );
    for reader in [
        "list_workspace_roster_with_status",
        "members_visible_to_viewer_in_tx",
    ] {
        let found = body(prod, reader).expect(reader);
        assert!(
            found.contains("member_visibility_sql!()"),
            "{reader} must splice the verdict"
        );
    }
}

#[test]
fn a_new_unlisted_door_turns_the_scan_red() {
    let doors = doors();
    // 1. Unlisted identity GET route → RED.
    let lib = r#".route("/v1/workspaces/{ws}/agents/{agent}/card", get(routes::agents::card))"#;
    assert_eq!(
        unlisted(lib, &[], &[], &[], &doors),
        vec!["route GET /v1/workspaces/{ws}/agents/{agent}/card routes::agents::card"]
    );
    // 2. Unlisted member avatar route → RED.
    let avatar = r#".route("/v1/workspaces/{ws}/members/{member}/avatar/content", get(routes::member_avatar::leak))"#;
    assert_eq!(
        unlisted(avatar, &[], &[], &[], &doors),
        vec!["route GET /v1/workspaces/{ws}/members/{member}/avatar/content routes::member_avatar::leak"]
    );
    // 3. Listed route → green.
    let listed = r#".route("/v1/workspaces/{ws}/roster", get(routes::roster::roster))"#;
    assert!(unlisted(listed, &[], &[], &[], &doors).is_empty());
    // 4. Unlisted loader call site → RED.
    let stray = ["bins/momo-server/src/routes/x.rs::peek".to_string()];
    assert_eq!(
        unlisted("", &stray, &[], &[], &doors),
        vec!["call bins/momo-server/src/routes/x.rs::peek"]
    );
    // 5. Unlisted Agent Port or helper tool → RED.
    let stray_tools = [
        ("agent-port".to_string(), "oort_roster_peek".to_string()),
        ("helper".to_string(), "peek_agents".to_string()),
    ];
    assert_eq!(
        unlisted("", &[], &[], &stray_tools, &doors),
        vec![
            "tool agent-port oort_roster_peek",
            "tool helper peek_agents"
        ]
    );
    // 6. Removing the reader verdict call from a door body → RED.
    let stripped_body = "async fn content() { read_current_avatar_image_in_tx().await }";
    let err = check_verdict_in_body(
        "routes::member_avatar::content",
        "reader:members_visible_to_viewer_in_tx",
        stripped_body,
    )
    .expect_err("stripping the reader verdict must turn the check red");
    assert!(err.contains("members_visible_to_viewer_in_tx"), "{err}");
}
