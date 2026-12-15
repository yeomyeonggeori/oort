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
//! * Any `reader:` / `owner:` entry whose function body no longer **calls** its verdict (comments
//!   and string literals do not count) turns this test RED; so does a `tool` row whose claimed call
//!   is missing from that tool's own code, or an `internal:` tool whose code reaches an identity loader.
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

/// `text` with comments and string / char literals removed (newlines kept), so a name that survives
/// only in prose, a doc line, a trailing comment or a literal never counts as code.
fn code_only(text: &str) -> String {
    let c: Vec<char> = text.chars().collect();
    let ident = |ch: char| ch.is_alphanumeric() || ch == '_';
    let (mut out, mut i) = (String::new(), 0);
    while i < c.len() {
        let next = c.get(i + 1).copied();
        if c[i] == '/' && next == Some('/') {
            while i < c.len() && c[i] != '\n' {
                i += 1;
            }
        } else if c[i] == '/' && next == Some('*') {
            let mut depth = 0;
            while i < c.len() {
                if c[i] == '/' && c.get(i + 1) == Some(&'*') {
                    depth += 1;
                    i += 2;
                } else if c[i] == '*' && c.get(i + 1) == Some(&'/') {
                    depth -= 1;
                    i += 2;
                    if depth == 0 {
                        break;
                    }
                } else {
                    if c[i] == '\n' {
                        out.push('\n');
                    }
                    i += 1;
                }
            }
        } else if c[i] == 'r'
            && matches!(next, Some('"' | '#'))
            && (i == 0 || !ident(c[i - 1]))
            && {
                let mut j = i + 1;
                while c.get(j) == Some(&'#') {
                    j += 1;
                }
                c.get(j) == Some(&'"')
            }
        {
            let mut hashes = 0;
            i += 1;
            while c[i] == '#' {
                hashes += 1;
                i += 1;
            }
            i += 1;
            while i < c.len() {
                if c[i] == '"' && (1..=hashes).all(|k| c.get(i + k) == Some(&'#')) {
                    i += 1 + hashes;
                    break;
                }
                if c[i] == '\n' {
                    out.push('\n');
                }
                i += 1;
            }
            out.push_str("\"\"");
        } else if c[i] == '"' {
            i += 1;
            while i < c.len() && c[i] != '"' {
                if c[i] == '\\' {
                    i += 1;
                }
                if c.get(i) == Some(&'\n') {
                    out.push('\n');
                }
                i += 1;
            }
            i += 1;
            out.push_str("\"\"");
        } else if c[i] == '\'' && next == Some('\\') {
            i += 2;
            while i < c.len() && c[i] != '\'' {
                i += 1;
            }
            i += 1;
            out.push_str("''");
        } else if c[i] == '\'' && c.get(i + 2) == Some(&'\'') {
            i += 3;
            out.push_str("''");
        } else {
            out.push(c[i]);
            i += 1;
        }
    }
    out
}

/// Production code of a source file with comments and literals removed.
fn code(text: &str) -> String {
    code_only(production(text))
}

/// True when `scope` (already [`code_only`]) **calls** `name`: the name as a whole path segment
/// run, then `(` (or a turbofish), and not the `fn name(` declaration itself.
fn calls(scope: &str, name: &str) -> bool {
    scope.match_indices(name).any(|(at, _)| {
        let before = scope[..at].chars().last();
        let after = scope[at + name.len()..].trim_start();
        let declared = scope[..at].trim_end().ends_with("fn");
        !before.is_some_and(|ch| ch.is_alphanumeric() || ch == '_')
            && !declared
            && (after.starts_with('(') || after.starts_with("::<"))
    })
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

/// `reader:` / `owner:` rows of a route or call: the named verdict must be **called** in the body
/// (`fn_body` is [`code_only`] text).
fn check_verdict_in_body(place: &str, verdict: &str, fn_body: &str) -> Result<(), String> {
    let token = verdict
        .strip_prefix("reader:")
        .or_else(|| verdict.strip_prefix("owner:"));
    match token {
        Some(token) if calls(fn_body, token) => Ok(()),
        Some(token) => Err(format!("{place} no longer calls {token}")),
        None if verdict.starts_with("deferred:") || verdict.starts_with("internal:") => Ok(()),
        None => Err(format!("{place}: unknown verdict {verdict}")),
    }
}

/// Arm of a `match` (arms at eight spaces of indent, headed by a `TOOL_*` constant) that names `constant`.
fn arm_of<'a>(scope: &'a str, constant: &str) -> Option<&'a str> {
    let header = |line: &str| {
        let indent = line.len() - line.trim_start().len();
        indent == 8 && (line.trim_start().starts_with("TOOL_") || line.contains("::TOOL_"))
    };
    let mut start = None;
    let mut offset = 0;
    for line in scope.split_inclusive('\n') {
        if header(line) {
            if let Some(from) = start {
                return Some(&scope[from..offset]);
            }
            let head = line.split("=>").next().unwrap_or(line);
            if head
                .split(|ch: char| !(ch.is_alphanumeric() || ch == '_'))
                .any(|word| word == constant)
            {
                start = Some(offset);
            }
        }
        offset += line.len();
    }
    start.map(|from| &scope[from..])
}

/// `<file>.rs[::<fn>[#<TOOL_CONST>]]` → the [`code_only`] text of that file, fn body or match arm.
fn tool_scope(locator: &str, read: &dyn Fn(&str) -> String) -> Result<String, String> {
    let end = locator.find(".rs").ok_or("locator without a .rs file")? + 3;
    let (file, rest) = locator.split_at(end);
    let text = code(&read(file));
    let Some(rest) = rest.strip_prefix("::") else {
        return Ok(text);
    };
    let (name, arm) = match rest.split_once('#') {
        Some((name, arm)) => (name, Some(arm)),
        None => (rest, None),
    };
    let found = body(&text, name).ok_or(format!("{locator}: no fn {name}"))?;
    match arm {
        Some(constant) => arm_of(found, constant)
            .map(str::to_string)
            .ok_or(format!("{locator}: no arm {constant}")),
        None => Ok(found.to_string()),
    }
}

/// A `tool` row's claim against the tool's own code. `reader:` / `owner:` name calls (`a+b`) the tool
/// must make; `internal:` claims the tool answers no member identity, so its scope must make no
/// identity-loader, roster or search call at all.
fn check_tool_claim(
    door: &str,
    place: &str,
    verdict: &str,
    read: &dyn Fn(&str) -> String,
) -> Result<(), String> {
    let row = format!("tool {door} {place}");
    let (kind, rest) = verdict
        .split_once(':')
        .ok_or(format!("{row}: verdict without a kind"))?;
    let (claim, locator) = rest
        .rsplit_once('@')
        .ok_or(format!("{row}: verdict names no @<file> to check"))?;
    let scope = tool_scope(locator, read).map_err(|err| format!("{row}: {err}"))?;
    match kind {
        "reader" | "owner" => {
            let names: Vec<&str> = claim.split('+').collect();
            if names.iter().any(|name| name.is_empty()) {
                return Err(format!("{row}: empty call name in {claim}"));
            }
            for name in names {
                if !calls(&scope, name) {
                    return Err(format!("{row} claims {kind}:{name} but {locator} never calls it"));
                }
            }
            Ok(())
        }
        "internal" => {
            let forbidden = LOADERS
                .iter()
                .copied()
                .chain(["routes::roster::", "routes::search::", "member_visibility_sql"]);
            for name in forbidden {
                if scope.contains(name) {
                    return Err(format!(
                        "{row} claims internal but {locator} reaches {name}"
                    ));
                }
            }
            if claim.trim().is_empty() {
                return Err(format!("{row}: internal without a reason"));
            }
            Ok(())
        }
        other => Err(format!("{row}: a tool row cannot be {other}")),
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
        if kind == "tool" {
            // Any Agent Port tool must never open a direct workspace roster (ADR-0229 R12).
            if door == "agent-port" {
                assert!(
                    !place.contains("roster") && !place.contains("members"),
                    "Agent Port must not expose workspace roster: {place}"
                );
            }
            if let Err(err) = check_tool_claim(door, place, verdict, &read) {
                panic!("{err}");
            }
            continue;
        }
        if kind == "grant" {
            assert!(verdict.contains(':'), "{kind} {door} {place}: verdict");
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
        let stripped = code(&text);
        let found = body(&stripped, &name).unwrap_or_else(|| panic!("{place}: no fn"));
        if let Err(err) = check_verdict_in_body(place, verdict, found) {
            panic!("{err}");
        }
    }
}

#[test]
fn the_reader_verdict_is_one_sql_text_spliced_by_both_readers() {
    let text = read("crates/momo-messaging/src/identity.rs");
    let prod_text = code(&text);
    let prod = prod_text.as_str();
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

/// Source text for `check_tool_claim` that never touches the disk.
fn fake(text: &'static str) -> impl Fn(&str) -> String {
    move |_| text.to_string()
}

#[test]
fn a_comment_or_a_literal_that_keeps_the_name_does_not_count_as_the_call() {
    let verdict = "reader:members_visible_to_viewer_in_tx@x.rs::list_members";
    // The call is there → green (the positive control for the three variants below).
    let live = fake("async fn list_members() {\n    members_visible_to_viewer_in_tx(conn).await;\n}\n");
    check_tool_claim("helper", "list_members", verdict, &live).expect("a real call is green");
    // 1. Call commented out, the name left in a comment above and beside it → RED.
    let commented = fake(
        "async fn list_members() {\n    // members_visible_to_viewer_in_tx(conn) decides\n    // members_visible_to_viewer_in_tx(conn).await;\n    let x = 1; /* members_visible_to_viewer_in_tx(conn) */\n}\n",
    );
    let err = check_tool_claim("helper", "list_members", verdict, &commented).expect_err("commented call");
    assert!(err.contains("claims reader:members_visible_to_viewer_in_tx") && err.contains("never calls it"), "{err}");
    // 2. The name only in a string (and a raw string) → RED.
    let literal = fake(
        "async fn list_members() {\n    let a = \"members_visible_to_viewer_in_tx(conn)\";\n    let b = r#\"members_visible_to_viewer_in_tx(conn)\"#;\n}\n",
    );
    assert!(check_tool_claim("helper", "list_members", verdict, &literal).is_err());
    // 3. The name as a mere mention (no call), or as the tail of another name → RED.
    let mention = fake(
        "async fn list_members() {\n    let f = members_visible_to_viewer_in_tx;\n    other_members_visible_to_viewer_in_tx(conn);\n}\n",
    );
    assert!(check_tool_claim("helper", "list_members", verdict, &mention).is_err());
    // A wrong claim (another function) → RED even though the body is "protected".
    let wrong = "reader:list_channel_page@x.rs::list_members";
    let err = check_tool_claim("helper", "list_members", wrong, &live).expect_err("wrong claim");
    assert!(err.contains("claims reader:list_channel_page") && err.contains("never calls it"), "{err}");
    // Every `+` name must be called.
    let two = "reader:members_visible_to_viewer_in_tx+audience.allows@x.rs::list_members";
    assert!(check_tool_claim("helper", "list_members", two, &live).is_err());
    // The same check guards route and call rows.
    assert!(check_verdict_in_body("r", "reader:a_verdict", &code_only("fn r() { /* a_verdict() */ }")).is_err());
    assert!(check_verdict_in_body("r", "reader:a_verdict", "fn r() { a_verdict(x) }").is_ok());
}

#[test]
fn a_tool_row_that_claims_internal_must_not_reach_an_identity_loader() {
    let verdict = "internal:own inbox@x.rs::run_tool#TOOL_INBOX";
    let source = fake(
        "async fn run_tool() {\n    match tool {\n        TOOL_INBOX => encode(inbox()),\n        TOOL_MEMBERS => {\n            list_workspace_roster_with_status(conn).await\n        }\n    }\n}\n",
    );
    check_tool_claim("human-mcp", "oort_me_inbox", verdict, &source).expect("its own arm is clean");
    // The same claim for the arm that calls a loader → RED.
    let leaking = "internal:own inbox@x.rs::run_tool#TOOL_MEMBERS";
    let err = check_tool_claim("human-mcp", "oort_me_inbox", leaking, &source).expect_err("loader");
    assert!(err.contains("list_workspace_roster_with_status("), "{err}");
    // An unknown arm or fn is a red row, never a silent pass.
    let missing = "internal:x@x.rs::run_tool#TOOL_NOPE";
    assert!(check_tool_claim("human-mcp", "t", missing, &source).is_err());
    // A row with no `@file` cannot be checked → RED.
    assert!(check_tool_claim("human-mcp", "t", "internal:no place", &source).is_err());
    // A comment naming a loader inside the arm is not a reach.
    let prose = fake("async fn run_tool() {\n    match tool {\n        TOOL_INBOX => {\n            // never list_workspace_roster_with_status(conn)\n            encode(inbox())\n        }\n    }\n}\n");
    check_tool_claim("human-mcp", "oort_me_inbox", verdict, &prose).expect("prose is not a call");
}
