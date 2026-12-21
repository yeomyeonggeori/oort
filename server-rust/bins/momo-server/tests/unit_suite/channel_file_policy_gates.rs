//! #7679 (ADR-0231 D2 · D4 · D5 · D7) — DB-free gate, lockdown-parity, and OpenAPI contract tests
//! for `GET` and `PATCH /v1/workspaces/{ws}/channels/{ch}/file-policy`.

use std::path::PathBuf;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Extension;
use momo_auth::{Principal, PrincipalKind};
use momo_server::auth::FullPersonSession;
use momo_server::routes::file_collections::{
    get_channel_file_policy, patch_channel_file_policy, CODE_CHANNEL_ARCHIVED,
    CODE_CONFIDENTIAL_TRANSITION_NOT_AVAILABLE, CODE_FILE_COLLECTIONS_DISABLED,
    CODE_INVALID_ORGANIZER_AGENT, CODE_POLICY_REVISION_CONFLICT,
};
use momo_server::AppState;
use serde_json::json;
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x7679_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x7679_0000_0000_4000_8000_0000_0000_0009);
const CHANNEL: Uuid = Uuid::from_u128(0x7679_0000_0000_4000_8000_0000_0000_0002);
const MEMBER: Uuid = Uuid::from_u128(0x7679_0000_0000_4000_8000_0000_0000_0003);

fn dead_state() -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("lazy pool never dials");
    AppState::new(
        pool,
        "channel-file-policy-gates-jwt".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
}

fn principal(kind: PrincipalKind) -> Principal {
    Principal {
        kind,
        member_id: MEMBER,
        workspace_id: WORKSPACE,
        token_id: None,
        scopes: vec!["messages:read".to_string(), "messages:write".to_string()],
    }
}

fn full_session(full: bool) -> Option<Extension<FullPersonSession>> {
    full.then_some(Extension(FullPersonSession))
}

#[test]
fn agent_and_dev_tables_exclude_channel_file_policy_routes() {
    let path = format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/file-policy");
    let template = "/v1/workspaces/{ws}/channels/{ch}/file-policy";
    for method in ["GET", "PATCH", "PUT", "POST", "DELETE", "HEAD"] {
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
            "POST",
            &format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/messages")
        ),
        Some(momo_auth::SCOPE_MESSAGES_WRITE),
    );
    assert!(momo_auth::required_dev_scope("GET", "/v1/workspaces/{ws}/channels").is_some());
}

#[tokio::test]
async fn non_human_or_narrow_human_sessions_refused_403_before_db() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let ch = CHANNEL.to_string();
    let valid_patch =
        Bytes::from(json!({ "expectedRevision": 0, "organizeMode": "off" }).to_string());

    for (kind, full) in [
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, true),
        (PrincipalKind::Agent, false),
        (PrincipalKind::WorkHost, true),
        (PrincipalKind::WorkHost, false),
    ] {
        let g = get_channel_file_policy(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path((ws.clone(), ch.clone())),
        )
        .await
        .expect_err("non-human or narrow session GET must be refused");
        assert_eq!(g.status, StatusCode::FORBIDDEN);

        let p = patch_channel_file_policy(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path((ws.clone(), ch.clone())),
            valid_patch.clone(),
        )
        .await
        .expect_err("non-human or narrow session PATCH must be refused");
        assert_eq!(p.status, StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn foreign_workspace_bad_ids_and_invalid_patch_bodies_fail_before_db() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let other_ws = OTHER_WORKSPACE.to_string();
    let ch = CHANNEL.to_string();
    let ok_patch = Bytes::from(json!({ "expectedRevision": 0, "organizeMode": "off" }).to_string());

    // Foreign workspace -> 403 before DB.
    assert_eq!(
        get_channel_file_policy(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((other_ws.clone(), ch.clone())),
        )
        .await
        .unwrap_err()
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        patch_channel_file_policy(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((other_ws, ch.clone())),
            ok_patch.clone(),
        )
        .await
        .unwrap_err()
        .status,
        StatusCode::FORBIDDEN
    );

    // Invalid patch payloads -> 400 before DB.
    for bad_body in [
        "{not json".to_string(),
        json!({ "expectedRevision": 0 }).to_string(),
        json!({ "expectedRevision": -1, "organizeMode": "off" }).to_string(),
        json!({ "expectedRevision": 0, "organizeMode": "off", "extra": true }).to_string(),
        json!({ "expectedRevision": 0, "exportScope": "public_internet" }).to_string(),
        json!({ "expectedRevision": 0, "contentReadCeiling": "everything" }).to_string(),
        json!({ "expectedRevision": 0, "organizeMode": "magic" }).to_string(),
        json!({ "expectedRevision": 0, "organizerAgentMemberId": "not-a-uuid" }).to_string(),
    ] {
        let err = patch_channel_file_policy(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), ch.clone())),
            Bytes::from(bad_body.clone()),
        )
        .await
        .unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST, "body={bad_body}");
    }

    // Positive controls: valid full human requests reach the dead pool and return 500.
    assert_eq!(
        get_channel_file_policy(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), ch.clone())),
        )
        .await
        .unwrap_err()
        .status,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(
        patch_channel_file_policy(
            State(state),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws, ch)),
            ok_patch,
        )
        .await
        .unwrap_err()
        .status,
        StatusCode::INTERNAL_SERVER_ERROR
    );
}

#[test]
fn channel_file_policy_lockdown_and_openapi_stay_in_lockstep() {
    let root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let begin = "-- BEGIN channel-file-policy-lockdown";
    let end = "-- END channel-file-policy-lockdown";

    let extract = |rel: &str| -> String {
        let text = std::fs::read_to_string(root.join(rel)).unwrap();
        assert_eq!(text.matches(begin).count(), 1, "{rel}: begin count");
        assert_eq!(text.matches(end).count(), 1, "{rel}: end count");
        let start = text.find(begin).unwrap();
        let stop = text[start..].find(end).unwrap() + start + end.len();
        if let Some(last_all) = text.rfind("ON ALL TABLES IN SCHEMA public") {
            assert!(start > last_all, "{rel}: lockdown must follow ALL TABLES");
        }
        if let Some(last_def) = text.rfind("ALTER DEFAULT PRIVILEGES") {
            assert!(
                start > last_def,
                "{rel}: lockdown must follow DEFAULT PRIVILEGES"
            );
        }
        text[start..stop].to_string()
    };

    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "channel-file-policy-lockdown must match dev/runtime"
    );

    let spec = std::fs::read_to_string(root.join("docs/api/openapi.yaml")).unwrap();
    for needle in [
        "/v1/workspaces/{workspaceId}/channels/{channelId}/file-policy:",
        "operationId: getChannelFilePolicy",
        "operationId: updateChannelFilePolicy",
        "ChannelFilePolicyResponse:",
        "UpdateChannelFilePolicyRequest:",
        "enum: [workspace, channel_only]",
        "enum: [none, granted_collections, all_attachments]",
        "enum: [off, on_ask, suggest_confirm, auto_collect, suggest_by_name]",
        CODE_FILE_COLLECTIONS_DISABLED,
        CODE_CONFIDENTIAL_TRANSITION_NOT_AVAILABLE,
        CODE_POLICY_REVISION_CONFLICT,
        CODE_CHANNEL_ARCHIVED,
        CODE_INVALID_ORGANIZER_AGENT,
    ] {
        assert!(spec.contains(needle), "openapi.yaml missing `{needle}`");
    }
}

#[test]
fn confidential_metadata_execution_place_matches_agent_classification_lockstep() {
    use momo_agent::AgentExecutionPlace as A;
    use momo_messaging::*;
    let conf = ChannelFilePolicy {
        is_confidential: true,
        export_scope: FileExportScope::ChannelOnly,
        content_read_ceiling: FileContentReadCeiling::None,
        organize_mode: FileOrganizeMode::OnAsk,
        organizer_agent_member_id: Some(MEMBER),
        ..ChannelFilePolicy::default_for_channel(CHANNEL)
    };
    assert!(A::DedicatedRunner.is_inside_server());
    let mut seen = std::collections::HashSet::new();
    for place in A::ALL {
        let mapped = FileMetadataExecutionPlace::parse(place.as_str()).expect("1-to-1 place");
        assert!(seen.insert(mapped));
        let got = judge_confidential_file_metadata(&ConfidentialFileMetadataInput {
            policy: &conf,
            call_channel_id: CHANNEL,
            base_read_allowed: true,
            actor_agent_member_id: MEMBER,
            is_team_helper: false,
            execution_place: Some(mapped),
            call_purpose: FileMetadataCallPurpose::OrganizeOnAsk,
        });
        let ok = matches!(place, A::SameServer | A::SharedRunner);
        assert_eq!(got.allows_confidential_name_and_kind(), ok);
    }
}
