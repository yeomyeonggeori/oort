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
//! | `edited_frame_emission_converges_to_one_function_and_matches_caller_policy_table` | ADR-0226 addendum 2026-12-05 | a second `message.edited` emission site appears, `Omit*` runs `message_ref` SQL, or any caller drifts from the policy table |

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
use momo_server::dto::{
    MessageRefStubDto, ResolvedMessageRefDto, SentPlaceDto, WorkspaceMessageSearchHitDto,
};
use momo_server::rate_limit::{member_write_limit, MemberWrite, SlidingWindowRateLimiter};
use momo_server::routes::messages::{can_resolve_message_refs, resolve_refs, sent_places};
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
    assert!(
        !message_block.contains("carry the same stub array under `refs`"),
        "OpenAPI Message.refs must reflect the message.edited present=replace / absent=unchanged contract"
    );
    assert!(
        message_block.contains("unchanged") && message_block.contains("replace"),
        "OpenAPI Message.refs must document message.edited present=replace and absent=unchanged semantics"
    );

    let stub_block = yaml_block(&spec, "    MessageRefStub:");
    assert!(stub_block.contains("additionalProperties: false"));
    let stub_props = schema_property_names(stub_block);
    let expected_stub: BTreeSet<String> = ["id", "kind", "ordinal", "role"]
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
        ordinal: 0,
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

    // ADR-0226 증보 E5 (#7207): the 「보낸 곳」 read is in none of those tables either.
    let sent_path = format!("/v1/workspaces/{WORKSPACE}/message-refs/sent-places");
    assert_eq!(required_agent_scope("POST", &sent_path), None);
    let sent_template = "/v1/workspaces/{ws}/message-refs/sent-places";
    assert_eq!(required_dev_scope("POST", sent_template), None);
    assert!(!push_fetch_route_allowed("POST", &sent_path, WORKSPACE));
    assert_eq!(push_action_route("POST", &sent_path, WORKSPACE), None);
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
        ordinal: 0,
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
        refs: Vec::new(),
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
    // Positive control: `edited` DOES carry the non-sensitive stub (`id`, `role`, `kind`, `ordinal`).
    assert_eq!(
        serde_json::to_value(stub).expect("stub"),
        json!({"id": ref_id, "role": "origin", "kind": "message", "ordinal": 0})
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

fn collect_non_test_rust_files(root: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    let entries =
        std::fs::read_dir(root).unwrap_or_else(|err| panic!("read_dir {}: {err}", root.display()));
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if matches!(name, "target" | "tests" | "benches" | "examples") {
                continue;
            }
            collect_non_test_rust_files(&path, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

/// Strip `//` line comments and everything inside `#[cfg(test)]` modules so static contract
/// checks inspect production code only.
fn production_code_only(src: &str) -> String {
    let mut out = String::with_capacity(src.len());
    let mut depth: i64 = 0;
    let mut skip_until: Option<i64> = None;
    let mut pending_cfg_test = false;
    for line in src.lines() {
        let code_part = match line.find("//") {
            Some(idx) => &line[..idx],
            None => line,
        };
        let trimmed = code_part.trim();
        let opens = code_part.matches('{').count() as i64;
        let closes = code_part.matches('}').count() as i64;
        if let Some(floor) = skip_until {
            depth += opens - closes;
            if depth <= floor {
                skip_until = None;
            }
            out.push('\n');
            continue;
        }
        if trimmed == "#[cfg(test)]" {
            pending_cfg_test = true;
            out.push('\n');
            continue;
        }
        if pending_cfg_test {
            pending_cfg_test = false;
            if opens > closes {
                skip_until = Some(depth);
                depth += opens - closes;
                out.push('\n');
                continue;
            }
        }
        depth += opens - closes;
        out.push_str(code_part);
        out.push('\n');
    }
    out
}

fn fn_name_on_line(line: &str) -> Option<String> {
    let mut words = line.split_whitespace().peekable();
    while let Some(word) = words.next() {
        let word = word
            .trim_start_matches("pub(crate)")
            .trim_start_matches("pub(super)");
        match word {
            "" | "pub" | "async" | "unsafe" | "extern" | "const" => continue,
            "fn" => {
                let raw = words.next()?;
                let ident: String = raw
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .collect();
                return (!ident.is_empty()).then_some(ident);
            }
            _ => return None,
        }
    }
    None
}

fn extract_call_args(src: &str, open_paren_idx: usize) -> &str {
    let bytes = src.as_bytes();
    let mut depth = 0i64;
    let mut in_str = false;
    let mut escaped = false;
    for (offset, &b) in bytes[open_paren_idx..].iter().enumerate() {
        if in_str {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return &src[open_paren_idx + 1..open_paren_idx + offset];
                }
            }
            _ => {}
        }
    }
    &src[open_paren_idx + 1..]
}

#[test]
fn edited_frame_emission_converges_to_one_function_and_matches_caller_policy_table() {
    let server_rust = std::path::PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."));
    let interaction_path = server_rust.join("crates/momo-messaging/src/interaction.rs");
    let interaction_src =
        std::fs::read_to_string(&interaction_path).expect("read momo-messaging interaction.rs");
    let interaction_prod = production_code_only(&interaction_src);

    // 1. `EditedFrameRefs` has no `Default` impl so every caller must choose explicitly.
    let enum_start = interaction_prod
        .find("pub enum EditedFrameRefs")
        .expect("EditedFrameRefs enum");
    let enum_head = &interaction_prod[enum_start.saturating_sub(240)..enum_start];
    assert!(
        !enum_head.contains("Default"),
        "EditedFrameRefs must not derive Default"
    );
    assert!(
        !interaction_prod.contains("impl Default for EditedFrameRefs"),
        "EditedFrameRefs must not implement Default"
    );

    // 2. Single emission point: `publish_message_edited_in_tx` is the only production function
    //    that calls `build_message_edited_payload_with_refs`, and `list_message_ref_stubs_in_tx`
    //    runs strictly inside the `EditedFrameRefs::IncludeIfEnabled(true)` arm.
    let pub_start = interaction_prod
        .find("async fn publish_message_edited_in_tx(")
        .expect("publish_message_edited_in_tx");
    let pub_body = &interaction_prod[pub_start..];
    let pub_end = pub_body
        .find("\npub async fn ")
        .or_else(|| pub_body.find("\nfn "))
        .unwrap_or(pub_body.len());
    let pub_fn = &pub_body[..pub_end];
    assert_eq!(
        interaction_prod
            .matches("build_message_edited_payload_with_refs(")
            .count(),
        2,
        "only the definition and publish_message_edited_in_tx may mention build_message_edited_payload_with_refs in production code"
    );
    assert!(
        pub_fn.contains("EditedFrameRefs::IncludeIfEnabled(true) =>")
            && pub_fn.contains("list_message_ref_stubs_in_tx(")
            && pub_fn.contains("EditedFrameRefs::OmitForNonAppRole")
            && pub_fn.contains("EditedFrameRefs::OmitWithoutFeatureSwitch"),
        "publish_message_edited_in_tx must guard message_ref SELECT strictly on IncludeIfEnabled(true)"
    );
    let include_arm_pos = pub_fn
        .find("EditedFrameRefs::IncludeIfEnabled(true) =>")
        .expect("IncludeIfEnabled(true) arm");
    let stubs_query_pos = pub_fn
        .find("list_message_ref_stubs_in_tx(")
        .expect("list_message_ref_stubs_in_tx");
    let omit_arm_pos = pub_fn
        .find("EditedFrameRefs::IncludeIfEnabled(false)")
        .expect("omit arm");
    assert!(
        include_arm_pos < stubs_query_pos && stubs_query_pos < omit_arm_pos,
        "message_ref query must live exclusively inside the IncludeIfEnabled(true) match arm"
    );

    // 3. Every `interaction.rs` edit entry point routes through `publish_message_edited_in_tx`.
    assert_eq!(
        interaction_prod
            .matches("publish_message_edited_in_tx(")
            .count(),
        5,
        "definition + 4 entry points (edit, emit, batch emit and stream)"
    );

    // 4. Exhaustive production scan of all `message.edited` emit/wrapper callers and their
    //    explicit `EditedFrameRefs` choices.
    let mut files = Vec::new();
    for dir in ["crates", "bins"] {
        collect_non_test_rust_files(&server_rust.join(dir), &mut files);
    }
    files.sort();

    let tracked_callees = [
        "edit_message_in_tx",
        "emit_message_edited_in_tx",
        "emit_message_edited_batch_in_tx",
        "stream_message_body_in_tx",
        "close_stream_with_masked_body_in_tx",
        "stop_stream_in_tx",
        "stop_stream_of_run_in_tx",
        "settle_approval_card_in_tx",
        "settle_hosted_seat_request_card_in_tx",
        "leave_huddle",
        "settle_swept_departures",
    ];

    let mut observed: Vec<(String, String, String, String)> = Vec::new();
    for path in &files {
        let rel = path
            .strip_prefix(&server_rust)
            .expect("relative path")
            .to_string_lossy()
            .replace('\\', "/");
        let raw = std::fs::read_to_string(path).expect("read rs file");
        let prod = production_code_only(&raw);

        // No production file outside `interaction.rs` may call `build_message_edited_payload*`.
        if rel != "crates/momo-messaging/src/interaction.rs" {
            assert!(
                !prod.contains("build_message_edited_payload(")
                    && !prod.contains("build_message_edited_payload_with_refs("),
                "{rel} must not bypass publish_message_edited_in_tx via build_message_edited_payload*"
            );
        }

        // Track current enclosing fn per line offset.
        let mut line_fns: Vec<(usize, String)> = Vec::new();
        let mut current_fn = String::from("<module>");
        let mut offset = 0usize;
        for line in prod.split_inclusive('\n') {
            if let Some(name) = fn_name_on_line(line) {
                current_fn = name;
            }
            line_fns.push((offset, current_fn.clone()));
            offset += line.len();
        }
        let fn_at = |pos: usize| -> String {
            match line_fns.binary_search_by_key(&pos, |(o, _)| *o) {
                Ok(idx) => line_fns[idx].1.clone(),
                Err(idx) => line_fns[idx.saturating_sub(1)].1.clone(),
            }
        };

        let bytes = prod.as_bytes();
        for callee in tracked_callees {
            let needle = format!("{callee}(");
            for (pos, _) in prod.match_indices(&needle) {
                // Must be a whole identifier boundary on the left.
                if pos > 0 {
                    let prev = bytes[pos - 1];
                    if prev.is_ascii_alphanumeric() || prev == b'_' {
                        continue;
                    }
                }
                // Skip function definitions (`fn callee(`).
                let line_start = prod[..pos].rfind('\n').map_or(0, |i| i + 1);
                let prefix = prod[line_start..pos].trim_end();
                if prefix.ends_with("fn") {
                    continue;
                }
                let args = extract_call_args(&prod, pos + callee.len());
                let compact_args: String = args.split_whitespace().collect::<Vec<_>>().join(" ");
                observed.push((rel.clone(), fn_at(pos), callee.to_string(), compact_args));
            }
        }
    }

    // Closed table: (relative path, enclosing fn, callee, expected policy token in call args).
    #[rustfmt::skip]
    let expected: &[(&str, &str, &str, &str)] = &[
        // momo-messaging internal wrappers (forward caller's policy without defaulting)
        ("crates/momo-messaging/src/approval_card.rs", "settle_approval_card_in_tx", "emit_message_edited_in_tx", "refs_policy"),
        ("crates/momo-messaging/src/huddle.rs", "write_ended_record_in_tx", "emit_message_edited_in_tx", "refs_policy"),
        ("crates/momo-messaging/src/interaction.rs", "stop_stream_in_tx", "stream_message_body_in_tx", "refs_policy"),
        ("crates/momo-messaging/src/interaction.rs", "stop_stream_of_run_in_tx", "stop_stream_in_tx", "refs_policy"),
        ("crates/momo-messaging/src/message.rs", "settle_hosted_seat_request_card_in_tx", "emit_message_edited_in_tx", "refs_policy"),
        // Project news re-emits only fixed system messages, which carry no refs.
        ("bins/momo-server/src/routes/project_news.rs", "invalidate_in_tx", "emit_message_edited_batch_in_tx", "EditedFrameRefs::IncludeIfEnabled(false)"),
        // momo-server (momo_app role — reads message_ref under state.message_refs_enabled)
        ("bins/momo-server/src/routes/agent_runs.rs", "cancel_run_and_cleanup_in_tx", "emit_message_edited_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/agent_runs.rs", "cancel_run_and_cleanup_in_tx", "settle_approval_card_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/agent_runs.rs", "cancel_run_for_shut_dm_in_tx", "stop_stream_of_run_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/approvals.rs", "settle_link_then_decide_in_tx", "emit_message_edited_in_tx", "EditedFrameRefs::IncludeIfEnabled(admission_state.message_refs_enabled)"),
        ("bins/momo-server/src/routes/approvals.rs", "announce_card_edit", "emit_message_edited_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/approvals.rs", "decide_in_tx", "settle_approval_card_in_tx", "EditedFrameRefs::IncludeIfEnabled(input.message_refs_enabled)"),
        ("bins/momo-server/src/routes/approvals.rs", "execute_workspace_action", "settle_approval_card_in_tx", "EditedFrameRefs::IncludeIfEnabled(input.message_refs_enabled)"),
        ("bins/momo-server/src/routes/approvals.rs", "execute_workspace_action", "settle_approval_card_in_tx", "EditedFrameRefs::IncludeIfEnabled(input.message_refs_enabled)"),
        ("bins/momo-server/src/routes/approvals.rs", "settle_expired", "settle_approval_card_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/display_attach.rs", "stamp_handoff_cards_in_tx", "emit_message_edited_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/dm_agents.rs", "cancel_unadmitted_in_tx", "emit_message_edited_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/dm_agents.rs", "give_way_in_tx", "emit_message_edited_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/dm_agents.rs", "say_who_still_waits_in_tx", "emit_message_edited_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/dm_agents.rs", "supersede_cards_in_tx", "emit_message_edited_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/expressions.rs", "replace_candidate", "emit_message_edited_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/hosted_agent_connections.rs", "decide_seat_request", "settle_hosted_seat_request_card_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/hosted_agent_connections.rs", "withdraw_own_seat_request", "settle_hosted_seat_request_card_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/huddles.rs", "leave", "leave_huddle", "EditedFrameRefs::IncludeIfEnabled(state.message_refs_enabled)"),
        ("bins/momo-server/src/routes/messages.rs", "edit", "edit_message_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/messages.rs", "stop_refused_answer", "stop_stream_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        ("bins/momo-server/src/routes/messages.rs", "stream_edit", "stream_message_body_in_tx", "EditedFrameRefs::IncludeIfEnabled(message_refs_enabled)"),
        // momo-agent-worker (momo_worker BYPASSRLS role — no message_ref SELECT)
        ("bins/momo-agent-worker/src/lib.rs", "close_run_for_shut_dm_in_tx", "stop_stream_of_run_in_tx", "EditedFrameRefs::OmitForNonAppRole"),
        ("bins/momo-agent-worker/src/lib.rs", "commit_turn", "close_stream_with_masked_body_in_tx", "EditedFrameRefs::OmitForNonAppRole"),
        ("bins/momo-agent-worker/src/stream.rs", "grow", "stream_message_body_in_tx", "EditedFrameRefs::OmitForNonAppRole"),
        ("bins/momo-agent-worker/src/stream.rs", "close_open_stream_of_run", "stream_message_body_in_tx", "EditedFrameRefs::OmitForNonAppRole"),
        // momo-notifier (momo_notifier BYPASSRLS role + huddle_sweep without switch)
        ("bins/momo-notifier/src/approval_sweep.rs", "settle_expired_in_tx", "emit_message_edited_in_tx", "EditedFrameRefs::OmitForNonAppRole"),
        ("bins/momo-notifier/src/approval_sweep.rs", "settle_expired_in_tx", "settle_approval_card_in_tx", "EditedFrameRefs::OmitForNonAppRole"),
        ("bins/momo-notifier/src/control_window_sweep.rs", "settle_lapsed_in_tx", "emit_message_edited_in_tx", "EditedFrameRefs::OmitForNonAppRole"),
        ("bins/momo-notifier/src/huddle_sweep.rs", "judge_and_settle", "settle_swept_departures", "EditedFrameRefs::OmitWithoutFeatureSwitch"),
    ];

    let mut obs_sorted = observed.clone();
    obs_sorted.sort_by(|a, b| (&a.0, &a.1, &a.2).cmp(&(&b.0, &b.1, &b.2)));
    let mut exp_sorted: Vec<(&str, &str, &str, &str)> = expected.to_vec();
    exp_sorted.sort_by(|a, b| (a.0, a.1, a.2).cmp(&(b.0, b.1, b.2)));

    let obs_keys: Vec<(&str, &str, &str)> = obs_sorted
        .iter()
        .map(|(f, func, callee, _)| (f.as_str(), func.as_str(), callee.as_str()))
        .collect();
    let exp_keys: Vec<(&str, &str, &str)> = exp_sorted
        .iter()
        .map(|(f, func, callee, _)| (*f, *func, *callee))
        .collect();
    assert_eq!(
        obs_keys, exp_keys,
        "message.edited caller inventory drifted from ADR-0226 addendum 2026-12-05"
    );

    for ((file, func, callee, args), (_, _, _, expected_policy)) in
        obs_sorted.iter().zip(exp_sorted.iter())
    {
        assert!(
            args.contains(expected_policy),
            "{file}::{func} calling {callee} expected policy `{expected_policy}`, got args `{args}`"
        );
    }
}

/// ADR-0226 증보 E5 (#7207): 「보낸 곳」 shares resolve's door, closed body and cap, answers the empty
/// value with the switch off without reading, and its OpenAPI card has no row id, name or URL.
///
/// Red when: the `FullPersonSession` / human check leaves `app_session_message_ids`, the switch-off
/// branch is dropped, `SentPlaceDto` gains a field the spec lacks (or loses `skip_serializing_if`), or
/// the spec's card gains an `id` / name / URL field.
#[tokio::test]
async fn sent_places_shares_the_app_session_door_and_its_card_has_no_row_id_or_name() {
    let ws = WORKSPACE.to_string();
    let asked = Uuid::from_u128(0x7207);
    let call = |state: AppState, kind: PrincipalKind, full: bool, body: serde_json::Value| {
        sent_places(
            State(state),
            Extension(principal(kind)),
            full.then_some(Extension(FullPersonSession)),
            Path(ws.clone()),
            Bytes::from(body.to_string()),
        )
    };
    let one = json!({ "messageIds": [asked] });
    for (kind, full) in [
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, true),
        (PrincipalKind::WorkHost, true),
    ] {
        let err = call(lazy_state(), kind, full, one.clone())
            .await
            .expect_err("refused");
        assert_eq!(err.status, StatusCode::FORBIDDEN, "{kind:?} full={full}");
    }
    let over: Vec<Uuid> = (0..=MAX_RESOLVE_MESSAGE_IDS).map(|_| asked).collect();
    for bad in [
        json!({ "messageIds": [], "sentMessageIds": [asked] }),
        json!({ "messageIds": [], "refIds": [asked] }),
        json!({ "messageIds": over }),
    ] {
        let err = call(lazy_state(), PrincipalKind::Human, true, bad.clone()).await;
        assert_eq!(
            err.expect_err("400").status,
            StatusCode::BAD_REQUEST,
            "{bad}"
        );
    }
    let off = lazy_state().with_message_refs_enabled(false);
    let axum::Json(answer) = call(off, PrincipalKind::Human, true, one.clone())
        .await
        .expect("200");
    assert_eq!(
        serde_json::to_value(answer).expect("serialize"),
        json!({ "sent": { asked.to_string(): { "places": [], "more": 0 } } })
    );
    // Positive control: a full app session with the switch on gets past the door to the database.
    let err = call(lazy_state(), PrincipalKind::Human, true, one)
        .await
        .expect_err("no db");
    assert_ne!(err.status, StatusCode::FORBIDDEN);

    let spec = openapi_text();
    let route = yaml_block(
        &spec,
        "  /v1/workspaces/{workspaceId}/message-refs/sent-places:",
    );
    assert!(route.contains("operationId: listSentPlaces"));
    assert!(route.contains("$ref: \"#/components/schemas/ResolveMessageRefsRequest\""));
    assert!(route.contains("$ref: \"#/components/schemas/SentPlacesResponse\""));
    let card = yaml_block(&spec, "    SentPlace:");
    assert!(card.contains("additionalProperties: false") && card.contains("maxLength: 80"));
    let (_, card_fields) = card.split_once("      properties:\n").expect("properties");
    let card_props: BTreeSet<String> = card_fields
        .lines()
        .filter(|line| line.len() - line.trim_start().len() == 8)
        .filter_map(|line| line.trim().split(':').next().map(String::from))
        .collect();
    let some = |n: u128| Some(Uuid::from_u128(n).to_string());
    let full_card = SentPlaceDto {
        state: "ready",
        channel_id: some(1),
        message_id: some(2),
        seq: Some(3),
        root_id: some(4),
        author_member_id: some(5),
        message_type: Some("text"),
        excerpt: Some("보낸 글".to_string()),
        created_at_ms: Some(6),
    };
    let dto_keys = serde_json::to_value(full_card).expect("serialize");
    let dto_keys: BTreeSet<String> = dto_keys
        .as_object()
        .expect("object")
        .keys()
        .cloned()
        .collect();
    assert_eq!(card_props, dto_keys);
    for forbidden in [
        "id",
        "onBehalfOfMemberId",
        "url",
        "name",
        "channelName",
        "handle",
    ] {
        assert!(
            !card_props.contains(forbidden),
            "SentPlace carries {forbidden}"
        );
    }
    let hidden = SentPlaceDto {
        state: "hidden",
        channel_id: None,
        message_id: None,
        seq: None,
        root_id: None,
        author_member_id: None,
        message_type: None,
        excerpt: None,
        created_at_ms: None,
    };
    assert_eq!(
        serde_json::to_value(hidden).expect("hidden"),
        json!({ "state": "hidden" })
    );
}
