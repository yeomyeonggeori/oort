//! #6366 — DB-free contract, gate, and projection tests for ADR-0226 R2
//! (structured message reference stubs, viewer-scoped resolution, closed doors, caps, and switch).
//!
//! Runs in `cargo test --workspace` (no database, no network).
//!
//! | test | acceptance | red when |
//! |---|---|---|
//! | `openapi_message_ref_contract_has_no_url_or_name_fields` | I5 ① · OpenAPI | a URL or name field is added to `ResolvedMessageRef` / `MessageRefStub`, or the path/caps drift |
//! | `narrow_credential_route_tables_all_refuse_message_ref_resolve` | I3 ③ | any narrow credential allow-list adds `POST …/message-refs/resolve` |
//! | `can_resolve_message_refs_uses_positive_full_person_session_marker` | I3 ①②③ | the positive `FullPersonSession` check is removed or inverted to a negation |
//! | `resolve_refs_handler_enforces_session_marker_closed_body_cap_and_switch_without_db` | I3 ③ · I8 · D10 | `FullPersonSession` check, `deny_unknown_fields`, the 50-id cap, or the off switch is dropped |
//! | `projections_push_and_search_carry_zero_resolved_target_or_on_behalf_fields` | I1 ② | a target id, name, excerpt, or `onBehalfOfMemberId` enters stubs, realtime frames, push, or search |
//! | `resolve_sql_is_one_statement_with_bound_guc_and_shared_visible_message` | I2 · I8 | a second `message` read appears outside `visible_message`, GUC closure is dropped, or `deleted` runs before visibility |
//! | `resolve_rate_limit_budget_returns_429_after_cap` | D10 | the `MessageRefResolve` budget axis is dropped or stops returning 429 |

use std::collections::BTreeSet;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Extension;
use chrono::Utc;
use momo_auth::{
    push_action_route, push_fetch_route_allowed, required_agent_scope, required_dev_scope,
    Principal, PrincipalKind,
};
use momo_messaging::{
    build_broadcast_payload, build_message_edited_payload_with_refs, InteractionMessage,
    MessageRefKind, MessageRefRole, MessageRefStub, MessageType, StoredMessage,
    MAX_RESOLVE_MESSAGE_IDS, RESOLVE_MESSAGE_REFS_SQL,
};
use momo_push::{DispatchTarget, PushCategory, PushDispatch, PushReason};
use momo_server::auth::FullPersonSession;
use momo_server::config::RateLimitConfig;
use momo_server::dto::{MessageRefStubDto, ResolvedMessageRefDto, WorkspaceMessageSearchHitDto};
use momo_server::rate_limit::{member_write_limit, MemberWrite, SlidingWindowRateLimiter};
use momo_server::routes::messages::{can_resolve_message_refs, resolve_refs};
use momo_server::AppState;
use serde_json::json;
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6366_0000_0000_0000_0000_0000_0000_0001);
const MEMBER: Uuid = Uuid::from_u128(0x6366_0000_0000_0000_0000_0000_0000_0002);

fn lazy_state() -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(200))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("lazy pool never dials until queried");
    AppState::new(
        pool,
        "contract-6366-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
}

fn principal(kind: PrincipalKind) -> Principal {
    Principal {
        kind,
        member_id: MEMBER,
        workspace_id: WORKSPACE,
        token_id: Some(Uuid::from_u128(9)),
        scopes: vec!["messages:read".to_string()],
    }
}

fn openapi_text() -> String {
    std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../docs/api/openapi.yaml"
    ))
    .expect("read docs/api/openapi.yaml")
}

/// Extract the indented YAML block starting at `header` (column 0..=4) until the next line at
/// equal or shallower indentation.
fn yaml_block<'a>(spec: &'a str, header: &str) -> &'a str {
    let start = spec
        .find(header)
        .unwrap_or_else(|| panic!("openapi.yaml is missing `{header}`"));
    let indent = header.len() - header.trim_start().len();
    let rest = &spec[start + header.len()..];
    let end_offset = rest
        .match_indices('\n')
        .find_map(|(idx, _)| {
            let next_line = &rest[idx + 1..];
            let line = next_line.split('\n').next().unwrap_or("");
            if line.trim().is_empty() || line.trim_start().starts_with('#') {
                return None;
            }
            let line_indent = line.len() - line.trim_start().len();
            (line_indent <= indent).then_some(idx + 1)
        })
        .unwrap_or(rest.len());
    &spec[start..start + header.len() + end_offset]
}

/// Property names declared directly under `      properties:` of a component schema block.
fn schema_property_names(block: &str) -> BTreeSet<String> {
    let mut in_properties = false;
    let mut props = BTreeSet::new();
    for line in block.lines() {
        if line == "      properties:" {
            in_properties = true;
            continue;
        }
        if !in_properties {
            continue;
        }
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        if indent <= 6 {
            break;
        }
        if indent == 8 {
            if let Some(name) = line.trim().strip_suffix(':') {
                props.insert(name.to_string());
            }
        }
    }
    props
}

#[test]
fn openapi_message_ref_contract_has_no_url_or_name_fields() {
    let spec = openapi_text();

    let route_block = yaml_block(
        &spec,
        "  /v1/workspaces/{workspaceId}/message-refs/resolve:",
    );
    assert!(route_block.contains("operationId: resolveMessageRefs"));
    assert!(route_block.contains("$ref: \"#/components/schemas/ResolveMessageRefsRequest\""));
    assert!(route_block.contains("$ref: \"#/components/schemas/ResolveMessageRefsResponse\""));
    for status in ["\"200\":", "\"400\":", "\"401\":", "\"403\":", "\"429\":"] {
        assert!(
            route_block.contains(status),
            "resolve route missing status {status}"
        );
    }

    let message_block = yaml_block(&spec, "    Message:");
    let message_props = schema_property_names(message_block);
    assert!(message_props.contains("refs"));
    assert!(message_props.contains("resolvedRefs"));

    let stub_block = yaml_block(&spec, "    MessageRefStub:");
    assert!(stub_block.contains("additionalProperties: false"));
    let stub_props = schema_property_names(stub_block);
    let expected_stub: BTreeSet<String> = ["id", "kind", "role"]
        .into_iter()
        .map(String::from)
        .collect();
    assert_eq!(stub_props, expected_stub);

    let resolved_block = yaml_block(&spec, "    ResolvedMessageRef:");
    assert!(resolved_block.contains("additionalProperties: false"));
    assert!(resolved_block.contains("maxLength: 80"));
    let resolved_props = schema_property_names(resolved_block);
    let expected_resolved: BTreeSet<String> = [
        "authorMemberId",
        "channelId",
        "createdAtMs",
        "excerpt",
        "id",
        "kind",
        "messageId",
        "messageType",
        "onBehalfOfMemberId",
        "role",
        "rootId",
        "seq",
        "state",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    assert_eq!(
        resolved_props, expected_resolved,
        "ResolvedMessageRef property set drifted from ADR-0226 D5"
    );

    // ADR-0226 I5 ①: no URL or name field may ever exist on the resolved ref or stub schema.
    for forbidden in [
        "url",
        "href",
        "link",
        "uri",
        "path",
        "permalink",
        "name",
        "channelName",
        "authorName",
        "displayName",
        "onBehalfOfName",
        "handle",
    ] {
        assert!(
            !resolved_props.contains(forbidden),
            "forbidden field `{forbidden}` found in ResolvedMessageRef"
        );
        assert!(
            !stub_props.contains(forbidden),
            "forbidden field `{forbidden}` found in MessageRefStub"
        );
    }

    let req_block = yaml_block(&spec, "    ResolveMessageRefsRequest:");
    assert!(req_block.contains("additionalProperties: false"));
    assert!(req_block.contains("maxItems: 50"));
    assert_eq!(
        schema_property_names(req_block),
        BTreeSet::from(["messageIds".to_string()])
    );

    let resp_block = yaml_block(&spec, "    ResolveMessageRefsResponse:");
    assert!(resp_block.contains("additionalProperties: false"));
    assert_eq!(
        schema_property_names(resp_block),
        BTreeSet::from(["refs".to_string()])
    );

    // Wire DTO serialization matches the exact schema property sets too.
    let full_dto = ResolvedMessageRefDto {
        id: Uuid::from_u128(1).to_string(),
        role: "origin",
        kind: "message",
        state: "ready",
        on_behalf_of_member_id: Some(Uuid::from_u128(2).to_string()),
        channel_id: Some(Uuid::from_u128(3).to_string()),
        message_id: Some(Uuid::from_u128(4).to_string()),
        seq: Some(10),
        root_id: Some(Uuid::from_u128(5).to_string()),
        author_member_id: Some(Uuid::from_u128(6).to_string()),
        message_type: Some("text"),
        excerpt: Some("preview".to_string()),
        created_at_ms: Some(1_764_900_000_000),
    };
    let dto_keys: BTreeSet<String> = serde_json::to_value(full_dto)
        .expect("serialize resolved dto")
        .as_object()
        .expect("object")
        .keys()
        .cloned()
        .collect();
    assert_eq!(dto_keys, expected_resolved);

    let stub_dto = MessageRefStubDto {
        id: Uuid::from_u128(1).to_string(),
        role: "origin",
        kind: "message",
    };
    let stub_dto_keys: BTreeSet<String> = serde_json::to_value(stub_dto)
        .expect("serialize stub dto")
        .as_object()
        .expect("object")
        .keys()
        .cloned()
        .collect();
    assert_eq!(stub_dto_keys, expected_stub);
}

#[test]
fn narrow_credential_route_tables_all_refuse_message_ref_resolve() {
    let raw_path = format!("/v1/workspaces/{WORKSPACE}/message-refs/resolve");
    let template = "/v1/workspaces/{ws}/message-refs/resolve";

    // Agent bearer route table (closed allow-list).
    assert_eq!(required_agent_scope("POST", &raw_path), None);
    assert_eq!(required_agent_scope("GET", &raw_path), None);

    // Developer token route table (closed allow-list).
    assert_eq!(required_dev_scope("POST", template), None);
    assert_eq!(required_dev_scope("GET", template), None);
    // Positive control: developer token still reaches channel history.
    assert!(required_dev_scope("GET", "/v1/workspaces/{ws}/channels/{ch}/messages").is_some());

    // Push-fetch token route table (closed allow-list).
    assert!(!push_fetch_route_allowed("POST", &raw_path, WORKSPACE));
    assert!(!push_fetch_route_allowed("GET", &raw_path, WORKSPACE));
    // Positive control: push-fetch still reaches channel history.
    let history_path = format!(
        "/v1/workspaces/{WORKSPACE}/channels/{}/messages",
        Uuid::from_u128(8)
    );
    assert!(push_fetch_route_allowed("GET", &history_path, WORKSPACE));

    // Push-action token route table (closed allow-list).
    assert_eq!(push_action_route("POST", &raw_path, WORKSPACE), None);
}

#[test]
fn can_resolve_message_refs_uses_positive_full_person_session_marker() {
    let human = principal(PrincipalKind::Human);
    let agent = principal(PrincipalKind::Agent);
    let host = principal(PrincipalKind::WorkHost);

    // Positive control: only a human with FullPersonSession while the switch is on.
    assert!(can_resolve_message_refs(
        true,
        Some(&FullPersonSession),
        &human
    ));

    // Negative controls: a human principal without FullPersonSession (developer token, push-fetch
    // token, push-action token, or any future narrow human door) is refused.
    assert!(!can_resolve_message_refs(true, None, &human));
    // Non-human principals are refused even if the marker were somehow injected.
    assert!(!can_resolve_message_refs(
        true,
        Some(&FullPersonSession),
        &agent
    ));
    assert!(!can_resolve_message_refs(
        true,
        Some(&FullPersonSession),
        &host
    ));
    // Operator off switch closes resolution even for a full app session.
    assert!(!can_resolve_message_refs(
        false,
        Some(&FullPersonSession),
        &human
    ));
}

#[tokio::test]
async fn resolve_refs_handler_enforces_session_marker_closed_body_cap_and_switch_without_db() {
    let state = lazy_state();
    let ws = WORKSPACE.to_string();
    let msg_a = Uuid::from_u128(0x101);
    let msg_b = Uuid::from_u128(0x102);

    // 1. Human principal WITHOUT FullPersonSession -> 403 before DB.
    let err = resolve_refs(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        None,
        Path(ws.clone()),
        Bytes::from(json!({"messageIds": [msg_a]}).to_string()),
    )
    .await
    .expect_err("human without FullPersonSession must be refused");
    assert_eq!(err.status, StatusCode::FORBIDDEN);

    // 2. Agent and WorkHost principals -> 403 before DB even with marker.
    for kind in [PrincipalKind::Agent, PrincipalKind::WorkHost] {
        let err = resolve_refs(
            State(state.clone()),
            Extension(principal(kind)),
            Some(Extension(FullPersonSession)),
            Path(ws.clone()),
            Bytes::from(json!({"messageIds": [msg_a]}).to_string()),
        )
        .await
        .expect_err("non-human principal must be refused");
        assert_eq!(err.status, StatusCode::FORBIDDEN);
    }

    // 3. Foreign workspace path -> 403 before DB.
    let err = resolve_refs(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        Some(Extension(FullPersonSession)),
        Path(Uuid::from_u128(0x9999).to_string()),
        Bytes::from(json!({"messageIds": [msg_a]}).to_string()),
    )
    .await
    .expect_err("workspace mismatch must be refused");
    assert_eq!(err.status, StatusCode::FORBIDDEN);

    // 4. Closed body (`deny_unknown_fields`): targetIds / refIds / unknown keys -> 400 before DB.
    for bad_body in [
        json!({"messageIds": [], "targetIds": [msg_a]}),
        json!({"messageIds": [], "refIds": [msg_a]}),
        json!({"targetId": msg_a}),
        json!({"refId": msg_a}),
        json!({}),
    ] {
        let err = resolve_refs(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            Some(Extension(FullPersonSession)),
            Path(ws.clone()),
            Bytes::from(bad_body.to_string()),
        )
        .await
        .expect_err("unknown or missing field must be 400");
        assert_eq!(err.status, StatusCode::BAD_REQUEST, "{bad_body}");
    }

    // 5. Batch cap (50): 51 ids (even duplicates) -> 400 before DB.
    let over_cap: Vec<String> = (0..=MAX_RESOLVE_MESSAGE_IDS)
        .map(|_| msg_a.to_string())
        .collect();
    let err = resolve_refs(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        Some(Extension(FullPersonSession)),
        Path(ws.clone()),
        Bytes::from(json!({"messageIds": over_cap}).to_string()),
    )
    .await
    .expect_err("51 messageIds must be 400");
    assert_eq!(err.status, StatusCode::BAD_REQUEST);

    // 6. Malformed UUID -> 400 before DB.
    let err = resolve_refs(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        Some(Extension(FullPersonSession)),
        Path(ws.clone()),
        Bytes::from(json!({"messageIds": ["not-a-uuid"]}).to_string()),
    )
    .await
    .expect_err("malformed UUID must be 400");
    assert_eq!(err.status, StatusCode::BAD_REQUEST);

    // 7. Operator display switch OFF -> 200 OK with empty lists for every requested id (no DB).
    let off_state = lazy_state().with_message_refs_enabled(false);
    let axum::Json(resp) = resolve_refs(
        State(off_state),
        Extension(principal(PrincipalKind::Human)),
        Some(Extension(FullPersonSession)),
        Path(ws.clone()),
        Bytes::from(json!({"messageIds": [msg_a, msg_b]}).to_string()),
    )
    .await
    .expect("switch off answers 200 with empty lists");
    let body = serde_json::to_value(resp).expect("serialize");
    assert_eq!(
        body,
        json!({
            "refs": {
                msg_a.to_string(): [],
                msg_b.to_string(): [],
            }
        })
    );

    // 8. Empty messageIds list with switch ON -> 200 OK empty map (no DB).
    let axum::Json(empty_resp) = resolve_refs(
        State(state),
        Extension(principal(PrincipalKind::Human)),
        Some(Extension(FullPersonSession)),
        Path(ws),
        Bytes::from(json!({"messageIds": []}).to_string()),
    )
    .await
    .expect("empty list answers 200");
    assert_eq!(
        serde_json::to_value(empty_resp).expect("serialize"),
        json!({"refs": {}})
    );
}

#[test]
fn projections_push_and_search_carry_zero_resolved_target_or_on_behalf_fields() {
    let target_channel = Uuid::from_u128(0xDEAD_0001);
    let target_message = Uuid::from_u128(0xDEAD_0002);
    let on_behalf = Uuid::from_u128(0xDEAD_0003);
    let secret_channel_name = "secret-origin-room-91a";
    let secret_excerpt = "confidential-request-excerpt-77b";

    let ref_id = Uuid::from_u128(0xCAFE_0001);
    let stub = MessageRefStub {
        id: ref_id,
        role: MessageRefRole::Origin,
        kind: MessageRefKind::Message,
    };

    // Realtime `message.new` base payload + `message.edited` with stubs.
    let msg = StoredMessage {
        id: Uuid::from_u128(0x5001),
        workspace_id: WORKSPACE,
        channel_id: Uuid::from_u128(0x5002),
        seq: 11,
        hlc_ts: 1_764_900_000_000,
        hlc_count: 0,
        author_member_id: Uuid::from_u128(0x5003),
        message_type: MessageType::Text,
        state: "edited".into(),
        body: Some("agent update".into()),
        props: json!({}),
        root_id: None,
        reply_to_id: None,
        created_at: Utc::now(),
        edited_at: Some(Utc::now()),
        deleted_at: None,
        sent_via: None,
        also_in_channel: false,
    };
    let broadcast = build_broadcast_payload(
        WORKSPACE,
        msg.channel_id,
        msg.id,
        msg.seq,
        msg.message_type,
        msg.body.as_deref(),
        msg.author_member_id,
        msg.hlc_ts,
        msg.hlc_count,
        msg.root_id,
        msg.reply_to_id,
        &msg.props,
        &[],
    );
    let edited = build_message_edited_payload_with_refs(
        WORKSPACE,
        &InteractionMessage {
            message: msg.clone(),
            client_msg_id: None,
            run_id: None,
        },
        &[stub],
    );

    // Push dispatch payload (closed ADR-0120 struct).
    let push = PushDispatch::new(&DispatchTarget {
        server_id: "srv-1".into(),
        workspace_id: WORKSPACE,
        device_id: Uuid::from_u128(0x6001),
        device_platform: "ios".into(),
        apns_token: "token-hex".into(),
        apns_env: "sandbox".into(),
        apns_topic: "com.oort.app".into(),
        collapse_id: "c1".into(),
        badge: 1,
        reason: PushReason::Mention,
        thread_id: msg.channel_id,
        category: PushCategory::Mention,
        approval_id: None,
        channel_id: msg.channel_id,
        message_id: msg.id,
    });

    // Search hit DTO.
    let search_hit = WorkspaceMessageSearchHitDto {
        channel_id: msg.channel_id.to_string(),
        message_id: msg.id.to_string(),
        seq: msg.seq,
        author_member_id: msg.author_member_id.to_string(),
        created_at_ms: msg.created_at.timestamp_millis(),
        snippet: "agent update".into(),
        match_offset: 0,
    };

    let forbidden_tokens = [
        target_channel.to_string(),
        target_message.to_string(),
        on_behalf.to_string(),
        secret_channel_name.to_string(),
        secret_excerpt.to_string(),
        "onBehalfOfMemberId".to_string(),
        "on_behalf_of_member_id".to_string(),
        "resolvedRefs".to_string(),
        "targetId".to_string(),
        "target_id".to_string(),
    ];

    for (label, value) in [
        ("stub", serde_json::to_value(stub).expect("stub")),
        ("broadcast", broadcast),
        ("edited", edited),
        ("push", serde_json::to_value(push).expect("push")),
        (
            "search_hit",
            serde_json::to_value(search_hit).expect("search"),
        ),
    ] {
        let wire = value.to_string();
        for needle in &forbidden_tokens {
            assert!(!wire.contains(needle), "{label} leaked `{needle}`: {wire}");
        }
    }
    // Positive control: `edited` DOES carry the non-sensitive stub (`id`, `role`, `kind`).
    assert_eq!(
        serde_json::to_value(stub).expect("stub"),
        json!({"id": ref_id, "role": "origin", "kind": "message"})
    );
}

#[test]
fn resolve_sql_is_one_statement_with_bound_guc_and_shared_visible_message() {
    assert!(!RESOLVE_MESSAGE_REFS_SQL.contains(';'));
    assert!(RESOLVE_MESSAGE_REFS_SQL.contains("current_setting('app.requester_member_id', true)"));
    assert!(RESOLVE_MESSAGE_REFS_SQL.contains("current_setting('app.agent_member_id', true)"));
    assert!(RESOLVE_MESSAGE_REFS_SQL.contains("visible_message AS NOT MATERIALIZED"));
    assert!(RESOLVE_MESSAGE_REFS_SQL.contains("JOIN visible_message src"));
    assert!(RESOLVE_MESSAGE_REFS_SQL.contains("LEFT JOIN visible_message tm"));
    assert!(RESOLVE_MESSAGE_REFS_SQL.contains("LEFT JOIN visible_channel tc"));
    assert!(RESOLVE_MESSAGE_REFS_SQL.contains("WHEN r.kind = 'message' AND tm.id IS NOT NULL THEN"));
    assert!(RESOLVE_MESSAGE_REFS_SQL
        .contains("CASE WHEN vs.viewer_is_guest THEN NULL ELSE r.on_behalf_of_member_id END"));
    // Verify `deleted` state is only reachable inside the `tm.id IS NOT NULL` branch.
    let tm_pos = RESOLVE_MESSAGE_REFS_SQL
        .find("WHEN r.kind = 'message' AND tm.id IS NOT NULL THEN")
        .expect("tm visibility guard");
    let deleted_pos = RESOLVE_MESSAGE_REFS_SQL
        .find("THEN 'deleted'")
        .expect("deleted arm");
    assert!(
        tm_pos < deleted_pos,
        "deleted state must be decided only after visible_message passes"
    );
    // Verify `resolve_message_refs_in_tx` executes exactly one SQL statement for every non-empty
    // call (constant statement count across every unreadable / hidden / empty case, I8).
    let ref_src = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../crates/momo-messaging/src/message_ref.rs"
    ))
    .expect("read message_ref.rs");
    let fn_start = ref_src
        .find("pub async fn resolve_message_refs_in_tx(")
        .expect("resolve_message_refs_in_tx");
    let fn_tail = &ref_src[fn_start..];
    let fn_end = fn_tail.find("\n#[cfg(test)]").unwrap_or(fn_tail.len());
    let fn_body = &fn_tail[..fn_end];
    assert_eq!(
        fn_body.matches("sqlx::query").count(),
        1,
        "resolve_message_refs_in_tx must issue exactly one SQL statement"
    );
}

#[test]
fn resolve_rate_limit_budget_returns_429_after_cap() {
    let config = RateLimitConfig {
        message_ref_resolve_per_member_limit: 2,
        ..RateLimitConfig::default()
    };
    let limit = member_write_limit(
        &config,
        MemberWrite::MessageRefResolve,
        PrincipalKind::Human,
    );
    assert_eq!(limit, 2);
    assert_eq!(
        member_write_limit(
            &RateLimitConfig::default(),
            MemberWrite::MessageRefResolve,
            PrincipalKind::Human
        ),
        60
    );

    let limiter = SlidingWindowRateLimiter::new();
    let window = Duration::from_secs(60);
    let key = format!("read:message_ref_resolve:{MEMBER}");
    assert!(limiter.check(&key, limit, window).allowed);
    assert!(limiter.check(&key, limit, window).allowed);
    let third = limiter.check(&key, limit, window);
    assert!(!third.allowed);
    assert!(third.retry_after_seconds >= 1);
}
