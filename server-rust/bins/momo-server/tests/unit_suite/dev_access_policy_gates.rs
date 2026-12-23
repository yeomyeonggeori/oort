//! #6695 (ADR-0216 D3 · 증보 D16) — DB-free gate, settings-isolation, MCP scope-cap,
//! role-lockdown parity, and OpenAPI contract checks for the workspace developer-access
//! switch and allowed scope ceiling (`PATCH /v1/workspaces/{ws}/dev-access`).
//!
//! Runs in plain offline `cargo test -p momo-server --test unit_suite` without PostgreSQL:
//!   * Every non-full-human allowlist (agent bearer, developer token, push_fetch, push_action)
//!     excludes `PATCH /v1/workspaces/{ws}/dev-access` (positive controls included).
//!   * Direct calls to `routes::dev_access::update_policy` refuse developer tokens (403
//!     `dev_route_not_allowed`), narrow push sessions (403 without `FullPersonSession`),
//!     agents/work hosts (403), foreign workspaces (403), malformed/empty/unknown-key bodies,
//!     and `allowedScopes` omitting `dev:identity` (400) before touching the database.
//!   * General workspace settings (`merge_workspace_settings`) and Team AI's
//!     `workspace.settings.update` action reject every dev-access / scope-cap key.
//!   * Scope-cap normalization and human MCP tool projection remove capped scopes' tools
//!     and restore them when the cap widens.
//!   * `dev-access-policy-lockdown` is byte-for-byte identical in `bootstrap_roles.sql` and
//!     `bootstrap_runtime_roles.sql`.
//!   * `docs/api/openapi.yaml` documents `PATCH /v1/workspaces/{workspaceId}/dev-access`,
//!     `allowedScopes`, `cappedScopes`, and `dev_scope_capped`.

use std::path::PathBuf;
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Extension;
use axum::Json;
use momo_agent::actions;
use momo_auth::{
    normalized_dev_scope_cap, push_action_route, push_fetch_route_allowed, required_agent_scope,
    required_dev_scope, stored_dev_scope_cap, DevAccessPolicy, DevForm, DevScopeCapError,
    Principal, PrincipalKind, WorkspaceDevAccessPolicy, DEV_SCOPES, SCOPE_DEV_CHANNELS_READ,
    SCOPE_DEV_IDENTITY, SCOPE_DEV_INBOX_READ, SCOPE_DEV_MESSAGES_READ, SCOPE_DEV_MESSAGES_WRITE,
};
use momo_mcp::human::{human_view, TOOL_CHANNELS, TOOL_INBOX, TOOL_POST, TOOL_READ, TOOL_WHOAMI};
use momo_server::auth::FullPersonSession;
use momo_server::dev_credential::DevCredential;
use momo_server::dto::{
    DevAccessPolicyPreviewResponse, DevAccessPolicyResponse, DevAccessPolicySnapshotDto,
    DevCredentialDto, DevLoginPreviewResponse, UpdateDevAccessPolicyRequest,
    UpdateDevAccessPolicyResponse,
};
use momo_server::{routes, AppState};
use momo_settings::merge_workspace_settings;
use momo_workspace_actions::action_resolve::validated_action_args;
use serde_json::{json, Value};
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6695_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x6695_0000_0000_4000_8000_0000_0000_0009);
const MEMBER: Uuid = Uuid::from_u128(0x6695_0000_0000_4000_8000_0000_0000_0002);
const CHANNEL: Uuid = Uuid::from_u128(0x6695_0000_0000_4000_8000_0000_0000_0003);
const SESSION_TOKEN: Uuid = Uuid::from_u128(0x6695_0000_0000_4000_8000_0000_0000_0005);
const DEV_TOKEN: Uuid = Uuid::from_u128(0x6695_0000_0000_4000_8000_0000_0000_0006);

fn dead_state() -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials");
    AppState::new(
        pool,
        "dev-access-policy-gates-secret".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
}

fn principal(kind: PrincipalKind, workspace_id: Uuid) -> Principal {
    Principal {
        kind,
        member_id: MEMBER,
        workspace_id,
        token_id: Some(SESSION_TOKEN),
        scopes: Vec::new(),
    }
}

fn full_session(full: bool) -> Option<Extension<FullPersonSession>> {
    full.then_some(Extension(FullPersonSession))
}

fn dev_marker() -> Option<Extension<DevCredential>> {
    Some(Extension(DevCredential {
        token_id: DEV_TOKEN,
        connection_id: DEV_TOKEN,
        form: DevForm::Card,
        scopes: DEV_SCOPES
            .iter()
            .map(|scope| (*scope).to_string())
            .collect(),
        capped_scopes: Vec::new(),
        channel_ids: None,
    }))
}

fn parse_patch(body: Value) -> UpdateDevAccessPolicyRequest {
    serde_json::from_value(body).expect("valid patch DTO")
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .expect("repo root")
}

fn extract_marked_block<'a>(text: &'a str, begin: &str, end: &str) -> &'a str {
    let start = text
        .find(begin)
        .unwrap_or_else(|| panic!("missing marker `{begin}`"));
    let tail = &text[start..];
    let finish = tail
        .find(end)
        .unwrap_or_else(|| panic!("missing marker `{end}`"))
        + end.len();
    &tail[..finish]
}

#[test]
fn all_non_full_session_allowlists_exclude_dev_access_policy_patch() {
    for (concrete, template) in [
        (
            format!("/v1/workspaces/{WORKSPACE}/dev-access"),
            "/v1/workspaces/{ws}/dev-access",
        ),
        (
            format!("/v1/workspaces/{WORKSPACE}/dev-access/preview"),
            "/v1/workspaces/{ws}/dev-access/preview",
        ),
    ] {
        for method in ["GET", "PATCH", "POST", "PUT", "DELETE"] {
            assert_eq!(
                required_agent_scope(method, &concrete),
                None,
                "agent allowlist must refuse {method} {concrete}"
            );
            assert_eq!(
                required_dev_scope(method, template),
                None,
                "developer-token allowlist must refuse {method} {template}"
            );
            assert!(
                !push_fetch_route_allowed(method, &concrete, WORKSPACE),
                "push_fetch allowlist must refuse {method} {concrete}"
            );
            assert!(
                push_action_route(method, &concrete, WORKSPACE).is_none(),
                "push_action allowlist must refuse {method} {concrete}"
            );
        }
    }

    // Positive controls so a broken matcher cannot make the refusals above vacuous.
    assert_eq!(
        required_agent_scope(
            "POST",
            &format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/messages")
        ),
        Some(momo_auth::SCOPE_MESSAGES_WRITE)
    );
    assert_eq!(
        required_dev_scope("GET", "/v1/workspaces/{ws}/dev-access/self"),
        Some(SCOPE_DEV_IDENTITY)
    );
    assert!(push_fetch_route_allowed(
        "GET",
        &format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/messages"),
        WORKSPACE
    ));
    assert!(push_action_route(
        "POST",
        &format!("/v1/workspaces/{WORKSPACE}/approvals/{CHANNEL}/decision"),
        WORKSPACE
    )
    .is_some());
}

#[tokio::test]
async fn update_policy_handler_refuses_non_full_human_credentials_and_bad_bodies_before_db() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();

    // (1) Developer token — refused with 403 `dev_route_not_allowed` even if middleware is bypassed.
    let err = routes::dev_access::update_policy(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human, WORKSPACE)),
        dev_marker(),
        full_session(false),
        Path(ws.clone()),
        Ok(Json(parse_patch(json!({"policy": "members"})))),
    )
    .await
    .expect_err("developer token must be refused");
    assert_eq!(err.status, StatusCode::FORBIDDEN);
    assert_eq!(err.code, Some("dev_route_not_allowed"));

    // (2) Narrow human session (`push_fetch` / `push_action`, no `FullPersonSession`).
    let err = routes::dev_access::update_policy(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human, WORKSPACE)),
        None,
        full_session(false),
        Path(ws.clone()),
        Ok(Json(parse_patch(json!({"policy": "members"})))),
    )
    .await
    .expect_err("narrow push session must be refused");
    assert_eq!(err.status, StatusCode::FORBIDDEN);

    // (3) Non-human principals (Agent, WorkHost), even if FullPersonSession were erroneously present.
    for kind in [PrincipalKind::Agent, PrincipalKind::WorkHost] {
        let err = routes::dev_access::update_policy(
            State(state.clone()),
            Extension(principal(kind, WORKSPACE)),
            None,
            full_session(true),
            Path(ws.clone()),
            Ok(Json(parse_patch(json!({"policy": "members"})))),
        )
        .await
        .expect_err("non-human principal must be refused");
        assert_eq!(err.status, StatusCode::FORBIDDEN, "{kind:?}");
    }

    // (4) Foreign workspace path.
    let err = routes::dev_access::update_policy(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human, OTHER_WORKSPACE)),
        None,
        full_session(true),
        Path(ws.clone()),
        Ok(Json(parse_patch(json!({"policy": "members"})))),
    )
    .await
    .expect_err("foreign workspace must be refused");
    assert_eq!(err.status, StatusCode::FORBIDDEN);

    // (5) Closed JSON schema rejects unknown keys at deserialization time.
    for rejected_json in [
        json!({"policy": "members", "extra": true}),
        json!({"unknown": 1}),
    ] {
        assert!(
            serde_json::from_value::<UpdateDevAccessPolicyRequest>(rejected_json.clone()).is_err(),
            "unknown field must fail deserialization: {rejected_json}"
        );
    }

    // (6) Semantic body validation (400 before touching the database).
    for invalid_body in [
        json!({}),
        json!({"policy": null}),
        json!({"policy": "everyone"}),
        json!({"policy": "ADMINS"}),
        json!({"allowedScopes": null}),
        json!({"allowedScopes": []}),
        json!({"allowedScopes": ["dev:channels:read"]}),
        json!({"allowedScopes": ["dev:identity", "dev:work:reopen"]}),
        json!({"allowedScopes": ["dev:identity", "messages:read"]}),
    ] {
        let err = routes::dev_access::update_policy(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human, WORKSPACE)),
            None,
            full_session(true),
            Path(ws.clone()),
            Ok(Json(parse_patch(invalid_body.clone()))),
        )
        .await
        .expect_err(&format!("body must be 400: {invalid_body}"));
        assert_eq!(err.status, StatusCode::BAD_REQUEST, "{invalid_body}");
    }

    // (7) Positive controls: valid full person session with valid body reaches the lazy DB -> 500.
    for valid_body in [
        json!({"policy": "members"}),
        json!({"policy": "off"}),
        json!({"allowedScopes": ["dev:identity", "dev:channels:read"]}),
        json!({"allowedScopes": DEV_SCOPES}),
        json!({"policy": "admins", "allowedScopes": ["dev:identity"]}),
    ] {
        let err = routes::dev_access::update_policy(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human, WORKSPACE)),
            None,
            full_session(true),
            Path(ws.clone()),
            Ok(Json(parse_patch(valid_body.clone()))),
        )
        .await
        .expect_err("lazy pool cannot connect");
        assert_eq!(
            err.status,
            StatusCode::INTERNAL_SERVER_ERROR,
            "valid full-session request must pass every pre-DB wall: {valid_body}"
        );
    }
}

#[tokio::test]
async fn preview_policy_handler_refuses_non_full_human_credentials_and_bad_bodies_before_db() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();

    // (1) Developer token — refused with 403 `dev_route_not_allowed` even if middleware bypassed.
    let err = routes::dev_access::preview_policy(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human, WORKSPACE)),
        dev_marker(),
        full_session(false),
        Path(ws.clone()),
        Ok(Json(parse_patch(json!({"policy": "off"})))),
    )
    .await
    .expect_err("developer token must be refused");
    assert_eq!(err.status, StatusCode::FORBIDDEN);
    assert_eq!(err.code, Some("dev_route_not_allowed"));

    // (2) Narrow human session (no `FullPersonSession`).
    let err = routes::dev_access::preview_policy(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human, WORKSPACE)),
        None,
        full_session(false),
        Path(ws.clone()),
        Ok(Json(parse_patch(json!({"policy": "off"})))),
    )
    .await
    .expect_err("narrow push session must be refused");
    assert_eq!(err.status, StatusCode::FORBIDDEN);

    // (3) Non-human principals (Agent, WorkHost), even if FullPersonSession were present.
    for kind in [PrincipalKind::Agent, PrincipalKind::WorkHost] {
        let err = routes::dev_access::preview_policy(
            State(state.clone()),
            Extension(principal(kind, WORKSPACE)),
            None,
            full_session(true),
            Path(ws.clone()),
            Ok(Json(parse_patch(json!({"policy": "off"})))),
        )
        .await
        .expect_err("non-human principal must be refused");
        assert_eq!(err.status, StatusCode::FORBIDDEN, "{kind:?}");
    }

    // (4) Foreign workspace path.
    let err = routes::dev_access::preview_policy(
        State(state.clone()),
        Extension(principal(PrincipalKind::Human, OTHER_WORKSPACE)),
        None,
        full_session(true),
        Path(ws.clone()),
        Ok(Json(parse_patch(json!({"policy": "off"})))),
    )
    .await
    .expect_err("foreign workspace must be refused");
    assert_eq!(err.status, StatusCode::FORBIDDEN);

    // (5) Semantic body validation (400 before touching the database).
    for invalid_body in [
        json!({}),
        json!({"policy": null}),
        json!({"policy": "everyone"}),
        json!({"allowedScopes": null}),
        json!({"allowedScopes": []}),
        json!({"allowedScopes": ["dev:channels:read"]}),
        json!({"allowedScopes": ["dev:identity", "dev:work:reopen"]}),
        json!({"guestsAllowed": null}),
    ] {
        let err = routes::dev_access::preview_policy(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human, WORKSPACE)),
            None,
            full_session(true),
            Path(ws.clone()),
            Ok(Json(parse_patch(invalid_body.clone()))),
        )
        .await
        .expect_err(&format!("body must be 400: {invalid_body}"));
        assert_eq!(err.status, StatusCode::BAD_REQUEST, "{invalid_body}");
    }

    // (6) Positive controls: valid full-session requests pass pre-DB walls and hit lazy DB -> 500.
    for valid_body in [
        json!({"policy": "off"}),
        json!({"guestsAllowed": false}),
        json!({"allowedScopes": ["dev:identity"]}),
    ] {
        let err = routes::dev_access::preview_policy(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human, WORKSPACE)),
            None,
            full_session(true),
            Path(ws.clone()),
            Ok(Json(parse_patch(valid_body.clone()))),
        )
        .await
        .expect_err("lazy pool cannot connect");
        assert_eq!(
            err.status,
            StatusCode::INTERNAL_SERVER_ERROR,
            "valid preview request must pass pre-DB walls: {valid_body}"
        );
    }
}

#[test]
fn general_workspace_settings_and_team_ai_action_cannot_mutate_dev_access() {
    let forbidden_keys = [
        "dev_access",
        "devAccess",
        "dev_access_policy",
        "devAccessPolicy",
        "dev_access_allowed_scopes",
        "devAccessAllowedScopes",
        "allowed_scopes",
        "allowedScopes",
        "policy",
    ];

    for key in forbidden_keys {
        assert!(
            merge_workspace_settings(&json!({}), &json!({ key: "members" })).is_err(),
            "PATCH /settings merge must refuse `{key}`"
        );
        assert!(
            merge_workspace_settings(
                &json!({}),
                &json!({ "welcome_prompt": "환영해요", key: ["dev:identity"] })
            )
            .is_err(),
            "PATCH /settings merge must refuse `{key}` beside a legal key"
        );
    }
    // Positive control: legal general settings key still merges.
    assert!(merge_workspace_settings(&json!({}), &json!({"welcome_prompt": "환영해요"})).is_ok());

    let action =
        actions::action_by_id(actions::ACTION_WORKSPACE_SETTINGS_UPDATE).expect("registered");
    for key in forbidden_keys {
        assert!(
            validated_action_args(action, &json!({ key: "members" }), 0).is_err(),
            "Team AI workspace.settings.update must refuse `{key}`"
        );
        assert!(
            validated_action_args(
                action,
                &json!({ "welcomePrompt": "환영해요", key: ["dev:identity"] }),
                0
            )
            .is_err(),
            "Team AI workspace.settings.update must refuse `{key}` beside a legal key"
        );
    }
    // Positive control: legal Team AI settings update still validates.
    assert!(validated_action_args(action, &json!({"welcomePrompt": "환영해요"}), 0).is_ok());

    let schema_text = action.args_schema().to_string();
    for forbidden in ["dev_access", "devAccess", "allowedScopes", "allowed_scopes"] {
        assert!(
            !schema_text.contains(forbidden),
            "workspace.settings.update args schema must not mention {forbidden}"
        );
        assert!(
            !action.summary.contains(forbidden),
            "workspace.settings.update summary must not mention {forbidden}"
        );
    }
}

#[test]
fn scope_cap_validation_and_human_mcp_projection_contract() {
    // Absent row default: members + uncapped + guests allowed (ADR-0216 증보 D13).
    let default_policy = WorkspaceDevAccessPolicy::default_unconfigured();
    assert_eq!(default_policy.policy, DevAccessPolicy::Members);
    assert!(default_policy.guests_allowed);
    assert!(default_policy.allowed_scopes.is_none());
    assert_eq!(
        default_policy.effective_allowed_scopes().len(),
        DEV_SCOPES.len()
    );

    // `dev:identity` cannot be removed from the cap.
    assert_eq!(
        normalized_dev_scope_cap(&[]),
        Err(DevScopeCapError::IdentityRequired)
    );
    assert_eq!(
        normalized_dev_scope_cap(&[SCOPE_DEV_CHANNELS_READ.to_string()]),
        Err(DevScopeCapError::IdentityRequired)
    );
    assert_eq!(
        normalized_dev_scope_cap(&[
            SCOPE_DEV_IDENTITY.to_string(),
            "dev:work:reopen".to_string()
        ]),
        Err(DevScopeCapError::InvalidScope)
    );

    // Narrowing the workspace cap to read-only hides `oort_me_post` from human MCP.
    let read_only_cap = normalized_dev_scope_cap(&[
        SCOPE_DEV_INBOX_READ.to_string(),
        SCOPE_DEV_IDENTITY.to_string(),
        SCOPE_DEV_CHANNELS_READ.to_string(),
        SCOPE_DEV_MESSAGES_READ.to_string(),
    ])
    .expect("valid read-only cap");
    let capped_policy = WorkspaceDevAccessPolicy {
        policy: DevAccessPolicy::Admins,
        allowed_scopes: Some(read_only_cap),
        guests_allowed: true,
    };
    let granted: Vec<String> = DEV_SCOPES
        .iter()
        .map(|scope| (*scope).to_string())
        .collect();

    // Every scope outside the read-only cap, the ADR-0216 증보 D15 ones included.
    assert_eq!(
        capped_policy.capped_scopes_for(&granted),
        vec![
            SCOPE_DEV_MESSAGES_WRITE.to_string(),
            "dev:search".to_string(),
            "dev:reactions:write".to_string(),
            "dev:dms:open".to_string(),
            "dev:read-state:write".to_string(),
            "dev:members:read".to_string(),
            "dev:work:read".to_string(),
            "dev:work:write".to_string(),
            "dev:work:report".to_string(),
        ]
    );
    let effective_capped: Vec<String> = granted
        .iter()
        .filter(|scope| capped_policy.allows_scope(scope))
        .cloned()
        .collect();
    let capped_view = human_view(&effective_capped);
    let capped_names = capped_view.names();
    assert!(!capped_names.contains(&TOOL_POST));
    assert!(capped_view.callable(TOOL_POST).is_none());
    for kept in [TOOL_WHOAMI, TOOL_CHANNELS, TOOL_READ, TOOL_INBOX] {
        assert!(capped_names.contains(&kept), "{kept} must stay visible");
    }

    // Re-widening to all current scopes keeps an explicit allow-list (never collapses back to
    // None) while restoring `oort_me_post` on the very next request without modifying the token.
    let full_cap = normalized_dev_scope_cap(&granted).expect("valid full cap");
    let stored_full = stored_dev_scope_cap(full_cap.clone());
    assert_eq!(stored_full, Some(full_cap));
    let widened_policy = WorkspaceDevAccessPolicy {
        policy: DevAccessPolicy::Admins,
        allowed_scopes: stored_full,
        guests_allowed: true,
    };
    assert_eq!(
        widened_policy.effective_allowed_scopes(),
        default_policy.effective_allowed_scopes()
    );
    assert!(widened_policy.capped_scopes_for(&granted).is_empty());
    assert!(default_policy.capped_scopes_for(&granted).is_empty());
    let widened_effective = widened_policy.effective_scopes_for(&granted);
    let widened_view = human_view(&widened_effective);
    assert!(widened_view.callable(TOOL_POST).is_some());
    assert!(!widened_policy.allows_scope("dev:work:reopen"));
}

#[test]
fn dev_access_policy_lockdown_matches_across_both_bootstrap_role_files() {
    let root = repo_root();
    let dev_roles = std::fs::read_to_string(root.join("infra/rust/sql/bootstrap_roles.sql"))
        .expect("read bootstrap_roles.sql");
    let runtime_roles =
        std::fs::read_to_string(root.join("infra/rust/sql/bootstrap_runtime_roles.sql"))
            .expect("read bootstrap_runtime_roles.sql");

    let begin = "-- BEGIN dev-access-policy-lockdown";
    let end = "-- END dev-access-policy-lockdown";
    let dev_block = extract_marked_block(&dev_roles, begin, end);
    let runtime_block = extract_marked_block(&runtime_roles, begin, end);
    assert_eq!(
        dev_block, runtime_block,
        "dev-access-policy-lockdown must stay byte-for-byte identical between bootstrap_roles.sql and bootstrap_runtime_roles.sql"
    );
    for expected in [
        "workspace_dev_access_policy",
        "momo_app",
        "ARRAY['SELECT', 'INSERT', 'UPDATE']",
        "momo_relay",
        "momo_worker",
        "momo_notifier",
        "momo_platform_admin",
        "momo_helper_read",
        "momo_memory",
    ] {
        assert!(
            dev_block.contains(expected),
            "lockdown block must name `{expected}`"
        );
    }
}

#[test]
fn openapi_has_every_registered_developer_operation() {
    let spec = std::fs::read_to_string(repo_root().join("docs/api/openapi.yaml")).unwrap();
    let paths = extract_marked_block(&spec, "\npaths:\n", "\ncomponents:\n");
    let operations = momo_auth::DEV_ROUTE_TABLE
        .iter()
        .map(|route| (route.method, route.template, true))
        // The manager action is session-only and must stay outside the token table.
        .chain([(
            "POST",
            "/v1/workspaces/{ws}/dev-access/credentials/revoke-member",
            false,
        )]);
    let token = "        - devTokenAuth: []";
    for (method, template, accepts_token) in operations {
        let path = template
            .replace("{ws}", "{workspaceId}")
            .replace("{ch}", "{channelId}")
            .replace("{id}", "{messageId}")
            .replace("{root}", "{rootId}")
            .replace("{item}", "{itemId}");
        let header = format!("\n  {path}:\n");
        let (_, body) = paths
            .split_once(&header)
            .unwrap_or_else(|| panic!("missing path {path}"));
        let verb = format!("    {}:", method.to_ascii_lowercase());
        let mut lines = body
            .lines()
            .take_while(|line| line.is_empty() || line.starts_with("    "));
        assert!(lines.any(|line| line == verb), "missing {method} {path}");
        let operation: Vec<_> = lines
            .take_while(|line| line.is_empty() || line.starts_with("      "))
            .collect();
        assert_eq!(operation.contains(&token), accepts_token, "{method} {path}");
        if !accepts_token {
            assert!(operation.contains(&"        - bearerAuth: []"));
        }
    }
    // No additional operation may advertise a developer token.
    assert_eq!(
        paths.matches(token).count(),
        momo_auth::DEV_ROUTE_TABLE.len()
    );
}

#[test]
fn dev_scope_enum_and_core_policy_samples_match_the_server_registry() {
    let root = repo_root();
    let spec = std::fs::read_to_string(root.join("docs/api/openapi.yaml")).unwrap();
    // DevScope uses a JSON flow sequence. Compare the whole list, including order.
    let scope = extract_marked_block(&spec, "\n    DevScope:\n", "\n    DevTool:\n");
    let names = scope
        .lines()
        .find_map(|line| line.strip_prefix("      enum: "))
        .expect("DevScope enum");
    assert_eq!(
        serde_json::from_str::<Vec<String>>(names).unwrap(),
        DEV_SCOPES
    );

    let samples: Value = serde_json::from_str(
        &std::fs::read_to_string(
            root.join("packages/momo-core/src/features/auth/__fixtures__/devAccessPolicy.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let mut policy = WorkspaceDevAccessPolicy::default_unconfigured();
    assert_eq!(
        samples["unconfigured"]["allowedScopes"],
        json!(policy.effective_allowed_scopes())
    );
    // No optional scopes still leaves self-check and self-revoke on the wire.
    policy.allowed_scopes = Some(vec![SCOPE_DEV_IDENTITY.to_string()]);
    assert_eq!(
        samples["noChoices"]["allowedScopes"],
        json!(policy.effective_allowed_scopes())
    );
}

#[test]
fn openapi_documents_dev_access_policy_update_and_scope_cap() {
    let spec = std::fs::read_to_string(repo_root().join("docs/api/openapi.yaml"))
        .expect("read docs/api/openapi.yaml");
    for needle in [
        "operationId: updateDevAccessPolicy",
        "operationId: previewDevAccessPolicy",
        "operationId: listDevCredentials",
        "partiallyCapped:",
        "UpdateDevAccessPolicyRequest:",
        "UpdateDevAccessPolicyResponse:",
        "DevAccessPolicySnapshot:",
        "DevAccessPolicyPreviewResponse:",
        "DevCredential:",
        "required: [id, memberId, kind, name, scopes, cappedScopes, channelRestricted, createdAtMs, expiresAtMs]",
        "allowedScopes:",
        "approvableScopes:",
        "cappedScopes:",
        "roleDeniedScopes:",
        "dev_scope_capped",
        "guestsAllowed:",
        "dev_scope_combination",
    ] {
        assert!(
            spec.contains(needle),
            "docs/api/openapi.yaml must document `{needle}`"
        );
    }

    // Verify wire response DTO shapes match OpenAPI `additionalProperties: false` contracts.
    let get_json = serde_json::to_value(DevAccessPolicyResponse {
        policy: "admins",
        allowed_scopes: vec![SCOPE_DEV_IDENTITY.to_string()],
        guests_allowed: false,
        can_create: true,
        can_manage_all: true,
    })
    .expect("serialize DevAccessPolicyResponse");
    assert_eq!(
        get_json,
        json!({
            "policy": "admins",
            "allowedScopes": [SCOPE_DEV_IDENTITY],
            "guestsAllowed": false,
            "canCreate": true,
            "canManageAll": true,
        })
    );

    let patch_json = serde_json::to_value(UpdateDevAccessPolicyResponse {
        policy: "members",
        allowed_scopes: vec![SCOPE_DEV_IDENTITY.to_string()],
        guests_allowed: true,
        revoked_tokens: 0,
    })
    .expect("serialize UpdateDevAccessPolicyResponse");
    assert_eq!(
        patch_json,
        json!({
            "policy": "members",
            "allowedScopes": [SCOPE_DEV_IDENTITY],
            "guestsAllowed": true,
            "revokedTokens": 0,
        })
    );

    let policy_preview_json = serde_json::to_value(DevAccessPolicyPreviewResponse {
        current: DevAccessPolicySnapshotDto {
            policy: "members",
            allowed_scopes: vec![SCOPE_DEV_IDENTITY.to_string()],
            guests_allowed: true,
        },
        proposed: DevAccessPolicySnapshotDto {
            policy: "off",
            allowed_scopes: vec![SCOPE_DEV_IDENTITY.to_string()],
            guests_allowed: true,
        },
        total_connections: 4,
        unchanged_connections: 0,
        partially_blocked_connections: 0,
        suspended_connections: 0,
        revoked_connections: 4,
        revoked_tokens: 5,
        revoked_pending_logins: 1,
    })
    .expect("serialize DevAccessPolicyPreviewResponse");
    assert_eq!(
        policy_preview_json,
        json!({
            "current": {
                "policy": "members",
                "allowedScopes": [SCOPE_DEV_IDENTITY],
                "guestsAllowed": true,
            },
            "proposed": {
                "policy": "off",
                "allowedScopes": [SCOPE_DEV_IDENTITY],
                "guestsAllowed": true,
            },
            "totalConnections": 4,
            "unchangedConnections": 0,
            "partiallyBlockedConnections": 0,
            "suspendedConnections": 0,
            "revokedConnections": 4,
            "revokedTokens": 5,
            "revokedPendingLogins": 1,
        })
    );

    let preview_json = serde_json::to_value(DevLoginPreviewResponse {
        client_name: "oort CLI",
        client_id: "oort-cli",
        issuer: "https://oort.example".to_string(),
        server_host: "oort.example".to_string(),
        workspace_id: WORKSPACE.to_string(),
        workspace_name: "달무리".to_string(),
        member_display_name: "정유진".to_string(),
        role: "guest",
        device_name: None,
        requested_scopes: vec![
            SCOPE_DEV_IDENTITY.to_string(),
            SCOPE_DEV_CHANNELS_READ.to_string(),
            SCOPE_DEV_MESSAGES_WRITE.to_string(),
        ],
        approvable_scopes: vec![
            SCOPE_DEV_IDENTITY.to_string(),
            SCOPE_DEV_CHANNELS_READ.to_string(),
        ],
        capped_scopes: vec![SCOPE_DEV_MESSAGES_WRITE.to_string()],
        role_denied_scopes: vec![SCOPE_DEV_MESSAGES_WRITE.to_string()],
        can_send: false,
        expires_at_ms: 1_700_000_000_000,
        access_minutes: 15,
        idle_days: 30,
        max_days: 90,
    })
    .expect("serialize DevLoginPreviewResponse");
    assert_eq!(
        preview_json,
        json!({
            "clientName": "oort CLI",
            "clientId": "oort-cli",
            "issuer": "https://oort.example",
            "serverHost": "oort.example",
            "workspaceId": WORKSPACE.to_string(),
            "workspaceName": "달무리",
            "memberDisplayName": "정유진",
            "role": "guest",
            "deviceName": null,
            "requestedScopes": [SCOPE_DEV_IDENTITY, SCOPE_DEV_CHANNELS_READ, SCOPE_DEV_MESSAGES_WRITE],
            "approvableScopes": [SCOPE_DEV_IDENTITY, SCOPE_DEV_CHANNELS_READ],
            "cappedScopes": [SCOPE_DEV_MESSAGES_WRITE],
            "roleDeniedScopes": [SCOPE_DEV_MESSAGES_WRITE],
            "canSend": false,
            "expiresAtMs": 1_700_000_000_000_i64,
            "accessMinutes": 15,
            "idleDays": 30,
            "maxDays": 90,
        })
    );

    let credential_json = serde_json::to_value(DevCredentialDto {
        id: DEV_TOKEN.to_string(),
        member_id: MEMBER.to_string(),
        kind: "card",
        name: "노트북 CLI".to_string(),
        tool: Some("claude_code".to_string()),
        scopes: vec![
            SCOPE_DEV_IDENTITY.to_string(),
            SCOPE_DEV_CHANNELS_READ.to_string(),
            SCOPE_DEV_MESSAGES_READ.to_string(),
            SCOPE_DEV_MESSAGES_WRITE.to_string(),
            SCOPE_DEV_INBOX_READ.to_string(),
        ],
        capped_scopes: vec![SCOPE_DEV_MESSAGES_WRITE.to_string()],
        channel_restricted: true,
        project_restricted: false,
        project_id: None,
        device_name: None,
        created_at_ms: 1_700_000_000_000,
        last_used_at_ms: Some(1_700_000_100_000),
        unused_over_30_days: None,
        expires_at_ms: 1_702_592_000_000,
        lineage_expires_at_ms: None,
    })
    .expect("serialize DevCredentialDto");
    assert_eq!(
        credential_json,
        json!({
            "id": DEV_TOKEN.to_string(),
            "memberId": MEMBER.to_string(),
            "kind": "card",
            "name": "노트북 CLI",
            "tool": "claude_code",
            "scopes": [
                SCOPE_DEV_IDENTITY,
                SCOPE_DEV_CHANNELS_READ,
                SCOPE_DEV_MESSAGES_READ,
                SCOPE_DEV_MESSAGES_WRITE,
                SCOPE_DEV_INBOX_READ,
            ],
            "cappedScopes": [SCOPE_DEV_MESSAGES_WRITE],
            "channelRestricted": true,
            "createdAtMs": 1_700_000_000_000_i64,
            "lastUsedAtMs": 1_700_000_100_000_i64,
            "expiresAtMs": 1_702_592_000_000_i64,
        })
    );
}
