//! #6646 (ADR-0229 D1-5 · D3 · R24 · R25~R27 · R30 · R31) — DB-free gate,
//! OpenAPI contract, bootstrap lockdown sync, and RLS checklist checks for
//! three-tier channel read grants.
//!
//! Runs in plain `cargo test` without PostgreSQL or sockets:
//!   * Agent bearer (`required_agent_scope`) and developer token
//!     (`required_dev_scope`) route tables exclude both `GET` and `PATCH` on
//!     `/v1/workspaces/{ws}/channels/{ch}/agents/{agent}/read-grant`.
//!   * `AppState::new` starts with `channel_access_layer_enabled == false`,
//!     refusing `POST .../channels/{ch}/members` with `readTier` as 409
//!     `channel_access_layer_disabled` before DB access while letting legacy
//!     membership-only adds (no `readTier`) reach the dead pool (500 control).
//!   * Non-human principals (agent, work host) and narrow human sessions
//!     without `FullPersonSession` are refused 403 before DB access on `GET`,
//!     `PATCH`, and direct-add `readTier`, with a full-session positive control
//!     reaching the dead pool (500).
//!   * Malformed UUIDs and unknown `readTier`/`tier` tokens fail 400 before DB.
//!   * Both bootstrap role SQL files hold byte-identical
//!     `agent-channel-read-grant-lockdown` blocks placed after `ALL TABLES`
//!     grants, and `scripts/verify_rls.sh` lists both new tenant tables.
//!   * `docs/api/openapi.yaml` documents the routes and schemas.

use std::path::PathBuf;
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::CODE_CHANNEL_ACCESS_LAYER_DISABLED;
use momo_auth::{Principal, PrincipalKind};
use momo_server::auth::FullPersonSession;
use momo_server::dto::{AddChannelMemberRequest, DowngradeChannelReadGrantRequest};
use momo_server::{routes, AppState};
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0009);
const CHANNEL: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0002);
const AGENT: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0003);
const ACTOR: Uuid = Uuid::from_u128(0x6646_0000_0000_4000_8000_0000_0000_0004);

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

fn dead_state(enabled: bool) -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials");
    AppState::new(
        pool,
        "channel-read-grant-gates-signing-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_channel_access_layer_enabled(enabled)
}

fn principal(kind: PrincipalKind) -> Principal {
    Principal {
        kind,
        member_id: ACTOR,
        workspace_id: WORKSPACE,
        token_id: None,
        scopes: vec!["messages:write".to_string(), "messages:read".to_string()],
    }
}

fn full_session(full: bool) -> Option<Extension<FullPersonSession>> {
    full.then_some(Extension(FullPersonSession))
}

#[test]
fn agent_and_dev_tables_exclude_channel_read_grant_routes() {
    let path = format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/agents/{AGENT}/read-grant");
    let template = "/v1/workspaces/{ws}/channels/{ch}/agents/{agent}/read-grant";
    for method in ["GET", "PUT", "POST", "DELETE", "PATCH"] {
        assert_eq!(
            momo_auth::required_agent_scope(method, &path),
            None,
            "{method} {path} must stay out of the agent allowlist"
        );
        assert_eq!(
            momo_auth::required_dev_scope(method, template),
            None,
            "{method} {template} must stay out of the developer token allowlist"
        );
    }
    // Positive controls so a broken matcher cannot make the None assertions vacuous.
    assert_eq!(
        momo_auth::required_agent_scope(
            "GET",
            &format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/messages")
        ),
        Some(momo_auth::SCOPE_MESSAGES_READ)
    );
    assert!(
        momo_auth::required_dev_scope("GET", "/v1/workspaces/{ws}/channels").is_some(),
        "control: GET channels remains on the developer token table"
    );
}

#[tokio::test]
async fn default_state_keeps_channel_access_layer_switch_off_and_refuses_direct_add_read_tier_before_db(
) {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("lazy pool");
    let default_state = AppState::new(
        pool,
        "channel-read-grant-default-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    );
    assert!(
        !default_state.channel_access_layer_enabled,
        "ADR-0229 D3: channel access layer switch must default to off"
    );

    let ws = WORKSPACE.to_string();
    let ch = CHANNEL.to_string();

    // Direct add with readTier while switch is off -> 409 channel_access_layer_disabled before DB.
    let err = routes::channels::add_member(
        State(default_state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws.clone(), ch.clone())),
        Json(AddChannelMemberRequest {
            member_id: AGENT,
            role: None,
            read_tier: Some("since_approved".to_string()),
        }),
    )
    .await
    .expect_err("switch-off direct add with readTier must fail 409 before DB");
    assert_eq!(err.status, StatusCode::CONFLICT);
    assert_eq!(err.code, Some(CODE_CHANNEL_ACCESS_LAYER_DISABLED));

    // Positive control: legacy membership-only add (no readTier) still reaches the dead pool (500).
    let legacy_err = routes::channels::add_member(
        State(default_state),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws, ch)),
        Json(AddChannelMemberRequest {
            member_id: AGENT,
            role: None,
            read_tier: None,
        }),
    )
    .await
    .expect_err("dead pool yields 500");
    assert_eq!(
        legacy_err.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "legacy add_member without readTier must not be blocked by the off switch"
    );
}

#[tokio::test]
async fn non_human_or_narrow_human_sessions_are_refused_403_before_db() {
    let state = dead_state(true);
    let ws = WORKSPACE.to_string();
    let ch = CHANNEL.to_string();
    let ag = AGENT.to_string();

    for (kind, full) in [
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, true),
        (PrincipalKind::Agent, false),
        (PrincipalKind::WorkHost, true),
        (PrincipalKind::WorkHost, false),
    ] {
        let get_err = routes::channels::get_agent_read_grant(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path((ws.clone(), ch.clone(), ag.clone())),
        )
        .await
        .expect_err("non-human or narrow session GET read-grant must fail 403");
        assert_eq!(
            get_err.status,
            StatusCode::FORBIDDEN,
            "GET read-grant kind={kind:?} full={full}"
        );

        let patch_err = routes::channels::downgrade_agent_read_grant(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path((ws.clone(), ch.clone(), ag.clone())),
            Json(DowngradeChannelReadGrantRequest {
                tier: "mention_thread".to_string(),
            }),
        )
        .await
        .expect_err("non-human or narrow session PATCH read-grant must fail 403");
        assert_eq!(
            patch_err.status,
            StatusCode::FORBIDDEN,
            "PATCH read-grant kind={kind:?} full={full}"
        );

        let delete_err = routes::channels::revoke_agent_read_grant(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path((ws.clone(), ch.clone(), ag.clone())),
        )
        .await
        .expect_err("non-human or narrow session DELETE read-grant must fail 403");
        assert_eq!(
            delete_err.status,
            StatusCode::FORBIDDEN,
            "DELETE read-grant kind={kind:?} full={full}"
        );

        let add_err = routes::channels::add_member(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path((ws.clone(), ch.clone())),
            Json(AddChannelMemberRequest {
                member_id: AGENT,
                role: None,
                read_tier: Some("since_approved".to_string()),
            }),
        )
        .await
        .expect_err("non-human or narrow session add_member with readTier must fail 403");
        assert_eq!(
            add_err.status,
            StatusCode::FORBIDDEN,
            "POST members(readTier) kind={kind:?} full={full}"
        );
    }

    // Positive control: valid full human session passes the handler gates and hits the dead pool (500).
    let ctrl_patch = routes::channels::downgrade_agent_read_grant(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws.clone(), ch.clone(), ag.clone())),
        Json(DowngradeChannelReadGrantRequest {
            tier: "since_approved".to_string(),
        }),
    )
    .await
    .expect_err("dead pool yields 500");
    assert_eq!(ctrl_patch.status, StatusCode::INTERNAL_SERVER_ERROR);

    let ctrl_delete = routes::channels::revoke_agent_read_grant(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws.clone(), ch.clone(), ag.clone())),
    )
    .await
    .expect_err("dead pool yields 500");
    assert_eq!(ctrl_delete.status, StatusCode::INTERNAL_SERVER_ERROR);

    let ctrl_add = routes::channels::add_member(
        State(state),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws, ch)),
        Json(AddChannelMemberRequest {
            member_id: AGENT,
            role: None,
            read_tier: Some("since_approved".to_string()),
        }),
    )
    .await
    .expect_err("dead pool yields 500");
    assert_eq!(ctrl_add.status, StatusCode::INTERNAL_SERVER_ERROR);
}

#[tokio::test]
async fn foreign_workspace_bad_ids_and_unknown_tier_fail_before_db() {
    let state = dead_state(true);
    let ws = WORKSPACE.to_string();
    let other_ws = OTHER_WORKSPACE.to_string();
    let ch = CHANNEL.to_string();
    let ag = AGENT.to_string();

    let foreign = routes::channels::downgrade_agent_read_grant(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((other_ws, ch.clone(), ag.clone())),
        Json(DowngradeChannelReadGrantRequest {
            tier: "since_approved".to_string(),
        }),
    )
    .await
    .expect_err("foreign workspace must fail 403");
    assert_eq!(foreign.status, StatusCode::FORBIDDEN);

    let foreign_delete = routes::channels::revoke_agent_read_grant(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((OTHER_WORKSPACE.to_string(), ch.clone(), ag.clone())),
    )
    .await
    .expect_err("foreign workspace DELETE read-grant must fail 403");
    assert_eq!(foreign_delete.status, StatusCode::FORBIDDEN);

    let bad_tier = routes::channels::downgrade_agent_read_grant(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws.clone(), ch.clone(), ag.clone())),
        Json(DowngradeChannelReadGrantRequest {
            tier: "all_files".to_string(),
        }),
    )
    .await
    .expect_err("unknown tier must fail 400");
    assert_eq!(bad_tier.status, StatusCode::BAD_REQUEST);

    let bad_add_tier = routes::channels::add_member(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws.clone(), ch)),
        Json(AddChannelMemberRequest {
            member_id: AGENT,
            role: None,
            read_tier: Some("tier_4".to_string()),
        }),
    )
    .await
    .expect_err("unknown readTier on add_member must fail 400");
    assert_eq!(bad_add_tier.status, StatusCode::BAD_REQUEST);

    let bad_agent = routes::channels::get_agent_read_grant(
        State(state),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws, CHANNEL.to_string(), "not-a-uuid".to_string())),
    )
    .await
    .expect_err("malformed agent id must fail 400");
    assert_eq!(bad_agent.status, StatusCode::BAD_REQUEST);
}

#[test]
fn lockdown_block_matches_across_both_bootstrap_role_files_and_verify_rls_lists_new_tables() {
    let root = repo_root();
    let roles = std::fs::read_to_string(root.join("infra/rust/sql/bootstrap_roles.sql"))
        .expect("read bootstrap_roles.sql");
    let runtime = std::fs::read_to_string(root.join("infra/rust/sql/bootstrap_runtime_roles.sql"))
        .expect("read bootstrap_runtime_roles.sql");

    let begin = "-- BEGIN agent-channel-read-grant-lockdown";
    let end = "-- END agent-channel-read-grant-lockdown";

    let extract = |text: &str, name: &str| -> String {
        let start = text
            .find(begin)
            .unwrap_or_else(|| panic!("{name} missing {begin}"));
        let finish = text[start..]
            .find(end)
            .unwrap_or_else(|| panic!("{name} missing {end}"));
        // Must sit after the broad ALL TABLES grant so the REVOKE/GRANT wins.
        let all_tables = text
            .rfind("ON ALL TABLES IN SCHEMA public")
            .unwrap_or_else(|| panic!("{name} missing ALL TABLES grant"));
        assert!(
            start > all_tables,
            "{name}: agent-channel-read-grant-lockdown must appear after ALL TABLES grants"
        );
        text[start..start + finish + end.len()].to_string()
    };

    let block_roles = extract(&roles, "bootstrap_roles.sql");
    let block_runtime = extract(&runtime, "bootstrap_runtime_roles.sql");
    assert_eq!(
        block_roles, block_runtime,
        "agent-channel-read-grant-lockdown must be byte-identical across bootstrap_roles.sql and bootstrap_runtime_roles.sql"
    );
    assert!(block_roles.contains("agent_channel_read_grant"));
    assert!(block_roles.contains("agent_channel_read_migration"));
    assert!(block_roles.contains("public.backfill_workspace_agent_channel_read_grants(uuid)"));

    let verify_rls =
        std::fs::read_to_string(root.join("scripts/verify_rls.sh")).expect("read verify_rls.sh");
    assert!(
        verify_rls.contains("'agent_channel_read_grant'")
            && verify_rls.contains("'agent_channel_read_migration'"),
        "scripts/verify_rls.sh must include both new tenant tables in its RLS/FORCE checklist"
    );
}

#[test]
fn openapi_spec_declares_channel_read_grant_routes_and_schemas() {
    let spec = std::fs::read_to_string(repo_root().join("docs/api/openapi.yaml"))
        .expect("read openapi.yaml");
    for needle in [
        "/v1/workspaces/{workspaceId}/channels/{channelId}/agents/{agentId}/read-grant:",
        "operationId: getChannelAgentReadGrant",
        "operationId: downgradeChannelAgentReadGrant",
        "operationId: revokeChannelAgentReadGrant",
        "ChannelReadTier:",
        "ChannelReadGrant:",
        "ChannelReadGrantResponse:",
        "DowngradeChannelReadGrantRequest:",
        "DowngradeChannelReadGrantResponse:",
        "RevokeChannelReadGrantResponse:",
        "reconfirm_90d",
        "readTier:",
        "readGrant:",
    ] {
        assert!(
            spec.contains(needle),
            "docs/api/openapi.yaml missing expected fragment: {needle}"
        );
    }
}
