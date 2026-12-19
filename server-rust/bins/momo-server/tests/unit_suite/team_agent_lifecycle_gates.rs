//! #7658 (ADR-0229 D1-8 · R17 · R18 · D3) — DB-free gate, OpenAPI, and role-lockdown
//! checks for team-agent rest, wake, archive, and restore routes.
//!
//! Runs in plain `cargo test -p momo-server --test unit_suite` without PostgreSQL:
//!   * Agent bearer and developer token allow-lists exclude all four routes.
//!   * `AppState::new` starts with `team_agent_archive_enabled == false`, and `/archive`
//!     and `/restore` answer 404 before touching the database.
//!   * `parse_team_agent_archive_enabled` opens only on exact `"true"` (trimmed).
//!   * Non-human principals, humans without `FullPersonSession`, foreign workspaces,
//!     and malformed agent IDs are refused before touching the database.
//!   * Positive control: a valid full human session reaches the dead pool (500).
//!   * `docs/api/openapi.yaml` declares all four routes and `TeamAgentLifecycleStatus`.
//!   * `team-agent-lifecycle-lockdown` block is byte-identical across both bootstrap role files.

use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Extension;
use momo_auth::{Principal, PrincipalKind};
use momo_server::auth::FullPersonSession;
use momo_server::config::parse_team_agent_archive_enabled;
use momo_server::{routes, AppState};
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x7658_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x7658_0000_0000_4000_8000_0000_0000_0009);
const AGENT: Uuid = Uuid::from_u128(0x7658_0000_0000_4000_8000_0000_0000_0002);
const MEMBER: Uuid = Uuid::from_u128(0x7658_0000_0000_4000_8000_0000_0000_0003);

fn dead_state(archive_enabled: bool) -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("lazy pool");
    AppState::new(
        pool,
        "team-agent-lifecycle-gates-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_team_agent_archive_enabled(archive_enabled)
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
fn agent_and_dev_tables_exclude_team_agent_lifecycle_routes() {
    for suffix in ["rest", "wake", "archive", "restore"] {
        let path = format!("/v1/workspaces/{WORKSPACE}/agents/{AGENT}/{suffix}");
        let template = format!("/v1/workspaces/{{ws}}/agents/{{agent}}/{suffix}");
        for method in ["GET", "PUT", "POST", "DELETE", "PATCH"] {
            assert_eq!(
                momo_auth::required_agent_scope(method, &path),
                None,
                "{method} {path} must stay out of agent allowlist"
            );
            assert_eq!(
                momo_auth::required_dev_scope(method, &template),
                None,
                "{method} {template} must stay out of dev allowlist"
            );
        }
    }
    // Positive controls so a broken matcher cannot make None vacuous.
    assert_eq!(
        momo_auth::required_agent_scope(
            "POST",
            &format!("/v1/workspaces/{WORKSPACE}/channels/{AGENT}/messages")
        ),
        Some(momo_auth::SCOPE_MESSAGES_WRITE)
    );
    assert!(momo_auth::required_dev_scope("GET", "/v1/workspaces/{ws}/channels").is_some());
}

#[test]
fn team_agent_archive_switch_parser_defaults_off_and_accepts_only_exact_true() {
    assert!(!parse_team_agent_archive_enabled(None));
    for off in ["", " ", "false", "0", "1", "yes", "TRUE", "True", "true1"] {
        assert!(
            !parse_team_agent_archive_enabled(Some(off)),
            "value {off:?} must keep team agent archive off"
        );
    }
    assert!(parse_team_agent_archive_enabled(Some("true")));
    assert!(parse_team_agent_archive_enabled(Some(" true ")));
}

#[tokio::test]
async fn default_state_keeps_archive_switch_off_and_answers_404_before_db() {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("lazy pool");
    let default_state = AppState::new(
        pool,
        "team-agent-default-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    );
    assert!(
        !default_state.team_agent_archive_enabled,
        "ADR-0229 D3: team agent archive switch must default to off"
    );

    let ws = WORKSPACE.to_string();
    let ag = AGENT.to_string();
    let arch_err = routes::team_agent_lifecycle::archive(
        State(default_state.clone()),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws.clone(), ag.clone())),
    )
    .await
    .expect_err("archive must answer 404 when switch is off");
    assert_eq!(arch_err.status, StatusCode::NOT_FOUND);

    let restore_err = routes::team_agent_lifecycle::restore(
        State(default_state),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws, ag)),
    )
    .await
    .expect_err("restore must answer 404 when switch is off");
    assert_eq!(restore_err.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn non_human_narrow_session_foreign_workspace_and_bad_uuid_fail_before_db() {
    let state = dead_state(true);
    let ws = WORKSPACE.to_string();
    let other_ws = OTHER_WORKSPACE.to_string();
    let ag = AGENT.to_string();

    for (label, p, full, path_ws, path_ag, expected) in [
        (
            "agent principal",
            principal(PrincipalKind::Agent),
            full_session(true),
            ws.as_str(),
            ag.as_str(),
            StatusCode::FORBIDDEN,
        ),
        (
            "work host principal",
            principal(PrincipalKind::WorkHost),
            full_session(true),
            ws.as_str(),
            ag.as_str(),
            StatusCode::FORBIDDEN,
        ),
        (
            "human without FullPersonSession",
            principal(PrincipalKind::Human),
            full_session(false),
            ws.as_str(),
            ag.as_str(),
            StatusCode::FORBIDDEN,
        ),
        (
            "foreign workspace",
            principal(PrincipalKind::Human),
            full_session(true),
            other_ws.as_str(),
            ag.as_str(),
            StatusCode::FORBIDDEN,
        ),
        (
            "invalid agent uuid",
            principal(PrincipalKind::Human),
            full_session(true),
            ws.as_str(),
            "not-a-uuid",
            StatusCode::BAD_REQUEST,
        ),
    ] {
        for (route_name, res) in [
            (
                "rest",
                routes::team_agent_lifecycle::rest(
                    State(state.clone()),
                    Extension(p.clone()),
                    full,
                    Path((path_ws.to_string(), path_ag.to_string())),
                )
                .await,
            ),
            (
                "wake",
                routes::team_agent_lifecycle::wake(
                    State(state.clone()),
                    Extension(p.clone()),
                    full,
                    Path((path_ws.to_string(), path_ag.to_string())),
                )
                .await,
            ),
            (
                "archive",
                routes::team_agent_lifecycle::archive(
                    State(state.clone()),
                    Extension(p.clone()),
                    full,
                    Path((path_ws.to_string(), path_ag.to_string())),
                )
                .await,
            ),
            (
                "restore",
                routes::team_agent_lifecycle::restore(
                    State(state.clone()),
                    Extension(p.clone()),
                    full,
                    Path((path_ws.to_string(), path_ag.to_string())),
                )
                .await,
            ),
        ] {
            let err = res.expect_err(&format!("{route_name} must reject {label}"));
            assert_eq!(
                err.status, expected,
                "{route_name} status mismatch for {label}"
            );
        }
    }

    // Positive control: valid full human session reaches the dead pool -> 500.
    let err = routes::team_agent_lifecycle::archive(
        State(state),
        Extension(principal(PrincipalKind::Human)),
        full_session(true),
        Path((ws, ag)),
    )
    .await
    .expect_err("dead pool fails after passing gates");
    assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
}

#[test]
fn openapi_declares_all_four_team_agent_lifecycle_routes_and_statuses() {
    let spec = include_str!("../../../../../docs/api/openapi.yaml");
    for needle in [
        "/v1/workspaces/{workspaceId}/agents/{agentId}/rest:",
        "operationId: restTeamAgent",
        "/v1/workspaces/{workspaceId}/agents/{agentId}/wake:",
        "operationId: wakeTeamAgent",
        "/v1/workspaces/{workspaceId}/agents/{agentId}/archive:",
        "operationId: archiveTeamAgent",
        "/v1/workspaces/{workspaceId}/agents/{agentId}/restore:",
        "operationId: restoreTeamAgent",
        "TeamAgentLifecycleStatus:",
        "enum: [active, resting, archived]",
        "TeamAgentLifecycleResponse:",
    ] {
        assert!(
            spec.contains(needle),
            "docs/api/openapi.yaml missing expected #7658 entry `{needle}`"
        );
    }
}

#[test]
fn team_agent_lifecycle_lockdown_block_matches_across_bootstrap_files() {
    let migration = include_str!("../../../../../server/Migrations/270_team_agent_lifecycle.sql");
    let roles = include_str!("../../../../../infra/rust/sql/bootstrap_roles.sql");
    let runtime = include_str!("../../../../../infra/rust/sql/bootstrap_runtime_roles.sql");
    let extract = |src: &str, name: &str| -> String {
        let start = src
            .find("-- BEGIN team-agent-lifecycle-lockdown")
            .unwrap_or_else(|| panic!("{name} missing BEGIN team-agent-lifecycle-lockdown"));
        let end = src[start..]
            .find("-- END team-agent-lifecycle-lockdown")
            .unwrap_or_else(|| panic!("{name} missing END team-agent-lifecycle-lockdown"));
        src[start..start + end + "-- END team-agent-lifecycle-lockdown".len()].to_string()
    };
    let m = extract(migration, "270_team_agent_lifecycle.sql");
    let a = extract(roles, "bootstrap_roles.sql");
    let b = extract(runtime, "bootstrap_runtime_roles.sql");
    assert_eq!(m, a, "migration vs bootstrap_roles.sql block drifted");
    assert_eq!(a, b, "team-agent-lifecycle-lockdown block drifted");
    assert!(a.contains("REVOKE ALL ON TABLE public.%I FROM PUBLIC"));
    assert!(a.contains("WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']"));
    assert!(a.contains(
        "WHEN r IN ('momo_worker', 'momo_relay', 'momo_helper_read') THEN ARRAY['SELECT']"
    ));
}
