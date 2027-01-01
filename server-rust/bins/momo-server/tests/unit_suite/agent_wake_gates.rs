//! #8092 (ADR-0162 증보 22) — the static half of the wake address: what is written in more than one place says the same. No
//! database.

use momo_auth::agent_wake::AGENT_WAKE_PATH;
use momo_server::routes::agent_wake::WAKE_DOOR_CONNECTIONS;

const MIGRATION: &str =
    include_str!("../../../../../server/Migrations/346_hosted_agent_wake_address.sql");
const DEV_ROLES: &str = include_str!("../../../../../infra/rust/sql/bootstrap_roles.sql");
const RUNTIME_ROLES: &str =
    include_str!("../../../../../infra/rust/sql/bootstrap_runtime_roles.sql");
const OPENAPI: &str = include_str!("../../../../../docs/api/openapi.yaml");
const MAIN: &str = include_str!("../../src/main.rs");

fn between<'a>(source: &'a str, start: &str, end: &str) -> &'a str {
    let from = source.find(start).unwrap_or_else(|| panic!("no `{start}`")) + start.len();
    let to = source[from..].find(end).unwrap_or_else(|| panic!("no `{end}`"));
    &source[from..from + to]
}

/// The privileges on the table are written in three files; the text between the markers is one.
#[test]
fn the_wake_address_lockdown_is_the_same_text_everywhere() {
    let block = |source: &'static str| {
        between(
            source,
            "-- BEGIN hosted-agent-wake-lockdown",
            "-- END hosted-agent-wake-lockdown",
        )
    };
    assert_eq!(block(MIGRATION), block(DEV_ROLES));
    assert_eq!(block(MIGRATION), block(RUNTIME_ROLES));
}

/// The API document has the address the server signs, every status the door gives there, and no other method.
#[test]
fn the_api_document_has_the_address_and_what_it_answers() {
    let path = between(OPENAPI, &format!("\n  {AGENT_WAKE_PATH}:\n"), "\n  /");
    let at = |indent: &str| -> Vec<&str> {
        path.lines()
            .filter_map(|line| line.strip_prefix(indent))
            .filter(|line| !line.starts_with([' ', '-', '#']) && line.ends_with(':'))
            .map(|line| line.trim_end_matches(':').trim_matches(['"', '\'']))
            .collect()
    };
    assert_eq!(at("    "), ["get"]);
    let statuses: Vec<&str> = at("        ")
        .into_iter()
        .filter(|key| key.parse::<u16>().is_ok())
        .collect();
    assert_eq!(statuses, ["200", "403", "404", "405", "410", "503"]);
}

/// 증보 27: the words the door of 「다시 부르기」 refuses with are the ones the API document lists.
#[test]
fn the_api_document_has_every_word_a_recall_is_refused_with() {
    use momo_server::dto::RecallRefusedDto;
    let refused = between(OPENAPI, "\n    AgentRunRecallRefused:\n", "\n    Agent");
    let codes = [
        RecallRefusedDto::not_waiting("running"),
        RecallRefusedDto::not_reachable("queued"),
        RecallRefusedDto::too_soon(1),
    ]
    .map(|refused| refused.error.code);
    let listed = format!("enum: [{}]", codes.join(", "));
    assert!(refused.contains(&listed), "{listed}");
}

/// WK4: the looks have a pool of their own, of the size that ADR-0245 counts, and only while the switch is on.
#[test]
fn the_door_opens_its_own_pool_and_only_when_switched_on() {
    assert_eq!(WAKE_DOOR_CONNECTIONS, 3);
    let opened = between(
        MAIN,
        "let state = if config.agent_wake.enabled {",
        "} else {",
    );
    let words: Vec<&str> = opened.split_whitespace().collect();
    let opened = words.join(" ");
    for part in [
        "let pool = momo_db::connect(&momo_db::PoolConfig { max_connections: momo_server::routes::agent_wake::WAKE_DOOR_CONNECTIONS,",
        "state.with_agent_wake(pool, ",
    ] {
        assert!(opened.contains(part), "{part}");
    }
    assert_eq!(MAIN.matches("with_agent_wake(").count(), 1);
}
