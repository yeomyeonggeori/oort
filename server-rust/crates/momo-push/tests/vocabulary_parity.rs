//! Cross-layer push vocabulary and OpenAPI parity pins (ADR-0206 증보 6 HN1·HN5·HN7, #2767).
//!
//! No database required: reads the repo's authoritative files directly from `CARGO_MANIFEST_DIR`
//! so widening one side (relay, server, mobile JS, Swift NSE, Swift push-action core, sim-check,
//! or `docs/api/openapi.yaml`) without the others fails immediately under `cargo test`.

use std::collections::BTreeSet;
use std::path::PathBuf;

use momo_messaging::NotificationKind;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .expect("resolve repo root")
}

fn read_repo_file(rel: &str) -> String {
    let path = repo_root().join(rel);
    std::fs::read_to_string(&path).unwrap_or_else(|err| panic!("read {}: {err}", path.display()))
}

/// Strip `/* ... */` and `// ...` comments so apostrophes or quotes in comments are ignored.
fn strip_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("/*") {
            let end = after.find("*/").expect("unterminated block comment");
            rest = &after[end + 2..];
        } else if let Some(after) = rest.strip_prefix("//") {
            match after.find('\n') {
                Some(nl) => {
                    out.push('\n');
                    rest = &after[nl + 1..];
                }
                None => break,
            }
        } else {
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            rest = &rest[ch.len_utf8()..];
        }
    }
    out
}

/// Extract double-quoted or single-quoted string literals inside `text` (outside comments).
fn quoted_literals(text: &str, quote: char) -> Vec<String> {
    let cleaned = strip_comments(text);
    let mut out = Vec::new();
    let mut rest = cleaned.as_str();
    while let Some(start) = rest.find(quote) {
        let after_open = &rest[start + quote.len_utf8()..];
        let end = after_open.find(quote).expect("unterminated string literal");
        out.push(after_open[..end].to_string());
        rest = &after_open[end + quote.len_utf8()..];
    }
    out
}

/// Slice between `start_marker` (exclusive) and `end_marker` (exclusive).
fn between<'a>(source: &'a str, start_marker: &str, end_marker: &str) -> &'a str {
    let start = source
        .find(start_marker)
        .unwrap_or_else(|| panic!("missing marker `{start_marker}`"))
        + start_marker.len();
    let end = source[start..]
        .find(end_marker)
        .unwrap_or_else(|| panic!("missing end marker `{end_marker}` after `{start_marker}`"));
    &source[start..start + end]
}

fn push_reason_variants_from_server(source: &str) -> Vec<String> {
    let block = between(source, "pub fn as_str(self) -> &'static str {", "\n    }");
    let mut out = Vec::new();
    for line in block.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("PushReason::") {
            let lits = quoted_literals(trimmed, '"');
            assert_eq!(lits.len(), 1, "expected one literal in `{trimmed}`");
            out.push(lits.into_iter().next().unwrap());
        }
    }
    out
}

fn push_category_variants_from_server(source: &str) -> Vec<String> {
    let block = between(source, "impl PushCategory {", "\n    /// Both approval");
    let mut out = Vec::new();
    for line in block.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("PushCategory::") {
            let lits = quoted_literals(trimmed, '"');
            assert_eq!(lits.len(), 1, "expected one literal in `{trimmed}`");
            out.push(lits.into_iter().next().unwrap());
        }
    }
    out
}

/// Reasons the server and the relay know and the phone app does not yet (ADR-0162 증보 18 IV7: the
/// phone's list is AO-5's; ADR-0241 D7: `moderation_report` comes with the phone's reports desk). An app that meets one
/// shows the relay's fixed sentence. **Those two empty this list**; the test below fails while a name here is already in the
/// app, so it cannot be forgotten.
const PHONE_LEARNS_LATER: [&str; 3] = [
    "agent_invite_entered",
    "agent_invite_reused",
    "moderation_report",
];

/// The `push_system` reasons a producer may write, the notifier's vocabulary and the relay's agree
/// (ADR-0162 증보 18 IV-T21).
#[test]
fn every_system_push_reason_is_known_to_the_notifier_and_the_relay() {
    let server: BTreeSet<String> = push_reason_variants_from_server(&read_repo_file(
        "server-rust/crates/momo-push/src/dispatch.rs",
    ))
    .into_iter()
    .collect();
    let relay_src = read_repo_file("server-rust/bins/momo-push-relay/src/dispatch.rs");
    let relay = quoted_literals(
        between(&relay_src, "const ALLOWED_REASONS: &[&str] = &[", "];"),
        '"',
    );
    for reason in momo_outbox::PushSystemReason::ALL {
        let name = reason.as_str();
        assert_eq!(
            momo_outbox::PushSystemReason::from_label(name),
            Some(reason)
        );
        assert!(server.contains(name), "PushReason lacks {name}");
        assert!(
            relay.iter().any(|known| known == name),
            "the relay lacks {name}"
        );
    }
}

/// HN7: relay allow-list, server `PushReason`, mobile JS `PUSH_REASONS`, Swift NSE parser,
/// Swift push-action core, and sim-check must spell the exact same closed reason vocabulary
/// (including `huddle_start`).
#[test]
fn push_reasons_match_across_server_relay_and_mobile() {
    let server_src = read_repo_file("server-rust/crates/momo-push/src/dispatch.rs");
    let relay_src = read_repo_file("server-rust/bins/momo-push-relay/src/dispatch.rs");
    let js_src = read_repo_file("clients/mobile/src/push/contract.ts");
    let nse_src = read_repo_file("clients/mobile/ios/MomoPushKit/PushNotification.swift");
    let action_src = read_repo_file(
        "clients/mobile/modules/momo-push-action-native/ios/MomoPushActionCore.swift",
    );
    let sim_src =
        read_repo_file("clients/mobile/modules/momo-push-action-native/sim-check/main.swift");

    let server = push_reason_variants_from_server(&server_src);
    let relay = quoted_literals(
        between(&relay_src, "const ALLOWED_REASONS: &[&str] = &[", "];"),
        '"',
    );
    let js = quoted_literals(
        between(&js_src, "export const PUSH_REASONS = [", "] as const;"),
        '\'',
    );
    let nse_marker = ".contains(payload.reason)";
    let nse_end = nse_src
        .find(nse_marker)
        .expect("reason gate in PushNotification.swift");
    let nse_start = nse_src[..nse_end]
        .rfind('[')
        .expect("opening bracket of reason gate in PushNotification.swift");
    let nse = quoted_literals(&nse_src[nse_start..nse_end], '"');
    let action = quoted_literals(
        between(&action_src, "static let reasons: Set<String> = [", "]"),
        '"',
    );
    let sim_after = &sim_src[sim_src
        .find("MomoPushActionContract.reasons")
        .expect("MomoPushActionContract.reasons in sim-check")..];
    let sim = quoted_literals(between(sim_after, "== [", "]"), '"');

    let server_set: BTreeSet<&str> = server.iter().map(String::as_str).collect();
    assert_eq!(
        server_set.len(),
        server.len(),
        "duplicate server PushReason"
    );
    assert!(
        server_set.contains("huddle_start"),
        "huddle_start must be registered in server PushReason"
    );
    assert!(
        server_set.contains("badge_sync"),
        "badge_sync must be registered in server PushReason"
    );

    let relay_set: BTreeSet<&str> = relay.iter().map(String::as_str).collect();
    assert_eq!(relay_set.len(), relay.len(), "duplicate relay reason");
    assert_eq!(
        relay_set, server_set,
        "relay drifted from server PushReason"
    );
    for name in PHONE_LEARNS_LATER {
        assert!(server_set.contains(name), "{name} is no server reason");
        assert!(
            !js.iter().any(|known| known == name),
            "the phone knows {name} now: take it out of PHONE_LEARNS_LATER"
        );
    }
    let phone_set: BTreeSet<&str> = server_set
        .iter()
        .copied()
        .filter(|name| !PHONE_LEARNS_LATER.contains(name))
        .collect();

    for (label, list) in [
        ("mobile PUSH_REASONS", &js),
        ("Swift PushNotification.swift", &nse),
        ("Swift MomoPushActionCore.swift", &action),
        ("Swift sim-check/main.swift", &sim),
    ] {
        let set: BTreeSet<&str> = list.iter().map(String::as_str).collect();
        assert_eq!(set.len(), list.len(), "duplicate entry in {label}");
        assert_eq!(
            set, phone_set,
            "{label} drifted from server PushReason ({list:?} vs {server:?})"
        );
    }

    // Mobile JS and Swift copies also match in exact order (pinned by pushContract/pushActionContract).
    assert_eq!(
        nse, js,
        "PushNotification.swift order must match PUSH_REASONS"
    );
    assert_eq!(
        action, js,
        "MomoPushActionCore.swift order must match PUSH_REASONS"
    );
    assert_eq!(
        sim, js,
        "sim-check/main.swift order must match PUSH_REASONS"
    );
}

#[test]
fn push_categories_match_across_server_relay_and_mobile() {
    let server_src = read_repo_file("server-rust/crates/momo-push/src/dispatch.rs");
    let relay_src = read_repo_file("server-rust/bins/momo-push-relay/src/dispatch.rs");
    let js_src = read_repo_file("clients/mobile/src/push/contract.ts");
    let nse_src = read_repo_file("clients/mobile/ios/MomoPushKit/PushNotification.swift");

    let server: BTreeSet<String> = push_category_variants_from_server(&server_src)
        .into_iter()
        .collect();
    let relay: BTreeSet<String> = quoted_literals(
        between(&relay_src, "const ALLOWED_CATEGORIES: &[&str] = &[", "];"),
        '"',
    )
    .into_iter()
    .collect();
    let js: BTreeSet<String> = quoted_literals(
        between(&js_src, "export const PUSH_CATEGORY = {", "} as const;"),
        '\'',
    )
    .into_iter()
    .collect();
    let nse: BTreeSet<String> = quoted_literals(
        between(
            &nse_src,
            "public enum MomoPushCategory: String, CaseIterable, Codable, Sendable, Hashable, Identifiable {",
            "\n}",
        ),
        '"',
    )
    .into_iter()
    .collect();

    assert_eq!(relay, server, "relay ALLOWED_CATEGORIES must match server");
    assert_eq!(js, server, "mobile PUSH_CATEGORY must match server");
    assert_eq!(nse, server, "Swift MomoPushCategory must match server");
    assert!(server.contains("momo.message"));
}

/// Extract `[a, b, c]` inline YAML flow list following `prefix`.
fn yaml_flow_list(block: &str, prefix: &str) -> Vec<String> {
    let line = block
        .lines()
        .find(|line| line.trim_start().starts_with(prefix))
        .unwrap_or_else(|| panic!("missing YAML line `{prefix}`"));
    let inside = between(line, "[", "]");
    inside
        .split(',')
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
        .collect()
}

/// Extract property keys at exact `indent` spaces under `properties:` inside a YAML schema block.
fn yaml_properties_at_indent(block: &str, indent: usize) -> Vec<String> {
    let prop_header = format!("{}properties:", " ".repeat(indent - 2));
    let mut in_props = false;
    let mut keys = Vec::new();
    for line in block.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let line_indent = line.len() - line.trim_start().len();
        if !in_props {
            if line == prop_header {
                in_props = true;
            }
            continue;
        }
        if line_indent < indent {
            break;
        }
        if line_indent == indent {
            if let Some((key, _)) = trimmed.split_once(':') {
                keys.push(key.to_string());
            }
        }
    }
    keys
}

/// HN1·HN5: `momo_messaging::NotificationKind::ALL` and `docs/api/openapi.yaml` must agree on
/// every kind name (including `huddleStart`).
#[test]
fn notification_kinds_match_openapi_yaml() {
    let spec = read_repo_file("docs/api/openapi.yaml");
    let expected: Vec<String> = NotificationKind::ALL
        .into_iter()
        .map(|kind| kind.as_str().to_string())
        .collect();
    assert!(expected.contains(&"huddleStart".to_string()));

    let kind_block = between(
        &spec,
        "\n    NotificationKind:\n",
        "\n    NotificationSurfaceSwitches:\n",
    );
    let openapi_enum = yaml_flow_list(kind_block, "enum:");
    assert_eq!(
        openapi_enum, expected,
        "openapi NotificationKind enum must match NotificationKind::ALL"
    );

    let response_block = between(
        &spec,
        "\n    NotificationPrefsResponse:\n",
        "\n    PatchNotificationPrefsRequest:\n",
    );
    let response_kinds_block = between(
        response_block,
        "\n        kinds:\n",
        "\n        presentation:\n",
    );
    let response_required = yaml_flow_list(response_kinds_block, "required:");
    let response_props = yaml_properties_at_indent(response_kinds_block, 12);
    assert_eq!(
        response_required, expected,
        "NotificationPrefsResponse.kinds.required must match NotificationKind::ALL"
    );
    assert_eq!(
        response_props, expected,
        "NotificationPrefsResponse.kinds.properties must match NotificationKind::ALL"
    );

    let patch_block = between(
        &spec,
        "\n    PatchNotificationPrefsRequest:\n",
        "\n    NotificationBlocker:\n",
    );
    let patch_kinds_block = between(
        patch_block,
        "\n        kinds:\n",
        "\n        presentation:\n",
    );
    let patch_props = yaml_properties_at_indent(patch_kinds_block, 12);
    assert_eq!(
        patch_props, expected,
        "PatchNotificationPrefsRequest.kinds.properties must match NotificationKind::ALL"
    );
}

/// Static structural pins on `judgment.rs`'s SQL for ADR-0206 증보 6 HN2·HN3.
#[test]
fn huddle_start_judgment_sql_guards_are_present() {
    let source = read_repo_file("server-rust/crates/momo-push/src/judgment.rs");
    let sql = between(&source, "\"WITH msg AS ( \\", "ORDER BY r.member_id, t.id");

    // Keyed on huddle.record_message_id and ended_at IS NULL, never on props.kind='huddle'.
    let huddle_cte = between(sql, "huddle_rec AS (", "recipients AS (");
    assert!(huddle_cte.contains("JOIN huddle h"));
    assert!(huddle_cte.contains("h.workspace_id = $1"));
    assert!(huddle_cte.contains("h.channel_id = msg.channel_id"));
    assert!(huddle_cte.contains("h.record_message_id = msg.id"));
    assert!(huddle_cte.contains("h.ended_at IS NULL AS live"));
    assert!(
        !sql.contains("props_kind FROM msg) = 'huddle'"),
        "huddle classification must never key on props.kind alone"
    );

    // Precedence: after approval, before mention and dm.
    let recipients_case = between(sql, "recipients AS (", "END AS arm");
    let approval_pos = recipients_case
        .find("THEN 'approval'")
        .expect("approval arm");
    let huddle_pos = recipients_case
        .find("THEN 'huddleStart'")
        .expect("huddleStart arm");
    let mention_pos = recipients_case
        .find("mention_ids FROM msg")
        .expect("mention arm");
    let dm_pos = recipients_case
        .find("channel_kind FROM msg) = 'dm'")
        .expect("dm arm");
    assert!(approval_pos < huddle_pos, "huddleStart sits after approval");
    assert!(huddle_pos < mention_pos, "huddleStart sits before mention");
    assert!(huddle_pos < dm_pos, "huddleStart sits before dm");

    // Archived channel, deleted message, and history floor guards.
    let msg_cte = between(sql, "SELECT m.id", "card AS (");
    assert!(msg_cte.contains("c.archived_at IS NULL"));
    assert!(msg_cte.contains("m.state <> 'deleted'"));
    let recipients_where = between(sql, "FROM membership ms", "SELECT r.member_id");
    assert!(recipients_where.contains("ms.history_from_seq IS NULL"));

    // Mention exception never includes huddleStart.
    let final_where = &sql[sql.find("WHERE r.arm IS NOT NULL").expect("final WHERE")..];
    assert!(
        !final_where.contains("huddleStart"),
        "huddleStart must never bypass a channel mute via mention_overrides_mute"
    );
}
