//! #8079 (ADR-0162 증보 18) — the static half of agent invites: lists that must move together and a
//! lockdown that must be the same text everywhere. No database.

use momo_server::routes::agent_owner_notifications::OwnerNoticeAction;
use std::collections::BTreeSet;

const MIGRATION: &str = include_str!("../../../../../server/Migrations/321_agent_invites.sql");
const DEV_ROLES: &str = include_str!("../../../../../infra/rust/sql/bootstrap_roles.sql");
const RUNTIME_ROLES: &str =
    include_str!("../../../../../infra/rust/sql/bootstrap_runtime_roles.sql");
const OPENAPI: &str = include_str!("../../../../../docs/api/openapi.yaml");

fn between<'a>(source: &'a str, start: &str, end: &str) -> &'a str {
    let from = source.find(start).unwrap_or_else(|| panic!("no `{start}`")) + start.len();
    let to = source[from..].find(end).unwrap_or_else(|| panic!("no `{end}`"));
    &source[from..from + to]
}

fn words(list: &str) -> BTreeSet<String> {
    list.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|word| !word.is_empty())
        .map(str::to_string)
        .collect()
}

/// IV-T21: the database's CHECK, the server and the API document know the same owner-notice actions. An
/// app that is behind drops the whole list, so one of them moving alone is a break. The fourth list, the
/// core's, is held to the API document by momo-core's `agentOwnerNotificationsApi.test.ts`: Rust tests
/// read only files the PR's rust lane watches (`pr_ci_rust_external_inputs.py`).
#[test]
fn the_owner_notice_action_lists_agree() {
    let server: BTreeSet<String> = OwnerNoticeAction::ALL
        .iter()
        .map(|action| action.as_db_label().to_string())
        .collect();
    assert_eq!(server.len(), OwnerNoticeAction::ALL.len());
    let check = between(
        MIGRATION,
        "ADD CONSTRAINT agent_owner_notification_action_ck\n  CHECK (action IN (",
        "))",
    );
    assert_eq!(words(check), server, "migration");
    let row = between(OPENAPI, "\n    AgentOwnerNotification:\n", "\n\n");
    assert_eq!(words(between(row, "enum: [", "]")), server, "openapi");
}

/// The invite table's privileges are written in three files; the text between the markers is one.
#[test]
fn the_invite_lockdown_is_the_same_text_everywhere() {
    let block = |source: &'static str| {
        between(
            source,
            "-- BEGIN agent-invite-lockdown",
            "-- END agent-invite-lockdown",
        )
    };
    assert_eq!(block(MIGRATION), block(DEV_ROLES));
    assert_eq!(block(MIGRATION), block(RUNTIME_ROLES));
}

/// The closed five of a direct invite: the constant the server grants and the database's own CHECK.
#[test]
fn the_database_holds_the_same_five_scopes() {
    let check = between(MIGRATION, "AND approved_scopes @> ARRAY[", "]::text[]");
    let scopes: BTreeSet<&str> = check.split('\'').filter(|part| part.contains(':')).collect();
    let granted: BTreeSet<&str> = momo_auth::AGENT_INVITE_DIRECT_SCOPES.into_iter().collect();
    assert_eq!(scopes, granted);
}
