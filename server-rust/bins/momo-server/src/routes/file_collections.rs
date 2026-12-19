//! File collections, channel file list, and workspace vault original routes
//! (ADR-0231 D1 · D6 · D7 · 증보 #6249, #6648 · #6702).
//!
//! ```text
//! GET    /v1/workspaces/{ws}/channels/{ch}/files                     — channel file list with filters
//! GET    /v1/workspaces/{ws}/channels/{ch}/file-collections          — channel collections + readable items
//! GET    /v1/workspaces/{ws}/file-collections                        — workspace vault collections + readable items
//! GET    /v1/workspaces/{ws}/file-vault/originals                    — messageless workspace vault originals list
//! GET    /v1/workspaces/{ws}/file-vault/originals/{original}         — single messageless vault original metadata
//! GET    /v1/workspaces/{ws}/file-vault/originals/{original}/content — messageless vault original bytes
//! GET    /v1/workspaces/{ws}/file-vault/originals/{original}/deletion-check — delete authority & preview
//! DELETE /v1/workspaces/{ws}/file-vault/originals/{original}         — delete original & close references
//! ```
//!
//! ## Security invariants
//!
//! - **Person app session only**: every handler calls [`require_human`] and requires
//!   [`FullPersonSession`] before opening any transaction. None of the paths appear in the
//!   agent allowlist, developer-token table, push-token allowlist, or signed work-host table.
//! - **Workspace feature switch (default OFF)**: `workspace.settings.file_collections` must be
//!   literal `true`; otherwise all routes return `404` (`file_collections_disabled`) before
//!   checking channel or original existence.
//! - **Read-only snapshot transaction**: every read query runs inside `REPEATABLE READ, READ ONLY`
//!   via [`momo_db::with_tenant_tx_prelude`] + [`momo_messaging::begin_preview_snapshot`] so totals
//!   and page rows come from one snapshot and writes are impossible.
//! - **Permission before count and order**: active workspace membership, live channel membership
//!   (`left_at IS NULL`), non-guest rule for vault originals, and per-message read floor
//!   (`history_from_seq`, layered over `message` RESTRICTIVE RLS) are applied before counting or
//!   sorting. Hidden channels and below-floor messages contribute 0 names and 0 counts.

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::Response;
use axum::{Extension, Json};
use chrono::DateTime;
use momo_auth::Principal;
use momo_messaging::{
    active_workspace_role, begin_preview_snapshot, check_vault_original_deletion_in_tx,
    clamp_file_list_limit, decode_channel_file_cursor, decode_file_collection_cursor,
    decode_vault_original_cursor, delete_vault_original_in_tx, encode_channel_file_cursor,
    encode_file_collection_cursor, encode_vault_original_cursor, get_channel_file_policy_in_tx,
    list_channel_files_in_tx, list_collections_with_items_in_tx, list_vault_originals_in_tx,
    load_channel_file_access_in_tx, load_readable_vault_original_attachment_in_tx,
    load_readable_vault_original_in_tx, normalize_file_search_query,
    update_channel_file_policy_in_tx, Attachment, ChannelFilePage, ChannelFilePolicy,
    ChannelFilePolicyError, ChannelFilePolicyPatch, FileCollectionPage, FileCollectionScope,
    FileContentReadCeiling, FileExportScope, FileItemFilters, FileKindFilter, FileMessageRef,
    FileOrganizeMode, VaultDeleteCheckOutcome, VaultDeleteOutcome, VaultFileOriginRef,
    VaultFileOriginalFilters, VaultFileOriginalPage, VaultFileOriginalView, VaultFileSource,
    WorkspaceRole,
};
use momo_settings::{file_collections_enabled, read_workspace_settings};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{
    ChannelFileCollectionsQuery, ChannelFileItemDto, ChannelFileListResponse,
    ChannelFilePolicyResponse, ChannelFilesQuery, DeleteVaultFileOriginalResponse,
    FileCollectionDto, FileCollectionItemDto, FileCollectionListResponse, FileMessageRefDto,
    UpdateChannelFilePolicyRequest, VaultFileOriginRefDto, VaultFileOriginalDeletionCheckResponse,
    VaultFileOriginalDto, VaultFileOriginalListResponse, VaultFileOriginalsQuery,
    WorkspaceFileCollectionsQuery,
};
use crate::error::ApiError;
use crate::routes::shared::{
    audit_via_token_id, epoch_ms, path_uuid, require_human, settle_db, workspace_scope,
    DbRejectable,
};
use crate::AppState;

/// `error.code` returned with HTTP 404 while `workspace.settings.file_collections` is off.
pub const CODE_FILE_COLLECTIONS_DISABLED: &str = "file_collections_disabled";

/// `error.code` returned with HTTP 404 when a vault original does not exist, was deleted, or is
/// outside the caller's anchor-channel visibility boundary.
pub const CODE_VAULT_ORIGINAL_NOT_FOUND: &str = "vault_original_not_found";

/// `error.code` returned with HTTP 403 when the caller lacks authority to delete a vault original
/// (guest or ordinary anchor-channel member).
pub const CODE_VAULT_ORIGINAL_DELETE_FORBIDDEN: &str = "vault_original_delete_forbidden";

/// `error.code` returned with HTTP 403 when a workspace admin outside the anchor channel requests
/// fallback deletion while at least one primary deleter (uploader, channel admin, or workspace
/// admin inside the anchor channel) still exists.
pub const CODE_VAULT_ORIGINAL_DELETE_PRIMARY_PRESENT: &str =
    "vault_original_delete_primary_present";

/// `error.code` returned with HTTP 409 when slice-1 refuses confidential-only policy transitions.
pub const CODE_CONFIDENTIAL_TRANSITION_NOT_AVAILABLE: &str =
    "confidential_transition_not_available";

/// `error.code` returned with HTTP 409 when `expectedRevision` does not match the current row.
pub const CODE_POLICY_REVISION_CONFLICT: &str = "policy_revision_conflict";

/// `error.code` returned with HTTP 409 when patching an archived channel's file policy.
pub const CODE_CHANNEL_ARCHIVED: &str = "channel_archived";

/// `error.code` returned with HTTP 409 when `organizerAgentMemberId` is not an active seated agent.
pub const CODE_INVALID_ORGANIZER_AGENT: &str = "organizer_agent_not_in_channel";

const FILE_COLLECTIONS_PERSON_ONLY: &str = "file collections require a person's app session";

fn file_collections_disabled() -> ApiError {
    ApiError::coded(
        StatusCode::NOT_FOUND,
        CODE_FILE_COLLECTIONS_DISABLED,
        "file collections are disabled for this workspace",
    )
}

fn vault_original_not_found() -> ApiError {
    ApiError::coded(
        StatusCode::NOT_FOUND,
        CODE_VAULT_ORIGINAL_NOT_FOUND,
        "vault file original not found",
    )
}

fn vault_original_delete_forbidden() -> ApiError {
    ApiError::coded(
        StatusCode::FORBIDDEN,
        CODE_VAULT_ORIGINAL_DELETE_FORBIDDEN,
        "caller is not permitted to delete this vault file original",
    )
}

fn vault_original_delete_primary_present() -> ApiError {
    ApiError::coded(
        StatusCode::FORBIDDEN,
        CODE_VAULT_ORIGINAL_DELETE_PRIMARY_PRESENT,
        "a primary deleter is present in the anchor channel",
    )
}

fn channel_not_found() -> ApiError {
    ApiError::not_found("channel not found")
}

fn parse_optional_vault_source(raw: Option<&str>) -> Result<Option<VaultFileSource>, ApiError> {
    match raw {
        None => Ok(None),
        Some(value) => VaultFileSource::parse(value).map(Some).ok_or_else(|| {
            ApiError::bad_request("source must be one of direct_upload, zip_extract, drive_copy")
        }),
    }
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

fn vault_origin_ref_dto(v: VaultFileOriginRef) -> VaultFileOriginRefDto {
    VaultFileOriginRefDto {
        id: v.id.to_string(),
        source: v.source.as_wire().to_string(),
        anchor_channel_id: v.anchor_channel_id.to_string(),
        anchor_channel_name: v.anchor_channel_name,
        version_no: v.version_no,
        published_by_member_id: v.published_by_member_id.to_string(),
        published_by_active: v.published_by_active,
        published_at_ms: epoch_ms(v.published_at),
    }
}

fn vault_original_dto(v: VaultFileOriginalView) -> VaultFileOriginalDto {
    VaultFileOriginalDto {
        id: v.id.to_string(),
        source: v.source.as_wire().to_string(),
        anchor_channel_id: v.anchor_channel_id.to_string(),
        anchor_channel_name: v.anchor_channel_name,
        version_no: v.version_no,
        published_by_member_id: v.published_by_member_id.to_string(),
        published_by_active: v.published_by_active,
        published_at_ms: epoch_ms(v.published_at),
        attachment: v.attachment,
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
                        message: item.message.map(message_ref_dto),
                        vault_original: item.vault_original.map(vault_origin_ref_dto),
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

/// `GET /v1/workspaces/{ws}/file-vault/originals`
///
/// Lists active messageless workspace vault originals whose anchor channel the caller currently
/// belongs to as a non-guest human member (ADR-0231 증보 #6249 · #6702). Totals and `nextCursor`
/// count readable originals only.
pub async fn list_vault_originals(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Query(query): Query<VaultFileOriginalsQuery>,
) -> Result<Json<VaultFileOriginalListResponse>, ApiError> {
    require_human(&principal, FILE_COLLECTIONS_PERSON_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(FILE_COLLECTIONS_PERSON_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let anchor_channel_id = parse_optional_uuid(query.channel_id.as_deref(), "invalid channelId")?;
    let source = parse_optional_vault_source(query.source.as_deref())?;
    let kind = parse_optional_kind(query.kind.as_deref())?;
    let uploader_member_id =
        parse_optional_uuid(query.uploader_id.as_deref(), "invalid uploaderId")?;
    let from_ms = parse_optional_ms(query.from_ms.as_deref(), "invalid fromMs")?;
    let to_ms = parse_optional_ms(query.to_ms.as_deref(), "invalid toMs")?;
    if let (Some(from), Some(to)) = (from_ms, to_ms) {
        if from > to {
            return Err(ApiError::bad_request(
                "fromMs must be less than or equal to toMs",
            ));
        }
    }
    let search = normalize_file_search_query(query.q.as_deref()).map_err(ApiError::bad_request)?;
    let filters = VaultFileOriginalFilters {
        anchor_channel_id,
        source,
        kind,
        uploader_member_id,
        from_ms,
        to_ms,
        query: search,
    };
    let limit = clamp_file_list_limit(query.limit.as_deref());
    let after = match query.cursor.as_deref() {
        None => None,
        Some(raw) => Some(
            decode_vault_original_cursor(raw, workspace_id, &filters)
                .ok_or_else(|| ApiError::bad_request("invalid cursor"))?,
        ),
    };
    let member_id = principal.member_id;
    let filters_tx = filters.clone();

    let outcome: DbRejectable<VaultFileOriginalPage> = momo_db::with_tenant_tx_prelude(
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
                let page = list_vault_originals_in_tx(
                    conn,
                    workspace_id,
                    member_id,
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
    let page = settle_db("file_collections.list_vault_originals", outcome)?;

    Ok(Json(VaultFileOriginalListResponse {
        items: page.items.into_iter().map(vault_original_dto).collect(),
        next_cursor: page
            .next
            .map(|place| encode_vault_original_cursor(workspace_id, &filters, place)),
        total: page.total,
    }))
}

/// `GET /v1/workspaces/{ws}/file-vault/originals/{original}`
///
/// Reads metadata for one active messageless workspace vault original if and only if the caller
/// is currently a non-guest human member of its anchor channel.
pub async fn get_vault_original(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, original)): Path<(String, String)>,
) -> Result<Json<VaultFileOriginalDto>, ApiError> {
    require_human(&principal, FILE_COLLECTIONS_PERSON_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(FILE_COLLECTIONS_PERSON_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let original_id = path_uuid(&original, "invalid original id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<VaultFileOriginalView> = momo_db::with_tenant_tx_prelude(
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
                match load_readable_vault_original_in_tx(conn, workspace_id, member_id, original_id)
                    .await?
                {
                    Some(view) => Ok(Ok(view)),
                    None => Ok(Err(vault_original_not_found())),
                }
            })
        },
    )
    .await;
    let view = settle_db("file_collections.get_vault_original", outcome)?;
    Ok(Json(vault_original_dto(view)))
}

/// `GET /v1/workspaces/{ws}/file-vault/originals/{original}/content`
///
/// Streams the stored bytes of one active messageless workspace vault original if and only if the
/// caller is currently a non-guest human member of its anchor channel. `Range` headers are read
/// only after authentication, workspace switch, and anchor-channel authorization succeed.
pub async fn vault_original_content(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, original)): Path<(String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    require_human(&principal, FILE_COLLECTIONS_PERSON_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(FILE_COLLECTIONS_PERSON_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let original_id = path_uuid(&original, "invalid original id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<Attachment> = momo_db::with_tenant_tx_prelude(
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
                match load_readable_vault_original_attachment_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    original_id,
                )
                .await?
                {
                    Some(attachment) => Ok(Ok(attachment)),
                    None => Ok(Err(vault_original_not_found())),
                }
            })
        },
    )
    .await;
    let attachment = settle_db("file_collections.vault_original_content", outcome)?;
    let Some(drive_file_id) = attachment
        .drive_file_id
        .clone()
        .filter(|_| attachment.status == "complete")
    else {
        return Err(vault_original_not_found());
    };

    crate::routes::attachment_bytes::respond(
        &*state.drive,
        &attachment,
        &drive_file_id,
        &headers,
        method == Method::HEAD,
    )
    .await
}

/// `GET /v1/workspaces/{ws}/file-vault/originals/{original}/deletion-check`
///
/// Checks deletion eligibility and returns confirmation metadata for one active messageless
/// workspace vault original (ADR-0231 증보 #6249 나 · #6702 AC-6/AC-7).
///
/// For `workspace_admin_fallback` (when all 3 primary deleters are absent), file name and anchor
/// channel name are strictly omitted.
pub async fn check_vault_original_deletion(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, original)): Path<(String, String)>,
) -> Result<Json<VaultFileOriginalDeletionCheckResponse>, ApiError> {
    require_human(&principal, FILE_COLLECTIONS_PERSON_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(FILE_COLLECTIONS_PERSON_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let original_id = path_uuid(&original, "invalid original id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<VaultDeleteCheckOutcome> = momo_db::with_tenant_tx_prelude(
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
                    return Ok(Err(vault_original_delete_forbidden()));
                }
                let check =
                    check_vault_original_deletion_in_tx(conn, workspace_id, member_id, original_id)
                        .await?;
                Ok(Ok(check))
            })
        },
    )
    .await;
    let check = settle_db("file_collections.check_vault_original_deletion", outcome)?;
    match check {
        VaultDeleteCheckOutcome::Allowed {
            original_id,
            version_no,
            mode,
            open_reference_count,
            file_name,
            anchor_channel_id,
            anchor_channel_name,
        } => Ok(Json(VaultFileOriginalDeletionCheckResponse {
            original_id: original_id.to_string(),
            version_no,
            can_delete: true,
            mode: mode.as_wire().to_string(),
            open_reference_count,
            file_name,
            anchor_channel_id: anchor_channel_id.map(|id| id.to_string()),
            anchor_channel_name,
        })),
        VaultDeleteCheckOutcome::RefusePrimaryDeleterPresent => {
            Err(vault_original_delete_primary_present())
        }
        VaultDeleteCheckOutcome::RefuseForbidden => Err(vault_original_delete_forbidden()),
        VaultDeleteCheckOutcome::NotFound => Err(vault_original_not_found()),
    }
}

/// `DELETE /v1/workspaces/{ws}/file-vault/originals/{original}`
///
/// Deletes one active messageless workspace vault original, closes all open collection references
/// for that version, and writes one change-log row carrying actor, timestamp, and version
/// (ADR-0231 증보 #6249 1절 · 나 · #6702 AC-6/AC-7/AC-8). The response never contains file name
/// or anchor channel name.
pub async fn delete_vault_original(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, original)): Path<(String, String)>,
) -> Result<Json<DeleteVaultFileOriginalResponse>, ApiError> {
    require_human(&principal, FILE_COLLECTIONS_PERSON_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(FILE_COLLECTIONS_PERSON_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let original_id = path_uuid(&original, "invalid original id")?;
    let member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<VaultDeleteOutcome> =
        momo_db::with_tenant_tx(&state.pool, workspace_id, move |conn| {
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
                    return Ok(Err(vault_original_delete_forbidden()));
                }
                let deleted = delete_vault_original_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    original_id,
                    via_token_id,
                )
                .await?;
                Ok(Ok(deleted))
            })
        })
        .await;
    let deleted = settle_db("file_collections.delete_vault_original", outcome)?;
    match deleted {
        VaultDeleteOutcome::Deleted {
            original_id,
            version_no,
            deleted_at,
            closed_reference_count,
            mode,
        } => Ok(Json(DeleteVaultFileOriginalResponse {
            original_id: original_id.to_string(),
            version_no,
            deleted_at_ms: epoch_ms(deleted_at),
            closed_reference_count,
            mode: mode.as_wire().to_string(),
        })),
        VaultDeleteOutcome::RefusePrimaryDeleterPresent => {
            Err(vault_original_delete_primary_present())
        }
        VaultDeleteOutcome::RefuseForbidden => Err(vault_original_delete_forbidden()),
        VaultDeleteOutcome::NotFound => Err(vault_original_not_found()),
    }
}

fn channel_file_policy_dto(policy: ChannelFilePolicy) -> ChannelFilePolicyResponse {
    ChannelFilePolicyResponse {
        channel_id: policy.channel_id.to_string(),
        export_scope: policy.export_scope.as_wire().to_string(),
        content_read_ceiling: policy.content_read_ceiling.as_wire().to_string(),
        is_confidential: policy.is_confidential,
        organize_mode: policy.organize_mode.as_wire().to_string(),
        organizer_agent_member_id: policy.organizer_agent_member_id.map(|id| id.to_string()),
        new_attachment_metadata_read: policy.new_attachment_metadata_read,
        allow_exception_requests: policy.allow_exception_requests,
        weekly_digest_enabled: policy.weekly_digest_enabled,
        revision: policy.revision,
        updated_by_member_id: policy.updated_by_member_id.map(|id| id.to_string()),
        updated_at_ms: policy.updated_at.map(epoch_ms),
    }
}

fn parse_channel_file_policy_patch(bytes: &[u8]) -> Result<ChannelFilePolicyPatch, ApiError> {
    let req: UpdateChannelFilePolicyRequest = serde_json::from_slice(bytes)
        .map_err(|_| ApiError::bad_request("invalid channel file policy request body"))?;
    if req.expected_revision < 0 {
        return Err(ApiError::bad_request("expectedRevision must be >= 0"));
    }
    let export_scope = match req.export_scope.as_deref() {
        None => None,
        Some(v) => Some(FileExportScope::parse(v).ok_or_else(|| {
            ApiError::bad_request("exportScope must be workspace or channel_only")
        })?),
    };
    let content_read_ceiling = match req.content_read_ceiling.as_deref() {
        None => None,
        Some(v) => Some(FileContentReadCeiling::parse(v).ok_or_else(|| {
            ApiError::bad_request(
                "contentReadCeiling must be none, granted_collections, or all_attachments",
            )
        })?),
    };
    let organize_mode = match req.organize_mode.as_deref() {
        None => None,
        Some(v) => Some(FileOrganizeMode::parse(v).ok_or_else(|| {
            ApiError::bad_request(
                "organizeMode must be off, on_ask, suggest_confirm, auto_collect, or suggest_by_name",
            )
        })?),
    };
    let organizer_agent_member_id = match req.organizer_agent_member_id {
        None => None,
        Some(None) => Some(None),
        Some(Some(raw)) => {
            Some(Some(Uuid::parse_str(raw.trim()).map_err(|_| {
                ApiError::bad_request("invalid organizerAgentMemberId")
            })?))
        }
    };
    let patch = ChannelFilePolicyPatch {
        expected_revision: req.expected_revision,
        export_scope,
        content_read_ceiling,
        is_confidential: req.is_confidential,
        organize_mode,
        organizer_agent_member_id,
        new_attachment_metadata_read: req.new_attachment_metadata_read,
        allow_exception_requests: req.allow_exception_requests,
        weekly_digest_enabled: req.weekly_digest_enabled,
    };
    if !patch.has_any_field() {
        return Err(ApiError::bad_request(
            "at least one policy field must be provided",
        ));
    }
    Ok(patch)
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/file-policy`
///
/// Reads the effective file policy for `{ch}` (virtual defaults when no row exists).
/// Refuses non-members, former members, and DM/group DMs with the same 404 (`channel not found`).
pub async fn get_channel_file_policy(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
) -> Result<Json<ChannelFilePolicyResponse>, ApiError> {
    require_human(&principal, FILE_COLLECTIONS_PERSON_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(FILE_COLLECTIONS_PERSON_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<ChannelFilePolicy> = momo_db::with_tenant_tx_prelude(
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
                let Some(policy) =
                    get_channel_file_policy_in_tx(conn, workspace_id, channel_id, member_id)
                        .await?
                else {
                    return Ok(Err(channel_not_found()));
                };
                Ok(Ok(policy))
            })
        },
    )
    .await;
    let policy = settle_db("file_collections.get_channel_file_policy", outcome)?;
    Ok(Json(channel_file_policy_dto(policy)))
}

/// `PATCH /v1/workspaces/{ws}/channels/{ch}/file-policy`
///
/// Updates `{ch}`'s file policy with optimistic concurrency (`expectedRevision`) and change-log
/// recording in `file_collection_event`. Allowed only for the channel's admin or a workspace admin
/// who is currently a member of `{ch}`.
pub async fn patch_channel_file_policy(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
    body: Bytes,
) -> Result<Json<ChannelFilePolicyResponse>, ApiError> {
    require_human(&principal, FILE_COLLECTIONS_PERSON_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(FILE_COLLECTIONS_PERSON_ONLY));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let patch = parse_channel_file_policy_patch(&body)?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<ChannelFilePolicy> =
        momo_db::with_tenant_tx(&state.pool, workspace_id, move |conn| {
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
                match update_channel_file_policy_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    member_id,
                    patch,
                )
                .await
                {
                    Ok(policy) => Ok(Ok(policy)),
                    Err(ChannelFilePolicyError::ChannelNotFound) => Ok(Err(channel_not_found())),
                    Err(ChannelFilePolicyError::Forbidden) => Ok(Err(ApiError::forbidden(
                        "channel file policy requires a channel admin or in-channel workspace admin",
                    ))),
                    Err(ChannelFilePolicyError::ChannelArchived) => Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        CODE_CHANNEL_ARCHIVED,
                        "archived channel file policy is read-only",
                    ))),
                    Err(ChannelFilePolicyError::ConfidentialTransitionNotAvailable) => {
                        Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_CONFIDENTIAL_TRANSITION_NOT_AVAILABLE,
                            "confidential channel transitions are not enabled in this slice",
                        )))
                    }
                    Err(ChannelFilePolicyError::RevisionConflict) => Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        CODE_POLICY_REVISION_CONFLICT,
                        "channel file policy revision conflict",
                    ))),
                    Err(ChannelFilePolicyError::InvalidOrganizerAgent) => Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        CODE_INVALID_ORGANIZER_AGENT,
                        "organizer agent must be an active agent seated in this channel",
                    ))),
                    Err(ChannelFilePolicyError::EmptyPatch) => Ok(Err(ApiError::bad_request(
                        "at least one policy field must be provided",
                    ))),
                    Err(ChannelFilePolicyError::Db(err)) => Err(err),
                }
            })
        })
        .await;
    let policy = settle_db("file_collections.patch_channel_file_policy", outcome)?;
    Ok(Json(channel_file_policy_dto(policy)))
}
