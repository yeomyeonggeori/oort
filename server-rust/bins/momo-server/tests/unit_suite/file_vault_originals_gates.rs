//! #6702 (ADR-0231 D1 · D7 · 증보 #6249 1절 · 파일 1) — DB-free gate, lockdown-parity,
//! reclaim-checklist, and OpenAPI/DTO contract tests for workspace vault originals:
//!   * `GET    /v1/workspaces/{ws}/file-vault/originals`
//!   * `GET    /v1/workspaces/{ws}/file-vault/originals/{original}`
//!   * `DELETE /v1/workspaces/{ws}/file-vault/originals/{original}`
//!   * `GET    /v1/workspaces/{ws}/file-vault/originals/{original}/content`
//!   * `GET    /v1/workspaces/{ws}/file-vault/originals/{original}/deletion-check`
//!
//! Runs in plain `cargo test -p momo-server --test unit_suite` without PostgreSQL or sockets.
//! Does not read out-of-lane scripts (see #6648 `1e3abb46f`).

use std::path::PathBuf;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::Extension;
use chrono::Utc;
use momo_auth::{Principal, PrincipalKind};
use momo_messaging::{
    encode_vault_original_cursor, MessageAttachment, VaultFileOriginalFilters, VaultFileSource,
};
use momo_server::auth::FullPersonSession;
use momo_server::dto::{
    DeleteVaultFileOriginalResponse, FileCollectionItemDto, VaultFileOriginRefDto,
    VaultFileOriginalDeletionCheckResponse, VaultFileOriginalDto, VaultFileOriginalListResponse,
    VaultFileOriginalsQuery,
};
use momo_server::routes::file_collections::{
    check_vault_original_deletion, delete_vault_original, get_vault_original, list_vault_originals,
    vault_original_content, CODE_FILE_COLLECTIONS_DISABLED, CODE_VAULT_ORIGINAL_DELETE_FORBIDDEN,
    CODE_VAULT_ORIGINAL_DELETE_PRIMARY_PRESENT, CODE_VAULT_ORIGINAL_NOT_FOUND,
};
use momo_server::AppState;
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6702_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x6702_0000_0000_4000_8000_0000_0000_0009);
const ORIGINAL: Uuid = Uuid::from_u128(0x6702_0000_0000_4000_8000_0000_0000_0002);
const CHANNEL: Uuid = Uuid::from_u128(0x6702_0000_0000_4000_8000_0000_0000_0003);
const MEMBER: Uuid = Uuid::from_u128(0x6702_0000_0000_4000_8000_0000_0000_0004);

fn dead_state() -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials");
    AppState::new(
        pool,
        "file-vault-originals-gates-signing-secret".to_string(),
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
fn agent_and_dev_tables_exclude_all_vault_original_routes() {
    let cases = [
        (
            format!("/v1/workspaces/{WORKSPACE}/file-vault/originals"),
            "/v1/workspaces/{ws}/file-vault/originals",
        ),
        (
            format!("/v1/workspaces/{WORKSPACE}/file-vault/originals/{ORIGINAL}"),
            "/v1/workspaces/{ws}/file-vault/originals/{original}",
        ),
        (
            format!("/v1/workspaces/{WORKSPACE}/file-vault/originals/{ORIGINAL}/content"),
            "/v1/workspaces/{ws}/file-vault/originals/{original}/content",
        ),
        (
            format!("/v1/workspaces/{WORKSPACE}/file-vault/originals/{ORIGINAL}/deletion-check"),
            "/v1/workspaces/{ws}/file-vault/originals/{original}/deletion-check",
        ),
    ];
    for (path, template) in cases {
        for method in ["GET", "PUT", "POST", "DELETE", "PATCH", "HEAD"] {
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
    }
    // Positive controls so a broken matcher cannot make the None checks vacuous.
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
async fn non_human_or_narrow_human_sessions_are_refused_403_on_all_vault_routes_before_db() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let orig = ORIGINAL.to_string();

    for (kind, full) in [
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, true),
        (PrincipalKind::Agent, false),
        (PrincipalKind::WorkHost, true),
        (PrincipalKind::WorkHost, false),
    ] {
        assert_eq!(
            list_vault_originals(
                State(state.clone()),
                Extension(principal(kind)),
                full_session(full),
                Path(ws.clone()),
                Query(VaultFileOriginalsQuery::default()),
            )
            .await
            .expect_err("list_vault_originals refuses non-human/narrow")
            .status,
            StatusCode::FORBIDDEN,
            "list_vault_originals kind={kind:?} full={full}"
        );

        assert_eq!(
            get_vault_original(
                State(state.clone()),
                Extension(principal(kind)),
                full_session(full),
                Path((ws.clone(), orig.clone())),
            )
            .await
            .expect_err("get_vault_original refuses non-human/narrow")
            .status,
            StatusCode::FORBIDDEN,
            "get_vault_original kind={kind:?} full={full}"
        );

        assert_eq!(
            vault_original_content(
                State(state.clone()),
                Extension(principal(kind)),
                full_session(full),
                Path((ws.clone(), orig.clone())),
                Method::GET,
                HeaderMap::new(),
            )
            .await
            .expect_err("vault_original_content refuses non-human/narrow")
            .status,
            StatusCode::FORBIDDEN,
            "vault_original_content kind={kind:?} full={full}"
        );

        assert_eq!(
            check_vault_original_deletion(
                State(state.clone()),
                Extension(principal(kind)),
                full_session(full),
                Path((ws.clone(), orig.clone())),
            )
            .await
            .expect_err("check_vault_original_deletion refuses non-human/narrow")
            .status,
            StatusCode::FORBIDDEN,
            "check_vault_original_deletion kind={kind:?} full={full}"
        );

        assert_eq!(
            delete_vault_original(
                State(state.clone()),
                Extension(principal(kind)),
                full_session(full),
                Path((ws.clone(), orig.clone())),
            )
            .await
            .expect_err("delete_vault_original refuses non-human/narrow")
            .status,
            StatusCode::FORBIDDEN,
            "delete_vault_original kind={kind:?} full={full}"
        );
    }
}

#[tokio::test]
async fn foreign_workspace_and_malformed_vault_inputs_fail_before_db_with_positive_controls() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let other_ws = OTHER_WORKSPACE.to_string();
    let orig = ORIGINAL.to_string();

    // Cross-workspace scope mismatch -> 403 before DB on all five handlers.
    assert_eq!(
        list_vault_originals(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path(other_ws.clone()),
            Query(VaultFileOriginalsQuery::default()),
        )
        .await
        .expect_err("foreign ws list")
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        get_vault_original(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((other_ws.clone(), orig.clone())),
        )
        .await
        .expect_err("foreign ws get")
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        vault_original_content(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((other_ws.clone(), orig.clone())),
            Method::GET,
            HeaderMap::new(),
        )
        .await
        .expect_err("foreign ws content")
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        check_vault_original_deletion(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((other_ws.clone(), orig.clone())),
        )
        .await
        .expect_err("foreign ws deletion check")
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        delete_vault_original(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((other_ws, orig.clone())),
        )
        .await
        .expect_err("foreign ws delete")
        .status,
        StatusCode::FORBIDDEN
    );

    // Malformed source/UUID/cursor -> 400 before DB.
    assert_eq!(
        list_vault_originals(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path(ws.clone()),
            Query(VaultFileOriginalsQuery {
                source: Some("google_drive".to_string()),
                ..Default::default()
            }),
        )
        .await
        .expect_err("invalid source")
        .status,
        StatusCode::BAD_REQUEST
    );
    let wrong_ws_cursor = encode_vault_original_cursor(
        OTHER_WORKSPACE,
        &VaultFileOriginalFilters {
            source: Some(VaultFileSource::DirectUpload),
            ..Default::default()
        },
        (Utc::now(), Uuid::new_v4()),
    );
    assert_eq!(
        list_vault_originals(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path(ws.clone()),
            Query(VaultFileOriginalsQuery {
                source: Some("direct_upload".to_string()),
                cursor: Some(wrong_ws_cursor),
                ..Default::default()
            }),
        )
        .await
        .expect_err("foreign workspace cursor")
        .status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        delete_vault_original(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), "not-a-uuid".to_string())),
        )
        .await
        .expect_err("bad original uuid")
        .status,
        StatusCode::BAD_REQUEST
    );

    // Positive controls: valid full-person requests pass every pre-DB gate and hit the dead pool (500).
    assert_eq!(
        list_vault_originals(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path(ws.clone()),
            Query(VaultFileOriginalsQuery::default()),
        )
        .await
        .expect_err("positive control list")
        .status,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(
        get_vault_original(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), orig.clone())),
        )
        .await
        .expect_err("positive control get")
        .status,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(
        vault_original_content(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), orig.clone())),
            Method::GET,
            HeaderMap::new(),
        )
        .await
        .expect_err("positive control content")
        .status,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(
        check_vault_original_deletion(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), orig.clone())),
        )
        .await
        .expect_err("positive control deletion check")
        .status,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(
        delete_vault_original(
            State(state),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws, orig)),
        )
        .await
        .expect_err("positive control delete")
        .status,
        StatusCode::INTERNAL_SERVER_ERROR
    );
}

#[test]
fn file_vault_originals_lockdown_blocks_match_and_reclaim_checklist_registers_fks() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let begin = "-- BEGIN file-vault-originals-lockdown";
    let end = "-- END file-vault-originals-lockdown";

    let extract = |relative: &str| -> String {
        let text = std::fs::read_to_string(repo_root.join(relative))
            .unwrap_or_else(|e| panic!("read {relative}: {e}"));
        assert_eq!(
            text.matches(begin).count(),
            1,
            "{relative}: expected exactly one `{begin}`"
        );
        assert_eq!(
            text.matches(end).count(),
            1,
            "{relative}: expected exactly one `{end}`"
        );
        let start = text.find(begin).unwrap();
        let stop = text[start..].find(end).unwrap() + start + end.len();
        if let Some(last_all_tables) = text.rfind("ON ALL TABLES IN SCHEMA public") {
            assert!(
                start > last_all_tables,
                "{relative}: file-vault-originals-lockdown must appear after every ALL TABLES grant"
            );
        }
        if let Some(last_default_priv) = text.rfind("ALTER DEFAULT PRIVILEGES") {
            assert!(
                start > last_default_priv,
                "{relative}: file-vault-originals-lockdown must appear after ALTER DEFAULT PRIVILEGES"
            );
        }
        text[start..stop].to_string()
    };

    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "file-vault-originals-lockdown must be byte-for-byte identical in bootstrap_roles.sql and bootstrap_runtime_roles.sql"
    );
    for needle in [
        "file_vault_original",
        "file_collection_event",
        "momo_app",
        "momo_relay",
        "momo_worker",
        "momo_notifier",
        "momo_platform_admin",
        "momo_helper_read",
        "momo_memory",
    ] {
        assert!(dev.contains(needle), "lockdown block must name `{needle}`");
    }

    let reclaim_sql =
        std::fs::read_to_string(repo_root.join("infra/rust/sql/attachment_reclaim_check.sql"))
            .expect("read infra/rust/sql/attachment_reclaim_check.sql");
    for fk in [
        "'file_vault_original_attachment_fkey'",
        "'file_collection_event_attachment_fkey'",
        "FROM file_vault_original v",
    ] {
        assert!(
            reclaim_sql.contains(fk),
            "attachment_reclaim_check.sql is missing `{fk}`"
        );
    }
}

#[test]
fn openapi_and_dto_shapes_match_vault_originals_and_redacted_fallback_carries_zero_names() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let spec = std::fs::read_to_string(repo_root.join("docs/api/openapi.yaml"))
        .expect("read docs/api/openapi.yaml");

    for needle in [
        "/v1/workspaces/{workspaceId}/file-vault/originals:",
        "operationId: listVaultFileOriginals",
        "/v1/workspaces/{workspaceId}/file-vault/originals/{originalId}:",
        "operationId: getVaultFileOriginal",
        "operationId: deleteVaultFileOriginal",
        "/v1/workspaces/{workspaceId}/file-vault/originals/{originalId}/content:",
        "operationId: getVaultFileOriginalContent",
        "/v1/workspaces/{workspaceId}/file-vault/originals/{originalId}/deletion-check:",
        "operationId: checkVaultFileOriginalDeletion",
        CODE_FILE_COLLECTIONS_DISABLED,
        CODE_VAULT_ORIGINAL_NOT_FOUND,
        CODE_VAULT_ORIGINAL_DELETE_FORBIDDEN,
        CODE_VAULT_ORIGINAL_DELETE_PRIMARY_PRESENT,
        "VaultFileOriginRef:",
        "VaultFileOriginal:",
        "VaultFileOriginalListResponse:",
        "VaultFileOriginalDeletionCheckResponse:",
        "DeleteVaultFileOriginalResponse:",
    ] {
        assert!(spec.contains(needle), "openapi.yaml is missing `{needle}`");
    }

    // Collection item referencing a messageless vault original omits `message` and sets `vaultOriginal`.
    let item_json = serde_json::to_value(FileCollectionItemDto {
        id: Uuid::new_v4().to_string(),
        collection_id: Uuid::new_v4().to_string(),
        attachment: MessageAttachment {
            id: Uuid::new_v4().to_string(),
            name: "payroll.pdf".to_string(),
            mime: "application/pdf".to_string(),
            size_bytes: 4096,
            media: None,
        },
        uploader_member_id: MEMBER.to_string(),
        added_by_member_id: MEMBER.to_string(),
        confirmed_by_member_id: None,
        reason: None,
        added_at_ms: 1_700_000_000_000,
        message: None,
        vault_original: Some(VaultFileOriginRefDto {
            id: ORIGINAL.to_string(),
            source: "direct_upload".to_string(),
            anchor_channel_id: CHANNEL.to_string(),
            anchor_channel_name: Some("general".to_string()),
            version_no: 1,
            published_by_member_id: MEMBER.to_string(),
            published_by_active: false,
            published_at_ms: 1_700_000_000_000,
        }),
    })
    .expect("serialize vault FileCollectionItemDto");
    assert!(item_json.get("message").is_none());
    assert_eq!(item_json["vaultOriginal"]["source"], "direct_upload");
    assert_eq!(item_json["vaultOriginal"]["versionNo"], 1);
    assert_eq!(item_json["vaultOriginal"]["publishedByActive"], false);

    // List DTO keys.
    let list_json = serde_json::to_value(VaultFileOriginalListResponse {
        items: vec![VaultFileOriginalDto {
            id: ORIGINAL.to_string(),
            source: "zip_extract".to_string(),
            anchor_channel_id: CHANNEL.to_string(),
            anchor_channel_name: Some("general".to_string()),
            version_no: 1,
            published_by_member_id: MEMBER.to_string(),
            published_by_active: true,
            published_at_ms: 1_700_000_000_000,
            attachment: MessageAttachment {
                id: Uuid::new_v4().to_string(),
                name: "handbook.pdf".to_string(),
                mime: "application/pdf".to_string(),
                size_bytes: 1024,
                media: None,
            },
        }],
        next_cursor: None,
        total: 1,
    })
    .expect("serialize VaultFileOriginalListResponse");
    assert_eq!(list_json["total"], 1);
    assert!(list_json.get("nextCursor").is_some());
    assert_eq!(list_json["items"][0]["versionNo"], 1);

    // Fallback deletion-check and delete responses omit file name and anchor channel name.
    let fallback_check = serde_json::to_value(VaultFileOriginalDeletionCheckResponse {
        original_id: ORIGINAL.to_string(),
        version_no: 1,
        can_delete: true,
        mode: "workspace_admin_fallback".to_string(),
        open_reference_count: 2,
        file_name: None,
        anchor_channel_id: None,
        anchor_channel_name: None,
    })
    .expect("serialize fallback check");
    assert!(fallback_check.get("fileName").is_none());
    assert!(fallback_check.get("anchorChannelId").is_none());
    assert!(fallback_check.get("anchorChannelName").is_none());

    let delete_resp = serde_json::to_value(DeleteVaultFileOriginalResponse {
        original_id: ORIGINAL.to_string(),
        version_no: 1,
        deleted_at_ms: 1_700_000_000_100,
        closed_reference_count: 2,
        mode: "workspace_admin_fallback".to_string(),
    })
    .expect("serialize delete response");
    assert!(delete_resp.get("fileName").is_none());
    assert!(delete_resp.get("name").is_none());
    assert!(delete_resp.get("anchorChannelName").is_none());
    assert_eq!(delete_resp["closedReferenceCount"], 2);
}
