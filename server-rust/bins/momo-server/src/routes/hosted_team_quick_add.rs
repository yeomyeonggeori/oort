//! ADR-0162 증보 17 (#7504 / #7505, AI-E1): admin channel quick-add for an
//! already-connected, proved team hosted agent — zero jobs, zero widened
//! permissions, server-computed preview + 1-time signed `previewToken`.
//!
//! ## Routes
//! * `GET /v1/workspaces/{ws}/channels/{channel}/hosted-team-agents/addable`
//! * `POST /v1/workspaces/{ws}/channels/{channel}/hosted-team-agents/{connection}/approve`
//!
//! ## Invariants enforced here
//! 1. **Approver boundary (`QA1` · `QA-T1`)**: `PrincipalKind::Human` +
//!    `FullPersonSession` + active non-deleted human + workspace `owner`/`admin`
//!    (403 before channel/connection lookup) + active member of `{channel}`
//!    (404 for outsiders, hiding private channels and non-member public rooms).
//! 2. **Channel & switch exclusions (`QA1` · `QA-T3`)**: both
//!    `MOMO_HOSTED_DELIVERY_ENABLED` and `MOMO_HOSTED_QUICK_ADD_ENABLED` (`OD-Q4`)
//!    must be on (`409 hosted_delivery_disabled` otherwise). Guests, confidential
//!    channels (ADR-0231 single predicate), archived channels, and DM/group DMs
//!    return 0 candidates on GET and `409 channel_not_eligible_quick_add` on POST.
//! 3. **D13 (`OD-Q1` narrowest default)**: unlisted public and private channels
//!    require the agent to already be a live member (`grant_hosted_channels_in_tx`).
//! 4. **Personal connection separation (`QA4` · `PX2`)**: 0 personal candidates
//!    on GET; foreign personal connection -> `404` (non-existence oracle);
//!    caller's own personal connection -> `409 personal_connection_requires_seat_request`
//!    (with bounded separate-tx refusal audit). Unclassified (`classification IS NULL`)
//!    agents with an owner are excluded from GET candidates, return `409 classification_pending`
//!    to their owner, and return `404` to non-owners (existence does not leak).
//! 5. **Lock order (`QA3 §2`)**: matches `channels::add_member` (R30) and
//!    `hosted_connection::prove_hosted_binding_in_tx`:
//!    `caller workspace_membership (FOR UPDATE) -> channel (FOR UPDATE OF c) ->`
//!    `hosted_agent_connection (FOR UPDATE) + lock_in_place_grant_slot_in_tx ->`
//!    `token (FOR SHARE) -> target member/agent (FOR SHARE OF m) ->`
//!    `live agent_channel_read_grant (FOR UPDATE)`.
//! 6. **Single-tx atomicity & 0 jobs (`QA3`)**: `with_tenant_tx_prelude` rolls
//!    back on every refusal or error; success atomically commits `jti`
//!    consumption + `grant_hosted_channels_in_tx` (`approved_channel_ids` +
//!    `membership`) + `hosted_connection.channels_granted` audit (`via:
//!    "admin_channel_quick_add"`). Zero `agent_run`, `agent_job`,
//!    `hosted_inbox`, `agent_channel_read_grant`, `agent_team_memory_grant`,
//!    `hosted_channel_call_policy`, or doorbell/ephemeral writes.
//! 7. **Separate-tx bounded refusal audit (`QA3 §2 item 5` · `QA-P6`)**: written
//!    only after main tx rollback, max 1 row per 60s per
//!    `(ws, approver, ch, conn, code)` and max 30 rows per hour per
//!    `(ws, approver)`.

use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::Response;
use axum::{Extension, Json};
use chrono::Utc;
use momo_agent::{
    inert_display_name, load_raw_channel_read_grant_for_quick_add_in_tx, ChannelReadTier,
    RawChannelReadGrantState, AUDIT_CHANNELS_GRANTED, AUDIT_CHANNELS_GRANTED_SCHEMA,
    CODE_CLASSIFICATION_PENDING,
};
use momo_auth::{
    active_workspace_role, active_workspace_role_for_update, channel_is_open_to_agent_d13,
    compute_snapshot_sha256, constant_time_eq_32, consume_preview_jti_in_tx,
    evaluate_channel_quick_add_eligibility, evaluate_quick_add_scopes_and_read_tier,
    grant_hosted_channels_in_tx, is_preview_jti_consumed_in_tx, mint_preview_token,
    verify_preview_token, ChannelQuickAddFacts, Principal, PrincipalKind, QuickAddPreviewBinding,
    QuickAddPreviewVerifyError, QuickAddRawReadGrantState, QuickAddScopeError,
    QuickAddSnapshotInput, QuickAddStoredReadTier, HOSTED_AGENT_PORT_AUDIENCE,
    HOSTED_QUICK_ADD_AUDIT_VIA, HOSTED_QUICK_ADD_PREVIEW_MAX_BYTES, MAX_HOSTED_APPROVED_CHANNELS,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::{self, Row};
use momo_db::{with_tenant_tx, with_tenant_tx_prelude, DbError, PgConnection};
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::audit_via_token_id;
use crate::AppState;

// ---------------------------------------------------------------------------
// Closed error codes (ADR-0162 증보 17 QA4 §3)
// ---------------------------------------------------------------------------

pub const CODE_INVALID_REQUEST: &str = "invalid_request";
pub const CODE_FORBIDDEN: &str = "forbidden";
pub const CODE_NOT_FOUND: &str = "not_found";
pub const CODE_HOSTED_DELIVERY_DISABLED: &str = "hosted_delivery_disabled";
pub const CODE_CHANNEL_NOT_ELIGIBLE_QUICK_ADD: &str = "channel_not_eligible_quick_add";
pub const CODE_PERSONAL_CONNECTION_REQUIRES_SEAT_REQUEST: &str =
    "personal_connection_requires_seat_request";
pub const CODE_CONNECTION_NOT_READY: &str = "connection_not_ready";
pub const CODE_SCOPE_COMBINATION_NOT_ELIGIBLE: &str = "scope_combination_not_eligible";
pub const CODE_READ_TIER_UNRESOLVABLE: &str = "read_tier_unresolvable";
pub const CODE_ALREADY_SEATED: &str = "already_seated";
pub const CODE_CHANNEL_LIMIT_REACHED: &str = "channel_limit_reached";
pub const CODE_PENDING_APPROVAL_EXISTS: &str = "pending_approval_exists";
pub const CODE_APPROVAL_PREVIEW_EXPIRED: &str = "approval_preview_expired";
pub const CODE_APPROVAL_PREVIEW_REUSED: &str = "approval_preview_reused";
pub const CODE_APPROVAL_PREVIEW_STALE: &str = "approval_preview_stale";

/// Audit action & schema for bounded separate-tx quick-add refusals (QA3 §2).
pub const AUDIT_QUICK_ADD_REFUSED: &str = "hosted_agent.quick_add.refused";
pub const AUDIT_QUICK_ADD_REFUSED_SCHEMA: &str = "momo.hosted_agent.quick_add_refused.v1";

/// Bounded refusal audit caps (QA-P6): max 1 per 60s per same tuple and max 30/hour per approver.
pub const REFUSAL_AUDIT_DEDUPE_WINDOW_SECS: u64 = 60;
pub const REFUSAL_AUDIT_HOURLY_WINDOW_SECS: u64 = 3600;
pub const REFUSAL_AUDIT_HOURLY_LIMIT: u32 = 30;

// ---------------------------------------------------------------------------
// Response DTOs (camelCase JSON, matching OpenAPI & QA2/QA4)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAddChannelDto {
    pub channel_id: String,
    pub channel_name: String,
    pub kind: String,
    pub browse_listed: bool,
    pub member_count: i64,
    pub has_guests: bool,
    pub is_confidential: bool,
    pub archived: bool,
    pub eligible_for_quick_add: bool,
    pub ineligible_reason: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAddCandidateDto {
    pub connection_id: String,
    pub agent_member_id: String,
    pub agent_display_name: String,
    pub handle: String,
    pub classification: &'static str,
    pub execution_place: &'static str,
    pub verified_brand_badge: Option<&'static str>,
    pub auth_mode: String,
    pub approved_channel_count_before: usize,
    pub approved_channel_count_after: usize,
    pub max_approved_channels: usize,
    pub effective_scopes: Vec<String>,
    pub effective_read_tier: &'static str,
    pub effective_read_grant_id: Option<String>,
    pub effective_read_approved_at_ms: Option<i64>,
    pub can_write_messages: bool,
    pub can_report_runs: bool,
    pub can_receive_inbox: bool,
    pub can_claim_jobs: bool,
    pub can_propose_workspace_actions: bool,
    pub existing_team_memory_grant: bool,
    pub newly_granted_scopes_count: u32,
    pub newly_granted_team_memory_count: u32,
    pub newly_granted_read_tier_upgrades_count: u32,
    pub newly_granted_teammate_call_count: u32,
    pub jobs_enqueued_on_approve: u32,
    pub already_channel_member: bool,
    pub re_seat: bool,
    pub preview_token: String,
    pub expires_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListAddableHostedTeamAgentsResponse {
    pub channel: QuickAddChannelDto,
    pub max_approved_channels: usize,
    pub candidates: Vec<QuickAddCandidateDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApproveHostedTeamAgentQuickAddResponse {
    pub connection_id: String,
    pub channel_id: String,
    pub agent_member_id: String,
    pub approved_channel_count: usize,
    pub effective_read_tier: &'static str,
    pub effective_read_grant_id: Option<String>,
    pub effective_read_approved_at_ms: Option<i64>,
    pub re_seated: bool,
    pub jobs_enqueued: u32,
}

// ---------------------------------------------------------------------------
// Middleware & request validation helpers
// ---------------------------------------------------------------------------

/// Route-level middleware guaranteeing `Cache-Control: no-store` and
/// `Pragma: no-cache` on **every** response (200, 400, 401, 403, 404, 409, 500;
/// `QA-T14`).
pub async fn no_store_middleware(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

fn require_full_human_session(
    principal: &Principal,
    full_person_session: Option<&Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    if principal.kind != PrincipalKind::Human || full_person_session.is_none() {
        return Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_FORBIDDEN,
            "a full human workspace admin session is required",
        ));
    }
    Ok(())
}

fn parse_workspace_scope(raw: &str, principal: &Principal) -> Result<Uuid, ApiError> {
    let workspace_id = Uuid::parse_str(raw).map_err(|_| {
        ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_INVALID_REQUEST,
            "invalid workspace id",
        )
    })?;
    if workspace_id != principal.workspace_id {
        return Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_FORBIDDEN,
            "workspace scope mismatch",
        ));
    }
    Ok(workspace_id)
}

fn parse_uuid_param(raw: &str, message: &'static str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw)
        .map_err(|_| ApiError::coded(StatusCode::BAD_REQUEST, CODE_INVALID_REQUEST, message))
}

/// Strictly parse closed request body `{"previewToken": "<non-empty>"}`
/// (`additionalProperties: false`, QA4 §2 · `QA-T11`).
pub(crate) fn parse_approve_body(bytes: &[u8]) -> Result<String, ApiError> {
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| {
        ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_INVALID_REQUEST,
            "request body must be a JSON object with previewToken",
        )
    })?;
    let Some(obj) = value.as_object() else {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_INVALID_REQUEST,
            "request body must be a JSON object",
        ));
    };
    if obj.len() != 1 || !obj.contains_key("previewToken") {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_INVALID_REQUEST,
            "request body must contain only previewToken",
        ));
    }
    let Some(raw) = obj.get("previewToken").and_then(serde_json::Value::as_str) else {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_INVALID_REQUEST,
            "previewToken must be a string",
        ));
    };
    if raw.is_empty()
        || raw.trim() != raw
        || raw.len() > HOSTED_QUICK_ADD_PREVIEW_MAX_BYTES
        || raw.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_INVALID_REQUEST,
            "previewToken format is invalid",
        ));
    }
    Ok(raw.to_string())
}

/// Single confidential-channel predicate for quick-add (`list_addable` · `approve`).
///
/// ADR-0231 D5 · D7 (#7679): reads `channel_file_policy.is_confidential` inside the caller's
/// tenant transaction (`false` when no policy row exists yet).
pub(crate) async fn channel_is_confidential(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<bool, DbError> {
    let confidential: Option<bool> = sqlx::query_scalar(
        "SELECT is_confidential \
           FROM channel_file_policy \
          WHERE workspace_id = $1 \
            AND channel_id = $2",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(confidential.unwrap_or(false))
}

/// Why a channel cannot take an agent invite (ADR-0162 증보 18 `channel_not_eligible.reason`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InviteChannelIneligible {
    /// Private, or public but out of the browse list: a new agent is no member yet, so ADR-0224 D13
    /// leaves it only the listed public channels.
    NotListed,
    Archived,
    Dm,
    HasGuests,
    Confidential,
}

impl InviteChannelIneligible {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NotListed => "not_listed",
            Self::Archived => "archived",
            Self::Dm => "dm",
            Self::HasGuests => "has_guests",
            Self::Confidential => "confidential",
        }
    }
}

/// The channel half of an invite's conditions, on the channel locked `FOR SHARE` — made, redeemed
/// and entered all ask here (ADR-0162 증보 18 IV4). `None` = eligible, `Some(None)` = no such
/// channel, `Some(Some(why))` = refused. The judgment is quick-add's own two predicates and
/// [`channel_is_confidential`]; only the words differ.
///
/// `FOR SHARE`, not quick-add's `FOR UPDATE`: the first connection goes on to `channel_seq`, which a
/// message send holds while its foreign keys ask for `KEY SHARE` on the channel. A guest seated in
/// the same instant may therefore be missed (증보 18 A6: the seated agent then follows the guest
/// rules every member does).
pub(crate) async fn invite_channel_ineligibility_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<Option<Option<InviteChannelIneligible>>, DbError> {
    let Some(facts) = share_channel_facts_in_tx(conn, workspace_id, channel_id).await? else {
        return Ok(Some(None));
    };
    let facts = facts.judged();
    use momo_auth::ChannelQuickAddIneligibleReason as Reason;
    let why = match evaluate_channel_quick_add_eligibility(&facts) {
        Err(Reason::Dm) => Some(InviteChannelIneligible::Dm),
        Err(Reason::Archived) => Some(InviteChannelIneligible::Archived),
        // An unlisted channel says so before anything else about it.
        _ if !channel_is_open_to_agent_d13(&facts, false) => {
            Some(InviteChannelIneligible::NotListed)
        }
        Err(Reason::IsConfidential) => Some(InviteChannelIneligible::Confidential),
        Err(Reason::HasGuests) => Some(InviteChannelIneligible::HasGuests),
        Err(Reason::NotOpenToAgentD13) => Some(InviteChannelIneligible::NotListed),
        Ok(()) => None,
    };
    Ok(why.map(Some))
}

/// Is this a channel no administrator widens a connection into with one act: a guest's or a confidential
/// channel, an archived one, a direct message (증보 17's exclusions)? Asked of an agent about to be **seated**
/// there (ADR-0162 증보 20 SY2), so whether the channel is listed does not come into it. The channel is locked
/// `FOR SHARE`; one that is not there is excluded.
pub(crate) async fn channel_is_excluded_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<bool, DbError> {
    let facts = share_channel_facts_in_tx(conn, workspace_id, channel_id).await?;
    Ok(facts.is_none_or(|facts| evaluate_channel_quick_add_eligibility(&facts.judged()).is_err()))
}

struct SharedChannelFacts {
    kind: String,
    browse_listed: bool,
    archived: bool,
    has_guests: bool,
    is_confidential: bool,
}

impl SharedChannelFacts {
    fn judged(&self) -> ChannelQuickAddFacts<'_> {
        ChannelQuickAddFacts {
            kind: &self.kind,
            browse_listed: self.browse_listed,
            archived: self.archived,
            has_guests: self.has_guests,
            is_confidential: self.is_confidential,
        }
    }
}

/// The channel's facts, with the channel locked `FOR SHARE` first.
async fn share_channel_facts_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
) -> Result<Option<SharedChannelFacts>, DbError> {
    let row = sqlx::query(
        "SELECT c.kind::text AS kind, c.browse_listed, (c.archived_at IS NOT NULL) AS archived \
           FROM channel c WHERE c.workspace_id = $1 AND c.id = $2 FOR SHARE OF c",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    // Read after the lock is granted, so a guest seated before it is seen.
    let has_guests: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM membership gm \
             LEFT JOIN workspace_membership gwm \
               ON gwm.workspace_id = gm.workspace_id AND gwm.member_id = gm.member_id \
            WHERE gm.workspace_id = $1 AND gm.channel_id = $2 AND gm.left_at IS NULL \
              AND (gm.role = 'guest' OR gwm.role = 'guest'))",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(Some(SharedChannelFacts {
        kind: row.try_get("kind")?,
        browse_listed: row.try_get("browse_listed")?,
        archived: row.try_get("archived")?,
        has_guests,
        is_confidential: channel_is_confidential(conn, workspace_id, channel_id).await?,
    }))
}

/// Classification & personal-connection visibility verdict for quick-add `approve`.
///
/// * Confirmed personal (`classification = 'personal'` or `personal_external_owner_id IS NOT NULL`):
///   owner -> `OwnPersonal` (`409 personal_connection_requires_seat_request`),
///   non-owner -> `HiddenNotFound` (`404 not_found`).
/// * Unclassified / pending (`classification_status != 'classified'` or `classification IS NULL`):
///   owner (or ownerless) -> `ClassificationPending` (`409 classification_pending`),
///   non-owner when `owner_human_id IS NOT NULL` -> `HiddenNotFound` (`404 not_found`,
///   existence does not leak).
/// * Confirmed non-personal classified agent -> `ConfirmedTeam` (still gated by the
///   readiness check requiring `classification == "team"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetClassificationVerdict {
    ConfirmedTeam,
    OwnPersonal,
    HiddenNotFound,
    ClassificationPending,
}

pub fn evaluate_target_classification_for_quick_add(
    classification: Option<&str>,
    classification_status: Option<&str>,
    personal_external_owner_id: Option<Uuid>,
    owner_human_id: Option<Uuid>,
    actor_member_id: Uuid,
) -> TargetClassificationVerdict {
    let is_confirmed_personal =
        classification == Some("personal") || personal_external_owner_id.is_some();
    if is_confirmed_personal {
        let effective_owner = personal_external_owner_id.or(owner_human_id);
        if effective_owner == Some(actor_member_id) {
            return TargetClassificationVerdict::OwnPersonal;
        }
        return TargetClassificationVerdict::HiddenNotFound;
    }

    if classification_status != Some("classified") || classification.is_none() {
        if let Some(owner) = owner_human_id {
            if owner != actor_member_id {
                return TargetClassificationVerdict::HiddenNotFound;
            }
        }
        return TargetClassificationVerdict::ClassificationPending;
    }

    TargetClassificationVerdict::ConfirmedTeam
}

/// What decides whether an administrator may widen a hosted agent's connection by one channel with one act.
pub(crate) struct WideningTarget {
    is_active_agent: bool,
    in_workspace: bool,
    classification: Option<String>,
    classification_status: Option<String>,
    personal_external_owner_id: Option<Uuid>,
    owner_human_id: Option<Uuid>,
    invocation_scope: Option<String>,
    connector_owner_human_id: Option<Uuid>,
    paused: bool,
}

impl WideningTarget {
    pub(crate) fn verdict_for(&self, actor_member_id: Uuid) -> TargetClassificationVerdict {
        evaluate_target_classification_for_quick_add(
            self.classification.as_deref(),
            self.classification_status.as_deref(),
            self.personal_external_owner_id,
            self.owner_human_id,
            actor_member_id,
        )
    }

    /// The agent's half of 「활성·증명된 확정 팀 연결」 (증보 17 QA1): an active team agent of this workspace that is
    /// not paused and belongs to nobody in particular. The connection's half is the caller's.
    pub(crate) fn is_ready(&self) -> bool {
        self.is_active_agent
            && self.in_workspace
            && self.classification.as_deref() == Some("team")
            && !self.paused
            && self.invocation_scope.as_deref() != Some("owner_only")
            && self.connector_owner_human_id.is_none()
    }
}

/// The facts of [`WideningTarget`], with the agent's `member` row locked `FOR SHARE` — after its connection,
/// the hosted canon's order. `None` = no such member, or one that was removed.
pub(crate) async fn share_widening_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<WideningTarget>, DbError> {
    let row = sqlx::query(
        "SELECT (m.kind = 'agent' AND m.status = 'active') AS is_active_agent, \
                (wm.member_id IS NOT NULL) AS in_workspace, \
                a.classification, \
                a.classification_status, \
                a.personal_external_owner_id, \
                a.owner_human_id, \
                a.invocation_scope::text AS invocation_scope, \
                a.connector_owner_human_id, \
                COALESCE(ap.paused, true) AS paused \
           FROM member m \
           LEFT JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id \
            AND wm.member_id = m.id \
           LEFT JOIN agent a \
             ON a.workspace_id = m.workspace_id \
            AND a.member_id = m.id \
           LEFT JOIN agent_profile ap \
             ON ap.workspace_id = m.workspace_id \
            AND ap.agent_member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.id = $2 \
            AND m.deleted_at IS NULL \
          FOR SHARE OF m",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(WideningTarget {
        is_active_agent: row.try_get("is_active_agent")?,
        in_workspace: row.try_get("in_workspace")?,
        classification: row.try_get("classification")?,
        classification_status: row.try_get("classification_status")?,
        personal_external_owner_id: row.try_get("personal_external_owner_id")?,
        owner_human_id: row.try_get("owner_human_id")?,
        invocation_scope: row.try_get("invocation_scope")?,
        connector_owner_human_id: row.try_get("connector_owner_human_id")?,
        paused: row.try_get("paused")?,
    }))
}

pub(crate) fn map_raw_read_grant(state: RawChannelReadGrantState) -> QuickAddRawReadGrantState {
    match state {
        RawChannelReadGrantState::NeverTiered => QuickAddRawReadGrantState::NeverTiered,
        RawChannelReadGrantState::RevokedOnly => QuickAddRawReadGrantState::RevokedOnly,
        RawChannelReadGrantState::Unresolvable => QuickAddRawReadGrantState::Unresolvable,
        RawChannelReadGrantState::Live {
            id,
            tier,
            approved_at_ms,
        } => QuickAddRawReadGrantState::Live {
            id,
            tier: match tier {
                ChannelReadTier::MentionThread => QuickAddStoredReadTier::MentionThread,
                ChannelReadTier::SinceApproved => QuickAddStoredReadTier::SinceApproved,
                ChannelReadTier::History => QuickAddStoredReadTier::History,
            },
            approved_at_ms,
        },
    }
}

/// Check whether any unexpired pending `hosted.channels.grant` approval card
/// (either 증보 5 G2 `server_in_place` or ADR-0186 V5 agent-proposed) or
/// pending `hosted_seat_request` exists for `(connection_id, channel_id)`.
async fn has_pending_approval_for_connection_channel_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
    channel_id: Uuid,
) -> Result<bool, DbError> {
    let conn_str = connection_id.to_string();
    let ch_str = channel_id.to_string();
    let has_card: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 \
              FROM approval \
             WHERE workspace_id = $1 \
               AND action_type = 'workspace_action' \
               AND status = 'pending' \
               AND (expires_at IS NULL OR expires_at > now()) \
               AND payload->'action'->>'id' = 'hosted.channels.grant' \
               AND ( \
                     payload->'action'->'pins'->>'connection' = $2 \
                  OR payload->'action'->'pins'->>'hostedConnection' = $2 \
               ) \
               AND ( \
                     (payload->'action'->'pins'->'channels') @> jsonb_build_array($3::text) \
                  OR channel_id = $4 \
               ) \
         )",
    )
    .bind(workspace_id)
    .bind(&conn_str)
    .bind(&ch_str)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    if has_card {
        return Ok(true);
    }
    let has_seat_request: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 \
              FROM hosted_seat_request \
             WHERE workspace_id = $1 \
               AND connection_id = $2 \
               AND channel_id = $3 \
               AND status = 'pending' \
         )",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(has_seat_request)
}

/// Separate-tx bounded refusal audit (`QA3 §2 item 5` · `QA-P6`).
///
/// Enforces:
/// * 60-second dedupe per `(workspace_id, approver_member_id, channel_id, connection_id, refusal_code)`
/// * 30-row hourly ceiling per `(workspace_id, approver_member_id)`
/// * Runs in a fresh `with_tenant_tx` (`SET LOCAL app.workspace_id`, `BYPASSRLS` 0)
///   only after the main approval transaction rolled back with 0 writes.
struct RefusalAuditInput {
    workspace_id: Uuid,
    approver_member_id: Uuid,
    channel_id: Uuid,
    connection_id: Uuid,
    agent_member_id: Option<Uuid>,
    via_token_id: Option<Uuid>,
    refusal_code: &'static str,
}

async fn record_bounded_quick_add_refusal_audit(state: &AppState, input: RefusalAuditInput) {
    let RefusalAuditInput {
        workspace_id,
        approver_member_id,
        channel_id,
        connection_id,
        agent_member_id,
        via_token_id,
        refusal_code,
    } = input;
    let dedupe_bucket = format!(
        "quick_add_refusal_dedupe:{workspace_id}:{approver_member_id}:{channel_id}:{connection_id}:{refusal_code}"
    );
    let hourly_bucket = format!("quick_add_refusal_hour:{workspace_id}:{approver_member_id}");
    let dedupe_window = Duration::from_secs(REFUSAL_AUDIT_DEDUPE_WINDOW_SECS);
    let hourly_window = Duration::from_secs(REFUSAL_AUDIT_HOURLY_WINDOW_SECS);
    let agent_port = state.agent_port.clone();
    let pool = state.pool.clone();

    let mut entry = AuditEntry::new(workspace_id, AUDIT_QUICK_ADD_REFUSED)
        .by(approver_member_id)
        .target("hosted_connection", connection_id)
        .via_token(via_token_id)
        .with_schema(
            AUDIT_QUICK_ADD_REFUSED_SCHEMA,
            json!({
                "connection_id": connection_id.to_string(),
                "channel_id": channel_id.to_string(),
                "refusal_code": refusal_code,
            }),
        );
    if let Some(agent_id) = agent_member_id {
        entry = entry.about(agent_id);
    }

    let task = tokio::spawn(async move {
        let now = Instant::now();
        if !agent_port
            .limiter
            .check_at(&dedupe_bucket, 1, dedupe_window, now)
            .allowed
        {
            return;
        }
        if !agent_port
            .limiter
            .check_at(
                &hourly_bucket,
                REFUSAL_AUDIT_HOURLY_LIMIT,
                hourly_window,
                now,
            )
            .allowed
        {
            agent_port.limiter.forget_at(&dedupe_bucket, now);
            return;
        }
        let written = with_tenant_tx(&pool, workspace_id, move |conn| {
            Box::pin(async move { write_audit(conn, &entry).await.map(|_| ()) })
        })
        .await;
        if let Err(error) = written {
            agent_port.limiter.forget_at(&dedupe_bucket, now);
            agent_port.limiter.forget_at(&hourly_bucket, now);
            tracing::error!(
                error = %error,
                refusal_code,
                "quick-add refusal audit write failed; the 409 refusal and 0 main-tx writes stand"
            );
        }
    });
    if let Err(error) = task.await {
        tracing::error!(error = %error, "quick-add refusal audit task failed to complete");
    }
}

// ---------------------------------------------------------------------------
// Internal transaction error that guarantees Postgres ROLLBACK on any refusal
// ---------------------------------------------------------------------------

struct QuickAddRefusal {
    api: ApiError,
    audit_code: Option<&'static str>,
    agent_member_id: Option<Uuid>,
}

impl QuickAddRefusal {
    fn plain(status: StatusCode, code: &'static str, message: &'static str) -> Self {
        Self {
            api: ApiError::coded(status, code, message),
            audit_code: None,
            agent_member_id: None,
        }
    }

    fn audited(
        status: StatusCode,
        code: &'static str,
        message: &'static str,
        agent_member_id: Option<Uuid>,
    ) -> Self {
        Self {
            api: ApiError::coded(status, code, message),
            audit_code: Some(code),
            agent_member_id,
        }
    }
}

enum QuickAddTxError {
    Refusal(QuickAddRefusal),
    Db(DbError),
}

impl From<DbError> for QuickAddTxError {
    fn from(err: DbError) -> Self {
        Self::Db(err)
    }
}

impl From<sqlx::Error> for QuickAddTxError {
    fn from(err: sqlx::Error) -> Self {
        Self::Db(DbError::from(err))
    }
}

// ---------------------------------------------------------------------------
// GET /v1/workspaces/{ws}/channels/{channel}/hosted-team-agents/addable
// ---------------------------------------------------------------------------

pub async fn list_addable(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
) -> Result<Json<ListAddableHostedTeamAgentsResponse>, ApiError> {
    require_full_human_session(&principal, full_person_session.as_ref())?;
    let workspace_id = parse_workspace_scope(&workspace, &principal)?;
    let channel_id = parse_uuid_param(&channel, "invalid channel id")?;

    let actor_member_id = principal.member_id;
    let hosted_delivery_enabled = state.agent_port.config.hosted_delivery_enabled;
    let hosted_quick_add_enabled = state.hosted_quick_add_enabled;
    let access_layer_enabled = state.channel_access_layer_enabled;
    let agent_default_ok = state.memory_operator_switches.agent_default_enabled;
    let preview_key = *state.hosted_quick_add_preview_key;
    let now_ms = Utc::now().timestamp_millis();

    let result: Result<ListAddableHostedTeamAgentsResponse, QuickAddTxError> =
        with_tenant_tx_prelude(
            &state.pool,
            workspace_id,
            |_conn| Box::pin(async move { Ok(()) }),
            |_conn| Box::pin(async move { Ok(()) }),
            move |conn| {
                Box::pin(async move {
                    // 1. Caller must be an active non-deleted human workspace owner/admin
                    // BEFORE any channel or connection lookup (QA4 Threat ① · QA-T1).
                    let caller_human_active: bool = sqlx::query_scalar(
                        "SELECT EXISTS ( \
                            SELECT 1 FROM member \
                             WHERE workspace_id = $1 AND id = $2 \
                               AND kind = 'human' AND status = 'active' AND deleted_at IS NULL \
                         )",
                    )
                    .bind(workspace_id)
                    .bind(actor_member_id)
                    .fetch_one(&mut *conn)
                    .await?;
                    if !caller_human_active {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::FORBIDDEN,
                            CODE_FORBIDDEN,
                            "active workspace admin required",
                        )));
                    }
                    let is_admin = active_workspace_role(conn, workspace_id, actor_member_id)
                        .await
                        .map_err(DbError::from)?
                        .is_some_and(|role| role.is_admin());
                    if !is_admin {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::FORBIDDEN,
                            CODE_FORBIDDEN,
                            "workspace owner or admin role required",
                        )));
                    }

                    // 2. Target channel & caller active membership (outsider admin -> 404).
                    let ch_row = sqlx::query(
                        "SELECT c.name, \
                                c.kind::text AS kind, \
                                c.browse_listed, \
                                (c.archived_at IS NOT NULL) AS archived, \
                                (actor_ms.id IS NOT NULL) AS actor_in_channel, \
                                (SELECT count(*) FROM membership cm \
                                  WHERE cm.workspace_id = c.workspace_id \
                                    AND cm.channel_id = c.id \
                                    AND cm.left_at IS NULL) AS member_count, \
                                EXISTS ( \
                                  SELECT 1 FROM membership gm \
                                  LEFT JOIN workspace_membership gwm \
                                    ON gwm.workspace_id = gm.workspace_id \
                                   AND gwm.member_id = gm.member_id \
                                  WHERE gm.workspace_id = c.workspace_id \
                                    AND gm.channel_id = c.id \
                                    AND gm.left_at IS NULL \
                                    AND (gm.role = 'guest' OR gwm.role = 'guest') \
                                ) AS has_guests \
                           FROM channel c \
                           LEFT JOIN membership actor_ms \
                             ON actor_ms.workspace_id = c.workspace_id \
                            AND actor_ms.channel_id = c.id \
                            AND actor_ms.member_id = $3 \
                            AND actor_ms.left_at IS NULL \
                          WHERE c.workspace_id = $1 \
                            AND c.id = $2",
                    )
                    .bind(workspace_id)
                    .bind(channel_id)
                    .bind(actor_member_id)
                    .fetch_optional(&mut *conn)
                    .await?;

                    let Some(ch_row) = ch_row else {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::NOT_FOUND,
                            CODE_NOT_FOUND,
                            "channel not found",
                        )));
                    };
                    let actor_in_channel: bool = ch_row.try_get("actor_in_channel")?;
                    if !actor_in_channel {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::NOT_FOUND,
                            CODE_NOT_FOUND,
                            "channel not found",
                        )));
                    }

                    // 3. Delivery & dedicated quick-add switch check (OD-Q4 · 되돌리기).
                    if !hosted_delivery_enabled || !hosted_quick_add_enabled {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::CONFLICT,
                            CODE_HOSTED_DELIVERY_DISABLED,
                            "hosted channel quick-add is currently disabled",
                        )));
                    }

                    // A 1:1 conversation has no name; it is answered like every other channel this is not for.
                    let channel_name: Option<String> = ch_row.try_get("name")?;
                    let channel_kind: String = ch_row.try_get("kind")?;
                    let browse_listed: bool = ch_row.try_get("browse_listed")?;
                    let archived: bool = ch_row.try_get("archived")?;
                    let member_count: i64 = ch_row.try_get("member_count")?;
                    let has_guests: bool = ch_row.try_get("has_guests")?;
                    let is_confidential =
                        channel_is_confidential(conn, workspace_id, channel_id).await?;

                    let channel_facts = ChannelQuickAddFacts {
                        kind: &channel_kind,
                        browse_listed,
                        archived,
                        has_guests,
                        is_confidential,
                    };

                    let channel_eligibility =
                        evaluate_channel_quick_add_eligibility(&channel_facts);
                    let channel_dto = QuickAddChannelDto {
                        channel_id: channel_id.to_string(),
                        channel_name: channel_name.unwrap_or_default(),
                        kind: channel_kind.clone(),
                        browse_listed,
                        member_count,
                        has_guests,
                        is_confidential,
                        archived,
                        eligible_for_quick_add: channel_eligibility.is_ok(),
                        ineligible_reason: channel_eligibility.err().map(|r| r.as_str()),
                    };

                    if channel_eligibility.is_err() {
                        // Excluded channel (guests/confidential/archived/DM): 0 candidates, 0 connection queries.
                        return Ok(ListAddableHostedTeamAgentsResponse {
                            channel: channel_dto,
                            max_approved_channels: MAX_HOSTED_APPROVED_CHANNELS,
                            candidates: Vec::new(),
                        });
                    }

                    // 4. Load active, proved, classified team hosted connections with live token.
                    // Never selects clientInfo, raw secrets, or personal/pending connections.
                    let rows = sqlx::query(
                        "SELECT hc.id AS connection_id, \
                                hc.agent_member_id, \
                                hc.status::text AS connection_status, \
                                hc.auth_mode::text AS auth_mode, \
                                hc.approved_channel_ids, \
                                hc.approved_scopes, \
                                hc.active_token_id, \
                                t.scopes AS token_scopes, \
                                m.display_name, \
                                m.handle, \
                                (agent_ms.id IS NOT NULL AND agent_ms.left_at IS NULL) AS agent_active_in_channel, \
                                (agent_ms.id IS NOT NULL AND agent_ms.left_at IS NOT NULL) AS agent_departed_channel \
                           FROM hosted_agent_connection hc \
                           JOIN token t \
                             ON t.workspace_id = hc.workspace_id \
                            AND t.id = hc.active_token_id \
                            AND t.actor_member_id = hc.agent_member_id \
                            AND t.kind = 'agent_bearer' \
                            AND t.credential_class IN ('hosted_active', 'hosted_oauth_access') \
                            AND t.hosted_connection_id = hc.id \
                            AND t.audience = $2 \
                            AND t.revoked_at IS NULL \
                            AND (t.expires_at IS NULL OR t.expires_at > now()) \
                           JOIN member m \
                             ON m.workspace_id = hc.workspace_id \
                            AND m.id = hc.agent_member_id \
                            AND m.kind = 'agent' \
                            AND m.status = 'active' \
                            AND m.deleted_at IS NULL \
                           JOIN workspace_membership wm \
                             ON wm.workspace_id = m.workspace_id \
                            AND wm.member_id = m.id \
                           JOIN agent a \
                             ON a.workspace_id = m.workspace_id \
                            AND a.member_id = m.id \
                            AND a.classification_status = 'classified' \
                            AND a.classification = 'team' \
                            AND a.personal_external_owner_id IS NULL \
                            AND a.invocation_scope <> 'owner_only' \
                            AND a.connector_owner_human_id IS NULL \
                           JOIN agent_profile ap \
                             ON ap.workspace_id = m.workspace_id \
                            AND ap.agent_member_id = m.id \
                            AND ap.paused = false \
                           LEFT JOIN membership agent_ms \
                             ON agent_ms.workspace_id = hc.workspace_id \
                            AND agent_ms.channel_id = $3 \
                            AND agent_ms.member_id = hc.agent_member_id \
                          WHERE hc.workspace_id = $1 \
                            AND hc.status = 'active' \
                            AND hc.proved_at IS NOT NULL \
                            AND hc.active_token_id IS NOT NULL",
                    )
                    .bind(workspace_id)
                    .bind(HOSTED_AGENT_PORT_AUDIENCE)
                    .bind(channel_id)
                    .fetch_all(&mut *conn)
                    .await?;

                    let mut candidates: Vec<QuickAddCandidateDto> = Vec::new();
                    for row in rows {
                        let connection_id: Uuid = row.try_get("connection_id")?;
                        let agent_member_id: Uuid = row.try_get("agent_member_id")?;
                        let connection_status: String = row.try_get("connection_status")?;
                        let auth_mode: String = row.try_get("auth_mode")?;
                        let approved_channel_ids: Vec<Uuid> =
                            row.try_get("approved_channel_ids")?;
                        let approved_scopes: Vec<String> = row.try_get("approved_scopes")?;
                        let active_token_id: Uuid = row.try_get("active_token_id")?;
                        let token_scopes: Vec<String> = row.try_get("token_scopes")?;
                        let raw_display_name: String = row.try_get("display_name")?;
                        let handle: String = row.try_get("handle")?;
                        let agent_active_in_channel: bool =
                            row.try_get("agent_active_in_channel")?;
                        let agent_departed_channel: bool =
                            row.try_get("agent_departed_channel")?;

                        let already_approved = approved_channel_ids.contains(&channel_id);
                        // Already seated (approved + active member) -> exclude from addable list.
                        if already_approved && agent_active_in_channel {
                            continue;
                        }
                        // OD-Q1 narrowest default (D13): private/unlisted only if already active member.
                        if !channel_is_open_to_agent_d13(&channel_facts, agent_active_in_channel) {
                            continue;
                        }
                        let approved_before = approved_channel_ids.len();
                        let approved_after = if already_approved {
                            approved_before
                        } else {
                            approved_before + 1
                        };
                        if approved_after > MAX_HOSTED_APPROVED_CHANNELS {
                            continue;
                        }
                        if has_pending_approval_for_connection_channel_in_tx(
                            conn,
                            workspace_id,
                            connection_id,
                            channel_id,
                        )
                        .await?
                        {
                            continue;
                        }

                        let raw_read_state = load_raw_channel_read_grant_for_quick_add_in_tx(
                            conn,
                            workspace_id,
                            channel_id,
                            agent_member_id,
                            false,
                        )
                        .await?;
                        let Ok(scope_verdict) = evaluate_quick_add_scopes_and_read_tier(
                            &approved_scopes,
                            &token_scopes,
                            map_raw_read_grant(raw_read_state),
                            access_layer_enabled,
                        ) else {
                            // Excluded scope combo or unresolvable read tier -> omit from candidates.
                            continue;
                        };

                        let existing_team_memory_grant = momo_agent::can_agent_read_team_memory_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            agent_default_ok,
                        )
                        .await?;

                        let snapshot_sha256 = compute_snapshot_sha256(&QuickAddSnapshotInput {
                            active_token_id,
                            effective_scopes: &scope_verdict.effective_scopes,
                            channel_access_layer_enabled: access_layer_enabled,
                            hosted_delivery_enabled,
                            effective_read_tier: scope_verdict.effective_read_tier,
                            effective_read_grant_id: scope_verdict.effective_read_grant_id,
                            effective_read_approved_at_ms: scope_verdict
                                .effective_read_approved_at_ms,
                            existing_team_memory_grant,
                            channel_kind: &channel_kind,
                            browse_listed,
                            archived,
                            has_guests,
                            is_confidential,
                            approved_channel_count_before: u32::try_from(approved_before)
                                .unwrap_or(u32::MAX),
                            connection_status: &connection_status,
                            auth_mode: &auth_mode,
                            agent_classification: "team",
                            agent_paused: false,
                        });
                        let binding = QuickAddPreviewBinding {
                            workspace_id,
                            channel_id,
                            connection_id,
                            agent_member_id,
                            approver_member_id: actor_member_id,
                        };
                        let (preview_token, claims) =
                            mint_preview_token(&preview_key, binding, snapshot_sha256, now_ms);

                        candidates.push(QuickAddCandidateDto {
                            connection_id: connection_id.to_string(),
                            agent_member_id: agent_member_id.to_string(),
                            agent_display_name: inert_display_name(&raw_display_name),
                            handle,
                            classification: "team",
                            execution_place: "external_connection",
                            verified_brand_badge: None,
                            auth_mode,
                            approved_channel_count_before: approved_before,
                            approved_channel_count_after: approved_after,
                            max_approved_channels: MAX_HOSTED_APPROVED_CHANNELS,
                            effective_scopes: scope_verdict.effective_scopes,
                            effective_read_tier: scope_verdict.effective_read_tier.as_str(),
                            effective_read_grant_id: scope_verdict
                                .effective_read_grant_id
                                .map(|id| id.to_string()),
                            effective_read_approved_at_ms: scope_verdict
                                .effective_read_approved_at_ms,
                            can_write_messages: scope_verdict.can_write_messages,
                            can_report_runs: scope_verdict.can_report_runs,
                            can_receive_inbox: scope_verdict.can_receive_inbox,
                            can_claim_jobs: scope_verdict.can_claim_jobs,
                            can_propose_workspace_actions: scope_verdict
                                .can_propose_workspace_actions,
                            existing_team_memory_grant,
                            newly_granted_scopes_count: 0,
                            newly_granted_team_memory_count: 0,
                            newly_granted_read_tier_upgrades_count: 0,
                            newly_granted_teammate_call_count: 0,
                            jobs_enqueued_on_approve: 0,
                            already_channel_member: agent_active_in_channel,
                            re_seat: agent_departed_channel,
                            preview_token,
                            expires_at_ms: claims.expires_at_ms,
                        });
                    }

                    candidates.sort_by(|a, b| {
                        a.agent_display_name
                            .to_lowercase()
                            .cmp(&b.agent_display_name.to_lowercase())
                            .then_with(|| a.handle.cmp(&b.handle))
                            .then_with(|| a.connection_id.cmp(&b.connection_id))
                    });

                    Ok(ListAddableHostedTeamAgentsResponse {
                        channel: channel_dto,
                        max_approved_channels: MAX_HOSTED_APPROVED_CHANNELS,
                        candidates,
                    })
                })
            },
        )
        .await;

    match result {
        Ok(payload) => Ok(Json(payload)),
        Err(QuickAddTxError::Refusal(refusal)) => Err(refusal.api),
        Err(QuickAddTxError::Db(err)) => Err(ApiError::internal(
            "hosted_team_quick_add.list_addable",
            err,
        )),
    }
}

// ---------------------------------------------------------------------------
// POST /v1/workspaces/{ws}/channels/{channel}/hosted-team-agents/{connection}/approve
// ---------------------------------------------------------------------------

pub async fn approve(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, channel, connection)): Path<(String, String, String)>,
    body: Bytes,
) -> Result<Json<ApproveHostedTeamAgentQuickAddResponse>, ApiError> {
    require_full_human_session(&principal, full_person_session.as_ref())?;
    let workspace_id = parse_workspace_scope(&workspace, &principal)?;
    let channel_id = parse_uuid_param(&channel, "invalid channel id")?;
    let connection_id = parse_uuid_param(&connection, "invalid hosted connection id")?;
    let raw_preview_token = parse_approve_body(&body)?;

    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let hosted_delivery_enabled = state.agent_port.config.hosted_delivery_enabled;
    let hosted_quick_add_enabled = state.hosted_quick_add_enabled;
    let access_layer_enabled = state.channel_access_layer_enabled;
    let agent_default_ok = state.memory_operator_switches.agent_default_enabled;
    let preview_key = *state.hosted_quick_add_preview_key;
    let now_ms = Utc::now().timestamp_millis();

    let result: Result<ApproveHostedTeamAgentQuickAddResponse, QuickAddTxError> =
        with_tenant_tx_prelude(
            &state.pool,
            workspace_id,
            |_conn| Box::pin(async move { Ok(()) }),
            |_conn| Box::pin(async move { Ok(()) }),
            move |conn| {
                Box::pin(async move {
                    // Lock ①: caller workspace_membership FOR UPDATE (matches channels.rs:1505).
                    let caller_ws_role =
                        active_workspace_role_for_update(conn, workspace_id, actor_member_id)
                            .await
                            .map_err(DbError::from)?;
                    let caller_human_active: bool = sqlx::query_scalar(
                        "SELECT EXISTS ( \
                            SELECT 1 FROM member \
                             WHERE workspace_id = $1 AND id = $2 \
                               AND kind = 'human' AND status = 'active' AND deleted_at IS NULL \
                         )",
                    )
                    .bind(workspace_id)
                    .bind(actor_member_id)
                    .fetch_one(&mut *conn)
                    .await?;
                    if !caller_human_active || !caller_ws_role.is_some_and(|role| role.is_admin()) {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::FORBIDDEN,
                            CODE_FORBIDDEN,
                            "workspace owner or admin role required",
                        )));
                    }

                    // Lock ②: target channel FOR UPDATE OF c (matches channels.rs:1522-1553).
                    let ch_row = sqlx::query(
                        "SELECT c.kind::text AS kind, \
                                c.browse_listed, \
                                (c.archived_at IS NOT NULL) AS archived, \
                                (actor_ms.id IS NOT NULL) AS actor_in_channel, \
                                EXISTS ( \
                                  SELECT 1 FROM membership gm \
                                  LEFT JOIN workspace_membership gwm \
                                    ON gwm.workspace_id = gm.workspace_id \
                                   AND gwm.member_id = gm.member_id \
                                  WHERE gm.workspace_id = c.workspace_id \
                                    AND gm.channel_id = c.id \
                                    AND gm.left_at IS NULL \
                                    AND (gm.role = 'guest' OR gwm.role = 'guest') \
                                ) AS has_guests \
                           FROM channel c \
                           LEFT JOIN membership actor_ms \
                             ON actor_ms.workspace_id = c.workspace_id \
                            AND actor_ms.channel_id = c.id \
                            AND actor_ms.member_id = $3 \
                            AND actor_ms.left_at IS NULL \
                          WHERE c.workspace_id = $1 \
                            AND c.id = $2 \
                          FOR UPDATE OF c",
                    )
                    .bind(workspace_id)
                    .bind(channel_id)
                    .bind(actor_member_id)
                    .fetch_optional(&mut *conn)
                    .await?;

                    let Some(ch_row) = ch_row else {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::NOT_FOUND,
                            CODE_NOT_FOUND,
                            "channel not found",
                        )));
                    };
                    let actor_in_channel: bool = ch_row.try_get("actor_in_channel")?;
                    if !actor_in_channel {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::NOT_FOUND,
                            CODE_NOT_FOUND,
                            "channel not found",
                        )));
                    }

                    // Delivery & dedicated quick-add switch check (OD-Q4).
                    if !hosted_delivery_enabled || !hosted_quick_add_enabled {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::CONFLICT,
                            CODE_HOSTED_DELIVERY_DISABLED,
                            "hosted channel quick-add is currently disabled",
                        )));
                    }

                    let channel_kind: String = ch_row.try_get("kind")?;
                    let browse_listed: bool = ch_row.try_get("browse_listed")?;
                    let archived: bool = ch_row.try_get("archived")?;
                    let has_guests: bool = ch_row.try_get("has_guests")?;
                    let is_confidential =
                        channel_is_confidential(conn, workspace_id, channel_id).await?;

                    let channel_facts = ChannelQuickAddFacts {
                        kind: &channel_kind,
                        browse_listed,
                        archived,
                        has_guests,
                        is_confidential,
                    };
                    if evaluate_channel_quick_add_eligibility(&channel_facts).is_err() {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::CONFLICT,
                            CODE_CHANNEL_NOT_ELIGIBLE_QUICK_ADD,
                            "this channel is not eligible for quick-add",
                        )));
                    }

                    // Lock ③: target hosted_agent_connection FOR UPDATE + advisory lock
                    // serializing with in-place grant card producers (QA3 §2).
                    let hc_row = sqlx::query(
                        "SELECT id, agent_member_id, status::text AS status, \
                                auth_mode::text AS auth_mode, proved_at, \
                                active_token_id, approved_channel_ids, approved_scopes \
                           FROM hosted_agent_connection \
                          WHERE workspace_id = $1 AND id = $2 \
                          FOR UPDATE",
                    )
                    .bind(workspace_id)
                    .bind(connection_id)
                    .fetch_optional(&mut *conn)
                    .await?;
                    let Some(hc_row) = hc_row else {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::NOT_FOUND,
                            CODE_NOT_FOUND,
                            "hosted connection not found",
                        )));
                    };
                    momo_agent::in_place_grant::lock_in_place_grant_slot_in_tx(
                        conn,
                        connection_id,
                    )
                    .await?;

                    let agent_member_id: Uuid = hc_row.try_get("agent_member_id")?;
                    let connection_status: String = hc_row.try_get("status")?;
                    let auth_mode: String = hc_row.try_get("auth_mode")?;
                    let proved_at: Option<chrono::DateTime<Utc>> = hc_row.try_get("proved_at")?;
                    let active_token_id: Option<Uuid> = hc_row.try_get("active_token_id")?;
                    let approved_channel_ids: Vec<Uuid> =
                        hc_row.try_get("approved_channel_ids")?;
                    let approved_scopes: Vec<String> = hc_row.try_get("approved_scopes")?;

                    // Lock ④a: active token FOR SHARE (hosted canon: connection -> token -> member).
                    let live_token_scopes: Option<Vec<String>> =
                        if let Some(tok_id) = active_token_id {
                            sqlx::query_scalar(
                                "SELECT scopes FROM token \
                                  WHERE workspace_id = $1 AND id = $2 \
                                    AND actor_member_id = $3 \
                                    AND kind = 'agent_bearer' \
                                    AND credential_class IN ('hosted_active', 'hosted_oauth_access') \
                                    AND hosted_connection_id = $4 \
                                    AND audience = $5 \
                                    AND revoked_at IS NULL \
                                    AND (expires_at IS NULL OR expires_at > now()) \
                                  FOR SHARE",
                            )
                            .bind(workspace_id)
                            .bind(tok_id)
                            .bind(agent_member_id)
                            .bind(connection_id)
                            .bind(HOSTED_AGENT_PORT_AUDIENCE)
                            .fetch_optional(&mut *conn)
                            .await?
                        } else {
                            None
                        };

                    // Lock ④b: target member / agent FOR SHARE OF m (matches channels.rs:1595).
                    let Some(target) =
                        share_widening_target_in_tx(conn, workspace_id, agent_member_id).await?
                    else {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::NOT_FOUND,
                            CODE_NOT_FOUND,
                            "hosted connection not found",
                        )));
                    };
                    let agent_paused = target.paused;

                    // Personal connection separation (QA4 §1 · QA-P3 · QA-T8) &
                    // pending classification check (QA4 §3 · planner decision):
                    // - Confirmed personal: owner -> 409 personal (+ refusal audit), non-owner -> 404.
                    // - Unclassified/pending with owner: owner -> 409 classification_pending, non-owner -> 404.
                    // - Unclassified/pending without owner: 409 classification_pending.
                    match target.verdict_for(actor_member_id) {
                        TargetClassificationVerdict::ConfirmedTeam => {}
                        TargetClassificationVerdict::OwnPersonal => {
                            return Err(QuickAddTxError::Refusal(QuickAddRefusal::audited(
                                StatusCode::CONFLICT,
                                CODE_PERSONAL_CONNECTION_REQUIRES_SEAT_REQUEST,
                                "personal external connections must use seat-requests and another admin's decision",
                                Some(agent_member_id),
                            )));
                        }
                        TargetClassificationVerdict::HiddenNotFound => {
                            return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                                StatusCode::NOT_FOUND,
                                CODE_NOT_FOUND,
                                "hosted connection not found",
                            )));
                        }
                        TargetClassificationVerdict::ClassificationPending => {
                            return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                                StatusCode::CONFLICT,
                                CODE_CLASSIFICATION_PENDING,
                                "agent classification is pending; resolve classification before quick-add",
                            )));
                        }
                    }

                    // Active, proved, team connection readiness check.
                    let (Some(active_token_id), Some(token_scopes)) =
                        (active_token_id, live_token_scopes)
                    else {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::CONFLICT,
                            CODE_CONNECTION_NOT_READY,
                            "hosted connection is not active and ready for quick-add",
                        )));
                    };
                    if connection_status != "active" || proved_at.is_none() || !target.is_ready() {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::CONFLICT,
                            CODE_CONNECTION_NOT_READY,
                            "hosted connection is not active and ready for quick-add",
                        )));
                    }

                    // Lock ⑤: target channel's live agent_channel_read_grant FOR UPDATE (QA3 §2).
                    let raw_read_state = load_raw_channel_read_grant_for_quick_add_in_tx(
                        conn,
                        workspace_id,
                        channel_id,
                        agent_member_id,
                        true,
                    )
                    .await?;

                    // Verify previewToken signature, purpose, version, 5-tuple binding, and 5-min TTL.
                    let expected_binding = QuickAddPreviewBinding {
                        workspace_id,
                        channel_id,
                        connection_id,
                        agent_member_id,
                        approver_member_id: actor_member_id,
                    };
                    let claims = match verify_preview_token(
                        &preview_key,
                        &raw_preview_token,
                        &expected_binding,
                        now_ms,
                    ) {
                        Ok(claims) => claims,
                        Err(QuickAddPreviewVerifyError::Expired) => {
                            return Err(QuickAddTxError::Refusal(QuickAddRefusal::audited(
                                StatusCode::CONFLICT,
                                CODE_APPROVAL_PREVIEW_EXPIRED,
                                "approval preview has expired; refresh and review again",
                                Some(agent_member_id),
                            )));
                        }
                        Err(
                            QuickAddPreviewVerifyError::InvalidOrTampered
                            | QuickAddPreviewVerifyError::BindingMismatch,
                        ) => {
                            return Err(QuickAddTxError::Refusal(QuickAddRefusal::audited(
                                StatusCode::CONFLICT,
                                CODE_APPROVAL_PREVIEW_STALE,
                                "approval preview is invalid or no longer matches this request",
                                Some(agent_member_id),
                            )));
                        }
                    };

                    // Read agent's current channel membership state (active vs departed vs none).
                    let agent_ms_left: Option<Option<chrono::DateTime<Utc>>> = sqlx::query_scalar(
                        "SELECT left_at FROM membership \
                          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
                    )
                    .bind(workspace_id)
                    .bind(channel_id)
                    .bind(agent_member_id)
                    .fetch_optional(&mut *conn)
                    .await?;
                    let agent_active_in_channel = matches!(agent_ms_left, Some(None));
                    let re_seated = matches!(agent_ms_left, Some(Some(_)));

                    let already_approved = approved_channel_ids.contains(&channel_id);
                    // Already seated (including concurrent double-click race winner's follower):
                    // 409 already_seated, 0 writes, 0 audit (QA3 §3 · QA-T6).
                    if already_approved && agent_active_in_channel {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::CONFLICT,
                            CODE_ALREADY_SEATED,
                            "hosted team agent is already approved and seated in this channel",
                        )));
                    }

                    // OD-Q1 narrowest default (D13): private/unlisted only if agent is already a member.
                    if !channel_is_open_to_agent_d13(&channel_facts, agent_active_in_channel) {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::CONFLICT,
                            CODE_CHANNEL_NOT_ELIGIBLE_QUICK_ADD,
                            "this channel is not eligible for quick-add",
                        )));
                    }

                    // 50-channel cap (QA1 · QA3 §3).
                    let approved_before = approved_channel_ids.len();
                    if !already_approved && approved_before >= MAX_HOSTED_APPROVED_CHANNELS {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::CONFLICT,
                            CODE_CHANNEL_LIMIT_REACHED,
                            "hosted connection has reached the 50-channel approval ceiling",
                        )));
                    }

                    // Pending approval conflict check (QA3 §3 · QA-P4 · QA-T7):
                    // 409 pending_approval_exists, 0 writes, 0 audit, 0 pending run/card mutation.
                    if has_pending_approval_for_connection_channel_in_tx(
                        conn,
                        workspace_id,
                        connection_id,
                        channel_id,
                    )
                    .await?
                    {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::CONFLICT,
                            CODE_PENDING_APPROVAL_EXISTS,
                            "a pending channel approval already exists for this connection and channel",
                        )));
                    }

                    // Scope combination + actual read tier check (QA2 §3 · QA-T4).
                    let scope_verdict = match evaluate_quick_add_scopes_and_read_tier(
                        &approved_scopes,
                        &token_scopes,
                        map_raw_read_grant(raw_read_state),
                        access_layer_enabled,
                    ) {
                        Ok(verdict) => verdict,
                        Err(QuickAddScopeError::ReadTierUnresolvable) => {
                            return Err(QuickAddTxError::Refusal(QuickAddRefusal::audited(
                                StatusCode::CONFLICT,
                                CODE_READ_TIER_UNRESOLVABLE,
                                "stored channel read tier cannot be resolved; use the standard approval path",
                                Some(agent_member_id),
                            )));
                        }
                        Err(QuickAddScopeError::ScopeCombinationNotEligible) => {
                            return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                                StatusCode::CONFLICT,
                                CODE_SCOPE_COMBINATION_NOT_ELIGIBLE,
                                "connection scope combination is not eligible for quick-add",
                            )));
                        }
                    };

                    // Replay check BEFORE snapshot comparison so approve -> remove -> replay
                    // returns 409 approval_preview_reused even though approved_channel_count changed
                    // (QA-T10(b)).
                    if is_preview_jti_consumed_in_tx(conn, workspace_id, claims.jti).await? {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::audited(
                            StatusCode::CONFLICT,
                            CODE_APPROVAL_PREVIEW_REUSED,
                            "approval preview token has already been used",
                            Some(agent_member_id),
                        )));
                    }

                    // Recompute canonical snapshot_sha256 under locks and constant-time compare (S1~S9).
                    let existing_team_memory_grant =
                        momo_agent::can_agent_read_team_memory_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            agent_default_ok,
                        )
                        .await?;
                    let current_snapshot_sha256 = compute_snapshot_sha256(&QuickAddSnapshotInput {
                        active_token_id,
                        effective_scopes: &scope_verdict.effective_scopes,
                        channel_access_layer_enabled: access_layer_enabled,
                        hosted_delivery_enabled,
                        effective_read_tier: scope_verdict.effective_read_tier,
                        effective_read_grant_id: scope_verdict.effective_read_grant_id,
                        effective_read_approved_at_ms: scope_verdict.effective_read_approved_at_ms,
                        existing_team_memory_grant,
                        channel_kind: &channel_kind,
                        browse_listed,
                        archived,
                        has_guests,
                        is_confidential,
                        approved_channel_count_before: u32::try_from(approved_before)
                            .unwrap_or(u32::MAX),
                        connection_status: &connection_status,
                        auth_mode: &auth_mode,
                        agent_classification: "team",
                        agent_paused,
                    });
                    if !constant_time_eq_32(&current_snapshot_sha256, &claims.snapshot_sha256) {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::audited(
                            StatusCode::CONFLICT,
                            CODE_APPROVAL_PREVIEW_STALE,
                            "approval preview is stale; refresh and review current permissions",
                            Some(agent_member_id),
                        )));
                    }

                    // ---- Four atomic writes (single tx; any failure rolls back everything) ----
                    // 1. Atomic 1-time jti consumption in Postgres ledger.
                    if !consume_preview_jti_in_tx(
                        conn,
                        workspace_id,
                        claims.jti,
                        claims.expires_at_ms,
                    )
                    .await?
                    {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::audited(
                            StatusCode::CONFLICT,
                            CODE_APPROVAL_PREVIEW_REUSED,
                            "approval preview token has already been used",
                            Some(agent_member_id),
                        )));
                    }

                    // 2 & 3. Reuse existing single writer `grant_hosted_channels_in_tx` for
                    // `approved_channel_ids` union + `membership` seat/restore (ADR-0186 V5).
                    let Some(approved_after_ids) = grant_hosted_channels_in_tx(
                        conn,
                        workspace_id,
                        connection_id,
                        agent_member_id,
                        &[channel_id],
                    )
                    .await?
                    else {
                        return Err(QuickAddTxError::Refusal(QuickAddRefusal::plain(
                            StatusCode::CONFLICT,
                            CODE_CHANNEL_NOT_ELIGIBLE_QUICK_ADD,
                            "hosted connection could not be granted this channel",
                        )));
                    };
                    let approved_after = approved_after_ids.len();

                    // 4. Success audit row in the exact same transaction (QA3 §2 item 3).
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_CHANNELS_GRANTED)
                            .by(actor_member_id)
                            .about(agent_member_id)
                            .target("hosted_connection", connection_id)
                            .via_token(via_token_id)
                            .with_schema(
                                AUDIT_CHANNELS_GRANTED_SCHEMA,
                                json!({
                                    "connection_id": connection_id.to_string(),
                                    "channel_id": channel_id.to_string(),
                                    "via": HOSTED_QUICK_ADD_AUDIT_VIA,
                                    "re_seated": re_seated,
                                    "approved_count_before": approved_before,
                                    "approved_count_after": approved_after,
                                    "effective_scopes": scope_verdict.effective_scopes,
                                    "effective_read_tier": scope_verdict.effective_read_tier.as_str(),
                                    "effective_read_grant_id": scope_verdict
                                        .effective_read_grant_id
                                        .map(|id| id.to_string()),
                                }),
                            ),
                    )
                    .await?;

                    // Zero agent_run, zero agent_job, zero hosted_inbox, zero read_grant write,
                    // zero team_memory_grant write, zero teammate_call write, zero doorbell/signals.
                    Ok(ApproveHostedTeamAgentQuickAddResponse {
                        connection_id: connection_id.to_string(),
                        channel_id: channel_id.to_string(),
                        agent_member_id: agent_member_id.to_string(),
                        approved_channel_count: approved_after,
                        effective_read_tier: scope_verdict.effective_read_tier.as_str(),
                        effective_read_grant_id: scope_verdict
                            .effective_read_grant_id
                            .map(|id| id.to_string()),
                        effective_read_approved_at_ms: scope_verdict.effective_read_approved_at_ms,
                        re_seated,
                        jobs_enqueued: 0,
                    })
                })
            },
        )
        .await;

    match result {
        Ok(payload) => Ok(Json(payload)),
        Err(QuickAddTxError::Refusal(refusal)) => {
            if let Some(refusal_code) = refusal.audit_code {
                record_bounded_quick_add_refusal_audit(
                    &state,
                    RefusalAuditInput {
                        workspace_id,
                        approver_member_id: actor_member_id,
                        channel_id,
                        connection_id,
                        agent_member_id: refusal.agent_member_id,
                        via_token_id,
                        refusal_code,
                    },
                )
                .await;
            }
            Err(refusal.api)
        }
        Err(QuickAddTxError::Db(err)) => {
            Err(ApiError::internal("hosted_team_quick_add.approve", err))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_agent::{classify_raw_channel_read_grant, RawLiveChannelReadGrant};

    #[test]
    fn approve_body_accepts_only_closed_preview_token_object() {
        assert_eq!(
            parse_approve_body(br#"{"previewToken":"qapv1.abc.def"}"#).unwrap(),
            "qapv1.abc.def"
        );
        // Any extra key (scopes, readTier, displayName, productName, runPendingJobs, channelIds) -> 400
        for bad in [
            br#"{}"#.as_slice(),
            br#"[]"#,
            br#"{"previewToken":""}"#,
            br#"{"previewToken":"  qapv1.abc.def "}"#,
            br#"{"previewToken":123}"#,
            br#"{"previewToken":"qapv1.abc.def","scopes":["messages:read"]}"#,
            br#"{"previewToken":"qapv1.abc.def","readTier":"history"}"#,
            br#"{"previewToken":"qapv1.abc.def","displayName":"oort Official"}"#,
            br#"{"previewToken":"qapv1.abc.def","productName":"Official"}"#,
            br#"{"previewToken":"qapv1.abc.def","runPendingJobs":true}"#,
            br#"{"previewToken":"qapv1.abc.def","channelIds":["00000000-0000-0000-0000-000000000001"]}"#,
            b"not-json",
        ] {
            let err = parse_approve_body(bad).expect_err("must reject invalid/extra-key body");
            assert_eq!(err.status, StatusCode::BAD_REQUEST);
            assert_eq!(err.code, Some(CODE_INVALID_REQUEST));
        }
    }

    #[test]
    fn full_human_session_guard_rejects_non_human_and_narrow_human_tokens() {
        let make = |kind| Principal {
            workspace_id: Uuid::from_u128(1),
            member_id: Uuid::from_u128(2),
            token_id: Some(Uuid::from_u128(3)),
            kind,
            scopes: vec!["user".to_string()],
        };
        assert!(require_full_human_session(
            &make(PrincipalKind::Human),
            Some(&Extension(FullPersonSession))
        )
        .is_ok());

        for (kind, full) in [
            (PrincipalKind::Human, None), // dev token / push token
            (PrincipalKind::Agent, Some(Extension(FullPersonSession))),
            (PrincipalKind::WorkHost, Some(Extension(FullPersonSession))),
        ] {
            let err = require_full_human_session(&make(kind), full.as_ref())
                .expect_err("must refuse non-full-human session");
            assert_eq!(err.status, StatusCode::FORBIDDEN);
            assert_eq!(err.code, Some(CODE_FORBIDDEN));
        }
    }

    #[test]
    fn raw_read_grant_mapping_preserves_unresolvable_fail_closed() {
        let state = classify_raw_channel_read_grant(
            Some(RawLiveChannelReadGrant {
                id: Uuid::from_u128(1),
                tier: Some("future_tier"),
                approved_at: Some(Utc::now()),
            }),
            false,
        );
        assert_eq!(
            map_raw_read_grant(state),
            QuickAddRawReadGrantState::Unresolvable
        );
    }

    #[test]
    fn classification_verdict_distinguishes_owned_pending_from_personal_and_hides_from_non_owners()
    {
        let owner = Uuid::from_u128(10);
        let other_admin = Uuid::from_u128(20);

        // Unclassified + owner: owner gets ClassificationPending (NOT OwnPersonal), non-owner gets 404.
        assert_eq!(
            evaluate_target_classification_for_quick_add(
                None,
                Some("pending"),
                None,
                Some(owner),
                owner,
            ),
            TargetClassificationVerdict::ClassificationPending
        );
        assert_eq!(
            evaluate_target_classification_for_quick_add(
                None,
                Some("pending"),
                None,
                Some(owner),
                other_admin,
            ),
            TargetClassificationVerdict::HiddenNotFound
        );

        // Unclassified + no owner: ClassificationPending for any admin.
        assert_eq!(
            evaluate_target_classification_for_quick_add(
                None,
                Some("pending"),
                None,
                None,
                other_admin,
            ),
            TargetClassificationVerdict::ClassificationPending
        );

        // Confirmed personal: owner gets OwnPersonal, non-owner gets 404.
        assert_eq!(
            evaluate_target_classification_for_quick_add(
                Some("personal"),
                Some("classified"),
                Some(owner),
                Some(owner),
                owner,
            ),
            TargetClassificationVerdict::OwnPersonal
        );
        assert_eq!(
            evaluate_target_classification_for_quick_add(
                Some("personal"),
                Some("classified"),
                Some(owner),
                Some(owner),
                other_admin,
            ),
            TargetClassificationVerdict::HiddenNotFound
        );

        // Confirmed team: ConfirmedTeam for both owner and other admins.
        assert_eq!(
            evaluate_target_classification_for_quick_add(
                Some("team"),
                Some("classified"),
                None,
                Some(owner),
                other_admin,
            ),
            TargetClassificationVerdict::ConfirmedTeam
        );
    }
}
