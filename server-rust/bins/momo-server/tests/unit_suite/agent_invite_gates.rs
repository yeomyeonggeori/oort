//! #8079 (ADR-0162 증보 18) — the static half of agent invites: lists that must move together and a
//! lockdown that must be the same text everywhere. No database.

use momo_server::routes::agent_owner_notifications::OwnerNoticeAction;
use std::collections::BTreeSet;

const MIGRATION: &str = include_str!("../../../../../server/Migrations/310_agent_invites.sql");
const DEV_ROLES: &str = include_str!("../../../../../infra/rust/sql/bootstrap_roles.sql");
const RUNTIME_ROLES: &str =
    include_str!("../../../../../infra/rust/sql/bootstrap_runtime_roles.sql");
const OPENAPI: &str = include_str!("../../../../../docs/api/openapi.yaml");
const CORE_API: &str = include_str!("../../../../../packages/momo-core/src/lib/api.ts");
const COMPOSE: &str = include_str!("../../../../../infra/rust/docker-compose.rust.yml");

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

/// IV-T21: the database's CHECK, the server, the API document and the core know the same owner-notice
/// actions. An app that is behind drops the whole list, so one of them moving alone is a break.
#[test]
fn the_four_owner_notice_action_lists_agree() {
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
    let core = between(
        CORE_API,
        "export const AGENT_OWNER_NOTIFICATION_ACTIONS = [",
        "] as const;",
    );
    assert_eq!(words(core), server, "momo-core");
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

/// The switch reaches the api container, and nothing in the repository turns it on.
#[test]
fn the_switch_is_passed_through_and_never_set() {
    assert!(COMPOSE.contains("MOMO_AGENT_INVITES_ENABLED: ${MOMO_AGENT_INVITES_ENABLED:-}\n"));
}
