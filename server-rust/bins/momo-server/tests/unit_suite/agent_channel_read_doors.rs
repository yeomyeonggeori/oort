//! ADR-0229 D1-5 · D1-6 · D3 · R25~R27 (#7437): the list of REST doors that return channel
//! messages, threads, previews, inbox items, or message attachments (`agent_channel_read_doors.tsv`)
//! checked against the live router and `momo_auth::required_agent_scope`.
//!
//! * Any GET/HEAD route reachable by an agent bearer (`required_agent_scope(method, path).is_some()`)
//!   that is missing from `agent_channel_read_doors.tsv` turns this red.
//! * Any channel-message / thread / preview / inbox / attachment / pin / reaction / search / unfurl /
//!   read-state / message-ref route in `bins/momo-server/src/lib.rs` that is missing from the list
//!   turns this red.
//! * Every `floor:<token>` entry must still name `<token>` inside its handler body.
//! * Every `closed_to_agent:*` entry must still return `None` from `required_agent_scope`.
//! * The read-floor verdict remains single-sourced (`read_floor_from_grant` in `momo-agent` and
//!   `agent_read_floor_predicate` in `momo-messaging`).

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
    const GET_HEAD_PATTERNS: [&str; 13] = [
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
    const POST_READ_PATTERNS: [&str; 3] = [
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

/// Extract `(METHOD, path, routes::<module>::<fn>)` for every mounted route in `lib.rs`.
fn mounted_routes(lib: &str) -> Vec<(String, String, String)> {
    let mut found = Vec::new();
    for chunk in production(lib).split(".route(").skip(1) {
        let Some(path) = chunk.split('"').nth(1) else {
            continue;
        };
        if !path.starts_with('/') {
            continue;
        }
        for (verb, method) in [("get(", "GET"), ("head(", "HEAD"), ("post(", "POST")] {
            for (at, _) in chunk.match_indices(verb) {
                let before = chunk[..at].chars().last().unwrap_or(' ');
                let after = chunk[at + verb.len()..].trim_start();
                if before.is_alphanumeric() || before == '_' || !after.starts_with("routes::") {
                    continue;
                }
                let handler: String = after
                    .chars()
                    .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == ':')
                    .collect();
                found.push((method.to_string(), path.to_string(), handler));
            }
        }
    }
    found
}

/// Every route in `lib` that either (a) is a GET/HEAD route open to agent bearers via
/// `required_agent_scope` or (b) matches a channel-message/thread/preview/inbox/attachment read
/// shape, and is missing from `doors`.
fn unlisted_doors(lib: &str, doors: &[[String; 4]]) -> Vec<String> {
    let mut missing = Vec::new();
    for (method, path, handler) in mounted_routes(lib) {
        let concrete = materialize_path(&path);
        let agent_reachable_read =
            matches!(method.as_str(), "GET" | "HEAD")
                && momo_auth::required_agent_scope(&method, &concrete).is_some();
        let shaped_read = is_channel_read_shaped(&method, &path);
        if !agent_reachable_read && !shaped_read {
            continue;
        }
        let door = format!("{method} {path}");
        if !doors
            .iter()
            .any(|d| d[0] == "route" && d[1] == door && d[2] == handler)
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

#[test]
fn every_agent_channel_read_door_is_listed_and_names_its_verdict() {
    let doors = doors();
    let lib = read("bins/momo-server/src/lib.rs");
    let mounted = mounted_routes(&lib);
    assert!(mounted.len() >= 100, "the router scan found too little");
    assert_eq!(
        unlisted_doors(&lib, &doors),
        Vec::<String>::new(),
        "unlisted channel/agent read doors"
    );

    for [kind, door, place, verdict] in &doors {
        assert_eq!(kind, "route", "unexpected kind: {kind}");
        let (method, path) = door.split_once(' ').expect("METHOD path");
        let concrete = materialize_path(path);

        if let Some(token) = verdict.strip_prefix("floor:") {
            let parts: Vec<&str> = place.split("::").collect();
            let file = format!("bins/momo-server/src/routes/{}.rs", parts[1]);
            let text = read(&file);
            let found = body(production(&text), parts[2])
                .unwrap_or_else(|| panic!("{place}: fn not found"));
            assert!(
                found.contains(token),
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
        unlisted_doors(new_unlisted, &doors),
        vec!["GET /v1/workspaces/{ws}/channels/{ch}/messages/export routes::messages::export"]
    );
    let new_preview =
        r#".route("/v1/workspaces/{ws}/channels/{ch}/preview-v2", get(routes::channels::preview_v2))"#;
    assert_eq!(
        unlisted_doors(new_preview, &doors),
        vec!["GET /v1/workspaces/{ws}/channels/{ch}/preview-v2 routes::channels::preview_v2"]
    );
    let already_listed =
        r#".route("/v1/workspaces/{ws}/channels/{ch}/messages", get(routes::messages::history))"#;
    assert!(unlisted_doors(already_listed, &doors).is_empty());
}
