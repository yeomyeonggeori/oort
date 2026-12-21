//! #7663 (ADR-0229 R23 · R24 · D3) — DB-free gate, OpenAPI contract,
//! bootstrap lockdown parity, and RLS checklist checks for channel access
//! request cards, approval/decline, and admin notifications.

use std::path::PathBuf;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::{CODE_AGENT_RUN_REQUIRED, CODE_CHANNEL_ACCESS_LAYER_DISABLED};
use momo_auth::{Principal, PrincipalKind};
use momo_server::auth::FullPersonSession;
use momo_server::routes::channel_access_requests::{
    self, ChannelAccessNotificationQuery, CreateChannelAccessRequestBody,
    DecideChannelAccessRequestBody,
};
use momo_server::AppState;
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0009);
const CHANNEL: Uuid = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0002);
const AGENT: Uuid = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0003);
const ACTOR: Uuid = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0004);
const REQUEST: Uuid = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0005);
const RUN: Uuid = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0006);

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
        "channel-access-request-gates-signing-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_channel_access_layer_enabled(enabled)
}

fn principal(kind: PrincipalKind, member_id: Uuid) -> Principal {
    Principal {
        kind,
        member_id,
        workspace_id: WORKSPACE,
        token_id: None,
        scopes: vec![
            momo_auth::SCOPE_AGENT_RUNS_CALLBACK.to_string(),
            momo_auth::SCOPE_MESSAGES_READ.to_string(),
        ],
    }
}

fn full_session(full: bool) -> Option<Extension<FullPersonSession>> {
    full.then_some(Extension(FullPersonSession))
}

#[test]
fn agent_and_dev_tables_allow_only_agent_proposal_and_close_decisions_and_dev_tokens() {
    let create_path =
        format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/agents/{AGENT}/access-requests");
    let get_path = format!("/v1/workspaces/{WORKSPACE}/channel-access-requests/{REQUEST}");
    let decide_path =
        format!("/v1/workspaces/{WORKSPACE}/channel-access-requests/{REQUEST}/decision");
    let notif_path = format!("/v1/workspaces/{WORKSPACE}/channel-access-notifications");

    assert_eq!(
        momo_auth::required_agent_scope("POST", &create_path),
        Some(momo_auth::SCOPE_AGENT_RUNS_CALLBACK)
    );
    for method in ["GET", "PUT", "PATCH", "DELETE"] {
        assert_eq!(momo_auth::required_agent_scope(method, &create_path), None);
    }
    for (method, path) in [
        ("GET", get_path.as_str()),
        ("POST", decide_path.as_str()),
        ("GET", notif_path.as_str()),
    ] {
        assert_eq!(
            momo_auth::required_agent_scope(method, path),
            None,
            "{method} {path} must stay closed to agent bearers"
        );
    }

    for (method, template) in [
        (
            "POST",
            "/v1/workspaces/{ws}/channels/{ch}/agents/{agent}/access-requests",
        ),
        ("GET", "/v1/workspaces/{ws}/channel-access-requests/{request}"),
        (
            "POST",
            "/v1/workspaces/{ws}/channel-access-requests/{request}/decision",
        ),
        ("GET", "/v1/workspaces/{ws}/channel-access-notifications"),
    ] {
        assert_eq!(
            momo_auth::required_dev_scope(method, template),
            None,
            "{method} {template} must stay out of developer token table"
        );
    }
}

#[tokio::test]
async fn access_layer_switch_off_refuses_create_and_decision_before_db() {
    let state = dead_state(false);
    let ws = WORKSPACE.to_string();
    let ch = CHANNEL.to_string();
    let ag = AGENT.to_string();
    let req = REQUEST.to_string();

    let create_err = channel_access_requests::create_access_request(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human, ACTOR)),
        full_session(true),
        Path((ws.clone(), ch, ag)),
        Json(CreateChannelAccessRequestBody {
            requested_tier: "since_approved".to_string(),
            run_id: None,
        }),
    )
    .await
    .expect_err("switch-off create must fail 409 before DB");
    assert_eq!(create_err.status, StatusCode::CONFLICT);
    assert_eq!(create_err.code, Some(CODE_CHANNEL_ACCESS_LAYER_DISABLED));

    let decide_err = channel_access_requests::decide_access_request(
        State(state),
        Extension(principal(PrincipalKind::Human, ACTOR)),
        full_session(true),
        Path((ws, req)),
        Json(DecideChannelAccessRequestBody { approve: true }),
    )
    .await
    .expect_err("switch-off decision must fail 409 before DB");
    assert_eq!(decide_err.status, StatusCode::CONFLICT);
    assert_eq!(decide_err.code, Some(CODE_CHANNEL_ACCESS_LAYER_DISABLED));
}

#[tokio::test]
async fn non_human_or_narrow_sessions_are_refused_on_read_decide_and_notifications() {
    let state = dead_state(true);
    let ws = WORKSPACE.to_string();
    let req = REQUEST.to_string();

    for (kind, full) in [
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, true),
        (PrincipalKind::Agent, false),
        (PrincipalKind::WorkHost, true),
        (PrincipalKind::WorkHost, false),
    ] {
        let get_err = channel_access_requests::get_access_request(
            State(state.clone()),
            Extension(principal(kind, ACTOR)),
            full_session(full),
            Path((ws.clone(), req.clone())),
        )
        .await
        .expect_err("non-human or narrow GET must fail 403");
        assert_eq!(get_err.status, StatusCode::FORBIDDEN);

        let decide_err = channel_access_requests::decide_access_request(
            State(state.clone()),
            Extension(principal(kind, ACTOR)),
            full_session(full),
            Path((ws.clone(), req.clone())),
            Json(DecideChannelAccessRequestBody { approve: true }),
        )
        .await
        .expect_err("non-human or narrow decision must fail 403");
        assert_eq!(decide_err.status, StatusCode::FORBIDDEN);

        let notif_err = channel_access_requests::list_notifications(
            State(state.clone()),
            Extension(principal(kind, ACTOR)),
            full_session(full),
            Path(ws.clone()),
            Query(ChannelAccessNotificationQuery::default()),
        )
        .await
        .expect_err("non-human or narrow notifications must fail 403");
        assert_eq!(notif_err.status, StatusCode::FORBIDDEN);
    }

    // Positive control: full human session passes gates and reaches dead pool (500).
    let ctrl = channel_access_requests::decide_access_request(
        State(state),
        Extension(principal(PrincipalKind::Human, ACTOR)),
        full_session(true),
        Path((ws, req)),
        Json(DecideChannelAccessRequestBody { approve: true }),
    )
    .await
    .expect_err("dead pool yields 500");
    assert_eq!(ctrl.status, StatusCode::INTERNAL_SERVER_ERROR);
}

#[tokio::test]
async fn create_request_enforces_agent_self_binding_run_id_tier_and_workspace_scope() {
    let state = dead_state(true);
    let ws = WORKSPACE.to_string();
    let other_ws = OTHER_WORKSPACE.to_string();
    let ch = CHANNEL.to_string();
    let ag = AGENT.to_string();

    // Foreign workspace -> 403 before DB.
    let foreign = channel_access_requests::create_access_request(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human, ACTOR)),
        full_session(true),
        Path((other_ws, ch.clone(), ag.clone())),
        Json(CreateChannelAccessRequestBody {
            requested_tier: "since_approved".to_string(),
            run_id: None,
        }),
    )
    .await
    .expect_err("foreign workspace must fail 403");
    assert_eq!(foreign.status, StatusCode::FORBIDDEN);

    // Tier ① (mention_thread) cannot be requested -> 400.
    let bad_tier = channel_access_requests::create_access_request(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human, ACTOR)),
        full_session(true),
        Path((ws.clone(), ch.clone(), ag.clone())),
        Json(CreateChannelAccessRequestBody {
            requested_tier: "mention_thread".to_string(),
            run_id: None,
        }),
    )
    .await
    .expect_err("mention_thread must fail 400");
    assert_eq!(bad_tier.status, StatusCode::BAD_REQUEST);

    // Human sending runId -> 400.
    let human_run = channel_access_requests::create_access_request(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human, ACTOR)),
        full_session(true),
        Path((ws.clone(), ch.clone(), ag.clone())),
        Json(CreateChannelAccessRequestBody {
            requested_tier: "since_approved".to_string(),
            run_id: Some(RUN),
        }),
    )
    .await
    .expect_err("human with runId must fail 400");
    assert_eq!(human_run.status, StatusCode::BAD_REQUEST);

    // Agent proposing for a DIFFERENT agent -> 403.
    let wrong_agent = channel_access_requests::create_access_request(
        State(state.clone()),
        Extension(principal(PrincipalKind::Agent, ACTOR)),
        None,
        Path((ws.clone(), ch.clone(), ag.clone())),
        Json(CreateChannelAccessRequestBody {
            requested_tier: "since_approved".to_string(),
            run_id: Some(RUN),
        }),
    )
    .await
    .expect_err("agent proposing for another agent must fail 403");
    assert_eq!(wrong_agent.status, StatusCode::FORBIDDEN);

    // Agent proposing for itself WITHOUT runId -> 400 agent_run_required.
    let missing_run = channel_access_requests::create_access_request(
        State(state.clone()),
        Extension(principal(PrincipalKind::Agent, AGENT)),
        None,
        Path((ws.clone(), ch.clone(), ag.clone())),
        Json(CreateChannelAccessRequestBody {
            requested_tier: "since_approved".to_string(),
            run_id: None,
        }),
    )
    .await
    .expect_err("agent without runId must fail 400");
    assert_eq!(missing_run.status, StatusCode::BAD_REQUEST);
    assert_eq!(missing_run.code, Some(CODE_AGENT_RUN_REQUIRED));

    // Positive control: agent proposing for itself WITH runId reaches dead pool (500).
    let ctrl_agent = channel_access_requests::create_access_request(
        State(state),
        Extension(principal(PrincipalKind::Agent, AGENT)),
        None,
        Path((ws, ch, ag)),
        Json(CreateChannelAccessRequestBody {
            requested_tier: "history".to_string(),
            run_id: Some(RUN),
        }),
    )
    .await
    .expect_err("dead pool yields 500");
    assert_eq!(ctrl_agent.status, StatusCode::INTERNAL_SERVER_ERROR);
}

#[test]
fn lockdown_block_matches_across_bootstrap_files_and_verify_rls_lists_new_tables() {
    let root = repo_root();
    let begin = "-- BEGIN agent-channel-access-request-lockdown";
    let end = "-- END agent-channel-access-request-lockdown";

    let extract = |rel: &str| -> String {
        let text = std::fs::read_to_string(root.join(rel))
            .unwrap_or_else(|e| panic!("read {rel}: {e}"));
        let start = text
            .find(begin)
            .unwrap_or_else(|| panic!("{rel} missing {begin}"));
        let finish = text[start..]
            .find(end)
            .unwrap_or_else(|| panic!("{rel} missing {end}"));
        let all_tables = text
            .rfind("ON ALL TABLES IN SCHEMA public")
            .unwrap_or_else(|| panic!("{rel} missing ALL TABLES grant"));
        assert!(
            start > all_tables,
            "{rel}: agent-channel-access-request-lockdown must appear after ALL TABLES grants"
        );
        text[start..start + finish + end.len()].to_string()
    };

    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let runtime = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    let dev_in = extract("infra/rust/sql/roles/dev/bootstrap.sql.in");
    let runtime_in = extract("infra/rust/sql/roles/runtime/bootstrap.sql.in");

    assert_eq!(dev, runtime);
    assert_eq!(dev, dev_in);
    assert_eq!(dev, runtime_in);
    assert!(dev.contains("agent_channel_access_request"));
    assert!(dev.contains("agent_channel_access_notification"));

    let verify_rls =
        std::fs::read_to_string(root.join("scripts/verify_rls.sh")).expect("read verify_rls.sh");
    assert!(
        verify_rls.contains("'agent_channel_access_request'")
            && verify_rls.contains("'agent_channel_access_notification'"),
        "scripts/verify_rls.sh must include both new tenant tables"
    );
}

#[test]
fn openapi_spec_declares_channel_access_request_routes_and_schemas() {
    let spec = std::fs::read_to_string(repo_root().join("docs/api/openapi.yaml"))
        .expect("read openapi.yaml");
    for needle in [
        "/v1/workspaces/{workspaceId}/channels/{channelId}/agents/{agentId}/access-requests:",
        "/v1/workspaces/{workspaceId}/channel-access-requests/{requestId}:",
        "/v1/workspaces/{workspaceId}/channel-access-requests/{requestId}/decision:",
        "/v1/workspaces/{workspaceId}/channel-access-notifications:",
        "operationId: createChannelAgentAccessRequest",
        "operationId: getChannelAccessRequest",
        "operationId: decideChannelAccessRequest",
        "operationId: listChannelAccessNotifications",
        "CreateChannelAccessRequestBody:",
        "DecideChannelAccessRequestBody:",
        "ChannelAccessRequest:",
        "ChannelAccessGrantSummary:",
        "ChannelAccessNotification:",
        "ChannelAccessNotificationListResponse:",
    ] {
        assert!(
            spec.contains(needle),
            "docs/api/openapi.yaml missing expected fragment: {needle}"
        );
    }
}
