//! #6457 (ADR-0229 D1-8 · R19 · D3) — DB-free gate and OpenAPI contract checks for
//! `POST /v1/workspaces/{ws}/channels/{ch}/archive` and
//! `POST /v1/workspaces/{ws}/channels/{ch}/unarchive`.
//!
//! Runs in plain `cargo test --workspace` without PostgreSQL or sockets:
//!   * Agent bearer table (`required_agent_scope`) has no row for either route.
//!   * Developer token table (`required_dev_scope`) has no row for either route.
//!   * `AppState::new` starts with `channel_archive_enabled == false`, and both handlers
//!     answer 404 before touching the database.
//!   * With `channel_archive_enabled == true`, non-human principals, humans without
//!     `FullPersonSession`, foreign workspace paths, malformed channel ids, and invalid
//!     unarchive bodies are refused before touching the database.
//!   * Positive control: a valid full human session with the switch on reaches the dead
//!     pool and fails 500, proving the refusals above are the handlers' own gates.
//!   * `docs/api/openapi.yaml` documents both routes and `UnarchiveChannelRequest`.

use std::path::PathBuf;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Extension;
use momo_auth::{Principal, PrincipalKind};
use momo_server::auth::FullPersonSession;
use momo_server::{routes, AppState};
use serde_json::json;
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6457_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x6457_0000_0000_4000_8000_0000_0000_0009);
const CHANNEL: Uuid = Uuid::from_u128(0x6457_0000_0000_4000_8000_0000_0000_0002);
const MEMBER: Uuid = Uuid::from_u128(0x6457_0000_0000_4000_8000_0000_0000_0003);

fn dead_state(enabled: bool) -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials");
    AppState::new(
        pool,
        "channel-archive-gates-signing-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_channel_archive_enabled(enabled)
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

fn full_session(full: bool) -> Option<Extension<FullPersonSession>> {
    full.then_some(Extension(FullPersonSession))
}

#[test]
fn agent_and_dev_tables_exclude_channel_archive_and_unarchive_routes() {
    for suffix in ["archive", "unarchive"] {
        let path = format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/{suffix}");
        let template = format!("/v1/workspaces/{{ws}}/channels/{{ch}}/{suffix}");
        for method in ["GET", "PUT", "POST", "DELETE", "PATCH"] {
            assert_eq!(
                momo_auth::required_agent_scope(method, &path),
                None,
                "{method} {path} must stay out of the agent allowlist"
            );
            assert_eq!(
                momo_auth::required_dev_scope(method, &template),
                None,
                "{method} {template} must stay out of the developer token allowlist"
            );
        }
    }
    // Positive controls so a broken matcher cannot make the None assertions vacuous.
    assert_eq!(
        momo_auth::required_agent_scope(
            "POST",
            &format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/messages")
        ),
        Some(momo_auth::SCOPE_MESSAGES_WRITE),
    );
    assert!(
        momo_auth::required_dev_scope("GET", "/v1/workspaces/{ws}/channels").is_some(),
        "control: GET channels remains on the developer token table"
    );
}

#[tokio::test]
async fn default_state_keeps_channel_archive_switch_off_and_answers_404_before_db() {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("lazy pool");
    let default_state = AppState::new(
        pool,
        "channel-archive-default-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    );
    assert!(
        !default_state.channel_archive_enabled,
        "ADR-0229 D3: channel archive switch must default to off"
    );

    let ws = WORKSPACE.to_string();
    let ch = CHANNEL.to_string();

    let arch_err = routes::channels::archive(
        State(default_state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws.clone(), ch.clone())),
    )
    .await
    .expect_err("switch-off archive must return 404 before DB");
    assert_eq!(arch_err.status, StatusCode::NOT_FOUND);

    let unarch_err = routes::channels::unarchive(
        State(default_state),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws, ch)),
        Bytes::new(),
    )
    .await
    .expect_err("switch-off unarchive must return 404 before DB");
    assert_eq!(unarch_err.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn non_human_or_narrow_human_sessions_are_refused_403_before_db() {
    let state = dead_state(true);
    let ws = WORKSPACE.to_string();
    let ch = CHANNEL.to_string();
    for (kind, full) in [
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, true),
        (PrincipalKind::Agent, false),
        (PrincipalKind::WorkHost, true),
        (PrincipalKind::WorkHost, false),
    ] {
        let arch_err = routes::channels::archive(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path((ws.clone(), ch.clone())),
        )
        .await
        .expect_err("non-human or narrow session archive must be refused");
        assert_eq!(
            arch_err.status,
            StatusCode::FORBIDDEN,
            "kind={kind:?} full={full} archive must return 403"
        );

        let unarch_err = routes::channels::unarchive(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path((ws.clone(), ch.clone())),
            Bytes::new(),
        )
        .await
        .expect_err("non-human or narrow session unarchive must be refused");
        assert_eq!(
            unarch_err.status,
            StatusCode::FORBIDDEN,
            "kind={kind:?} full={full} unarchive must return 403"
        );
    }
}

#[tokio::test]
async fn foreign_workspace_bad_channel_id_and_bad_unarchive_body_fail_before_db() {
    let state = dead_state(true);
    let ws = WORKSPACE.to_string();
    let other_ws = OTHER_WORKSPACE.to_string();
    let ch = CHANNEL.to_string();

    // Cross-workspace scope mismatch -> 403 before DB.
    let err = routes::channels::archive(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((other_ws.clone(), ch.clone())),
    )
    .await
    .expect_err("foreign workspace archive must fail 403");
    assert_eq!(err.status, StatusCode::FORBIDDEN);

    let err = routes::channels::unarchive(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((other_ws, ch.clone())),
        Bytes::new(),
    )
    .await
    .expect_err("foreign workspace unarchive must fail 403");
    assert_eq!(err.status, StatusCode::FORBIDDEN);

    // Malformed channel id -> 400 before DB.
    let err = routes::channels::archive(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws.clone(), "not-a-uuid".to_string())),
    )
    .await
    .expect_err("bad channel id archive must fail 400");
    assert_eq!(err.status, StatusCode::BAD_REQUEST);

    let err = routes::channels::unarchive(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws.clone(), "not-a-uuid".to_string())),
        Bytes::new(),
    )
    .await
    .expect_err("bad channel id unarchive must fail 400");
    assert_eq!(err.status, StatusCode::BAD_REQUEST);

    // Invalid unarchive body / channel name rule -> 400 before DB.
    for payload in [
        json!({"extra": 1}),
        json!({"name": "bad!name"}),
        json!({"name": ""}),
        json!({"name": "-lead"}),
    ] {
        let bytes = Bytes::from(serde_json::to_vec(&payload).expect("serialize"));
        let err = routes::channels::unarchive(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), ch.clone())),
            bytes,
        )
        .await
        .expect_err("invalid unarchive body must fail 400");
        assert_eq!(
            err.status,
            StatusCode::BAD_REQUEST,
            "invalid unarchive payload {payload} must fail 400 before DB"
        );
    }

    // Positive control: a valid request with switch on reaches the dead pool (500).
    let arch_err = routes::channels::archive(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws.clone(), ch.clone())),
    )
    .await
    .expect_err("valid request must reach the dead pool and fail 500");
    assert_eq!(
        arch_err.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "positive control for archive must reach DB"
    );

    let unarch_err = routes::channels::unarchive(
        State(state),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws, ch)),
        Bytes::new(),
    )
    .await
    .expect_err("valid request must reach the dead pool and fail 500");
    assert_eq!(
        unarch_err.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "positive control for unarchive must reach DB"
    );
}

/// Locate the `.route("<route_path>", ...)` call in `src/lib.rs` (with `//` comments
/// stripped and balanced parentheses) and verify it mounts
/// `.route_layer(member_write(rate_limit::MemberWrite::ChannelEdit))`.
fn route_mounts_channel_edit_rate_limit(lib_src: &str, route_path: &str) -> bool {
    let code: String = lib_src
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n");
    let quoted = format!("\"{route_path}\"");
    let Some(path_pos) = code.find(&quoted) else {
        return false;
    };
    let Some(route_start) = code[..path_pos].rfind(".route(") else {
        return false;
    };
    let after_open = route_start + ".route(".len();
    let mut depth = 1usize;
    let mut route_end = None;
    for (offset, ch) in code[after_open..].char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    route_end = Some(after_open + offset);
                    break;
                }
            }
            _ => {}
        }
    }
    let Some(route_end) = route_end else {
        return false;
    };
    let call_compact: String = code[route_start..=route_end]
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect();
    call_compact.contains(".route_layer(member_write(rate_limit::MemberWrite::ChannelEdit))")
}

#[test]
fn channel_archive_and_unarchive_routes_share_channel_edit_rate_limit_layer() {
    let lib_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs");
    let lib_src = std::fs::read_to_string(&lib_path).expect("read src/lib.rs");

    for path in [
        "/v1/workspaces/{ws}/channels/{ch}",
        "/v1/workspaces/{ws}/channels/{ch}/archive",
        "/v1/workspaces/{ws}/channels/{ch}/unarchive",
    ] {
        assert!(
            route_mounts_channel_edit_rate_limit(&lib_src, path),
            "{path} must mount `.route_layer(member_write(rate_limit::MemberWrite::ChannelEdit))`"
        );
    }

    // Negative controls: dropping the layer from either new route must turn the guard red,
    // even while the sibling PATCH route still carries the layer.
    let without_archive_layer = lib_src.replacen(
        "post(routes::channels::archive)\n                .route_layer(member_write(rate_limit::MemberWrite::ChannelEdit)),",
        "post(routes::channels::archive),",
        1,
    );
    assert_ne!(
        without_archive_layer, lib_src,
        "mutation must match src/lib.rs"
    );
    assert!(
        !route_mounts_channel_edit_rate_limit(
            &without_archive_layer,
            "/v1/workspaces/{ws}/channels/{ch}/archive"
        ),
        "dropping MemberWrite::ChannelEdit from /archive must be caught"
    );

    let without_unarchive_layer = lib_src.replacen(
        "post(routes::channels::unarchive)\n                .route_layer(member_write(rate_limit::MemberWrite::ChannelEdit)),",
        "post(routes::channels::unarchive),",
        1,
    );
    assert_ne!(
        without_unarchive_layer, lib_src,
        "mutation must match src/lib.rs"
    );
    assert!(
        !route_mounts_channel_edit_rate_limit(
            &without_unarchive_layer,
            "/v1/workspaces/{ws}/channels/{ch}/unarchive"
        ),
        "dropping MemberWrite::ChannelEdit from /unarchive must be caught"
    );
}

#[test]
fn openapi_documents_channel_archive_and_unarchive_endpoints_and_schema() {
    let spec_path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../docs/api/openapi.yaml");
    let spec = std::fs::read_to_string(&spec_path).expect("read docs/api/openapi.yaml");

    for needle in [
        "  /v1/workspaces/{workspaceId}/channels/{channelId}/archive:",
        "      operationId: archiveChannel",
        "  /v1/workspaces/{workspaceId}/channels/{channelId}/unarchive:",
        "      operationId: unarchiveChannel",
        "    UnarchiveChannelRequest:",
        "channel_name_conflict",
        "channel_not_archived",
        "default_channel_not_archivable",
    ] {
        assert!(
            spec.contains(needle),
            "docs/api/openapi.yaml is missing `{needle}`"
        );
    }

    // M4: both archiveChannel and unarchiveChannel 404 descriptions must document
    // that an ordinary workspace member outside a public channel also gets 404.
    let m4_needle = "public\n            channel an ordinary workspace member does not sit in";
    assert_eq!(
        spec.matches(m4_needle).count(),
        2,
        "both archiveChannel and unarchiveChannel 404 descriptions must include `{m4_needle}`"
    );
}
