//! Team memory v2 — digest / receipt reads and settings (#3164 / ADR-0196).
//!
//! ```text
//! GET   /v1/workspaces/{ws}/channels/{ch}/memory/digests   missed-conversation list
//! GET   /v1/workspaces/{ws}/memory/digests/{id}            one digest (+ evidence)
//! GET   /v1/workspaces/{ws}/agent-runs/{run}/memory-receipt  「기억 n개 참고」 chip
//! GET   /v1/workspaces/{ws}/channels/{ch}/memory/proposals   「기억해 둘게요」 cards of a channel (#3169)
//! POST  /v1/workspaces/{ws}/memory/proposals/{id}/accept     a person accepts → a confirmed item
//! POST  /v1/workspaces/{ws}/memory/proposals/{id}/reject     a person says no
//! GET   /v1/workspaces/{ws}/memory/settings                switches the caller may see
//! PATCH /v1/workspaces/{ws}/memory/settings                workspace switch (admin)
//! PATCH /v1/workspaces/{ws}/channels/{ch}/memory/settings  channel exclude / pause (admin)
//! PATCH /v1/workspaces/{ws}/memory/settings/me             personal pause (self)
//! GET   /v1/workspaces/{ws}/memory/notice                  what memory sends to which provider (any member, #3212)
//! POST  /v1/workspaces/{ws}/memory/reset                   erase all memory of the workspace (owner/admin, #3212)
//!
//! GET    /v1/workspaces/{ws}/memory/items                  memory browser list / search   (#3208)
//! GET    /v1/workspaces/{ws}/memory/items/{id}             one item (+ evidence back-links)
//! GET    /v1/workspaces/{ws}/memory/items/{id}/evidence    source messages of an item
//! GET    /v1/workspaces/{ws}/memory/items/{id}/events      lifecycle ledger of an item
//! PATCH  /v1/workspaces/{ws}/memory/items/{id}             edit  (new item supersedes the old)
//! DELETE /v1/workspaces/{ws}/memory/items/{id}             forget (permanent delete)
//!
//! GET    /v1/workspaces/{ws}/channels/{ch}/memory/topics   channel topics (behind MEMORY_TOPIC_READ_ENABLED, #6504)
//! GET    /v1/workspaces/{ws}/memory/topics                 readable topics grouped by channel (#6504)
//! GET    /v1/workspaces/{ws}/memory/topics/{id}            one topic (name · count · summary · evidence, #6504)
//! GET    /v1/workspaces/{ws}/memory/topics/{id}/evidence   re-checked evidence links of a topic (#6504)
//! ```
//!
//! Human only. **The database decides visibility**: each transaction sets
//! `app.workspace_id` (tenant guard) and `app.member_id` ([`memory_tenant_tx`]) and
//! the `mem_*` row-level-security policies of migration 100 filter every read and
//! authorize every settings write. This module adds no permission filter of its
//! own (ADR-0196 D5/D6) — a row the policy hides is simply absent, which is why a
//! non-member of a channel sees an empty list and a hidden digest is a 404
//! indistinguishable from a missing one. The one check here is the liveness of
//! the caller's own membership (a suspended member is refused with 403, exactly as
//! the reminder routes do), because RLS alone would answer such a caller an empty
//! 200.
//!
//! Settings writes are upserts so that a policy denial surfaces as SQLSTATE
//! `42501`, which [`settle_mem`] maps to 403 (23514 → 422, 23505 → 409, 23503 →
//! 404). Every write is audited in the same transaction.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use momo_auth::{active_workspace_role, Principal, WorkspaceRole};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{DbError, PgConnection, PgPool};
use momo_messaging::{
    accept_proposal_in_tx, bind_mem_reader_guc, clamp_mem_digest_limit, clamp_mem_item_limit,
    clamp_mem_proposal_limit, clamp_mem_topic_limit, digests_by_ids_in_tx, edit_item_in_tx,
    event_target_in_tx, evidence_for_digests_in_tx, evidence_for_items_in_tx, forget_item_in_tx,
    get_digest_in_tx, get_item_in_tx, get_proposal_in_tx, get_serving_in_tx, get_topic_in_tx,
    items_by_ids_in_tx, last_read_seq_in_tx, list_digests_in_tx, list_item_events_in_tx,
    list_items_in_tx, list_proposals_in_tx, list_settings_in_tx, list_topics_in_tx,
    open_topic_evidence_in_tx, reject_proposal_in_tx, reset_workspace_in_tx,
    revert_consolidation_in_tx, search_item_rows_in_tx, summarized_through_seq_in_tx,
    summary_provider_in_tx, upsert_channel_settings_in_tx, upsert_member_settings_in_tx,
    upsert_workspace_settings_in_tx, DigestListFilter, ItemListFilter, ItemStatus, MemDigest,
    MemEvidence, MemItem, MemItemBrief, MemItemEvent, MemItemEvidence, MemProposal, MemResetCounts,
    MemServing, MemSettingsRow, MemTopicEvidenceRef, MemTopicRead, ProposalListFilter,
    TopicListFilter, MEM_ITEM_KINDS,
};
use momo_settings::crypto::{open_domain, seal_domain};
use momo_settings::{automated_work_key, list_workspace_team_keys_in_tx, redacted_endpoint_label};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::ApiError;
use crate::routes::shared::{
    audit_via_token_id, epoch_ms, futures_box, path_uuid, require_human, workspace_scope,
    DbRejectable,
};
use crate::AppState;

const HUMAN_ONLY: &str = "team memory requires a human bearer";
const DIGEST_NOT_FOUND: &str = "digest not found";
const RECEIPT_NOT_FOUND: &str = "receipt not found";

// ---------------------------------------------------------------------------
// transaction + error mapping
// ---------------------------------------------------------------------------

/// A tenant transaction that has also bound `app.member_id` (LOCAL scope, unwound
/// with the transaction — a pooled connection never keeps it). The binding is the
/// first statement of the body; the tenant guard already set `app.workspace_id`.
async fn memory_tenant_tx<T, F>(
    pool: &PgPool,
    workspace_id: Uuid,
    member_id: Uuid,
    body: F,
) -> Result<T, DbError>
where
    T: Send,
    F: for<'c> FnOnce(&'c mut PgConnection) -> futures_box::BoxFuture<'c, Result<T, DbError>>
        + Send,
{
    // `after_guc` runs right after `app.workspace_id` is bound and before the body,
    // so no `mem_*` statement can precede the member binding.
    momo_db::with_tenant_tx_prelude::<T, DbError, _, _, _>(
        pool,
        workspace_id,
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| Box::pin(async move { bind_mem_reader_guc(conn, member_id).await }),
        body,
    )
    .await
}

/// SQLSTATE → HTTP for the memory surface. Kept local: the global `db_error` is
/// shared by every route and must not learn memory's policy codes.
fn mem_db_error(context: &str, error: DbError) -> ApiError {
    if let DbError::Sqlx(momo_db::sqlx::Error::Database(db)) = &error {
        match db.code().as_deref() {
            // insufficient_privilege — an RLS USING / WITH CHECK denial.
            Some("42501") => {
                return ApiError::forbidden("not allowed to change this memory setting")
            }
            // check_violation — a value the schema rejects.
            Some("23514") => {
                return ApiError::new(
                    axum::http::StatusCode::UNPROCESSABLE_ENTITY,
                    "memory setting value is not allowed",
                )
            }
            // unique_violation — a concurrent first write of the same row.
            Some("23505") => {
                return ApiError::new(
                    axum::http::StatusCode::CONFLICT,
                    "memory setting was changed concurrently",
                )
            }
            // foreign_key_violation — the target (channel/member) does not exist.
            Some("23503") => return ApiError::not_found("memory target not found"),
            _ => {}
        }
    }
    ApiError::internal(context, error)
}

fn settle_mem<T>(context: &str, outcome: DbRejectable<T>) -> Result<T, ApiError> {
    match outcome {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(rejection)) => Err(rejection),
        Err(error) => Err(mem_db_error(context, error)),
    }
}

/// The caller must still be an active workspace member. RLS alone would answer a
/// suspended caller an empty 200 (the read functions require an active viewer).
async fn require_live_human(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Result<(), ApiError>, DbError> {
    if active_workspace_role(conn, workspace_id, member_id)
        .await?
        .is_none()
    {
        return Ok(Err(ApiError::forbidden("active human membership required")));
    }
    Ok(Ok(()))
}

// ---------------------------------------------------------------------------
// wire types
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceDto {
    pub message_id: String,
    pub channel_id: String,
    pub seq: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestDto {
    pub id: String,
    pub channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_root_id: Option<String>,
    pub level: String,
    pub from_seq: i64,
    pub to_seq: i64,
    pub body: String,
    pub source_count: i32,
    /// Workspace owner/admin only (#8097): the digest does not say which row's model wrote it, and the
    /// `team_agent` row's is theirs alone (ADR-0229 D-3).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub created_at_ms: i64,
    pub evidence: Vec<EvidenceDto>,
}

fn digest_dto(digest: &MemDigest, evidence: &[MemEvidence], show_model: bool) -> DigestDto {
    DigestDto {
        id: digest.id.to_string(),
        channel_id: digest.channel_id.to_string(),
        thread_root_id: digest.thread_root_id.map(|id| id.to_string()),
        level: digest.level.clone(),
        from_seq: digest.from_seq,
        to_seq: digest.to_seq,
        body: digest.body.clone(),
        source_count: digest.source_count,
        model: digest.model.clone().filter(|_| show_model),
        created_at_ms: epoch_ms(digest.created_at),
        evidence: evidence
            .iter()
            .filter(|link| link.digest_id == digest.id)
            .map(|link| EvidenceDto {
                message_id: link.message_id.to_string(),
                channel_id: link.channel_id.to_string(),
                seq: link.seq,
            })
            .collect(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDigestsQuery {
    #[serde(default)]
    pub level: Option<String>,
    #[serde(default)]
    pub thread_root_id: Option<String>,
    #[serde(default)]
    pub since_seq: Option<String>,
    #[serde(default)]
    pub since_last_read: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestListResponse {
    pub digests: Vec<DigestDto>,
    /// Digests returned reach past this channel seq (`toSeq > afterSeq`): the
    /// larger of `sinceSeq` and, with `sinceLastRead`, the caller's read cursor.
    pub after_seq: i64,
    /// How far the summary worker has processed the channel; absent when it has
    /// not started (or the channel is unreadable). Lets a client tell "nothing
    /// to summarize" from "not summarized yet".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summarized_through_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestResponse {
    pub digest: DigestDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_reason: Option<String>,
    pub run_id: String,
    pub channel_id: String,
    /// Everything the run was served (digests + items) — the chip's `n`.
    pub served_count: i32,
    /// Ids of the served digests the caller can read today.
    pub digest_ids: Vec<String>,
    /// Those digests, with evidence, for the popover.
    pub digests: Vec<DigestDto>,
    /// Ids of the served items the caller can read today (#3169).
    pub item_ids: Vec<String>,
    /// Those items, for the popover. Items the caller can no longer read are absent.
    pub items: Vec<ReceiptItemDto>,
    /// Requester only, count only (ADR-0196 D7); absent for everyone else.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub withheld_count: Option<i32>,
    pub budget_chars: i32,
    pub used_chars: i32,
    pub created_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptItemDto {
    pub id: String,
    pub channel_id: String,
    pub kind: String,
    pub origin: String,
    pub body: String,
    pub valid_from_ms: i64,
    pub source_count: i32,
}

fn receipt_item_dto(item: &MemItemBrief) -> ReceiptItemDto {
    ReceiptItemDto {
        id: item.id.to_string(),
        channel_id: item.channel_id.to_string(),
        kind: item.kind.clone(),
        origin: item.origin.clone(),
        body: item.body.clone(),
        valid_from_ms: epoch_ms(item.valid_from),
        source_count: item.source_count,
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptResponse {
    pub receipt: ReceiptDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMemorySettingsDto {
    pub enabled: bool,
    pub paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub daily_token_cap: Option<i32>,
    /// Read only. Bumped by a memory reset; the reset itself is not exposed here.
    pub reset_epoch: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelMemorySettingsDto {
    pub channel_id: String,
    pub excluded: bool,
    pub paused: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberMemorySettingsDto {
    pub paused: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryOperatorSwitchesDto {
    pub read_tools_enabled: bool,
    pub off_server_delivery_enabled: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySettingsResponse {
    pub workspace: WorkspaceMemorySettingsDto,
    /// Channels with an explicit row that the caller can read.
    pub channels: Vec<ChannelMemorySettingsDto>,
    pub me: MemberMemorySettingsDto,
    /// Workspace owner/admin only (#7377): whether the operator enabled memory read tools and
    /// off-server delivery so the UI can distinguish "운영자가 아직 켜지 않음". Omitted for
    /// ordinary members (including channel-only admins) and guests.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operator_switches: Option<MemoryOperatorSwitchesDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchWorkspaceSettingsRequest {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub paused: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchChannelSettingsRequest {
    #[serde(default)]
    pub excluded: Option<bool>,
    #[serde(default)]
    pub paused: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchMemberSettingsRequest {
    pub paused: bool,
}

fn workspace_settings_dto(row: Option<&MemSettingsRow>) -> WorkspaceMemorySettingsDto {
    match row {
        Some(row) => WorkspaceMemorySettingsDto {
            enabled: row.enabled,
            paused: row.paused,
            daily_token_cap: row.daily_token_cap,
            reset_epoch: row.reset_epoch,
        },
        // ADR-0196 D9: no row = the defaults (on, not paused, epoch 0).
        None => WorkspaceMemorySettingsDto {
            enabled: true,
            paused: false,
            daily_token_cap: None,
            reset_epoch: 0,
        },
    }
}

fn channel_settings_dto(row: &MemSettingsRow) -> Option<ChannelMemorySettingsDto> {
    Some(ChannelMemorySettingsDto {
        channel_id: row.channel_id?.to_string(),
        excluded: row.excluded,
        paused: row.paused,
    })
}

// ---------------------------------------------------------------------------
// digests
// ---------------------------------------------------------------------------

/// `"<toSeq>.<digestId>"` — the last digest of the previous page.
fn parse_cursor(raw: &str) -> Result<(i64, Uuid), ApiError> {
    let invalid = || ApiError::bad_request("invalid memory cursor");
    let (seq, id) = raw.split_once('.').ok_or_else(invalid)?;
    Ok((
        seq.parse::<i64>().map_err(|_| invalid())?,
        Uuid::parse_str(id).map_err(|_| invalid())?,
    ))
}

fn parse_bool(raw: Option<&str>, name: &'static str) -> Result<bool, ApiError> {
    match raw.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(false),
        Some("true") | Some("1") => Ok(true),
        Some("false") | Some("0") => Ok(false),
        Some(_) => Err(ApiError::bad_request(format!(
            "{name} must be true or false"
        ))),
    }
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/memory/digests`
///
/// Digests of one channel (or, with `threadRootId`, one thread), newest first.
/// `sinceLastRead=true` anchors at the caller's own read cursor — the
/// missed-conversation shape. A channel the caller cannot read is an empty list,
/// not an error (the read policy hides the rows; existence is not confirmed).
pub async fn list_digests(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
    Query(query): Query<ListDigestsQuery>,
) -> Result<Json<DigestListResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let level = match query
        .level
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        None => None,
        Some(level @ ("window" | "day" | "week")) => Some(level.to_string()),
        Some(_) => return Err(ApiError::bad_request("level must be window, day or week")),
    };
    let thread_root_id = match query
        .thread_root_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        Some(raw) => Some(path_uuid(raw, "invalid thread root id")?),
        None => None,
    };
    let since_seq = match query
        .since_seq
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        Some(raw) => raw
            .parse::<i64>()
            .ok()
            .filter(|seq| *seq >= 0)
            .ok_or_else(|| ApiError::bad_request("sinceSeq must be a non-negative integer"))?,
        None => 0,
    };
    let since_last_read = parse_bool(query.since_last_read.as_deref(), "sinceLastRead")?;
    let before = match query
        .cursor
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        Some(raw) => Some(parse_cursor(raw)?),
        None => None,
    };
    let limit = clamp_mem_digest_limit(query.limit.as_deref().and_then(|raw| raw.parse().ok()));
    let member_id = principal.member_id;

    let outcome: DbRejectable<DigestListResponse> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                let Some(role) = active_workspace_role(conn, workspace_id, member_id).await? else {
                    return Ok(Err(ApiError::forbidden("active human membership required")));
                };
                let after_seq = if since_last_read {
                    since_seq.max(last_read_seq_in_tx(conn, channel_id, member_id).await?)
                } else {
                    since_seq
                };
                let mut rows = list_digests_in_tx(
                    conn,
                    &DigestListFilter {
                        channel_id,
                        thread_root_id,
                        level: level.as_deref(),
                        after_seq,
                        before,
                        limit: limit + 1,
                    },
                )
                .await?;
                let next_cursor = if rows.len() as i64 > limit {
                    rows.pop();
                    rows.last().map(|row| format!("{}.{}", row.to_seq, row.id))
                } else {
                    None
                };
                let ids: Vec<Uuid> = rows.iter().map(|row| row.id).collect();
                let evidence = evidence_for_digests_in_tx(conn, &ids).await?;
                let summarized_through_seq = summarized_through_seq_in_tx(conn, channel_id).await?;
                Ok(Ok(DigestListResponse {
                    digests: rows
                        .iter()
                        .map(|row| digest_dto(row, &evidence, role.is_admin()))
                        .collect(),
                    after_seq,
                    summarized_through_seq,
                    next_cursor,
                }))
            })
        })
        .await;

    Ok(Json(settle_mem("memory.list_digests", outcome)?))
}

/// `GET /v1/workspaces/{ws}/memory/digests/{id}`
pub async fn get_digest(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, digest)): Path<(String, String)>,
) -> Result<Json<DigestResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let digest_id = path_uuid(&digest, "invalid digest id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<DigestDto> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                let Some(role) = active_workspace_role(conn, workspace_id, member_id).await? else {
                    return Ok(Err(ApiError::forbidden("active human membership required")));
                };
                let Some(found) = get_digest_in_tx(conn, digest_id).await? else {
                    return Ok(Err(ApiError::not_found(DIGEST_NOT_FOUND)));
                };
                let evidence = evidence_for_digests_in_tx(conn, &[found.id]).await?;
                Ok(Ok(digest_dto(&found, &evidence, role.is_admin())))
            })
        })
        .await;

    Ok(Json(DigestResponse {
        digest: settle_mem("memory.get_digest", outcome)?,
    }))
}

/// A receipt with what it names, all read under the caller's row-level security, and the caller's role.
type ReceiptParts = (
    MemServing,
    Vec<MemDigest>,
    Vec<MemEvidence>,
    Vec<MemItemBrief>,
    WorkspaceRole,
);

/// `GET /v1/workspaces/{ws}/agent-runs/{run}/memory-receipt`
pub async fn get_receipt(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, run)): Path<(String, String)>,
) -> Result<Json<ReceiptResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let run_id = path_uuid(&run, "invalid run id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<ReceiptParts> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                let Some(role) = active_workspace_role(conn, workspace_id, member_id).await? else {
                    return Ok(Err(ApiError::forbidden("active human membership required")));
                };
                let Some(serving) = get_serving_in_tx(conn, run_id).await? else {
                    return Ok(Err(ApiError::not_found(RECEIPT_NOT_FOUND)));
                };
                let digests = digests_by_ids_in_tx(conn, &serving.digest_ids).await?;
                let ids: Vec<Uuid> = digests.iter().map(|digest| digest.id).collect();
                let evidence = evidence_for_digests_in_tx(conn, &ids).await?;
                let items = items_by_ids_in_tx(conn, &serving.item_ids).await?;
                Ok(Ok((serving, digests, evidence, items, role)))
            })
        })
        .await;

    let (serving, digests, evidence, items, role) = settle_mem("memory.get_receipt", outcome)?;
    Ok(Json(ReceiptResponse {
        receipt: ReceiptDto {
            run_id: serving.run_id.to_string(),
            grant_reason: serving.grant_reason,
            channel_id: serving.channel_id.to_string(),
            // What the caller can read, not what was stored: a digest or item that has since been hidden for this
            // caller must not leave a count that hints at it (#3222 H-3 follow-up).
            served_count: (digests.len() + items.len()) as i32,
            digest_ids: digests.iter().map(|digest| digest.id.to_string()).collect(),
            digests: digests
                .iter()
                .map(|digest| digest_dto(digest, &evidence, role.is_admin()))
                .collect(),
            item_ids: items.iter().map(|item| item.id.to_string()).collect(),
            items: items.iter().map(receipt_item_dto).collect(),
            withheld_count: serving.withheld_count,
            budget_chars: serving.budget_chars,
            used_chars: serving.used_chars,
            created_at_ms: epoch_ms(serving.created_at),
        },
    }))
}

// ---------------------------------------------------------------------------
// 「기억해 둘게요」 proposals (#3169, ADR-0196 D4/D9)
// ---------------------------------------------------------------------------
//
// An agent only *proposes* (the `memory_suggest` tool); nothing is a memory until a person accepts.
// Who may decide: any active human member who can read the proposal's channel — ADR-0196 D4 (a
// person's accept is `origin=confirmed`), D9 (edit / forget = a member of the evidence channel) and
// D6-2 (read = able to read all the evidence, which is one channel here). The database decides, in
// `mem_accept_proposal` / `mem_reject_proposal`: the member is `app.member_id` (there is no member
// in the request), a stranger and an unknown id are the same 42501 → 403 (no existence oracle), and
// accepting re-validates every evidence message against the *accepter*.

const PROPOSAL_STATUSES: [&str; 3] = ["pending", "accepted", "rejected"];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalDto {
    pub id: String,
    pub channel_id: String,
    /// The agent run that proposed it — the reply the card belongs under.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub agent_member_id: String,
    /// The person the agent was answering (derived by the server, not chosen by the agent).
    pub requester_member_id: String,
    /// `decision` | `fact` | `commitment` | `preference` | `procedure`.
    pub kind: String,
    /// `pending` | `accepted` | `rejected`.
    pub status: String,
    /// The proposed memory. **Only while pending**: a decided proposal keeps no text (the accepted
    /// item holds it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// The source messages (ids only; never their text). Empty once decided.
    pub evidence_message_ids: Vec<String>,
    /// Author and channel sequence of each source message (pending only), so a card can say
    /// 「밥 · #41」 and link to the message. The text is fetched through the normal message read
    /// path with `messageId`; this API never carries it.
    pub evidence: Vec<ProposalEvidenceDto>,
    /// The caller is the person the agent was answering: the card should warn before a self-accept.
    /// Advice for the UI only — the server lets any channel member decide (ADR-0196 D9).
    pub caller_is_requester: bool,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_at_ms: Option<i64>,
    /// The confirmed item an accepted proposal became.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalEvidenceDto {
    pub message_id: String,
    pub seq: i64,
    pub author_member_id: String,
}

fn proposal_dto(proposal: &MemProposal) -> ProposalDto {
    ProposalDto {
        id: proposal.id.to_string(),
        channel_id: proposal.channel_id.to_string(),
        run_id: proposal.run_id.map(|id| id.to_string()),
        agent_member_id: proposal.agent_member_id.to_string(),
        requester_member_id: proposal.requester_member_id.to_string(),
        kind: proposal.kind.clone(),
        status: proposal.status.clone(),
        text: proposal.body.clone(),
        subject: proposal.subject_key.clone(),
        evidence_message_ids: proposal
            .evidence_message_ids
            .iter()
            .map(|id| id.to_string())
            .collect(),
        evidence: proposal
            .evidence
            .iter()
            .map(|e| ProposalEvidenceDto {
                message_id: e.message_id.to_string(),
                seq: e.seq,
                author_member_id: e.author_member_id.to_string(),
            })
            .collect(),
        caller_is_requester: proposal.caller_is_requester,
        created_at_ms: epoch_ms(proposal.created_at),
        expires_at_ms: epoch_ms(proposal.expires_at),
        decided_by: proposal.decided_by.map(|id| id.to_string()),
        decided_at_ms: proposal.decided_at.map(epoch_ms),
        item_id: proposal.item_id.map(|id| id.to_string()),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListProposalsQuery {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalListResponse {
    pub proposals: Vec<ProposalDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalDecisionResponse {
    pub proposal: ProposalDto,
}

/// SQLSTATE → HTTP for a proposal decision. `42501` covers "not a reader of that channel", "not a
/// human" and "no such proposal" alike, so the answer never says which proposals exist.
fn proposal_db_error(context: &str, error: DbError) -> ApiError {
    if let DbError::Sqlx(momo_db::sqlx::Error::Database(db)) = &error {
        match db.code().as_deref() {
            Some("42501") => {
                return ApiError::forbidden("not allowed to decide this memory proposal")
            }
            // already decided, expired, or memory is off / paused / excluded for the channel
            Some("55000") => {
                return ApiError::new(
                    axum::http::StatusCode::CONFLICT,
                    "this memory proposal can no longer be decided",
                )
            }
            // an evidence message is gone or unreadable, or was edited since the proposal
            Some("23503") | Some("40001") => {
                return ApiError::new(
                    axum::http::StatusCode::CONFLICT,
                    "the messages behind this memory proposal changed",
                )
            }
            Some("23514") => {
                return ApiError::new(
                    axum::http::StatusCode::UNPROCESSABLE_ENTITY,
                    "this memory proposal cannot be remembered as written",
                )
            }
            _ => {}
        }
    }
    ApiError::internal(context, error)
}

fn settle_proposal<T>(context: &str, outcome: DbRejectable<T>) -> Result<T, ApiError> {
    match outcome {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(rejection)) => Err(rejection),
        Err(error) => Err(proposal_db_error(context, error)),
    }
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/memory/proposals` — the channel's proposals, newest
/// first. `status` (default `pending`), `runId` (only one reply's cards), `limit`. A channel the
/// caller cannot read is an empty list — the read policy hides the rows.
pub async fn list_proposals(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
    Query(query): Query<ListProposalsQuery>,
) -> Result<Json<ProposalListResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let status = match query
        .status
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        None => "pending".to_string(),
        Some(status) if PROPOSAL_STATUSES.contains(&status) => status.to_string(),
        Some(_) => {
            return Err(ApiError::bad_request(
                "status must be pending, accepted or rejected",
            ))
        }
    };
    let run_id = match query
        .run_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        Some(raw) => Some(path_uuid(raw, "invalid run id")?),
        None => None,
    };
    let limit = clamp_mem_proposal_limit(query.limit.as_deref().and_then(|raw| raw.parse().ok()));
    let member_id = principal.member_id;

    let outcome: DbRejectable<Vec<MemProposal>> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                Ok(Ok(list_proposals_in_tx(
                    conn,
                    &ProposalListFilter {
                        channel_id,
                        status: &status,
                        run_id,
                        limit,
                    },
                )
                .await?))
            })
        })
        .await;

    let rows = settle_proposal("memory.list_proposals", outcome)?;
    Ok(Json(ProposalListResponse {
        proposals: rows.iter().map(proposal_dto).collect(),
    }))
}

/// `POST /v1/workspaces/{ws}/memory/proposals/{id}/accept` — the caller accepts the proposal; it
/// becomes a `confirmed` memory item. 403 for anyone who may not decide it (and for an unknown id);
/// 409 when it was already decided, expired, memory is off here, or its evidence changed.
pub async fn accept_proposal(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, proposal)): Path<(String, String)>,
) -> Result<Json<ProposalDecisionResponse>, ApiError> {
    decide_proposal(state, principal, workspace, proposal, true).await
}

/// `POST /v1/workspaces/{ws}/memory/proposals/{id}/reject` — same authority as accepting.
pub async fn reject_proposal(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, proposal)): Path<(String, String)>,
) -> Result<Json<ProposalDecisionResponse>, ApiError> {
    decide_proposal(state, principal, workspace, proposal, false).await
}

async fn decide_proposal(
    state: AppState,
    principal: Principal,
    workspace: String,
    proposal: String,
    accept: bool,
) -> Result<Json<ProposalDecisionResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let proposal_id = path_uuid(&proposal, "invalid proposal id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<MemProposal> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                // M-2: a guest reads the cards but never decides them. The database refuses too
                // (`mem_proposal_decider`); this is the secondary guard.
                if active_workspace_role(conn, workspace_id, member_id).await?
                    == Some(WorkspaceRole::Guest)
                {
                    return Ok(Err(ApiError::forbidden(
                        "guests cannot decide memory proposals",
                    )));
                }
                let item_id = if accept {
                    Some(accept_proposal_in_tx(conn, proposal_id).await?)
                } else {
                    reject_proposal_in_tx(conn, proposal_id).await?;
                    None
                };
                // Read the decided shell back under the same policy the list uses.
                let Some(decided) = get_proposal_in_tx(conn, proposal_id).await? else {
                    return Ok(Err(ApiError::forbidden(
                        "not allowed to decide this memory proposal",
                    )));
                };
                write_audit(
                    conn,
                    &AuditEntry::new(
                        workspace_id,
                        if accept {
                            "memory.proposal.accepted"
                        } else {
                            "memory.proposal.rejected"
                        },
                    )
                    .by(member_id)
                    .target("memory_proposal", proposal_id)
                    .via_token(via_token)
                    .with_schema(
                        "momo.memory.proposal.decided.v1",
                        serde_json::json!({
                            "channel_id": decided.channel_id,
                            "kind": decided.kind,
                            "agent_member_id": decided.agent_member_id,
                            "item_id": item_id,
                        }),
                    ),
                )
                .await?;
                Ok(Ok(decided))
            })
        })
        .await;

    let decided = settle_proposal("memory.decide_proposal", outcome)?;
    Ok(Json(ProposalDecisionResponse {
        proposal: proposal_dto(&decided),
    }))
}

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

fn operator_switches_for_role(
    role: WorkspaceRole,
    switches: momo_agent::MemoryOperatorSwitches,
) -> Option<momo_agent::MemoryOperatorSwitches> {
    match role {
        WorkspaceRole::Owner | WorkspaceRole::Admin => Some(switches),
        WorkspaceRole::Member | WorkspaceRole::Guest => None,
    }
}

fn settings_response(
    rows: &[MemSettingsRow],
    operator_switches: Option<momo_agent::MemoryOperatorSwitches>,
) -> MemorySettingsResponse {
    MemorySettingsResponse {
        workspace: workspace_settings_dto(rows.iter().find(|row| row.scope == "workspace")),
        channels: rows
            .iter()
            .filter(|row| row.scope == "channel")
            .filter_map(channel_settings_dto)
            .collect(),
        me: MemberMemorySettingsDto {
            paused: rows
                .iter()
                .find(|row| row.scope == "member")
                .is_some_and(|row| row.paused),
        },
        operator_switches: operator_switches.map(|switches| MemoryOperatorSwitchesDto {
            read_tools_enabled: switches.read_tools_enabled,
            off_server_delivery_enabled: switches.off_server_delivery_enabled,
        }),
    }
}

/// `GET /v1/workspaces/{ws}/memory/settings`
pub async fn get_settings(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<MemorySettingsResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<(Vec<MemSettingsRow>, WorkspaceRole)> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                let Some(role) = active_workspace_role(conn, workspace_id, member_id).await? else {
                    return Ok(Err(ApiError::forbidden("active human membership required")));
                };
                Ok(Ok((list_settings_in_tx(conn).await?, role)))
            })
        })
        .await;

    let (rows, role) = settle_mem("memory.get_settings", outcome)?;
    Ok(Json(settings_response(
        &rows,
        operator_switches_for_role(role, state.memory_operator_switches),
    )))
}

/// `PATCH /v1/workspaces/{ws}/memory/settings` — workspace switch. Admin only
/// (the write policy: `mem_is_workspace_admin()`), otherwise 403.
pub async fn patch_workspace_settings(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<PatchWorkspaceSettingsRequest>,
) -> Result<Json<WorkspaceMemorySettingsDto>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    if request.enabled.is_none() && request.paused.is_none() {
        return Err(ApiError::bad_request("enabled or paused is required"));
    }
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<MemSettingsRow> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let saved = upsert_workspace_settings_in_tx(
                    conn,
                    workspace_id,
                    request.enabled,
                    request.paused,
                )
                .await?;
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "memory.settings.updated")
                        .by(member_id)
                        .target("workspace", workspace_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.memory.settings.updated.v1",
                            serde_json::json!({
                                "scope": "workspace",
                                "enabled": saved.enabled,
                                "paused": saved.paused,
                            }),
                        ),
                )
                .await?;
                Ok(Ok(saved))
            })
        })
        .await;

    Ok(Json(workspace_settings_dto(Some(&settle_mem(
        "memory.patch_workspace_settings",
        outcome,
    )?))))
}

/// `PATCH /v1/workspaces/{ws}/channels/{ch}/memory/settings` — exclude / pause a
/// channel. Workspace or channel admin who can read the channel; otherwise 403
/// (also for an unreadable or nonexistent channel — the two are not told apart).
pub async fn patch_channel_settings(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
    Json(request): Json<PatchChannelSettingsRequest>,
) -> Result<Json<ChannelMemorySettingsDto>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    if request.excluded.is_none() && request.paused.is_none() {
        return Err(ApiError::bad_request("excluded or paused is required"));
    }
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<MemSettingsRow> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let saved = upsert_channel_settings_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    request.excluded,
                    request.paused,
                )
                .await?;
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "memory.settings.updated")
                        .by(member_id)
                        .target("channel", channel_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.memory.settings.updated.v1",
                            serde_json::json!({
                                "scope": "channel",
                                "excluded": saved.excluded,
                                "paused": saved.paused,
                            }),
                        ),
                )
                .await?;
                Ok(Ok(saved))
            })
        })
        .await;

    let saved = settle_mem("memory.patch_channel_settings", outcome)?;
    Ok(Json(ChannelMemorySettingsDto {
        channel_id: channel_id.to_string(),
        excluded: saved.excluded,
        paused: saved.paused,
    }))
}

/// `PATCH /v1/workspaces/{ws}/memory/settings/me` — the caller's own pause. The
/// member is the credential's; the body has no member field (and rejects
/// unknown ones), and the write policy pins the row to `app.member_id`.
pub async fn patch_member_settings(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<PatchMemberSettingsRequest>,
) -> Result<Json<MemberMemorySettingsDto>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<MemSettingsRow> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let saved =
                    upsert_member_settings_in_tx(conn, workspace_id, member_id, request.paused)
                        .await?;
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "memory.settings.updated")
                        .by(member_id)
                        .target("member", member_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.memory.settings.updated.v1",
                            serde_json::json!({ "scope": "member", "paused": saved.paused }),
                        ),
                )
                .await?;
                Ok(Ok(saved))
            })
        })
        .await;

    let saved = settle_mem("memory.patch_member_settings", outcome)?;
    Ok(Json(MemberMemorySettingsDto {
        paused: saved.paused,
    }))
}

// ---------------------------------------------------------------------------
// reset + team notice (#3212, ADR-0196 D9 「초기화」 · 동의 ② 「팀 고지」, migration 110)
// ---------------------------------------------------------------------------

/// The AI that writes the summaries ([`summary_destination_in_tx`]) is the only place memory content
/// goes. A notice line names it by preset when the host is one of the known API roots, otherwise by
/// host.
const NOTICE_PRESETS: &[(&str, &str)] = &[
    ("api.openai.com", "OpenAI"),
    ("api.anthropic.com", "Anthropic"),
    ("api.x.ai", "xAI"),
    ("openrouter.ai", "OpenRouter"),
    ("generativelanguage.googleapis.com", "Google"),
];

/// What the summary worker puts in the prompt (worker: `read_channel_window` / `LIVE` in
/// `momo-agent/src/memory.rs`): text messages that are not deleted, with the author's display name
/// and whether the author is an agent. Machine codes, not prose — the client owns the wording.
const NOTICE_SENDS: &[&str] = &[
    "channel_message_text",
    "author_display_name",
    "agent_dm_message_text",
    // The rollup (day/week) prompts carry the window digests' text.
    "digest_text",
    // The consolidation judge (duplicate / supersedes) compares two stored items' bodies.
    "memory_item_text",
    // The topic labeller and summariser send item bodies of one channel.
    "topic_summary_input",
];
/// What it never reads: human↔human DMs (D9 ③), files, deleted messages, channels and members
/// that switched memory off.
const NOTICE_NEVER_SENDS: &[&str] = &[
    "human_direct_messages",
    "attachments",
    "deleted_messages",
    "excluded_channels",
    "paused_members_dms",
];
/// Local embeddings (ADR-0196 D8): the vector search runs in this instance's worker; no provider
/// sees the text. Kept in step with `momo_embed::MODEL_ID` by a test.
const NOTICE_EMBEDDING_MODEL: &str = "multilingual-e5-small";

/// The host of a redacted endpoint label (`scheme://host[:port]/path`): no port, no path.
fn notice_host(label: &str) -> Option<String> {
    let rest = label.trim().split_once("://")?.1;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host = authority.rsplit('@').next()?;
    let host = if let Some(stripped) = host.strip_prefix('[') {
        stripped.split(']').next()?
    } else {
        host.split(':').next()?
    };
    let host = host.trim().to_ascii_lowercase();
    (!host.is_empty()).then_some(host)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeProviderDto {
    /// A known preset name ("OpenAI"), else the host.
    pub name: String,
    /// Absent for a guest looking at a custom (non-preset) provider: the host of an operator's own gateway is
    /// not the guest's to see (L-1); the name is then 「사용자 지정」.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeSummaryDto {
    /// The summaries have an AI to go to, picked or not (#8097). `false` = no team key: the worker
    /// calls no model.
    pub configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<NoticeProviderDto>,
    /// `None` = the server's default model, or one this caller may not see: while nobody picked a row for
    /// the summaries, the model of the `team_agent` row is the workspace owner's and admins' (#8097).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeEmbeddingsDto {
    pub model: &'static str,
    /// `local` — computed inside this instance.
    pub location: &'static str,
    pub sent_to_provider: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryNoticeResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_default_on: Option<bool>,
    pub enabled: bool,
    pub paused: bool,
    /// `enabled && !paused && summary.configured`: message text is (or will be) sent.
    pub sending: bool,
    pub reset_epoch: i64,
    pub summary: NoticeSummaryDto,
    pub embeddings: NoticeEmbeddingsDto,
    pub sends: Vec<&'static str>,
    pub never_sends: Vec<&'static str>,
}

/// (endpoint label, model id) of the AI that writes the summaries.
type SummaryRow = (String, Option<String>);
type NoticeRows = (Vec<MemSettingsRow>, Option<SummaryRow>);

/// What the operator told this server about the installation's keys.
#[derive(Debug, Clone, Default)]
pub(super) struct ServerLinks {
    /// The link of the server's own environment, which answers while no team link is stored.
    pub env: Option<String>,
    /// The team's keys are one list (#8099).
    pub relay: bool,
}

pub(super) fn server_links(state: &AppState) -> ServerLinks {
    let env = &state.settings.env_provider;
    ServerLinks {
        env: env.key_configured().then(|| env.endpoint_label()),
        relay: state.key_relay_enabled,
    }
}

/// Where this workspace's summaries go, in the order the worker keeps
/// (`resolve_summary_model_for_workspace`, #7794 · #8097). `None` = no model is called.
///
/// A workspace that brought its own team keys is summarised on those and on nothing of the server's.
/// Everybody else gets the installation's answer (`mem_summary_provider`) and, when no team link is
/// stored there, `links.env`. A model nobody picked is the worker's own and stays unnamed. Where the team's keys are one
/// list, it is the first of them that has the picked model (ADR-0135 증보 2027-01-02 KR7).
///
/// Two things about workspace keys only the worker knows: whether it may use them at all, and whether
/// a key's own list allows its model. The notice does not go quiet for them; it names the first key.
async fn summary_destination_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    links: ServerLinks,
) -> Result<Option<SummaryRow>, DbError> {
    let own_keys = list_workspace_team_keys_in_tx(conn, workspace_id).await?;
    if !own_keys.is_empty() {
        return Ok(automated_work_key(&own_keys).map(|key| (key.endpoint_label(), None)));
    }
    let stored = summary_provider_in_tx(conn).await?;
    if links.relay {
        let picked = stored.as_ref().and_then(|(_, model)| model.as_deref());
        let first = super::ai_consent::first_key_in_tx(conn, member_id, picked).await?;
        if let Some((address, has_it)) = first {
            let model = picked.filter(|_| has_it).map(str::to_string);
            return Ok(Some((redacted_endpoint_label(&address), model)));
        }
    }
    Ok(stored.or_else(|| links.env.map(|label| (label, None))))
}

/// Where what this server sends of its own accord goes in this workspace: the summaries, and the question whether the team AI
/// should speak (ADR-0217 증보 3, #8097), which borrows their AI. The address without its secrets, and `None` when no model
/// would be asked. Judged for `member_id`, whose binding ends with this read. The worker may still find that it cannot use
/// what is there, as [`summary_destination_in_tx`] says.
pub(super) async fn unasked_work_address_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    links: ServerLinks,
) -> Result<Option<String>, DbError> {
    let held = momo_messaging::current_owner_guc(conn).await?;
    bind_mem_reader_guc(conn, member_id).await?;
    let destination = summary_destination_in_tx(conn, workspace_id, member_id, links).await?;
    match Uuid::parse_str(&held) {
        Ok(held) => momo_messaging::bind_owner_guc(conn, held).await?,
        Err(_) => momo_messaging::clear_owner_guc(conn).await?,
    }
    Ok(destination
        .map(|(address, _)| address)
        .filter(|address| notice_host(address).is_some()))
}

/// What a guest sees instead of a custom provider's host.
const NOTICE_CUSTOM_PROVIDER: &str = "사용자 지정";

fn notice_response(
    settings: Option<&MemSettingsRow>,
    summary: Option<SummaryRow>,
    show_custom_host: bool,
) -> MemoryNoticeResponse {
    let workspace = workspace_settings_dto(settings);
    let summary = match summary {
        Some((label, model_id)) => {
            let host = notice_host(&label);
            let provider =
                host.map(
                    |host| match NOTICE_PRESETS.iter().find(|(known, _)| *known == host) {
                        Some((_, name)) => NoticeProviderDto {
                            name: (*name).to_string(),
                            host: Some(host),
                        },
                        None if show_custom_host => NoticeProviderDto {
                            name: host.clone(),
                            host: Some(host),
                        },
                        None => NoticeProviderDto {
                            name: NOTICE_CUSTOM_PROVIDER.to_string(),
                            host: None,
                        },
                    },
                );
            NoticeSummaryDto {
                configured: provider.is_some(),
                provider,
                model_id,
            }
        }
        None => NoticeSummaryDto {
            configured: false,
            provider: None,
            model_id: None,
        },
    };
    MemoryNoticeResponse {
        agent_default_on: None,
        enabled: workspace.enabled,
        paused: workspace.paused,
        sending: workspace.enabled && !workspace.paused && summary.configured,
        reset_epoch: workspace.reset_epoch,
        summary,
        embeddings: NoticeEmbeddingsDto {
            model: NOTICE_EMBEDDING_MODEL,
            location: "local",
            sent_to_provider: false,
        },
        sends: NOTICE_SENDS.to_vec(),
        never_sends: NOTICE_NEVER_SENDS.to_vec(),
    }
}

/// `GET /v1/workspaces/{ws}/memory/notice` — 「무엇이 어느 제공자로 가는지」. Any active human member
/// (guests included: it is about their own messages). Exposes the provider host, its preset name and
/// the model id (the team agent's own only to the workspace owner and admins), never a key, a link, a
/// token or an operator-only field: the installation's rows are read through `mem_summary_provider`
/// (two columns, one row), not through the operator transaction.
pub async fn get_notice(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<MemoryNoticeResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let links = server_links(&state);

    let enabled = state.memory_operator_switches.agent_default_enabled;
    let outcome: DbRejectable<(NoticeRows, bool, bool)> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                let Some(role) = active_workspace_role(conn, workspace_id, member_id).await? else {
                    return Ok(Err(ApiError::forbidden("active human membership required")));
                };
                let settings = list_settings_in_tx(conn).await?;
                let summary =
                    summary_destination_in_tx(conn, workspace_id, member_id, links).await?;
                Ok(Ok((
                    (settings, summary),
                    !matches!(role, WorkspaceRole::Guest),
                    enabled
                        && !matches!(role, WorkspaceRole::Guest)
                        && momo_agent::team_memory_grant::effective_default_in_tx(
                            conn,
                            workspace_id,
                        )
                        .await?,
                )))
            })
        })
        .await;

    let ((settings, summary), show_custom_host, default_on) =
        settle_mem_read("memory.get_notice", outcome)?;
    let mut response = notice_response(
        settings.iter().find(|row| row.scope == "workspace"),
        summary,
        show_custom_host,
    );
    response.agent_default_on = show_custom_host.then_some(default_on);
    Ok(Json(response))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResetMemoryRequest {
    /// Must be exactly `true`: the client shows a confirmation step first.
    pub confirm: bool,
    /// The `resetEpoch` the client showed. A second click (or a retry after success) carries an
    /// old value and is refused with 409 instead of erasing again.
    pub expected_epoch: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetMemoryResponse {
    /// The new `resetEpoch`.
    pub epoch: i64,
    /// Rows removed per table (counts only).
    pub deleted: MemResetCounts,
}

/// SQLSTATE → HTTP for errors raised by `mem_reset_workspace` itself (message prefix
/// `mem_reset_workspace:`); anything else — a grant regression, an RLS denial — stays a 500.
fn map_reset_error(error: &DbError) -> Option<ApiError> {
    let DbError::Sqlx(momo_db::sqlx::Error::Database(db)) = error else {
        return None;
    };
    if !db.message().starts_with("mem_reset_workspace:") {
        return None;
    }
    Some(match db.code().as_deref()? {
        "42501" => ApiError::forbidden("only a workspace owner or admin may reset team memory"),
        "55000" => ApiError::new(
            axum::http::StatusCode::CONFLICT,
            "team memory was already reset; reload and check before resetting again",
        ),
        "22023" => ApiError::bad_request("expectedEpoch is required"),
        _ => return None,
    })
}

/// Deadlock (`40P01`), lock timeout (`55P03`) or a survivor check (`40001`): the reset waited for a
/// worker or an editor and PG picked it as the victim, or a concurrent writer left a row behind. The transaction rolled back whole, so trying again is safe.
fn reset_retryable(error: &DbError) -> bool {
    matches!(
        error,
        DbError::Sqlx(momo_db::sqlx::Error::Database(db))
            if matches!(db.code().as_deref(), Some("40P01" | "55P03" | "40001"))
    )
}

/// `POST /v1/workspaces/{ws}/memory/reset` — erase every memory row of the workspace for good
/// (ADR-0196 D9). Owner/admin only; the body must say `confirm: true` and the `expectedEpoch` the
/// client showed. The switches, the token usage and the 「잊은」 hashes stay (migration 110 header).
pub async fn reset_memory(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<ResetMemoryRequest>,
) -> Result<Json<ResetMemoryResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    if !request.confirm {
        return Err(ApiError::bad_request(
            "confirm must be true to reset team memory",
        ));
    }
    if request.expected_epoch < 0 {
        return Err(ApiError::bad_request("expectedEpoch must not be negative"));
    }
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let expected_epoch = request.expected_epoch;

    let mut attempt = 0;
    let outcome = loop {
        attempt += 1;
        let result: Result<Result<_, ApiError>, DbError> =
            memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
                Box::pin(async move {
                    // First wall: the caller is an active owner/admin. The definer function checks
                    // again from `app.member_id` (the authority); a guest or member gets 403 here.
                    match active_workspace_role(conn, workspace_id, member_id).await? {
                        Some(WorkspaceRole::Owner | WorkspaceRole::Admin) => {}
                        _ => {
                            return Ok(Err(ApiError::forbidden(
                                "only a workspace owner or admin may reset team memory",
                            )))
                        }
                    }
                    let done = match reset_workspace_in_tx(conn, expected_epoch).await {
                        Ok(done) => done,
                        Err(error) => {
                            return match map_reset_error(&error) {
                                Some(rejection) => Ok(Err(rejection)),
                                None => Err(error),
                            }
                        }
                    };
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, "memory.reset")
                            .by(member_id)
                            .target("workspace", workspace_id)
                            .via_token(via_token)
                            .with_schema(
                                "momo.memory.reset.v1",
                                serde_json::json!({ "epoch": done.epoch }),
                            ),
                    )
                    .await?;
                    Ok(Ok(done))
                })
            })
            .await;
        match result {
            Err(error) if attempt < 3 && reset_retryable(&error) => continue,
            other => break other,
        }
    };

    // L-7: the reset kept losing to a worker or an editor (deadlock / lock timeout / a survivor check):
    // nothing was changed; tell the client to try again rather than answering a bare 500.
    if matches!(&outcome, Err(error) if reset_retryable(error)) {
        return Err(ApiError::coded(
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            "memory_reset_busy",
            "team memory is busy; nothing was changed. Try again in a few seconds",
        ));
    }
    let done = settle_mem_read("memory.reset", outcome)?;
    Ok(Json(ResetMemoryResponse {
        epoch: done.epoch,
        deleted: done.deleted,
    }))
}

// ---------------------------------------------------------------------------
// memory browser: items (#3208, ADR-0196 D9 / D12 V4)
// ---------------------------------------------------------------------------
//
// Reads are RLS only and answer **no existence oracle**: an item the caller may not read is absent
// from a list and a 404 on a detail / evidence / events / edit / forget call — byte-identical to a
// nonexistent id (#3199 F1). Read and audit errors are 500s: the SQLSTATE → HTTP table of
// [`mem_db_error`] is for the settings writes only (#3189 M-2), and the two item writes map their
// own definer function's codes at the call site ([`map_item_write_error`]) and nowhere else.

const ITEM_NOT_FOUND: &str = "memory item not found";
const ITEM_BODY_MAX_CHARS: usize = 600;

/// Reads (and audits): any database error is an internal error, never a policy answer.
fn settle_mem_read<T>(context: &str, outcome: DbRejectable<T>) -> Result<T, ApiError> {
    match outcome {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(rejection)) => Err(rejection),
        Err(error) => Err(ApiError::internal(context, error)),
    }
}

/// SQLSTATE → HTTP for errors **raised by** `mem_edit_item` / `mem_forget_item` themselves, applied to
/// that one call. Every `RAISE` in those functions carries the message prefix `mem_edit_item:` /
/// `mem_forget_item:` (migration 106); an error without it — a grant regression, an RLS denial, a
/// CHECK or index violation — is not the function speaking and stays a 500 (#3189 M-2 / L-1).
/// `None` = not one of theirs → the caller propagates the error.
fn map_item_write_error(error: &DbError) -> Option<ApiError> {
    let DbError::Sqlx(momo_db::sqlx::Error::Database(db)) = error else {
        return None;
    };
    let message = db.message();
    if !(message.starts_with("mem_edit_item:")
        || message.starts_with("mem_forget_item:")
        || message.starts_with("mem_revert_consolidation:")
        || message.starts_with("mem_cons_revert:"))
    {
        return None;
    }
    Some(match db.code().as_deref()? {
        // Not an active human of this workspace / not the API session / a guest.
        "42501" => ApiError::forbidden("not allowed to change memory items"),
        // Missing **or unreadable** — one answer, so existence never leaks.
        "P0002" => ApiError::not_found(ITEM_NOT_FOUND),
        // Readable but not changeable in its current state (already retired / a newer version).
        "55000" => ApiError::new(
            axum::http::StatusCode::CONFLICT,
            "memory item is no longer current; reload it",
        ),
        // Nothing to change (same text, or an identical live item — deliberately one answer) or
        // a value the function rejects (length, kind, credential-shaped text).
        "22023" | "23514" => ApiError::new(
            axum::http::StatusCode::UNPROCESSABLE_ENTITY,
            "memory item text or kind is not allowed",
        ),
        _ => return None,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemDto {
    pub id: String,
    pub channel_id: String,
    /// `channel` | `personal`.
    pub space_kind: String,
    pub kind: String,
    pub origin: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject_key: Option<String>,
    pub valid_from_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_to_ms: Option<i64>,
    pub recorded_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retired_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retired_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supersedes_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub superseded_by_id: Option<String>,
    pub confidence: f32,
    pub source_count: i32,
    /// Curated items only: who wrote the current text, and when.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edited_by_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edited_at_ms: Option<i64>,
    /// Search results only: the keyword score, best first.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<f32>,
}

fn item_dto(item: &MemItem, score: Option<f32>) -> ItemDto {
    ItemDto {
        id: item.id.to_string(),
        channel_id: item.channel_id.to_string(),
        space_kind: item.space_kind.clone(),
        kind: item.kind.clone(),
        origin: item.origin.clone(),
        body: item.body.clone(),
        subject_key: item.subject_key.clone(),
        valid_from_ms: epoch_ms(item.valid_from),
        valid_to_ms: item.valid_to.map(epoch_ms),
        recorded_at_ms: epoch_ms(item.recorded_at),
        retired_at_ms: item.retired_at.map(epoch_ms),
        retired_reason: item.retired_reason.clone(),
        supersedes_id: item.supersedes_id.map(|id| id.to_string()),
        superseded_by_id: item.superseded_by_id.map(|id| id.to_string()),
        confidence: item.confidence,
        source_count: item.source_count,
        edited_by_member_id: item.edited_by_member_id.map(|id| id.to_string()),
        edited_at_ms: item.edited_at.map(epoch_ms),
        score,
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemEvidenceDto {
    pub message_id: String,
    pub channel_id: String,
    pub seq: i64,
}

fn item_evidence_dtos(evidence: &[MemItemEvidence], item_id: Uuid) -> Vec<ItemEvidenceDto> {
    evidence
        .iter()
        .filter(|link| link.item_id == item_id)
        .map(|link| ItemEvidenceDto {
            message_id: link.message_id.to_string(),
            channel_id: link.channel_id.to_string(),
            seq: link.seq,
        })
        .collect()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemEventDto {
    pub id: String,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_member_id: Option<String>,
    /// Ids, kinds and counts only — the ledger never holds memory text.
    pub detail: serde_json::Value,
    pub created_at_ms: i64,
}

fn item_event_dto(event: &MemItemEvent) -> ItemEventDto {
    ItemEventDto {
        id: event.id.to_string(),
        action: event.action.clone(),
        actor_member_id: event.actor_member_id.map(|id| id.to_string()),
        detail: event.detail.clone(),
        created_at_ms: epoch_ms(event.created_at),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListItemsQuery {
    #[serde(default)]
    pub channel_id: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    /// `active` (default) | `history` | `all`.
    #[serde(default)]
    pub status: Option<String>,
    /// Keyword search. Ranked by score, at most 50 hits, no cursor; live items only.
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemListResponse {
    pub items: Vec<ItemDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemDetailResponse {
    pub item: ItemDto,
    pub evidence: Vec<ItemEvidenceDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemEvidenceResponse {
    pub evidence: Vec<ItemEvidenceDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemEventsResponse {
    pub events: Vec<ItemEventDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditItemRequest {
    pub body: String,
    #[serde(default)]
    pub kind: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditItemResponse {
    /// The new (curated) item.
    pub item: ItemDto,
    pub evidence: Vec<ItemEvidenceDto>,
    /// The item it replaced (now retired as `edited`, kept as history).
    pub superseded_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertEventResponse {
    /// What was undone: `merged` | `superseded` (a decision closing) | `decayed`.
    pub reverted: String,
    pub item_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgetItemResponse {
    /// Item rows permanently removed: the item plus its older versions.
    pub forgotten_count: i32,
}

/// `"<recordedAtMicros>.<itemId>"` — the last item of the previous page.
fn parse_item_cursor(raw: &str) -> Result<(chrono::DateTime<chrono::Utc>, Uuid), ApiError> {
    let invalid = || ApiError::bad_request("invalid memory cursor");
    let (micros, id) = raw.split_once('.').ok_or_else(invalid)?;
    let at = micros
        .parse::<i64>()
        .ok()
        .and_then(chrono::DateTime::<chrono::Utc>::from_timestamp_micros)
        .ok_or_else(invalid)?;
    Ok((at, Uuid::parse_str(id).map_err(|_| invalid())?))
}

fn item_cursor(item: &MemItem) -> String {
    format!("{}.{}", item.recorded_at.timestamp_micros(), item.id)
}

fn trimmed(raw: &Option<String>) -> Option<&str> {
    raw.as_deref().map(str::trim).filter(|v| !v.is_empty())
}

/// `GET /v1/workspaces/{ws}/memory/items`
///
/// The memory browser's list: newest first with a keyset cursor, filtered by `channelId`, `kind`
/// and `status`; or, with `q`, the keyword search (`mem_search_items`, ranked, no cursor). A
/// channel the caller cannot read, or one with nothing readable, is an empty list — never an
/// error and never a hint that hidden items exist.
pub async fn list_items(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Query(query): Query<ListItemsQuery>,
) -> Result<Json<ItemListResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = match trimmed(&query.channel_id) {
        Some(raw) => Some(path_uuid(raw, "invalid channel id")?),
        None => None,
    };
    let kind = match trimmed(&query.kind) {
        None => None,
        Some(kind) if MEM_ITEM_KINDS.contains(&kind) => Some(kind.to_string()),
        Some(_) => {
            return Err(ApiError::bad_request(
                "kind must be decision, fact, commitment, preference or procedure",
            ))
        }
    };
    let status = match trimmed(&query.status) {
        None => ItemStatus::Active,
        Some(raw) => ItemStatus::parse(raw)
            .ok_or_else(|| ApiError::bad_request("status must be active, history or all"))?,
    };
    let search = trimmed(&query.q).map(str::to_string);
    if search.as_deref().is_some_and(|q| q.contains('\0')) {
        return Err(ApiError::bad_request("invalid search text"));
    }
    if search.is_some() && !matches!(status, ItemStatus::Active) {
        return Err(ApiError::bad_request(
            "search covers current items only; drop status or use active",
        ));
    }
    if search.is_some() && trimmed(&query.cursor).is_some() {
        return Err(ApiError::bad_request("a search has no cursor"));
    }
    let before = match trimmed(&query.cursor) {
        Some(raw) => Some(parse_item_cursor(raw)?),
        None => None,
    };
    let requested = query.limit.as_deref().and_then(|raw| raw.parse().ok());
    let limit = clamp_mem_item_limit(requested);
    let member_id = principal.member_id;

    let outcome: DbRejectable<ItemListResponse> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                if let Some(text) = search {
                    let hits = search_item_rows_in_tx(
                        conn,
                        &text,
                        channel_id,
                        kind.as_deref(),
                        Some(limit),
                    )
                    .await?;
                    return Ok(Ok(ItemListResponse {
                        items: hits
                            .iter()
                            .map(|(item, score)| item_dto(item, Some(*score)))
                            .collect(),
                        next_cursor: None,
                    }));
                }
                let mut rows = list_items_in_tx(
                    conn,
                    &ItemListFilter {
                        viewer: member_id,
                        channel_id,
                        kind: kind.as_deref(),
                        status,
                        before,
                        limit: limit + 1,
                    },
                )
                .await?;
                let next_cursor = if rows.len() as i64 > limit {
                    rows.pop();
                    rows.last().map(item_cursor)
                } else {
                    None
                };
                Ok(Ok(ItemListResponse {
                    items: rows.iter().map(|item| item_dto(item, None)).collect(),
                    next_cursor,
                }))
            })
        })
        .await;

    Ok(Json(settle_mem_read("memory.list_items", outcome)?))
}

/// `GET /v1/workspaces/{ws}/memory/items/{id}`
pub async fn get_item(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, item)): Path<(String, String)>,
) -> Result<Json<ItemDetailResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let item_id = path_uuid(&item, "invalid item id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<ItemDetailResponse> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(found) = get_item_in_tx(conn, item_id).await? else {
                    return Ok(Err(ApiError::not_found(ITEM_NOT_FOUND)));
                };
                let evidence = evidence_for_items_in_tx(conn, &[found.id]).await?;
                Ok(Ok(ItemDetailResponse {
                    item: item_dto(&found, None),
                    evidence: item_evidence_dtos(&evidence, found.id),
                }))
            })
        })
        .await;

    Ok(Json(settle_mem_read("memory.get_item", outcome)?))
}

/// `GET /v1/workspaces/{ws}/memory/items/{id}/evidence` — the source messages (ids, channel, seq)
/// a reader can jump back to. Never message text.
pub async fn get_item_evidence(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, item)): Path<(String, String)>,
) -> Result<Json<ItemEvidenceResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let item_id = path_uuid(&item, "invalid item id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<ItemEvidenceResponse> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(found) = get_item_in_tx(conn, item_id).await? else {
                    return Ok(Err(ApiError::not_found(ITEM_NOT_FOUND)));
                };
                let evidence = evidence_for_items_in_tx(conn, &[found.id]).await?;
                Ok(Ok(ItemEvidenceResponse {
                    evidence: item_evidence_dtos(&evidence, found.id),
                }))
            })
        })
        .await;

    Ok(Json(settle_mem_read("memory.get_item_evidence", outcome)?))
}

/// `GET /v1/workspaces/{ws}/memory/items/{id}/events` — the lifecycle ledger of one item, oldest
/// first (`created`, `edited`, `superseded`, ...). The `mem_event` policy shows an item's events
/// only to someone who can read the item; a hidden item is a 404 like everywhere else.
pub async fn get_item_events(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, item)): Path<(String, String)>,
) -> Result<Json<ItemEventsResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let item_id = path_uuid(&item, "invalid item id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<ItemEventsResponse> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                if get_item_in_tx(conn, item_id).await?.is_none() {
                    return Ok(Err(ApiError::not_found(ITEM_NOT_FOUND)));
                }
                let events = list_item_events_in_tx(conn, item_id).await?;
                Ok(Ok(ItemEventsResponse {
                    events: events.iter().map(item_event_dto).collect(),
                }))
            })
        })
        .await;

    Ok(Json(settle_mem_read("memory.get_item_events", outcome)?))
}

/// `PATCH /v1/workspaces/{ws}/memory/items/{id}` — edit (ADR-0196 D4/D9): a new `curated` item
/// with the old one's evidence supersedes the old one, which is retired as `edited` and stays as
/// history. Who may: a member who can read the item and all its evidence channels (D9 「근거 채널
/// 멤버」; the personal space's owner). Anyone else — and a nonexistent id — gets the same 404.
pub async fn edit_item(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, item)): Path<(String, String)>,
    Json(request): Json<EditItemRequest>,
) -> Result<Json<EditItemResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let item_id = path_uuid(&item, "invalid item id")?;
    let body = request.body.trim().to_string();
    // A NUL byte is not storable in Postgres text (it would surface as an internal error).
    if body.is_empty() || body.chars().count() > ITEM_BODY_MAX_CHARS || body.contains('\0') {
        return Err(ApiError::new(
            axum::http::StatusCode::UNPROCESSABLE_ENTITY,
            "memory item text must be 1 to 600 characters",
        ));
    }
    let kind = match request.kind.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(kind) if MEM_ITEM_KINDS.contains(&kind) => Some(kind.to_string()),
        Some(_) => {
            return Err(ApiError::bad_request(
                "kind must be decision, fact, commitment, preference or procedure",
            ))
        }
    };
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<(MemItem, Vec<MemItemEvidence>)> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let new_id = match edit_item_in_tx(conn, item_id, &body, kind.as_deref()).await {
                    Ok(id) => id,
                    Err(error) => {
                        return match map_item_write_error(&error) {
                            Some(rejection) => {
                                if let Some(sensitive_kind) =
                                    momo_agent::memory::detect_sensitive_shape(&body)
                                {
                                    tracing::info!(
                                        workspace_id = %workspace_id,
                                        item_id = %item_id,
                                        kind = sensitive_kind.as_str(),
                                        "memory.edit_item: edit refused by sensitive input filter"
                                    );
                                }
                                Ok(Err(rejection))
                            }
                            None => Err(error),
                        }
                    }
                };
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "memory.item.edited")
                        .by(member_id)
                        .target("memory_item", new_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.memory.item.edited.v1",
                            serde_json::json!({ "supersedes": item_id }),
                        ),
                )
                .await?;
                let Some(created) = get_item_in_tx(conn, new_id).await? else {
                    // The editor can read what they just wrote; anything else is a bug.
                    return Err(DbError::from(momo_db::sqlx::Error::RowNotFound));
                };
                let evidence = evidence_for_items_in_tx(conn, &[created.id]).await?;
                Ok(Ok((created, evidence)))
            })
        })
        .await;

    let (created, evidence) = settle_mem_read("memory.edit_item", outcome)?;
    Ok(Json(EditItemResponse {
        evidence: item_evidence_dtos(&evidence, created.id),
        item: item_dto(&created, None),
        superseded_id: item_id.to_string(),
    }))
}

/// `DELETE /v1/workspaces/{ws}/memory/items/{id}` — forget (ADR-0196 D9/D10): the item and its
/// older versions are permanently deleted with their evidence links; only ids stay in the ledger.
/// Same permission and the same 404 as [`edit_item`]. An older version that a newer one replaced
/// is a 409 ("forget the newest version").
pub async fn forget_item(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, item)): Path<(String, String)>,
) -> Result<Json<ForgetItemResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let item_id = path_uuid(&item, "invalid item id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<i32> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let removed = match forget_item_in_tx(conn, item_id).await {
                    Ok(count) => count,
                    Err(error) => {
                        return match map_item_write_error(&error) {
                            Some(rejection) => Ok(Err(rejection)),
                            None => Err(error),
                        }
                    }
                };
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "memory.item.forgotten")
                        .by(member_id)
                        .target("memory_item", item_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.memory.item.forgotten.v1",
                            serde_json::json!({ "versions": removed }),
                        ),
                )
                .await?;
                Ok(Ok(removed))
            })
        })
        .await;

    Ok(Json(ForgetItemResponse {
        forgotten_count: settle_mem_read("memory.forget_item", outcome)?,
    }))
}

/// `POST /v1/workspaces/{ws}/memory/items/{id}/events/{event}/revert` — undo one consolidation event of an item
/// (ADR-0196 D4 「되돌릴 수 있어야 한다」, D9): a merge, a decision closing or a decay. Same permission and the
/// same 404 as [`edit_item`] (anyone who can read the item — and, for a merge, the item it was merged into; guests
/// get 403). Refused (409) when the change no longer stands, the channel is switched off, or it would bring back
/// forgotten or unsupported content. The event must belong to the item in the path (404 otherwise).
pub async fn revert_item_event(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, item, event)): Path<(String, String, String)>,
) -> Result<Json<RevertEventResponse>, ApiError> {
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let item_id = path_uuid(&item, "invalid item id")?;
    let event_id = path_uuid(&event, "invalid event id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<String> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                // The event must be the item's own — checked through the read policy first, so a foreign or hidden
                // event id is the same 404 as a missing one.
                if event_target_in_tx(conn, event_id).await? != Some(item_id) {
                    return Ok(Err(ApiError::not_found(ITEM_NOT_FOUND)));
                }
                let reverted = match revert_consolidation_in_tx(conn, event_id).await {
                    Ok(kind) => kind,
                    Err(error) => {
                        return match map_item_write_error(&error) {
                            Some(rejection) => Ok(Err(rejection)),
                            None => Err(error),
                        }
                    }
                };
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "memory.item.consolidation_reverted")
                        .by(member_id)
                        .target("memory_item", item_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.memory.item.consolidation_reverted.v1",
                            serde_json::json!({ "event": event_id, "what": reverted }),
                        ),
                )
                .await?;
                Ok(Ok(reverted))
            })
        })
        .await;

    Ok(Json(RevertEventResponse {
        reverted: settle_mem_read("memory.revert_item_event", outcome)?,
        item_id: item_id.to_string(),
    }))
}

// ---------------------------------------------------------------------------
// permission-checked memory topic reads (#6504 / ADR-0196 증보 기1)
// ---------------------------------------------------------------------------
//
// All four fields (name/path, count, summary, evidence) are judged inside Postgres
// (`mem_read_topics` / `mem_read_topic_evidence` -> `mem_read_topics_core` /
// `mem_read_topic_evidence_core`) BEFORE grouping, counting, ordering, and slicing.
// Rust performs zero post-filtering, emits zero hidden/total/diff counts, and returns
// byte-identical empty / 404 answers for hidden vs nonexistent resources.
//
// Behind the default-off `MEMORY_TOPIC_READ_ENABLED` switch (`state.memory_topic_read_enabled`):
// off, the router does not mount these four paths AND each handler returns an empty 404 as a
// second wall before inspecting the principal or database.

const TOPIC_NOT_FOUND: &str = "memory topic not found";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicEvidenceRefDto {
    pub item_id: String,
    pub message_id: String,
    pub channel_id: String,
    pub seq: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicDto {
    pub id: String,
    pub channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub depth: i16,
    pub name: String,
    pub path: Vec<String>,
    pub item_count: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary_created_at_ms: Option<i64>,
    pub latest_item_at_ms: i64,
    pub evidence: Vec<TopicEvidenceRefDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelTopicListResponse {
    pub topics: Vec<TopicDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelTopicsGroupDto {
    pub channel_id: String,
    pub topics: Vec<TopicDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTopicListResponse {
    pub channels: Vec<ChannelTopicsGroupDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicDetailResponse {
    pub topic: TopicDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicEvidenceResponse {
    pub evidence: Vec<TopicEvidenceRefDto>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTopicsQuery {
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicEvidenceQuery {
    #[serde(default)]
    pub item_id: Option<String>,
    #[serde(default)]
    pub message_id: Option<String>,
}

fn topic_evidence_dto(ev: &MemTopicEvidenceRef) -> TopicEvidenceRefDto {
    TopicEvidenceRefDto {
        item_id: ev.item_id.to_string(),
        message_id: ev.message_id.to_string(),
        channel_id: ev.channel_id.to_string(),
        seq: ev.seq,
    }
}

fn topic_dto(topic: &MemTopicRead) -> TopicDto {
    TopicDto {
        id: topic.topic_id.to_string(),
        channel_id: topic.channel_id.to_string(),
        parent_id: topic.parent_id.map(|id| id.to_string()),
        depth: topic.depth,
        name: topic.label.clone(),
        path: topic.path.clone(),
        item_count: topic.item_count,
        summary: topic.summary.clone(),
        summary_created_at_ms: topic.summary_created_at.map(epoch_ms),
        latest_item_at_ms: epoch_ms(topic.latest_item_at),
        evidence: topic.evidence.iter().map(topic_evidence_dto).collect(),
    }
}

/// Group already-DB-judged, already-sliced topic rows by `channel_id` in first-seen order.
/// Performs zero filtering and never emits a channel with zero topics.
fn group_topics_by_channel(rows: &[MemTopicRead]) -> Vec<ChannelTopicsGroupDto> {
    let mut groups: Vec<ChannelTopicsGroupDto> = Vec::new();
    let mut index: std::collections::HashMap<Uuid, usize> = std::collections::HashMap::new();
    for row in rows {
        let dto = topic_dto(row);
        if let Some(&pos) = index.get(&row.channel_id) {
            groups[pos].topics.push(dto);
        } else {
            let pos = groups.len();
            index.insert(row.channel_id, pos);
            groups.push(ChannelTopicsGroupDto {
                channel_id: row.channel_id.to_string(),
                topics: vec![dto],
            });
        }
    }
    groups
}

const TOPIC_CURSOR_PREFIX: &str = "mtc1.";
const TOPIC_CURSOR_DOMAIN: &[u8] = b"momo.memory_topic_cursor.v1";
// Fixed-size plaintext (73 bytes) bound to (workspace, member, channel_opt) with zero counts:
//   [0..16]  workspace_id
//   [16..32] member_id
//   [32]     has_channel (0 = workspace list, 1 = single channel list)
//   [33..49] channel_id (Uuid::nil() when workspace list)
//   [49..57] before_at_micros (i64 big-endian)
//   [57..73] before_id
const TOPIC_CURSOR_PLAIN_BYTES: usize = 73;
const TOPIC_CURSOR_MAX_WIRE_BYTES: usize = 256;

/// AEAD-sealed opaque continuation cursor (#6544).
///
/// Carries zero hidden/total/scanned counts and encrypts the scan watermark so that stopping at
/// the DB's per-request judgment cap never reveals a hidden topic id or timestamp.
fn encode_topic_cursor(
    workspace_id: Uuid,
    member_id: Uuid,
    channel_id: Option<Uuid>,
    before_at: chrono::DateTime<chrono::Utc>,
    before_id: Uuid,
    secret: &str,
) -> Result<String, ApiError> {
    let mut plaintext = Vec::with_capacity(TOPIC_CURSOR_PLAIN_BYTES);
    plaintext.extend_from_slice(workspace_id.as_bytes());
    plaintext.extend_from_slice(member_id.as_bytes());
    match channel_id {
        Some(ch) => {
            plaintext.push(1);
            plaintext.extend_from_slice(ch.as_bytes());
        }
        None => {
            plaintext.push(0);
            plaintext.extend_from_slice(Uuid::nil().as_bytes());
        }
    }
    plaintext.extend_from_slice(&before_at.timestamp_micros().to_be_bytes());
    plaintext.extend_from_slice(before_id.as_bytes());
    debug_assert_eq!(plaintext.len(), TOPIC_CURSOR_PLAIN_BYTES);
    let sealed = seal_domain(TOPIC_CURSOR_DOMAIN, &plaintext, secret)
        .map_err(|error| ApiError::internal("memory.encode_topic_cursor", error))?;
    Ok(format!(
        "{TOPIC_CURSOR_PREFIX}{}",
        URL_SAFE_NO_PAD.encode(sealed)
    ))
}

fn decode_topic_cursor(
    raw: &str,
    expected_workspace: Uuid,
    expected_member: Uuid,
    expected_channel: Option<Uuid>,
    secret: &str,
) -> Result<(chrono::DateTime<chrono::Utc>, Uuid), ApiError> {
    let invalid = || ApiError::bad_request("invalid memory topic cursor");
    if raw.len() > TOPIC_CURSOR_MAX_WIRE_BYTES {
        return Err(invalid());
    }
    let encoded = raw.strip_prefix(TOPIC_CURSOR_PREFIX).ok_or_else(invalid)?;
    let sealed = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| invalid())?;
    let plain = open_domain(TOPIC_CURSOR_DOMAIN, &sealed, secret).map_err(|_| invalid())?;
    if plain.len() != TOPIC_CURSOR_PLAIN_BYTES {
        return Err(invalid());
    }
    let workspace_id = Uuid::from_slice(&plain[0..16]).map_err(|_| invalid())?;
    let member_id = Uuid::from_slice(&plain[16..32]).map_err(|_| invalid())?;
    let has_channel = plain[32];
    let channel_id = Uuid::from_slice(&plain[33..49]).map_err(|_| invalid())?;
    let expected_pair = match expected_channel {
        Some(ch) => (1u8, ch),
        None => (0u8, Uuid::nil()),
    };
    if workspace_id != expected_workspace
        || member_id != expected_member
        || (has_channel, channel_id) != expected_pair
    {
        return Err(invalid());
    }
    let micros = i64::from_be_bytes(plain[49..57].try_into().map_err(|_| invalid())?);
    let at = chrono::DateTime::<chrono::Utc>::from_timestamp_micros(micros).ok_or_else(invalid)?;
    let id = Uuid::from_slice(&plain[57..73]).map_err(|_| invalid())?;
    Ok((at, id))
}

/// `GET /v1/workspaces/{ws}/channels/{ch}/memory/topics` — readable memory topics of one channel.
///
/// A channel the caller cannot read, a channel with zero readable topics, and a nonexistent
/// channel id all answer the exact same empty `200 {"topics":[]}`.
pub async fn list_channel_topics(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
    Query(query): Query<ListTopicsQuery>,
) -> Result<Response, ApiError> {
    if !state.memory_topic_read_enabled {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let member_id = principal.member_id;
    let secret = state.jwt_secret.clone();
    let before = match trimmed(&query.cursor) {
        Some(raw) => Some(decode_topic_cursor(
            raw,
            workspace_id,
            member_id,
            Some(channel_id),
            &secret,
        )?),
        None => None,
    };
    let requested = query.limit.as_deref().and_then(|raw| raw.parse().ok());
    let limit = clamp_mem_topic_limit(requested);

    let outcome: DbRejectable<ChannelTopicListResponse> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let page = list_topics_in_tx(
                    conn,
                    &TopicListFilter {
                        channel_id: Some(channel_id),
                        before,
                        limit,
                    },
                )
                .await?;
                let next_cursor = match page.next_before {
                    Some((at, id)) => match encode_topic_cursor(
                        workspace_id,
                        member_id,
                        Some(channel_id),
                        at,
                        id,
                        &secret,
                    ) {
                        Ok(token) => Some(token),
                        Err(err) => return Ok(Err(err)),
                    },
                    None => None,
                };
                Ok(Ok(ChannelTopicListResponse {
                    topics: page.topics.iter().map(topic_dto).collect(),
                    next_cursor,
                }))
            })
        })
        .await;

    Ok(Json(settle_mem_read("memory.list_channel_topics", outcome)?).into_response())
}

/// `GET /v1/workspaces/{ws}/memory/topics` — readable memory topics grouped by channel (10b H14).
///
/// Only channels with at least one readable topic appear; hidden or zero-topic channels are absent.
pub async fn list_workspace_topics(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Query(query): Query<ListTopicsQuery>,
) -> Result<Response, ApiError> {
    if !state.memory_topic_read_enabled {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let member_id = principal.member_id;
    let secret = state.jwt_secret.clone();
    let before = match trimmed(&query.cursor) {
        Some(raw) => Some(decode_topic_cursor(
            raw,
            workspace_id,
            member_id,
            None,
            &secret,
        )?),
        None => None,
    };
    let requested = query.limit.as_deref().and_then(|raw| raw.parse().ok());
    let limit = clamp_mem_topic_limit(requested);

    let outcome: DbRejectable<WorkspaceTopicListResponse> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let page = list_topics_in_tx(
                    conn,
                    &TopicListFilter {
                        channel_id: None,
                        before,
                        limit,
                    },
                )
                .await?;
                let next_cursor = match page.next_before {
                    Some((at, id)) => {
                        match encode_topic_cursor(workspace_id, member_id, None, at, id, &secret) {
                            Ok(token) => Some(token),
                            Err(err) => return Ok(Err(err)),
                        }
                    }
                    None => None,
                };
                Ok(Ok(WorkspaceTopicListResponse {
                    channels: group_topics_by_channel(&page.topics),
                    next_cursor,
                }))
            })
        })
        .await;

    Ok(Json(settle_mem_read("memory.list_workspace_topics", outcome)?).into_response())
}

/// `GET /v1/workspaces/{ws}/memory/topics/{id}` — one topic with all four permission-checked fields.
///
/// Hidden topics (revoked access, deleted name creator, 0 visible items, guest floor, foreign
/// workspace) and nonexistent ids answer the exact same 404 byte for byte.
pub async fn get_topic(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, topic)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    if !state.memory_topic_read_enabled {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let topic_id = path_uuid(&topic, "invalid topic id")?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<TopicDetailResponse> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let Some(found) = get_topic_in_tx(conn, topic_id).await? else {
                    return Ok(Err(ApiError::not_found(TOPIC_NOT_FOUND)));
                };
                Ok(Ok(TopicDetailResponse {
                    topic: topic_dto(&found),
                }))
            })
        })
        .await;

    Ok(Json(settle_mem_read("memory.get_topic", outcome)?).into_response())
}

/// `GET /v1/workspaces/{ws}/memory/topics/{id}/evidence` — re-check and open live evidence links
/// for a topic (optionally narrowed to one `itemId` / `messageId` reference).
///
/// Re-applies the full DB judgment on every open: revoked access, edited/deleted source message,
/// forgotten item, or nonexistent topic/reference all answer the exact same 404 byte for byte.
pub async fn get_topic_evidence(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, topic)): Path<(String, String)>,
    Query(query): Query<TopicEvidenceQuery>,
) -> Result<Response, ApiError> {
    if !state.memory_topic_read_enabled {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }
    require_human(&principal, HUMAN_ONLY)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let topic_id = path_uuid(&topic, "invalid topic id")?;
    let item_id = match trimmed(&query.item_id) {
        Some(raw) => Some(path_uuid(raw, "invalid item id")?),
        None => None,
    };
    let message_id = match trimmed(&query.message_id) {
        Some(raw) => Some(path_uuid(raw, "invalid message id")?),
        None => None,
    };
    let member_id = principal.member_id;

    let outcome: DbRejectable<TopicEvidenceResponse> =
        memory_tenant_tx(&state.pool, workspace_id, member_id, move |conn| {
            Box::pin(async move {
                if let Err(rejection) = require_live_human(conn, workspace_id, member_id).await? {
                    return Ok(Err(rejection));
                }
                let evidence =
                    open_topic_evidence_in_tx(conn, topic_id, item_id, message_id).await?;
                if evidence.is_empty() {
                    return Ok(Err(ApiError::not_found(TOPIC_NOT_FOUND)));
                }
                Ok(Ok(TopicEvidenceResponse {
                    evidence: evidence.iter().map(topic_evidence_dto).collect(),
                }))
            })
        })
        .await;

    Ok(Json(settle_mem_read("memory.get_topic_evidence", outcome)?).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_round_trips_and_rejects_garbage() {
        let id = Uuid::new_v4();
        assert_eq!(parse_cursor(&format!("42.{id}")).unwrap(), (42, id));
        for bad in ["", "42", "x.y", "42.not-a-uuid", ".."] {
            assert!(parse_cursor(bad).is_err(), "{bad:?} must be refused");
        }
    }

    #[test]
    fn bool_query_accepts_true_false_and_rejects_the_rest() {
        assert!(!parse_bool(None, "x").unwrap());
        assert!(parse_bool(Some("true"), "x").unwrap());
        assert!(parse_bool(Some("1"), "x").unwrap());
        assert!(!parse_bool(Some("false"), "x").unwrap());
        assert!(parse_bool(Some("yes"), "x").is_err());
    }

    #[test]
    fn item_cursor_round_trips_and_rejects_garbage() {
        let id = Uuid::new_v4();
        let (at, parsed) = parse_item_cursor(&format!("1700000000123456.{id}")).unwrap();
        assert_eq!(parsed, id);
        assert_eq!(at.timestamp_micros(), 1_700_000_000_123_456);
        for bad in ["", "1", "x.y", "1700000000123456.not-a-uuid", "..", ".x"] {
            assert!(parse_item_cursor(bad).is_err(), "{bad:?} must be refused");
        }
    }

    #[test]
    fn absent_workspace_row_means_defaults() {
        let dto = workspace_settings_dto(None);
        assert!(dto.enabled && !dto.paused && dto.reset_epoch == 0);
    }

    #[test]
    fn the_notice_host_is_only_the_host() {
        assert_eq!(
            notice_host("https://api.openai.com/v1").as_deref(),
            Some("api.openai.com")
        );
        assert_eq!(
            notice_host(
                "https://ops:sk-abcdefghijklmnop@LLM.Corp.Example:8443/v1/PATH?api_key=sk-zz#f"
            )
            .as_deref(),
            Some("llm.corp.example")
        );
        assert_eq!(notice_host("http://[::1]:8080/x").as_deref(), Some("::1"));
        assert_eq!(notice_host("not a url"), None);
        assert_eq!(notice_host("https:///v1"), None);
        assert_eq!(notice_host(""), None);
    }

    #[test]
    fn the_notice_says_nothing_is_sent_without_a_summary_row_or_when_paused() {
        let none = notice_response(None, None, true);
        assert!(!none.summary.configured && !none.sending && none.enabled);
        assert_eq!(none.embeddings.location, "local");
        assert!(!none.embeddings.sent_to_provider);
        let row = Some((
            "https://api.anthropic.com/v1".to_string(),
            Some("claude-x".to_string()),
        ));
        let on = notice_response(None, row.clone(), true);
        assert!(on.sending);
        assert_eq!(
            on.summary.provider.as_ref().map(|p| p.name.as_str()),
            Some("Anthropic")
        );
        let mut settings = MemSettingsRow {
            scope: "workspace".into(),
            channel_id: None,
            member_id: None,
            enabled: true,
            paused: true,
            excluded: false,
            daily_token_cap: None,
            reset_epoch: 4,
            updated_at: chrono::Utc::now(),
        };
        let paused = notice_response(Some(&settings), row.clone(), true);
        assert!(!paused.sending && paused.paused && paused.reset_epoch == 4);
        settings.paused = false;
        settings.enabled = false;
        assert!(!notice_response(Some(&settings), row, true).sending);
        // an unparsable label configures nothing rather than naming a guess
        assert!(
            !notice_response(None, Some(("garbage".to_string(), None)), true)
                .summary
                .configured
        );
    }

    /// The notice must name everything the worker sends. Every file that calls the summary model
    /// (`self.call_model(`) is listed here with the codes it needs; a new call site fails this test until
    /// it is reviewed against the notice (M-2).
    #[test]
    fn the_notice_codes_follow_the_worker_call_sites() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../momo-agent-worker/src");
        let expected: &[(&str, &[&str])] = &[
            (
                "summary.rs",
                &[
                    "channel_message_text",
                    "author_display_name",
                    "agent_dm_message_text",
                    "digest_text",
                ],
            ),
            ("consolidate.rs", &["memory_item_text"]),
            ("topics.rs", &["topic_summary_input"]),
        ];
        let mut callers: Vec<String> = std::fs::read_dir(&dir)
            .expect("worker src")
            .filter_map(Result::ok)
            .filter(|entry| entry.path().extension().is_some_and(|e| e == "rs"))
            .filter(|entry| {
                std::fs::read_to_string(entry.path())
                    .is_ok_and(|text| text.contains("self.call_model("))
            })
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        callers.sort();
        let mut listed: Vec<String> = expected.iter().map(|(f, _)| (*f).to_string()).collect();
        listed.sort();
        assert_eq!(
            callers, listed,
            "a memory model call site was added or removed: update the notice codes (NOTICE_SENDS) and this list"
        );
        for (file, codes) in expected {
            for code in *codes {
                assert!(
                    NOTICE_SENDS.contains(code),
                    "{file} sends {code}: missing from NOTICE_SENDS"
                );
            }
        }
        // and nothing in the notice that no call site accounts for
        let accounted: Vec<&str> = expected
            .iter()
            .flat_map(|(_, c)| c.iter().copied())
            .collect();
        for code in NOTICE_SENDS {
            assert!(
                accounted.contains(code),
                "{code} is in the notice but no call site is mapped to it"
            );
        }
    }

    #[test]
    fn a_guest_sees_the_preset_name_or_custom_but_never_a_custom_host() {
        let custom = Some(("https://llm.corp.example/v1".to_string(), None));
        let guest = notice_response(None, custom.clone(), false);
        let provider = guest.summary.provider.expect("provider");
        assert_eq!(
            (provider.name.as_str(), provider.host),
            ("사용자 지정", None)
        );
        let member = notice_response(None, custom, true)
            .summary
            .provider
            .expect("provider");
        assert_eq!(member.host.as_deref(), Some("llm.corp.example"));
        let preset = Some(("https://api.openai.com/v1".to_string(), None));
        let guest = notice_response(None, preset, false)
            .summary
            .provider
            .expect("provider");
        assert_eq!(
            (guest.name.as_str(), guest.host.as_deref()),
            ("OpenAI", Some("api.openai.com"))
        );
    }

    // ---- topic reads (#6504) ---------------------------------------------------------

    fn topic_lazy_state(enabled: bool) -> AppState {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .expect("lazy pool never dials");
        AppState::new(
            pool,
            "test-secret".to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        )
        .with_memory_topic_read_enabled(enabled)
    }

    fn topic_principal(kind: momo_auth::PrincipalKind) -> Principal {
        Principal {
            workspace_id: Uuid::from_u128(2),
            member_id: Uuid::from_u128(3),
            token_id: Some(Uuid::from_u128(99)),
            scopes: vec![],
            kind,
        }
    }

    #[test]
    fn topic_cursor_round_trips_hides_watermark_binds_scope_and_rejects_garbage() {
        let ws = Uuid::from_u128(10);
        let other_ws = Uuid::from_u128(11);
        let member = Uuid::from_u128(20);
        let other_member = Uuid::from_u128(21);
        let ch = Uuid::from_u128(30);
        let other_ch = Uuid::from_u128(31);
        let id = Uuid::new_v4();
        let at = chrono::DateTime::<chrono::Utc>::from_timestamp_micros(1_700_000_000_123_456)
            .expect("valid micros");
        let secret = "topic-cursor-test-secret";

        let ws_tok = encode_topic_cursor(ws, member, None, at, id, secret).expect("encode ws");
        let ch_tok =
            encode_topic_cursor(ws, member, Some(ch), at, id, secret).expect("encode channel");
        assert!(ws_tok.starts_with(TOPIC_CURSOR_PREFIX));
        assert_eq!(
            ws_tok.len(),
            ch_tok.len(),
            "sealed cursor wire length must be constant across scopes"
        );
        // Opacity: raw topic UUID and microsecond timestamp must not appear in plaintext.
        assert!(!ws_tok.contains(&id.to_string()));
        assert!(!ws_tok.contains(&id.simple().to_string()));
        assert!(!ws_tok.contains("1700000000123456"));

        let (dec_at, dec_id) =
            decode_topic_cursor(&ws_tok, ws, member, None, secret).expect("decode ws");
        assert_eq!(dec_at.timestamp_micros(), 1_700_000_000_123_456);
        assert_eq!(dec_id, id);

        let (dec_ch_at, dec_ch_id) =
            decode_topic_cursor(&ch_tok, ws, member, Some(ch), secret).expect("decode ch");
        assert_eq!(dec_ch_at.timestamp_micros(), 1_700_000_000_123_456);
        assert_eq!(dec_ch_id, id);

        // Scope binding: wrong workspace, wrong member, wrong channel, workspace vs channel swap, wrong secret.
        assert!(decode_topic_cursor(&ws_tok, other_ws, member, None, secret).is_err());
        assert!(decode_topic_cursor(&ws_tok, ws, other_member, None, secret).is_err());
        assert!(decode_topic_cursor(&ws_tok, ws, member, Some(ch), secret).is_err());
        assert!(decode_topic_cursor(&ch_tok, ws, member, None, secret).is_err());
        assert!(decode_topic_cursor(&ch_tok, ws, member, Some(other_ch), secret).is_err());
        assert!(decode_topic_cursor(&ws_tok, ws, member, None, "wrong-secret").is_err());

        // Bit-flip tamper and oversized tokens rejected.
        let mut tampered = ws_tok.clone().into_bytes();
        let last = tampered.len() - 1;
        tampered[last] = if tampered[last] == b'A' { b'B' } else { b'A' };
        let tampered = String::from_utf8(tampered).expect("ascii");
        assert!(decode_topic_cursor(&tampered, ws, member, None, secret).is_err());
        let oversized = format!(
            "{TOPIC_CURSOR_PREFIX}{}",
            "A".repeat(TOPIC_CURSOR_MAX_WIRE_BYTES)
        );
        assert!(decode_topic_cursor(&oversized, ws, member, None, secret).is_err());

        // Legacy plaintext and garbage tokens rejected.
        let plaintext_legacy = format!("1700000000123456.{id}");
        for bad in [
            "",
            "1",
            "x.y",
            "1700000000123456.not-a-uuid",
            "..",
            ".x",
            plaintext_legacy.as_str(),
            "mtc1.",
            "mtc1.!!!",
        ] {
            assert!(
                decode_topic_cursor(bad, ws, member, None, secret).is_err(),
                "{bad:?} must be refused"
            );
        }
    }

    #[tokio::test]
    async fn topic_handlers_return_empty_404_when_switch_is_off() {
        let ws = Uuid::from_u128(2).to_string();
        let ch = Uuid::from_u128(1).to_string();
        let topic_id = Uuid::from_u128(9).to_string();
        let state = topic_lazy_state(false);
        let human = topic_principal(momo_auth::PrincipalKind::Human);

        let r1 = list_channel_topics(
            State(state.clone()),
            Extension(human.clone()),
            Path((ws.clone(), ch)),
            Query(ListTopicsQuery::default()),
        )
        .await
        .expect("switch off answers 404");
        assert_eq!(r1.status(), StatusCode::NOT_FOUND);

        let r2 = list_workspace_topics(
            State(state.clone()),
            Extension(human.clone()),
            Path(ws.clone()),
            Query(ListTopicsQuery::default()),
        )
        .await
        .expect("switch off answers 404");
        assert_eq!(r2.status(), StatusCode::NOT_FOUND);

        let r3 = get_topic(
            State(state.clone()),
            Extension(human.clone()),
            Path((ws.clone(), topic_id.clone())),
        )
        .await
        .expect("switch off answers 404");
        assert_eq!(r3.status(), StatusCode::NOT_FOUND);

        let r4 = get_topic_evidence(
            State(state),
            Extension(human),
            Path((ws, topic_id)),
            Query(TopicEvidenceQuery::default()),
        )
        .await
        .expect("switch off answers 404");
        assert_eq!(r4.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn topic_handlers_refuse_non_human_principals_with_403() {
        let ws = Uuid::from_u128(2).to_string();
        let ch = Uuid::from_u128(1).to_string();
        let topic_id = Uuid::from_u128(9).to_string();
        let state = topic_lazy_state(true);

        for kind in [
            momo_auth::PrincipalKind::Agent,
            momo_auth::PrincipalKind::WorkHost,
        ] {
            let p = topic_principal(kind);
            let e1 = list_channel_topics(
                State(state.clone()),
                Extension(p.clone()),
                Path((ws.clone(), ch.clone())),
                Query(ListTopicsQuery::default()),
            )
            .await
            .expect_err("non-human list_channel_topics must fail");
            assert_eq!(e1.status, StatusCode::FORBIDDEN, "{kind:?}");

            let e2 = list_workspace_topics(
                State(state.clone()),
                Extension(p.clone()),
                Path(ws.clone()),
                Query(ListTopicsQuery::default()),
            )
            .await
            .expect_err("non-human list_workspace_topics must fail");
            assert_eq!(e2.status, StatusCode::FORBIDDEN, "{kind:?}");

            let e3 = get_topic(
                State(state.clone()),
                Extension(p.clone()),
                Path((ws.clone(), topic_id.clone())),
            )
            .await
            .expect_err("non-human get_topic must fail");
            assert_eq!(e3.status, StatusCode::FORBIDDEN, "{kind:?}");

            let e4 = get_topic_evidence(
                State(state.clone()),
                Extension(p),
                Path((ws.clone(), topic_id.clone())),
                Query(TopicEvidenceQuery::default()),
            )
            .await
            .expect_err("non-human get_topic_evidence must fail");
            assert_eq!(e4.status, StatusCode::FORBIDDEN, "{kind:?}");
        }
    }

    #[test]
    fn topic_routes_are_absent_from_agent_and_work_host_allowlists() {
        let ws = Uuid::from_u128(2);
        let ch = Uuid::from_u128(1);
        let topic = Uuid::from_u128(9);
        for path in [
            format!("/v1/workspaces/{ws}/channels/{ch}/memory/topics"),
            format!("/v1/workspaces/{ws}/memory/topics"),
            format!("/v1/workspaces/{ws}/memory/topics/{topic}"),
            format!("/v1/workspaces/{ws}/memory/topics/{topic}/evidence"),
        ] {
            assert_eq!(
                momo_auth::required_agent_scope("GET", &path),
                None,
                "{path}"
            );
            assert!(
                !crate::work_host_auth::is_allowed_signed_path(&axum::http::Method::GET, &path),
                "{path}"
            );
        }
    }

    #[test]
    fn topic_dtos_carry_no_hidden_or_total_count_keys_and_omit_empty_summary() {
        let now = chrono::Utc::now();
        let row = MemTopicRead {
            topic_id: Uuid::from_u128(10),
            channel_id: Uuid::from_u128(1),
            parent_id: None,
            depth: 0,
            label: "배포".to_string(),
            path: vec!["배포".to_string()],
            item_count: 2,
            summary: None,
            summary_created_at: None,
            latest_item_at: now,
            evidence: vec![MemTopicEvidenceRef {
                item_id: Uuid::from_u128(20),
                message_id: Uuid::from_u128(30),
                channel_id: Uuid::from_u128(1),
                seq: 5,
            }],
        };
        let list_val = serde_json::to_value(ChannelTopicListResponse {
            topics: vec![topic_dto(&row)],
            next_cursor: None,
        })
        .expect("serialize channel list");
        let ws_val = serde_json::to_value(WorkspaceTopicListResponse {
            channels: group_topics_by_channel(std::slice::from_ref(&row)),
            next_cursor: None,
        })
        .expect("serialize workspace list");
        let empty_ch = serde_json::to_string(&ChannelTopicListResponse {
            topics: vec![],
            next_cursor: None,
        })
        .expect("serialize empty channel");
        assert_eq!(empty_ch, r#"{"topics":[]}"#);
        let empty_ws = serde_json::to_string(&WorkspaceTopicListResponse {
            channels: vec![],
            next_cursor: None,
        })
        .expect("serialize empty workspace");
        assert_eq!(empty_ws, r#"{"channels":[]}"#);

        let topic_obj = list_val["topics"][0].as_object().expect("topic object");
        assert!(topic_obj.get("summary").is_none());
        assert!(topic_obj.get("summaryCreatedAtMs").is_none());
        for serialized in [list_val.to_string(), ws_val.to_string()] {
            for forbidden in [
                "hidden",
                "withheld",
                "totalCount",
                "totalTopics",
                "totalChannels",
                "omitted",
                "filtered",
            ] {
                assert!(
                    !serialized.contains(forbidden),
                    "forbidden key {forbidden} appeared in {serialized}"
                );
            }
        }
    }

    #[test]
    fn group_topics_by_channel_preserves_order_and_never_emits_empty_channels() {
        let now = chrono::Utc::now();
        let ch_a = Uuid::from_u128(101);
        let ch_b = Uuid::from_u128(102);
        let mk = |id: u128, ch: Uuid| MemTopicRead {
            topic_id: Uuid::from_u128(id),
            channel_id: ch,
            parent_id: None,
            depth: 0,
            label: format!("t{id}"),
            path: vec![format!("t{id}")],
            item_count: 1,
            summary: None,
            summary_created_at: None,
            latest_item_at: now,
            evidence: vec![],
        };
        let grouped = group_topics_by_channel(&[mk(1, ch_a), mk(2, ch_b), mk(3, ch_a)]);
        assert_eq!(grouped.len(), 2);
        assert_eq!(grouped[0].channel_id, ch_a.to_string());
        assert_eq!(grouped[0].topics.len(), 2);
        assert_eq!(grouped[1].channel_id, ch_b.to_string());
        assert_eq!(grouped[1].topics.len(), 1);
        assert!(group_topics_by_channel(&[]).is_empty());
    }

    #[test]
    fn openapi_declares_memory_topic_routes_and_schemas() {
        let spec = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/openapi.yaml"
        ))
        .expect("read docs/api/openapi.yaml");
        for needle in [
            "/v1/workspaces/{workspaceId}/channels/{channelId}/memory/topics:",
            "operationId: listChannelMemoryTopics",
            "/v1/workspaces/{workspaceId}/memory/topics:",
            "operationId: listWorkspaceMemoryTopics",
            "/v1/workspaces/{workspaceId}/memory/topics/{topicId}:",
            "operationId: getMemoryTopic",
            "/v1/workspaces/{workspaceId}/memory/topics/{topicId}/evidence:",
            "operationId: getMemoryTopicEvidence",
            "MemoryTopicId:",
            "MemoryTopicEvidenceRef:",
            "MemoryTopic:",
            "ChannelMemoryTopicListResponse:",
            "WorkspaceMemoryTopicListResponse:",
            "MemoryTopicDetailResponse:",
            "MemoryTopicEvidenceResponse:",
        ] {
            assert!(spec.contains(needle), "openapi.yaml missing {needle}");
        }
    }

    #[test]
    fn settings_response_exposes_operator_switches_only_to_workspace_admins() {
        let off = momo_agent::MemoryOperatorSwitches::default();
        let member_baseline =
            serde_json::to_vec(&settings_response(&[], None)).expect("serialize member baseline");

        for read_tools_enabled in [false, true] {
            for off_server_delivery_enabled in [false, true] {
                let switches = momo_agent::MemoryOperatorSwitches {
                    read_tools_enabled,
                    off_server_delivery_enabled,
                    agent_default_enabled: true,
                };

                // Positive controls: workspace Owner and Admin receive only the two boolean flags.
                for admin_role in [WorkspaceRole::Owner, WorkspaceRole::Admin] {
                    let resolved = operator_switches_for_role(admin_role, switches);
                    assert_eq!(resolved, Some(switches), "{admin_role:?}");
                    let json = serde_json::to_value(settings_response(&[], resolved))
                        .expect("serialize admin settings");
                    let op = json["operatorSwitches"]
                        .as_object()
                        .expect("workspace admin must receive operatorSwitches");
                    assert_eq!(op.len(), 2, "only the two boolean switches may appear");
                    assert_eq!(
                        op.get("readToolsEnabled"),
                        Some(&serde_json::json!(read_tools_enabled))
                    );
                    assert_eq!(
                        op.get("offServerDeliveryEnabled"),
                        Some(&serde_json::json!(off_server_delivery_enabled))
                    );
                }

                // Negative controls: Member and Guest responses are byte-identical with no key.
                for non_admin_role in [WorkspaceRole::Member, WorkspaceRole::Guest] {
                    let resolved = operator_switches_for_role(non_admin_role, switches);
                    assert_eq!(resolved, None, "{non_admin_role:?}");
                    let bytes = serde_json::to_vec(&settings_response(&[], resolved))
                        .expect("serialize non-admin settings");
                    assert_eq!(
                        bytes, member_baseline,
                        "{non_admin_role:?} response bytes must not change for {switches:?}"
                    );
                    let json: serde_json::Value =
                        serde_json::from_slice(&bytes).expect("parse non-admin settings");
                    assert!(
                        json.get("operatorSwitches").is_none(),
                        "{non_admin_role:?} must not see operatorSwitches"
                    );
                }
            }
        }

        // Default switches are both off.
        let default_admin = serde_json::to_value(settings_response(
            &[],
            operator_switches_for_role(WorkspaceRole::Admin, off),
        ))
        .expect("serialize default admin settings");
        assert_eq!(
            default_admin["operatorSwitches"],
            serde_json::json!({
                "readToolsEnabled": false,
                "offServerDeliveryEnabled": false
            })
        );
    }

    #[test]
    fn openapi_declares_memory_operator_switches_on_settings_response() {
        let spec = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../docs/api/openapi.yaml"
        ))
        .expect("read docs/api/openapi.yaml");
        for needle in [
            "MemoryOperatorSwitches:",
            "readToolsEnabled:",
            "offServerDeliveryEnabled:",
            "operatorSwitches: {$ref: \"#/components/schemas/MemoryOperatorSwitches\"}",
        ] {
            assert!(spec.contains(needle), "openapi.yaml missing {needle}");
        }
    }
}
