//! Static security, migration, lockdown, and OpenAPI gates for mention
//! re-notification (ADR-0199 증보 3, #7508 A1).
//!
//! Runs inside `cargo test -p momo-server --test unit_suite` with zero DB dependency.

use std::fs;
use std::path::PathBuf;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("bins/")
        .parent()
        .expect("server-rust/")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn find_mention_renotify_migration() -> (PathBuf, String) {
    let dir = repo_root().join("server/Migrations");
    let mut matches = Vec::new();
    for entry in fs::read_dir(&dir).expect("read server/Migrations") {
        let path = entry.expect("dir entry").path();
        if path.extension().and_then(|s| s.to_str()) != Some("sql") {
            continue;
        }
        let sql = fs::read_to_string(&path).expect("read migration");
        if sql.contains("-- BEGIN mention-renotify-lockdown") {
            matches.push((path, sql));
        }
    }
    assert_eq!(
        matches.len(),
        1,
        "expected exactly one migration containing `-- BEGIN mention-renotify-lockdown`"
    );
    matches.pop().unwrap()
}

fn extract_block<'a>(source: &'a str, begin: &str, end: &str) -> &'a str {
    let start = source
        .find(begin)
        .unwrap_or_else(|| panic!("missing marker `{begin}`"));
    let finish = source[start..]
        .find(end)
        .map(|off| start + off + end.len())
        .unwrap_or_else(|| panic!("missing marker `{end}`"));
    &source[start..finish]
}

#[test]
fn mention_renotify_lockdown_block_matches_across_migration_and_bootstraps() {
    let root = repo_root();
    let (mig_path, mig_sql) = find_mention_renotify_migration();
    let dev_sql =
        fs::read_to_string(root.join("infra/rust/sql/bootstrap_roles.sql")).expect("dev roles");
    let prod_sql = fs::read_to_string(root.join("infra/rust/sql/bootstrap_runtime_roles.sql"))
        .expect("prod roles");
    let lockdown_spec = fs::read_to_string(
        root.join("server-rust/bins/momo-notifier/tests/lockdown_tables.d/mention-renotify-lockdown.txt"),
    )
    .expect("lockdown_tables.d/mention-renotify-lockdown.txt");

    let begin = "-- BEGIN mention-renotify-lockdown";
    let end = "-- END mention-renotify-lockdown";

    let mig_block = extract_block(&mig_sql, begin, end);
    let dev_block = extract_block(&dev_sql, begin, end);
    let prod_block = extract_block(&prod_sql, begin, end);

    assert_eq!(
        mig_block,
        dev_block,
        "mention-renotify-lockdown drift between {} and bootstrap_roles.sql",
        mig_path.display()
    );
    assert_eq!(
        mig_block,
        prod_block,
        "mention-renotify-lockdown drift between {} and bootstrap_runtime_roles.sql",
        mig_path.display()
    );
    assert!(
        lockdown_spec.contains("allow mention_renotify_request momo_app SELECT,INSERT,DELETE"),
        "lockdown spec must pin momo_app to SELECT,INSERT,DELETE only"
    );
    assert!(
        lockdown_spec
            .contains("col-select mention_renotify_request momo_notifier workspace_id,retain_until"),
        "lockdown spec must pin momo_notifier to column-only SELECT (workspace_id, retain_until)"
    );
}

#[test]
fn mention_renotify_migration_enforces_rls_force_append_only_and_minimal_schema() {
    let (_, sql) = find_mention_renotify_migration();
    let lower = sql.to_lowercase();

    for required in [
        "create table mention_renotify_request",
        "unique (workspace_id, message_id)",
        "unique (workspace_id, requester_member_id, client_request_id)",
        "check (requester_member_id <> target_member_id)",
        "check (expires_at = created_at + interval '24 hours')",
        "check (retain_until = created_at + interval '7 days')",
        "alter table mention_renotify_request enable row level security",
        "alter table mention_renotify_request force row level security",
        "create policy ws_isolation on mention_renotify_request",
        "before insert on mention_renotify_request",
        "before update on mention_renotify_request",
        "set search_path = public, pg_temp",
        "revoke all on function mention_renotify_request_guard_insert() from public",
        "revoke all on function mention_renotify_request_guard_update() from public",
    ] {
        assert!(
            lower.contains(required),
            "migration missing required clause: `{required}`"
        );
    }

    // No SECURITY DEFINER, no BYPASSRLS, and none of the ADR R5 forbidden columns.
    assert!(
        !lower.contains("security definer"),
        "mention_renotify_request migration must stay SECURITY INVOKER"
    );
    for forbidden in [
        "delivered_at",
        "seen_at",
        "dismissed_at",
        "suppressed_reason",
    ] {
        assert!(
            !lower.contains(forbidden),
            "migration must not add forbidden recipient-state column `{forbidden}`"
        );
    }
}

#[test]
fn write_path_source_never_references_recipient_state_or_fanout_tables() {
    let root = repo_root();
    let domain_src =
        fs::read_to_string(root.join("server-rust/crates/momo-messaging/src/mention_renotify.rs"))
            .expect("read mention_renotify.rs");
    let route_src = fs::read_to_string(
        root.join("server-rust/bins/momo-server/src/routes/mention_renotify.rs"),
    )
    .expect("read routes/mention_renotify.rs");

    // Extract request_mention_renotify_in_tx body up to latest_valid_mention_renotify_in_tx.
    let fn_start = domain_src
        .find("pub async fn request_mention_renotify_in_tx(")
        .expect("find request_mention_renotify_in_tx");
    let fn_end = domain_src[fn_start..]
        .find("pub async fn latest_valid_mention_renotify_in_tx(")
        .map(|off| fn_start + off)
        .expect("find latest_valid_mention_renotify_in_tx");
    let write_fn_src = &domain_src[fn_start..fn_end];

    // Strip doc/line comments so only executable code + SQL strings are inspected.
    let strip_comments = |src: &str| -> String {
        src.lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let write_code = strip_comments(write_fn_src);
    let route_code = strip_comments(&route_src);

    for forbidden in [
        "read_state",
        "inbox_item",
        "notification_pref",
        "notification_rule",
        "push_token",
        "outbox",
        "emit_outbox",
        "emit_push_system",
        "message_reminder",
        "channel_seq",
        "event_subscription",
    ] {
        assert!(
            !write_code.contains(forbidden),
            "request_mention_renotify_in_tx must never touch `{forbidden}`"
        );
        assert!(
            !route_code.contains(forbidden),
            "routes/mention_renotify.rs must never touch `{forbidden}`"
        );
    }

    assert!(
        write_code.contains("pg_advisory_xact_lock($1::int4, $2::int4)"),
        "write path must serialize using 2-int4 workspace-separated pg_advisory_xact_lock"
    );
}

#[test]
fn openapi_declares_mention_renotify_endpoint_and_inbox_field() {
    let root = repo_root();
    let openapi = fs::read_to_string(root.join("docs/api/openapi.yaml")).expect("read openapi");
    for required in [
        "/v1/workspaces/{workspaceId}/messages/{messageId}/mention-renotify:",
        "operationId: requestMentionRenotify",
        "MentionRenotifyRequest:",
        "MentionRenotifyResponse:",
        "MentionRenotifyView:",
        "mentionRenotify:",
    ] {
        assert!(
            openapi.contains(required),
            "openapi.yaml missing `{required}`"
        );
    }
}
