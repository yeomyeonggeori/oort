//! #6648 (ADR-0231 D1 · D6 · D7 · ADR-0229 D3) — DB-free gate, lockdown-parity, and OpenAPI
//! contract tests for:
//!   * `GET /v1/workspaces/{ws}/channels/{ch}/files`
//!   * `GET /v1/workspaces/{ws}/channels/{ch}/file-collections`
//!   * `GET /v1/workspaces/{ws}/file-collections`
//!
//! Runs in plain `cargo test -p momo-server --test unit_suite` without PostgreSQL or sockets.

use std::path::PathBuf;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Extension;
use chrono::Utc;
use momo_auth::{Principal, PrincipalKind};
use momo_messaging::{
    encode_channel_file_cursor, encode_file_collection_cursor, FileCollectionScope,
    FileItemFilters, FileKindFilter, MessageAttachment,
};
use momo_server::auth::FullPersonSession;
use momo_server::dto::{
    ChannelFileCollectionsQuery, ChannelFileItemDto, ChannelFileListResponse, ChannelFilesQuery,
    FileCollectionDto, FileCollectionItemDto, FileCollectionListResponse, FileMessageRefDto,
    WorkspaceFileCollectionsQuery,
};
use momo_server::routes::file_collections::{
    list_channel_collections, list_channel_files, list_workspace_collections,
    CODE_FILE_COLLECTIONS_DISABLED,
};
use momo_server::AppState;
use uuid::Uuid;

const WORKSPACE: Uuid = Uuid::from_u128(0x6648_0000_0000_4000_8000_0000_0000_0001);
const OTHER_WORKSPACE: Uuid = Uuid::from_u128(0x6648_0000_0000_4000_8000_0000_0000_0009);
const CHANNEL: Uuid = Uuid::from_u128(0x6648_0000_0000_4000_8000_0000_0000_0002);
const OTHER_CHANNEL: Uuid = Uuid::from_u128(0x6648_0000_0000_4000_8000_0000_0000_0008);
const MEMBER: Uuid = Uuid::from_u128(0x6648_0000_0000_4000_8000_0000_0000_0003);

fn dead_state() -> AppState {
    let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(250))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials");
    AppState::new(
        pool,
        "file-collections-gates-signing-secret".to_string(),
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
fn agent_and_dev_tables_exclude_all_three_file_collection_routes() {
    let cases = [
        (
            format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/files"),
            "/v1/workspaces/{ws}/channels/{ch}/files",
        ),
        (
            format!("/v1/workspaces/{WORKSPACE}/channels/{CHANNEL}/file-collections"),
            "/v1/workspaces/{ws}/channels/{ch}/file-collections",
        ),
        (
            format!("/v1/workspaces/{WORKSPACE}/file-collections"),
            "/v1/workspaces/{ws}/file-collections",
        ),
    ];
    for (path, template) in cases {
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
async fn non_human_or_narrow_human_sessions_are_refused_403_before_db() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let ch = CHANNEL.to_string();

    for (kind, full) in [
        (PrincipalKind::Human, false),
        (PrincipalKind::Agent, true),
        (PrincipalKind::Agent, false),
        (PrincipalKind::WorkHost, true),
        (PrincipalKind::WorkHost, false),
    ] {
        let err = list_channel_files(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path((ws.clone(), ch.clone())),
            Query(ChannelFilesQuery::default()),
        )
        .await
        .expect_err("channel files must refuse non-human or narrow sessions");
        assert_eq!(
            err.status,
            StatusCode::FORBIDDEN,
            "channel files kind={kind:?} full={full}"
        );

        let err = list_channel_collections(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path((ws.clone(), ch.clone())),
            Query(ChannelFileCollectionsQuery::default()),
        )
        .await
        .expect_err("channel file-collections must refuse non-human or narrow sessions");
        assert_eq!(
            err.status,
            StatusCode::FORBIDDEN,
            "channel file-collections kind={kind:?} full={full}"
        );

        let err = list_workspace_collections(
            State(state.clone()),
            Extension(principal(kind)),
            full_session(full),
            Path(ws.clone()),
            Query(WorkspaceFileCollectionsQuery::default()),
        )
        .await
        .expect_err("workspace file-collections must refuse non-human or narrow sessions");
        assert_eq!(
            err.status,
            StatusCode::FORBIDDEN,
            "workspace file-collections kind={kind:?} full={full}"
        );
    }
}

#[tokio::test]
async fn foreign_workspace_and_malformed_queries_fail_before_db_with_positive_control() {
    let state = dead_state();
    let ws = WORKSPACE.to_string();
    let other_ws = OTHER_WORKSPACE.to_string();
    let ch = CHANNEL.to_string();

    // Cross-workspace scope mismatch -> 403 before DB on all three routes.
    assert_eq!(
        list_channel_files(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((other_ws.clone(), ch.clone())),
            Query(ChannelFilesQuery::default()),
        )
        .await
        .expect_err("foreign workspace channel files")
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        list_channel_collections(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((other_ws.clone(), ch.clone())),
            Query(ChannelFileCollectionsQuery::default()),
        )
        .await
        .expect_err("foreign workspace channel collections")
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        list_workspace_collections(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path(other_ws),
            Query(WorkspaceFileCollectionsQuery::default()),
        )
        .await
        .expect_err("foreign workspace vault collections")
        .status,
        StatusCode::FORBIDDEN
    );

    // Malformed path/filter/cursor queries -> 400 before DB.
    assert_eq!(
        list_channel_files(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), "not-a-uuid".to_string())),
            Query(ChannelFilesQuery::default()),
        )
        .await
        .expect_err("bad channel uuid")
        .status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        list_channel_files(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), ch.clone())),
            Query(ChannelFilesQuery {
                kind: Some("media".to_string()),
                ..Default::default()
            }),
        )
        .await
        .expect_err("unknown kind")
        .status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        list_channel_files(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), ch.clone())),
            Query(ChannelFilesQuery {
                from_ms: Some("2000".to_string()),
                to_ms: Some("1000".to_string()),
                ..Default::default()
            }),
        )
        .await
        .expect_err("inverted fromMs/toMs")
        .status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        list_channel_files(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), ch.clone())),
            Query(ChannelFilesQuery {
                to_ms: Some(i64::MAX.to_string()),
                ..Default::default()
            }),
        )
        .await
        .expect_err("out-of-range toMs")
        .status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        list_channel_files(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), ch.clone())),
            Query(ChannelFilesQuery {
                q: Some("a".repeat(121)),
                ..Default::default()
            }),
        )
        .await
        .expect_err("overlong q")
        .status,
        StatusCode::BAD_REQUEST
    );
    let wrong_ch_cursor = encode_channel_file_cursor(
        OTHER_CHANNEL,
        &FileItemFilters::default(),
        (5, Uuid::new_v4()),
    );
    assert_eq!(
        list_channel_files(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), ch.clone())),
            Query(ChannelFilesQuery {
                cursor: Some(wrong_ch_cursor),
                ..Default::default()
            }),
        )
        .await
        .expect_err("cursor from another channel")
        .status,
        StatusCode::BAD_REQUEST
    );

    let wrong_scope_cursor = encode_file_collection_cursor(
        FileCollectionScope::Workspace,
        &FileItemFilters {
            kind: Some(FileKindFilter::Document),
            ..Default::default()
        },
        (Utc::now(), Uuid::new_v4()),
    );
    assert_eq!(
        list_channel_collections(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), ch.clone())),
            Query(ChannelFileCollectionsQuery {
                kind: Some("document".to_string()),
                cursor: Some(wrong_scope_cursor),
                ..Default::default()
            }),
        )
        .await
        .expect_err("workspace cursor given to channel collections")
        .status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        list_workspace_collections(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path(ws.clone()),
            Query(WorkspaceFileCollectionsQuery {
                channel_id: Some("bad-uuid".to_string()),
                ..Default::default()
            }),
        )
        .await
        .expect_err("bad channelId on workspace vault")
        .status,
        StatusCode::BAD_REQUEST
    );

    // Positive control: a valid full person request passes every pre-DB gate and fails 500 on the
    // dead lazy pool, proving every 403/400 assertion above exercised the handlers' real gates.
    assert_eq!(
        list_channel_files(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), ch.clone())),
            Query(ChannelFilesQuery::default()),
        )
        .await
        .expect_err("positive control reaches dead pool")
        .status,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(
        list_channel_collections(
            State(state.clone()),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path((ws.clone(), ch)),
            Query(ChannelFileCollectionsQuery::default()),
        )
        .await
        .expect_err("positive control reaches dead pool")
        .status,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(
        list_workspace_collections(
            State(state),
            Extension(principal(PrincipalKind::Human)),
            full_session(true),
            Path(ws),
            Query(WorkspaceFileCollectionsQuery::default()),
        )
        .await
        .expect_err("positive control reaches dead pool")
        .status,
        StatusCode::INTERNAL_SERVER_ERROR
    );
}

#[test]
fn file_collections_lockdown_blocks_match_and_rls_and_reclaim_checklists_include_both_tables() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let begin = "-- BEGIN file-collections-lockdown";
    let end = "-- END file-collections-lockdown";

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
                "{relative}: file-collections-lockdown must appear after every ALL TABLES grant"
            );
        }
        if let Some(last_default_priv) = text.rfind("ALTER DEFAULT PRIVILEGES") {
            assert!(
                start > last_default_priv,
                "{relative}: file-collections-lockdown must appear after ALTER DEFAULT PRIVILEGES"
            );
        }
        text[start..stop].to_string()
    };

    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "file-collections-lockdown must be byte-for-byte identical in bootstrap_roles.sql and bootstrap_runtime_roles.sql"
    );
    for needle in [
        "file_collection",
        "file_collection_item",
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

    let verify_rls = std::fs::read_to_string(repo_root.join("scripts/verify_rls.sh"))
        .expect("read scripts/verify_rls.sh");
    assert!(
        verify_rls.contains("('file_collection')"),
        "scripts/verify_rls.sh must list ('file_collection')"
    );
    assert!(
        verify_rls.contains("('file_collection_item')"),
        "scripts/verify_rls.sh must list ('file_collection_item')"
    );

    let reclaim_sql =
        std::fs::read_to_string(repo_root.join("infra/rust/sql/attachment_reclaim_check.sql"))
            .expect("read infra/rust/sql/attachment_reclaim_check.sql");
    assert!(
        reclaim_sql.contains("'file_collection_item_attachment_fkey'"),
        "attachment_reclaim_check.sql must register file_collection_item_attachment_fkey as known"
    );
}

#[test]
fn openapi_spec_declares_file_collection_routes_schemas_and_workspace_switch() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let spec = std::fs::read_to_string(repo_root.join("docs/api/openapi.yaml"))
        .expect("read docs/api/openapi.yaml");

    for needle in [
        "/v1/workspaces/{workspaceId}/channels/{channelId}/files:",
        "operationId: listChannelFiles",
        "/v1/workspaces/{workspaceId}/channels/{channelId}/file-collections:",
        "operationId: listChannelFileCollections",
        "/v1/workspaces/{workspaceId}/file-collections:",
        "operationId: listWorkspaceFileCollections",
        CODE_FILE_COLLECTIONS_DISABLED,
        "file_collections:",
        "FileMessageRef:",
        "ChannelFileItem:",
        "ChannelFileListResponse:",
        "FileCollectionItem:",
        "FileCollection:",
        "FileCollectionListResponse:",
    ] {
        assert!(spec.contains(needle), "openapi.yaml is missing `{needle}`");
    }

    // Verify wire JSON keys emitted by our DTOs match OpenAPI camelCase schemas.
    let files_json = serde_json::to_value(ChannelFileListResponse {
        items: vec![ChannelFileItemDto {
            attachment: MessageAttachment {
                id: Uuid::new_v4().to_string(),
                name: "spec.pdf".to_string(),
                mime: "application/pdf".to_string(),
                size_bytes: 1024,
                media: None,
            },
            uploader_member_id: MEMBER.to_string(),
            message: FileMessageRefDto {
                id: Uuid::new_v4().to_string(),
                channel_id: CHANNEL.to_string(),
                channel_name: Some("general".to_string()),
                seq: 7,
                author_member_id: MEMBER.to_string(),
                created_at_ms: 1_700_000_000_000,
                root_id: None,
            },
        }],
        next_cursor: None,
        total: 1,
        total_capped: false,
    })
    .expect("serialize ChannelFileListResponse");
    assert!(files_json.get("items").is_some());
    assert!(files_json.get("nextCursor").is_some());
    assert!(files_json.get("total").is_some());
    assert!(files_json.get("totalCapped").is_some());
    assert!(files_json["items"][0].get("uploaderMemberId").is_some());
    assert!(files_json["items"][0]["message"].get("channelId").is_some());
    assert!(files_json["items"][0]["message"]
        .get("channelName")
        .is_some());
    assert!(files_json["items"][0]["message"].get("rootId").is_none());

    let cols_json = serde_json::to_value(FileCollectionListResponse {
        collections: vec![FileCollectionDto {
            id: Uuid::new_v4().to_string(),
            scope: "workspace".to_string(),
            channel_id: None,
            name: "Specs".to_string(),
            kind: "manual".to_string(),
            created_by_member_id: MEMBER.to_string(),
            revision: 1,
            created_at_ms: 1_700_000_000_000,
            updated_at_ms: 1_700_000_000_100,
            item_count: 1,
            items: vec![FileCollectionItemDto {
                id: Uuid::new_v4().to_string(),
                collection_id: Uuid::new_v4().to_string(),
                attachment: MessageAttachment {
                    id: Uuid::new_v4().to_string(),
                    name: "spec.pdf".to_string(),
                    mime: "application/pdf".to_string(),
                    size_bytes: 1024,
                    media: None,
                },
                uploader_member_id: MEMBER.to_string(),
                added_by_member_id: MEMBER.to_string(),
                confirmed_by_member_id: None,
                reason: None,
                added_at_ms: 1_700_000_000_050,
                message: FileMessageRefDto {
                    id: Uuid::new_v4().to_string(),
                    channel_id: CHANNEL.to_string(),
                    channel_name: None,
                    seq: 7,
                    author_member_id: MEMBER.to_string(),
                    created_at_ms: 1_700_000_000_000,
                    root_id: Some(Uuid::new_v4().to_string()),
                },
            }],
        }],
        next_cursor: None,
        total_collections: 1,
        total_items: 1,
    })
    .expect("serialize FileCollectionListResponse");
    assert!(cols_json.get("totalCollections").is_some());
    assert!(cols_json.get("totalItems").is_some());
    assert!(cols_json["collections"][0].get("channelId").is_none());
    assert!(cols_json["collections"][0]
        .get("createdByMemberId")
        .is_some());
    assert!(cols_json["collections"][0].get("itemCount").is_some());
    assert!(cols_json["collections"][0]["items"][0]
        .get("addedByMemberId")
        .is_some());
    assert!(cols_json["collections"][0]["items"][0]
        .get("confirmedByMemberId")
        .is_none());
    assert!(cols_json["collections"][0]["items"][0]
        .get("addedAtMs")
        .is_some());
}
