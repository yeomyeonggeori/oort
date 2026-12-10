//! File collections and channel file list read routes (ADR-0231 D1 · D6 · D7, #6648).
//!
//! ```text
//! GET /v1/workspaces/{ws}/channels/{ch}/files             — channel file list with filters
//! GET /v1/workspaces/{ws}/channels/{ch}/file-collections  — channel collections + readable items
//! GET /v1/workspaces/{ws}/file-collections                — workspace vault collections + readable items
//! ```
//!
//! ## Security invariants
//!
//! - **Person app session only**: every handler calls [`require_human`] and requires
//!   [`FullPersonSession`] before opening any transaction. None of the three paths appear in the
//!   agent allowlist, developer-token table, push-token allowlist, or signed work-host table.
//! - **Workspace feature switch (default OFF)**: `workspace.settings.file_collections` must be
//!   literal `true`; otherwise all three routes return `404` (`file_collections_disabled`) before
//!   checking channel existence.
//! - **Read-only snapshot transaction**: every query runs inside `REPEATABLE READ, READ ONLY` via
//!   [`momo_db::with_tenant_tx_prelude`] + [`momo_messaging::begin_preview_snapshot`] so totals
//!   and page rows come from one snapshot and writes are impossible.
//! - **Permission before count and order**: active workspace membership, live channel membership
//!   (`left_at IS NULL`), and per-message read floor (`history_from_seq`, layered over `message`
//!   RESTRICTIVE RLS) are applied before counting or sorting. Hidden channels and below-floor
//!   messages contribute 0 names and 0 counts.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use chrono::DateTime;
use momo_auth::Principal;
use momo_messaging::{
    active_workspace_role, begin_preview_snapshot, clamp_file_list_limit,
    decode_channel_file_cursor, decode_file_collection_cursor, encode_channel_file_cursor,
    encode_file_collection_cursor, list_channel_files_in_tx, list_collections_with_items_in_tx,
    load_channel_file_access_in_tx, normalize_file_search_query, ChannelFilePage,
    FileCollectionPage, FileCollectionScope, FileItemFilters, FileKindFilter, FileMessageRef,
    WorkspaceRole,
};
use momo_settings::{file_collections_enabled, read_workspace_settings};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{
    ChannelFileCollectionsQuery, ChannelFileItemDto, ChannelFileListResponse, ChannelFilesQuery,
    FileCollectionDto, FileCollectionItemDto, FileCollectionListResponse, FileMessageRefDto,
    WorkspaceFileCollectionsQuery,
};
use crate::error::ApiError;
use crate::routes::shared::{
    epoch_ms, path_uuid, require_human, settle_db, workspace_scope, DbRejectable,
};
use crate::AppState;

/// `error.code` returned with HTTP 404 while `workspace.settings.file_collections` is off.
pub const CODE_FILE_COLLECTIONS_DISABLED: &str = "file_collections_disabled";

const FILE_COLLECTIONS_PERSON_ONLY: &str = "file collections require a person's app session";

fn file_collections_disabled() -> ApiError {
    ApiError::coded(
        StatusCode::NOT_FOUND,
        CODE_FILE_COLLECTIONS_DISABLED,
        "file collections are disabled for this workspace",
    )
}

fn channel_not_found() -> ApiError {
    ApiError::not_found("channel not found")
}

fn parse_optional_kind(raw: Option<&str>) -> Result<Option<FileKindFilter>, ApiError> {
    match raw {
        None => Ok(None),
        Some(value) => FileKindFilter::parse(value).map(Some).ok_or_else(|| {
            ApiError::bad_request(
                "kind must be one of image, video, audio, document, archive, other",
            )
        }),
    }
}

fn parse_optional_uuid(raw: Option<&str>, message: &'static str) -> Result<Option<Uuid>, ApiError> {
    match raw {
        None => Ok(None),
        Some(value) => Uuid::parse_str(value.trim())
            .map(Some)
            .map_err(|_| ApiError::bad_request(message)),
    }
}

fn parse_optional_ms(raw: Option<&str>, message: &'static str) -> Result<Option<i64>, ApiError> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let ms = value
        .trim()
        .parse::<i64>()
        .map_err(|_| ApiError::bad_request(message))?;
    // Ensure both inclusive start and exclusive end (`ms + 1`) represent valid UTC timestamps so
    // extreme integers are rejected cleanly with 400 rather than silently dropping a date filter.
    let valid_start = DateTime::from_timestamp_millis(ms).is_some();
    let valid_end = ms
        .checked_add(1)
        .and_then(DateTime::from_timestamp_millis)
        .is_some();
    if !valid_start || !valid_end {
        return Err(ApiError::bad_request(message));
    }
    Ok(Some(ms))
}

fn parse_item_filters(
    origin_channel_id: Option<&str>,
    kind: Option<&str>,
    uploader_id: Option<&str>,
    from_ms: Option<&str>,
    to_ms: Option<&str>,
    q: Option<&str>,
) -> Result<FileItemFilters, ApiError> {
    let origin_channel_id = parse_optional_uuid(origin_channel_id, "invalid channelId")?;
    let kind = parse_optional_kind(kind)?;
    let uploader_member_id = parse_optional_uuid(uploader_id, "invalid uploaderId")?;
    let from_ms = parse_optional_ms(from_ms, "invalid fromMs")?;
    let to_ms = parse_optional_ms(to_ms, "invalid toMs")?;
    if let (Some(from), Some(to)) = (from_ms, to_ms) {
        if from > to {
            return Err(ApiError::bad_request(
                "fromMs must be less than or equal to toMs",
            ));
        }
    }
    let query = normalize_file_search_query(q).map_err(ApiError::bad_request)?;
    Ok(FileItemFilters {
        origin_channel_id,
        kind,
        uploader_member_id,
        from_ms,
        to_ms,
        query,
    })
}

fn message_ref_dto(r: FileMessageRef) -> FileMessageRefDto {
    FileMessageRefDto {
        id: r.id.to_string(),
        channel_id: r.channel_id.to_string(),
        channel_name: r.channel_name,
        seq: r.seq,
        author_member_id: r.author_member_id.to_string(),
        created_at_ms: epoch_ms(r.created_at),
        root_id: r.root_id.map(|id| id.to_string()),
    }
}

fn collection_page_dto(
    scope: FileCollectionScope,
    filters: &FileItemFilters,
    page: FileCollectionPage,
) -> FileCollectionListResponse {
    FileCollectionListResponse {
        collections: page
            .collections
            .into_iter()
            .map(|c| FileCollectionDto {
                id: c.id.to_string(),
                scope: c.scope,
                channel_id: c.channel_id.map(|id| id.to_string()),
                name: c.name,
                kind: c.kind,
                created_by_member_id: c.created_by_member_id.to_string(),
                revision: c.revision,
                created_at_ms: epoch_ms(c.created_at),
                updated_at_ms: epoch_ms(c.updated_at),
                item_count: c.item_count,
                items: c
                    .items
                    .into_iter()
                    .map(|item| FileCollectionItemDto {
                        id: item.id.to_string(),
                        collection_id: item.collection_id.to_string(),
                        attachment: item.attachment,
                        uploader_member_id: item.uploader_member_id.to_string(),
                        added_by_member_id: item.added_by_member_id.to_string(),
                        confirmed_by_member_id: item
                            .confirmed_by_member_id
                            .map(|id| id.to_string()),
                        reason: item.reason,
                        added_at_ms: epoch_ms(item.added_at),
                        message: message_ref_dto(item.message),
                    })
                    .collect(),
            })
            .collect(),
        next_cursor: page
            .next
            .map(|place| encode_file_collection_cursor(scope, filters, place)),
        total_collections: page.total_collections,
        total_items: page.total_items,
    }
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/files`
///
/// Lists completed attachments bound to live messages in `{ch}`, newest message first, with
/// optional filters (`kind`, `uploaderId`, `fromMs`, `toMs`, `q`). Excludes drafts, pending or
/// failed uploads, deleted messages, and messages below the caller's read floor.
pub async fn list_channel_files(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
    Query(query): Query<ChannelFilesQuery>,
) -> Result<Json<ChannelFileListResponse>, ApiError> {
    require_human(&principal, FILE_COLLECTIONS_PERSON_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(FILE_COLLECTIONS_PERSON_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let filters = parse_item_filters(
        None,
        query.kind.as_deref(),
        query.uploader_id.as_deref(),
        query.from_ms.as_deref(),
        query.to_ms.as_deref(),
        query.q.as_deref(),
    )?;
    let limit = clamp_file_list_limit(query.limit.as_deref());
    let after = match query.cursor.as_deref() {
        None => None,
        Some(raw) => Some(
            decode_channel_file_cursor(raw, channel_id, &filters)
                .ok_or_else(|| ApiError::bad_request("invalid cursor"))?,
        ),
    };
    let member_id = principal.member_id;
    let filters_tx = filters.clone();

    let outcome: DbRejectable<ChannelFilePage> = momo_db::with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |conn| Box::pin(begin_preview_snapshot(conn)),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden(
                        "active workspace membership required",
                    )));
                }
                let settings = read_workspace_settings(conn, workspace_id).await?;
                if !file_collections_enabled(settings.as_ref()) {
                    return Ok(Err(file_collections_disabled()));
                }
                if load_channel_file_access_in_tx(conn, workspace_id, channel_id, member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(channel_not_found()));
                }
                let page = list_channel_files_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    channel_id,
                    &filters_tx,
                    after,
                    limit,
                )
                .await?;
                Ok(Ok(page))
            })
        },
    )
    .await;
    let page = settle_db("file_collections.list_channel_files", outcome)?;

    Ok(Json(ChannelFileListResponse {
        items: page
            .items
            .into_iter()
            .map(|item| ChannelFileItemDto {
                attachment: item.attachment,
                uploader_member_id: item.uploader_member_id.to_string(),
                message: message_ref_dto(item.message),
            })
            .collect(),
        next_cursor: page
            .next
            .map(|place| encode_channel_file_cursor(channel_id, &filters, place)),
        total: page.total,
        total_capped: page.total_capped,
    }))
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/file-collections`
///
/// Lists named collections scoped to `{ch}` together with their readable items and origin message
/// references. Refuses non-members, former members, and DM/group DM channels with the same 404.
pub async fn list_channel_collections(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
    Query(query): Query<ChannelFileCollectionsQuery>,
) -> Result<Json<FileCollectionListResponse>, ApiError> {
    require_human(&principal, FILE_COLLECTIONS_PERSON_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(FILE_COLLECTIONS_PERSON_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let scope = FileCollectionScope::Channel(channel_id);
    let filters = parse_item_filters(
        None,
        query.kind.as_deref(),
        query.uploader_id.as_deref(),
        query.from_ms.as_deref(),
        query.to_ms.as_deref(),
        query.q.as_deref(),
    )?;
    let limit = clamp_file_list_limit(query.limit.as_deref());
    let item_limit = clamp_file_list_limit(query.item_limit.as_deref());
    let after = match query.cursor.as_deref() {
        None => None,
        Some(raw) => Some(
            decode_file_collection_cursor(raw, scope, &filters)
                .ok_or_else(|| ApiError::bad_request("invalid cursor"))?,
        ),
    };
    let member_id = principal.member_id;
    let filters_tx = filters.clone();

    let outcome: DbRejectable<FileCollectionPage> = momo_db::with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |conn| Box::pin(begin_preview_snapshot(conn)),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, member_id)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden(
                        "active workspace membership required",
                    )));
                }
                let settings = read_workspace_settings(conn, workspace_id).await?;
                if !file_collections_enabled(settings.as_ref()) {
                    return Ok(Err(file_collections_disabled()));
                }
                let Some(access) =
                    load_channel_file_access_in_tx(conn, workspace_id, channel_id, member_id)
                        .await?
                else {
                    return Ok(Err(channel_not_found()));
                };
                if !access.supports_collections() {
                    return Ok(Err(channel_not_found()));
                }
                let allow_empty_others = access.history_from_seq.is_none();
                let page = list_collections_with_items_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    scope,
                    allow_empty_others,
                    &filters_tx,
                    after,
                    limit,
                    item_limit,
                )
                .await?;
                Ok(Ok(page))
            })
        },
    )
    .await;
    let page = settle_db("file_collections.list_channel_collections", outcome)?;

    Ok(Json(collection_page_dto(scope, &filters, page)))
}

/// `GET /v1/workspaces/{ws}/file-collections`
///
/// Lists workspace vault collections together with only the items whose origin channel and origin
/// message the caller can currently read. Guests are refused with 403 (ADR-0231 D2).
pub async fn list_workspace_collections(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Query(query): Query<WorkspaceFileCollectionsQuery>,
) -> Result<Json<FileCollectionListResponse>, ApiError> {
    require_human(&principal, FILE_COLLECTIONS_PERSON_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(FILE_COLLECTIONS_PERSON_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let scope = FileCollectionScope::Workspace;
    let filters = parse_item_filters(
        query.channel_id.as_deref(),
        query.kind.as_deref(),
        query.uploader_id.as_deref(),
        query.from_ms.as_deref(),
        query.to_ms.as_deref(),
        query.q.as_deref(),
    )?;
    let limit = clamp_file_list_limit(query.limit.as_deref());
    let item_limit = clamp_file_list_limit(query.item_limit.as_deref());
    let after = match query.cursor.as_deref() {
        None => None,
        Some(raw) => Some(
            decode_file_collection_cursor(raw, scope, &filters)
                .ok_or_else(|| ApiError::bad_request("invalid cursor"))?,
        ),
    };
    let member_id = principal.member_id;
    let filters_tx = filters.clone();

    let outcome: DbRejectable<FileCollectionPage> = momo_db::with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |conn| Box::pin(begin_preview_snapshot(conn)),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                let Some(role) = active_workspace_role(conn, workspace_id, member_id).await? else {
                    return Ok(Err(ApiError::forbidden(
                        "active workspace membership required",
                    )));
                };
                let settings = read_workspace_settings(conn, workspace_id).await?;
                if !file_collections_enabled(settings.as_ref()) {
                    return Ok(Err(file_collections_disabled()));
                }
                if role == WorkspaceRole::Guest {
                    return Ok(Err(ApiError::forbidden(
                        "guests cannot access workspace file collections",
                    )));
                }
                let page = list_collections_with_items_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    scope,
                    true,
                    &filters_tx,
                    after,
                    limit,
                    item_limit,
                )
                .await?;
                Ok(Ok(page))
            })
        },
    )
    .await;
    let page = settle_db("file_collections.list_workspace_collections", outcome)?;

    Ok(Json(collection_page_dto(scope, &filters, page)))
}
