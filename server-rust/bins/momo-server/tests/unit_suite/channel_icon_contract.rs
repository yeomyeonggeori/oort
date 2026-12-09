//! #6548 (ADR-0225 증보 2026-11-30 I1·I2·I3) — DB-free gate, human-only check,
//! closed-value refusal, and OpenAPI contract tests for channel icons on
//! `PATCH /v1/workspaces/{ws}/channels/{ch}`, `GET /v1/workspaces/{ws}/channels`,
//! and `GET /v1/workspaces/{ws}/channels/browse`.
//!
//! Runs in plain `cargo test --workspace` without PostgreSQL or sockets:
//!   * `PATCH …/channels/{ch}` has no row on `required_agent_scope` or `required_dev_scope`.
//!   * Direct invocation of `routes::channels::update` refuses `PrincipalKind::Agent` and
//!     `PrincipalKind::WorkHost` with 403 **before** touching the database — removing
//!     `require_human` inside `channels::update` immediately turns this test red even
//!     without the HTTP router middleware.
//!   * All 8 outside-closed-set values (SVG, URL, `#RRGGBB`, unknown kind, unknown key,
//!     over 256 bytes, letters in emoji field, disallowed icon name) and all 4 lock emojis +
//!     VS16 variants are refused with 400 (`invalid channel icon`) **before** touching DB.
//!   * Positive control: a valid `PrincipalKind::Human` in matching workspace with a valid
//!     emoji icon or `null` clears every pre-DB gate and fails only at the lazy dead pool
//!     (500), proving the refusals above are the handler's own gates.
//!   * `docs/api/openapi.yaml` documents `Channel.icon`, `BrowseChannel.icon`,
//!     `UpdateChannelRequest.icon`, `ChannelIcon`, `ChannelIconEmoji`, `ChannelIconTone`,
//!     `ChannelIconPreset`, and `ChannelIconExpression`, matching Rust DTOs and
//!     `docs/api/channel-icon.vectors.json`.

use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::{Principal, PrincipalKind};
use momo_messaging::{
    ALLOWED_TAG_FLAGS, CHANNEL_ICON_EMOJI_MAX_BYTES, CHANNEL_ICON_TONES, LOCK_EMOJI_REJECT_LIST,
};
use momo_server::dto::{BrowseChannelDto, ChannelDto, ChannelIconDto};
use momo_server::{routes, AppState};
use serde_json::{json, Value};
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6548_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x6548_0000_0000_4000_8000_0000_0000_0009);
const CHANNEL: Uuid = Uuid::from_u128(0x6548_0000_0000_4000_8000_0000_0000_0002);
const MEMBER: Uuid = Uuid::from_u128(0x6548_0000_0000_4000_8000_0000_0000_0003);

fn dead_state() -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("lazy pool never dials on construction");
    AppState::new(
        pool,
        "channel-icon-contract-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
}

fn principal(kind: PrincipalKind) -> Principal {
    Principal {
        kind,
        member_id: MEMBER,
        workspace_id: WORKSPACE,
        token_id: None,
        scopes: vec!["messages:write".to_string()],
    }
}

fn openapi_spec() -> String {
    std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../docs/api/openapi.yaml"
    ))
    .expect("read docs/api/openapi.yaml")
}

fn schema_block<'a>(spec: &'a str, schema: &str) -> &'a str {
    let header = format!("\n    {schema}:\n");
    let start = spec
        .find(&header)
        .unwrap_or_else(|| panic!("schema `{schema}` missing from openapi.yaml"))
        + header.len();
    let rest = &spec[start..];
    let mut end = rest.len();
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        if !line.trim().is_empty() && !line.starts_with("     ") {
            end = offset;
            break;
        }
        offset += line.len();
    }
    &rest[..end]
}

fn property_names(spec: &str, schema: &str) -> Vec<String> {
    let block = schema_block(spec, schema);
    let mut in_properties = false;
    let mut names = Vec::new();
    for line in block.lines() {
        let indent = line.len() - line.trim_start().len();
        let text = line.trim();
        if indent == 6 && text == "properties:" {
            in_properties = true;
            continue;
        }
        if indent == 6 && text != "properties:" {
            in_properties = false;
            continue;
        }
        if in_properties && indent == 8 {
            if let Some((name, _)) = text.split_once(':') {
                names.push(name.to_string());
            }
        }
    }
    names
}

#[test]
fn agent_and_dev_tables_exclude_channel_patch_route() {
    let path = format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}");
    let template = "/v1/workspaces/{ws}/channels/{ch}";
    assert_eq!(
        momo_auth::required_agent_scope("PATCH", &path),
        None,
        "PATCH channels must never appear on the agent bearer allowlist"
    );
    assert_eq!(
        momo_auth::required_dev_scope("PATCH", template),
        None,
        "PATCH channels must never appear on the developer token allowlist"
    );
    // Positive controls so a broken matcher cannot make None assertions vacuous.
    assert_eq!(
        momo_auth::required_agent_scope(
            "POST",
            &format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/messages")
        ),
        Some(momo_auth::SCOPE_MESSAGES_WRITE)
    );
    assert!(
        momo_auth::required_dev_scope("GET", "/v1/workspaces/{ws}/channels").is_some(),
        "control: GET channels stays on the developer token table"
    );
}

/// Direct handler call without router middleware: deleting `require_human` from
/// `routes::channels::update` immediately breaks this test because an Agent
/// principal would pass through to the dead pool (500) instead of failing 403.
#[tokio::test]
async fn channel_update_refuses_non_human_principals_before_db() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let ch = CHANNEL.to_string();
    let valid_icon = json!({"icon": {"kind": "emoji", "value": "\u{1F680}"}});

    for kind in [PrincipalKind::Agent, PrincipalKind::WorkHost] {
        let err = routes::channels::update(
            State(state.clone()),
            Extension(principal(kind)),
            Path((ws.clone(), ch.clone())),
            Json(valid_icon.clone()),
        )
        .await
        .expect_err("non-human principal must be refused before DB");
        assert_eq!(
            err.status,
            StatusCode::FORBIDDEN,
            "removing require_human breaks this assertion for {kind:?}"
        );
    }

    // Foreign workspace path is also refused 403 before DB for a human caller.
    let foreign_err = routes::channels::update(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        Path((OTHER_WORKSPACE.to_string(), ch.clone())),
        Json(valid_icon.clone()),
    )
    .await
    .expect_err("foreign workspace must be refused 403 before DB");
    assert_eq!(foreign_err.status, StatusCode::FORBIDDEN);

    // Positive control: a human principal in its own workspace passes require_human,
    // workspace_scope, path_uuid, and parse_channel_patch, reaching the dead pool (500).
    let pos_err = routes::channels::update(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        Path((ws.clone(), ch.clone())),
        Json(valid_icon),
    )
    .await
    .expect_err("dead pool yields 500 after all pre-DB gates pass");
    assert_eq!(
        pos_err.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "positive control must pass all pre-DB gates"
    );

    let clear_err = routes::channels::update(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        Path((ws.clone(), ch.clone())),
        Json(json!({"icon": null})),
    )
    .await
    .expect_err("null icon passes pre-DB gates and reaches dead pool");
    assert_eq!(clear_err.status, StatusCode::INTERNAL_SERVER_ERROR);

    // Positive controls (#6599): the three allowed tag flags (England, Scotland,
    // Wales) and non-lookalike neighbor emojis clear all pre-DB validation gates
    // and reach the dead pool (500).
    for (label, emoji) in [
        ("England tag flag", ALLOWED_TAG_FLAGS[0]),
        ("Scotland tag flag", ALLOWED_TAG_FLAGS[1]),
        ("Wales tag flag", ALLOWED_TAG_FLAGS[2]),
        ("neighbor bell", "\u{1F514}"),
        ("neighbor clamp VS16", "\u{1F5DC}\u{FE0F}"),
        ("neighbor hammer-wrench VS16", "\u{1F6E0}\u{FE0F}"),
    ] {
        let ok_err = routes::channels::update(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            Path((ws.clone(), ch.clone())),
            Json(json!({"icon": {"kind": "emoji", "value": emoji}})),
        )
        .await
        .expect_err(&format!(
            "{label} must pass pre-DB gates and reach dead pool"
        ));
        assert_eq!(
            ok_err.status,
            StatusCode::INTERNAL_SERVER_ERROR,
            "{label} must not be rejected before DB"
        );
    }
}

#[tokio::test]
async fn channel_update_returns_400_for_every_closed_set_violation_and_lock_emoji() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let ch = CHANNEL.to_string();
    let valid_uuid = Uuid::from_u128(0x0195_0000_0000_7000_8000_0000_0000_0010).to_string();

    let mut cases: Vec<(&str, Value)> = vec![
        ("svg string", json!({"icon": "<svg onload=alert(1)/>"})),
        (
            "url shape",
            json!({"icon": "https://example.test/icon.png"}),
        ),
        (
            "hex color #RRGGBB",
            json!({"icon": {"kind": "icon", "name": "rocket", "tone": "#FF0000"}}),
        ),
        (
            "unknown kind",
            json!({"icon": {"kind": "svg", "value": "<svg/>"}}),
        ),
        (
            "unknown key inside icon",
            json!({"icon": {"kind": "emoji", "value": "\u{1F680}", "extra": true}}),
        ),
        (
            "unknown key on expression",
            json!({"icon": {"kind": "expression", "id": valid_uuid, "url": "https://a.test"}}),
        ),
        (
            "exceeds 256 bytes",
            json!({"icon": {"kind": "emoji", "value": "a".repeat(260)}}),
        ),
        (
            "letters in emoji field",
            json!({"icon": {"kind": "emoji", "value": "\u{1F680}abc"}}),
        ),
        (
            "disallowed icon name",
            json!({"icon": {"kind": "icon", "name": "rocket", "tone": "signal"}}),
        ),
        (
            "lock-family icon name",
            json!({"icon": {"kind": "icon", "name": "lock", "tone": "default"}}),
        ),
    ];
    for lock in LOCK_EMOJI_REJECT_LIST {
        cases.push((
            "lock/key/shield lookalike emoji",
            json!({"icon": {"kind": "emoji", "value": lock}}),
        ));
    }
    cases.extend([
        (
            "ZWJ key",
            json!({"icon": {"kind": "emoji", "value": "\u{1F680}\u{200D}\u{1F511}"}}),
        ),
        (
            "ZWJ old key VS16",
            json!({"icon": {"kind": "emoji", "value": "\u{1F680}\u{200D}\u{1F5DD}\u{FE0F}"}}),
        ),
        (
            "ZWJ shield VS16",
            json!({"icon": {"kind": "emoji", "value": "\u{1F680}\u{200D}\u{1F6E1}\u{FE0F}"}}),
        ),
        (
            "non-RGI tag flag uscali",
            json!({"icon": {"kind": "emoji", "value": "\u{1F3F4}\u{E0075}\u{E0073}\u{E0063}\u{E0061}\u{E006C}\u{E0069}\u{E007F}"}}),
        ),
        (
            "non-RGI tag flag ustx",
            json!({"icon": {"kind": "emoji", "value": "\u{1F3F4}\u{E0075}\u{E0073}\u{E0074}\u{E0078}\u{E007F}"}}),
        ),
        (
            "uppercase tag flag GBENG",
            json!({"icon": {"kind": "emoji", "value": "\u{1F3F4}\u{E0047}\u{E0042}\u{E0045}\u{E004E}\u{E0047}\u{E007F}"}}),
        ),
        (
            "space tag flag gb eng",
            json!({"icon": {"kind": "emoji", "value": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0020}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"}}),
        ),
        (
            "space-only tag flag",
            json!({"icon": {"kind": "emoji", "value": "\u{1F3F4}\u{E0020}\u{E007F}"}}),
        ),
        (
            "punctuation tag flag gb!en",
            json!({"icon": {"kind": "emoji", "value": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0021}\u{E0065}\u{E006E}\u{E007F}"}}),
        ),
        (
            "allowed tag flag + trailing VS16",
            json!({"icon": {"kind": "emoji", "value": "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}\u{FE0F}"}}),
        ),
    ]);

    for (label, body) in cases {
        let err = routes::channels::update(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            Path((ws.clone(), ch.clone())),
            Json(body),
        )
        .await
        .expect_err(&format!("{label} must be refused before DB"));
        assert_eq!(
            err.status,
            StatusCode::BAD_REQUEST,
            "{label} must answer 400"
        );
        assert_eq!(
            err.message, "invalid channel icon",
            "{label} must answer the uniform 400 message"
        );
        assert_eq!(
            err.code, None,
            "{label} must not leak a rule-specific error code"
        );
        assert_eq!(err.retry_after_seconds, None);
        assert_eq!(err.claim_kind, None);
    }
}

#[test]
fn openapi_channel_icon_schemas_match_wire_dtos_and_shared_vectors() {
    let spec = openapi_spec();

    assert!(
        property_names(&spec, "Channel").contains(&"icon".to_string()),
        "Channel schema must declare optional `icon`"
    );
    assert!(
        property_names(&spec, "BrowseChannel").contains(&"icon".to_string()),
        "BrowseChannel schema must declare optional `icon`"
    );
    assert!(
        property_names(&spec, "UpdateChannelRequest").contains(&"icon".to_string()),
        "UpdateChannelRequest schema must declare nullable `icon`"
    );

    assert_eq!(
        property_names(&spec, "ChannelIconEmoji"),
        vec!["kind", "value"]
    );
    assert_eq!(
        property_names(&spec, "ChannelIconPreset"),
        vec!["kind", "name", "tone"]
    );
    assert_eq!(
        property_names(&spec, "ChannelIconExpression"),
        vec!["kind", "id"]
    );

    // ChannelIconEmoji.value is capped in UTF-8 bytes (<= 32 UTF-8 bytes), not
    // JSON Schema characters, so `maxLength` must stay absent and the byte limit
    // must be stated explicitly (#6575).
    let emoji_block = schema_block(&spec, "ChannelIconEmoji");
    assert!(
        !emoji_block.contains("maxLength:"),
        "ChannelIconEmoji.value must not use character-counted maxLength:\n{emoji_block}"
    );
    assert!(
        emoji_block.contains("minLength: 1"),
        "ChannelIconEmoji.value must keep minLength: 1:\n{emoji_block}"
    );
    let expected_byte_cap = format!("{CHANNEL_ICON_EMOJI_MAX_BYTES} UTF-8 bytes");
    assert!(
        emoji_block.contains(&expected_byte_cap),
        "ChannelIconEmoji.value must state `{expected_byte_cap}`:\n{emoji_block}"
    );

    // Tone enum in OpenAPI must match CHANNEL_ICON_TONES exactly.
    let tone_block = schema_block(&spec, "ChannelIconTone");
    let expected_enum = format!("enum: [{}]", CHANNEL_ICON_TONES.join(", "));
    assert!(
        tone_block.contains(&expected_enum),
        "ChannelIconTone must declare `{expected_enum}`, got:\n{tone_block}"
    );

    // Every ChannelIcon branch must be closed (`additionalProperties: false`).
    for branch in [
        "ChannelIconEmoji",
        "ChannelIconPreset",
        "ChannelIconExpression",
    ] {
        let block = schema_block(&spec, branch);
        assert!(
            block.contains("additionalProperties: false"),
            "{branch} must set additionalProperties: false"
        );
    }

    // Wire DTO round-trip matches the three declared OpenAPI branch property sets.
    let emoji_wire = serde_json::to_value(ChannelIconDto::Emoji {
        value: "\u{1F680}".to_string(),
    })
    .unwrap();
    assert_eq!(emoji_wire, json!({"kind": "emoji", "value": "\u{1F680}"}));

    let preset_wire = serde_json::to_value(ChannelIconDto::Icon {
        name: "rocket".to_string(),
        tone: "signal".to_string(),
    })
    .unwrap();
    assert_eq!(
        preset_wire,
        json!({"kind": "icon", "name": "rocket", "tone": "signal"})
    );

    let expr_id = Uuid::from_u128(0x0195_0000_0000_7000_8000_0000_0000_0042).to_string();
    let expr_wire = serde_json::to_value(ChannelIconDto::Expression {
        id: expr_id.clone(),
    })
    .unwrap();
    assert_eq!(expr_wire, json!({"kind": "expression", "id": expr_id}));

    // ChannelDto and BrowseChannelDto omit `icon` when None and carry it when Some.
    let ch_none = serde_json::to_value(ChannelDto {
        id: CHANNEL.to_string(),
        workspace_id: WORKSPACE.to_string(),
        kind: "public".to_string(),
        name: Some("general".to_string()),
        topic: None,
        dm_key: None,
        is_group: Some(false),
        member_ids: Some(vec![]),
        created_by: None,
        archived_at_ms: None,
        browse_listed: true,
        is_default: true,
        muted: false,
        muted_until_ms: None,
        active_huddle: Some(None),
        icon: None,
    })
    .unwrap();
    assert!(ch_none.get("icon").is_none());

    let browse_some = serde_json::to_value(BrowseChannelDto {
        id: CHANNEL.to_string(),
        name: "general".to_string(),
        topic: None,
        member_count: 1,
        is_member: true,
        is_default: true,
        icon: Some(ChannelIconDto::Emoji {
            value: "\u{1F680}".to_string(),
        }),
    })
    .unwrap();
    assert_eq!(
        browse_some["icon"],
        json!({"kind": "emoji", "value": "\u{1F680}"})
    );
}
