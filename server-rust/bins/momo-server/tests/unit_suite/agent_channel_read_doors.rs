//! ADR-0229 D1-5 · D1-6 · D3 · R25~R27 (#7437): the list of REST doors that return channel
//! messages, threads, previews, inbox items, or message attachments (`agent_channel_read_doors.tsv`)
//! checked against the live router and `momo_auth::required_agent_scope`.
//!
//! * Any GET/HEAD route reachable by an agent bearer (`required_agent_scope(method, path).is_some()`)
//!   that is missing from `agent_channel_read_doors.tsv` turns this red.
//! * Any channel-message / thread / preview / inbox / attachment / pin / reaction / search / unfurl /
//!   read-state / message-ref route in the mounted router that is missing from the list
//!   turns this red.
//! * Every `floor:<token>` entry must still call `<token>` inside its handler body.
//! * Every `closed_to_agent:*` entry must still return `None` from `required_agent_scope`.
//! * The read-floor verdict remains single-sourced (`read_floor_from_grant` in `momo-agent` and
//!   `agent_read_floor_predicate` in `momo-messaging`).

use super::agent_identity_doors::{calls, code_only};
use super::route_inventory::{fixture, mounted, Route};
use std::fs;
use std::path::{Path, PathBuf};

const DOORS: &str = include_str!("../../agent_channel_read_doors.tsv");
const SAMPLE_UUID: &str = "5b1f4a2e-0000-4000-8000-000000000001";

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

/// Replace `{param}` segments in a route template with a valid UUID so
/// `momo_auth::required_agent_scope` can be evaluated directly on it.
fn materialize_path(template: &str) -> String {
    let mut out = String::with_capacity(template.len() + 36);
    let mut chars = template.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '{' {
            for inner in chars.by_ref() {
                if inner == '}' {
                    break;
                }
            }
            out.push_str(SAMPLE_UUID);
        } else {
            out.push(c);
        }
    }
    out
}

fn is_channel_read_shaped(method: &str, path: &str) -> bool {
    const GET_HEAD_PATTERNS: [&str; 14] = [
        "/transferred-work-items",
        "/messages",
        "/replies",
        "/channels/{ch}/preview",
        "/inbox",
        "/attachments",
        "/pins",
        "/reactions",
        "/search/messages",
        "/unfurl",
        "/read-state",
        "/files",
        "/file-collections",
        "/file-vault",
    ];
    const POST_READ_PATTERNS: [&str; 5] = [
        "/work-items/transfer",
        "/project-news/lookup",
        "/message-refs/resolve",
        "/message-refs/sent-places",
        "/unfurl-previews",
    ];
    match method {
        "GET" | "HEAD" => GET_HEAD_PATTERNS.iter().any(|pat| path.contains(pat)),
        "POST" => POST_READ_PATTERNS.iter().any(|pat| path.ends_with(pat)),
        _ => false,
    }
}

/// Agent-reachable reads and channel-shaped reads must name their mounted handler.
fn unlisted_doors(routes: &[Route], doors: &[[String; 4]]) -> Vec<String> {
    let mut missing = Vec::new();
    for route in routes {
        let (method, path, handler) = (&route.method, &route.path, &route.handler);
        let concrete = materialize_path(path);
        let agent_reachable_read = matches!(method.as_str(), "GET" | "HEAD")
            && momo_auth::required_agent_scope(method, &concrete).is_some();
        let shaped_read = is_channel_read_shaped(method, path);
        if !agent_reachable_read && !shaped_read {
            continue;
        }
        let door = format!("{method} {path}");
        if !doors
            .iter()
            .any(|d| d[0] == "route" && d[1] == door && &d[2] == handler)
        {
            missing.push(format!("{door} {handler}"));
        }
    }
    missing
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

fn calls_floor(source: &str, name: &str, token: &str) -> bool {
    let stripped = code_only(production(source));
    let found = body(&stripped, name).unwrap_or_else(|| panic!("{name}: fn not found"));
    calls(found, token)
}

#[test]
fn the_read_floor_must_be_called_in_the_handler_itself() {
    let source = read("bins/momo-server/src/routes/messages.rs");
    let token = "agent_read_floor_in_tx";
    assert!(calls_floor(&source, "history", token));
    let (before, history) = source.split_once("fn history(").unwrap();
    let missing = history.replacen(
        "agent_read_floor_in_tx(",
        "/* agent_read_floor_in_tx( */ another_call(",
        1,
    );
    let changed = format!("{before}fn history({missing}");
    assert!(!calls_floor(&changed, "history", token));
    assert!(calls_floor(&changed, "replies", token));
}

#[test]
fn every_agent_channel_read_door_is_listed_and_names_its_verdict() {
    let doors = doors();
    let mounted = mounted();
    assert!(
        mounted
            .iter()
            .filter(|r| matches!(r.method.as_str(), "GET" | "HEAD" | "POST"))
            .count()
            >= 100,
        "the router scan found too little"
    );
    assert_eq!(
        unlisted_doors(mounted, &doors),
        Vec::<String>::new(),
        "unlisted channel/agent read doors"
    );

    for [kind, door, place, verdict] in &doors {
        assert_eq!(kind, "route", "unexpected kind: {kind}");
        let (method, path) = door.split_once(' ').expect("METHOD path");
        assert!(
            mounted
                .iter()
                .any(|r| r.method == method && r.path == path && r.handler == *place),
            "unmounted channel read door: {door} {place}"
        );
        let concrete = materialize_path(path);

        if let Some(token) = verdict.strip_prefix("floor:") {
            let parts: Vec<&str> = place.split("::").collect();
            let file = format!("bins/momo-server/src/routes/{}.rs", parts[1]);
            let text = read(&file);
            assert!(
                calls_floor(&text, parts[2], token),
                "{door} ({place}) no longer calls {token}"
            );
        } else if verdict.starts_with("closed_to_agent:") {
            assert_eq!(
                momo_auth::required_agent_scope(method, &concrete),
                None,
                "{door} is marked closed_to_agent but required_agent_scope opened it"
            );
        } else if verdict.starts_with("non_channel:") {
            assert!(
                momo_auth::required_agent_scope(method, &concrete).is_some(),
                "{door} is marked non_channel but is no longer in required_agent_scope"
            );
        } else {
            panic!("{door}: unknown verdict {verdict}");
        }
    }
}

#[test]
fn the_channel_read_floor_verdict_is_single_sourced_across_all_readers() {
    let agent_src = read("crates/momo-agent/src/channel_read_grant.rs");
    let agent_prod = production(&agent_src);
    assert_eq!(
        agent_prod.matches("fn read_floor_from_grant(").count(),
        1,
        "only one channel read floor judgment may exist in momo-agent"
    );

    let msg_src = read("crates/momo-messaging/src/message.rs");
    let msg_prod = production(&msg_src);
    assert_eq!(
        msg_prod.matches("fn agent_read_floor_predicate(").count(),
        1,
        "only one SQL floor predicate may exist in momo-messaging"
    );
    for fn_name in [
        "channel_page_within_floor_sql",
        "thread_replies_within_floor_sql",
        "message_ids_within_floor_in_tx",
    ] {
        let found = body(msg_prod, fn_name).unwrap_or_else(|| panic!("{fn_name} not found"));
        assert!(
            found.contains("agent_read_floor_predicate("),
            "{fn_name} must splice the shared agent_read_floor_predicate"
        );
    }
}

#[test]
fn a_new_unlisted_agent_read_door_turns_the_scan_red() {
    let doors = doors();
    let new_unlisted =
        r#".route("/v1/workspaces/{ws}/channels/{ch}/messages/export", get(routes::messages::export))"#;
    assert_eq!(
        unlisted_doors(&fixture(new_unlisted), &doors),
        vec!["GET /v1/workspaces/{ws}/channels/{ch}/messages/export routes::messages::export"]
    );
    let new_preview =
        r#".route("/v1/workspaces/{ws}/channels/{ch}/preview-v2", get(routes::channels::preview_v2))"#;
    assert_eq!(
        unlisted_doors(&fixture(new_preview), &doors),
        vec!["GET /v1/workspaces/{ws}/channels/{ch}/preview-v2 routes::channels::preview_v2"]
    );
    let already_listed =
        r#".route("/v1/workspaces/{ws}/channels/{ch}/messages", get(routes::messages::history))"#;
    assert!(unlisted_doors(&fixture(already_listed), &doors).is_empty());
}
