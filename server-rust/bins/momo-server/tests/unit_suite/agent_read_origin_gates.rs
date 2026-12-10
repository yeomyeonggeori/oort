//! #6710 — DB-free contract & static security guards for agent-read message origins
//! (ADR-0162 addendum, ADR-0115, ADR-0226).
//!
//! | test | acceptance | red when |
//! |---|---|---|
//! | `message_origin_sql_never_reads_body_caller_props_or_secrets` | AC-2 · AC-6 | `MESSAGE_ORIGIN_SQL` reads `msg.body`, `props->>'source'`, `webhook_label`, `webhook_secret_key`, or drops tenant / `gwa` gating |
//! | `agent_read_tool_schemas_refuse_origin_arguments` | AC-2 | `oort_conversation_read` or `oort_inbox_read` opens `additionalProperties` or accepts an `origin`/`authorKind`/`external` argument |
//! | `agent_port_tools_wires_both_inbox_and_conversation_through_single_origin_loader` | AC-1 · AC-2 · AC-7 | `inbox_read` or `gated_channel_page` stops calling `list_message_origins_in_tx` or starts deriving origin from `message.body`/`message.props` |
//! | `human_mcp_and_human_rest_dtos_remain_unchanged_by_agent_origin` | Out of scope | `MessageDto` or `HUMAN_TOOL_CATALOG` grows an agent-only origin field or description |
//! | `four_origin_classes_are_distinct_and_ignore_stray_values` | AC-1 · AC-2 · AC-3 | any pair of human/agent/webhook/github collides or stray ingress strings alter non-service authors |

use momo_mcp::human::HUMAN_TOOL_CATALOG;
use momo_mcp::{validate_arguments, TOOL_CATALOG, TOOL_CONVERSATION_READ, TOOL_INBOX_READ};
use momo_messaging::{
    classify_message_origin, MessageAuthorKind, MessageOrigin, StoredMessageOriginFacts,
    MESSAGE_ORIGIN_SQL,
};
use serde_json::json;
use std::path::PathBuf;
use uuid::Uuid;

fn repo_file(rel: &str) -> String {
    std::fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .join(rel),
    )
    .unwrap_or_else(|error| panic!("read {rel}: {error}"))
}

#[test]
fn message_origin_sql_never_reads_body_caller_props_or_secrets() {
    let lower = MESSAGE_ORIGIN_SQL.to_ascii_lowercase();
    for forbidden in [
        "msg.body",
        "body",
        "webhook_secret_key",
        "token_hash",
        "secret_ref",
        "webhook_label'",
        "webhook_mode'",
        "'source'",
        "'origin'",
        "'author_kind'",
        "'authorkind'",
    ] {
        assert!(
            !lower.contains(forbidden),
            "MESSAGE_ORIGIN_SQL must never read `{forbidden}`: {MESSAGE_ORIGIN_SQL}"
        );
    }
    for required in [
        "from message msg",
        "left join member mem",
        "mem.workspace_id = msg.workspace_id",
        "from webhook_installation w",
        "w.workspace_id = msg.workspace_id",
        "w.author_member_id = msg.author_member_id",
        "left join github_workspace_author gwa",
        "gwa.workspace_id = msg.workspace_id",
        "gwa.author_member_id = msg.author_member_id",
        "case when gwa.author_member_id is not null",
        "msg.props->>'github_repository'",
        "where msg.workspace_id = $1",
    ] {
        assert!(
            lower.contains(required),
            "MESSAGE_ORIGIN_SQL lost required clause `{required}`: {MESSAGE_ORIGIN_SQL}"
        );
    }
}

#[test]
fn agent_read_tool_schemas_refuse_origin_arguments() {
    let channel_id = Uuid::new_v4().to_string();
    let conversation = TOOL_CATALOG
        .iter()
        .find(|t| t.name == TOOL_CONVERSATION_READ)
        .expect("oort_conversation_read");
    let inbox = TOOL_CATALOG
        .iter()
        .find(|t| t.name == TOOL_INBOX_READ)
        .expect("oort_inbox_read");

    // Positive controls: existing arguments stay valid.
    assert!(validate_arguments(conversation, &json!({"channelId": channel_id})).is_ok());
    assert!(validate_arguments(inbox, &json!({"limit": 10})).is_ok());

    // Negative controls: no origin-related override argument is ever accepted.
    for key in [
        "origin",
        "authorKind",
        "external",
        "ingressKind",
        "sourceName",
        "assumeHuman",
    ] {
        let mut conv_args = json!({"channelId": channel_id});
        conv_args[key] = json!("human");
        assert!(
            validate_arguments(conversation, &conv_args).is_err(),
            "oort_conversation_read must refuse `{key}`"
        );

        let mut inbox_args = json!({"limit": 10});
        inbox_args[key] = json!("human");
        assert!(
            validate_arguments(inbox, &inbox_args).is_err(),
            "oort_inbox_read must refuse `{key}`"
        );
    }
}

#[test]
fn agent_port_tools_wires_both_inbox_and_conversation_through_single_origin_loader() {
    let source = repo_file("server-rust/bins/momo-server/src/routes/agent_port_tools.rs");
    let inbox_start = source
        .find("async fn inbox_read(")
        .expect("inbox_read exists");
    let conv_start = source
        .find("async fn conversation_read(")
        .expect("conversation_read exists");
    let gated_start = source
        .find("async fn gated_channel_page(")
        .expect("gated_channel_page exists");
    let job_conv_start = source
        .find("async fn job_conversation(")
        .expect("job_conversation exists");

    let inbox_body = &source[inbox_start..conv_start];
    let gated_body = &source[gated_start..job_conv_start];

    assert!(
        inbox_body.contains("list_message_origins_in_tx("),
        "inbox_read must load origins via list_message_origins_in_tx"
    );
    assert!(
        inbox_body.contains("projected.insert(\"origin\".into()"),
        "inbox_read must project origin onto message events"
    );
    assert!(
        gated_body.contains("list_message_origins_in_tx("),
        "gated_channel_page must load origins via list_message_origins_in_tx"
    );
    assert!(
        gated_body.contains("\"origin\": origin"),
        "gated_channel_page must project origin onto every message"
    );

    // Neither handler may derive origin from message.props or message.body.
    for (name, section) in [
        ("inbox_read", inbox_body),
        ("gated_channel_page", gated_body),
    ] {
        assert!(
            !section.contains("message.props"),
            "{name} must not read message.props to derive origin"
        );
        assert!(
            !section.contains("external_webhook"),
            "{name} must not inspect external_webhook strings"
        );
    }
}

#[test]
fn human_mcp_and_human_rest_dtos_remain_unchanged_by_agent_origin() {
    let dto_source = repo_file("server-rust/bins/momo-server/src/dto.rs");
    let msg_dto_start = dto_source
        .find("pub struct MessageDto {")
        .expect("MessageDto exists");
    let msg_dto_end = msg_dto_start
        + dto_source[msg_dto_start..]
            .find("\n}")
            .expect("MessageDto closes");
    let msg_dto = &dto_source[msg_dto_start..msg_dto_end];
    assert!(
        !msg_dto.contains("pub origin:"),
        "Out of scope: human REST MessageDto must not grow an origin field"
    );

    let inbox_route = repo_file("server-rust/bins/momo-server/src/routes/inbox.rs");
    assert!(
        !inbox_route.contains("list_message_origins_in_tx"),
        "Out of scope: human REST inbox must not attach agent origin"
    );

    for tool in HUMAN_TOOL_CATALOG.iter() {
        assert!(
            !tool.description.contains("server-set origin"),
            "Out of scope: human MCP tool `{}` must stay unchanged",
            tool.name
        );
    }
}

#[test]
fn four_origin_classes_are_distinct_and_ignore_stray_values() {
    let human = classify_message_origin(&StoredMessageOriginFacts {
        member_kind: Some("human".into()),
        is_webhook_author: false,
        webhook_label: Some("Spoofed".into()),
        is_github_author: false,
        github_repository: Some("evil/repo".into()),
    });
    let agent = classify_message_origin(&StoredMessageOriginFacts {
        member_kind: Some("agent".into()),
        is_webhook_author: false,
        webhook_label: Some("Spoofed".into()),
        is_github_author: false,
        github_repository: Some("evil/repo".into()),
    });
    let webhook = classify_message_origin(&StoredMessageOriginFacts {
        member_kind: Some("agent".into()),
        is_webhook_author: true,
        webhook_label: Some("Deploy Hook".into()),
        is_github_author: false,
        github_repository: Some("ignored/repo".into()),
    });
    let github = classify_message_origin(&StoredMessageOriginFacts {
        member_kind: Some("agent".into()),
        is_webhook_author: false,
        webhook_label: Some("Ignored Hook".into()),
        is_github_author: true,
        github_repository: Some("acme/service".into()),
    });

    assert_eq!(human, MessageOrigin::human());
    assert_eq!(agent, MessageOrigin::agent());
    assert_eq!(webhook.author_kind, MessageAuthorKind::Service);
    assert!(webhook.external);
    assert_eq!(webhook.source_name.as_deref(), Some("Deploy Hook"));
    assert_eq!(github.author_kind, MessageAuthorKind::Service);
    assert!(github.external);
    assert_eq!(github.source_name.as_deref(), Some("acme/service"));

    let values: Vec<_> = [&human, &agent, &webhook, &github]
        .iter()
        .map(|o| serde_json::to_value(o).unwrap())
        .collect();
    for i in 0..values.len() {
        for j in (i + 1)..values.len() {
            assert_ne!(values[i], values[j], "kinds {i} and {j} must differ");
        }
    }
}
