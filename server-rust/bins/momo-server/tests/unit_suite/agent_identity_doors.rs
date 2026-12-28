//! ADR-0229 D1-6 · R12 (#7168 · #7424 · #7625): feature-split inventory of doors that answer an
//! agent's name, owner, photo, audit or count (`agent_identity_doors/*.tsv`) checked as one set
//! against four sources:
//!
//! 1. the mounted HTTP router for every identity-shaped GET route;
//! 2. every production call site of an identity loader or the shared reader verdict (`LOADERS`);
//! 3. credential allow-tables (`crates/momo-auth/src`, `crates/momo-mcp/src`, `DEV_ROUTE_TABLE`);
//! 4. external Agent Port (`momo_mcp::TOOL_CATALOG`), Human MCP (`HUMAN_TOOL_CATALOG`), and
//!    Team AI helper (`READ_TOOL_NAMES` + `TOOL_READ_ATTACHMENT`) tool registries.
//!
//! * Any unlisted route, loader call, credential allow-table entry, or registered tool — including
//!   deleting an entire feature `.tsv` file — turns this test RED.
//! * Any duplicate `(kind, door, place)` row across or within feature `.tsv` files, stale row not
//!   backed by source, or unknown/empty verdict turns this test RED.
//! * Any `reader:` / `owner:` entry whose function body no longer **calls** its verdict (comments
//!   and string literals do not count) turns this test RED; so does a `tool` row whose claimed call
//!   is missing from that tool's own code, or an `internal:` tool whose code reaches an identity loader.
//! * The reader verdict is one SQL text (`macro_rules! member_visibility_sql`) spliced by both
//!   `list_workspace_roster_with_status` and `members_visible_to_viewer_in_tx`.

use super::route_inventory::{fixture, mounted, Route};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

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

fn doors_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("agent_identity_doors")
}

fn read(rel: &str) -> String {
    fs::read_to_string(root().join(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

fn production(text: &str) -> &str {
    text.split("#[cfg(test)]").next().unwrap_or(text)
}

/// `text` with comments and string / char literals removed (newlines kept), so a name that survives
/// only in prose, a doc line, a trailing comment or a literal never counts as code.
pub(super) fn code_only(text: &str) -> String {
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
pub(super) fn calls(scope: &str, name: &str) -> bool {
    if name.trim().is_empty() {
        return false;
    }
    scope.match_indices(name).any(|(at, _)| {
        let before = scope[..at].chars().last();
        let after = scope[at + name.len()..].trim_start();
        let declared = scope[..at].trim_end().ends_with("fn");
        !before.is_some_and(|ch| ch.is_alphanumeric() || ch == '_')
            && !declared
            && (after.starts_with('(') || after.starts_with("::<"))
    })
}

/// Read every feature `.tsv` file directly inside `dir` in deterministic sorted order.
/// Fail closed on missing/empty directories, subdirectories, or non-`.tsv` files.
fn read_door_files(dir: &Path) -> Result<BTreeMap<String, String>, String> {
    let entries = fs::read_dir(dir)
        .map_err(|err| format!("cannot read doors dir {}: {err}", dir.display()))?;
    let mut files = BTreeMap::new();
    for entry in entries {
        let entry = entry.map_err(|err| format!("cannot read entry in {}: {err}", dir.display()))?;
        let path = entry.path();
        let file_name_os = entry.file_name();
        let file_name = file_name_os
            .to_str()
            .ok_or_else(|| format!("non-UTF-8 entry in {}: {:?}", dir.display(), file_name_os))?;
        if file_name == ".DS_Store" {
            continue;
        }
        let metadata = fs::metadata(&path)
            .map_err(|err| format!("cannot stat {}: {err}", path.display()))?;
        if metadata.is_dir() {
            return Err(format!(
                "agent_identity_doors must be a flat directory of .tsv files; unexpected subdirectory: {file_name}"
            ));
        }
        if !metadata.is_file() || !file_name.ends_with(".tsv") {
            return Err(format!(
                "agent_identity_doors contains an unexpected non-.tsv entry: {file_name}"
            ));
        }
        let text = fs::read_to_string(&path)
            .map_err(|err| format!("cannot read {}: {err}", path.display()))?;
        files.insert(file_name.to_string(), text);
    }
    if files.is_empty() {
        return Err(format!(
            "{} contains no .tsv door files",
            dir.display()
        ));
    }
    Ok(files)
}

/// Parse all feature `.tsv` files into one flat `(kind, door, place, verdict)` table, rejecting
/// empty files, malformed rows, unknown kinds, and duplicate `(kind, door, place)` entries.
fn parse_door_files(files: &BTreeMap<String, String>) -> Result<Vec<[String; 4]>, String> {
    if files.is_empty() {
        return Err("no agent_identity_doors .tsv files to parse".to_string());
    }
    let mut rows = Vec::new();
    let mut seen: BTreeMap<(String, String, String), String> = BTreeMap::new();
    for (file_name, text) in files {
        let mut count_in_file = 0usize;
        for (line_no, raw_line) in text.lines().enumerate() {
            let line = raw_line.trim_end_matches('\r');
            if line.trim().is_empty() || line.starts_with('#') {
                continue;
            }
            let cols: Vec<&str> = line.split('\t').collect();
            if cols.len() != 4 {
                return Err(format!(
                    "{file_name}:{}: expected four tab-separated columns, got {}: {line}",
                    line_no + 1,
                    cols.len()
                ));
            }
            if cols.iter().any(|col| col.trim().is_empty()) {
                return Err(format!(
                    "{file_name}:{}: empty column in row: {line}",
                    line_no + 1
                ));
            }
            let kind = cols[0];
            if !matches!(kind, "route" | "call" | "grant" | "tool") {
                return Err(format!(
                    "{file_name}:{}: unknown door kind `{kind}`",
                    line_no + 1
                ));
            }
            if kind == "call" && cols[1] != "-" {
                return Err(format!(
                    "{file_name}:{}: call door must be `-`, got `{}`",
                    line_no + 1,
                    cols[1]
                ));
            }
            let key = (cols[0].to_string(), cols[1].to_string(), cols[2].to_string());
            let origin = format!("{file_name}:{}", line_no + 1);
            if let Some(prev) = seen.insert(key.clone(), origin.clone()) {
                return Err(format!(
                    "duplicate identity door `{} {} {}` at {origin} (already listed at {prev})",
                    key.0, key.1, key.2
                ));
            }
            rows.push([0, 1, 2, 3].map(|i| cols[i].to_string()));
            count_in_file += 1;
        }
        if count_in_file == 0 {
            return Err(format!("{file_name}: contains no door rows"));
        }
    }
    Ok(rows)
}

/// (kind, door, place, verdict)
fn doors() -> Vec<[String; 4]> {
    read_door_files(&doors_dir())
        .and_then(|files| parse_door_files(&files))
        .unwrap_or_else(|err| panic!("{err}"))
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

fn identity_routes(routes: &[Route]) -> Vec<(String, String)> {
    routes
        .iter()
        .filter(|r| r.method == "GET" && is_identity_path(&r.path))
        .map(|r| (format!("GET {}", r.path), r.handler.clone()))
        .collect()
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

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct GrantSite {
    door: String,
    place: String,
    rule: GrantRule,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum GrantRule {
    /// Entry in `DEV_ROUTE_TABLE`: opens a mounted route under an exact `dev:*` scope.
    DevRoute { scope: String },
    /// Path-segment mention in a credential allow-table that allows one or more identity GET
    /// routes (`"METHOD /path"`). Its verdict kind must match those allowed routes.
    AllowedRoutes(Vec<String>),
    /// Non-path string literal in a credential crate that opens no identity route in its
    /// allow-table; its verdict must be `internal:`.
    NonRouteLiteral,
    /// Unwired source file containing route-path literals alongside an identity segment.
    UnwiredAllowTable,
}

fn concrete_route_path(template: &str) -> String {
    let ws = uuid::Uuid::from_u128(1).to_string();
    let other = uuid::Uuid::from_u128(2).to_string();
    let mut out = String::with_capacity(template.len() + 64);
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let Some(close) = after.find('}') else {
            out.push('{');
            rest = after;
            break;
        };
        if &after[..close] == "ws" {
            out.push_str(&ws);
        } else {
            out.push_str(&other);
        }
        rest = &after[close + 1..];
    }
    out.push_str(rest);
    out
}

fn classify_segment_grant(file: &str, segment: &str, text: &str, routes: &[Route]) -> GrantRule {
    let ws = uuid::Uuid::from_u128(1);
    let matching_routes = |pred: &dyn Fn(&Route, &str) -> bool| -> Vec<String> {
        let mut allowed: Vec<String> = routes
            .iter()
            .filter(|r| r.method == "GET" && is_identity_path(&r.path))
            .filter(|r| r.path.split('/').any(|part| part == segment))
            .filter(|r| pred(r, &concrete_route_path(&r.path)))
            .map(|r| format!("{} {}", r.method, r.path))
            .collect();
        allowed.sort();
        allowed.dedup();
        allowed
    };
    let allowed = match file {
        "crates/momo-auth/src/push_fetch_token.rs" => matching_routes(&|r, path| {
            momo_auth::push_fetch_token::push_fetch_route_allowed(&r.method, path, ws)
        }),
        "crates/momo-auth/src/agent_scope.rs" => matching_routes(&|r, path| {
            momo_auth::agent_scope::required_agent_scope(&r.method, path).is_some()
        }),
        "crates/momo-auth/src/push_action_token.rs" => matching_routes(&|r, path| {
            momo_auth::push_action_token::push_action_route_allowed(&r.method, path, ws)
        }),
        "crates/momo-auth/src/dev_token.rs" => matching_routes(&|r, _| {
            momo_auth::dev_token::required_dev_scope(&r.method, &r.path).is_some()
        }),
        _ => {
            let prod = production(text);
            if prod.contains("\"v1\"") && prod.contains("\"workspaces\"") {
                return GrantRule::UnwiredAllowTable;
            }
            Vec::new()
        }
    };
    if allowed.is_empty() {
        GrantRule::NonRouteLiteral
    } else {
        GrantRule::AllowedRoutes(allowed)
    }
}

/// `<file>::<segment>` for every production line of a credential allow-table crate that names an
/// identity path segment as a string literal, plus identity-shaped routes in `DEV_ROUTE_TABLE`,
/// paired with the actual authorization rule verified against each allow-table.
fn grant_sites(routes: &[Route]) -> Vec<GrantSite> {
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
                let seg = segment.trim_matches('"');
                sites.push(GrantSite {
                    door: "-".to_string(),
                    place: format!("{file}::{seg}"),
                    rule: classify_segment_grant(file, seg, text, routes),
                });
            }
        }
    }
    for route in momo_auth::dev_token::DEV_ROUTE_TABLE {
        if is_identity_path(route.template) {
            sites.push(GrantSite {
                door: "dev-route".to_string(),
                place: format!("{} {}", route.method, route.template),
                rule: GrantRule::DevRoute {
                    scope: route.scope.to_string(),
                },
            });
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
    for name in [
        momo_workspace_actions::team_ai_tools::TOOL_READ_ATTACHMENT,
        momo_workspace_actions::team_ai_conversation::TOOL_READ_CONVERSATION,
    ] {
        tools.push(("helper".to_string(), name.to_string()));
    }
    tools
}

fn unlisted(
    routes: &[Route],
    call_sites: &[String],
    grants: &[GrantSite],
    tools: &[(String, String)],
    doors: &[[String; 4]],
) -> Vec<String> {
    let mut missing = Vec::new();
    for (door, handler) in identity_routes(routes) {
        if !doors
            .iter()
            .any(|d| d[0] == "route" && d[1] == door && d[2] == handler)
        {
            missing.push(format!("route {door} {handler}"));
        }
    }
    for site in call_sites {
        if !doors
            .iter()
            .any(|d| d[0] == "call" && d[1] == "-" && &d[2] == site)
        {
            missing.push(format!("call {site}"));
        }
    }
    for grant in grants {
        if !doors
            .iter()
            .any(|d| d[0] == "grant" && d[1] == grant.door && d[2] == grant.place)
        {
            missing.push(format!("grant {} {}", grant.door, grant.place));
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
        Some(token) if token.trim().is_empty() => {
            Err(format!("{place}: {verdict} without a function name"))
        }
        Some(token) if calls(fn_body, token) => Ok(()),
        Some(token) => Err(format!("{place} no longer calls {token}")),
        None => match verdict
            .strip_prefix("deferred:")
            .or_else(|| verdict.strip_prefix("internal:"))
        {
            Some(reason) if !reason.trim().is_empty() => Ok(()),
            Some(_) => Err(format!("{place}: {verdict} without a reason")),
            None => Err(format!("{place}: unknown verdict {verdict}")),
        },
    }
}

fn split_trailing_scope(reason: &str) -> Option<(&str, &str)> {
    let trimmed = reason.trim_end();
    let inner = trimmed.strip_suffix(')')?;
    let (before, scope) = inner.rsplit_once('(')?;
    let scope = scope.trim();
    if scope.is_empty() || scope.chars().any(char::is_whitespace) {
        return None;
    }
    Some((before, scope))
}

fn route_verdict_kind<'a>(doors: &'a [[String; 4]], route_door: &str) -> Option<&'a str> {
    doors
        .iter()
        .find(|d| d[0] == "route" && d[1] == route_door)
        .and_then(|d| d[3].split_once(':'))
        .map(|(kind, _)| kind)
}

fn check_grant_verdict(
    grant: &GrantSite,
    verdict: &str,
    doors: &[[String; 4]],
) -> Result<(), String> {
    let door = grant.door.as_str();
    let place = grant.place.as_str();
    let Some((kind, reason)) = verdict.split_once(':') else {
        return Err(format!("grant {door} {place}: unknown verdict {verdict}"));
    };
    if !matches!(kind, "reader" | "owner" | "deferred" | "internal") {
        return Err(format!("grant {door} {place}: unknown verdict {verdict}"));
    }
    if reason.trim().is_empty() {
        return Err(format!("grant {door} {place}: verdict without a reason"));
    }
    match &grant.rule {
        GrantRule::DevRoute {
            scope: expected_scope,
        } => {
            if kind == "internal" {
                return Err(format!(
                    "grant {door} {place}: dev-route opens an HTTP route and cannot be internal"
                ));
            }
            if let Some(route_kind) = route_verdict_kind(doors, place) {
                if kind != route_kind {
                    return Err(format!(
                        "grant {door} {place}: verdict kind `{kind}` does not match route verdict kind `{route_kind}`"
                    ));
                }
            }
            let Some((before_scope, claimed_scope)) = split_trailing_scope(reason) else {
                return Err(format!(
                    "grant {door} {place}: verdict must name allow-table scope `({expected_scope})`"
                ));
            };
            if before_scope.trim().is_empty() {
                return Err(format!("grant {door} {place}: verdict without a reason"));
            }
            if claimed_scope != expected_scope {
                return Err(format!(
                    "grant {door} {place}: verdict claims scope `{claimed_scope}` but allow-table requires `{expected_scope}`"
                ));
            }
            Ok(())
        }
        GrantRule::AllowedRoutes(allowed_routes) => {
            if kind == "internal" {
                return Err(format!(
                    "grant {door} {place}: allow-table opens {allowed_routes:?} and cannot be internal"
                ));
            }
            if allowed_routes.is_empty() {
                return Err(format!(
                    "grant {door} {place}: AllowedRoutes rule must name at least one route"
                ));
            }
            let mut expected_kinds = Vec::new();
            for route_door in allowed_routes {
                let route_kind = route_verdict_kind(doors, route_door).ok_or_else(|| {
                    format!(
                        "grant {door} {place}: allowed route `{route_door}` has no matching route verdict"
                    )
                })?;
                expected_kinds.push(route_kind);
            }
            if !expected_kinds.iter().all(|expected| *expected == kind) {
                return Err(format!(
                    "grant {door} {place}: verdict kind `{kind}` does not match allowed route(s) {allowed_routes:?} (expected {expected_kinds:?})"
                ));
            }
            Ok(())
        }
        GrantRule::NonRouteLiteral => {
            if kind != "internal" {
                return Err(format!(
                    "grant {door} {place}: allow-table grants no identity route for this segment, expected `internal:` verdict, got `{kind}`"
                ));
            }
            Ok(())
        }
        GrantRule::UnwiredAllowTable => Err(format!(
            "grant {door} {place}: source file looks like a route allow-table not wired into grant_sites"
        )),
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
            if names.iter().any(|name| name.trim().is_empty()) {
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

fn verify_doors(
    routes: &[Route],
    call_sites: &[String],
    grants: &[GrantSite],
    tools: &[(String, String)],
    doors: &[[String; 4]],
    read_source: &dyn Fn(&str) -> String,
) -> Result<(), String> {
    let missing = unlisted(routes, call_sites, grants, tools, doors);
    if !missing.is_empty() {
        return Err(format!("unlisted identity doors: {missing:?}"));
    }
    let mut seen_call_places: BTreeSet<&str> = BTreeSet::new();
    for [kind, door, place, verdict] in doors {
        match kind.as_str() {
            "tool" => {
                if !tools.iter().any(|(r, n)| r == door && n == place) {
                    return Err(format!("unregistered tool door: {door} {place}"));
                }
                // Any Agent Port tool must never open a direct workspace roster (ADR-0229 R12).
                if door == "agent-port"
                    && (place.contains("roster") || place.contains("members"))
                {
                    return Err(format!(
                        "Agent Port must not expose workspace roster: {place}"
                    ));
                }
                check_tool_claim(door, place, verdict, read_source)?;
            }
            "grant" => {
                let Some(grant) = grants.iter().find(|g| g.door == *door && g.place == *place)
                else {
                    return Err(format!("stale grant door not in source: {door} {place}"));
                };
                check_grant_verdict(grant, verdict, doors)?;
            }
            "route" => {
                let Some((method, path)) = door.split_once(' ') else {
                    return Err(format!("route door must be `METHOD path`: {door}"));
                };
                if !routes
                    .iter()
                    .any(|r| r.method == method && r.path == path && r.handler == *place)
                {
                    return Err(format!("unmounted identity door: {door} {place}"));
                }
                let parts: Vec<&str> = place.split("::").collect();
                if parts.len() != 3 {
                    return Err(format!("route place must be `routes::<mod>::<fn>`: {place}"));
                }
                let file = format!("bins/momo-server/src/routes/{}.rs", parts[1]);
                let name = parts[2];
                let text = read_source(&file);
                let stripped = code(&text);
                let found = body(&stripped, name)
                    .ok_or_else(|| format!("{place}: no fn {name} in {file}"))?;
                check_verdict_in_body(place, verdict, found)?;
            }
            "call" => {
                if door != "-" {
                    return Err(format!("call door must be `-`, got `{door}` for {place}"));
                }
                if !seen_call_places.insert(place.as_str()) {
                    return Err(format!("duplicate call door for {place}"));
                }
                if !call_sites.iter().any(|site| site == place) {
                    return Err(format!("stale call door not in source: {place}"));
                }
                let Some((file, name)) = place.rsplit_once("::") else {
                    return Err(format!("call place must be `<file>::<fn>`: {place}"));
                };
                let text = read_source(file);
                let stripped = code(&text);
                let found = body(&stripped, name)
                    .ok_or_else(|| format!("{place}: no fn {name} in {file}"))?;
                check_verdict_in_body(place, verdict, found)?;
            }
            other => return Err(format!("unknown door kind: {other}")),
        }
    }
    Ok(())
}

#[test]
fn every_identity_door_is_listed_and_names_its_verdict() {
    let doors = doors();
    let routes = mounted();
    let calls = loader_call_sites();
    let grants = grant_sites(routes);
    let tools = registered_tools();
    assert!(
        identity_routes(routes).len() >= 23 && calls.len() >= 19,
        "the scan found too little: routes={} calls={}",
        identity_routes(routes).len(),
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
    if let Err(err) = verify_doors(routes, &calls, &grants, &tools, &doors, &read) {
        panic!("{err}");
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
        unlisted(&fixture(lib), &[], &[], &[], &doors),
        vec!["route GET /v1/workspaces/{ws}/agents/{agent}/card routes::agents::card"]
    );
    // 2. Unlisted member avatar route → RED.
    let avatar = r#".route("/v1/workspaces/{ws}/members/{member}/avatar/content", get(routes::member_avatar::leak))"#;
    assert_eq!(
        unlisted(&fixture(avatar), &[], &[], &[], &doors),
        vec!["route GET /v1/workspaces/{ws}/members/{member}/avatar/content routes::member_avatar::leak"]
    );
    // 3. Listed route → green.
    let listed = r#".route("/v1/workspaces/{ws}/roster", get(routes::roster::roster))"#;
    assert!(unlisted(&fixture(listed), &[], &[], &[], &doors).is_empty());
    // 4. Unlisted loader call site → RED.
    let stray = ["bins/momo-server/src/routes/x.rs::peek".to_string()];
    assert_eq!(
        unlisted(&[], &stray, &[], &[], &doors),
        vec!["call bins/momo-server/src/routes/x.rs::peek"]
    );
    // 5. Unlisted Agent Port or helper tool → RED.
    let stray_tools = [
        ("agent-port".to_string(), "oort_roster_peek".to_string()),
        ("helper".to_string(), "peek_agents".to_string()),
    ];
    assert_eq!(
        unlisted(&[], &[], &[], &stray_tools, &doors),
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

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "momo-agent-identity-doors-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn feature_tsv_files_detect_duplicates_malformed_rows_and_empty_dirs() {
    let mut valid = BTreeMap::new();
    valid.insert(
        "a.tsv".to_string(),
        "# comment\nroute\tGET /v1/workspaces/{ws}/roster\troutes::roster::roster\treader:list_workspace_roster_with_status\n".to_string(),
    );
    valid.insert(
        "b.tsv".to_string(),
        "grant\t-\tcrates/momo-auth/src/dev_token.rs::members\tinternal:an access-policy name\n"
            .to_string(),
    );
    let parsed = parse_door_files(&valid).expect("two disjoint feature files are valid");
    assert_eq!(parsed.len(), 2);

    // 1. Cross-file duplicate (same verdict) → RED.
    let mut cross_dup = valid.clone();
    cross_dup.insert(
        "c.tsv".to_string(),
        "route\tGET /v1/workspaces/{ws}/roster\troutes::roster::roster\treader:list_workspace_roster_with_status\n".to_string(),
    );
    let err = parse_door_files(&cross_dup).expect_err("cross-file duplicate must fail");
    assert!(
        err.contains("duplicate") && err.contains("a.tsv") && err.contains("c.tsv"),
        "{err}"
    );

    // 2. Cross-file duplicate with conflicting verdict → RED.
    let mut conflict = valid.clone();
    conflict.insert(
        "c.tsv".to_string(),
        "route\tGET /v1/workspaces/{ws}/roster\troutes::roster::roster\towner:require_owner\n"
            .to_string(),
    );
    let err = parse_door_files(&conflict).expect_err("conflicting duplicate must fail");
    assert!(err.contains("duplicate"), "{err}");

    // 3. Same-file duplicate → RED.
    let mut same_dup = BTreeMap::new();
    same_dup.insert(
        "a.tsv".to_string(),
        concat!(
            "call\t-\tbins/momo-server/src/routes/roster.rs::roster\treader:list_workspace_roster_with_status\n",
            "call\t-\tbins/momo-server/src/routes/roster.rs::roster\treader:list_workspace_roster_with_status\n",
        )
        .to_string(),
    );
    assert!(parse_door_files(&same_dup).is_err());

    // 4. Malformed rows, unknown kind, empty file, empty map → RED.
    for bad in [
        "route\tGET /v1/x\troutes::x::y\n",
        "route\t\troutes::x::y\treader:ok\n",
        "bogus\t-\tx::y\tinternal:reason\n",
        "# comment only\n\n",
    ] {
        let mut files = BTreeMap::new();
        files.insert("bad.tsv".to_string(), bad.to_string());
        assert!(parse_door_files(&files).is_err(), "must reject: {bad:?}");
    }
    assert!(parse_door_files(&BTreeMap::new()).is_err());

    // 5. Filesystem directory guards: empty dir, non-.tsv file, subdirectory → RED; valid .tsv → OK.
    let empty_dir = TempDir::new("empty");
    assert!(read_door_files(&empty_dir.0).is_err());

    let stray_dir = TempDir::new("stray");
    fs::write(
        stray_dir.0.join("ok.tsv"),
        "grant\t-\tx::members\tinternal:ok\n",
    )
    .expect("write ok.tsv");
    assert_eq!(read_door_files(&stray_dir.0).expect("valid dir").len(), 1);
    fs::write(stray_dir.0.join("stray.txt"), "oops\n").expect("write stray.txt");
    assert!(read_door_files(&stray_dir.0).is_err());

    let nested_dir = TempDir::new("nested");
    fs::write(
        nested_dir.0.join("ok.tsv"),
        "grant\t-\tx::members\tinternal:ok\n",
    )
    .expect("write ok.tsv");
    fs::create_dir(nested_dir.0.join("sub")).expect("create sub");
    assert!(read_door_files(&nested_dir.0).is_err());
}

#[test]
fn deleting_any_feature_tsv_file_turns_the_check_red() {
    let files = read_door_files(&doors_dir()).expect("read feature door files");
    assert!(
        files.len() >= 2,
        "expected feature-split door files, found {}",
        files.len()
    );
    let routes = mounted();
    let calls = loader_call_sites();
    let grants = grant_sites(routes);
    let tools = registered_tools();

    // Positive control: all feature files present → green.
    let all_doors = parse_door_files(&files).expect("parse all feature files");
    verify_doors(routes, &calls, &grants, &tools, &all_doors, &read)
        .expect("complete feature set must pass");

    // Negative control: deleting any single feature file must turn the check RED.
    for dropped in files.keys() {
        let mut remaining = files.clone();
        remaining.remove(dropped);
        let partial_doors = parse_door_files(&remaining).expect("remaining files still parse");
        let err = verify_doors(routes, &calls, &grants, &tools, &partial_doors, &read)
            .expect_err(&format!("deleting {dropped} must turn the scan red"));
        assert!(
            err.contains("unlisted identity doors"),
            "deleting {dropped} produced unexpected error: {err}"
        );
    }
}

#[test]
fn wrong_verdict_or_stale_row_fails_across_all_four_kinds() {
    let routes = fixture(r#".route("/v1/workspaces/{ws}/roster", get(routes::roster::roster))"#);
    let call_sites = vec!["bins/momo-server/src/routes/roster.rs::roster".to_string()];
    let grants = vec![GrantSite {
        door: "-".to_string(),
        place: "crates/momo-auth/src/dev_token.rs::members".to_string(),
        rule: GrantRule::NonRouteLiteral,
    }];
    let tools = vec![("helper".to_string(), "list_members".to_string())];
    let source = fake(concat!(
        "async fn roster() {\n    list_workspace_roster_with_status(conn).await;\n}\n",
        "async fn list_members() {\n    members_visible_to_viewer_in_tx(conn).await;\n}\n",
    ));

    let valid = vec![
        [
            "route".to_string(),
            "GET /v1/workspaces/{ws}/roster".to_string(),
            "routes::roster::roster".to_string(),
            "reader:list_workspace_roster_with_status".to_string(),
        ],
        [
            "call".to_string(),
            "-".to_string(),
            "bins/momo-server/src/routes/roster.rs::roster".to_string(),
            "reader:list_workspace_roster_with_status".to_string(),
        ],
        [
            "grant".to_string(),
            "-".to_string(),
            "crates/momo-auth/src/dev_token.rs::members".to_string(),
            "internal:access policy name".to_string(),
        ],
        [
            "tool".to_string(),
            "helper".to_string(),
            "list_members".to_string(),
            "reader:members_visible_to_viewer_in_tx@x.rs::list_members".to_string(),
        ],
    ];
    verify_doors(&routes, &call_sites, &grants, &tools, &valid, &source)
        .expect("all four kinds with matching source and verdicts must pass");

    // Wrong verdict on each of the four kinds → RED.
    for (idx, bad_verdict) in [
        (0usize, "reader:wrong_fn"),
        (0, "bogus:anything"),
        (0, "deferred:   "),
        (1, "reader:wrong_fn"),
        (1, "internal:  "),
        (2, "bogus:anything"),
        (2, "reader:   "),
        (3, "reader:wrong_fn@x.rs::list_members"),
        (3, "bogus:anything@x.rs::list_members"),
    ] {
        let mut rows = valid.clone();
        rows[idx][3] = bad_verdict.to_string();
        assert!(
            verify_doors(&routes, &call_sites, &grants, &tools, &rows, &source).is_err(),
            "row {idx} with bad verdict `{bad_verdict}` must fail"
        );
    }

    // Stale row not backed by source on each of the four kinds → RED.
    for stale in [
        [
            "route".to_string(),
            "GET /v1/workspaces/{ws}/members".to_string(),
            "routes::roster::roster".to_string(),
            "reader:list_workspace_roster_with_status".to_string(),
        ],
        [
            "call".to_string(),
            "-".to_string(),
            "bins/momo-server/src/routes/roster.rs::ghost".to_string(),
            "internal:stale".to_string(),
        ],
        [
            "grant".to_string(),
            "-".to_string(),
            "crates/momo-auth/src/dev_token.rs::ghost".to_string(),
            "internal:stale".to_string(),
        ],
        [
            "tool".to_string(),
            "helper".to_string(),
            "ghost_tool".to_string(),
            "internal:stale@x.rs".to_string(),
        ],
    ] {
        let mut rows = valid.clone();
        rows.push(stale.clone());
        assert!(
            verify_doors(&routes, &call_sites, &grants, &tools, &rows, &source).is_err(),
            "stale row {stale:?} must fail"
        );
    }
}

#[test]
fn grant_verdicts_must_match_allow_table_scopes_and_kinds() {
    let doors = doors();
    let routes = mounted();
    let calls = loader_call_sites();
    let grants = grant_sites(routes);
    let tools = registered_tools();

    // Positive control: the real feature TSVs match every allow-table scope and verdict kind.
    verify_doors(routes, &calls, &grants, &tools, &doors, &read)
        .expect("real grant rows must pass");

    // 1. Swapping the two dev-route verdicts keeps valid `reader:... (dev:...)` syntax,
    //    but MUST fail because each route's claimed scope no longer matches DEV_ROUTE_TABLE.
    let roster_idx = doors
        .iter()
        .position(|d| {
            d[0] == "grant" && d[1] == "dev-route" && d[2] == "GET /v1/workspaces/{ws}/roster"
        })
        .expect("dev-route roster grant");
    let search_idx = doors
        .iter()
        .position(|d| {
            d[0] == "grant"
                && d[1] == "dev-route"
                && d[2] == "GET /v1/workspaces/{ws}/search/messages"
        })
        .expect("dev-route search grant");

    let mut swapped_dev = doors.clone();
    let roster_verdict = swapped_dev[roster_idx][3].clone();
    let search_verdict = swapped_dev[search_idx][3].clone();
    swapped_dev[roster_idx][3] = search_verdict;
    swapped_dev[search_idx][3] = roster_verdict;
    let err = verify_doors(routes, &calls, &grants, &tools, &swapped_dev, &read)
        .expect_err("swapped dev-route scopes must fail");
    assert!(
        err.contains("dev:search") && err.contains("dev:members:read"),
        "expected scope mismatch error, got: {err}"
    );

    // 2. Keeping the right scope on a dev-route with the wrong verdict kind or omitting `(scope)`
    //    must fail.
    for bad in [
        "owner:dev_roster via list_workspace_roster_with_status (dev:members:read)",
        "internal:dev_roster via list_workspace_roster_with_status (dev:members:read)",
        "reader:dev_roster via list_workspace_roster_with_status",
        "reader: (dev:members:read)",
    ] {
        let mut altered = doors.clone();
        altered[roster_idx][3] = bad.to_string();
        assert!(
            verify_doors(routes, &calls, &grants, &tools, &altered, &read).is_err(),
            "dev-route grant with `{bad}` must fail"
        );
    }

    // 3. Swapping `push_fetch_token.rs::roster` (`reader:`) and `agent_scope.rs::agents`
    //    (`owner:`) keeps valid format, but MUST fail because each allow-table grants a route
    //    with the opposite verdict kind.
    let push_idx = doors
        .iter()
        .position(|d| {
            d[0] == "grant"
                && d[1] == "-"
                && d[2] == "crates/momo-auth/src/push_fetch_token.rs::roster"
        })
        .expect("push_fetch_token roster grant");
    let agent_idx = doors
        .iter()
        .position(|d| {
            d[0] == "grant"
                && d[1] == "-"
                && d[2] == "crates/momo-auth/src/agent_scope.rs::agents"
        })
        .expect("agent_scope agents grant");

    let mut swapped_allow = doors.clone();
    let push_verdict = swapped_allow[push_idx][3].clone();
    let agent_verdict = swapped_allow[agent_idx][3].clone();
    swapped_allow[push_idx][3] = agent_verdict;
    swapped_allow[agent_idx][3] = push_verdict;
    let err = verify_doors(routes, &calls, &grants, &tools, &swapped_allow, &read)
        .expect_err("swapping reader/owner route grants must fail");
    assert!(
        err.contains("verdict kind") && err.contains("does not match allowed route"),
        "expected route-grant verdict kind mismatch, got: {err}"
    );

    // 4. Marking a route-opening allow-table entry as `internal:`, or marking a non-route
    //    literal (`dev_token.rs::members`, `tools.rs::members`) as `reader:`/`owner:`, must fail.
    let mut route_as_internal = doors.clone();
    route_as_internal[push_idx][3] = "internal:pretending this is not a path".to_string();
    let err = verify_doors(routes, &calls, &grants, &tools, &route_as_internal, &read)
        .expect_err("route-opening grant marked internal must fail");
    assert!(err.contains("cannot be internal"), "{err}");

    for (place, wrong) in [
        (
            "crates/momo-auth/src/dev_token.rs::members",
            "reader:pretending policy label opens roster",
        ),
        (
            "crates/momo-mcp/src/tools.rs::members",
            "owner:pretending section id opens agent route",
        ),
    ] {
        let idx = doors
            .iter()
            .position(|d| d[0] == "grant" && d[1] == "-" && d[2] == place)
            .expect(place);
        let mut non_route_wrong = doors.clone();
        non_route_wrong[idx][3] = wrong.to_string();
        let err = verify_doors(routes, &calls, &grants, &tools, &non_route_wrong, &read)
            .expect_err(&format!("{place} with `{wrong}` must fail"));
        assert!(err.contains("expected `internal:`"), "{err}");
    }
}

#[test]
fn empty_or_blank_verdict_function_name_is_rejected_even_with_tuple_parens() {
    // Mirrors `src/routes/usage.rs:47,57`: `let (summary, is_admin)` has `(` after a space,
    // which an unguarded empty-name scan would falsely match as a function call.
    let body_text = concat!(
        "async fn summary() {\n",
        "    let (summary, is_admin) = settle_db().await;\n",
        "    let visibility = load_visibility(conn).await;\n",
        "}\n",
    );

    // Positive control on the same body: the real verdict function name passes.
    assert!(calls(body_text, "load_visibility"));
    check_verdict_in_body("routes::usage::summary", "reader:load_visibility", body_text)
        .expect("real reader verdict name must pass");
    check_verdict_in_body("routes::usage::summary", "owner:load_visibility", body_text)
        .expect("real owner verdict name must pass");

    // Negative controls on the exact same body: empty or whitespace-only names fail immediately.
    assert!(!calls(body_text, ""), "empty name must never match `(`");
    assert!(
        !calls(body_text, "   "),
        "whitespace-only name must never match `(`"
    );
    for bad in ["reader:", "reader:   ", "owner:", "owner:   "] {
        let err = check_verdict_in_body("routes::usage::summary", bad, body_text)
            .expect_err(&format!("`{bad}` must be rejected"));
        assert!(err.contains("without a function name"), "{err}");
    }

    // End-to-end check through `verify_doors` for both `route` and `call` rows.
    let routes =
        fixture(r#".route("/v1/workspaces/{ws}/usage/summary", get(routes::usage::summary))"#);
    let call_sites = vec!["bins/momo-server/src/routes/usage.rs::summary".to_string()];
    let source = fake(body_text);
    let valid = vec![
        [
            "route".to_string(),
            "GET /v1/workspaces/{ws}/usage/summary".to_string(),
            "routes::usage::summary".to_string(),
            "reader:load_visibility".to_string(),
        ],
        [
            "call".to_string(),
            "-".to_string(),
            "bins/momo-server/src/routes/usage.rs::summary".to_string(),
            "owner:load_visibility".to_string(),
        ],
    ];
    verify_doors(&routes, &call_sites, &[], &[], &valid, &source)
        .expect("real function name must pass on route and call");

    for (idx, bad) in [
        (0usize, "reader:"),
        (0, "reader:   "),
        (0, "owner:"),
        (1, "reader:"),
        (1, "owner:   "),
    ] {
        let mut rows = valid.clone();
        rows[idx][3] = bad.to_string();
        let err = verify_doors(&routes, &call_sites, &[], &[], &rows, &source)
            .expect_err(&format!("row {idx} with `{bad}` must fail"));
        assert!(err.contains("without a function name"), "{err}");
    }

    // Tool rows also reject whitespace-only call names.
    assert!(check_tool_claim("helper", "summary", "reader:   @x.rs::summary", &source).is_err());
}

#[test]
fn call_rows_require_dash_door_and_reject_duplicate_call_sites() {
    // Positive control: a single `call` row with `-` in column 2 parses and verifies cleanly.
    let mut valid_files = BTreeMap::new();
    valid_files.insert(
        "a.tsv".to_string(),
        "call\t-\tbins/momo-server/src/routes/roster.rs::roster\treader:list_workspace_roster_with_status\n"
            .to_string(),
    );
    let parsed = parse_door_files(&valid_files).expect("single `-` call row is valid");
    let call_sites = vec!["bins/momo-server/src/routes/roster.rs::roster".to_string()];
    let source =
        fake("async fn roster() {\n    list_workspace_roster_with_status(conn).await;\n}\n");
    verify_doors(&[], &call_sites, &[], &[], &parsed, &source)
        .expect("valid single call row passes");

    // 1. A `call` row whose second column is not `-` must be rejected by `parse_door_files`.
    let mut non_dash = BTreeMap::new();
    non_dash.insert(
        "a.tsv".to_string(),
        "call\talias\tbins/momo-server/src/routes/roster.rs::roster\treader:list_workspace_roster_with_status\n"
            .to_string(),
    );
    let err = parse_door_files(&non_dash).expect_err("non-dash call door must fail");
    assert!(err.contains("call door must be `-`"), "{err}");

    // 2. Duplicate call site with a different second-column spelling (same file and cross-file)
    //    must be rejected by `parse_door_files`.
    let mut same_file_alias = BTreeMap::new();
    same_file_alias.insert(
        "a.tsv".to_string(),
        concat!(
            "call\t-\tbins/momo-server/src/routes/roster.rs::roster\treader:list_workspace_roster_with_status\n",
            "call\tdup\tbins/momo-server/src/routes/roster.rs::roster\treader:list_workspace_roster_with_status\n",
        )
        .to_string(),
    );
    assert!(parse_door_files(&same_file_alias).is_err());

    let mut cross_file_alias = valid_files.clone();
    cross_file_alias.insert(
        "b.tsv".to_string(),
        "call\tdup\tbins/momo-server/src/routes/roster.rs::roster\treader:list_workspace_roster_with_status\n"
            .to_string(),
    );
    assert!(parse_door_files(&cross_file_alias).is_err());

    // 3. `unlisted` and `verify_doors` enforce the same `-` door and uniqueness rules directly.
    let bad_door_only = vec![[
        "call".to_string(),
        "alias".to_string(),
        "bins/momo-server/src/routes/roster.rs::roster".to_string(),
        "reader:list_workspace_roster_with_status".to_string(),
    ]];
    assert_eq!(
        unlisted(&[], &call_sites, &[], &[], &bad_door_only),
        vec!["call bins/momo-server/src/routes/roster.rs::roster"]
    );

    let mut dup_with_alias = parsed.clone();
    dup_with_alias.push(bad_door_only[0].clone());
    let err = verify_doors(&[], &call_sites, &[], &[], &dup_with_alias, &source)
        .expect_err("duplicate call site with non-dash door must fail in verify_doors");
    assert!(err.contains("call door must be `-`"), "{err}");

    let mut dup_with_dash = parsed.clone();
    dup_with_dash.push(parsed[0].clone());
    let err = verify_doors(&[], &call_sites, &[], &[], &dup_with_dash, &source)
        .expect_err("duplicate call site with `-` door must fail in verify_doors");
    assert!(err.contains("duplicate call door"), "{err}");
}
