//! #8164 (ADR-0201 증보 2026-12-22 KX) — DB-free gates of `POST …/default-identity`: the agent and
//! developer-token tables do not name it, a caller without a person's full app session is refused
//! before the database, and the contract file declares it.

use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Extension;
use momo_auth::{Principal, PrincipalKind};
use momo_server::auth::FullPersonSession;
use momo_server::{routes, AppState};
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x8164_0000_0000_4000_8000_0000_0000_0001);
const OTHER: Uuid = Uuid::from_u128(0x8164_0000_0000_4000_8000_0000_0000_0009);

fn principal(kind: PrincipalKind) -> Principal {
    Principal {
        kind,
        member_id: Uuid::from_u128(0x8164_0000_0000_4000_8000_0000_0000_0002),
        workspace_id: WORKSPACE,
        token_id: None,
        scopes: vec!["messages:write".to_string()],
    }
}

#[test]
fn agent_and_dev_tables_do_not_name_the_route() {
    for method in ["GET", "PUT", "POST", "DELETE", "PATCH"] {
        assert_eq!(
            momo_auth::required_agent_scope(
                method,
                &format!("/v1/workspaces/{WORKSPACE}/default-identity")
            ),
            None,
            "{method}"
        );
        assert_eq!(
            momo_auth::required_dev_scope(method, "/v1/workspaces/{ws}/default-identity"),
            None,
            "{method}"
        );
    }
    // Positive control: the matcher does answer for a route on the table.
    assert!(momo_auth::required_dev_scope("GET", "/v1/workspaces/{ws}/channels").is_some());
}

#[tokio::test]
async fn anyone_but_a_person_on_their_app_session_is_refused_before_the_database() {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("lazy pool");
    let state = AppState::new(
        pool,
        "default-identity-gates-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    );
    for (label, kind, full, workspace, expected) in [
        ("agent", PrincipalKind::Agent, true, WORKSPACE, StatusCode::FORBIDDEN),
        ("work host", PrincipalKind::WorkHost, true, WORKSPACE, StatusCode::FORBIDDEN),
        (
            "a person's narrower token",
            PrincipalKind::Human,
            false,
            WORKSPACE,
            StatusCode::FORBIDDEN,
        ),
        ("another workspace", PrincipalKind::Human, true, OTHER, StatusCode::FORBIDDEN),
        // Positive control: past every gate, the dead pool answers.
        (
            "a person",
            PrincipalKind::Human,
            true,
            WORKSPACE,
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    ] {
        let error = routes::default_identity::seat(
            State(state.clone()),
            Extension(principal(kind)),
            full.then_some(Extension(FullPersonSession)),
            Path(workspace.to_string()),
            None,
        )
        .await
        .expect_err(label);
        assert_eq!(error.status, expected, "{label}");
    }
}

#[test]
fn the_contract_declares_the_route_and_every_code() {
    let spec = include_str!("../../../../../docs/api/openapi.yaml");
    for needle in [
        "/v1/workspaces/{workspaceId}/default-identity:",
        "operationId: seatDefaultIdentity",
        "SeatDefaultIdentityRequest:",
        "SeatDefaultIdentityResponse:",
        "enum: [seated, adopted, returned, already_seated]",
        "enum: [ready, missing, unknown]",
        routes::default_identity::CODE_STOPPED,
        routes::default_identity::CODE_REMOVED,
        routes::default_identity::CODE_SUSPENDED,
        routes::default_identity::CODE_BANNED,
        routes::default_identity::CODE_HANDLE_TAKEN,
    ] {
        assert!(spec.contains(needle), "openapi.yaml lacks `{needle}`");
    }
}
