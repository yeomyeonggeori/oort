//! The approval inbox and the decision endpoint (goal SRV-T1).
//!
//! Ports Swift `ApprovalDecisionRoutes.swift` (1,277 lines), all three routes:
//!
//! ```text
//! GET  /v1/workspaces/{ws}/approvals?status=&limit=       list
//! POST /v1/workspaces/{ws}/approvals/{approval}/decision  decideByApproval
//! POST /v1/agent-runs/{run}/approval-decisions            decideByRun (compat)
//! ```
//!
//! ## Who may decide
//!
//! Two predicates, both Swift's, both checked before any write:
//!
//! 1. **an active human member** (`member.kind='human' AND status='active' AND
//!    deleted_at IS NULL`, Swift :604-622);
//! 2. **an active member of the approval's channel** (Swift :624-642).
//!
//! The first is also the whole answer to "can an agent approve its own
//! request?". `approval.requested_by` is the agent; deciding requires
//! `kind='human'`; so no agent can decide any approval, and the self-approval
//! case needs no separate rule. Swift has none either — this is why.
//!
//! The list route applies the same pair, but as a `JOIN membership` inside the
//! query rather than as a filter afterwards: a person's inbox is exactly the
//! approvals raised in rooms they are still in.
//!
//! ## The five outcomes, and why each is the status it is
//!
//! | condition | status | Swift |
//! |---|---|---|
//! | replay of the same `client_decision_id`, same decider + same verdict | 200, the original receipt | :118-123 |
//! | replay with a *different* verdict | 409 `idempotency_conflict` | :124-133 |
//! | not a human / outside card history | 403 / 404 | :141-148, :179-186 |
//! | approval already decided | 409, carrying the status it already has | :187-195 |
//! | deadline passed | 409, and the approval is *settled* as expired | :198-221 |
//!
//! The expiry arm is the one worth reading twice: a click that arrives late does
//! not merely fail, it **finishes** the approval — marks it `expired`, moves the
//! run to `timed_out`, records the ledger row and broadcasts — so the gate is
//! released by the very request that was too late. That is Swift's behaviour and
//! it is kept, but it is no longer the *only* thing that releases the gate: see
//! `momo_agent::approval`'s sweep, because an approval nobody ever clicks would
//! otherwise hold an agent's only concurrency slot forever.
//!
//! ## Transaction shape
//!
//! One `agent_tenant_tx` per decision. Inside it the approval row is locked
//! `FOR UPDATE`, every rejection is returned through
//! [`DbRejectable`](crate::routes::shared::DbRejectable) **before the first
//! write**, and on the write path the approval update, the card patch, the
//! ledger row, the audit row, the run transition, the resume job and the
//! broadcasts all commit together. ADR-0186 v6 R-b replaces standalone outcome
//! lines with the existing card's terminal result and body.
//!
//! Nothing here contains `outbox` or `message` SQL: jobs and decision broadcasts
//! use `momo_outbox::emit_outbox`; the shared messaging settlement writes the
//! card, full `message.edited` frame and requester candidate in this transaction.

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::Utc;
use momo_agent::actions::{
    action_by_id, action_ref, action_result_props, agent_invite_result_body,
    agent_profile_update_result_body, agent_rename_result_body, channel_create_result_body,
    channel_create_result_rows, channel_member_add_result_body, channel_member_add_rows,
    invite_result_body, invite_result_rows, last_attempt_patch, memory_update_result_body,
    memory_update_result_rows, plugin_install_result_body, plugin_install_result_rows,
    unfurl_update_result_body, unfurl_update_rows, work_tier_update_result_body,
    work_tier_update_rows, workspace_settings_result_body, ActionResult, ActionResultNext,
    RequiredRole, ACTION_APPROVED_AUDIT_SCHEMA, ACTION_RESULT_EXECUTED,
    ACTION_TYPE_WORKSPACE_ACTION, AUDIT_ACTION_APPROVED, AUDIT_AGENT_AVATAR_UPDATED,
    AUDIT_AGENT_AVATAR_UPDATED_SCHEMA, AUDIT_AGENT_INVITED, AUDIT_AGENT_INVITED_SCHEMA,
    AUDIT_AGENT_PROFILE_UPDATED, AUDIT_AGENT_PROFILE_UPDATED_SCHEMA, AUDIT_CHANNELS_GRANTED,
    AUDIT_CHANNELS_GRANTED_SCHEMA, AUDIT_CHANNEL_CREATED, AUDIT_CHANNEL_CREATED_SCHEMA,
    AUDIT_CHANNEL_MEMBER_ADDED, AUDIT_CHANNEL_MEMBER_ADDED_SCHEMA, AUDIT_MEMBER_RENAMED,
    AUDIT_MEMBER_RENAMED_SCHEMA, AUDIT_MEMORY_SETTINGS_UPDATED,
    AUDIT_MEMORY_SETTINGS_UPDATED_SCHEMA, AUDIT_UNFURL_SETTING_UPDATED,
    AUDIT_UNFURL_SETTING_UPDATED_SCHEMA, AUDIT_WORKSPACE_SETTING_UPDATED,
    AUDIT_WORKSPACE_SETTING_UPDATED_SCHEMA, AUDIT_WORK_TIER_POLICY_CHANGED,
    AUDIT_WORK_TIER_POLICY_CHANGED_SCHEMA, DEFAULT_INVITE_EXPIRES_IN_DAYS, INVITE_RESULT_NEXT,
    LAST_ATTEMPT_PROPS_KEY, REF_TYPE_AGENT, REF_TYPE_CHANNEL, REF_TYPE_HOSTED_CONNECTION,
    REF_TYPE_INVITE, REF_TYPE_MEMBER, REF_TYPE_MESSAGE, REF_TYPE_WORKSPACE_SETTINGS, ROLE_REQUIRED,
    SECRET_ONCE_INVITE_LINK, SECRET_ONCE_PAIRING,
};
use momo_agent::actions::{
    invite_link_client_msg_id, is_reversible, raised_by_team_ai, secret_route,
    with_team_ai_audit_via, SecretRoute, INVITE_CONVERSATION_RESULT_TEXT,
};
use momo_agent::approval::{
    decided_props_patch, decision_broadcast_payload, decision_event_payload, decision_receipt,
    decision_stamp_in_tx, default_execution_host, existing_decision_in_tx,
    is_active_channel_member_in_tx, is_active_human_member_in_tx, is_overdue,
    list_approval_page_in_tx, lock_approval_in_tx, mark_approval_decided_in_tx,
    mark_approval_expired_in_tx, normalized_reason, offers_host_choice, payload_for_people,
    record_decision_in_tx, reference_execution_host, resume_job_payload, selectable_host_ids,
    validated_limit, validated_scope, validated_status_filter, with_receipt_line, ApprovalCursor,
    ApprovalListRow, LockedApproval,
};
use momo_agent::approval_outcome::approval_card_outcome;
use momo_agent::approval_sentence::{receipt_line, LineKind};
use momo_agent::decider::{action_required_role, decider_gate, GatePlan};
use momo_agent::tools::TOOL_AUDIT_SCHEMA;
use momo_agent::{
    end_parked_run_in_tx, pinned_target_member, requeue_run_from_approval_in_tx,
    succeed_parked_run_in_tx, RunStatus,
};
use momo_auth::{
    active_hosted_connection_in_tx, append_approved_channels_in_tx, grant_hosted_channels_in_tx,
    hosted_action_connection_in_tx, lock_hosted_connection_in_tx, HostedActionConnection,
    Principal, PrincipalKind, AUDIT_VIA_PUSH_ACTION, MAX_HOSTED_APPROVED_CHANNELS,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::PgConnection;
use momo_messaging::{
    add_channel_member_in_tx, apply_agent_card_in_tx, apply_avatar_image_in_tx,
    apply_human_avatar_image_in_tx, cent_channel, clear_avatar_image_in_tx,
    create_channel_detailed_in_tx, emit_message_edited_in_tx, lock_agent_card_in_tx,
    normalize_channel_kind, patch_and_prune_message_props_in_tx, patch_message_props_in_tx,
    read_avatar_image_bytes_in_tx, read_avatar_image_in_tx, rename_agent_display_name_in_tx,
    send_thread_notice_or_skip_in_tx, set_pin_in_tx, settle_approval_card_in_tx,
    staged_image_matches_pin_in_tx, AgentCard, AgentCardPatch, CardStatusPatch,
    ChannelCreateOutcome, EditedFrameRefs, FieldPatch, MessageType, NewChannel, NewMessage,
    PinAction,
};
use momo_outbox::{emit_outbox, OutboxKind, RESUME_APPROVAL_JOB_METHOD};
use momo_settings::{
    create_invite, merge_workspace_settings, read_workspace_settings_for_update,
    write_workspace_settings, InviteCard, InviteOrder, InviteOrderRefused,
    INVITE_CREATED_AUDIT_ACTION, INVITE_CREATED_AUDIT_SCHEMA,
};
use momo_t3::work_control::{spawn_host_ineligible_reason_in_tx, work_control_id};
use momo_workspace_actions::closed_card;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::PushActionCredential;
use crate::config::T3Settings;
use crate::dev_credential::DevCredential;
use crate::dto::{
    ApprovalDecisionReceipt, ApprovalDecisionRequest, ApprovalDto, ApprovalListQuery,
    ApprovalListResponse, ApprovalResultDto, SecretOnceDto,
};
use crate::error::ApiError;
use crate::plugin_writes::{self, Actor, Provenance};
use crate::realtime_advert::derive_same_origin_http_base;
use crate::routes::actions::{
    profile_changes, resolve_stored_action_in_tx, resolve_stored_initiative_action_in_tx,
    ActionArgs, AvatarIntent, GateSubject, ResolvedAgentTarget, ResolvedChannel,
    ResolvedConnection, ResolvedMember, ResolvedMessage, ResolvedPlugin, SettingPatch,
    SettingsBefore, StatusIntent,
};
use crate::routes::agent_owner_notifications::{
    merge_owner_notice_audit_fields, record_team_profile_owner_notification_in_tx,
    resolve_team_profile_owner_notification_target_in_tx, OwnerNotificationTarget,
    TeamProfileChangedItem,
};
use crate::routes::agents::require_profile_editor_in_tx;
use crate::routes::can_decide::decidable_in_tx;
use crate::routes::hosted_seat_approval::{end_before_seat_in_tx, Seat};
use crate::routes::invites::{require_admin, require_owner};
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, emit_terminal_agent_status, epoch_ms, path_uuid,
    require_human, settle_db, workspace_scope, DbRejectable,
};
use crate::routes::webhooks::no_store;
use crate::AppState;

/// `?v=` of the avatar preview: the image's sha256 (64 hex characters).
#[derive(Debug, serde::Deserialize)]
pub struct AvatarPreviewQuery {
    v: Option<String>,
}

/// `GET /v1/workspaces/{ws}/approvals/{approval}/avatar-preview?v={sha256}`
/// (ADR-0186 증보 v3 V3-2a) — **the picture the approver is being asked about**.
///
/// The card's `preview` block names the staged image and its sha256; this route is
/// the one place those bytes can be read before the decision. Who may read them:
/// the people who may *decide* the card — a human who is the target agent's owner
/// or a workspace admin (`require_profile_editor_in_tx`, the very judgment the
/// decision applies); for a `member.avatar.set` card, the person the picture is for
/// and nobody else (ADR-0186 증보 v4). Everybody else — a channel member who is not the owner, a
/// stranger, an agent, an unknown approval id, an approval with no staged avatar —
/// gets the same 404, so the route is neither a preview for onlookers nor an oracle
/// for which approvals carry an image.
///
/// The bytes are the server's re-encoded ones; `?v` must be their sha256 (a
/// different value is a 404, so a cached URL can never show another image); the
/// response carries the stored mime only, `nosniff` and the sandbox CSP like the
/// avatar content proxy.
pub async fn avatar_preview(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, approval)): Path<(String, String)>,
    Query(query): Query<AvatarPreviewQuery>,
) -> Result<Response, ApiError> {
    require_human(&principal, "human approver required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let approval_id = path_uuid(&approval, "invalid approval id")?;
    let viewer = principal.member_id;

    let outcome: DbRejectable<Option<momo_messaging::AgentAvatarBytes>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if !momo_agent::approval::visible_approvals_in_tx(
                    conn,
                    workspace_id,
                    viewer,
                    &[approval_id],
                )
                .await?
                .contains(&approval_id)
                {
                    return Ok(Ok(None));
                }
                let Some((action_type, _status, payload)) =
                    momo_agent::approval::read_approval_payload_in_tx(
                        conn,
                        workspace_id,
                        approval_id,
                    )
                    .await?
                else {
                    return Ok(Ok(None));
                };
                if action_type != ACTION_TYPE_WORKSPACE_ACTION {
                    return Ok(Ok(None));
                }
                let args = payload.get("action").and_then(|action| action.get("args"));
                let avatar = args.and_then(|args| args.get("avatar"));
                let Some(image_id) = avatar
                    .filter(|avatar| avatar.get("source").and_then(Value::as_str) == Some("staged"))
                    .and_then(|avatar| avatar.get("imageId"))
                    .and_then(Value::as_str)
                    .and_then(|id| Uuid::parse_str(id).ok())
                else {
                    return Ok(Ok(None));
                };
                let Some(target) = payload
                    .get("action")
                    .and_then(|action| action.get("pins"))
                    .and_then(|pins| pins.get("target"))
                    .and_then(Value::as_str)
                    .and_then(|id| Uuid::parse_str(id).ok())
                else {
                    return Ok(Ok(None));
                };
                // The decider's own judgment, answered as "not found" on any no. For a
                // `member.avatar.set` card the decider is the person the picture is for
                // and nobody else (ADR-0186 증보 v4): not an admin, not the agent's owner,
                // not another member of the room.
                let is_member_avatar_card = payload
                    .get("action")
                    .and_then(|action| action.get("id"))
                    .and_then(Value::as_str)
                    == Some(momo_agent::actions::ACTION_MEMBER_AVATAR_SET);
                if is_member_avatar_card {
                    if target != viewer {
                        return Ok(Ok(None));
                    }
                } else if require_profile_editor_in_tx(conn, workspace_id, target, viewer)
                    .await?
                    .is_err()
                {
                    return Ok(Ok(None));
                }
                let image = read_avatar_image_bytes_in_tx(conn, workspace_id, image_id).await?;
                Ok(Ok(image.filter(|image| image.image.member_id == target)))
            })
        })
        .await;
    let Some(image) = settle_db("approvals.avatar_preview", outcome)? else {
        return Err(ApiError::not_found("avatar preview not found"));
    };
    let sha_hex: String = image
        .image
        .sha256
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let cache_control = match query.v.as_deref() {
        Some(v) if v == sha_hex => "private, max-age=31536000, immutable",
        Some(_) => return Err(ApiError::not_found("avatar preview not found")),
        None => "private, no-cache",
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, image.image.mime)
        .header(header::CONTENT_LENGTH, image.bytes.len().to_string())
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; sandbox",
        )
        .header(header::CACHE_CONTROL, cache_control)
        .body(axum::body::Body::from(image.bytes))
        .map_err(|error| ApiError::internal("approvals.avatar_preview.response", error))
}

/// ADR-0188 D3 (R0) — the receipt `status` a principal that is not a person is
/// refused with: 「결정 라우트는 사람 principal만 받는다」.
const HUMAN_PRINCIPAL_REQUIRED: &str = "human_principal_required";

/// ADR-0216 D4 / #4660 — the receipt `status` a **developer token** is refused with: a
/// token a person minted for a terminal tool never decides an approval. The closed
/// route table already keeps both decision routes off the developer door (first
/// layer, judged before the database); this is the second layer, inside the one
/// function both routes share, so a future change to either the table or a route's
/// extractors cannot quietly reopen the decision to a tool.
const DEV_CANNOT_DECIDE: &str = "dev_cannot_decide";

/// The one expected failure this route discovers **after** its first write, and
/// the receipt `status` it answers with.
///
/// ADR-0186 D2 executes the action and only then moves the run out of its hold.
/// If the run left the hold in between — a human stop, or the expiry sweep
/// winning the race — the invite has already been minted in this transaction
/// and the only honest answer is to roll the whole decision back. But a
/// rollback is `Err(DbError)`, and `settle_db` folds every `Err` into an opaque
/// 500, which would make this the one outcome on a route whose every other
/// expected failure is a receipt (403/404/409). A card stuck in that state
/// would then answer 500 to every tap forever, with the approval still pending.
///
/// So the executor returns a **sentinel** protocol error: the transaction rolls
/// back exactly as it must, and [`decide`] recognises the sentinel and answers
/// the receipt-shaped 409 the clients already decode.
const RUN_NOT_PARKED: &str = "run_not_parked";
/// `deliverSecretToAgent: true` on a decision that cannot honour it (ADR-0186
/// 증보 v3 V3-3a). 400, and the approval is not consumed.
const DELIVER_SECRET_NOT_SUPPORTED: &str = "deliver_secret_not_supported";

/// The receipt `status` of a lock-screen decision refused because the approval must
/// be opened in the app (ADR-0204 D7): the native handler turns any 403 into 「눌러서
/// 앱에서 마무리」 (D6).
const OPENS_IN_APP: &str = "opens_in_app";
/// #6137 (ADR-0218 §19 Y2.1 ②): `keepAllowing` sent where it means nothing (400).
const KEEP_ALLOWING_NOT_SUPPORTED: &str = "keep_allowing_not_supported";
/// #6137: `keepAllowing` from a decider who is not an active administrator (403); nothing is spent.
const KEEP_ALLOWING_REQUIRES_ADMIN: &str = "keep_allowing_requires_admin";
/// #6137: the standing grant cannot stand right now — the workspace switch is off, or the connection
/// the card was raised through no longer stands (409); nothing is spent, 「이번만」 still works.
const KEEP_ALLOWING_UNAVAILABLE: &str = "keep_allowing_unavailable";

/// The sentinel itself. Namespaced and versioned so it cannot collide with a
/// genuine `sqlx::Error::Protocol` message from the driver.
const RUN_NOT_PARKED_SENTINEL: &str = "momo.approvals.run_not_parked.v1";

/// How many times a decision is run when it keeps being chosen as a deadlock's victim: the
/// first, and one more. See [`decide`].
const DECISION_ATTEMPTS: u32 = 2;

/// Is this PostgreSQL's `deadlock_detected` (SQLSTATE `40P01`) — the rollback of a transaction
/// that lost a lock cycle, with nothing committed — rather than a failure that running the
/// decision again would only repeat?
fn is_deadlock_victim(error: &momo_db::DbError) -> bool {
    matches!(
        error,
        momo_db::DbError::Sqlx(momo_db::sqlx::Error::Database(database))
            if database.code().as_deref() == Some("40P01")
    )
}

/// Is this the rollback [`RUN_NOT_PARKED`] asked for, rather than a real
/// database failure?
fn is_run_not_parked(error: &momo_db::DbError) -> bool {
    matches!(
        error,
        momo_db::DbError::Sqlx(momo_db::sqlx::Error::Protocol(message))
            if message == RUN_NOT_PARKED_SENTINEL
    )
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

/// `GET /v1/workspaces/{ws}/approvals?status=&scope=&limit=&cursor=` (Swift `list`,
/// :22-54; ADR-0186 v6 R-f).
///
/// | `status` | rows | order |
/// |---|---|---|
/// | `pending` (default) | the to-decide queue | soonest deadline first, no cursor |
/// | `approved` `rejected` `expired` `cancelled` | that status | newest first, `nextCursor` |
/// | `all` | the five | newest first, `nextCursor` |
///
/// `scope=team` (default) is every approval in the rooms the caller is in; `scope=mine`
/// narrows to what they decided, requested, or own the agent of. Neither reaches a room
/// the caller has left, nor another workspace.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Query(query): Query<ApprovalListQuery>,
) -> Result<Json<ApprovalListResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let status = validated_status_filter(query.status.as_deref()).ok_or_else(|| {
        ApiError::bad_request(
            "status must be pending, approved, rejected, expired, cancelled, or all",
        )
    })?;
    let scope = validated_scope(query.scope.as_deref())
        .ok_or_else(|| ApiError::bad_request("scope must be team or mine"))?;
    let after = match query
        .cursor
        .as_deref()
        .map(str::trim)
        .filter(|token| !token.is_empty())
    {
        None => None,
        Some(_) if !status.is_time_ordered() => {
            return Err(ApiError::bad_request(
                "cursor is not supported with status=pending",
            ))
        }
        Some(token) => Some(
            decode_cursor(token).ok_or_else(|| ApiError::bad_request("invalid approval cursor"))?,
        ),
    };
    let limit = validated_limit(query.limit.as_deref());
    let member_id = principal.member_id;
    let now = Utc::now();

    let read_state = state.clone();
    let outcome: DbRejectable<ApprovalListResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if !is_active_human_member_in_tx(conn, member_id).await? {
                    return Ok(Err(ApiError::forbidden(
                        "not an active human workspace member",
                    )));
                }
                let page = list_approval_page_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    &status,
                    scope,
                    after,
                    limit,
                )
                .await?;
                let waiting = page.rows.iter().filter_map(ApprovalListRow::pending);
                let decidable =
                    decidable_in_tx(conn, &read_state, workspace_id, member_id, waiting, now)
                        .await?;
                Ok(Ok(ApprovalListResponse {
                    approvals: page
                        .rows
                        .iter()
                        .map(|row| approval_dto(row, decidable.contains(&row.id)))
                        .collect(),
                    next_cursor: page.next.as_ref().map(encode_cursor),
                }))
            })
        })
        .await;

    Ok(Json(settle_db("approvals.list", outcome)?))
}

/// `inline` or `open`: may this approval be decided where it is shown, or must it be
/// opened in the app (ADR-0186 v6 R-f `decision_mode`)?
///
/// It **calls** the one judgment, [`momo_agent::actions::decision_mode`] (#4764) — the
/// function the push categories, the `push_action` refusal and the decision route read —
/// and decides nothing of its own. The places this fills are the approval list (and the
/// inbox's pending cards, which share [`approval_dto`]) and the run bundle
/// (`routes::run_bundle`).
pub(crate) fn decision_mode(action_type: &str, payload: &Value) -> &'static str {
    momo_agent::actions::decision_mode(action_type, payload).as_str()
}

/// `nextCursor`: the position of the last row of a page, as `{microseconds}:{id}` in
/// URL-safe base64 — the shape of the inbox cursor (ADR-0199 D6). Opaque to clients.
fn encode_cursor(cursor: &ApprovalCursor) -> String {
    URL_SAFE_NO_PAD.encode(format!("{}:{}", cursor.at.timestamp_micros(), cursor.id))
}

/// The inverse of [`encode_cursor`]. `None` for anything that is not exactly that, or
/// whose time is outside what Postgres stores and a client could have been given:
/// the answer is a 400, never a bind error.
fn decode_cursor(token: &str) -> Option<ApprovalCursor> {
    let bytes = URL_SAFE_NO_PAD.decode(token.as_bytes()).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let (micros, id) = text.split_once(':')?;
    let at = chrono::DateTime::from_timestamp_micros(micros.parse().ok()?)?;
    if !(0..=4_102_444_800).contains(&at.timestamp()) {
        return None;
    }
    Some(ApprovalCursor {
        at,
        id: Uuid::parse_str(id).ok()?,
    })
}

/// One row of the approval list and of the inbox's waiting approvals. `can_decide` is the viewer's
/// ([`decidable_in_tx`]), judged on the stored payload.
pub(crate) fn approval_dto(row: &ApprovalListRow, can_decide: bool) -> ApprovalDto {
    ApprovalDto {
        id: row.id.to_string(),
        workspace_id: row.workspace_id.to_string(),
        run_id: row.run_id.to_string(),
        channel_id: row.channel_id.to_string(),
        request_message_id: row.request_message_id.map(|id| id.to_string()),
        requested_by: row.requested_by.to_string(),
        action_type: row.action_type.clone(),
        payload: payload_for_people(row.payload.clone()),
        status: row.status.clone(),
        decided_by: row.decided_by.map(|id| id.to_string()),
        decided_at_ms: row.decided_at.map(epoch_ms),
        decision_reason: row.decision_reason.clone(),
        expires_at_ms: row.expires_at.map(epoch_ms),
        created_at_ms: epoch_ms(row.created_at),
        decision_mode: decision_mode(&row.action_type, &row.payload),
        can_decide,
        is_reversible: is_reversible(&row.action_type, &row.payload),
        admission_only: row.admission_only,
        is_direct: row.is_direct,
        root_id: row.root_id.map(|id| id.to_string()),
        result: row
            .result_line
            .as_ref()
            .map(|line| ApprovalResultDto { line: line.clone() }),
    }
}

// ---------------------------------------------------------------------------
// decide
// ---------------------------------------------------------------------------

/// `POST /v1/workspaces/{ws}/approvals/{approval}/decision` (Swift
/// `decideByApproval`, :56-75).
pub async fn decide_by_approval(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, approval)): Path<(String, String)>,
    headers: HeaderMap,
    // Present only when the middleware verified a `typ = push_action` token — the
    // lock screen's credential (#3927, ADR-0204 D6). It names the door in the audit
    // log and may only NARROW the route (`opens_in_app` is refused for it): it is
    // never a reason to allow anything an access token could not, because the token
    // adds no authority.
    credential: Option<Extension<PushActionCredential>>,
    // Present only when the middleware verified a developer token (ADR-0216, #4660).
    // It can only make this route refuse (`decide` answers `dev_cannot_decide`).
    dev_credential: Option<Extension<DevCredential>>,
    Json(request): Json<ApprovalDecisionRequest>,
) -> Result<Response, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let approval_id = path_uuid(&approval, "invalid approval id")?;
    // Swift `validateBodyApprovalID` (:1026-1030): the body must agree with the
    // path, so a client cannot decide one approval while its telemetry records
    // another.
    if request.approval_id != approval_id {
        return Err(ApiError::bad_request("approval_id does not match path"));
    }
    decide(
        state,
        principal,
        workspace_id,
        approval_id,
        None,
        &headers,
        request,
        credential.map(|_| AUDIT_VIA_PUSH_ACTION),
        dev_credential.is_some(),
    )
    .await
}

/// `POST /v1/agent-runs/{run}/approval-decisions` (Swift `decideByRun`,
/// :77-94) — the compatibility route.
///
/// The workspace comes from the credential rather than the path, exactly as
/// Swift does: this route has no `{ws}` segment, and inventing one would be a
/// second way to name a tenant.
pub async fn decide_by_run(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(run): Path<String>,
    headers: HeaderMap,
    // See `decide_by_approval`: present only for a developer token, and only able to
    // make `decide` refuse. Taken by BOTH routes so neither is a way around the check.
    dev_credential: Option<Extension<DevCredential>>,
    Json(request): Json<ApprovalDecisionRequest>,
) -> Result<Response, ApiError> {
    let run_id = path_uuid(&run, "invalid run id")?;
    let workspace_id = principal.workspace_id;
    let approval_id = request.approval_id;
    // Not a door the lock-screen token can use (the middleware's route list has
    // exactly one entry), so there is never a credential to name here.
    decide(
        state,
        principal,
        workspace_id,
        approval_id,
        Some(run_id),
        &headers,
        request,
        None,
        dev_credential.is_some(),
    )
    .await
}

/// A settled decision: the receipt plus the status it answers with.
struct Decision {
    /// What is stored in `approval_decision.receipt` **and** answered — the two
    /// are the same bytes, which is what makes an idempotent retry honest.
    receipt: Value,
    status: StatusCode,
    /// ADR-0186 부록 C / D4 — the one-time value this decision minted.
    ///
    /// Deliberately **outside** [`Self::receipt`]: the receipt is persisted and
    /// replayed, and this is neither. It is carried out of the transaction as a
    /// separate field and grafted onto the response body by [`decide`], so
    /// "stored" and "answered" differ by exactly this one key and a reader can
    /// see where the difference is made.
    secret_once: Option<SecretOnceDto>,
}

impl Decision {
    fn ok(receipt: Value) -> Decision {
        Decision {
            receipt,
            status: StatusCode::OK,
            secret_once: None,
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn decide(
    state: AppState,
    principal: Principal,
    workspace_id: Uuid,
    approval_id: Uuid,
    route_run_id: Option<Uuid>,
    headers: &HeaderMap,
    request: ApprovalDecisionRequest,
    credential_via: Option<&'static str>,
    by_dev_credential: bool,
) -> Result<Response, ApiError> {
    // **ADR-0216 D4 (#4660) — a developer token never decides.**
    //
    // A developer token authenticates as a *person* (the `Principal` it travels with is
    // `Human`), so the kind check right below does not stop it, and the closed route
    // table is the first and only other layer. This is the second: it sits in the one
    // function both decision routes call, before the idempotency replay and before any
    // row is read, so a tool cannot read a stored receipt through this route either.
    // The marker is inserted only by the developer-token branch of the middleware.
    if by_dev_credential {
        return respond(refusal(
            approval_id,
            principal.member_id,
            DEV_CANNOT_DECIDE,
            "approval decisions are not available to a developer token",
            StatusCode::FORBIDDEN,
            Utc::now(),
        ));
    }

    // **ADR-0188 D3 (R0) — the decision route takes a person, and only a
    // person.**
    //
    // First, before the idempotency replay and before any row is read: a
    // principal that is not a person must not be able to read even a stored
    // receipt through this route. One kind matters above all. A signed work
    // host's principal carries its **owner's** `member_id`
    // (`auth::authenticate_signed_host`), so every membership predicate below
    // would pass it — and a laptop could approve work onto itself as the person
    // who owns it. The route is not on the host signature allow-list
    // (`work_host_auth::is_allowed_signed_path` — ADR-0188: 「host 서명
    // allow-list에 넣지 않는다」), so no such principal reaches here today; this
    // check is what keeps that true if the allow-list ever moves. An agent
    // bearer is refused by the middleware's scope table and again here.
    if principal.kind != PrincipalKind::Human {
        return respond(refusal(
            approval_id,
            principal.member_id,
            HUMAN_PRINCIPAL_REQUIRED,
            "approval decisions require a human principal",
            StatusCode::FORBIDDEN,
            Utc::now(),
        ));
    }

    let reason = normalized_reason(request.reason.as_deref());
    let approve = request.approve;
    let client_decision_id = request.client_decision_id;
    let member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let selected_host_id = request.host_id;
    // Resolved here rather than inside the transaction because it is a property
    // of *this request* (its Host header) and of the process (its configured
    // public base), not of any row. The executor judges its absence before the
    // first write — see `execute_workspace_action`.
    let public_origin = invite_link_origin(&state.t3, headers);
    let claude_subscription_agents_enabled =
        state.agent_port.config.claude_subscription_agents_enabled;
    let deliver_secret_to_agent = request.deliver_secret_to_agent == Some(true);
    let keep_allowing = request.keep_allowing == Some(true);
    // `expressionChoice` is parsed strictly (closed keys) before anything is read: a malformed
    // one is a 400 of the request, not a verdict on the card. A choice without `sha256` names a
    // link candidate nobody has fetched yet (#5899): there is no picture to pin until this
    // approval fetches it.
    let (expression_choice, expression_link) = match request.expression_choice.clone() {
        None => (None, None),
        Some(value) => {
            let parsed = if value.is_object() && value.get("sha256").is_none() {
                serde_json::from_value::<momo_expressions::LinkChoice>(value)
                    .map(|link| (None, Some(link)))
            } else {
                serde_json::from_value::<momo_expressions::Choice>(value)
                    .map(|choice| (Some(choice), None))
            };
            match parsed {
                Ok(parsed) => parsed,
                Err(_) => {
                    return respond(refusal(
                        approval_id,
                        member_id,
                        "expression_choice_invalid",
                        "expressionChoice must be {draftId, revision, sha256, kind?}, or \
                         {draftId, revision, kind?} for a link that is not fetched yet",
                        StatusCode::BAD_REQUEST,
                        Utc::now(),
                    ))
                }
            }
        }
    };
    // `expressionChoices` (ADR-0218 §12 L5.4) is parsed the same way, by the contract's own shape
    // (1 to 40 closed `Choice` items, distinct draft ids): malformed is this 400, never a verdict on
    // the card, and it is judged before any row is read.
    let expression_choices: Option<Vec<momo_expressions::Choice>> = match request
        .expression_choices
        .as_ref()
    {
        None => None,
        Some(value) => match momo_expressions::set_decision::parse_choices(value) {
            Some(choices) => Some(choices),
            None => return respond(refusal(
                approval_id,
                member_id,
                "expression_choice_invalid",
                "expressionChoices must be 1 to 40 different {draftId, revision, sha256, kind?}",
                StatusCode::BAD_REQUEST,
                Utc::now(),
            )),
        },
    };
    let context_max_messages = state.mentions.context_max_messages;

    // #5899: approving a link candidate fetches it, once, after the decision that takes it has
    // committed. The fetch place (eight at a time, process-wide, shared with a person's `/import`)
    // is taken first, so a busy server answers before anything is taken and a second tap works.
    let link_permit = match expression_link {
        Some(_) => match momo_expressions::intake::import_slots()
            .clone()
            .try_acquire_owned()
        {
            Ok(permit) => Some(permit),
            Err(_) => {
                return respond(refusal(
                    approval_id,
                    member_id,
                    EXPRESSION_LINK_BUSY,
                    "the server is fetching too many pictures right now; try again",
                    StatusCode::SERVICE_UNAVAILABLE,
                    Utc::now(),
                ))
            }
        },
        None => None,
    };
    let link_claim: LinkClaimSlot = std::sync::Arc::default();
    let parts = DecisionParts {
        workspace_id,
        approval_id,
        route_run_id,
        member_id,
        via_token_id,
        credential_via,
        approve,
        reason,
        client_decision_id,
        selected_host_id,
        public_origin,
        claude_subscription_agents_enabled,
        deliver_secret_to_agent,
        keep_allowing,
        by_seat: None,
        context_max_messages,
        message_refs_enabled: state.message_refs_enabled,
    };
    let not_parked = || {
        // The action was executed and then un-executed: the transaction rolled
        // back, so nothing was minted, nothing was decided, and the approval is
        // still pending. Answering the receipt rather than a 500 is what lets a
        // client say 「이 승인의 실행 대상이 이미 끝났습니다」 and stop offering
        // the button.
        refusal(
            approval_id,
            member_id,
            RUN_NOT_PARKED,
            "this approval's run is no longer waiting for a decision",
            StatusCode::CONFLICT,
            Utc::now(),
        )
    };

    let outcome = run_decision(
        &state,
        &parts,
        DecisionStep::Decide {
            expression_choice,
            expression_choices,
            expression_link: expression_link.clone(),
            link_claim: link_claim.clone(),
        },
    )
    .await;
    let decision = match outcome {
        Err(ref error) if is_run_not_parked(error) => not_parked(),
        outcome => settle_db("approvals.decide", outcome)?,
    };

    // #5899: the decision took a link candidate to fetch, and that is committed. Fetch it now,
    // outside any transaction, then write what came in a second decision that proves everything
    // again before it registers anything.
    let claim = link_claim.lock().ok().and_then(|mut slot| slot.take());
    let (Some(claim), Some(link)) = (claim, expression_link) else {
        return respond(decision);
    };
    if decision.receipt.get("status").and_then(Value::as_str) != Some(EXPRESSION_LINK_CLAIMED) {
        return respond(decision);
    }
    // On its own task: the candidate is already taken, so the fetch and the decision that writes
    // its outcome finish even when the person's connection goes away mid-way — a dropped request
    // must not leave the card saying "not fetched" over a candidate nobody can take again.
    //
    // A new task does not inherit the request's task-locals, and the second decision reads and
    // patches `message`: the person who decides is carried over and bound again, so that
    // transaction sets `app.requester_member_id` exactly as the first one did (ADR-0177 증보 D17
    // — a human request's reads are judged as that person's).
    let requester = momo_db::tenant::REQUEST_HUMAN_MEMBER
        .try_with(|member| *member)
        .ok();
    let settle = {
        let state = state.clone();
        let parts = parts.clone();
        async move {
            let fetched = fetch_claimed_link(&state, &claim, link_permit).await;
            run_decision(
                &state,
                &parts,
                DecisionStep::Settle {
                    claim,
                    fetched: std::sync::Arc::new(fetched),
                    kind: link.kind,
                },
            )
            .await
        }
    };
    let settled = match requester {
        Some(member) => {
            tokio::spawn(momo_db::tenant::REQUEST_HUMAN_MEMBER.scope(member, settle)).await
        }
        None => tokio::spawn(settle).await,
    };
    let outcome =
        settled.unwrap_or_else(|_| Err(protocol_error("the approved link's fetch did not finish")));
    let decision = match outcome {
        Err(ref error) if is_run_not_parked(error) => not_parked(),
        outcome => settle_db("approvals.decide", outcome)?,
    };
    respond(decision)
}

/// #5899: where [`execute_expression_create`] leaves the link candidate its decision took, for
/// [`decide`] to fetch once that decision has committed.
type LinkClaimSlot = std::sync::Arc<std::sync::Mutex<Option<momo_expressions::action::LinkClaim>>>;

/// The receipt status of a decision that took a link candidate to fetch (#5899). Never answered:
/// [`decide`] fetches the link and answers the second decision.
const EXPRESSION_LINK_CLAIMED: &str = "expression_link_fetching";
/// #5899: no fetch place is free; nothing was taken, and the person may tap again.
const EXPRESSION_LINK_BUSY: &str = "expression_link_busy";

/// What [`decide`] read from the request once, owned, for every decision transaction it opens.
#[derive(Clone)]
struct DecisionParts {
    workspace_id: Uuid,
    approval_id: Uuid,
    route_run_id: Option<Uuid>,
    member_id: Uuid,
    via_token_id: Option<Uuid>,
    credential_via: Option<&'static str>,
    approve: bool,
    reason: Option<String>,
    client_decision_id: Uuid,
    selected_host_id: Option<Uuid>,
    public_origin: Option<String>,
    claude_subscription_agents_enabled: bool,
    deliver_secret_to_agent: bool,
    keep_allowing: bool,
    by_seat: Option<&'static str>,
    context_max_messages: i64,
    message_refs_enabled: bool,
}

impl DecisionParts {
    fn input<'a>(
        &'a self,
        admission_state: &'a AppState,
        expression_choice: Option<momo_expressions::Choice>,
        expression_choices: Option<Vec<momo_expressions::Choice>>,
        expression_link: Option<momo_expressions::LinkChoice>,
        link_claim: Option<LinkClaimSlot>,
    ) -> DecisionInput<'a> {
        DecisionInput {
            workspace_id: self.workspace_id,
            approval_id: self.approval_id,
            route_run_id: self.route_run_id,
            member_id: self.member_id,
            via_token_id: self.via_token_id,
            credential_via: self.credential_via,
            approve: self.approve,
            reason: self.reason.as_deref(),
            client_decision_id: self.client_decision_id,
            selected_host_id: self.selected_host_id,
            public_origin: self.public_origin.as_deref(),
            claude_subscription_agents_enabled: self.claude_subscription_agents_enabled,
            deliver_secret_to_agent: self.deliver_secret_to_agent,
            keep_allowing: self.keep_allowing,
            by_seat: self.by_seat,
            expression_choice,
            expression_choices,
            expression_link,
            link_claim,
            context_max_messages: self.context_max_messages,
            message_refs_enabled: self.message_refs_enabled,
            admission_state: Some(admission_state),
        }
    }
}

/// One decision transaction [`decide`] opens.
#[derive(Clone)]
enum DecisionStep {
    /// The decision the request asks for.
    Decide {
        expression_choice: Option<momo_expressions::Choice>,
        expression_choices: Option<Vec<momo_expressions::Choice>>,
        expression_link: Option<momo_expressions::LinkChoice>,
        link_claim: LinkClaimSlot,
    },
    /// #5899: what the fetch of a taken link gave, then the decision on it.
    Settle {
        claim: momo_expressions::action::LinkClaim,
        fetched: std::sync::Arc<Result<momo_expressions::media::Processed, &'static str>>,
        kind: Option<momo_expressions::Kind>,
    },
}

/// Run one decision transaction.
///
/// **A decision that PostgreSQL picks as the victim of a deadlock is run once more.**
///
/// A decision is one transaction with no effect outside the database, and its replay is
/// idempotent by `client_decision_id` — so a rollback by `40P01` committed nothing and the
/// whole remedy is to run it again. It is needed because the decision's lock order cannot be
/// made to agree with every writer it meets: it takes the proposer's hosted connection and
/// inbox counter *before* the channel's `channel_seq` (ADR-0186 증보 v5 U-f, so that two
/// decisions on one DM do not deadlock with each other), while the message spine takes the
/// channel first and fans out to the same connection after. A message sent into that room in
/// the same instant is the other half of an AB/BA pair, and without this the loser of the
/// pair — here, the person's tap — answered 500. (#4702 security review.) Once, not in a
/// loop: a second deadlock is a different problem and answers as it always did. (A link's fetch
/// (#5899) happens between two of these transactions, never inside one, so a rerun never fetches.)
async fn run_decision(
    state: &AppState,
    parts: &DecisionParts,
    step: DecisionStep,
) -> DbRejectable<Decision> {
    let mut attempt = 1;
    loop {
        if let DecisionStep::Decide { link_claim, .. } = &step {
            // A rolled-back attempt took nothing.
            if let Ok(mut slot) = link_claim.lock() {
                *slot = None;
            }
        }
        let outcome = agent_tenant_tx(&state.pool, parts.workspace_id, {
            let parts = parts.clone();
            let step = step.clone();
            let admission_state = state.clone();
            move |conn| {
                Box::pin(async move {
                    match step {
                        DecisionStep::Decide {
                            expression_choice,
                            expression_choices,
                            expression_link,
                            link_claim,
                        } => {
                            decide_in_tx(
                                conn,
                                parts.input(
                                    &admission_state,
                                    expression_choice,
                                    expression_choices,
                                    expression_link,
                                    Some(link_claim),
                                ),
                            )
                            .await
                        }
                        DecisionStep::Settle {
                            claim,
                            fetched,
                            kind,
                        } => {
                            settle_link_then_decide_in_tx(
                                conn,
                                &parts,
                                &admission_state,
                                &claim,
                                fetched.as_ref().as_ref().map_err(|code| *code),
                                kind,
                            )
                            .await
                        }
                    }
                })
            }
        })
        .await;
        match &outcome {
            Err(error) if attempt < DECISION_ATTEMPTS && is_deadlock_victim(error) => {
                attempt += 1;
                tracing::warn!(
                    approval_id = %parts.approval_id,
                    "an approval decision was the victim of a deadlock; running it once more"
                );
            }
            _ => return outcome,
        }
    }
}

/// Could this member approve the in-place 「이 채널에서 쓰기」 card of an agent's first call in `channel_id`? The
/// three questions [`decide_in_tx`] puts to whoever taps one — a live human member, in that room, whom the card's
/// own gate lets approve — asked when there is no card, of a person who is about to seat the agent there
/// (ADR-0162 증보 20 SY2).
pub(crate) async fn may_approve_in_place_grant_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<bool, momo_db::DbError> {
    if !is_active_human_member_in_tx(conn, member_id).await?
        || !is_active_channel_member_in_tx(conn, channel_id, member_id).await?
    {
        return Ok(false);
    }
    Ok(
        match momo_agent::in_place_grant::in_place_grant_approver_gate() {
            GatePlan::Admin | GatePlan::Operator => {
                require_admin(conn, workspace_id, member_id).await?.is_ok()
            }
            GatePlan::Owner => require_owner(conn, workspace_id, member_id).await?.is_ok(),
            // Judged against somebody a card names, and a seat has no card; or against no role at all, which a
            // workspace action never is.
            GatePlan::ChannelMember
            | GatePlan::TargetAgent
            | GatePlan::RequestingMember
            | GatePlan::ExpressionAdder => false,
        },
    )
}

/// Approve the in-place card that waits for the agent this member has just seated in its channel: the seat is the
/// yes the card asks for (ADR-0162 증보 20 SY3). It is the ordinary decision — every condition is proved again, the
/// call that waited goes on, the card reads 승인됨 — and the grant's audit row says it came from the seat, with the
/// `read_tier` the seat answers. A tap brings an agent that has left the channel back; the yes of a seat does not.
///
/// `Ok(false)` = this card cannot be approved as that yes (ended, decided otherwise, gone stale, or the agent was
/// taken out since); nothing was granted.
pub(crate) async fn approve_in_place_grant_by_seat(
    state: &AppState,
    seat: &Seat,
    approval_id: Uuid,
    read_tier: &'static str,
) -> Result<bool, momo_db::DbError> {
    let parts = DecisionParts {
        workspace_id: seat.workspace_id,
        approval_id,
        route_run_id: None,
        member_id: seat.actor_member_id,
        via_token_id: seat.via_token_id,
        credential_via: None,
        approve: true,
        reason: None,
        client_decision_id: Uuid::new_v4(),
        selected_host_id: None,
        public_origin: None,
        claude_subscription_agents_enabled: state
            .agent_port
            .config
            .claude_subscription_agents_enabled,
        deliver_secret_to_agent: false,
        keep_allowing: false,
        by_seat: Some(read_tier),
        context_max_messages: state.mentions.context_max_messages,
        message_refs_enabled: state.message_refs_enabled,
    };
    let step = DecisionStep::Decide {
        expression_choice: None,
        expression_choices: None,
        expression_link: None,
        link_claim: LinkClaimSlot::default(),
    };
    match run_decision(state, &parts, step).await {
        // An ended card answers 200 as well; only an approval names itself one.
        Ok(Ok(decision)) => Ok(decision.status == StatusCode::OK
            && decision.receipt.get("status").and_then(Value::as_str) == Some("approved")),
        Ok(Err(_)) => Ok(false),
        Err(error) if is_run_not_parked(&error) => Ok(false),
        Err(error) => Err(error),
    }
}

/// Fetch a link candidate a decision took (#5899), outside any transaction, through the guard every
/// fetch of an outside picture uses (`momo_unfurl::fetch_source` over the guarded transport: HTTPS,
/// 443, every DNS answer checked, the address pinned, at most 3 hops, 5 s, 5 MiB), then the
/// isolated decoder. The fetch place is given back as soon as the bytes are here, before any wait
/// for a decoder. Every way this ends without a picture is one closed `source_*` reason (ADR-0218
/// appendix C); an address that resolves private by now is `source_blocked`.
async fn fetch_claimed_link(
    state: &AppState,
    claim: &momo_expressions::action::LinkClaim,
    permit: Option<tokio::sync::OwnedSemaphorePermit>,
) -> Result<momo_expressions::media::Processed, &'static str> {
    use momo_expressions::intake;
    if !state.unfurl_enabled {
        // The instance's outgoing-request switch is off: no request is made.
        return Err("source_unavailable");
    }
    let Ok(url) = momo_unfurl::parse_source_url(&claim.source_url) else {
        return Err("source_blocked");
    };
    let started = std::time::Instant::now();
    let fetched =
        momo_unfurl::fetch_source(&*state.unfurl_http, &url, momo_unfurl::SOURCE_DEADLINE).await;
    drop(permit);
    let bytes = fetched.map_err(|refused| refused.code())?;
    let remaining = momo_expressions::action::PREPARE_DEADLINE.saturating_sub(started.elapsed());
    match intake::picture_or_reason(bytes, Some(remaining), state.expression_rendition_table).await
    {
        Ok(intake::Picture::Ready(processed)) => Ok(*processed),
        Ok(intake::Picture::Manual(code)) => Err(code),
        // The bytes came and no decoder did: the link is not at fault, and it was fetched once.
        Err(intake::DecoderBusy) => Err("source_unavailable"),
    }
}

/// The second transaction of approving a link candidate (#5899): write what the fetch gave onto the
/// candidate the first one took and show it on the card; then, when a picture came, decide exactly
/// as a person who chose that picture would — [`decide_in_tx`] proves everything again (the person,
/// the card, the role, the revision and the hash) and registers it. When no picture came, the
/// candidate says why on the card, the request stays pending (ADR-0218 appendix C), and the answer
/// is that same reason.
async fn settle_link_then_decide_in_tx(
    conn: &mut PgConnection,
    parts: &DecisionParts,
    admission_state: &AppState,
    claim: &momo_expressions::action::LinkClaim,
    fetched: Result<&momo_expressions::media::Processed, &'static str>,
    kind: Option<momo_expressions::Kind>,
) -> DbRejectable<Decision> {
    let now = Utc::now();
    // The fetch ran outside this transaction. Recheck the locked card before updating its preview.
    if lock_approval_in_tx(conn, parts.workspace_id, parts.approval_id)
        .await?
        .is_none()
        || !momo_agent::approval::visible_approvals_in_tx(
            conn,
            parts.workspace_id,
            parts.member_id,
            &[parts.approval_id],
        )
        .await?
        .contains(&parts.approval_id)
    {
        return Ok(Ok(refusal(
            parts.approval_id,
            parts.member_id,
            "not_found",
            "approval not found",
            StatusCode::NOT_FOUND,
            now,
        )));
    }
    let actor = momo_expressions::Actor {
        workspace: parts.workspace_id,
        member: parts.member_id,
    };
    let settled = match momo_expressions::action::settle_link_in_tx(
        conn,
        actor,
        parts.approval_id,
        claim,
        fetched,
    )
    .await
    {
        Ok(settled) => settled,
        Err(momo_expressions::Error::Db(error)) => return Err(error),
        // Replaced by a person's upload, or the card ended, while the link was being fetched.
        Err(_) => {
            return Ok(Ok(refusal(
                parts.approval_id,
                parts.member_id,
                "expression_preview_stale",
                "the link you approved is no longer the one on the card",
                StatusCode::CONFLICT,
                now,
            )))
        }
    };
    if let Some(message_id) = settled.request_message_id {
        momo_db::sqlx::query(
            "UPDATE message SET props = jsonb_set(COALESCE(props, '{}'::jsonb), '{action,expression}', $3, true) \
              WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL \
                AND props #> '{action}' IS NOT NULL",
        )
        .bind(parts.workspace_id)
        .bind(message_id)
        // ADR-0241 D8 (#8175): 후보에서 다시 만든 카드도 처음 세울 때처럼 가려요.
        .bind(
            momo_messaging::masked_card_in_tx(conn, parts.workspace_id, settled.card.clone())
                .await?,
        )
        .execute(&mut *conn)
        .await?;
        momo_messaging::emit_message_edited_in_tx(
            conn,
            parts.workspace_id,
            message_id,
            EditedFrameRefs::IncludeIfEnabled(admission_state.message_refs_enabled),
        )
        .await?;
    }
    match settled.picture {
        Some((revision, sha256)) => {
            decide_in_tx(
                conn,
                parts.input(
                    admission_state,
                    Some(momo_expressions::Choice {
                        draft_id: claim.draft_id,
                        revision: revision.to_string(),
                        sha256,
                        kind,
                    }),
                    None,
                    None,
                    None,
                ),
            )
            .await
        }
        None => Ok(Ok(refusal(
            parts.approval_id,
            parts.member_id,
            fetched.err().unwrap_or("source_unavailable"),
            "the link gave no picture; upload one or choose another candidate",
            StatusCode::CONFLICT,
            now,
        ))),
    }
}

/// 결정을 방의 모두에게 알리는 방송이에요. 제안한 말의 금칙어는 카드에서처럼 가려요 (ADR-0241 D8, #8175). 결정하는 사람이 보는
/// 승인 목록([`approval_dto`])은 적힌 그대로예요.
pub(crate) async fn decision_frame_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    approval: &LockedApproval,
    status: &str,
    event: &Value,
    now: chrono::DateTime<Utc>,
) -> Result<Value, momo_db::DbError> {
    let room = cent_channel(workspace_id, approval.channel_id);
    let mut frame = decision_broadcast_payload(&room, approval, status, event, now);
    if let Some(proposed) = frame.pointer_mut("/data/payload/payload") {
        let words = momo_messaging::word_filter_in_tx(conn, workspace_id).await?;
        momo_messaging::mask_proposal(&words, proposed);
    }
    Ok(frame)
}

/// Answer a settled decision: the receipt, the one-time value grafted on when
/// there is one, and `no-store` on every outcome.
fn respond(decision: Decision) -> Result<Response, ApiError> {
    let status = decision.status;
    let secret_once = decision.secret_once;
    let mut receipt: ApprovalDecisionReceipt = serde_json::from_value(decision.receipt)
        .map_err(|error| ApiError::internal("approvals.decide.receipt", error))?;
    if let Some(secret) = secret_once {
        // An executed action always built its `result` first, so a missing one
        // here would mean the two halves of 부록 C had come apart. Answering the
        // link with no `ref` beside it would hand a person a credential with
        // nothing naming what it opens.
        let result = receipt.result.as_mut().ok_or_else(|| {
            ApiError::internal(
                "approvals.decide.result",
                "a one-time value with no result object",
            )
        })?;
        result.secret_once = Some(secret);
    }

    // **ADR-0186 D4 — on every outcome, not only the one that carries a link.**
    //
    // A conditional `no-store` would be a signal in itself: an intermediary (or
    // a person reading a HAR) could tell "this decision minted something" from
    // the headers alone, before reading the body. It is also the fragile shape —
    // one more arm that can answer with a secret is one more place to remember.
    Ok(no_store((status, Json(receipt)).into_response()))
}

struct DecisionInput<'a> {
    workspace_id: Uuid,
    approval_id: Uuid,
    route_run_id: Option<Uuid>,
    member_id: Uuid,
    via_token_id: Option<Uuid>,
    /// The door the decider came through when it was not an ordinary access
    /// token (`Some("push_action")` for the lock screen's token, #3927) —
    /// stamped into `detail.via` of the decision's own audit rows by [`stamp_via`]
    /// and read by the `opens_in_app` refusal. It can only narrow what the decider
    /// may do; it is never an input to a grant.
    credential_via: Option<&'static str>,
    approve: bool,
    reason: Option<&'a str>,
    client_decision_id: Uuid,
    /// ADR-0125 D6-A (#1114) — the host the approver picked on the card.
    selected_host_id: Option<Uuid>,
    /// The absolute origin an invite link should point at, or `None` when this
    /// instance cannot name itself (ADR-0186 부록 C).
    public_origin: Option<&'a str>,
    /// `MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED` (#3431, ADR-0193 D18).
    claude_subscription_agents_enabled: bool,
    /// `deliverSecretToAgent` as sent. Only `Some(true)` matters.
    deliver_secret_to_agent: bool,
    /// `keepAllowing` as sent (#6137, ADR-0218 §19 Y2.1 ②). Only `Some(true)` matters.
    keep_allowing: bool,
    /// The yes was given by seating the agent in the card's channel, not by a tap on the card
    /// (ADR-0162 증보 20 SY3), and this is how far back the agent reads there. It holds only while
    /// that seat does ([`execute_hosted_channels_grant`]); the grant's audit row says both.
    by_seat: Option<&'static str>,
    /// ADR-0186 v8: the picture the person chose on an `expression.create` card.
    expression_choice: Option<momo_expressions::Choice>,
    /// ADR-0218 §12 L5.4: the pictures kept on an `expression.set.create` card, already parsed.
    expression_choices: Option<Vec<momo_expressions::Choice>>,
    /// #5899: the link candidate of an `expression.create` card the person approved, not fetched
    /// yet (`expressionChoice` without `sha256`). Never together with `expression_choice`.
    expression_link: Option<momo_expressions::LinkChoice>,
    /// #5899: where [`execute_expression_create`] leaves the link it took, for [`decide`] to fetch
    /// once this transaction has committed. `None` where nothing may be fetched.
    link_claim: Option<LinkClaimSlot>,
    /// `MentionSettings::context_max_messages` — the recent-conversation window
    /// of the job an approved in-place channel grant releases (ADR-0162 증보 5 G3).
    context_max_messages: i64,
    /// `MOMO_MESSAGE_REFS_ENABLED` (ADR-0226 D10 · addendum 2026-12-05, #6366).
    message_refs_enabled: bool,
    admission_state: Option<&'a AppState>,
}

/// Name the door a decision came through in one of its OWN audit rows
/// (`detail.via`), when it was not an ordinary access token (#3927).
///
/// `via_token_id` already points every row at the exact `token` row, whose label
/// says the same thing; this is the human-readable half, on the rows a reader
/// asks "how was this decided?" of. A `via` the row already carries is left
/// alone — the in-place grant's `channels.granted` row uses that key for which
/// door the *grant* came through, and a credential must not overwrite it. A
/// non-object detail is returned unchanged.
fn stamp_via(via: Option<&'static str>, mut detail: Value) -> Value {
    if let (Some(via), Some(object)) = (via, detail.as_object_mut()) {
        object.entry("via").or_insert_with(|| json!(via));
    }
    detail
}

/// Would this decision hand a value-shown-once to the lock screen's credential?
/// A pure function so the rule is testable: no seeded approval reaches the call
/// site while the `opens_in_app` refusal in front of it holds (that is the point).
fn shows_a_value_to_the_lock_screen(credential_via: Option<&str>, secret_present: bool) -> bool {
    credential_via.is_some() && secret_present
}

/// Whether the action a `workspace_action` payload names offers its one-time
/// value to the proposing agent **at the approver's choice**
/// (`SecretDelivery::OptIn`) **and** the card came through the door that has the choice — the
/// Agent Port's. A card the team AI raised has no box to tick (ADR-0201 증보 v3 B4-2), so for it
/// this is `false` and a `deliverSecretToAgent` on the decision is refused like any other
/// unsupported one. An unknown or missing id is `false`, so the early guard refuses.
fn payload_offers_opt_in_delivery(payload: &Value) -> bool {
    payload
        .get("action")
        .and_then(|action| action.get("id"))
        .and_then(Value::as_str)
        .and_then(action_by_id)
        .is_some_and(|action| {
            momo_agent::actions::offers_opt_in_delivery(action, raised_by_team_ai(payload))
        })
}

/// The early `deliverSecretToAgent` guard as a pure function (so its whole truth
/// table is measurable, including the `OptIn` row no action occupies yet): a
/// `true` is honoured only when **approving** a **workspace action** whose
/// registry entry offers `OptIn` delivery (`offers_opt_in`).
fn deliver_flag_refused(
    deliver_requested: bool,
    action_type: &str,
    approve: bool,
    offers_opt_in: bool,
) -> bool {
    deliver_requested && !(action_type == ACTION_TYPE_WORKSPACE_ACTION && approve && offers_opt_in)
}

/// The early `keepAllowing` guard as a pure function (#6137, ADR-0218 §19 Y2.1 ②): a `true` is
/// honoured only on **approving** an `expression.create` card (one picture) with a picture chosen in the
/// app — not a link still to be fetched, not through the lock screen's credential — that an agent raised
/// (the team AI's door does not open, Y2.2). Who may ask is the executor's question.
fn keep_allowing_refused(
    keep_allowing: bool,
    card: ChoiceCard,
    approve: bool,
    link: bool,
    lock_screen: bool,
    team_ai: bool,
) -> bool {
    keep_allowing && !(approve && card == ChoiceCard::One && !link && !lock_screen && !team_ai)
}

/// The connection an agent's `expression.create` card was raised through, as the server wrote it: an
/// unasked card's `payload.initiative.connection_id`, a proposal's `action.pins.hostedConnection`.
/// `None` for a card that names neither (the team AI's has no connection).
fn card_hosted_connection(payload: &Value) -> Option<Uuid> {
    momo_agent::initiative::card_connection_id(payload).or_else(|| {
        payload
            .pointer("/action/pins/hostedConnection")
            .and_then(Value::as_str)
            .and_then(|id| Uuid::parse_str(id).ok())
    })
}

/// 「승인하고 계속 허용」's own conditions (ADR-0218 §19 Y2.1 ② · Y3, #6137), judged before the picture is
/// registered so a refusal spends nothing: the decider is an active administrator **now**
/// (`keep_allowing_requires_admin`, 403), the workspace switch over agents' own expressions is on and the
/// connection the card was raised through still stands — the one the grant will pin
/// (`keep_allowing_unavailable`, 409). `Ok(connection)` when the grant can stand.
async fn keep_allowing_stands_in_tx(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
) -> Result<Result<Uuid, Decision>, momo_db::DbError> {
    if !momo_expressions::self_register::may_give_grant_in_tx(
        conn,
        input.workspace_id,
        input.member_id,
        approval.requested_by,
    )
    .await
    .map_err(expression_db_error)?
    {
        return Ok(Err(refusal(
            approval.id,
            input.member_id,
            KEEP_ALLOWING_REQUIRES_ADMIN,
            "only a workspace admin can keep allowing an agent's own expressions",
            StatusCode::FORBIDDEN,
            now,
        )));
    }
    let unavailable = || {
        refusal(
            approval.id,
            input.member_id,
            KEEP_ALLOWING_UNAVAILABLE,
            "this agent cannot be kept allowed right now; approve this picture only",
            StatusCode::CONFLICT,
            now,
        )
    };
    let settings = momo_settings::read_workspace_settings(conn, input.workspace_id).await?;
    if !momo_expressions::self_register::switch_is_on(settings.as_ref()) {
        return Ok(Err(unavailable()));
    }
    let Some(connection) = card_hosted_connection(&approval.payload) else {
        return Ok(Err(unavailable()));
    };
    if !momo_auth::hosted_connection_stands_in_tx(
        conn,
        input.workspace_id,
        approval.requested_by,
        connection,
    )
    .await
    .map_err(momo_db::DbError::from)?
    {
        return Ok(Err(unavailable()));
    }
    Ok(Ok(connection))
}

/// Is this approval an `invite.create` card?
async fn proposes_an_invite(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    approval_id: Uuid,
) -> Result<bool, momo_db::DbError> {
    let card =
        momo_agent::approval::read_approval_payload_in_tx(conn, workspace_id, approval_id).await?;
    Ok(card.is_some_and(|(action_type, _, payload)| {
        action_type == ACTION_TYPE_WORKSPACE_ACTION
            && payload.pointer("/action/id").and_then(Value::as_str)
                == Some(momo_agent::actions::ACTION_INVITE_CREATE)
    }))
}

async fn decide_in_tx(conn: &mut PgConnection, input: DecisionInput<'_>) -> DbRejectable<Decision> {
    let now = Utc::now();
    let desired_status = if input.approve {
        "approved"
    } else {
        "rejected"
    };

    // ---- idempotency first (Swift :112-134) --------------------------------
    //
    // Before authorization, because a replay must answer the same thing the
    // first call answered even if the caller's membership has changed since —
    // the decision already happened, and re-judging it would make a retry
    // produce a different history than the original.
    if let Some(existing) =
        existing_decision_in_tx(conn, input.workspace_id, input.client_decision_id).await?
    {
        if existing.approval_id == input.approval_id
            && existing.decided_by == input.member_id
            && existing.approve == input.approve
        {
            return Ok(Ok(Decision::ok(existing.receipt)));
        }
        return Ok(Ok(Decision {
            receipt: decision_receipt(
                input.approval_id,
                "idempotency_conflict",
                Some(input.member_id),
                now,
                Some("approval_decision_idempotency_conflict"),
            ),
            status: StatusCode::CONFLICT,
            secret_once: None,
        }));
    }

    // ---- rejections, all before the first write ----------------------------
    if !is_active_human_member_in_tx(conn, input.member_id).await? {
        return Ok(Ok(refusal(
            input.approval_id,
            input.member_id,
            "forbidden",
            "approval decisions require an active human member",
            StatusCode::FORBIDDEN,
            now,
        )));
    }

    // ADR-0243 D3 — approving an invite makes one, and whether this person may is judged under the
    // workspace's membership lock. A suspension or a removal holds that lock and then ends the
    // member's runs with their approvals, so it is taken here, before the approval's row, and only
    // for a card that will want it. The card is read without a lock to know that: which action a
    // card proposes is written once.
    if input.approve && proposes_an_invite(conn, input.workspace_id, input.approval_id).await? {
        momo_settings::lock_membership_state_shared(conn, input.workspace_id).await?;
    }

    let Some(approval) = lock_approval_in_tx(conn, input.workspace_id, input.approval_id).await?
    else {
        // Also the cross-tenant answer: the lock is scoped to this
        // transaction's workspace, so another tenant's approval id is simply
        // not found — never "forbidden", which would confirm it exists.
        return Ok(Ok(refusal(
            input.approval_id,
            input.member_id,
            "not_found",
            "approval not found",
            StatusCode::NOT_FOUND,
            now,
        )));
    };

    // Both routes check history after locking and before disclosing the run or accepting a vote.
    if !momo_agent::approval::visible_approvals_in_tx(
        conn,
        input.workspace_id,
        input.member_id,
        &[approval.id],
    )
    .await?
    .contains(&approval.id)
    {
        return Ok(Ok(refusal(
            approval.id,
            input.member_id,
            "not_found",
            "approval not found",
            StatusCode::NOT_FOUND,
            now,
        )));
    }
    if input.route_run_id.is_some_and(|id| id != approval.run_id) {
        return Ok(Ok(refusal(
            approval.id,
            input.member_id,
            "bad_request",
            "approval does not belong to route run",
            StatusCode::BAD_REQUEST,
            now,
        )));
    }

    // A participant vote is personal on both routes and for both verdicts.
    if action_required_role(&approval.payload) == Some(RequiredRole::DmParticipant)
        && pinned_target_member(&approval.payload) != Some(input.member_id)
    {
        return Ok(Ok(dm_admission_refusal(
            approval.id,
            input.member_id,
            super::dm_agents::VoteRefusal::Forbidden,
            now,
        )));
    }

    // **The lock screen's credential never decides an approval that must be
    // opened in the app** (ADR-0204 D6/D7, security review of #3927): one that mints
    // a value shown once (an invite link, a pairing code — `agent.invite` would put
    // the code in THIS response's body) or whose card asks the approver to pick a
    // host. The push is categorised the same way (`momo.approval.open`, no buttons),
    // but that is the client's half; this is the server's, so a mis-categorised card,
    // a stale notification or a leaked token cannot turn a banner tap into those
    // effects. Approve and reject alike (the open category has neither button).
    // Judged straight after the membership gate — a non-member keeps its 403/404 —
    // and before anything is read or written for the decision. The credential only
    // ever NARROWS the route here; it never grants (the token adds no authority).
    if input.credential_via.is_some()
        && momo_agent::actions::decision_mode(&approval.action_type, &approval.payload).is_open()
    {
        return Ok(Ok(refusal(
            approval.id,
            input.member_id,
            OPENS_IN_APP,
            "this approval must be decided in the app",
            StatusCode::FORBIDDEN,
            now,
        )));
    }

    // **`deliverSecretToAgent` is only meaningful on the approve half of a
    // workspace action** (ADR-0186 증보 v3 V3-3a). Anywhere else it is a
    // malformed request. Judged straight after the membership gate and *before*
    // the status and expiry arms, so it can never be outranked by an expiry
    // settlement (which writes) — a security review (#3795) caught the first
    // draft placing it after that arm.
    if deliver_flag_refused(
        input.deliver_secret_to_agent,
        &approval.action_type,
        input.approve,
        payload_offers_opt_in_delivery(&approval.payload),
    ) {
        return Ok(Ok(refusal(
            approval.id,
            input.member_id,
            DELIVER_SECRET_NOT_SUPPORTED,
            "deliverSecretToAgent applies only to approving a workspace action",
            StatusCode::BAD_REQUEST,
            now,
        )));
    }

    // **`expressionChoice` belongs to approving an `expression.create` card, `expressionChoices` to
    // approving an `expression.set.create` card, and each to nothing else** (ADR-0186 v8 X8-2,
    // ADR-0218 §12 L5.4). Judged here for the reason `deliverSecretToAgent` is: before the status
    // and expiry arms, so no settlement that writes can outrank it.
    if let Some(code) = expression_choice_refused(
        input.expression_choice.is_some() || input.expression_link.is_some(),
        input.expression_choices.is_some(),
        choice_card(&approval),
        input.approve,
    ) {
        return Ok(Ok(refusal(
            approval.id,
            input.member_id,
            code,
            "expressionChoice applies only to approving an expression.create card and \
             expressionChoices only to approving an expression.set.create card",
            StatusCode::BAD_REQUEST,
            now,
        )));
    }

    // **`keepAllowing` belongs to approving an agent's `expression.create` card** (ADR-0218 §19 Y2.1 ②,
    // #6137): a picture chosen in the app (a link not fetched yet is a two-step decision and cannot carry
    // it), never through the lock screen's credential, never on a card the team AI raised (its door does
    // not open, Y2.2). Anywhere else it is a malformed request — judged here, before the status and expiry
    // arms, like the two fields above. Who may ask (an administrator) and whether the grant can stand (the
    // switch, the card's connection) are judged by the executor, before anything is registered.
    if keep_allowing_refused(
        input.keep_allowing,
        choice_card(&approval),
        input.approve,
        input.expression_link.is_some(),
        input.credential_via.is_some(),
        raised_by_team_ai(&approval.payload),
    ) {
        return Ok(Ok(refusal(
            approval.id,
            input.member_id,
            KEEP_ALLOWING_NOT_SUPPORTED,
            "keepAllowing applies only to approving an agent's expression.create card in the app",
            StatusCode::BAD_REQUEST,
            now,
        )));
    }

    if approval.status != "pending" {
        let status = approval.status.clone();
        // The receipt names whoever **settled** it and when — not the person who
        // pressed the button just now (#3771). A card approved at 22:52 must not
        // answer a second click with 「승인 · 22:54」. A system settlement keeps
        // its `NULL` decider; a row that vanished mid-lock falls back to the old
        // shape (it cannot be reached under `FOR UPDATE`, but the receipt must
        // still decode).
        let (decided_by, decided_at) = decision_stamp_in_tx(conn, input.workspace_id, approval.id)
            .await?
            .map(|(by, at)| (by, at.unwrap_or(now)))
            .unwrap_or((Some(input.member_id), now));
        let receipt = decision_receipt(
            approval.id,
            &status,
            decided_by,
            decided_at,
            Some(&format!("approval is already {status}")),
        );
        // ADR-0204 증보 6 D6-4: 「이미 승인된(거부된) 요청이에요 · 소개 바꾸기」. An expired or a
        // cancelled card has no sentence of this kind — the device keeps its own.
        let receipt = match status.as_str() {
            "approved" => with_receipt_line(
                receipt,
                receipt_line(
                    &approval.action_type,
                    &approval.payload,
                    LineKind::AlreadyApproved,
                ),
            ),
            "rejected" => with_receipt_line(
                receipt,
                receipt_line(
                    &approval.action_type,
                    &approval.payload,
                    LineKind::AlreadyRejected,
                ),
            ),
            _ => receipt,
        };
        return Ok(Ok(Decision {
            receipt,
            // The server has already stopped this action. Acknowledge the
            // terminal card without resurrecting work or recording a new vote.
            status: if status == "cancelled" {
                StatusCode::OK
            } else {
                StatusCode::CONFLICT
            },
            secret_once: None,
        }));
    }

    // ADR-0241 D6 (#8175): a card that was up is still pressed in a DM that takes nothing new. A sentence written with it
    // would be read on the card, so that is not taken; the same press without it is.
    if input.reason.is_some()
        && momo_messaging::dm_unavailable_in_tx(
            conn,
            input.workspace_id,
            approval.channel_id,
            momo_messaging::DmWriter::Person,
        )
        .await?
    {
        return Ok(Ok(dm_unavailable_answer(&approval, &input, now)));
    }
    // ADR-0241 D8 (#8175): 함께 적은 한마디는 카드에 그대로 보이는 사람의 글이에요. 걸리면 결정도 하지 않고, 고쳐서 다시
    // 누르면 돼요.
    if let Some(reason) = input.reason {
        if let Err(refused) =
            crate::routes::messages::refuse_blocked_words_in_tx(conn, input.workspace_id, reason)
                .await?
        {
            return Ok(Err(refused));
        }
    }

    if super::dm_agents::is_admission(&approval.payload) {
        let Some(state) = input.admission_state else {
            return Err(protocol_error("missing DM admission settings"));
        };
        let status = match super::dm_agents::vote_in_tx(
            conn,
            &approval,
            input.member_id,
            input.approve,
            state,
        )
        .await?
        {
            Ok(status) => status,
            Err(reason) => {
                if reason == super::dm_agents::VoteRefusal::Over {
                    close_admission_card_left_open_in_tx(conn, &approval, now, state).await?;
                }
                return Ok(Ok(dm_admission_refusal(
                    approval.id,
                    input.member_id,
                    reason,
                    now,
                )));
            }
        };
        let decided_by = (status != "expired").then_some(input.member_id);
        let receipt = decision_receipt(approval.id, status, decided_by, now, input.reason);
        if let Some(message_id) = approval.request_message_id {
            patch_and_prune_message_props_in_tx(
                conn,
                input.workspace_id,
                message_id,
                &decided_props_patch(status, decided_by, now, input.reason),
                &[LAST_ATTEMPT_PROPS_KEY],
            )
            .await?;
            announce_card_edit(
                conn,
                input.workspace_id,
                message_id,
                input.message_refs_enabled,
            )
            .await?;
        }
        record_decision_in_tx(
            conn,
            input.workspace_id,
            approval.id,
            input.client_decision_id,
            input.member_id,
            input.approve,
            status,
            input.reason,
            &receipt,
        )
        .await?;
        let event = decision_event_payload(&approval, status, decided_by, now, input.reason);
        let frame =
            decision_frame_in_tx(conn, input.workspace_id, &approval, status, &event, now).await?;
        emit_outbox(
            &mut *conn,
            input.workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &frame,
            Some(approval.channel_id),
        )
        .await?;
        write_audit(
            conn,
            &AuditEntry::new(input.workspace_id, format!("dm.agent.consent.{status}"))
                .by(input.member_id)
                .target("approval", approval.id)
                .via_token(input.via_token_id),
        )
        .await?;
        return Ok(Ok(Decision::ok(receipt)));
    }

    // The `work_control` this approval owns, if any (Swift :196). A malformed
    // binding is answered here rather than followed, because following it would
    // send a spawn down the generic resume path where nothing dispatches it.
    let control_id = match work_control_id(&approval.payload) {
        Ok(control_id) => control_id,
        Err(message) => {
            return Ok(Ok(refusal(
                approval.id,
                input.member_id,
                "internal_error",
                message,
                StatusCode::INTERNAL_SERVER_ERROR,
                now,
            )))
        }
    };

    // ---- ADR-0125 D6-A: the host choice, judged before the first write -----
    let host_choice = match resolve_host_choice(conn, &approval, &input, now).await? {
        Ok(choice) => choice,
        Err(rejected) => return Ok(Ok(rejected)),
    };

    // ---- ADR-0188 R0: work headed to a remote (member-scoped) host ----------
    //
    // The host this decision is **about** ([`decision_reference_host`]) — when
    // approving, the host the spawn finally runs on, which is why this follows
    // the host choice — and its owner when it is a remote host.
    let remote_host = match decision_reference_host(&approval, &input, &host_choice) {
        Some(host_id) => {
            momo_t3::work_control::remote_host_owner_in_tx(conn, input.workspace_id, host_id)
                .await
                .map_err(control_failure)?
                .map(|owner| (host_id, owner))
        }
        None => None,
    };

    // ADR-0188 D3 — 결정자 = host 소유자. Work headed to somebody's own machine
    // is their call and nobody else's: not a channel member's, not a workspace
    // admin's. The membership check above stays necessary; for this host it
    // stops being sufficient.
    if let Some((_, owner)) = remote_host {
        if owner != input.member_id {
            return Ok(Ok(refusal(
                approval.id,
                input.member_id,
                momo_t3::work_control::REFUSAL_REMOTE_HOST_OWNER_REQUIRED,
                "only the work host's owner can decide work headed to it",
                StatusCode::FORBIDDEN,
                now,
            )));
        }
    }

    // ADR-0188 D6 — 원격 shell 금지. Refused even when the owner approves it:
    // the invariant is about the tool, not the decider (ADR-0188 §3). Only an
    // approval can put a tool on a host, so only an approval is judged — against
    // the host it would really land on, which covers the spawn an agent aimed
    // at a team box and the owner redirected to their laptop.
    if let (true, Some((host_id, _))) = (input.approve, remote_host) {
        let Some(tool) = spawn_execution_tool(&approval.payload) else {
            // `spawn_execution_object` always writes `tool` beside the
            // candidates, so a card that offers hosts without naming its tool
            // was written wrong — answered like a malformed binding, never
            // followed onto somebody's laptop.
            return Ok(Ok(refusal(
                approval.id,
                input.member_id,
                "internal_error",
                "spawn approval names no tool",
                StatusCode::INTERNAL_SERVER_ERROR,
                now,
            )));
        };
        if momo_t3::work_control::remote_host_refuses_tool_in_tx(
            conn,
            input.workspace_id,
            host_id,
            tool,
        )
        .await
        .map_err(control_failure)?
        {
            return Ok(Ok(refusal(
                approval.id,
                input.member_id,
                momo_t3::work_control::REFUSAL_REMOTE_HOST_SHELL,
                "a shell cannot be spawned on a member-scoped work host",
                StatusCode::FORBIDDEN,
                now,
            )));
        }
    }

    // ADR-0188 R0.1 (A′) — 「에이전트 컨트롤은 member-scope host에 kill만」,
    // enforced where the row would be made. Only a spawn card asks a host
    // question (`remote_host` is `Some` only then), so the control this approval
    // releases is a spawn — never the `kill` an agent keeps — and whoever
    // requested it is its origin (`requested_by`: the agent, on the REST
    // ledger's card and on the spawn tool's alike). An agent's spawn is never
    // approved onto somebody's own machine, by its owner included: approving it
    // would only make a dispatched row the poll withholds. Refused before the
    // first write, so the card stays pending — the decider can still pick a
    // workspace host, or reject. The origin is read rather than assumed, although
    // every spawn card is an agent's today: the rule is about agents, and a card
    // a person asks for themselves (ADR-0188 R2) must not inherit it by accident.
    if let (true, Some(_)) = (input.approve, remote_host) {
        if momo_t3::work_control::member_is_agent_in_tx(
            conn,
            input.workspace_id,
            approval.requested_by,
        )
        .await
        .map_err(control_failure)?
        {
            return Ok(Ok(refusal(
                approval.id,
                input.member_id,
                momo_t3::work_control::REFUSAL_MEMBER_HOST_AGENT_CONTROL,
                "an agent's work cannot be sent to a member-scoped work host; pick a \
                 workspace host or reject",
                StatusCode::FORBIDDEN,
                now,
            )));
        }
    }

    // #7238 (ADR-0188 §8.14 X4) — Grok Build and Antigravity are never approved
    // onto a shared host, whoever decides and whatever the Claude opt-in says.
    // Judged on the host the spawn will finally run on; the card stays pending.
    if let (true, Some(host_id), Some(tool)) = (
        input.approve,
        host_choice.selected,
        spawn_execution_tool(&approval.payload),
    ) {
        if momo_t3::work_control::host_refuses_personal_tool_in_tx(
            conn,
            input.workspace_id,
            host_id,
            input.member_id,
            tool,
        )
        .await
        .map_err(control_failure)?
        {
            return Ok(Ok(refusal(
                approval.id,
                input.member_id,
                momo_t3::work_control::REFUSAL_PERSONAL_HOST_ONLY_TOOL,
                momo_t3::work_control::PERSONAL_HOST_ONLY_TOOL_MESSAGE,
                StatusCode::FORBIDDEN,
                now,
            )));
        }
    }

    // #3431 (ADR-0193 D18) — a shared host (workspace-scoped or cloud) does not
    // run Claude Code while the Claude opt-in is off, whoever approves: any
    // channel member may decide work headed to a shared host, and the Claude
    // login on that machine may be somebody else's, which the server cannot
    // see. Judged on the host the spawn will finally run on, so a retarget to
    // a team box is caught too. Refused before the first write — the card stays
    // pending, and the decider can pick another host or reject.
    if let (true, false, Some(host_id), Some(tool)) = (
        input.approve,
        input.claude_subscription_agents_enabled,
        host_choice.selected,
        spawn_execution_tool(&approval.payload),
    ) {
        if momo_t3::work_control::shared_host_refuses_claude_in_tx(
            conn,
            input.workspace_id,
            host_id,
            tool,
        )
        .await
        .map_err(control_failure)?
        {
            return Ok(Ok(refusal(
                approval.id,
                input.member_id,
                momo_t3::work_control::REFUSAL_CLAUDE_SUBSCRIPTION_PAUSED,
                momo_t3::work_control::CLAUDE_SHARED_HOST_PAUSED_MESSAGE,
                StatusCode::CONFLICT,
                now,
            )));
        }
    }

    // ---- expiry: settle it rather than merely refusing (Swift :198-221) ----
    //
    // `is_overdue` is the one definition of 「past its deadline」 (ADR-0186 증보 v5
    // U-f): the status an agent is told on a re-ask reads the same predicate on the
    // same application clock, so the two agree at the boundary.
    if is_overdue(approval.expires_at, now) {
        // What an expired proposal offered (pictures, words, a staged avatar) dies with it.
        closed_card::reclaim_in_tx(conn, &approval, momo_expressions::set::Retire::Expired).await?;
        return Ok(Ok(settle_expired(
            conn,
            &approval,
            input.member_id,
            input.via_token_id,
            input.credential_via,
            input.approve,
            input.client_decision_id,
            control_id,
            input.message_refs_enabled,
        )
        .await?));
    }

    // **ADR-0186 D2 — the approve half of a workspace action is executed, not
    // resumed.**
    //
    // The generic path below would requeue the run and enqueue a
    // `resume_approval` job whose payload has no `tool_call` at all — a job the
    // worker cannot run. A workspace action has no model turn waiting on it:
    // the decision transaction *is* the execution (ADR-0186 §5: 세 경로 모두
    // resume job 0건).
    //
    // **Only the approve half branches.** Rejection and expiry keep the arms
    // they already had, and the existing ones are correct for this payload:
    // `reject_run` reads `payload.tool_call.call_id` with `unwrap_or_default()`,
    // `end_parked_run_in_tx` is guarded on `awaiting_approval`, and the resume
    // job is emitted only by `approve_run`.
    //
    // Placed **after** the expiry settlement above: an already-overdue card
    // still settles as `expired` on a tap rather than minting an invite past its
    // own deadline.
    if approval.action_type == ACTION_TYPE_WORKSPACE_ACTION && input.approve {
        return execute_workspace_action(conn, &approval, &input, now).await;
    }
    // ADR-0162 증보 5 G2 — an in-place 「이 채널에서 쓰기」 card has ONE decider
    // for both halves: a workspace admin who is in the room (the membership
    // gate above). The approve half is gated inside `execute_workspace_action`;
    // without this the reject half fell through to the generic arm, so any room
    // member could cancel somebody else's request and the outcome line would
    // claim 「관리자가 … 승인하지 않아서」 (independent review of #3858). Refused
    // like the approve half — nothing spent, run still held, card still pending.
    //
    // The condition is `decider_gate`'s reject half — the same function the push
    // judgment reads (ADR-0204 D7), so what the route refuses and who the push
    // wakes are one rule.
    if !input.approve
        && decider_gate(&approval.action_type, &approval.payload, false) == GatePlan::Admin
        && require_admin(conn, input.workspace_id, input.member_id)
            .await?
            .is_err()
    {
        return role_required_refusal(conn, &approval, &input, now, Some(RequiredRole::Admin))
            .await;
    }
    // #6651 (ADR-0229 R03 · ADR-0186 증보 v11 Q1): rejecting an `agent.rename`
    // or `agent.profile.update` card that targets a `Personal` agent belongs
    // exclusively to that personal agent's active non-guest owner. A non-owner
    // workspace admin or teammate cannot dismiss the owner's card. Team and
    // Pending agent cards preserve existing reject behavior.
    if !input.approve
        && approval.action_type == ACTION_TYPE_WORKSPACE_ACTION
        && action_required_role(&approval.payload) == Some(RequiredRole::AgentEditor)
    {
        if let Some(target_agent) = momo_agent::pinned_target_agent(&approval.payload) {
            if let Some(subject) = momo_agent::load_agent_subject_any_status_in_tx(
                conn,
                input.workspace_id,
                target_agent,
            )
            .await?
            {
                if subject.is_personal() {
                    let qual = momo_agent::member_qualification_in_tx(
                        conn,
                        input.workspace_id,
                        input.member_id,
                    )
                    .await?;
                    if !momo_agent::agent_editor_authorizes(&subject, input.member_id, qual) {
                        return role_required_refusal(
                            conn,
                            &approval,
                            &input,
                            now,
                            Some(RequiredRole::AgentEditor),
                        )
                        .await;
                    }
                }
            }
        }
    }
    // ADR-0222 D4 · F1.5 (#6499): a work-item question card belongs solely to its designated
    // non-guest human recipient (`action.pins.target`) on both approve and reject halves.
    // The condition is the push audience's and `canDecide`'s own (`momo_push::approvers`).
    if approval.action_type == momo_agent::ACTION_TYPE_QUESTION {
        let card = momo_push::ApprovalCard {
            approval_id: approval.id,
            action_type: approval.action_type.clone(),
            payload: approval.payload.clone(),
        };
        if !momo_push::may_approve_in_tx(conn, input.workspace_id, &card, input.member_id).await? {
            return Ok(Ok(refusal(
                approval.id,
                input.member_id,
                "forbidden",
                "only the question card's recipient can answer it",
                StatusCode::FORBIDDEN,
                now,
            )));
        }
    }
    // What a rejected proposal offered dies with it (for a staged avatar the 24-hour sweep on
    // the next avatar proposal is the backstop for the arms that never get here, such as a
    // run cancelled by a person). A set card's drafts and head end too (ADR-0218 §12 L8-3).
    if approval.action_type == ACTION_TYPE_WORKSPACE_ACTION && !input.approve {
        closed_card::reclaim_in_tx(
            conn,
            &approval,
            momo_expressions::set::Retire::Rejected {
                by: input.member_id,
            },
        )
        .await?;
    }

    // ---- writes ------------------------------------------------------------
    let event = decision_event_payload(
        &approval,
        desired_status,
        Some(input.member_id),
        now,
        input.reason,
    );
    // ADR-0204 증보 6 D6-4: the line is part of the receipt, so it is stored with it and a
    // second tap replays the sentence the first one got.
    let receipt = with_receipt_line(
        decision_receipt(
            approval.id,
            desired_status,
            Some(input.member_id),
            now,
            input.reason,
        ),
        receipt_line(
            &approval.action_type,
            &approval.payload,
            if input.approve {
                LineKind::Approved
            } else {
                LineKind::Rejected
            },
        ),
    );

    if !mark_approval_decided_in_tx(
        conn,
        approval.id,
        desired_status,
        input.member_id,
        now,
        input.reason,
    )
    .await?
    {
        return Err(protocol_error("approval is no longer pending"));
    }
    momo_outbox::enqueue_approval_resolved_in_tx(
        conn,
        input.workspace_id,
        approval.id,
        approval.channel_id,
        desired_status,
        now,
        input
            .admission_state
            .is_some_and(|s| s.lifecycle_events_enabled)
            || momo_outbox::lifecycle_events_enabled_from_env(),
    )
    .await?;

    record_decision_in_tx(
        conn,
        input.workspace_id,
        approval.id,
        input.client_decision_id,
        input.member_id,
        input.approve,
        desired_status,
        input.reason,
        &receipt,
    )
    .await?;

    write_audit(
        conn,
        &AuditEntry::new(input.workspace_id, format!("approval.{desired_status}"))
            .by(input.member_id)
            .target("approval", approval.id)
            .via_token(input.via_token_id)
            .run(approval.run_id)
            .with_schema(
                TOOL_AUDIT_SCHEMA,
                // A copy: `event` is also the resume job's input and the
                // broadcast, and neither is told which credential decided
                // (nor that the card was raised unasked: the audit row says so).
                momo_agent::initiative::decision_audit_detail(
                    &approval,
                    stamp_via(input.credential_via, event.clone()),
                ),
            ),
    )
    .await?;

    // Swift `shouldApplyGenericAgentDecisionFlow(workControlID:)` (:302): a
    // work-control approval settles its ledger row instead of resuming an agent
    // turn, because the thing waiting on it is a **host**, not a model.
    if let Some(control_id) = control_id {
        if approval.action_type != momo_t3::work_control::ACTION_TYPE_WORK_SPAWN {
            return Err(protocol_error("work control approval action is malformed"));
        }
        crate::routes::work_controls::apply_spawn_approval_decision(
            conn,
            input.workspace_id,
            approval.id,
            control_id,
            input.approve,
            host_choice.selected,
        )
        .await
        .map_err(control_failure)?
        .ok_or_else(|| protocol_error("linked work control is not pending approval"))?;
    } else if approval.action_type == momo_agent::ACTION_TYPE_QUESTION {
        // ADR-0222 D4: answering a question card never executes an action or satisfies an
        // approval gate; no workspace action or tool resume job is dispatched here.
    } else if input.approve {
        approve_run(
            conn,
            &approval,
            input.member_id,
            &event,
            host_choice.selected,
        )
        .await?;
    } else {
        reject_run(conn, &approval, input.member_id, input.reason, now).await?;
    }

    if let Some(message_id) = approval.request_message_id {
        let outcome =
            approval_card_outcome(&approval, desired_status, Some(input.member_id), now, None);
        settle_approval_card_in_tx(
            conn,
            input.workspace_id,
            message_id,
            &outcome.patch,
            &outcome.body,
            outcome.notify_requester,
            EditedFrameRefs::IncludeIfEnabled(input.message_refs_enabled),
        )
        .await?;
    }

    let frame = decision_frame_in_tx(
        conn,
        input.workspace_id,
        &approval,
        desired_status,
        &event,
        now,
    )
    .await?;
    emit_outbox(
        &mut *conn,
        input.workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &frame,
        Some(approval.channel_id),
    )
    .await
    .map_err(momo_db::DbError::from)?;

    Ok(Ok(Decision::ok(receipt)))
}

/// Approved: requeue the run and enqueue the job that resumes it.
///
/// The `agent_run` update is guarded on `awaiting_approval`
/// ([`requeue_run_from_approval_in_tx`]) and its result is **not** ignored — a
/// `false` means the run left the hold between the lock and here, and enqueuing
/// a resume job for it would run a tool against a run that has already ended.
async fn approve_run(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    decided_by: Uuid,
    event: &Value,
    approved_host_id: Option<Uuid>,
) -> Result<(), momo_db::DbError> {
    if momo_agent::is_agent_archived_in_tx(conn, approval.workspace_id, approval.requested_by)
        .await?
    {
        return Ok(());
    }
    if !requeue_run_from_approval_in_tx(conn, approval.run_id).await? {
        // Nothing to resume. The approval still stands as approved (a human did
        // say yes), and the audit row above records that; what does not happen
        // is a job for a run that is no longer parked.
        return Ok(());
    }
    // ADR-0200 증보 8 L3 (#6067): the run reads `queued` again — nobody holds it, the eye comes off.
    momo_messaging::status_reaction::on_run_released_in_tx(
        conn,
        approval.workspace_id,
        approval.run_id,
    )
    .await?;

    let payload = resume_job_payload(
        approval.workspace_id,
        approval,
        decided_by,
        event,
        approved_host_id,
    );
    emit_outbox(
        &mut *conn,
        approval.workspace_id,
        OutboxKind::AgentJob,
        RESUME_APPROVAL_JOB_METHOD,
        &payload,
        // `partition_key = agent_member_id` — the same serialization key every
        // agent job uses, so a resume cannot run beside a first-turn job for
        // the same agent (`momo_outbox::agent_job`).
        Some(approval.requested_by),
    )
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// ADR-0186 D2/D4 — the workspace-action executor (#2509, generalised by 증보 S0)
//
// Everything below happens inside the decision transaction that locked the
// approval `FOR UPDATE`, with the **approver's** authority. The agent that
// proposed it is not an admin at any point; it is not even consulted here. What
// it gets is the result on its own proposal card (ADR-0186 v6 R-b).
//
// The order is the ADR's, and each step's placement is load-bearing:
//
//   1. the role gate            — before the first write except the card patch;
//                                 a role judged against a *subject* (AgentEditor)
//                                 waits for step 2 because the subject is only
//                                 known once the arguments are resolved
//   2. the arguments, re-proved — from the stored payload, never trusted as-is,
//                                 and resolved against the workspace as it is now
//   3. the action's own executor — which may refuse before ITS first write
//                                 (an invite needs a link origin)
//   4. audit · settle · post · finish · broadcast — one tail for every action
// ---------------------------------------------------------------------------

/// What one action's executor hands back to the shared tail.
///
/// An executor writes its domain rows (and may add to `audits`) and describes
/// the outcome; it never touches the approval, the card, the result line or the
/// run. Those are the tail's, because they are the same for every action and a
/// copy per action is how one of them would forget to prune `last_attempt`.
struct Executed {
    /// Domain audit rows (`invite.created`, `channel.created`, …), written
    /// **before** `action.approved`. Built by the executor because only it knows
    /// the target and the detail; carries no secret.
    audits: Vec<AuditEntry>,
    ref_type: &'static str,
    ref_id: Uuid,
    /// The outcome line's body. As durable as the props beside it.
    result_body: String,
    result_rows: Vec<Value>,
    /// The 1회 value (D4), grafted onto the response by [`decide`] and written
    /// nowhere else. `None` for every action but `invite.create`.
    secret_once: Option<SecretOnceDto>,
    next: Option<ActionResultNext>,
    /// What an executed expression card adds to its result (ADR-0218): the one picture of
    /// `expression.create`, or the settled set of `expression.set.create`. `None` for every other
    /// action.
    expression: Option<ExpressionOutcome>,
}

/// The one value an executed expression card adds to its result, by card.
enum ExpressionOutcome {
    /// ADR-0218 `Result` of an executed `expression.create` (`props.result.expression`).
    One(Value),
    /// ADR-0218 §12 L5.5 `SetResult` of an executed `expression.set.create`: the card's
    /// `props.result.expressionSet` and the receipt's `result.expressionSet`.
    Set(Value),
}

/// Team-agent owner notice queued by `agent.rename` / `agent.profile.update`
/// and written in the shared tail once the domain `audit_log_id` exists (#7681).
struct PendingTeamOwnerNotice {
    agent_member_id: Uuid,
    target: OwnerNotificationTarget,
    changes: Vec<TeamProfileChangedItem>,
}

/// An executor either ran, or refused **before its first write**.
enum Execution {
    Ran(Executed),
    Refused(Decision),
}

/// Announce a card the decision route just rewrote (#3771).
///
/// `patch_message_props_in_tx` and `patch_and_prune_message_props_in_tx` move
/// `message.props` and, by design, publish nothing. The decision's own
/// `approval.decided` envelope was meant to carry the news, but the web
/// timeline renders the `approval_request` card from the **message** it holds
/// and does not read that envelope, so every viewer kept `status: pending`
/// until a reload and the 승인/거부 buttons came back on a card that had been
/// decided (measured on prod, 2026-10-13: the second click got 「이미 승인으로
/// 기록되어 있었어요」).
///
/// This publishes the existing `message.edited` frame — the whole row, props
/// included, at the message's own `seq` — which every client already applies in
/// place (`momo_messaging::emit_message_edited_in_tx`, the same door the login
/// handoff card uses). It stamps no `edited_at`, so no 「수정됨」 appears.
async fn announce_card_edit(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    message_refs_enabled: bool,
) -> Result<(), momo_db::DbError> {
    emit_message_edited_in_tx(
        conn,
        workspace_id,
        message_id,
        EditedFrameRefs::IncludeIfEnabled(message_refs_enabled),
    )
    .await?;
    Ok(())
}

/// Tell the agent that **proposed a workspace action** that a person has decided
/// it — one `agent_run` reference in its hosted inbox, in the decision's own
/// transaction (ADR-0186 증보 v5 U-f, #4702).
///
/// ## Why this exists
///
/// The terminal card is updated through the messaging spine,
/// which projects nothing into an inbox, and its author is the proposing agent —
/// which the inbox would skip anyway. So the outcome of every proposal was visible
/// only to an agent that happened to wake up and re-read the conversation, and
/// nothing woke it. The reference is that signal (the doorbell rings on any inbox
/// growth, ADR-0171). A proposal a person asked for gets it exactly as a proposal
/// nobody asked for does.
///
/// ## Who gets one — and who does not
///
/// Only the proposer's **own** live hosted connection, and only when the run's
/// channel is one that connection covers (`append_run_reference_in_tx`'s own
/// authority predicate is the judge; nothing is added here). A managed agent has no
/// hosted connection and gets nothing — no regression for them. Another hosted
/// agent in the same room gets nothing: the target is explicit, never a fan-out.
/// A replay writes nothing new (the writer is idempotent per run and connection).
///
/// ## Where it sits — before the outcome line
///
/// Every caller writes this **before** its `channel_seq` bump. The reference takes
/// the connection first (the hosted canon's lock order: connection → … →
/// counter), and several executors already hold that row `FOR UPDATE`
/// (`channel.create`, `hosted.channels.grant`) before the outcome line; a decision
/// that locked the channel first and the connection second would deadlock against
/// one of those on a DM that carries two cards.
///
/// ## What it never does: expiry
///
/// Neither the sweep nor the late-tap arm calls this. The sweep runs as
/// `momo_notifier`, which holds no grant on `token` or on the inbox tables on
/// purpose (`bootstrap_runtime_roles.sql`: that role is BYPASSRLS and must not
/// read credentials), so an inbox write there would raise `permission denied` in
/// production, roll the workspace's whole sweep back, and leave every run
/// `awaiting_approval`. A lapse is also not something a person said — waking an
/// agent for it would invite a new proposal every deadline. Expiry is told on a
/// re-ask instead ([`momo_agent::approval::effective_status`]).
///
/// Only `workspace_action` approvals are told. Every other approval kind belongs to
/// a managed agent's own tool loop, which has its own resume job.
async fn wake_proposer_in_tx(
    conn: &mut PgConnection,
    approval: &LockedApproval,
) -> Result<(), momo_db::DbError> {
    if approval.action_type != ACTION_TYPE_WORKSPACE_ACTION {
        return Ok(());
    }
    let Some(connection_id) =
        active_hosted_connection_in_tx(conn, approval.workspace_id, approval.requested_by)
            .await
            .map_err(momo_db::DbError::from)?
    else {
        return Ok(());
    };
    momo_messaging::append_run_reference_in_tx(
        conn,
        approval.workspace_id,
        approval.requested_by,
        connection_id,
        approval.channel_id,
        approval.run_id,
    )
    .await?;
    Ok(())
}

/// The `role_required` refusal: the approval is **not consumed** (ADR-0186 D2) —
/// no ledger row, no status change, the run stays parked. What changes is the
/// card, so a person who tapped and was refused sees why on the surface they
/// tapped, and an admin scrolling past sees that somebody already tried.
async fn role_required_refusal(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    role: Option<RequiredRole>,
) -> DbRejectable<Decision> {
    if let Some(message_id) = approval.request_message_id {
        patch_message_props_in_tx(
            conn,
            input.workspace_id,
            message_id,
            &last_attempt_patch(ROLE_REQUIRED),
        )
        .await?;
        announce_card_edit(
            conn,
            input.workspace_id,
            message_id,
            input.message_refs_enabled,
        )
        .await?;
    }
    Ok(Ok(refusal(
        approval.id,
        input.member_id,
        ROLE_REQUIRED,
        match role {
            Some(RequiredRole::AgentEditor) => {
                "this workspace action must be approved by the target agent's owner or a workspace admin"
            }
            Some(RequiredRole::RequestingMember | RequiredRole::DmParticipant) => {
                "this workspace action must be approved by the member it changes"
            }
            Some(RequiredRole::ExpressionAdder) => {
                "this workspace action must be approved by a member who may add expressions (the person shown, if a face is)"
            }
            // The one card whose gate is not its action's (ADR-0243 D3).
            Some(RequiredRole::Admin)
                if input.approve && momo_agent::proposes_admin_invite(&approval.payload) =>
            {
                "this workspace action must be approved by a workspace owner"
            }
            Some(RequiredRole::Admin | RequiredRole::WorkspaceOperator) | None => {
                "this workspace action must be approved by a workspace admin"
            }
        },
        StatusCode::FORBIDDEN,
        now,
    )))
}

/// 64 lowercase hex characters → the 32-byte digest, or `None`.
fn decode_pin_hex(text: &str) -> Option<Vec<u8>> {
    if text.len() != 64 {
        return None;
    }
    (0..64)
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}

/// ADR-0198 증보 3 D8 (#6581): the agent's classification is still pending, so the
/// approval may not widen its outbound connection. Nothing was written yet; the card keeps
/// the reason (`last_attempt`) and the decision is a 409 with the closed code.
async fn classification_pending_refusal(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
) -> Result<Decision, momo_db::DbError> {
    if let Some(message_id) = approval.request_message_id {
        patch_message_props_in_tx(
            conn,
            input.workspace_id,
            message_id,
            &last_attempt_patch(momo_agent::CODE_CLASSIFICATION_PENDING),
        )
        .await?;
        announce_card_edit(
            conn,
            input.workspace_id,
            message_id,
            input.message_refs_enabled,
        )
        .await?;
    }
    Ok(refusal(
        approval.id,
        input.member_id,
        momo_agent::CODE_CLASSIFICATION_PENDING,
        "agent classification is pending; resolve classification before widening the connection channel range",
        StatusCode::CONFLICT,
        now,
    ))
}

fn args_invalid_refusal(
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
) -> Decision {
    refusal(
        approval.id,
        input.member_id,
        "action_args_invalid",
        "this proposal's arguments are no longer valid",
        StatusCode::CONFLICT,
        now,
    )
}

/// ADR-0241 D6 (#8175): the one word of a DM that takes nothing new, on a card. Nothing was written: the card stays.
fn dm_unavailable_answer(
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
) -> Decision {
    refusal(
        approval.id,
        input.member_id,
        momo_messaging::DM_UNAVAILABLE_CODE,
        momo_messaging::DM_UNAVAILABLE_MESSAGE,
        StatusCode::CONFLICT,
        now,
    )
}

/// A connection mismatch is audited even when coverage or a stale target makes
/// argument resolution fail before the ordinary pins comparison. Call only after
/// the existing decider gate, so the refusal reveals nothing to an ineligible
/// decider. Unasked cards keep their existing decision/audit path.
async fn args_invalid_refusal_in_tx(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
) -> Result<Decision, momo_db::DbError> {
    if momo_agent::initiative::is_unasked_card(approval) {
        return Ok(args_invalid_refusal(approval, input, now));
    }
    let HostedActionConnection::Standing(connection) =
        hosted_action_connection_in_tx(conn, input.workspace_id, approval.requested_by).await?
    else {
        return Ok(args_invalid_refusal(approval, input, now));
    };
    if approval.payload.pointer("/action/pins/hostedConnection") != Some(&json!(connection)) {
        audit_refused_in_tx(conn, approval, input, "hosted_connection_changed").await?;
    }
    Ok(args_invalid_refusal(approval, input, now))
}

/// Why a card that no longer stands was not run.
async fn audit_refused_in_tx(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    reason: &'static str,
) -> Result<(), momo_db::DbError> {
    write_audit(
        conn,
        &AuditEntry::new(input.workspace_id, "action.refused")
            .by(input.member_id)
            .about(approval.requested_by)
            .target("approval", approval.id)
            .via_token(input.via_token_id)
            .run(approval.run_id)
            .with_schema(
                "momo.action.refused.v1",
                stamp_via(
                    input.credential_via,
                    json!({
                        "action_id": approval.payload.pointer("/action/id"),
                        "approval_id": approval.id.to_string(),
                        "reason": reason,
                    }),
                ),
            ),
    )
    .await?;
    Ok(())
}

/// Approve a `workspace_action`: run it here, now, as the person who said yes.
async fn execute_workspace_action(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
) -> DbRejectable<Decision> {
    // ---- 1. the gate is the existing surface's own -------------------------
    //
    // Each arm CALLS the function the REST route applies (`require_admin`,
    // `require_profile_editor_in_tx`) rather than
    // copying it: ADR-0186 D2 says the judgement is 「기존 … 와 같은 판정」, and
    // two implementations of one rule drift the day either is widened.
    //
    // The `match` is exhaustive on purpose: the registry publishes a
    // `required_role` per action, and calling `require_admin` unconditionally
    // would make a second action with a different gate silently admin-gated.
    // Adding a `RequiredRole` variant fails to compile in
    // `momo_agent::decider::gate_plan`, which is where the decision about its
    // gate belongs — and, because that is also what the push judgment reads
    // (`decider_gate`, ADR-0204 D7), the new gate reaches the notification
    // audience in the same change instead of drifting from it.
    let required_role = action_required_role(&approval.payload);
    let subject_free_gate = match decider_gate(&approval.action_type, &approval.payload, true) {
        // A workspace action always takes a role; `decider_gate` only answers
        // "no role" for approvals that are not workspace actions, and this
        // function is reached for nothing else. If that ever stops being true the
        // gate must not quietly vanish: roll the decision back instead of waving
        // it through.
        GatePlan::ChannelMember => {
            return Err(protocol_error(
                "workspace action reached the executor with no role gate",
            ));
        }
        // Judged against the target agent, which step 2 resolves.
        GatePlan::TargetAgent => None,
        // Judged against the person the run was raised by, which step 2 resolves too.
        GatePlan::RequestingMember => None,
        // Judged against the card's face, which step 2 derives from the stored drafts.
        GatePlan::ExpressionAdder => None,
        // The workspace's active owners and admins, the same set as `Admin`: a platform
        // operator session is no standing here (ADR-0186 증보 2026-10-11 고침, ADR-0229 D1-1).
        GatePlan::Operator => Some(require_admin(conn, input.workspace_id, input.member_id).await?),
        GatePlan::Admin => Some(require_admin(conn, input.workspace_id, input.member_id).await?),
        // An invite that brings an admin in: the approver is its maker (ADR-0243 D3).
        GatePlan::Owner => Some(require_owner(conn, input.workspace_id, input.member_id).await?),
    };
    if subject_free_gate.is_some_and(|gate| gate.is_err()) {
        return role_required_refusal(conn, approval, input, now, required_role).await;
    }

    // ---- 2. what was proposed, re-proved -----------------------------------
    let Some(action_id) = approval
        .payload
        .get("action")
        .and_then(|action| action.get("id"))
        .and_then(Value::as_str)
    else {
        // A `workspace_action` row with no action id cannot have come from
        // `oort_action_propose`. Rolling back is the only safe answer: the
        // alternative is guessing which action a person consented to.
        return Err(protocol_error("workspace action approval names no action"));
    };
    let Some(action) = action_by_id(action_id) else {
        // The registry no longer publishes this id — a card outlived the action
        // it proposed. The approval stays pending rather than executing
        // something whose contract this build does not carry.
        return Ok(Ok(refusal(
            approval.id,
            input.member_id,
            "action_unavailable",
            "this workspace action is no longer offered by this server",
            StatusCode::CONFLICT,
            now,
        )));
    };

    // `deliverSecretToAgent` was already judged against this very action by the
    // early guard in `decide_in_tx` (`deliver_flag_refused`), which runs before the
    // expiry arm; a second copy here could never disagree with it, so there is
    // none.
    //
    // **Where this decision's one-time value goes** (ADR-0201 증보 v3 B4-2) is decided by the
    // door — the stored approval's `via_ai.source`, which the server wrote and the agent and the
    // decision request cannot — and is read ONCE, here. The invite executor, the claim grant and the
    // result rows below all take this value; none of them looks at the door again.
    let route = secret_route(
        action,
        raised_by_team_ai(&approval.payload),
        input.deliver_secret_to_agent,
    );

    // The stored `args` are re-run through the **same** resolver the proposal
    // passed (`routes::actions::resolve_stored_action_in_tx`), for the reason ADR-0186
    // D2 gives: 「저장값을 신뢰하지 않는다」. The card may be an hour old, the
    // ceilings may have narrowed, a channel name may have been taken or an agent
    // may have left a room since, and the row is writable by anything that can
    // write `approval.payload`. Re-proving is the difference between "a person
    // approved these values" and "a person approved a row".
    let now_ms = now.timestamp_millis();
    // A card nobody asked for was drawn for **its reader's** eyes (ADR-0186 증보 v5 U-b-4 6): the
    // channel or message it quotes had to be one the reader could already read, and a
    // `channel.create` had to be private. The same rules are judged again here, for the member who
    // is deciding it — who must be able to read what the card quotes, and, for a pin, to pin it.
    //
    // Which rules apply is decided by **either** marker: the payload's `origin` and the run's
    // `input.hold` (written by the server alone, and the run is born with it). A row whose `origin`
    // was dropped is still an unasked card while its run says so — and an unasked card can only ever
    // name an initiative action, so a tampered `action.id` is refused rather than judged by the
    // looser rules of a card a person asked for (security review of #4704, M2).
    let initiated = momo_agent::initiative::is_unasked_card(approval);
    if initiated && !action.initiative {
        return Ok(Ok(
            args_invalid_refusal_in_tx(conn, approval, input, now).await?
        ));
    }
    // **The decision proves the door again** (ADR-0186 증보 v5 U-d 「재증명」): a card may be a day
    // old, and everything that let an agent raise it can have changed since. The switch is on, the
    // connection it was raised through still stands (that connection, active and proved, its
    // credential not revoked — a credential that merely lapsed is routine, an OAuth access token
    // lives thirty minutes and the card a day), the human's approval of it still names
    // `workspace:initiate`, the agent is active and not paused, the person deciding is the agent's
    // **current** owner and the one who confirmed that connection, and (above) the action is still on
    // the list. One `action_args_invalid` for any of them (409, the approval is **not** consumed): a
    // card that no longer stands is not a card to run, and a rejection never comes through here, so a
    // person can always say no.
    //
    // What comes back is the connection the card stands on. It is what the resolver below reads
    // coverage from and what `channel.create` widens — the row that was just proved, and not
    // whichever connection happens to hold a fresh credential at this instant (security review of
    // #4704 PR B, round 2, H1).
    let card_connection = if initiated {
        match crate::routes::agent_initiative::card_still_stands_in_tx(
            conn,
            input.workspace_id,
            approval.requested_by,
            &approval.payload,
            input.member_id,
        )
        .await?
        {
            Some(connection) => Some(connection),
            None => {
                return Ok(Ok(
                    args_invalid_refusal_in_tx(conn, approval, input, now).await?
                ))
            }
        }
    } else {
        None
    };
    // ADR-0219 D8-2 (#8175): approving an in-place card sends one person's call out of this server,
    // so whether that person is a guest is asked now. The card is not consumed, as above.
    if momo_agent::in_place_grant::is_in_place_grant(&approval.payload)
        && crate::routes::agent_mentions::granted_caller_is_guest_in_tx(
            conn,
            input.workspace_id,
            approval.run_id,
        )
        .await?
    {
        let reason = crate::routes::agent_mentions::SKIP_GUEST_NOT_ALLOWED;
        audit_refused_in_tx(conn, approval, input, reason).await?;
        return Ok(Ok(args_invalid_refusal(approval, input, now)));
    }
    let resolution = if let Some(card_connection) = card_connection {
        resolve_stored_initiative_action_in_tx(
            conn,
            input.workspace_id,
            approval.requested_by,
            input.member_id,
            Some(approval.run_id),
            action,
            proposed_args(&approval.payload),
            now_ms,
            approval.id,
            card_connection,
        )
        .await?
    } else {
        resolve_stored_action_in_tx(
            conn,
            input.workspace_id,
            approval.requested_by,
            Some(approval.run_id),
            action,
            proposed_args(&approval.payload),
            now_ms,
            approval.id,
        )
        .await?
    };
    let resolved = match resolution {
        Ok(resolved) => resolved,
        Err(error) if error.message == crate::routes::actions::AVATAR_UNRESOLVED => {
            // The avatar check runs **after** the target resolved, so the target is
            // known — it is in the pins — and the decider can be judged against it:
            // the owner or an admin is told the picture is no longer what the card
            // showed (`action_args_invalid`); anyone else gets the generic
            // `role_required`, which teaches them nothing.
            let pinned_target = approval
                .payload
                .get("action")
                .and_then(|action| action.get("pins"))
                .and_then(|pins| pins.get("target"))
                .and_then(Value::as_str)
                .and_then(|id| Uuid::parse_str(id).ok());
            // A picture that is no longer what a `member.avatar.set` card showed is told
            // to the person it was drawn for, and to nobody else.
            if required_role == Some(RequiredRole::RequestingMember) {
                if pinned_target == Some(input.member_id) {
                    return Ok(Ok(
                        args_invalid_refusal_in_tx(conn, approval, input, now).await?
                    ));
                }
                return role_required_refusal(conn, approval, input, now, required_role).await;
            }
            if let Some(target) = pinned_target {
                if require_profile_editor_in_tx(conn, input.workspace_id, target, input.member_id)
                    .await?
                    .is_ok()
                {
                    return Ok(Ok(
                        args_invalid_refusal_in_tx(conn, approval, input, now).await?
                    ));
                }
            }
            return role_required_refusal(conn, approval, input, now, required_role).await;
        }
        Err(_) => {
            // An unresolvable *target* must not teach a non-eligible decider
            // anything about the workspace. For the subject-judged role the gate
            // has not run, so a decider who is not at least an admin gets the
            // generic `role_required` — only an authorised decider sees that the
            // card went stale.
            if required_role == Some(RequiredRole::AgentEditor) {
                // #6651: a `Personal` target is decided by its owner alone, so only
                // that owner (admin or not) learns the card went stale; a non-owner
                // admin is refused like anyone else. Team and Pending targets keep
                // the pre-#6651 rule (Acceptance #8): only an admin sees the stale
                // answer, and every non-admin — the target's owner included — gets
                // the generic `role_required`.
                let mut personal_target = false;
                if let Some(target_agent) = momo_agent::pinned_target_agent(&approval.payload) {
                    if let Some(subject) = momo_agent::load_agent_subject_any_status_in_tx(
                        conn,
                        input.workspace_id,
                        target_agent,
                    )
                    .await?
                    {
                        if subject.is_personal() {
                            let qual = momo_agent::member_qualification_in_tx(
                                conn,
                                input.workspace_id,
                                input.member_id,
                            )
                            .await?;
                            if !momo_agent::agent_editor_authorizes(&subject, input.member_id, qual)
                            {
                                return role_required_refusal(
                                    conn,
                                    approval,
                                    input,
                                    now,
                                    required_role,
                                )
                                .await;
                            }
                            personal_target = true;
                        }
                    }
                }
                if require_admin(conn, input.workspace_id, input.member_id)
                    .await?
                    .is_err()
                {
                    // A non-admin personal owner still has to be the target's live
                    // editor (active, non-deleted agent) to learn the card went stale.
                    let is_personal_owner = match momo_agent::pinned_target_agent(&approval.payload)
                    {
                        Some(target_agent) if personal_target => {
                            momo_agent::agent_editor_allows_in_tx(
                                conn,
                                input.workspace_id,
                                target_agent,
                                input.member_id,
                            )
                            .await?
                        }
                        _ => false,
                    };
                    if !is_personal_owner {
                        return role_required_refusal(conn, approval, input, now, required_role)
                            .await;
                    }
                }
            }
            // The same for the person-judged role: only the person the card was drawn for
            // may learn that it went stale (an admin may not — an admin is not who decides).
            if required_role == Some(RequiredRole::RequestingMember)
                && pinned_target_member(&approval.payload) != Some(input.member_id)
            {
                return role_required_refusal(conn, approval, input, now, required_role).await;
            }
            return Ok(Ok(
                args_invalid_refusal_in_tx(conn, approval, input, now).await?
            ));
        }
    };

    if required_role == Some(RequiredRole::AgentEditor) {
        // Fail closed: an `AgentEditor` action whose resolver named no agent has
        // nobody to judge the decider against.
        let GateSubject::Agent(agent_member_id) = resolved.subject else {
            return Err(protocol_error(
                "agent_editor action resolved without a target agent",
            ));
        };
        match require_profile_editor_in_tx(
            conn,
            input.workspace_id,
            agent_member_id,
            input.member_id,
        )
        .await?
        {
            Ok(()) => {}
            // The target vanished between resolution and the gate (the same
            // transaction, but the row is unlocked here): the proposal is stale.
            //
            // But only an admin may be told so: `require_profile_editor_in_tx`
            // answers 404 before it looks at the decider's authority, so for
            // anyone else a 404-vs-403 difference would be an oracle for whether
            // that member id is a live agent. They get `role_required` either way.
            Err(error) if error.status == StatusCode::NOT_FOUND => {
                if require_admin(conn, input.workspace_id, input.member_id)
                    .await?
                    .is_err()
                {
                    return role_required_refusal(conn, approval, input, now, required_role).await;
                }
                return Ok(Ok(
                    args_invalid_refusal_in_tx(conn, approval, input, now).await?
                ));
            }
            Err(_) => {
                return role_required_refusal(conn, approval, input, now, required_role).await;
            }
        }
    }

    if required_role == Some(RequiredRole::RequestingMember) {
        // Fail closed: a `requesting_member` action whose resolver named no person has
        // nobody to judge the decider against.
        let GateSubject::Member(person) = resolved.subject else {
            return Err(protocol_error(
                "requesting_member action resolved without a person",
            ));
        };
        // **Only the person the picture is for.** Not an admin, not the agent's owner:
        // `person` is the human the server derived from the run, so this one comparison
        // is the whole of "you may only change your own face".
        if person != input.member_id {
            return role_required_refusal(conn, approval, input, now, required_role).await;
        }
    }

    if required_role == Some(RequiredRole::ExpressionAdder) {
        // **`expression_adder` (ADR-0186 v8 X8-3)**: the face comes from the drafts the card
        // stands on (the resolver read it from the database), never from the payload, and the
        // person is judged by the ONE predicate the push audience and the preview also ask
        // (`adder_allows_in_tx`) against the policy as it is now. No admin or owner proxy.
        // The set card (ADR-0218 증보 6 §12, #5460 S1b) names its face the same way; its executor is S2's.
        let (ActionArgs::ExpressionCreate { subject, .. }
        | ActionArgs::ExpressionSetCreate(crate::routes::actions::ExpressionSetSpec {
            subject,
            ..
        })) = &resolved.validated.args
        else {
            return Err(protocol_error(
                "expression_adder action resolved without its candidates",
            ));
        };
        if !momo_expressions::store::adder_allows_in_tx(
            conn,
            input.workspace_id,
            input.member_id,
            *subject,
        )
        .await
        .map_err(expression_db_error)?
        {
            return role_required_refusal(conn, approval, input, now, required_role).await;
        }
    }

    // ---- 2b. the team AI's role bundles, judged again (ADR-0201 증보 v3 B13-I5, B4-3) --------
    //
    // After the subject gates above on purpose: a decider who is not eligible has been turned
    // away before this, so the answer below is never an oracle for a switch they may not read.
    if let Some(refused) =
        team_ai_card_gate_in_tx(conn, approval, input, action, &resolved.validated.args, now)
            .await?
    {
        return Ok(Ok(refused));
    }

    // The ids this card was drawn from must be the ids the names resolve to now.
    // (After the subject gate above, so a decider who is not eligible learns
    // nothing about whether the target moved.)
    let stored_pins = approval
        .payload
        .get("action")
        .and_then(|action| action.get("pins"))
        .unwrap_or(&Value::Null);
    if stored_pins != &resolved.pins {
        return Ok(Ok(
            args_invalid_refusal_in_tx(conn, approval, input, now).await?
        ));
    }

    // ---- 3. the action's own executor --------------------------------------
    let mut pending_team_owner_notice: Option<PendingTeamOwnerNotice> = None;
    let mut executed = match &resolved.validated.args {
        ActionArgs::WorkspaceSettingsUpdate {
            welcome_prompt,
            role_labels,
            before,
        } => {
            match execute_workspace_settings_update(
                conn,
                approval,
                input,
                now,
                welcome_prompt,
                role_labels,
                before,
            )
            .await?
            {
                Execution::Ran(executed) => executed,
                Execution::Refused(decision) => return Ok(Ok(decision)),
            }
        }
        ActionArgs::WorkspaceUnfurlUpdate { enabled, before } => {
            execute_workspace_unfurl_update(conn, approval, input, *enabled, *before).await?
        }
        ActionArgs::WorkspaceMemoryUpdate { enabled, paused } => {
            execute_workspace_memory_update(conn, approval, input, *enabled, *paused).await?
        }
        ActionArgs::WorkspaceWorkTierUpdate {
            mode, auto_target, ..
        } => {
            match execute_workspace_work_tier_update(
                conn,
                approval,
                input,
                now,
                mode,
                auto_target.as_deref(),
            )
            .await?
            {
                Execution::Ran(executed) => executed,
                Execution::Refused(decision) => return Ok(Ok(decision)),
            }
        }
        ActionArgs::HostedChannelsGrant {
            connection: Some(connection),
            channels,
            ..
        } => {
            match execute_hosted_channels_grant(conn, approval, input, now, connection, channels)
                .await?
            {
                Execution::Ran(executed) => executed,
                Execution::Refused(decision) => return Ok(Ok(decision)),
            }
        }
        ActionArgs::HostedChannelsGrant {
            connection: None, ..
        } => {
            return Err(protocol_error(
                "hosted.channels.grant resolved without a connection",
            ));
        }
        ActionArgs::AgentRename {
            display_name,
            target: Some(target),
            ..
        } => match execute_agent_rename(conn, approval, input, now, display_name, target).await? {
            (Execution::Ran(executed), notice) => {
                pending_team_owner_notice = notice;
                executed
            }
            (Execution::Refused(decision), _) => return Ok(Ok(decision)),
        },
        ActionArgs::AgentRename { target: None, .. } => {
            return Err(protocol_error("agent.rename resolved without a target"));
        }
        ActionArgs::AgentProfileUpdate {
            display_name,
            tagline,
            role_label,
            status,
            avatar,
            target: Some(target),
            before: Some(before),
            ..
        } => match execute_agent_profile_update(
            conn,
            approval,
            input,
            now,
            AgentProfileChange {
                display_name,
                tagline,
                role_label,
                status,
                avatar,
            },
            target,
            before,
        )
        .await?
        {
            (Execution::Ran(executed), notice) => {
                pending_team_owner_notice = notice;
                executed
            }
            (Execution::Refused(decision), _) => return Ok(Ok(decision)),
        },
        ActionArgs::AgentProfileUpdate { .. } => {
            return Err(protocol_error(
                "agent.profile.update resolved without a target",
            ));
        }
        ActionArgs::AgentInvite {
            platform,
            display_name,
            handle,
        } => match execute_agent_invite(conn, approval, input, now, platform, display_name, handle)
            .await?
        {
            Execution::Ran(executed) => executed,
            Execution::Refused(decision) => return Ok(Ok(decision)),
        },
        ActionArgs::ChannelMemberAdd {
            channel: Some(channel),
            members,
            already_in,
            ..
        } => {
            match execute_channel_member_add(conn, approval, input, channel, members, already_in)
                .await?
            {
                Execution::Ran(executed) => executed,
                Execution::Refused(decision) => return Ok(Ok(decision)),
            }
        }
        // The resolver always fills `channel`; an action that reached the executor
        // without one has nothing to act on, and rolling back is the safe answer.
        ActionArgs::ChannelMemberAdd { channel: None, .. } => {
            return Err(protocol_error(
                "channel.member.add resolved without a channel",
            ));
        }
        ActionArgs::MessagePin {
            change,
            target: Some(message),
            ..
        } => match execute_message_pin(conn, approval, input, now, *change, message).await? {
            Execution::Ran(executed) => executed,
            Execution::Refused(decision) => return Ok(Ok(decision)),
        },
        // The resolver always fills the message; a pin with nothing named has nothing to
        // pin, and rolling back is the safe answer.
        ActionArgs::MessagePin { target: None, .. } => {
            return Err(protocol_error("message pin resolved without a message"));
        }
        ActionArgs::ChannelCreate {
            name,
            kind,
            topic,
            add_proposer,
            members,
            ..
        } => {
            match execute_channel_create(
                conn,
                approval,
                input,
                now,
                name,
                kind,
                topic.as_deref(),
                *add_proposer,
                members,
                card_connection,
            )
            .await?
            {
                Execution::Ran(executed) => executed,
                Execution::Refused(decision) => return Ok(Ok(decision)),
            }
        }
        ActionArgs::InviteCreate {
            role,
            max_uses,
            expires_in_days,
        } => {
            match execute_invite_create(
                conn,
                approval,
                input,
                now,
                route,
                role,
                *max_uses,
                *expires_in_days,
            )
            .await?
            {
                Execution::Ran(executed) => executed,
                Execution::Refused(decision) => return Ok(Ok(decision)),
            }
        }
        ActionArgs::MemberDisplayNameSet {
            display_name,
            target: Some(person),
        } => {
            if person.id != input.member_id {
                return Err(protocol_error(
                    "member.display_name.set reached another person",
                ));
            }
            let Some(applied) = momo_messaging::rename_own_display_name_in_tx(
                conn,
                input.workspace_id,
                input.member_id,
                display_name,
            )
            .await?
            else {
                return Ok(Ok(
                    args_invalid_refusal_in_tx(conn, approval, input, now).await?
                ));
            };
            Executed {
                audits: vec![AuditEntry::new(input.workspace_id, "member.renamed")
                    .by(input.member_id).about(input.member_id).target("member", input.member_id)
                    .via_token(input.via_token_id).run(approval.run_id)
                    .with_schema("momo.member.renamed.v1", json!({
                        "old": applied.previous_display_name, "new": applied.member.display_name,
                        "via_agent": approval.requested_by.to_string(), "approval_id": approval.id.to_string(),
                    }))],
                ref_type: REF_TYPE_MEMBER, ref_id: input.member_id,
                result_body: "내 이름을 바꿨어요".to_string(),
                result_rows: vec![
                    momo_agent::actions::action_row("바꾸기 전", &person.display_name),
                    momo_agent::actions::action_row("바꾼 뒤", display_name),
                ],
                secret_once: None, next: None, expression: None,
            }
        }
        ActionArgs::MemberDisplayNameSet { target: None, .. } => {
            return Err(protocol_error(
                "member.display_name.set resolved without a person",
            ));
        }
        ActionArgs::MemberAvatarSet {
            avatar,
            target: Some(person),
        } => match execute_member_avatar_set(conn, approval, input, now, avatar, person).await? {
            Execution::Ran(executed) => executed,
            Execution::Refused(decision) => return Ok(Ok(decision)),
        },
        ActionArgs::MemberAvatarSet { target: None, .. } => {
            return Err(protocol_error(
                "member.avatar.set resolved without a person",
            ));
        }
        ActionArgs::ExpressionCreate {
            drafts, subject, ..
        } => match execute_expression_create(conn, approval, input, now, drafts, *subject).await? {
            Execution::Ran(executed) => executed,
            Execution::Refused(decision) => return Ok(Ok(decision)),
        },
        ActionArgs::PluginInstall {
            plugin_id,
            plugin: Some(plugin),
        } => match execute_plugin_install(conn, approval, input, now, plugin_id, plugin).await? {
            Execution::Ran(executed) => executed,
            Execution::Refused(decision) => return Ok(Ok(decision)),
        },
        // The resolver always fills `plugin`; an install that reached the executor
        // without one has no manifest the approver was shown, and rolling back is
        // the safe answer.
        ActionArgs::PluginInstall { plugin: None, .. } => {
            return Err(protocol_error("plugin.install resolved without a plugin"));
        }
        ActionArgs::TeamAiRolesSet {
            bundle,
            enabled,
            before: Some(before),
        } => match execute_team_ai_roles_set(conn, approval, input, now, bundle, *enabled, *before)
            .await?
        {
            Execution::Ran(executed) => executed,
            Execution::Refused(decision) => return Ok(Ok(decision)),
        },
        // The resolver always fills `before`; a switch card that reached the executor without
        // the state the approver was shown has nothing to compare, and rolling back is the safe answer.
        ActionArgs::TeamAiRolesSet { before: None, .. } => {
            return Err(protocol_error(
                "team_ai.roles.set resolved without the switch it showed",
            ));
        }
        // ADR-0218 증보 6 §12 L6 (#5461 S2): the set card registers the pictures the person kept,
        // item by item, in this one transaction.
        ActionArgs::ExpressionSetCreate(spec) => {
            match execute_expression_set_create(conn, approval, input, now, spec).await? {
                Execution::Ran(executed) => executed,
                Execution::Refused(decision) => return Ok(Ok(decision)),
            }
        }
        // The plan card's executor is S5a's (the confirmation that lets making start). A decision
        // that reaches here rolls back and writes nothing — nothing raises that card before S5a
        // lands (the proposal function is called by nothing). Fail closed rather than approve what
        // cannot run.
        ActionArgs::ExpressionSetPlan { .. } => {
            return Err(protocol_error(
                "the executor of an expression set plan card is not part of this build",
            ));
        }
    };

    // ---- 3b. who receives the one-time value (ADR-0186 증보 v3 V3-3a/V3-5) -----
    //
    // `Always` (the invite link) and `OptIn` with the approver's box checked hand
    // the value to the **proposing agent** through the one-time claim call instead
    // of to the approver: the response carries no `secretOnce`, the executor's
    // minted value is dropped unseen (the claim mints a fresh one — nothing about
    // it is stored), and `payload.secretClaim` records only the permission, its
    // deadline and the ids the claim will act on. The card row says which way it
    // went, so what the approver read is what ran.
    //
    // The team AI door (B4-2) has no claim: its `invite.create` link was written into the
    // conversation by the executor (`SecretRoute::Conversation`; where nothing new is taken there
    // it stays in `secret_once`, for the approver alone) and its `agent.invite` code
    // stays with the approver (`SecretRoute::Approver`), so neither grants a `secretClaim`.
    let deliver_to_agent = route == SecretRoute::ProposerClaim;
    if deliver_to_agent && executed.secret_once.is_some() {
        executed.secret_once = None;
        let kind = if action.id == momo_agent::actions::ACTION_AGENT_INVITE {
            momo_agent::actions::SECRET_CLAIM_KIND_PAIRING
        } else {
            momo_agent::actions::SECRET_CLAIM_KIND_INVITE
        };
        let mut grant = momo_agent::actions::secret_claim_grant(now.timestamp_millis());
        if let Some(object) = grant.as_object_mut() {
            object.insert("kind".into(), json!(kind));
            object.insert("refId".into(), json!(executed.ref_id.to_string()));
            object.insert("decidedBy".into(), json!(input.member_id.to_string()));
            // An absolute origin is already required for the link to exist at all
            // (`public_origin_unavailable`); the claim builds the same link from it.
            if let Some(origin) = input.public_origin {
                object.insert("origin".into(), json!(origin));
            }
        }
        momo_agent::grant_secret_claim_in_tx(conn, approval.id, &grant).await?;
    }
    // **Backstop where the value is born** (security review of #3927). A lock-screen
    // decision is refused up front for every action on the open list, so no value to
    // show once should exist here for it. This catches the class that list cannot:
    // a future action that mints a value for the APPROVER (`SecretDelivery::None`)
    // and was never put on it. The transaction rolls back — nothing is committed and
    // nothing is shown.
    if shows_a_value_to_the_lock_screen(input.credential_via, executed.secret_once.is_some()) {
        return Err(protocol_error(
            "a lock-screen decision must not produce a value shown once",
        ));
    }
    if action.id == momo_agent::actions::ACTION_AGENT_INVITE {
        let chosen = if deliver_to_agent {
            momo_agent::actions::PAIRING_DELIVERY_AGENT_TEXT
        } else {
            momo_agent::actions::PAIRING_DELIVERY_APPROVER_TEXT
        };
        for row in executed.result_rows.iter_mut() {
            if row.get("label") == Some(&json!("연결 코드")) {
                row["value"] = json!(chosen);
            }
        }
    }
    if action.id == momo_agent::actions::ACTION_INVITE_CREATE {
        let (label, text) = if route != SecretRoute::Conversation {
            ("초대 링크", momo_agent::actions::INVITE_DELIVERY_TEXT)
        } else if executed.secret_once.is_none() {
            ("링크 받는 곳", INVITE_CONVERSATION_RESULT_TEXT)
        } else {
            // ADR-0241 D6 (#8175): the conversation took no link, and it is in the approver's answer.
            (
                "초대 링크",
                momo_agent::actions::PAIRING_DELIVERY_APPROVER_TEXT,
            )
        };
        executed
            .result_rows
            .push(momo_agent::actions::action_row(label, text));
    }

    // ---- 4. the shared tail ------------------------------------------------
    //
    // ADR-0186 §5 names two audit rows per action: `action.approved` and the
    // domain one. This arm returns before the generic write block, so the
    // tool-call path's `approval.{status}` row is not written — an executed
    // action is recorded as what it did, once, rather than as a decision plus a
    // coincidence.
    let action_ref_value = action_ref(executed.ref_type, executed.ref_id);
    let mut last_domain_audit_id: Option<Uuid> = None;
    for entry in &executed.audits {
        // An unasked card's rows say so (`origin`); every other card's are written as they were.
        let stamped = AuditEntry {
            // B4-7: the helper's invite cards carry its provenance (tool names, counts, tokens,
            // milliseconds — no text) on the domain row too.
            detail: with_team_ai_audit_via(
                action.id,
                &approval.payload,
                momo_agent::initiative::decision_audit_detail(approval, entry.detail.clone()),
            ),
            ..entry.clone()
        };
        last_domain_audit_id = Some(write_audit(conn, &stamped).await?);
    }
    if let (Some(notice), Some(audit_log_id)) = (&pending_team_owner_notice, last_domain_audit_id) {
        record_team_profile_owner_notification_in_tx(
            conn,
            input.workspace_id,
            notice.agent_member_id,
            input.member_id,
            audit_log_id,
            &notice.target,
            &notice.changes,
        )
        .await?;
    }
    write_audit(
        conn,
        &AuditEntry::new(input.workspace_id, AUDIT_ACTION_APPROVED)
            .by(input.member_id)
            // Actor and subject differ here and the difference is the point:
            // a person decided, an agent's proposal was decided about.
            .about(approval.requested_by)
            .target("approval", approval.id)
            .via_token(input.via_token_id)
            .run(approval.run_id)
            .with_schema(
                ACTION_APPROVED_AUDIT_SCHEMA,
                with_team_ai_audit_via(
                    action.id,
                    &approval.payload,
                    momo_agent::initiative::decision_audit_detail(
                        approval,
                        stamp_via(
                            input.credential_via,
                            json!({
                                "action_id": action.id,
                                "approval_id": approval.id.to_string(),
                                "proposed_by": approval.requested_by.to_string(),
                                "decided_by": input.member_id.to_string(),
                                "ref": action_ref_value,
                            }),
                        ),
                    ),
                ),
            ),
    )
    .await?;

    // ---- settle the approval ----------------------------------------------
    let event = decision_event_payload(
        approval,
        "approved",
        Some(input.member_id),
        now,
        input.reason,
    );
    let mut receipt = with_receipt_line(
        decision_receipt(
            approval.id,
            "approved",
            Some(input.member_id),
            now,
            input.reason,
        ),
        receipt_line(&approval.action_type, &approval.payload, LineKind::Approved),
    );
    // The **ref only** (ADR-0186 D2). This object is stored verbatim in
    // `approval_decision.receipt` and replayed to a retry, so anything put here
    // is a durable copy — and `secretOnce` is grafted on afterwards, outside the
    // transaction, by `decide`.
    if let Some(object) = receipt.as_object_mut() {
        let mut result = json!({"actionId": action.id, "ref": action_ref_value});
        // A set card's result is ids, names and counts: the receipt carries it (and a retry of the
        // same `client_decision_id` answers it again) as the card does (ADR-0218 §12 L5.5).
        if let (Some(ExpressionOutcome::Set(set)), Some(result)) =
            (&executed.expression, result.as_object_mut())
        {
            result.insert("expressionSet".into(), set.clone());
        }
        object.insert("result".into(), result);
    }

    if !mark_approval_decided_in_tx(
        conn,
        approval.id,
        "approved",
        input.member_id,
        now,
        input.reason,
    )
    .await?
    {
        return Err(protocol_error("approval is no longer pending"));
    }
    momo_outbox::enqueue_approval_resolved_in_tx(
        conn,
        input.workspace_id,
        approval.id,
        approval.channel_id,
        "approved",
        now,
        input
            .admission_state
            .is_some_and(|s| s.lifecycle_events_enabled)
            || momo_outbox::lifecycle_events_enabled_from_env(),
    )
    .await?;

    record_decision_in_tx(
        conn,
        input.workspace_id,
        approval.id,
        input.client_decision_id,
        input.member_id,
        input.approve,
        "approved",
        input.reason,
        &receipt,
    )
    .await?;

    // ---- ADR-0162 증보 5 G3 — an in-place channel grant releases ONE job -----
    //
    // The card was raised when a person called the agent here; the run has been
    // held on it with no job. Approving widens the grant (above) and then, in
    // this same transaction, re-queues the held run and writes the one job.
    // `requeue_run_from_approval_in_tx` is guarded on `awaiting_approval`, so a
    // replayed or concurrent decision — or a run a person stopped meanwhile —
    // gets `false`, and `false` rolls the whole decision back (grant included):
    // never a widened channel with no work behind it, never a second job.
    if momo_agent::in_place_grant::is_in_place_grant(&approval.payload) {
        if let Some(message_id) = approval.request_message_id {
            let outcome =
                approval_card_outcome(approval, "approved", Some(input.member_id), now, None);
            settle_approval_card_in_tx(
                conn,
                input.workspace_id,
                message_id,
                &outcome.patch,
                &outcome.body,
                false,
                EditedFrameRefs::IncludeIfEnabled(input.message_refs_enabled),
            )
            .await?;
        }
        let Some(run) =
            momo_agent::load_agent_run_in_tx(conn, input.workspace_id, approval.run_id).await?
        else {
            return Err(protocol_error(RUN_NOT_PARKED_SENTINEL));
        };
        if !requeue_run_from_approval_in_tx(conn, approval.run_id).await? {
            return Err(protocol_error(RUN_NOT_PARKED_SENTINEL));
        }
        // ADR-0200 증보 8 L3 (#6067): the run reads `queued` again — nobody holds it, the eye comes off.
        momo_messaging::status_reaction::on_run_released_in_tx(
            conn,
            approval.workspace_id,
            approval.run_id,
        )
        .await?;
        // The hold marker leaves with the hold: a released run that later parks
        // on an ordinary approval must count against the concurrency cap again.
        momo_agent::in_place_grant::clear_channel_grant_hold_in_tx(
            conn,
            input.workspace_id,
            approval.run_id,
        )
        .await?;
        if crate::routes::agent_mentions::enqueue_granted_mention_job_in_tx(
            conn,
            input.workspace_id,
            &run,
            executed.ref_id,
            input.context_max_messages,
        )
        .await?
        .is_none()
        {
            return Err(protocol_error(
                "in-place channel grant approved for an agent that can no longer take the job",
            ));
        }
        // 증보 22 WK6 ④ (#8092): the calls that waited for this card go out after it, each person's as one request.
        crate::routes::invited_requests::waiting_calls_go_on_in_tx(
            conn,
            input.workspace_id,
            approval.id,
            approval.channel_id,
            approval.requested_by,
            input.context_max_messages,
        )
        .await?;
        let frame =
            decision_frame_in_tx(conn, input.workspace_id, approval, "approved", &event, now)
                .await?;
        emit_outbox(
            &mut *conn,
            input.workspace_id,
            OutboxKind::Broadcast,
            "publish",
            &frame,
            Some(approval.channel_id),
        )
        .await
        .map_err(momo_db::DbError::from)?;
        // No outcome line and no terminal frame: the card patch above says
        // 승인됨, and the turn that starts now is the agent's to speak in.
        return Ok(Ok(Decision {
            receipt,
            status: StatusCode::OK,
            secret_once: executed.secret_once,
        }));
    }

    // ---- the proposer's inbox, BEFORE the outcome line (ADR-0186 증보 v5 U-f) ----
    //
    // After the in-place arm above on purpose: that card releases a job, which is
    // its own wake-up, and writes no outcome line — and the grant executor has just
    // covered its channel in this very transaction, so the early return above is the
    // only thing that keeps a second wake from being written for it. Before
    // `send_thread_notice_in_tx` below for the lock order `wake_proposer_in_tx` states.
    wake_proposer_in_tx(conn, approval).await?;

    // ADR-0186 v6 R-b: the existing card is the durable result. Wake the
    // proposer first, preserving connection -> card/counter lock order.
    if let Some(message_id) = approval.request_message_id {
        let mut result = action_result_props(&ActionResult {
            action_id: action.id,
            status: ACTION_RESULT_EXECUTED,
            approval_id: approval.id,
            decided_by: input.member_id,
            ref_type: executed.ref_type,
            ref_id: executed.ref_id,
            rows: executed.result_rows,
            secret_shown_once: executed.secret_once.is_some(),
            next: executed.next,
            expression: match &executed.expression {
                Some(ExpressionOutcome::One(one)) => Some(one.clone()),
                _ => None,
            },
            expression_set: match executed.expression {
                Some(ExpressionOutcome::Set(set)) => Some(set),
                _ => None,
            },
        });
        // ADR-0241 D8 (#8175): 결과의 줄은 제안한 말을 되풀이해요. 요청 카드처럼 가려요.
        let result = momo_messaging::masked_card_in_tx(
            conn,
            input.workspace_id,
            result["momo.action_result"].take(),
        )
        .await?;
        let outcome = approval_card_outcome(
            approval,
            "approved",
            Some(input.member_id),
            now,
            Some((result, executed.result_body)),
        );
        settle_approval_card_in_tx(
            conn,
            input.workspace_id,
            message_id,
            &outcome.patch,
            &outcome.body,
            outcome.notify_requester,
            EditedFrameRefs::IncludeIfEnabled(input.message_refs_enabled),
        )
        .await?;
    }

    // ---- the run ends here, succeeded, with no job behind it ---------------
    if !succeed_parked_run_in_tx(
        conn,
        approval.run_id,
        &json!({"actionId": action.id, "ref": action_ref_value}),
    )
    .await?
    {
        // The guard lost: this run is no longer parked (a human stop, or an
        // expiry that raced us). Unlike `approve_run`'s identical-looking check
        // this cannot be swallowed — the action has already executed in this
        // transaction, and `Err` is the only channel that rolls it back.
        return Err(protocol_error(RUN_NOT_PARKED_SENTINEL));
    }
    // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx.
    momo_messaging::status_reaction::on_run_terminal_in_tx(
        conn,
        approval.workspace_id,
        approval.run_id,
    )
    .await?;
    emit_terminal_agent_status(
        conn,
        input.workspace_id,
        approval.channel_id,
        approval.requested_by,
        approval.run_id,
        RunStatus::Succeeded,
    )
    .await?;

    let frame =
        decision_frame_in_tx(conn, input.workspace_id, approval, "approved", &event, now).await?;
    emit_outbox(
        &mut *conn,
        input.workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &frame,
        Some(approval.channel_id),
    )
    .await
    .map_err(momo_db::DbError::from)?;

    Ok(Ok(Decision {
        receipt,
        status: StatusCode::OK,
        secret_once: executed.secret_once,
    }))
}

/// `channel.create` (증보 V3): one transaction, three effects — the channel (the
/// **approver** is `created_by` and owner), the proposing agent's membership, and
/// that channel in the agent's hosted connection's approved set. All or nothing;
/// the card's 「이 에이전트도 참여」 row is the thing the approver read.
#[allow(clippy::too_many_arguments)]
async fn execute_channel_create(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    name: &str,
    kind: &'static str,
    topic: Option<&str>,
    add_proposer: bool,
    members: &[ResolvedMember],
    card_connection: Option<Uuid>,
) -> Result<Execution, momo_db::DbError> {
    // The connection is the FIRST lock of the hosted canon, so it is taken before
    // the channel and membership rows this transaction is about to write.
    //
    // A card an agent raised unasked names its own connection — the one it was raised through, which
    // the decision proved to stand a moment ago — and that very row is locked and later widened,
    // whether or not the agent holds a fresh credential at the instant a person taps. The generic
    // read finds the connection *through the credential's expiry*; for a card that waited a day it
    // finds nothing, and the agent would be seated in a room its connection does not cover with the
    // grant and its audit row skipped (security review of #4704 PR B, round 2, H1).
    // A requested card proves the proposer's own connection by the same standing rule. Only a
    // managed proposer has no connection to widen; an ended hosted connection refuses the action.
    let connection = if add_proposer {
        match card_connection {
            Some(card_connection) => {
                let locked = lock_hosted_connection_in_tx(
                    conn,
                    input.workspace_id,
                    approval.requested_by,
                    card_connection,
                )
                .await
                .map_err(momo_db::DbError::from)?;
                // An unasked card never half-executes: the connection stood a moment ago in this very
                // transaction, so if it does not any more the card is stale — refused before any write.
                let Some(covered) = locked else {
                    return Ok(Execution::Refused(args_invalid_refusal(
                        approval, input, now,
                    )));
                };
                Some((card_connection, covered))
            }
            None => {
                match hosted_action_connection_in_tx(
                    conn,
                    input.workspace_id,
                    approval.requested_by,
                )
                .await
                .map_err(momo_db::DbError::from)?
                {
                    HostedActionConnection::Managed => None,
                    HostedActionConnection::Standing(connection_id) => {
                        let Some(covered) = lock_hosted_connection_in_tx(
                            conn,
                            input.workspace_id,
                            approval.requested_by,
                            connection_id,
                        )
                        .await
                        .map_err(momo_db::DbError::from)?
                        else {
                            return Ok(Execution::Refused(args_invalid_refusal(
                                approval, input, now,
                            )));
                        };
                        Some((connection_id, covered))
                    }
                    HostedActionConnection::Unavailable => {
                        return Ok(Execution::Refused(args_invalid_refusal(
                            approval, input, now,
                        )));
                    }
                }
            }
        }
    } else {
        None
    };
    // #6581 (ADR-0198 증보 3 D8): the append below widens the proposer's connection range, so
    // a pending-classification proposer is refused before any write.
    if connection.is_some()
        && momo_agent::invocation_widening_blocked_in_tx(
            conn,
            input.workspace_id,
            approval.requested_by,
        )
        .await?
    {
        return Ok(Execution::Refused(
            classification_pending_refusal(conn, approval, input, now).await?,
        ));
    }
    // A connection already at its ceiling cannot take one more: refuse before
    // any write, so the card stays pending and nothing half-happened.
    if connection.is_some_and(|(_, count)| count + 1 > MAX_HOSTED_APPROVED_CHANNELS) {
        return Ok(Execution::Refused(args_invalid_refusal(
            approval, input, now,
        )));
    }

    let kind_label = normalize_channel_kind(kind)
        .map_err(|_| protocol_error("channel.create resolved an unknown kind"))?;
    let created = match create_channel_detailed_in_tx(
        conn,
        input.workspace_id,
        &NewChannel {
            kind: kind_label,
            name: name.to_string(),
            topic: topic.map(str::to_string),
            // **The approver's name on the row** and the owner membership: the
            // agent never holds this channel's ownership.
            created_by: input.member_id,
        },
    )
    .await?
    {
        ChannelCreateOutcome::Created(created) => created,
        ChannelCreateOutcome::NameTaken | ChannelCreateOutcome::GeneralLocked => {
            // The name was taken between the proposal and this tap (증보 V11) or is
            // the locked `general` name (ADR-0225 D10): the proposal is stale or
            // locked, and the approval is not consumed.
            return Ok(Execution::Refused(args_invalid_refusal(
                approval, input, now,
            )));
        }
    };
    let channel_id = created.channel.id;

    if add_proposer {
        add_channel_member_in_tx(
            conn,
            input.workspace_id,
            channel_id,
            approval.requested_by,
            "member",
        )
        .await?
        .ok_or_else(|| protocol_error("the proposing agent could not be added to its channel"))?;
    }
    let mut added = 0usize;
    let mut added_ids: Vec<String> = Vec::new();
    let mut ordered: Vec<&ResolvedMember> = members.iter().collect();
    ordered.sort_by_key(|member| member.id);
    for member in ordered {
        // The approver already owns the channel, and the agent is handled above:
        // re-adding either would be a no-op at best and, for the approver, a
        // downgrade from `owner` (the upsert rewrites the role).
        if member.id == input.member_id || (add_proposer && member.id == approval.requested_by) {
            continue;
        }
        add_channel_member_in_tx(conn, input.workspace_id, channel_id, member.id, "member")
            .await?
            .ok_or_else(|| protocol_error("a resolved member could not be added"))?;
        added += 1;
        added_ids.push(member.id.to_string());
    }

    let mut audits = vec![AuditEntry::new(input.workspace_id, AUDIT_CHANNEL_CREATED)
        .by(input.member_id)
        .about(approval.requested_by)
        .target("channel", channel_id)
        .via_token(input.via_token_id)
        .run(approval.run_id)
        .with_schema(
            AUDIT_CHANNEL_CREATED_SCHEMA,
            json!({
                "name": name,
                "kind": kind,
                "add_proposer": add_proposer,
                // Who was actually seated (not the requested list): this row is
                // the only durable record of who got into a private room.
                "member_count": added,
                "member_ids": added_ids,
                "via_agent": approval.requested_by.to_string(),
                "approval_id": approval.id.to_string(),
            }),
        )];

    if let Some((connection_id, _)) = connection {
        append_approved_channels_in_tx(conn, input.workspace_id, connection_id, &[channel_id])
            .await
            .map_err(momo_db::DbError::from)?
            .ok_or_else(|| protocol_error("the approved set could not take the new channel"))?;
        audits.push(
            AuditEntry::new(input.workspace_id, AUDIT_CHANNELS_GRANTED)
                .by(input.member_id)
                .about(approval.requested_by)
                .target("hosted_connection", connection_id)
                .via_token(input.via_token_id)
                .run(approval.run_id)
                .with_schema(
                    AUDIT_CHANNELS_GRANTED_SCHEMA,
                    json!({
                        "connection_id": connection_id.to_string(),
                        "channel_ids": [channel_id.to_string()],
                        "via_agent": approval.requested_by.to_string(),
                        "approval_id": approval.id.to_string(),
                    }),
                ),
        );
    }

    Ok(Execution::Ran(Executed {
        audits,
        ref_type: REF_TYPE_CHANNEL,
        ref_id: channel_id,
        result_body: channel_create_result_body(name, kind, channel_id),
        result_rows: channel_create_result_rows(name, kind, add_proposer, added),
        secret_once: None,
        next: None,
        expression: None,
    }))
}

/// The team AI's role bundles, judged **again** at the decision, for a card the helper raised
/// (`payload.via_ai.source = "team_ai"` — written by the server, never by the agent).
///
/// Three things can have changed since the card was drawn — or never been true of it — and all
/// end the card the same way (`action_args_invalid`, the approval stays pending and can still be
/// rejected):
///
/// * the bundle that owns the action was switched **off** (B13-I5) — whether the card was drawn
///   while it was on, or came in sideways with the bundle already off. The settings row is held
///   while this is judged ([`team_ai_bundle_allows_in_tx`]), so a switch that is being turned off
///   is waited for, and one that comes after waits for this decision;
/// * for a sensitive action (`team_ai.roles.set`, B4-3): the request that raised it had read
///   something, so text it read may have been the one asking. A card that does not say it
///   read nothing (no `tools`, no `web_searches`) is judged as one that did;
/// * provenance: an action only the helper may raise (`Proposers::TeamAiOnly`) must carry the
///   helper's mark — a card without it is not one the helper raised — and a card that does carry
///   it must be for an action on the helper's own list;
/// * for an `invite.create` the helper raised (B4-4 구현 확정, #4965): the role must be one the
///   helper's door raises (`team_ai_may_invite_as` — below admin). `args` are the card's stored
///   arguments as the decision re-validated them, so this reads the same role the executor would
///   mint the link with, not a spelling of the payload.
///
/// A card of any other action from any other door (the Agent Port) is not the helper's and is
/// not touched here. The refused attempt is an `action.refused` audit row naming the reason; the
/// receipt reuses the existing word, so the client vocabulary does not grow.
async fn team_ai_card_gate_in_tx(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    action: &momo_agent::actions::WorkspaceAction,
    args: &ActionArgs,
    now: chrono::DateTime<Utc>,
) -> Result<Option<Decision>, momo_db::DbError> {
    let action_id = action.id;
    let reason = match card_provenance(approval.payload.get("via_ai"), action) {
        CardProvenance::NotThisGates => None,
        CardProvenance::Refused(message) => Some(("team_ai_provenance", message)),
        CardProvenance::Helper(via) => {
            if !team_ai_bundle_allows_in_tx(conn, input.workspace_id, action_id).await? {
                Some((
                    "team_ai_role_off",
                    "the helper role that raised this card is switched off",
                ))
            } else if momo_agent::team_ai_roles::is_sensitive_action(action_id)
                && !card_read_nothing(via)
            {
                Some((
                    "team_ai_read_context",
                    "the helper raised this card after reading workspace text",
                ))
            } else if matches!(
                args,
                ActionArgs::InviteCreate { role, .. }
                    if !momo_agent::actions::team_ai_may_invite_as(role)
            ) {
                Some((
                    "team_ai_invite_role",
                    "the helper may not raise an invite link for this role",
                ))
            } else {
                None
            }
        }
    };
    let Some((code, message)) = reason else {
        return Ok(None);
    };
    write_audit(
        conn,
        &AuditEntry::new(input.workspace_id, "action.refused")
            .by(input.member_id)
            .about(approval.requested_by)
            .target("approval", approval.id)
            .via_token(input.via_token_id)
            .run(approval.run_id)
            .with_schema(
                "momo.action.refused.v1",
                stamp_via(
                    input.credential_via,
                    json!({
                        "action_id": action_id,
                        "approval_id": approval.id.to_string(),
                        "reason": code,
                    }),
                ),
            ),
    )
    .await?;
    Ok(Some(refusal(
        approval.id,
        input.member_id,
        "action_args_invalid",
        message,
        StatusCode::CONFLICT,
        now,
    )))
}

/// What a card's `via_ai` says about who raised it, against the action it names.
enum CardProvenance<'a> {
    /// Not the helper's card, and not an action only the helper may raise: not this gate's.
    NotThisGates,
    /// The helper's card, for an action on the helper's own list: judge the bundles and the
    /// read rule (`via` is the card's `via_ai`).
    Helper(&'a Value),
    /// The mark and the action disagree.
    Refused(&'static str),
}

/// Judge the mark. The helper's cards carry `via_ai.source = "team_ai"` (written by the server);
/// the Agent Port refuses the ids that only the helper may raise
/// (`Proposers::TeamAiOnly`) — so a card of one of those without the mark is not a card the helper
/// raised, and a card with the mark must be for an action the helper is allowed to raise.
fn card_provenance<'a>(
    via: Option<&'a Value>,
    action: &momo_agent::actions::WorkspaceAction,
) -> CardProvenance<'a> {
    let marked_as_helper = via
        .and_then(|via| via.get("source"))
        .and_then(Value::as_str)
        == Some("team_ai");
    match via {
        Some(via) if marked_as_helper => {
            if momo_workspace_actions::team_ai::is_team_ai_action(action.id) {
                CardProvenance::Helper(via)
            } else {
                CardProvenance::Refused("the helper may not raise this action")
            }
        }
        _ if action.proposers == momo_agent::actions::Proposers::TeamAiOnly => {
            CardProvenance::Refused(
                "this action is the helper's alone, and the card does not say the helper raised it",
            )
        }
        _ => CardProvenance::NotThisGates,
    }
}

/// Is the bundle that owns `action_id` on **now**, with the settings row held until this decision
/// ends? An action no bundle owns (`team_ai.roles.set`) has nothing for a switch to say, so the row
/// is neither read nor locked here — its executor takes the row itself, `FOR UPDATE`.
async fn team_ai_bundle_allows_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    action_id: &str,
) -> Result<bool, momo_db::DbError> {
    if momo_agent::team_ai_roles::bundle_of_action(action_id).is_none() {
        return Ok(true);
    }
    Ok(momo_workspace_actions::team_ai::read_roles_locked_in_tx(
        conn,
        workspace_id,
        settings_row_lock_for(action_id),
    )
    .await?
    .action_allowed(action_id))
}

/// How the gate holds the settings row for `action_id`'s card: `FOR UPDATE` when that card's own
/// executor takes the row `FOR UPDATE` right after (`workspace.settings.update` merges the bag in
/// process), so the gate is not a share lock the executor then has to upgrade; `FOR SHARE` for every
/// other card. The one executor named here is the only one of the helper's bundle cards that locks
/// or writes the `workspace` row — a card whose executor starts to must be named here too.
fn settings_row_lock_for(action_id: &str) -> momo_workspace_actions::team_ai::SettingsRowLock {
    use momo_workspace_actions::team_ai::SettingsRowLock;
    if action_id == momo_agent::actions::ACTION_WORKSPACE_SETTINGS_UPDATE {
        SettingsRowLock::Update
    } else {
        SettingsRowLock::Share
    }
}

/// Does the card's `via_ai` say its request read nothing? Only an explicit empty `tools` list and
/// a zero `web_searches` do — a missing or malformed field is not "nothing".
fn card_read_nothing(via: &Value) -> bool {
    via.get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| tools.is_empty())
        && via.get("web_searches").and_then(Value::as_i64) == Some(0)
}

/// `team_ai.roles.set` (ADR-0201 증보 v3 B3-T, #4964): the write `PATCH …/settings` makes for
/// `{team_ai_roles: {<bundle>: <enabled>}}` — `merge_workspace_settings` and
/// `write_workspace_settings`, as the **approver** and under the row lock — and its audit rows:
/// `team_ai.roles.changed` (key names only) and, when the bundle that goes on carries a notice,
/// the consent record the approval is (`team_ai.roles.notice_shown`).
///
/// Refuses before its first write when the switch is no longer what the card showed (stale), or
/// when `memory` would go on while team memory is off (409, the approval stays pending so the
/// admin can switch team memory on and approve the same card).
async fn execute_team_ai_roles_set(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    bundle: &'static str,
    enabled: bool,
    before: bool,
) -> Result<Execution, momo_db::DbError> {
    use momo_workspace_actions::team_ai_roles::{
        card_notice_audit, roles_changed_audit, set_role_in_tx, CardProvenance, RoleWrite,
    };
    let Some(row) = momo_agent::team_ai_roles::bundle(bundle) else {
        return Err(protocol_error("team_ai.roles.set names no bundle"));
    };
    match set_role_in_tx(
        conn,
        input.workspace_id,
        input.member_id,
        bundle,
        enabled,
        before,
    )
    .await?
    {
        RoleWrite::Changed { .. } => {}
        RoleWrite::Stale => {
            return Ok(Execution::Refused(args_invalid_refusal(
                approval, input, now,
            )))
        }
        RoleWrite::TeamMemoryOff => {
            return Ok(Execution::Refused(refusal(
                approval.id,
                input.member_id,
                "action_args_invalid",
                "team memory is switched off; turn it on before turning the memory role on",
                StatusCode::CONFLICT,
                now,
            )))
        }
    }
    let mut audits = vec![roles_changed_audit(
        input.workspace_id,
        input.member_id,
        input.via_token_id,
        &[bundle],
        Some(CardProvenance {
            agent_member_id: approval.requested_by,
            approval_id: approval.id,
            run_id: approval.run_id,
        }),
    )];
    // Approving the card that turns `files` or `memory` on is the consent to the line on the card.
    if enabled {
        audits.extend(card_notice_audit(
            input.workspace_id,
            input.member_id,
            input.via_token_id,
            &[bundle],
            approval.id,
        ));
    }
    Ok(Execution::Ran(Executed {
        audits,
        ref_type: REF_TYPE_WORKSPACE_SETTINGS,
        ref_id: input.workspace_id,
        result_body: momo_agent::team_ai_roles::roles_set_result_body(row, enabled),
        result_rows: momo_agent::team_ai_roles::roles_set_result_rows(row, before, enabled),
        secret_once: None,
        next: None,
        expression: None,
    }))
}

/// `workspace.settings.update` (증보 V7): merge the two keys into the settings bag
/// as the approver, under the row lock.
///
/// Re-reads the bag `FOR UPDATE` and refuses (nothing written, approval pending)
/// if a touched key no longer holds what the card showed as its old value — the
/// resolver read it unlocked. The merge is `merge_workspace_settings`, the REST
/// route's own, so the allow-list and every validator are the same; and the result
/// is compared with the old bag so that **only the two keys can have changed**.
async fn execute_workspace_settings_update(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    welcome_prompt: &SettingPatch,
    role_labels: &SettingPatch,
    before: &SettingsBefore,
) -> Result<Execution, momo_db::DbError> {
    let Some(existing) = read_workspace_settings_for_update(conn, input.workspace_id).await? else {
        return Err(protocol_error("workspace settings row is not visible"));
    };
    let mut patch = serde_json::Map::new();
    let mut touched: Vec<(&'static str, &'static str)> = Vec::new();
    for (stored, label, setting, was) in [
        (
            "welcome_prompt",
            "환영 문구",
            welcome_prompt,
            &before.welcome_prompt,
        ),
        ("role_labels", "역할 이름", role_labels, &before.role_labels),
    ] {
        let Some(value) = (match setting {
            SettingPatch::Unchanged => None,
            SettingPatch::Clear => Some(Value::Null),
            SettingPatch::Set(value) => Some(value.clone()),
        }) else {
            continue;
        };
        // The old value the approver read must still be the current one.
        if existing.get(stored) != was.as_ref() {
            return Ok(Execution::Refused(args_invalid_refusal(
                approval, input, now,
            )));
        }
        patch.insert(stored.to_string(), value);
        touched.push((stored, label));
    }
    let Ok(merged) = merge_workspace_settings(&existing, &Value::Object(patch)) else {
        return Ok(Execution::Refused(args_invalid_refusal(
            approval, input, now,
        )));
    };
    // Belt and braces: whatever the merge did, no key outside the two moved.
    for key in ["allowed_agent_models", "welcome_agent_member_id"] {
        if existing.get(key) != merged.get(key) {
            return Err(protocol_error(
                "workspace.settings.update changed a key it does not own",
            ));
        }
    }
    let Some(object) = merged.as_object() else {
        return Err(protocol_error("settings bag is not an object"));
    };
    let foreign_changed = existing
        .as_object()
        .into_iter()
        .flatten()
        .chain(object.iter())
        .any(|(key, _)| {
            key != "welcome_prompt" && key != "role_labels" && existing.get(key) != merged.get(key)
        });
    if foreign_changed {
        return Err(protocol_error(
            "workspace.settings.update changed a key it does not own",
        ));
    }
    write_workspace_settings(conn, input.workspace_id, &merged)
        .await?
        .ok_or_else(|| protocol_error("workspace row vanished during a settings write"))?;

    let audit = AuditEntry::new(input.workspace_id, AUDIT_WORKSPACE_SETTING_UPDATED)
        .by(input.member_id)
        .about(approval.requested_by)
        .target("workspace", input.workspace_id)
        .via_token(input.via_token_id)
        .run(approval.run_id)
        .with_schema(
            AUDIT_WORKSPACE_SETTING_UPDATED_SCHEMA,
            // Key NAMES only. The welcome prompt is long user text; its old and
            // new values live on the card the approver read, not in the audit log.
            json!({
                "keys": touched.iter().map(|(stored, _)| *stored).collect::<Vec<_>>(),
                "via_agent": approval.requested_by.to_string(),
                "approval_id": approval.id.to_string(),
            }),
        );
    let labels: Vec<&str> = touched.iter().map(|(_, label)| *label).collect();
    let mut rows = Vec::new();
    for (patch_value, was, label) in [
        (welcome_prompt, &before.welcome_prompt, "환영 문구"),
        (role_labels, &before.role_labels, "역할 이름"),
    ] {
        let after_value = match patch_value {
            SettingPatch::Unchanged => continue,
            SettingPatch::Clear => None,
            SettingPatch::Set(value) => Some(value),
        };
        rows.push(momo_agent::actions::settings_change_row(
            label,
            crate::routes::actions::settings_display(was.as_ref()).as_deref(),
            crate::routes::actions::settings_display(after_value).as_deref(),
        ));
    }
    Ok(Execution::Ran(Executed {
        audits: vec![audit],
        ref_type: REF_TYPE_WORKSPACE_SETTINGS,
        ref_id: input.workspace_id,
        result_body: workspace_settings_result_body(&labels),
        result_rows: rows,
        secret_once: None,
        next: None,
        expression: None,
    }))
}

/// The detail every v2 settings executor adds to its REST route's own audit row
/// (ADR-0201 증보 v2 H6-1): which agent proposed and which approval ran it.
fn via_agent_detail(approval: &LockedApproval, mut detail: Value) -> Value {
    if let Some(object) = detail.as_object_mut() {
        object.insert("via_agent".into(), json!(approval.requested_by.to_string()));
        object.insert("approval_id".into(), json!(approval.id.to_string()));
    }
    detail
}

/// `workspace.unfurl.update` (ADR-0201 증보 v2 H6-1): the write `PUT
/// …/unfurl-settings` makes — `momo_unfurl::upsert_setting_in_tx`, with the
/// **approver** as `updated_by` — and its audit row, plus `via_agent`. The gate
/// (`WorkspaceOperator`: the workspace's owners and admins, ADR-0229 D1-1) and the pin on
/// the switch the card showed ran before this.
async fn execute_workspace_unfurl_update(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    enabled: bool,
    before: Option<bool>,
) -> Result<Executed, momo_db::DbError> {
    let saved =
        momo_unfurl::upsert_setting_in_tx(conn, input.workspace_id, enabled, input.member_id)
            .await?;
    let audit = AuditEntry::new(input.workspace_id, AUDIT_UNFURL_SETTING_UPDATED)
        .by(input.member_id)
        .about(approval.requested_by)
        .target("workspace", input.workspace_id)
        .via_token(input.via_token_id)
        .run(approval.run_id)
        .with_schema(
            AUDIT_UNFURL_SETTING_UPDATED_SCHEMA,
            via_agent_detail(approval, json!({ "enabled": saved.enabled })),
        );
    Ok(Executed {
        audits: vec![audit],
        ref_type: REF_TYPE_WORKSPACE_SETTINGS,
        ref_id: input.workspace_id,
        result_body: unfurl_update_result_body(saved.enabled),
        result_rows: unfurl_update_rows(before.unwrap_or(!saved.enabled), saved.enabled),
        secret_once: None,
        next: None,
        expression: None,
    })
}

/// `plugin.install` (ADR-0201 증보 v2 H7, #3889): the write `POST
/// …/plugins/{plugin}/install` makes — [`plugin_writes::install`], the very
/// function that route calls, with the **approver** as the actor (their role is
/// judged a second time inside it, with the manifest's own `serverPolicy`) and
/// the install **enabled**, which is what the card said. Its audit row
/// (`plugin.installed`) is written by that function and carries `via_agent` and
/// `approval_id`, so the install is recorded as what it did, once, naming the
/// helper that asked.
///
/// A refusal inside it happens before its first write, so it is a refusal here
/// too and the approval stays pending: a role the manifest's policy does not
/// admit is a 403 `role_required`; anything else (the app was revoked in the
/// registry, its manifest stopped passing admission) is the stale card.
async fn execute_plugin_install(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    plugin_id: &str,
    plugin: &ResolvedPlugin,
) -> Result<Execution, momo_db::DbError> {
    let provenance = Provenance {
        subject_member_id: Some(approval.requested_by),
        run_id: Some(approval.run_id),
        via_agent: Some(approval.requested_by),
        approval_id: Some(approval.id),
    };
    let actor = Actor {
        member_id: input.member_id,
        via_token_id: input.via_token_id,
    };
    match plugin_writes::install(
        conn,
        input.workspace_id,
        plugin_id,
        Some(true),
        actor,
        &provenance,
    )
    .await?
    {
        Ok(_installed) => Ok(Execution::Ran(Executed {
            audits: Vec::new(),
            ref_type: REF_TYPE_WORKSPACE_SETTINGS,
            ref_id: input.workspace_id,
            result_body: plugin_install_result_body(plugin.label),
            result_rows: plugin_install_result_rows(
                plugin.label,
                &plugin.version,
                &plugin.egress_domains,
            ),
            secret_once: None,
            next: None,
            expression: None,
        })),
        Err(error) if error.status == StatusCode::FORBIDDEN => Ok(Execution::Refused(refusal(
            approval.id,
            input.member_id,
            ROLE_REQUIRED,
            "this app's install policy does not allow your role",
            StatusCode::FORBIDDEN,
            now,
        ))),
        Err(_) => Ok(Execution::Refused(args_invalid_refusal(
            approval, input, now,
        ))),
    }
}

/// `workspace.memory.update` (H6-1): the write `PATCH …/memory/settings` makes,
/// in that route's posture — `app.member_id` bound to the **approver**
/// (`bind_mem_reader_guc`, as `memory_tenant_tx` does), so the `mem_settings`
/// write policy (`mem_is_workspace_admin()`) judges the person who said yes a
/// second time, in the database. The binding is restored before returning, so the
/// rest of the decision transaction runs as it did before.
async fn execute_workspace_memory_update(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    enabled: Option<bool>,
    paused: Option<bool>,
) -> Result<Executed, momo_db::DbError> {
    let previous: Option<String> =
        momo_db::sqlx::query_scalar("SELECT current_setting('app.member_id', true)")
            .fetch_one(&mut *conn)
            .await?;
    momo_messaging::bind_mem_reader_guc(conn, input.member_id).await?;
    // ADR-0196 D9: no workspace row = on, not paused.
    let before = momo_messaging::list_settings_in_tx(conn)
        .await?
        .into_iter()
        .find(|row| row.scope == "workspace")
        .map(|row| (row.enabled, row.paused))
        .unwrap_or((true, false));
    let saved =
        momo_messaging::upsert_workspace_settings_in_tx(conn, input.workspace_id, enabled, paused)
            .await?;
    momo_db::sqlx::query("SELECT set_config('app.member_id', $1, true)")
        .bind(previous.unwrap_or_default())
        .execute(&mut *conn)
        .await?;
    let audit = AuditEntry::new(input.workspace_id, AUDIT_MEMORY_SETTINGS_UPDATED)
        .by(input.member_id)
        .about(approval.requested_by)
        .target("workspace", input.workspace_id)
        .via_token(input.via_token_id)
        .run(approval.run_id)
        .with_schema(
            AUDIT_MEMORY_SETTINGS_UPDATED_SCHEMA,
            via_agent_detail(
                approval,
                json!({
                    "scope": "workspace",
                    "enabled": saved.enabled,
                    "paused": saved.paused,
                }),
            ),
        );
    Ok(Executed {
        audits: vec![audit],
        ref_type: REF_TYPE_WORKSPACE_SETTINGS,
        ref_id: input.workspace_id,
        result_body: memory_update_result_body(enabled, paused),
        result_rows: memory_update_result_rows(
            before,
            (saved.enabled, saved.paused),
            enabled.is_some(),
            paused.is_some(),
        ),
        secret_once: None,
        next: None,
        expression: None,
    })
}

/// `workspace.work_tier.update` (H6-1): the write `PUT …/work-tier-policy` makes
/// for the workspace default — its registry check (`tier_target_allowed`, `FOR
/// SHARE` on the host, so a host revoked since the card was drawn refuses here
/// with nothing written) and `upsert_tier_policy` — and its audit row, plus
/// `via_agent`.
async fn execute_workspace_work_tier_update(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    mode: &str,
    auto_target: Option<&str>,
) -> Result<Execution, momo_db::DbError> {
    let before = momo_settings::load_tier_policy(
        conn,
        input.workspace_id,
        momo_settings::TierScope::Workspace,
    )
    .await?;
    if momo_settings::tier_target_allowed(
        conn,
        input.workspace_id,
        momo_settings::TierScope::Workspace,
        auto_target,
    )
    .await?
    .is_err()
    {
        return Ok(Execution::Refused(args_invalid_refusal(
            approval, input, now,
        )));
    }
    let saved = momo_settings::upsert_tier_policy(
        conn,
        input.workspace_id,
        momo_settings::TierScope::Workspace,
        mode,
        auto_target,
    )
    .await?;
    let audit = AuditEntry::new(input.workspace_id, AUDIT_WORK_TIER_POLICY_CHANGED)
        .by(input.member_id)
        .about(approval.requested_by)
        .target("workspace", input.workspace_id)
        .via_token(input.via_token_id)
        .run(approval.run_id)
        .with_schema(
            AUDIT_WORK_TIER_POLICY_CHANGED_SCHEMA,
            via_agent_detail(
                approval,
                json!({
                    "scope": "workspace",
                    "mode": saved.mode,
                    "auto_target": saved.auto_target,
                }),
            ),
        );
    let before_label = match &before.auto_target {
        Some(target) => Some(
            crate::routes::actions::work_tier_target_label_in_tx(conn, input.workspace_id, target)
                .await?,
        ),
        None => None,
    };
    let after_label = match &saved.auto_target {
        Some(target) => Some(
            crate::routes::actions::work_tier_target_label_in_tx(conn, input.workspace_id, target)
                .await?,
        ),
        None => None,
    };
    Ok(Execution::Ran(Executed {
        audits: vec![audit],
        ref_type: REF_TYPE_WORKSPACE_SETTINGS,
        ref_id: input.workspace_id,
        result_body: work_tier_update_result_body(&saved.mode),
        result_rows: work_tier_update_rows(
            &before.mode,
            before_label.as_deref(),
            &saved.mode,
            after_label.as_deref(),
        ),
        secret_once: None,
        next: None,
        expression: None,
    }))
}

/// `hosted.channels.grant` (증보 V5): widen the **proposer's own** connection by
/// the resolved channels and seat the agent in them, as one step. The connection
/// is the one pinned and re-found by the resolver; the grant itself re-checks
/// that it is still live, bound to this agent, under the ceiling.
async fn execute_hosted_channels_grant(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    connection: &ResolvedConnection,
    channels: &[ResolvedChannel],
) -> Result<Execution, momo_db::DbError> {
    // The grant below seats the agent in a public channel. That is what a tap on the card asks for, but a seat
    // that ended before its card was decided must stay ended. The resolver holds the connection, which taking the
    // agent out (`channels::remove_member`) locks first: a removal is over by now, or waits for this decision.
    if input.by_seat.is_some()
        && !is_active_channel_member_in_tx(conn, approval.channel_id, approval.requested_by).await?
    {
        return Ok(Execution::Refused(args_invalid_refusal(
            approval, input, now,
        )));
    }
    if momo_agent::invocation_widening_blocked_in_tx(
        conn,
        input.workspace_id,
        approval.requested_by,
    )
    .await?
    {
        return Ok(Execution::Refused(
            classification_pending_refusal(conn, approval, input, now).await?,
        ));
    }
    let ids: Vec<Uuid> = channels.iter().map(|channel| channel.id).collect();
    let Some(approved) = grant_hosted_channels_in_tx(
        conn,
        input.workspace_id,
        connection.id,
        approval.requested_by,
        &ids,
    )
    .await
    .map_err(momo_db::DbError::from)?
    else {
        // The connection went away, a channel stopped qualifying, or the ceiling
        // was reached since the resolver looked: stale, nothing written.
        return Ok(Execution::Refused(args_invalid_refusal(
            approval, input, now,
        )));
    };
    let audit = AuditEntry::new(input.workspace_id, AUDIT_CHANNELS_GRANTED)
        .by(input.member_id)
        .about(approval.requested_by)
        .target("hosted_connection", connection.id)
        .via_token(input.via_token_id)
        .run(approval.run_id)
        .with_schema(AUDIT_CHANNELS_GRANTED_SCHEMA, {
            let mut detail = json!({
                "connection_id": connection.id.to_string(),
                "channel_ids": ids.iter().map(Uuid::to_string).collect::<Vec<_>>(),
                "via_agent": approval.requested_by.to_string(),
                "approval_id": approval.id.to_string(),
            });
            // ADR-0162 증보 5 G3-4: which door the grant came through.
            if momo_agent::in_place_grant::is_in_place_grant(&approval.payload) {
                detail["via"] = json!(momo_agent::in_place_grant::IN_PLACE_GRANT_AUDIT_VIA);
            }
            if let Some(read_tier) = input.by_seat {
                detail["via"] = json!(momo_agent::in_place_grant::SEAT_GRANT_AUDIT_VIA);
                detail["effective_read_tier"] = json!(read_tier);
            }
            detail
        });
    let named: Vec<(String, Uuid)> = channels
        .iter()
        .map(|channel| (channel.name.clone(), channel.id))
        .collect();
    Ok(Execution::Ran(Executed {
        audits: vec![audit],
        ref_type: REF_TYPE_HOSTED_CONNECTION,
        ref_id: connection.id,
        result_body: momo_agent::actions::hosted_channels_grant_result_body(&named, approved.len()),
        result_rows: momo_agent::actions::hosted_channels_grant_rows(
            &channels
                .iter()
                .map(|c| (c.name.clone(), c.kind.clone(), c.member_count))
                .collect::<Vec<_>>(),
            connection.approved_before,
            approved.len(),
        ),
        secret_once: None,
        next: None,
        expression: None,
    }))
}

/// `agent.rename` (증보 V4): set the target agent's display name as the approver.
/// The collision check ran in `resolve_stored_action_in_tx` under the workspace's
/// display-name lock, which this transaction still holds, so the write sees the
/// roster that was checked.
async fn execute_agent_rename(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    display_name: &str,
    target: &ResolvedAgentTarget,
) -> Result<(Execution, Option<PendingTeamOwnerNotice>), momo_db::DbError> {
    let applied =
        match rename_agent_display_name_in_tx(conn, input.workspace_id, target.id, display_name)
            .await?
        {
            Ok(Some(applied)) => applied,
            Ok(None) => {
                return Err(protocol_error(
                    "the rename target is no longer a live agent",
                ))
            }
            // The team AI may not wear a reserved word (ADR-0201 증보 v3 B10-5). The strict card
            // alphabet refuses nearly all of them at proposal time; the write's whole-name check
            // also catches a spaced-out spelling (`a l l`) it lets through, and answers like any
            // card whose arguments went stale. Nothing has been written.
            Err(_) => {
                return Ok((
                    Execution::Refused(args_invalid_refusal(approval, input, now)),
                    None,
                ))
            }
        };

    let mut detail = json!({
        "old": applied.previous_display_name,
        "new": applied.member.display_name,
        "kind": "agent",
        "via_agent": approval.requested_by.to_string(),
        "approval_id": approval.id.to_string(),
        "managed": target.managed,
    });
    // ADR-0201 증보 v3 B10-6: the helper's aliases moved with its name in this transaction.
    if let Some(alias) = &applied.alias_sync {
        detail["alias"] = alias.audit_detail();
    }
    if target.managed {
        if let Some(object) = detail.as_object_mut() {
            object.insert("target_agent".into(), json!(target.id.to_string()));
            object.insert(
                "owner_member_id".into(),
                json!(target.owner_member_id.map(|owner| owner.to_string())),
            );
        }
    }
    let pending_notice = if applied.previous_display_name != applied.member.display_name {
        let notice_target = resolve_team_profile_owner_notification_target_in_tx(
            conn,
            input.workspace_id,
            target.id,
            input.member_id,
        )
        .await?;
        merge_owner_notice_audit_fields(&mut detail, &notice_target);
        Some(PendingTeamOwnerNotice {
            agent_member_id: target.id,
            target: notice_target,
            changes: vec![TeamProfileChangedItem::DisplayName {
                before: applied.previous_display_name.clone(),
                after: applied.member.display_name.clone(),
            }],
        })
    } else {
        None
    };
    let audit = AuditEntry::new(input.workspace_id, AUDIT_MEMBER_RENAMED)
        .by(input.member_id)
        .about(target.id)
        .target("member", target.id)
        .via_token(input.via_token_id)
        .run(approval.run_id)
        .with_schema(AUDIT_MEMBER_RENAMED_SCHEMA, detail);

    Ok((
        Execution::Ran(Executed {
            audits: vec![audit],
            ref_type: REF_TYPE_AGENT,
            ref_id: target.id,
            result_body: agent_rename_result_body(
                &applied.previous_display_name,
                &applied.member.display_name,
            ),
            result_rows: momo_agent::actions::agent_rename_rows(
                &applied.previous_display_name,
                &target.handle,
                &applied.member.display_name,
            ),
            secret_once: None,
            next: None,
            expression: None,
        }),
        pending_notice,
    ))
}

/// `agent.invite` (증보 v3 V3-3): the **approver** — an admin, judged by the gate
/// before this runs — becomes the owner of a new hosted agent, born paused with a
/// `pairing_pending` connection, in the decision's own transaction. Nothing the
/// proposing agent said selects an id, a scope or a channel; access opens only when
/// a person confirms the detected connection.
///
/// The pairing code is the one-time value of this decision (`secretOnce`, D4). It is
/// in no audit row, no message and no payload.
async fn execute_agent_invite(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    platform: &str,
    display_name: &str,
    handle: &str,
) -> Result<Execution, momo_db::DbError> {
    use crate::routes::hosted_agent_connections::{provision_hosted_agent_in_tx, Provisioned};
    // The ban list is the REST route's check too; the resolver already asked, this
    // is the same-transaction recheck for a ban that landed in between.
    if momo_settings::is_handle_banned_in_tx(conn, handle).await? {
        return Ok(Execution::Refused(args_invalid_refusal(
            approval, input, now,
        )));
    }
    let (member, issuance) = match provision_hosted_agent_in_tx(
        conn,
        input.workspace_id,
        input.member_id,
        input.via_token_id,
        display_name.to_string(),
        handle.to_string(),
        None,
        None,
        momo_agent::AgentClassification::Team,
    )
    .await?
    {
        Provisioned::Created(member, issuance) => (member, issuance),
        // Defence in depth: the resolver already checked every member row, deleted
        // ones included, so this is a race with a creator that takes no namespace
        // lock (join, REST create). Nothing was written; the card is stale.
        Provisioned::DuplicateHandle => {
            return Ok(Execution::Refused(args_invalid_refusal(
                approval, input, now,
            )));
        }
        Provisioned::Rejected(_) => {
            return Err(protocol_error(
                "agent.invite approver is not an active human",
            ));
        }
    };
    let audit = AuditEntry::new(input.workspace_id, AUDIT_AGENT_INVITED)
        .by(input.member_id)
        .about(member.id)
        .target("member", member.id)
        .via_token(input.via_token_id)
        .run(approval.run_id)
        .with_schema(
            AUDIT_AGENT_INVITED_SCHEMA,
            // Provenance only — never the pairing code.
            json!({
                "via_agent": approval.requested_by.to_string(),
                "approval_id": approval.id.to_string(),
                "platform": platform,
                "connection_id": issuance.connection.id.to_string(),
            }),
        );
    Ok(Execution::Ran(Executed {
        audits: vec![audit],
        ref_type: REF_TYPE_AGENT,
        ref_id: member.id,
        result_body: agent_invite_result_body(display_name),
        result_rows: momo_agent::actions::agent_invite_rows(
            momo_agent::actions::agent_invite_platform_label(platform).unwrap_or(""),
            display_name,
            handle,
        ),
        secret_once: Some(SecretOnceDto {
            kind: SECRET_ONCE_PAIRING.to_string(),
            value: issuance.pairing_credential,
            expires_at_ms: issuance.pairing_expires_at_ms,
        }),
        next: None,
        expression: None,
    }))
}

/// The card fields one `agent.profile.update` carries, as the resolver typed them.
struct AgentProfileChange<'a> {
    display_name: &'a Option<String>,
    tagline: &'a FieldPatch,
    role_label: &'a FieldPatch,
    status: &'a StatusIntent,
    avatar: &'a AvatarIntent,
}

/// `agent.profile.update` (증보 v3 V3-2): the name through the one rename write,
/// the rest through the card write, in one transaction and as the approver.
async fn execute_agent_profile_update(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    change: AgentProfileChange<'_>,
    target: &ResolvedAgentTarget,
    before: &AgentCard,
) -> Result<(Execution, Option<PendingTeamOwnerNotice>), momo_db::DbError> {
    // The very diff the card showed (the pins proved `before` is still current).
    let changes = profile_changes(
        &target.current_display_name,
        before,
        change.display_name,
        change.tagline,
        change.role_label,
        change.status,
        change.avatar,
    );
    if changes.is_empty() {
        return Err(protocol_error("agent.profile.update changes nothing"));
    }
    // ADR-0201 증보 v3 B10 (#4966): a rename of the team AI moves its aliases, and every writer of
    // those locks settings and aliases before the member row, including this profile update.
    if change.display_name.is_some() {
        momo_messaging::team_ai_alias::lock_aliases_if_team_ai_in_tx(
            conn,
            input.workspace_id,
            target.id,
        )
        .await?;
    }
    // The row is locked **before the first write** and read again: the card was
    // resolved earlier in this transaction without the lock, so anything that
    // moved since (a concurrent rename or profile change) re-asks. A refusal here
    // has written nothing.
    let Some((locked_name, locked_card)) =
        lock_agent_card_in_tx(conn, input.workspace_id, target.id).await?
    else {
        return Err(protocol_error(
            "the profile target is no longer a live agent",
        ));
    };
    if locked_name != target.current_display_name || &locked_card != before {
        return Ok((
            Execution::Refused(args_invalid_refusal(approval, input, now)),
            None,
        ));
    }
    let via_agent = approval.requested_by.to_string();
    let mut audits = Vec::new();
    let mut new_name = target.current_display_name.clone();

    if let Some(name) = change.display_name {
        if name != &target.current_display_name {
            let applied =
                match rename_agent_display_name_in_tx(conn, input.workspace_id, target.id, name)
                    .await?
                {
                    Ok(Some(applied)) => applied,
                    Ok(None) => {
                        return Err(protocol_error(
                            "the profile target is no longer a live agent",
                        ))
                    }
                    // Reserved for the team AI (ADR-0201 증보 v3 B10-5): nothing has been written.
                    Err(_) => {
                        return Ok((
                            Execution::Refused(args_invalid_refusal(approval, input, now)),
                            None,
                        ))
                    }
                };
            new_name = applied.member.display_name.clone();
            let mut detail = json!({
                "old": applied.previous_display_name,
                "new": applied.member.display_name,
                "kind": "agent",
                "via_agent": via_agent,
                "approval_id": approval.id.to_string(),
                "managed": target.managed,
            });
            // ADR-0201 증보 v3 B10-6: the helper's aliases moved with its name in this transaction.
            if let Some(alias) = &applied.alias_sync {
                detail["alias"] = alias.audit_detail();
            }
            if target.managed {
                if let Some(object) = detail.as_object_mut() {
                    object.insert("target_agent".into(), json!(target.id.to_string()));
                }
            }
            audits.push(
                AuditEntry::new(input.workspace_id, AUDIT_MEMBER_RENAMED)
                    .by(input.member_id)
                    .about(target.id)
                    .target("member", target.id)
                    .via_token(input.via_token_id)
                    .run(approval.run_id)
                    .with_schema(AUDIT_MEMBER_RENAMED_SCHEMA, detail),
            );
        }
    }

    // The picture. An approved image wins over a preset, so each choice clears the
    // other: a preset removes the image row, an image removes the preset key, a
    // clear removes both. The staged image is verified against its pin **again**
    // here, under the member lock taken above and in this transaction — the
    // resolver proved it, this is the write's own guarantee.
    let mut avatar_audit: Option<Value> = None;
    let avatar_preset = match change.avatar {
        AvatarIntent::Unchanged => FieldPatch::Unchanged,
        AvatarIntent::Clear => {
            clear_avatar_image_in_tx(conn, input.workspace_id, target.id).await?;
            FieldPatch::Clear
        }
        AvatarIntent::Preset(id) => {
            clear_avatar_image_in_tx(conn, input.workspace_id, target.id).await?;
            FieldPatch::Set(id.clone())
        }
        AvatarIntent::Staged {
            image_id,
            sha256,
            origin,
        } => {
            let pin = decode_pin_hex(sha256)
                .ok_or_else(|| protocol_error("avatar pin is not a sha256"))?;
            if !staged_image_matches_pin_in_tx(
                conn,
                input.workspace_id,
                *image_id,
                target.id,
                approval.id,
                &pin,
            )
            .await?
            {
                return Ok((
                    Execution::Refused(args_invalid_refusal(approval, input, now)),
                    None,
                ));
            }
            let meta = read_avatar_image_in_tx(conn, input.workspace_id, *image_id)
                .await?
                .ok_or_else(|| protocol_error("the staged avatar vanished"))?;
            apply_avatar_image_in_tx(conn, input.workspace_id, target.id, *image_id, approval.id)
                .await?
                .ok_or_else(|| protocol_error("the staged avatar could not be applied"))?;
            avatar_audit = Some(json!({
                "image_id": image_id.to_string(),
                "origin": origin,
                "mime": meta.mime,
                "width": meta.width,
                "height": meta.height,
                "size_bytes": meta.size_bytes,
                // A prefix is enough to find the row; the bytes never go in a log.
                "sha256_prefix": &sha256[..12],
            }));
            FieldPatch::Clear
        }
        // Raw proposal forms never reach the executor: the stored parser refuses
        // them (`ArgsOrigin::Stored`), so the resolver already said no.
        AvatarIntent::Attachment(_) | AvatarIntent::Generated(_) => {
            return Err(protocol_error("an unstaged avatar reached the executor"));
        }
    };
    let patch = AgentCardPatch {
        avatar_preset,
        tagline: change.tagline.clone(),
        role_label: change.role_label.clone(),
        status: match change.status {
            StatusIntent::Unchanged => CardStatusPatch::Unchanged,
            StatusIntent::Clear => CardStatusPatch::Clear,
            StatusIntent::Set { emoji, text, hours } => CardStatusPatch::Set {
                emoji: emoji.clone(),
                text: text.clone(),
                expires_at: now + chrono::Duration::hours(*hours),
            },
        },
    };
    apply_agent_card_in_tx(conn, input.workspace_id, target.id, &patch)
        .await?
        .ok_or_else(|| protocol_error("the profile target is no longer a live agent"))?;

    // Field **names** only: tagline and status are user-facing prose and never
    // belong in an audit row (the card keeps the old/new for the approver).
    let labels: Vec<&str> = changes.iter().map(|(label, _, _)| *label).collect();
    let keys: Vec<&str> = labels
        .iter()
        .map(|label| match *label {
            "이름" => "displayName",
            "소개" => "tagline",
            "역할 라벨" => "roleLabel",
            "프로필 사진" => "avatar",
            _ => "status",
        })
        .collect();
    let mut detail = json!({
        "fields": keys,
        "via_agent": via_agent,
        "approval_id": approval.id.to_string(),
        "managed": target.managed,
    });
    if target.managed {
        if let Some(object) = detail.as_object_mut() {
            object.insert("target_agent".into(), json!(target.id.to_string()));
            object.insert(
                "owner_member_id".into(),
                json!(target.owner_member_id.map(|owner| owner.to_string())),
            );
        }
    }
    let notice_target = resolve_team_profile_owner_notification_target_in_tx(
        conn,
        input.workspace_id,
        target.id,
        input.member_id,
    )
    .await?;
    merge_owner_notice_audit_fields(&mut detail, &notice_target);
    let notice_changes: Vec<TeamProfileChangedItem> = labels
        .iter()
        .map(|label| match *label {
            "이름" => TeamProfileChangedItem::DisplayName {
                before: target.current_display_name.clone(),
                after: new_name.clone(),
            },
            "소개" => TeamProfileChangedItem::Tagline,
            "역할 라벨" => TeamProfileChangedItem::RoleLabel,
            "프로필 사진" => TeamProfileChangedItem::Avatar,
            _ => TeamProfileChangedItem::Status,
        })
        .collect();
    let pending_notice = Some(PendingTeamOwnerNotice {
        agent_member_id: target.id,
        target: notice_target,
        changes: notice_changes,
    });
    if let Some(avatar_detail) = avatar_audit {
        let mut avatar_detail = avatar_detail;
        if let Some(object) = avatar_detail.as_object_mut() {
            object.insert("via_agent".into(), json!(via_agent));
            object.insert("approval_id".into(), json!(approval.id.to_string()));
            object.insert("managed".into(), json!(target.managed));
        }
        audits.push(
            AuditEntry::new(input.workspace_id, AUDIT_AGENT_AVATAR_UPDATED)
                .by(input.member_id)
                .about(target.id)
                .target("member", target.id)
                .via_token(input.via_token_id)
                .run(approval.run_id)
                .with_schema(AUDIT_AGENT_AVATAR_UPDATED_SCHEMA, avatar_detail),
        );
    }
    audits.push(
        AuditEntry::new(input.workspace_id, AUDIT_AGENT_PROFILE_UPDATED)
            .by(input.member_id)
            .about(target.id)
            .target("member", target.id)
            .via_token(input.via_token_id)
            .run(approval.run_id)
            .with_schema(AUDIT_AGENT_PROFILE_UPDATED_SCHEMA, detail),
    );

    Ok((
        Execution::Ran(Executed {
            audits,
            ref_type: REF_TYPE_AGENT,
            ref_id: target.id,
            result_body: agent_profile_update_result_body(&labels),
            result_rows: momo_agent::actions::agent_profile_update_rows(
                &new_name,
                &target.handle,
                &changes,
            ),
            secret_once: None,
            next: None,
            expression: None,
        }),
        pending_notice,
    ))
}

/// `member.avatar.set` (ADR-0186 증보 v4): put the staged image on the **decider's own**
/// profile, as the decider. The role gate already proved the decider is the person the
/// resolver named; the image is verified against its pin **again** here, under the member
/// lock `apply_human_avatar_image_in_tx` takes, and the previous image row (if any) is
/// deleted in the same transaction.
async fn execute_member_avatar_set(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    avatar: &AvatarIntent,
    person: &crate::routes::actions::ResolvedPerson,
) -> Result<Execution, momo_db::DbError> {
    let AvatarIntent::Staged {
        image_id,
        sha256,
        origin,
    } = avatar
    else {
        return Err(protocol_error("an unstaged avatar reached the executor"));
    };
    // Backstop for the gate above: the only person this ever writes to is the decider.
    if person.id != input.member_id {
        return Err(protocol_error(
            "member.avatar.set reached the executor for someone else",
        ));
    }
    let pin = decode_pin_hex(sha256).ok_or_else(|| protocol_error("avatar pin is not a sha256"))?;
    if !staged_image_matches_pin_in_tx(
        conn,
        input.workspace_id,
        *image_id,
        person.id,
        approval.id,
        &pin,
    )
    .await?
    {
        return Ok(Execution::Refused(args_invalid_refusal(
            approval, input, now,
        )));
    }
    let meta = read_avatar_image_in_tx(conn, input.workspace_id, *image_id)
        .await?
        .ok_or_else(|| protocol_error("the staged avatar vanished"))?;
    apply_human_avatar_image_in_tx(conn, input.workspace_id, person.id, *image_id, approval.id)
        .await?
        .ok_or_else(|| protocol_error("the staged avatar could not be applied"))?;
    let detail = json!({
        "image_id": image_id.to_string(),
        "origin": origin,
        "mime": meta.mime,
        "width": meta.width,
        "height": meta.height,
        "size_bytes": meta.size_bytes,
        // A prefix is enough to find the row; the bytes never go in a log.
        "sha256_prefix": &sha256[..12],
        "via_agent": approval.requested_by.to_string(),
        "approval_id": approval.id.to_string(),
    });
    Ok(Execution::Ran(Executed {
        audits: vec![AuditEntry::new(
            input.workspace_id,
            momo_agent::actions::AUDIT_MEMBER_AVATAR_SET,
        )
        .by(input.member_id)
        .about(person.id)
        .target("member", person.id)
        .via_token(input.via_token_id)
        .run(approval.run_id)
        .with_schema(momo_agent::actions::AUDIT_MEMBER_AVATAR_SET_SCHEMA, detail)],
        ref_type: REF_TYPE_MEMBER,
        ref_id: person.id,
        result_body: momo_agent::actions::member_avatar_set_result_body(),
        result_rows: vec![
            momo_agent::actions::action_row(
                "대상",
                momo_agent::actions::member_card_label(&person.display_name, &person.handle, false),
            ),
            momo_agent::actions::action_row("프로필 사진", "카드에 보인 이미지로 바뀌었어요"),
        ],
        secret_once: None,
        next: None,
        expression: None,
    }))
}

/// A database error carried out of `momo-expressions`.
pub(crate) fn expression_db_error(error: momo_expressions::Error) -> momo_db::DbError {
    match error {
        momo_expressions::Error::Db(error) => error,
        other => protocol_error(&other.to_string()),
    }
}

/// `expression.create` (ADR-0186 v8 X8-2): register the ONE candidate the person chose, in
/// this decision's transaction. Every proof is re-run inside `choose_in_tx` (membership of
/// the card, revision, TTL, the stored bytes hashed again, name, quota, the add role under
/// the catalog lock) and happens before the first write; a failure is a 409 receipt that
/// spends nothing and leaves every candidate as it was.
async fn execute_expression_create(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    drafts: &[Uuid],
    subject: Option<Uuid>,
) -> Result<Execution, momo_db::DbError> {
    let actor = momo_expressions::Actor {
        workspace: input.workspace_id,
        member: input.member_id,
    };
    // #6137: 「승인하고 계속 허용」 — its conditions first, so a refusal registers nothing and spends
    // nothing (the early guard already refused it anywhere but here, and with a link).
    let keep_allowing = if input.keep_allowing {
        match keep_allowing_stands_in_tx(conn, approval, input, now).await? {
            Ok(connection) => Some(connection),
            Err(decision) => return Ok(Execution::Refused(decision)),
        }
    } else {
        None
    };
    // #5899: the person approved a link candidate nobody has fetched. Every gate a registration
    // passes has been passed to get here; the candidate is taken (once, for good) and the fetch
    // happens after this transaction commits, in [`decide`]. Nothing is decided yet: the approval
    // stays pending until the second decision registers the picture that came.
    if let Some(link) = input.expression_link.as_ref() {
        let Some(slot) = input.link_claim.as_ref() else {
            return Err(protocol_error(
                "a link was approved where it cannot be fetched",
            ));
        };
        return match momo_expressions::action::claim_link_in_tx(
            conn,
            actor,
            approval.id,
            approval.requested_by,
            drafts,
            subject,
            link,
        )
        .await
        {
            Ok(claim) => {
                let mut slot = slot
                    .lock()
                    .map_err(|_| protocol_error("link claim slot poisoned"))?;
                *slot = Some(claim);
                Ok(Execution::Refused(Decision {
                    receipt: decision_receipt(
                        approval.id,
                        EXPRESSION_LINK_CLAIMED,
                        Some(input.member_id),
                        now,
                        None,
                    ),
                    status: StatusCode::ACCEPTED,
                    secret_once: None,
                }))
            }
            Err(error) => expression_refusal(conn, approval, input, now, error).await,
        };
    }
    let Some(choice) = input.expression_choice.as_ref() else {
        // `expression_choice_refused` turns "approve without a choice" into a 400 before
        // anything else; reaching here would mean a person approved nothing in particular.
        return Err(protocol_error(
            "expression.create approved without a choice",
        ));
    };
    match momo_expressions::action::choose_in_tx(
        conn,
        actor,
        approval.id,
        approval.requested_by,
        drafts,
        subject,
        choice,
    )
    .await
    {
        Ok(chosen) => {
            // The standing grant, in this same transaction and only after the picture registered: a
            // refusal above leaves neither. 「이번만」 (no field) writes no grant (YA11).
            if let Some(connection) = keep_allowing {
                momo_expressions::self_register::give_on_card_in_tx(
                    conn,
                    input.workspace_id,
                    input.member_id,
                    approval.requested_by,
                    connection,
                )
                .await
                .map_err(expression_db_error)?;
            }
            Ok(Execution::Ran(Executed {
                audits: Vec::new(),
                ref_type: momo_agent::actions::REF_TYPE_EXPRESSION,
                ref_id: chosen.expression_id,
                result_body: momo_agent::actions::expression_create_result_body(),
                result_rows: vec![
                    momo_agent::actions::action_row("이름", format!(":{}:", chosen.name)),
                    momo_agent::actions::action_row("보관", "팀 보관함에 저장했어요"),
                ],
                secret_once: None,
                next: None,
                expression: Some(ExpressionOutcome::One(json!({
                    "id": chosen.expression_id.to_string(),
                    "name": chosen.name,
                    "token": format!(":{}:", chosen.name),
                }))),
            }))
        }
        Err(error) => expression_refusal(conn, approval, input, now, error).await,
    }
}

/// Why `expression.create` refused, as the receipt the person gets: nothing spent, every candidate
/// as it was.
async fn expression_refusal(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    error: momo_expressions::Error,
) -> Result<Execution, momo_db::DbError> {
    match error {
        momo_expressions::Error::Role => {
            match role_required_refusal(
                conn,
                approval,
                input,
                now,
                Some(RequiredRole::ExpressionAdder),
            )
            .await?
            {
                Ok(decision) => Ok(Execution::Refused(decision)),
                Err(_) => Err(protocol_error("role refusal could not be built")),
            }
        }
        momo_expressions::Error::NameReserved => Ok(Execution::Refused(refusal(
            approval.id,
            input.member_id,
            "expression_name_reserved",
            "this expression name is already taken",
            StatusCode::CONFLICT,
            now,
        ))),
        momo_expressions::Error::Quota => Ok(Execution::Refused(refusal(
            approval.id,
            input.member_id,
            "expression_quota",
            "the team's expression library is full",
            StatusCode::CONFLICT,
            now,
        ))),
        momo_expressions::Error::DmUnavailable => Ok(Execution::Refused(dm_unavailable_answer(
            approval, input, now,
        ))),
        // Stale revision/hash, a candidate that is not this card's, an expired or already
        // reclaimed picture: the person's choice no longer names what is stored.
        momo_expressions::Error::Stale
        | momo_expressions::Error::Expired
        | momo_expressions::Error::NotFound
        | momo_expressions::Error::Invalid => Ok(Execution::Refused(refusal(
            approval.id,
            input.member_id,
            "expression_preview_stale",
            "the picture you chose is no longer the one stored",
            StatusCode::CONFLICT,
            now,
        ))),
        // A decision files no report.
        error @ (momo_expressions::Error::TooManyReports | momo_expressions::Error::Db(_)) => {
            Err(expression_db_error(error))
        }
    }
}

/// `expression.set.create` (ADR-0218 §12 L6): register the pictures the person kept of a set, in
/// this decision's transaction. Every proof is a read inside `decide_in_tx` and happens before its
/// first write (the add role under the catalogue lock, the card's drafts, each kept draft's revision
/// and TTL, the stored bytes hashed again); a failure is a 409/403 receipt that spends nothing and
/// leaves every picture as it was. The set id and the face come from the **resolved** card — the
/// head's own, never the stored payload's.
async fn execute_expression_set_create(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    spec: &crate::routes::actions::ExpressionSetSpec,
) -> Result<Execution, momo_db::DbError> {
    let Some(choices) = input.expression_choices.as_ref() else {
        // `expression_choice_refused` turns "approve without a choice" into a 400 before anything
        // else; reaching here would mean a person approved nothing in particular.
        return Err(protocol_error(
            "expression.set.create approved without its choices",
        ));
    };
    let actor = momo_expressions::Actor {
        workspace: input.workspace_id,
        member: input.member_id,
    };
    match momo_expressions::set_decision::decide_in_tx(
        conn,
        actor,
        approval.id,
        approval.requested_by,
        spec.set_id,
        spec.subject,
        choices,
    )
    .await
    {
        Ok(decided) => {
            let saved = decided.registered.len();
            let skipped = decided.skipped.len();
            let mut rows = vec![momo_agent::actions::action_row(
                "저장",
                format!("{saved}개"),
            )];
            if skipped > 0 {
                rows.push(momo_agent::actions::action_row(
                    "건너뜀",
                    format!("{skipped}개"),
                ));
            }
            Ok(Execution::Ran(Executed {
                audits: Vec::new(),
                ref_type: momo_agent::actions::REF_TYPE_EXPRESSION_SET,
                ref_id: decided.set_id,
                result_body: momo_agent::actions::expression_set_result_body(saved, skipped),
                result_rows: rows,
                secret_once: None,
                next: None,
                expression: Some(ExpressionOutcome::Set(json!({
                    "setId": decided.set_id.to_string(),
                    "registered": decided.registered.iter().map(|item| json!({
                        "id": item.id.to_string(),
                        "name": item.name,
                        "token": format!(":{}:", item.name),
                    })).collect::<Vec<_>>(),
                    "skipped": decided.skipped.iter().map(|skip| json!({
                        "draftId": skip.draft_id.to_string(),
                        "name": skip.name,
                        "reason": skip.reason.as_str(),
                    })).collect::<Vec<_>>(),
                }))),
            }))
        }
        Err(momo_expressions::Error::Role) => {
            match role_required_refusal(
                conn,
                approval,
                input,
                now,
                Some(RequiredRole::ExpressionAdder),
            )
            .await?
            {
                Ok(decision) => Ok(Execution::Refused(decision)),
                Err(_) => Err(protocol_error("role refusal could not be built")),
            }
        }
        Err(momo_expressions::Error::DmUnavailable) => Ok(Execution::Refused(
            dm_unavailable_answer(approval, input, now),
        )),
        // Nothing at all registers (L6.1-5): the approval stays, the person may pick differently or
        // reject.
        Err(momo_expressions::Error::NameReserved) => Ok(Execution::Refused(refusal(
            approval.id,
            input.member_id,
            "expression_name_reserved",
            "every kept name is already taken",
            StatusCode::CONFLICT,
            now,
        ))),
        Err(momo_expressions::Error::Quota) => Ok(Execution::Refused(refusal(
            approval.id,
            input.member_id,
            "expression_quota",
            "the team's expression library is full",
            StatusCode::CONFLICT,
            now,
        ))),
        // A kept picture that is not a ready draft of this card (a gray slot's made-up id included),
        // a revision or hash that is not the one shown, an expired card, a head that is no longer
        // this approval's: the **whole** decision is stale (L6.1-3).
        Err(
            momo_expressions::Error::Stale
            | momo_expressions::Error::Expired
            | momo_expressions::Error::NotFound
            | momo_expressions::Error::Invalid,
        ) => Ok(Execution::Refused(refusal(
            approval.id,
            input.member_id,
            "expression_preview_stale",
            "a picture you kept is no longer the one stored",
            StatusCode::CONFLICT,
            now,
        ))),
        Err(error @ (momo_expressions::Error::TooManyReports | momo_expressions::Error::Db(_))) => {
            Err(expression_db_error(error))
        }
    }
}

/// Which card a decision's picture choice is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChoiceCard {
    /// `expression.create`: one picture of up to four candidates (ADR-0186 v8 X8-2).
    One,
    /// `expression.set.create`: the pictures kept of a set (ADR-0218 §12 L5.4).
    Set,
    /// Every other card, workspace action or not.
    Other,
}

fn choice_card(approval: &LockedApproval) -> ChoiceCard {
    if approval.action_type != ACTION_TYPE_WORKSPACE_ACTION {
        return ChoiceCard::Other;
    }
    match approval
        .payload
        .pointer("/action/id")
        .and_then(Value::as_str)
    {
        Some(id) if id == momo_agent::actions::ACTION_EXPRESSION_CREATE => ChoiceCard::One,
        Some(id) if id == momo_agent::actions::ACTION_EXPRESSION_SET_CREATE => ChoiceCard::Set,
        _ => ChoiceCard::Other,
    }
}

/// The two choice fields of a decision request, judged against the card (ADR-0218 §12 L5.4):
///
/// | card | approving | `expressionChoice` | `expressionChoices` |
/// |---|---|---|---|
/// | `expression.create` | yes | required | not allowed |
/// | `expression.set.create` | yes | not allowed | required |
/// | anything else, or a rejection | | not allowed | not allowed |
///
/// A field that is there and has no place is `expression_choice_not_allowed` (both together always
/// are: one of them has none); only then a field that is missing is `expression_choice_required`.
/// An old client that does not know the set card sends neither and gets the second, with nothing
/// spent. `None` = fine.
fn expression_choice_refused(
    single: bool,
    list: bool,
    card: ChoiceCard,
    approve: bool,
) -> Option<&'static str> {
    let (single_allowed, list_allowed) = match (card, approve) {
        (ChoiceCard::One, true) => (true, false),
        (ChoiceCard::Set, true) => (false, true),
        _ => (false, false),
    };
    if (single && !single_allowed) || (list && !list_allowed) {
        return Some("expression_choice_not_allowed");
    }
    if (single_allowed && !single) || (list_allowed && !list) {
        return Some("expression_choice_required");
    }
    None
}

/// `channel.member.add` (증보 V1/V6): seat each resolved member as `member`, as
/// the approver. A member who is already live in the channel is **skipped, not
/// re-added**: the upsert rewrites the role, so re-adding would quietly demote a
/// channel admin or owner to `member`.
async fn execute_channel_member_add(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    channel: &ResolvedChannel,
    members: &[ResolvedMember],
    already_in: &[Uuid],
) -> Result<Execution, momo_db::DbError> {
    let mut audits = Vec::new();
    let mut added = 0usize;
    // Inserted in id order: two approvals that share members must take their
    // row locks in the same order or they can deadlock.
    let mut ordered: Vec<&ResolvedMember> = members.iter().collect();
    ordered.sort_by_key(|member| member.id);
    for member in ordered {
        if already_in.contains(&member.id) {
            continue;
        }
        // This card asks for a seat and says nothing of a connection, so it approves none (ADR-0162
        // 증보 20 SY4): an outside agent's first call here still asks.
        let seat = Seat {
            workspace_id: input.workspace_id,
            channel_id: channel.id,
            agent_member_id: member.id,
            actor_member_id: input.member_id,
            via_token_id: input.via_token_id,
        };
        end_before_seat_in_tx(conn, &seat).await?;
        add_channel_member_in_tx(conn, input.workspace_id, channel.id, member.id, "member")
            .await?
            .ok_or_else(|| protocol_error("a resolved member could not be added"))?;
        added += 1;
        audits.push(
            AuditEntry::new(input.workspace_id, AUDIT_CHANNEL_MEMBER_ADDED)
                .by(input.member_id)
                .about(member.id)
                .target("channel", channel.id)
                .via_token(input.via_token_id)
                .run(approval.run_id)
                .with_schema(
                    AUDIT_CHANNEL_MEMBER_ADDED_SCHEMA,
                    json!({
                        "channel_id": channel.id.to_string(),
                        "role": "member",
                        "via_agent": approval.requested_by.to_string(),
                        "approval_id": approval.id.to_string(),
                    }),
                ),
        );
    }
    let skipped = members.len() - added;
    Ok(Execution::Ran(Executed {
        audits,
        ref_type: REF_TYPE_CHANNEL,
        ref_id: channel.id,
        result_body: channel_member_add_result_body(&channel.name, added, skipped),
        result_rows: channel_member_add_rows(
            &channel.name,
            &channel.kind,
            channel.member_count + added as i64,
            &members
                .iter()
                .filter(|member| !already_in.contains(&member.id))
                .map(ResolvedMember::card_label)
                .collect::<Vec<_>>(),
            skipped,
        ),
        secret_once: None,
        next: None,
        expression: None,
    }))
}

/// `message.pin` / `message.unpin` (ADR-0186 증보 v5 U-e): the pin a person does by hand, done
/// **as the approver**, by the very function their own pin calls ([`set_pin_in_tx`]).
///
/// So the guards are theirs and not a copy: the approver must be a live member of the message's
/// channel, a deleted message cannot be pinned, a channel holds 100, and the broadcast
/// (`message.pinned` / `message.unpinned`) is the one every client already applies. `pinned_by`
/// is the approver; that an agent proposed it is in the audit, never in the pin.
///
/// The resolver (re-run just before this, with the message row locked `FOR UPDATE` and the body
/// hashed under that lock) has already proved that the message is still the one the card quoted,
/// so nothing can change it between that read and this pin.
///
/// Every refusal `set_pin_in_tx` makes — not a member, a full channel, a tombstone — is the
/// card's one word for a stale proposal, `action_args_invalid`, and it returns before the
/// function's first write: **the approval is not consumed**. A message already in the asked
/// state is a success that changes nothing (as it is for a person), and writes no pin audit
/// row, because nothing happened.
async fn execute_message_pin(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    change: PinAction,
    message: &ResolvedMessage,
) -> Result<Execution, momo_db::DbError> {
    let delta = match set_pin_in_tx(
        conn,
        input.workspace_id,
        message.id,
        input.member_id,
        change,
    )
    .await?
    {
        Ok(delta) => delta,
        // ADR-0241 D6 (#8175): not a stale proposal. It stands, and can be approved once the room takes something new.
        Err(momo_messaging::InteractionRefused::DmUnavailable) => {
            return Ok(Execution::Refused(dm_unavailable_answer(
                approval, input, now,
            )))
        }
        Err(_) => {
            return Ok(Execution::Refused(args_invalid_refusal(
                approval, input, now,
            )))
        }
    };
    let unpin = change == PinAction::Unpinned;
    let mut audits = Vec::new();
    if delta.changed {
        // The same row, from the same builder, a person's own pin writes — plus who proposed it
        // and which approval it was. Ids only: not a word of the message.
        audits.push(crate::routes::messages::interaction_audit_entry(
            input.workspace_id,
            delta.channel_id,
            message.id,
            input.member_id,
            input.via_token_id,
            &format!("message.{}", delta.action.as_wire_label()),
            &[
                ("via_agent", approval.requested_by),
                ("approval_id", approval.id),
            ],
        ));
    }
    let pinned_after = message.card.pinned_count
        + match (delta.changed, unpin) {
            (true, false) => 1,
            (true, true) => -1,
            (false, _) => 0,
        };
    Ok(Execution::Ran(Executed {
        audits,
        ref_type: REF_TYPE_MESSAGE,
        ref_id: message.id,
        result_body: momo_agent::actions::message_pin_result_body(unpin, delta.changed, message.id),
        result_rows: momo_agent::actions::message_pin_result_rows(&message.card, pinned_after),
        secret_once: None,
        next: None,
        expression: None,
    }))
}

/// `invite.create`: mint the code as the approver and put the link where [`SecretRoute`] says —
/// the response's `secretOnce` (the original shape), the proposing agent's claim (decided by the
/// tail; the executor still hands the value to it as `secretOnce`), or, for a card the team AI
/// raised, **the conversation** (ADR-0201 증보 v3 B4-2): one message by the helper, in the same
/// transaction, whose body the server composes. In that last case the link is a local of this
/// function: it is written into that one message and is in no `Executed` field.
///
/// A conversation that takes nothing new (ADR-0241 D6, #8175) takes no link either. The person who approved it gets it in
/// `secretOnce`, once, and it is written nowhere.
#[allow(clippy::too_many_arguments)]
async fn execute_invite_create(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
    route: SecretRoute,
    role: &'static str,
    max_uses: i32,
    expires_in_days: Option<i64>,
) -> Result<Execution, momo_db::DbError> {
    let to_conversation = route == SecretRoute::Conversation;
    // ---- can this server address its own link? -----------------------------
    //
    // Judged before the mint, not after. A code exists exactly once, in the
    // response that carries it (D4), so minting one we cannot put in a link
    // would burn an invite nobody could ever use and leave a row in
    // `invite_code` that no person asked for. Specific to this action: the
    // other actions mint nothing a link could carry.
    let Some(origin) = input.public_origin else {
        return Ok(Execution::Refused(refusal(
            approval.id,
            input.member_id,
            "public_origin_unavailable",
            "this instance cannot address its own invite links",
            StatusCode::CONFLICT,
            now,
        )));
    };

    // The link goes into the conversation the request came from, authored by the helper. Judged
    // before the mint for the reason the origin is: a code that exists once, with nowhere to be
    // posted, is an invite nobody can use and a row nobody asked for. A helper that has since left
    // the conversation makes the card stale (409, the approval stays pending and can be rejected).
    if to_conversation
        && !is_active_channel_member_in_tx(conn, approval.channel_id, approval.requested_by).await?
    {
        return Ok(Execution::Refused(args_invalid_refusal(
            approval, input, now,
        )));
    }

    let now_ms = now.timestamp_millis();
    let order = InviteOrder {
        role,
        max_uses,
        expires_at_ms: expires_in_days.map(|days| now_ms + days * 86_400_000),
        // Nobody said how its card should read: the approver is not the one who hands it out.
        card: InviteCard::default(),
    };
    // **The approver's name on the row**, not the agent's. `invite_code.
    // created_by` is who is accountable for this link existing, and whose standing it
    // hangs on (ADR-0243 D3). The gate above and the resolver have asked both questions
    // of this card already; the function that makes the invite has the last word.
    let created = match create_invite(conn, input.workspace_id, input.member_id, order).await? {
        Ok(created) => created,
        Err(
            InviteOrderRefused::NotMember
            | InviteOrderRefused::AdminRequired
            | InviteOrderRefused::OwnerRequired,
        ) => {
            let role = action_required_role(&approval.payload);
            return match role_required_refusal(conn, approval, input, now, role).await? {
                Ok(decision) => Ok(Execution::Refused(decision)),
                Err(_) => Err(protocol_error("a role refusal is a decision")),
            };
        }
        Err(InviteOrderRefused::Spec(_)) => {
            return Ok(Execution::Refused(
                args_invalid_refusal_in_tx(conn, approval, input, now).await?,
            ));
        }
    };

    // base64url by construction (`momo_generate_invite_code`, 003). Checked
    // rather than escaped: an unsafe code means the generator changed, and
    // quietly percent-encoding it would hide that while producing a link whose
    // text no longer matches the code a person may type by hand.
    if !created.code.bytes().all(is_url_safe_code_byte) {
        return Err(protocol_error("minted invite code is not url-safe"));
    }
    let join_url = format!("{origin}/join?code={}", created.code);

    // UTC, like every other date this server renders. A client that wants the
    // reader's own calendar day formats it from the invite row; the card's row
    // is the server's statement about the instant it wrote.
    let expires_on = chrono::DateTime::from_timestamp_millis(created.invite.expires_at_ms)
        .ok_or_else(|| protocol_error("minted invite has an unrepresentable expiry"))?
        .format("%Y-%m-%d")
        .to_string();

    let audit = AuditEntry::new(input.workspace_id, INVITE_CREATED_AUDIT_ACTION)
        .by(input.member_id)
        .target("invite_code", created.invite.id)
        .via_token(input.via_token_id)
        .run(approval.run_id)
        .with_schema(
            INVITE_CREATED_AUDIT_SCHEMA,
            // The REST route's two fields plus this path's provenance. Role and
            // reach only — never the code, never its hash, never the preview
            // (`routes::invites::create`'s discipline, and an audit row is read
            // by more people than a response is).
            json!({
                "role": role,
                "max_uses": max_uses,
                "via_agent": approval.requested_by.to_string(),
                "approval_id": approval.id.to_string(),
            }),
        );

    let posted = if to_conversation {
        // The proposer's connection first, the channel's sequence after — the order every
        // decision keeps (see `wake_proposer_in_tx`). The tail calls it again; it is idempotent,
        // and for the helper (a managed agent with no hosted connection) it writes nothing.
        wake_proposer_in_tx(conn, approval).await?;
        post_invite_link_message_in_tx(conn, approval, &join_url).await?
    } else {
        false
    };
    let secret_once = (!posted).then(|| SecretOnceDto {
        kind: SECRET_ONCE_INVITE_LINK.to_string(),
        value: join_url,
        expires_at_ms: created.invite.expires_at_ms,
    });

    Ok(Execution::Ran(Executed {
        audits: vec![audit],
        ref_type: REF_TYPE_INVITE,
        ref_id: created.invite.id,
        result_body: invite_result_body(
            role,
            max_uses,
            expires_in_days.unwrap_or(DEFAULT_INVITE_EXPIRES_IN_DAYS),
        ),
        result_rows: invite_result_rows(role, &expires_on),
        secret_once,
        next: Some(INVITE_RESULT_NEXT),
        expression: None,
    }))
}

/// The one message that carries a team-AI invite link (ADR-0201 증보 v3 B4-2): authored by the
/// helper (`approval.requested_by`), written into the channel the request came from
/// (`approval.channel_id`), through the ordinary send spine — `channel_seq` bump, `message` INSERT
/// and the outbox event in the caller's transaction, so it exists exactly when the invite does.
///
/// * The body is the server's sentence and the link ([`momo_messaging::invite_link::body`]); the
///   props are the marker and carry no link. Nothing a model wrote is in either.
/// * It is its own `client_msg_id`, so a retry posts one message, not two.
/// * **No link preview**: the body matches `https?://`, so a trigger has queued an unfurl job, and
///   the unfurl worker would fetch the join URL and keep what came back. The tombstone planted here
///   (the one `suppressUnfurl` plants) makes the worker skip it, so the link is in no
///   `message_unfurl` row and no cache.
///
/// `false`: the conversation takes nothing new (ADR-0241 D6, #8175), and there is no message.
async fn post_invite_link_message_in_tx(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    link: &str,
) -> Result<bool, momo_db::DbError> {
    // #4646 (ADR-0148 증보, ADR-0186 증보 v6 R-c): a line written after the card stood follows the
    // **card row's** `root_id`, so the link lands in the thread the approval was decided in even when
    // the request that raised it was deleted since. A card with no row on file (the approval has no
    // `request_message_id`) leaves it in the main flow, where it always went.
    let card_root = match approval.request_message_id {
        Some(card) => momo_messaging::find_message_in_tx(conn, approval.channel_id, card)
            .await?
            .and_then(|card| card.root_id),
        None => None,
    };
    let sent = send_thread_notice_or_skip_in_tx(
        conn,
        approval.workspace_id,
        NewMessage {
            channel_id: approval.channel_id,
            author_member_id: approval.requested_by,
            message_type: MessageType::Text,
            body: Some(momo_messaging::invite_link::body(link)),
            props: momo_messaging::invite_link::props(),
            root_id: card_root,
            reply_to_id: None,
            client_msg_id: Some(invite_link_client_msg_id(approval.id)),
            run_id: Some(approval.run_id),
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;
    let Some(sent) = sent else {
        return Ok(false);
    };
    momo_unfurl::plant_tombstone_in_tx(
        conn,
        approval.workspace_id,
        sent.message.id,
        approval.requested_by,
    )
    .await?;
    Ok(true)
}

/// `payload.action.args`, or a value the normaliser will refuse.
///
/// Returning `&Value::Null` rather than defaulting to `{}` keeps a payload with
/// no args from being read as "all defaults": a proposal always writes the
/// normalised object, so its absence is corruption, not brevity.
fn proposed_args(payload: &Value) -> &Value {
    payload
        .get("action")
        .and_then(|action| action.get("args"))
        .unwrap_or(&Value::Null)
}

/// base64url, the alphabet `momo_generate_invite_code` produces.
pub(crate) fn is_url_safe_code_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'
}

/// The absolute origin an invite link points at (ADR-0186 부록 C).
///
/// ## Why this is not simply `MOMO_PUBLIC_BASE_URL`
///
/// The brief pointed at 「초대 redeem 라우트가 쓰는 공개 사이트 주소 정본」, and
/// there is no such thing: the redeem route builds no URL (the web client
/// assembles its own from `resolveServerBaseUrl`, `IssuedInviteCard.tsx:39`),
/// and #1926's `OORT_SITE_ADDRESS` is a Caddy template env this process never
/// reads. So this resolves the two sources that **do** exist, in the order that
/// makes a self-hosted instance work out of the box:
///
/// 1. `MOMO_PUBLIC_BASE_URL`, when the operator set it to an absolute https
///    origin. It is stored on [`T3Settings`] because T3 needed it first, and is
///    read here **without** consulting `T3Settings::enabled` — the operator's
///    answer to "what is this deployment's public address" does not become
///    untrue when oort Cloud is off, which is the default.
/// 2. otherwise the request's own origin, by the ADR-0167 trust boundary
///    ([`derive_same_origin_http_base`]) — the same `Host` + `X-Forwarded-Proto`
///    derivation the realtime advertisement and the Drive capability URL use,
///    including its Host validation. That is correct for the canonical
///    deployment, where one Caddy site serves the SPA at `/` and the API at
///    `/v1` (`infra/rust/Caddyfile`), so the link a decider is handed is the
///    address they are already looking at.
///
/// `None` only when both fail, which needs an HTTP/1.1 request with no usable
/// `Host` at all. The executor answers that with a refusal rather than a link.
/// The page that link opens asks the same question (ADR-0243 D1), and does without
/// its picture's address.
pub(crate) fn invite_link_origin(settings: &T3Settings, headers: &HeaderMap) -> Option<String> {
    if let Some(configured) = settings.ready_public_base_url() {
        return Some(configured);
    }
    let forwarded_proto = headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok());
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    derive_same_origin_http_base(forwarded_proto, host, None).ok()
}

/// Rejected: end the parked run, wake the proposer, and end the activity rail.
/// The caller then settles the original card (ADR-0186 v6 R-b), preserving
/// connection-before-card lock order. No standalone result line is written.
async fn reject_run(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    _decided_by: Uuid,
    reason: Option<&str>,
    _now: chrono::DateTime<Utc>,
) -> Result<(), momo_db::DbError> {
    // ADR-0162 증보 5 G4 — a rejected in-place channel grant ends the held run
    // with its own code and tells the person who called, in words, why nothing
    // happened; a tool-call rejection keeps its sentence.
    let in_place = momo_agent::in_place_grant::is_in_place_grant(&approval.payload);
    let code = if in_place {
        momo_agent::in_place_grant::IN_PLACE_GRANT_REJECTED_CODE
    } else {
        "approval_rejected"
    };
    let ended = end_parked_run_in_tx(
        conn,
        approval.run_id,
        RunStatus::Cancelled,
        &json!({
            "code": code,
            "approval_id": approval.id.to_string(),
            "reason": reason,
        }),
    )
    .await?;
    if !ended {
        return Ok(());
    }
    // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx.
    momo_messaging::status_reaction::on_run_terminal_in_tx(
        conn,
        approval.workspace_id,
        approval.run_id,
    )
    .await?;

    // ADR-0186 증보 v5 U-f — the proposer's inbox hears the rejection too, and
    // **before** the outcome line below (`wake_proposer_in_tx` says why). Behind
    // the `ended` guard: a run a person cancelled first already wrote its own
    // reference, and a decision that moved nothing announces nothing.
    wake_proposer_in_tx(conn, approval).await?;

    // The rail hears it (goal SRV-B3c). A parked run renders as 승인 대기, not
    // 작업 중 — but it is still an entry in the client's run table, and a
    // rejection that published nothing would leave it there until the 120s
    // zombie sweep. `ended` guards this: the frame follows the row, so a
    // decision that transitioned nothing announces nothing.
    emit_terminal_agent_status(
        conn,
        approval.workspace_id,
        approval.channel_id,
        approval.requested_by,
        approval.run_id,
        RunStatus::Cancelled,
    )
    .await?;

    Ok(())
}

/// A click that arrived after the deadline (Swift `recordExpiredClick`
/// :894-977).
///
/// It **settles** rather than merely refusing: the approval becomes `expired`,
/// the run `timed_out`, and both the ledger row and the audit row are written.
/// The audit actor is NULL — nobody decided this, the clock did.
#[allow(clippy::too_many_arguments)]
async fn settle_expired(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    member_id: Uuid,
    via_token_id: Option<Uuid>,
    credential_via: Option<&'static str>,
    approve: bool,
    client_decision_id: Uuid,
    control_id: Option<Uuid>,
    message_refs_enabled: bool,
) -> Result<Decision, momo_db::DbError> {
    let now = Utc::now();
    // Swift :201-210. A spawn whose card expired is **denied**, not left
    // pending: the control row is what a host would consume, and an expired
    // approval that left it dispatchable would be a deadline that bounds the
    // inbox but not the machine.
    if let Some(control_id) = control_id {
        momo_t3::work_control::apply_spawn_approval_decision_in_tx(
            conn,
            approval.workspace_id,
            approval.id,
            control_id,
            false,
        )
        .await
        .map_err(control_failure)?;
    }
    let reason = "Approval expired before a human decision.";
    let receipt = decision_receipt(approval.id, "expired", None, now, Some(reason));
    let event = decision_event_payload(approval, "expired", None, now, Some(reason));

    if !mark_approval_expired_in_tx(conn, approval.id, now, reason).await? {
        return Err(protocol_error("approval is no longer pending"));
    }
    momo_outbox::enqueue_approval_resolved_in_tx(
        conn,
        approval.workspace_id,
        approval.id,
        approval.channel_id,
        "expired",
        now,
        momo_outbox::lifecycle_events_enabled_from_env(),
    )
    .await?;
    expire_run(conn, approval).await?;
    if let Some(message_id) = approval.request_message_id {
        let outcome = approval_card_outcome(approval, "expired", None, now, None);
        settle_approval_card_in_tx(
            conn,
            approval.workspace_id,
            message_id,
            &outcome.patch,
            &outcome.body,
            outcome.notify_requester,
            EditedFrameRefs::IncludeIfEnabled(message_refs_enabled),
        )
        .await?;
    }

    record_decision_in_tx(
        conn,
        approval.workspace_id,
        approval.id,
        client_decision_id,
        member_id,
        approve,
        "expired",
        Some(reason),
        &receipt,
    )
    .await?;

    write_audit(
        conn,
        &AuditEntry::new(approval.workspace_id, "approval.expired")
            .about(approval.requested_by)
            .target("approval", approval.id)
            .via_token(via_token_id)
            .run(approval.run_id)
            .with_schema(
                TOOL_AUDIT_SCHEMA,
                momo_agent::initiative::decision_audit_detail(
                    approval,
                    stamp_via(credential_via, event.clone()),
                ),
            ),
    )
    .await?;

    let frame = decision_frame_in_tx(
        conn,
        approval.workspace_id,
        approval,
        "expired",
        &event,
        now,
    )
    .await?;
    emit_outbox(
        &mut *conn,
        approval.workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &frame,
        Some(approval.channel_id),
    )
    .await?;

    Ok(Decision {
        receipt,
        status: StatusCode::CONFLICT,
        secret_once: None,
    })
}

/// The run half of an expiry, shared with the sweep's semantics.
///
/// The terminal frame (goal SRV-B3c) is emitted **here** rather than at the call
/// site so that "the run ended" and "the rail was told" cannot come apart in one
/// of the two expiry paths — this is the same reason the transition itself is a
/// shared function instead of two copies of the same `UPDATE`.
pub(crate) async fn expire_run(
    conn: &mut PgConnection,
    approval: &LockedApproval,
) -> Result<bool, momo_db::DbError> {
    let ended = end_parked_run_in_tx(
        conn,
        approval.run_id,
        RunStatus::TimedOut,
        &json!({
            "code": "approval_expired",
            "approval_id": approval.id.to_string(),
        }),
    )
    .await?;
    if ended {
        // ADR-0200 증보 8 L4 (#6067): the eye comes off (a success adds the check) — same tx.
        momo_messaging::status_reaction::on_run_terminal_in_tx(
            conn,
            approval.workspace_id,
            approval.run_id,
        )
        .await?;
        emit_terminal_agent_status(
            conn,
            approval.workspace_id,
            approval.channel_id,
            approval.requested_by,
            approval.run_id,
            RunStatus::TimedOut,
        )
        .await?;
    }
    Ok(ended)
}

// ---------------------------------------------------------------------------
// ADR-0125 D6-A — the host the approver chose (#1114)
// ---------------------------------------------------------------------------

/// ADR-0188 D3 — the host a decision is **about**: 「판정 기준은 최종 선택
/// host다. host 선택이 있으면 선택된 host의 소유자가 기준이다」.
///
/// * **Approving** — the host the spawn will finally run on: the approver's
///   pick, else the card's default. That is exactly what [`resolve_host_choice`]
///   already settled and judged eligible, so it is read from there rather than
///   recomputed.
/// * **Rejecting** — nothing will run, so it is the host **the card** points at:
///   its default, else the host the request itself named
///   ([`momo_agent::approval::requested_execution_host`] — a tool-path card can
///   pre-select nothing).
///   The decider's pick is **ignored** (ADR-0188 R0.1, #2582). It chooses
///   nothing on a rejection, so all it could still choose is which ownership
///   rule applies — and a team box is a selectable candidate on every card, so
///   honouring it let a colleague settle a card sitting on somebody's laptop by
///   "picking" the VPS while saying no.
/// * `None` for an approval that asks no host question — every approval that is
///   not a spawn. ADR-0188 D3 says nothing about who decides those.
fn decision_reference_host(
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    host_choice: &HostChoice,
) -> Option<Uuid> {
    if input.approve {
        return host_choice.selected;
    }
    // The card's own host: `reference_execution_host` is the one definition, shared
    // with the push judgment (ADR-0204 D7) so the notification wakes the owner of
    // the very machine this rejection would be judged against.
    reference_execution_host(&approval.payload)
}

/// `execution.tool` — the tool a spawn card asks to start, as
/// `momo_t3::work_control::spawn_execution_object` writes it beside the host
/// candidates on both producers (the REST ledger and the `work.session.spawn`
/// tool).
fn spawn_execution_tool(payload: &Value) -> Option<&str> {
    payload
        .get("execution")
        .and_then(|execution| execution.get("tool"))
        .and_then(Value::as_str)
}

/// The outcome of judging a decision's host selection.
struct HostChoice {
    /// The host the spawn will actually run on, or `None` when this approval
    /// asks no host question at all.
    selected: Option<Uuid>,
}

/// Judge the approver's host pick against the very list the card published.
///
/// Three checks, in this order and all **before the first write**:
///
/// 1. a `hostId` on an approval that offers no picker is a 400 — the client is
///    answering a question this card did not ask, and silently ignoring it would
///    let a person believe they had chosen something;
/// 2. the pick must be one of the candidates this approval published as
///    `selectable`. Reading the stored list rather than recomputing one is what
///    guarantees the gate and the picker agree — a recomputed list could differ
///    from the rows the human actually saw;
/// 3. the pick must **still** be eligible now. The card may be hours old, and a
///    host can be revoked, go offline, or change hands in between; step 2 alone
///    would dispatch to a laptop that closed.
///
/// The session owner every check is made for is the **agent's owner human**, not
/// the approver: a spawned session belongs to the person the agent acts for
/// (Swift `createControl` binds `sessionOwnerMemberID = binding.ownerHumanID`),
/// so the candidate list is stable from the moment the card is drawn and does
/// not depend on which colleague happens to tap approve.
async fn resolve_host_choice(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    input: &DecisionInput<'_>,
    now: chrono::DateTime<Utc>,
) -> Result<Result<HostChoice, Decision>, momo_db::DbError> {
    let offers_choice = offers_host_choice(&approval.payload);
    if !offers_choice {
        if input.selected_host_id.is_some() {
            return Ok(Err(refusal(
                approval.id,
                input.member_id,
                "bad_request",
                "this approval does not offer a host choice",
                StatusCode::BAD_REQUEST,
                now,
            )));
        }
        return Ok(Ok(HostChoice { selected: None }));
    }

    let selected = input
        .selected_host_id
        .or_else(|| default_execution_host(&approval.payload));

    // A rejection needs no host: nothing will run.
    if !input.approve {
        return Ok(Ok(HostChoice { selected: None }));
    }

    let Some(selected) = selected else {
        return Ok(Err(refusal(
            approval.id,
            input.member_id,
            "conflict",
            "no eligible work host is available for this spawn",
            StatusCode::CONFLICT,
            now,
        )));
    };
    if let Some(chosen) = input.selected_host_id {
        if !selectable_host_ids(&approval.payload).contains(&chosen) {
            return Ok(Err(refusal(
                approval.id,
                input.member_id,
                "forbidden",
                "selected host is not one of this approval's candidates",
                StatusCode::FORBIDDEN,
                now,
            )));
        }
    }

    let owner_member_id = match momo_t3::work_control::agent_owner_human_in_tx(
        conn,
        approval.workspace_id,
        approval.requested_by,
    )
    .await
    .map_err(control_failure)?
    {
        Some(owner) => owner,
        None => {
            return Ok(Err(refusal(
                approval.id,
                input.member_id,
                "conflict",
                "the requesting agent has no active human owner",
                StatusCode::CONFLICT,
                now,
            )))
        }
    };
    if let Some(reason) =
        spawn_host_ineligible_reason_in_tx(conn, approval.workspace_id, selected, owner_member_id)
            .await
            .map_err(control_failure)?
    {
        return Ok(Err(refusal(
            approval.id,
            input.member_id,
            "conflict",
            &format!("selected work host is unavailable: {reason}"),
            StatusCode::CONFLICT,
            now,
        )));
    }

    Ok(Ok(HostChoice {
        selected: Some(selected),
    }))
}

/// Carry a control-ledger failure across the `T3Error` → `DbError` seam.
///
/// The decision transaction speaks `DbError` because nothing else it touches is
/// a T3 lifecycle object. A ledger failure has to **roll the decision back** —
/// an approval marked `approved` whose control never dispatched is the worst of
/// both answers — and `Err(DbError)` is the only channel that rolls back here
/// (`Ok(Err(_))` commits, which is why every rejection above is returned before
/// the first write). So the `Db` arm passes through and everything else becomes
/// a protocol error carrying the ledger's own sentence.
fn control_failure(error: momo_t3::T3Error) -> momo_db::DbError {
    match error {
        momo_t3::T3Error::Db(inner) => inner,
        other => protocol_error(&other.to_string()),
    }
}

fn protocol_error(message: &str) -> momo_db::DbError {
    momo_db::DbError::Sqlx(momo_db::sqlx::Error::Protocol(message.to_string()))
}

/// The card of a request for an agent that is over, still open when somebody pressed it (ADR-0217 증보 2, #8126): it
/// closes as the request's other cards did, and nobody is written down as having decided it.
async fn close_admission_card_left_open_in_tx(
    conn: &mut PgConnection,
    approval: &LockedApproval,
    now: chrono::DateTime<Utc>,
    state: &AppState,
) -> Result<(), momo_db::DbError> {
    let workspace_id = approval.workspace_id;
    momo_agent::cancel_pending_approval_in_tx(conn, workspace_id, approval.id, now).await?;
    momo_outbox::enqueue_approval_resolved_in_tx(
        conn,
        workspace_id,
        approval.id,
        approval.channel_id,
        "cancelled",
        now,
        state.lifecycle_events_enabled || momo_outbox::lifecycle_events_enabled_from_env(),
    )
    .await?;
    if let Some(message_id) = approval.request_message_id {
        let patch = decided_props_patch("cancelled", None, now, None);
        patch_and_prune_message_props_in_tx(
            conn,
            workspace_id,
            message_id,
            &patch,
            &[LAST_ATTEMPT_PROPS_KEY],
        )
        .await?;
        announce_card_edit(conn, workspace_id, message_id, state.message_refs_enabled).await?;
    }
    Ok(())
}

/// An expected refusal: a receipt shaped like a decision, carrying the HTTP
/// status that names why (Swift `expectedFailure` :1032-1049).
///
/// Swift answers refusals with a receipt body rather than the API's error
/// envelope, and that is kept: the mobile client decodes one shape for every
/// outcome of a tap, so a 409 renders "이미 처리된 요청입니다" instead of falling
/// into a generic error path.
fn dm_admission_refusal(
    approval_id: Uuid,
    member_id: Uuid,
    reason: super::dm_agents::VoteRefusal,
    now: chrono::DateTime<Utc>,
) -> Decision {
    match reason {
        super::dm_agents::VoteRefusal::Forbidden => refusal(
            approval_id,
            member_id,
            "forbidden",
            "only the named DM participant may decide an unchanged request",
            StatusCode::FORBIDDEN,
            now,
        ),
        super::dm_agents::VoteRefusal::Invalid => refusal(
            approval_id,
            member_id,
            "args_invalid",
            "only the named DM participant may decide an unchanged request",
            StatusCode::FORBIDDEN,
            now,
        ),
        // What an already cancelled approval answers above: the card is over, and so is the press.
        super::dm_agents::VoteRefusal::Over => Decision::ok(decision_receipt(
            approval_id,
            "cancelled",
            None,
            now,
            Some("approval is already cancelled"),
        )),
        super::dm_agents::VoteRefusal::MemberCap => refusal(
            approval_id,
            member_id,
            "action_args_invalid",
            "direct message active member limit reached (max 10)",
            StatusCode::CONFLICT,
            now,
        ),
        super::dm_agents::VoteRefusal::Unavailable => refusal(
            approval_id,
            member_id,
            momo_messaging::DM_UNAVAILABLE_CODE,
            momo_messaging::DM_UNAVAILABLE_MESSAGE,
            StatusCode::CONFLICT,
            now,
        ),
    }
}

fn refusal(
    approval_id: Uuid,
    member_id: Uuid,
    status: &str,
    reason: &str,
    http_status: StatusCode,
    now: chrono::DateTime<Utc>,
) -> Decision {
    Decision {
        receipt: decision_receipt(approval_id, status, Some(member_id), now, Some(reason)),
        status: http_status,
        // A refusal mints nothing, so there is nothing to show once.
        secret_once: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `nextCursor` is a position and nothing else: it round-trips to the microsecond
    /// (two approvals that moved in the same millisecond must still be told apart), and
    /// everything that is not exactly `{microseconds}:{uuid}` is refused, as is a time
    /// Postgres cannot hold — so a bad token is a 400 and never a bind error.
    #[test]
    fn a_cursor_round_trips_to_the_microsecond_and_nothing_else_decodes() {
        let cursor = ApprovalCursor {
            at: chrono::DateTime::from_timestamp_micros(1_761_900_000_123_457).expect("time"),
            id: Uuid::parse_str("0199aa11-0000-7000-8000-00000000000b").expect("id"),
        };
        assert_eq!(decode_cursor(&encode_cursor(&cursor)), Some(cursor));
        let other = ApprovalCursor {
            at: chrono::DateTime::from_timestamp_micros(1_761_900_000_123_458).expect("time"),
            ..cursor
        };
        assert_ne!(
            encode_cursor(&cursor),
            encode_cursor(&other),
            "one microsecond apart is two positions"
        );

        let id = cursor.id;
        for bad in [
            String::new(),
            "not base64 !!".to_string(),
            URL_SAFE_NO_PAD.encode("nope"),
            URL_SAFE_NO_PAD.encode("1:nope"),
            URL_SAFE_NO_PAD.encode(format!("nope:{id}")),
            URL_SAFE_NO_PAD.encode(format!("-1:{id}")),
            URL_SAFE_NO_PAD.encode(format!("99999999999999999:{id}")),
            URL_SAFE_NO_PAD.encode(vec![0xff, 0xfe]),
        ] {
            assert_eq!(decode_cursor(&bad), None, "{bad:?}");
        }
    }

    /// `deliverSecretToAgent` truth table (ADR-0186 증보 v3, security review of
    /// #3795): honoured only when approving a workspace action that offers
    /// opt-in delivery — every other cell is a refusal. The `offers_opt_in` row
    /// is exercised here because no registry action occupies it yet.
    #[test]
    fn the_deliver_flag_is_honoured_in_exactly_one_cell() {
        for action_type in [ACTION_TYPE_WORKSPACE_ACTION, "tool_call"] {
            for approve in [true, false] {
                for offers in [true, false] {
                    let honoured = !deliver_flag_refused(true, action_type, approve, offers);
                    assert_eq!(
                        honoured,
                        action_type == ACTION_TYPE_WORKSPACE_ACTION && approve && offers,
                        "{action_type} approve={approve} offers={offers}"
                    );
                    // Not asking is never a refusal.
                    assert!(!deliver_flag_refused(false, action_type, approve, offers));
                }
            }
        }
    }

    /// #6137 (ADR-0218 §19 Y2.1 ② · YA11): `keepAllowing` is honoured in exactly one cell — approving an
    /// `expression.create` card with a picture chosen in the app, not a link to fetch, not through the lock
    /// screen, on a card an agent raised. A set card, every other card, a rejection, a link, the lock
    /// screen and the team AI's card are each a refusal; not asking is never one.
    #[test]
    fn keep_allowing_is_honoured_in_exactly_one_cell() {
        for card in [ChoiceCard::One, ChoiceCard::Set, ChoiceCard::Other] {
            for approve in [true, false] {
                for link in [true, false] {
                    for lock_screen in [true, false] {
                        for team_ai in [true, false] {
                            let honoured = !keep_allowing_refused(
                                true,
                                card,
                                approve,
                                link,
                                lock_screen,
                                team_ai,
                            );
                            assert_eq!(
                                honoured,
                                card == ChoiceCard::One && approve && !link && !lock_screen && !team_ai,
                                "{card:?} approve={approve} link={link} lock={lock_screen} team_ai={team_ai}"
                            );
                            assert!(!keep_allowing_refused(
                                false,
                                card,
                                approve,
                                link,
                                lock_screen,
                                team_ai
                            ));
                        }
                    }
                }
            }
        }
    }

    /// The connection a 「계속 허용」 pins is the one the server wrote on the card: an unasked card's
    /// `initiative.connection_id` first, a proposal's `pins.hostedConnection` otherwise, none for a card
    /// that names neither.
    #[test]
    fn the_kept_grant_pins_the_cards_own_connection() {
        let unasked = Uuid::from_u128(7);
        let proposed = Uuid::from_u128(9);
        assert_eq!(
            card_hosted_connection(
                &json!({"initiative": {"connection_id": unasked.to_string()},
                                           "action": {"pins": {"hostedConnection": proposed.to_string()}}})
            ),
            Some(unasked)
        );
        assert_eq!(
            card_hosted_connection(
                &json!({"action": {"pins": {"hostedConnection": proposed.to_string()}}})
            ),
            Some(proposed)
        );
        assert_eq!(
            card_hosted_connection(&json!({"action": {"pins": {}}})),
            None
        );
    }

    /// No registry action opts in during P0, so the payload reader says no for
    /// every real, unknown and absent id.
    #[test]
    fn nothing_offers_opt_in_delivery_in_p0() {
        for payload in [
            json!({"action": {"id": "invite.create"}}),
            json!({"action": {"id": "no.such.action"}}),
            json!({}),
        ] {
            assert!(!payload_offers_opt_in_delivery(&payload), "{payload}");
        }
    }

    /// ADR-0201 증보 v3 B4-2: the approver's box (`deliverSecretToAgent`) exists on the Agent
    /// Port's `agent.invite` and nowhere else — not on the helper's `agent.invite`, whatever the
    /// request body says, and not on either door's `invite.create`. The early guard reads exactly
    /// this, so a helper card with the flag set is the 400 `deliver_secret_not_supported`.
    #[test]
    fn the_opt_in_box_exists_only_on_the_agent_ports_agent_invite() {
        let agent_port = json!({"action": {"id": "agent.invite"}});
        let helper = json!({"action": {"id": "agent.invite"}, "via_ai": {"source": "team_ai"}});
        assert!(payload_offers_opt_in_delivery(&agent_port));
        assert!(!payload_offers_opt_in_delivery(&helper));
        for payload in [
            json!({"action": {"id": "invite.create"}}),
            json!({"action": {"id": "invite.create"}, "via_ai": {"source": "team_ai"}}),
            json!({"action": {"id": "channel.create"}, "via_ai": {"source": "team_ai"}}),
        ] {
            assert!(!payload_offers_opt_in_delivery(&payload), "{payload}");
        }
        assert!(!deliver_flag_refused(
            true,
            ACTION_TYPE_WORKSPACE_ACTION,
            true,
            payload_offers_opt_in_delivery(&agent_port)
        ));
        assert!(deliver_flag_refused(
            true,
            ACTION_TYPE_WORKSPACE_ACTION,
            true,
            payload_offers_opt_in_delivery(&helper)
        ));
    }

    /// The refusal body must decode as the receipt the client expects, or a 409
    /// would reach the phone as an unparseable success shape.
    #[test]
    fn every_refusal_is_a_decodable_receipt() {
        let now = Utc::now();
        for (status, http) in [
            ("forbidden", StatusCode::FORBIDDEN),
            ("not_found", StatusCode::NOT_FOUND),
            ("approved", StatusCode::CONFLICT),
            ("idempotency_conflict", StatusCode::CONFLICT),
        ] {
            let decision = refusal(
                Uuid::from_u128(1),
                Uuid::from_u128(2),
                status,
                "because",
                http,
                now,
            );
            let receipt: ApprovalDecisionReceipt =
                serde_json::from_value(decision.receipt).expect("receipt decodes");
            assert_eq!(receipt.status, status);
            assert_eq!(decision.status, http);
            assert!(
                receipt.result.is_none(),
                "a refusal executed nothing, so it names nothing"
            );
        }
    }

    /// `role_required` joins that family rather than becoming the one 403 on
    /// this route that answers a different schema.
    ///
    /// The spec is explicit — 「Expected failures (403/404/409) return the SAME
    /// receipt schema (not the generic error envelope)」
    /// (`docs/api/openapi.yaml`, `decideApproval`) — and both clients decode it
    /// that way (`packages/momo-core/.../approvalDecision.ts:233` lists 403 in
    /// `receiptStatuses` and then reads `receipt.status`).
    #[test]
    fn role_required_is_a_receipt_like_every_other_expected_failure() {
        let decision = refusal(
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            ROLE_REQUIRED,
            "this workspace action must be approved by a workspace admin",
            StatusCode::FORBIDDEN,
            Utc::now(),
        );
        assert_eq!(decision.status, StatusCode::FORBIDDEN);
        assert!(decision.secret_once.is_none());
        let receipt: ApprovalDecisionReceipt =
            serde_json::from_value(decision.receipt).expect("receipt decodes");
        assert_eq!(receipt.status, "role_required");
        assert_eq!(
            receipt.status,
            momo_agent::actions::ROLE_REQUIRED,
            "the word on the wire and the word in the card props are one constant"
        );
    }

    fn headers_of(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.insert(
                axum::http::HeaderName::from_bytes(name.as_bytes()).expect("header name"),
                axum::http::HeaderValue::from_str(value).expect("header value"),
            );
        }
        headers
    }

    fn settings_with(public_base_url: Option<&str>) -> T3Settings {
        T3Settings {
            public_base_url: public_base_url.map(str::to_string),
            ..T3Settings::default()
        }
    }

    /// The configured origin wins, and — the load-bearing half — it is read
    /// **without** consulting `T3Settings::enabled`.
    ///
    /// `MOMO_PUBLIC_BASE_URL` lives on the T3 struct because oort Cloud needed
    /// it first, but it answers "what is this deployment's public address",
    /// which does not stop being true when T3 is off. T3 is off by **default**,
    /// so gating on it would have meant every ordinary deployment silently fell
    /// through to the header derivation.
    #[test]
    fn the_configured_public_base_wins_even_with_t3_disabled() {
        let settings = settings_with(Some("https://oort.example.com/"));
        assert!(!settings.enabled, "the default, and the interesting case");
        assert_eq!(
            invite_link_origin(&settings, &headers_of(&[("host", "internal:8080")])).as_deref(),
            Some("https://oort.example.com"),
            "trailing slash trimmed, and the Host header does not override it"
        );
    }

    /// Unset (or unusable) configuration falls through to this request's own
    /// origin, by the ADR-0167 derivation the realtime advert already uses.
    #[test]
    fn an_unconfigured_instance_addresses_itself_from_the_request() {
        assert_eq!(
            invite_link_origin(
                &settings_with(None),
                &headers_of(&[("host", "team.example"), ("x-forwarded-proto", "https")])
            )
            .as_deref(),
            Some("https://team.example")
        );
        // A loopback self-host with no proxy in front of it: http, port kept.
        assert_eq!(
            invite_link_origin(
                &settings_with(None),
                &headers_of(&[("host", "127.0.0.1:8080")])
            )
            .as_deref(),
            Some("http://127.0.0.1:8080")
        );
        // `http://…` is not an https public base, so it is not accepted as
        // configuration (`T3Settings::ready_public_base_url`) — but the request
        // still answers for itself rather than leaving the link unbuildable.
        assert_eq!(
            invite_link_origin(
                &settings_with(Some("http://insecure.example")),
                &headers_of(&[("host", "team.example")])
            )
            .as_deref(),
            Some("http://team.example")
        );
    }

    /// No configuration and no usable `Host` ⇒ no origin, and the executor
    /// refuses rather than minting a code it cannot put in a link.
    #[test]
    fn a_request_that_names_no_host_yields_no_origin() {
        assert_eq!(
            invite_link_origin(&settings_with(None), &HeaderMap::new()),
            None
        );
        // Host is a trust boundary: control bytes are refused upstream by
        // `derive_same_origin_http_base`, and an invalid header value cannot
        // even be constructed here — so the reachable failure is absence.
        assert_eq!(
            invite_link_origin(&settings_with(None), &headers_of(&[("host", " ")])),
            None
        );
    }

    /// The executor reads the proposal's arguments from one place, and a
    /// payload that carries none hands the normaliser something it refuses
    /// rather than an empty object it would happily fill with defaults.
    #[test]
    fn missing_proposal_args_are_null_rather_than_defaults() {
        assert_eq!(
            proposed_args(&json!({"action": {"id": "invite.create", "args": {"role": "admin"}}})),
            &json!({"role": "admin"})
        );
        assert_eq!(proposed_args(&json!({})), &Value::Null);
        assert_eq!(proposed_args(&json!({"action": {"id": "x"}})), &Value::Null);
        assert!(
            crate::routes::actions::validated_action_args(
                action_by_id(momo_agent::actions::ACTION_INVITE_CREATE).expect("v1"),
                proposed_args(&json!({})),
                0,
            )
            .is_err(),
            "a null is refused; `{{}}` would have been accepted as all-defaults"
        );
    }

    /// The rollback channel carries exactly one meaning, and nothing else in
    /// it is mistaken for that meaning.
    #[test]
    fn only_the_sentinel_is_read_as_a_run_that_left_its_hold() {
        assert!(is_run_not_parked(&protocol_error(RUN_NOT_PARKED_SENTINEL)));
        // A real driver protocol failure must still roll back as a 500 — it is
        // not an expected outcome and a client can do nothing with it.
        assert!(!is_run_not_parked(&protocol_error(
            "unexpected response from the server"
        )));
        assert!(!is_run_not_parked(&protocol_error(RUN_NOT_PARKED)));
        assert!(!is_run_not_parked(&momo_db::DbError::Sqlx(
            momo_db::sqlx::Error::RowNotFound
        )));
        // The wire word and the sentinel are different strings on purpose: one
        // is a contract with clients, the other is internal plumbing.
        assert_ne!(RUN_NOT_PARKED, RUN_NOT_PARKED_SENTINEL);
        let decision = refusal(
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            RUN_NOT_PARKED,
            "this approval's run is no longer waiting for a decision",
            StatusCode::CONFLICT,
            Utc::now(),
        );
        assert_eq!(decision.status, StatusCode::CONFLICT);
        let receipt: ApprovalDecisionReceipt =
            serde_json::from_value(decision.receipt).expect("receipt decodes");
        assert_eq!(receipt.status, "run_not_parked");
        assert!(receipt.result.is_none(), "nothing survived the rollback");
    }

    fn spawn_card(execution: Value) -> LockedApproval {
        LockedApproval {
            id: Uuid::from_u128(1),
            workspace_id: Uuid::from_u128(2),
            run_id: Uuid::from_u128(3),
            channel_id: Uuid::from_u128(4),
            requested_by: Uuid::from_u128(5),
            request_message_id: Some(Uuid::from_u128(6)),
            action_type: momo_t3::work_control::ACTION_TYPE_WORK_SPAWN.to_string(),
            payload: json!({ "execution": execution }),
            status: "pending".to_string(),
            expires_at: None,
            agent_model: "hermes-agent".to_string(),
            agent_model_source: momo_agent::ModelSource::Agent,
            run_input: json!({}),
            step_count: 0,
            max_steps: 50,
            depth: 0,
        }
    }

    fn decision(approve: bool, pick: Option<Uuid>) -> DecisionInput<'static> {
        DecisionInput {
            workspace_id: Uuid::from_u128(2),
            approval_id: Uuid::from_u128(1),
            route_run_id: None,
            member_id: Uuid::from_u128(7),
            via_token_id: None,
            credential_via: None,
            approve,
            reason: None,
            client_decision_id: Uuid::from_u128(8),
            selected_host_id: pick,
            public_origin: None,
            claude_subscription_agents_enabled: false,
            deliver_secret_to_agent: false,
            keep_allowing: false,
            by_seat: None,
            expression_choice: None,
            expression_choices: None,
            expression_link: None,
            link_claim: None,
            context_max_messages: 30,
            message_refs_enabled: true,
            admission_state: None,
        }
    }

    /// ADR-0188 R0.1 (#2582) — a rejection is judged on the host the **card**
    /// points at, never on the decider's pick; an approval on the host it will
    /// really run on.
    #[test]
    fn a_rejection_is_judged_on_the_card_and_never_on_the_pick() {
        let laptop = Uuid::from_u128(10);
        let vps = Uuid::from_u128(11);
        let candidates = json!([
            {"host_id": laptop.to_string(), "selectable": true},
            {"host_id": vps.to_string(), "selectable": true},
        ]);
        let card = spawn_card(json!({
            "requested_host_id": vps.to_string(),
            "default_host_id": laptop.to_string(),
            "host_candidates": candidates,
        }));
        let nothing_runs = HostChoice { selected: None };

        // The card sits on the laptop: picking the VPS (a candidate the card
        // offers) while rejecting does not move it, and neither does no pick.
        for pick in [Some(vps), None, Some(Uuid::from_u128(99))] {
            assert_eq!(
                decision_reference_host(&card, &decision(false, pick), &nothing_runs),
                Some(laptop),
                "rejecting with pick {pick:?}"
            );
        }
        // …and the other way round: a card on the VPS stays on the VPS when
        // the laptop is picked.
        let team_card = spawn_card(json!({
            "requested_host_id": vps.to_string(),
            "default_host_id": vps.to_string(),
            "host_candidates": candidates,
        }));
        assert_eq!(
            decision_reference_host(&team_card, &decision(false, Some(laptop)), &nothing_runs),
            Some(vps)
        );

        // A card that pre-selected nothing is judged on the host the request
        // named.
        let bare = spawn_card(json!({
            "requested_host_id": laptop.to_string(),
            "default_host_id": null,
            "host_candidates": [],
        }));
        assert_eq!(
            decision_reference_host(&bare, &decision(false, Some(vps)), &nothing_runs),
            Some(laptop)
        );
        let no_host_at_all = spawn_card(json!({
            "requested_host_id": null,
            "default_host_id": null,
            "host_candidates": [],
        }));
        assert_eq!(
            decision_reference_host(&no_host_at_all, &decision(false, None), &nothing_runs),
            None
        );

        // Approving is judged on the host the spawn will run on, which
        // `resolve_host_choice` has already settled.
        assert_eq!(
            decision_reference_host(
                &card,
                &decision(true, Some(vps)),
                &HostChoice {
                    selected: Some(vps)
                }
            ),
            Some(vps)
        );

        // No execution object: no host question, whatever was sent.
        let mut plain = spawn_card(json!({}));
        plain.payload = json!({"tool_call": {"name": "work.session.end"}});
        assert_eq!(
            decision_reference_host(&plain, &decision(false, Some(vps)), &nothing_runs),
            None
        );
    }

    /// The link is built by concatenation, so the code's alphabet is checked
    /// rather than assumed: `momo_generate_invite_code` (003) is base64url.
    #[test]
    fn only_a_base64url_code_may_be_pasted_into_a_link() {
        for safe in ["Ab3-_x", "aaaaBBBB9999", "-_-_"] {
            assert!(safe.bytes().all(is_url_safe_code_byte), "{safe}");
        }
        for unsafe_code in ["a&b", "a#b", "a b", "a/b", "a=b", "a?b", "a+b"] {
            assert!(
                !unsafe_code.bytes().all(is_url_safe_code_byte),
                "{unsafe_code} would truncate or re-target the link"
            );
        }
    }

    /// #3927 — the door a decision came through is named in the decision's own
    /// audit row, and only when there is a door to name.
    #[test]
    fn a_credential_is_named_in_the_audit_detail_only_when_there_is_one() {
        let event = json!({"action": "decided", "status": "approved"});
        assert_eq!(stamp_via(None, event.clone()), event);
        assert_eq!(
            stamp_via(Some(AUDIT_VIA_PUSH_ACTION), event.clone()),
            json!({"action": "decided", "status": "approved", "via": "push_action"})
        );
        // The caller's copy is untouched: the broadcast and the resume job are
        // built from the unstamped event.
        assert!(event.get("via").is_none());
    }

    /// The lock screen's token is NARROWER than the access token it was minted
    /// beside, never wider: its only scope is the documentary `push:action`, so it
    /// carries no `platform:read`. The decision route no longer reads that scope at all
    /// (ADR-0186 증보 2026-10-11 고침); pinned anyway so nobody "fixes" it by copying the
    /// caller's scopes into the token.
    #[test]
    fn the_token_carries_no_operator_standing() {
        let issued = momo_auth::sign_push_action(Uuid::from_u128(1), Uuid::from_u128(2), "s3cret")
            .expect("sign");
        let principal = momo_auth::verify_app_push_action(&issued.token, "s3cret").expect("verify");
        assert_eq!(
            principal.scopes,
            vec![momo_auth::SCOPE_PUSH_ACTION.to_string()]
        );
        assert!(!crate::routes::shared::has_platform_read_scope(&principal));
    }

    /// The backstop's truth table: only the lock screen's credential WITH a value to
    /// show once is stopped; an access token (no `credential_via`) gets its value, and
    /// a credentialed decision that produced nothing proceeds.
    #[test]
    fn a_value_shown_once_never_reaches_the_lock_screen_credential() {
        assert!(shows_a_value_to_the_lock_screen(
            Some(AUDIT_VIA_PUSH_ACTION),
            true
        ));
        assert!(!shows_a_value_to_the_lock_screen(
            Some(AUDIT_VIA_PUSH_ACTION),
            false
        ));
        assert!(!shows_a_value_to_the_lock_screen(None, true));
        assert!(!shows_a_value_to_the_lock_screen(None, false));
    }

    /// `momo_agent` writes the spawn approval's `action_type` into its sentences
    /// (`approval_sentence`) and cannot depend on `momo_t3`, which owns the constant: the two
    /// spellings are pinned equal here, so a renamed spawn type cannot silently become a
    /// 「요청」 with no name in the receipt's line.
    #[test]
    fn the_sentence_module_spells_the_spawn_action_type_as_the_work_control_does() {
        assert_eq!(
            momo_agent::approval_sentence::WORK_SPAWN_ACTION_TYPE,
            momo_t3::work_control::ACTION_TYPE_WORK_SPAWN
        );
        assert_eq!(
            momo_agent::approval_sentence::receipt_line(
                momo_t3::work_control::ACTION_TYPE_WORK_SPAWN,
                &json!({}),
                momo_agent::approval_sentence::LineKind::Rejected,
            ),
            "작업 시작을 거부했어요"
        );
    }

    /// The `opens_in_app` refusal is a receipt like every other expected failure,
    /// and it executes nothing.
    #[test]
    fn opens_in_app_is_a_receipt_like_every_other_expected_failure() {
        let decision = refusal(
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            OPENS_IN_APP,
            "this approval must be decided in the app",
            StatusCode::FORBIDDEN,
            Utc::now(),
        );
        assert_eq!(decision.status, StatusCode::FORBIDDEN);
        assert!(decision.secret_once.is_none());
        let receipt: ApprovalDecisionReceipt =
            serde_json::from_value(decision.receipt).expect("receipt decodes");
        assert_eq!(receipt.status, "opens_in_app");
        assert!(receipt.result.is_none());
    }

    /// A row that already says which door ITS action came through keeps saying it
    /// (`channels.granted`'s `via: in_place_grant`); the credential does not
    /// overwrite it, and a non-object detail is passed through, not wrapped.
    #[test]
    fn stamping_never_overwrites_an_existing_via_or_wraps_a_scalar() {
        let granted = json!({"channel_ids": [], "via": "in_place_grant"});
        assert_eq!(
            stamp_via(Some(AUDIT_VIA_PUSH_ACTION), granted.clone()),
            granted
        );
        assert_eq!(
            stamp_via(Some(AUDIT_VIA_PUSH_ACTION), json!("scalar")),
            json!("scalar")
        );
    }

    /// The helper's mark against the action a card names (ADR-0201 증보 v3 B13-I5): a card of an
    /// action only the helper may raise must carry the mark — missing, another source and a
    /// malformed `via_ai` all fail — a card that carries it must be for an action on the helper's
    /// own list, and any other card is not this gate's.
    #[test]
    fn a_card_of_a_helper_only_action_must_say_the_helper_raised_it() {
        let roles_card = action_by_id("team_ai.roles.set").expect("registered");
        let unfurl = action_by_id("workspace.unfurl.update").expect("registered");
        let channel_create = action_by_id("channel.create").expect("registered");
        let admit = action_by_id("dm.agent.admit").expect("registered");
        assert_eq!(
            roles_card.proposers,
            momo_agent::actions::Proposers::TeamAiOnly
        );
        assert_eq!(unfurl.proposers, momo_agent::actions::Proposers::TeamAiOnly);
        // ADR-0218 증보 6 §12 (#5460 S1b, A23): the set's two cards are the helper's alone and are
        // on the allow-list (`is_team_ai_action`), so a card with the helper's mark is judged by the
        // bundles and the read rule — taking either id off `TEAM_AI_ACTION_IDS` makes the helper's own
        // card refuse its approval, and a card of either without the mark is refused.
        let set_card = action_by_id("expression.set.create").expect("registered");
        let plan_card = action_by_id("expression.set.plan").expect("registered");
        for action in [set_card, plan_card] {
            assert_eq!(action.proposers, momo_agent::actions::Proposers::TeamAiOnly);
            assert!(
                momo_workspace_actions::team_ai::is_team_ai_action(action.id),
                "{} must be on the allow-list",
                action.id
            );
        }
        let marked = json!({"source": "team_ai", "tools": [], "web_searches": 0});

        for action in [roles_card, unfurl, channel_create, set_card, plan_card] {
            assert!(
                matches!(
                    card_provenance(Some(&marked), action),
                    CardProvenance::Helper(_)
                ),
                "{}",
                action.id
            );
        }
        for via in [
            None,
            Some(json!({})),
            Some(json!({"source": "agent"})),
            Some(json!({"source": "team_ai "})),
            Some(json!({"source": 1})),
            Some(json!("team_ai")),
        ] {
            for action in [roles_card, unfurl, set_card, plan_card] {
                assert!(
                    matches!(
                        card_provenance(via.as_ref(), action),
                        CardProvenance::Refused(_)
                    ),
                    "{} / {via:?}",
                    action.id
                );
            }
        }
        // Marked, but for an action the helper may never raise.
        assert!(matches!(
            card_provenance(Some(&marked), admit),
            CardProvenance::Refused(_)
        ));
        // An ordinary action's card from another door is not this gate's.
        assert!(matches!(
            card_provenance(None, channel_create),
            CardProvenance::NotThisGates
        ));
        assert!(matches!(
            card_provenance(Some(&json!({"source": "agent"})), channel_create),
            CardProvenance::NotThisGates
        ));
    }

    /// The gate holds the settings row the way the card's own executor will: `FOR UPDATE` for the
    /// card whose executor merges the settings bag, `FOR SHARE` for every other helper card (a
    /// share lock that the executor then upgrades is what two decisions deadlock on).
    #[test]
    fn the_gate_holds_the_settings_row_like_the_executor_that_follows() {
        use momo_workspace_actions::team_ai::SettingsRowLock;
        for id in momo_agent::actions::TEAM_AI_ACTION_IDS {
            let expected = if id == "workspace.settings.update" {
                SettingsRowLock::Update
            } else {
                SettingsRowLock::Share
            };
            assert_eq!(settings_row_lock_for(id), expected, "{id}");
        }
    }

    /// ADR-0218 §12 L5.4, every row: the two choice fields of a decision request against the card.
    /// A literal table, not a function of its own inputs, so a change of the rule is a change of a
    /// row someone reads.
    #[test]
    fn the_two_choice_fields_are_judged_against_the_card_in_every_row() {
        use ChoiceCard::{One, Other, Set};
        const NOT: Option<&str> = Some("expression_choice_not_allowed");
        const REQ: Option<&str> = Some("expression_choice_required");
        // (card, approving, `expressionChoice`, `expressionChoices`, the answer)
        let table: [(ChoiceCard, bool, bool, bool, Option<&str>); 24] = [
            (One, true, false, false, REQ),
            (One, true, true, false, None),
            (One, true, false, true, NOT),
            (One, true, true, true, NOT),
            (One, false, false, false, None),
            (One, false, true, false, NOT),
            (One, false, false, true, NOT),
            (One, false, true, true, NOT),
            (Set, true, false, false, REQ),
            (Set, true, true, false, NOT),
            (Set, true, false, true, None),
            (Set, true, true, true, NOT),
            (Set, false, false, false, None),
            (Set, false, true, false, NOT),
            (Set, false, false, true, NOT),
            (Set, false, true, true, NOT),
            (Other, true, false, false, None),
            (Other, true, true, false, NOT),
            (Other, true, false, true, NOT),
            (Other, true, true, true, NOT),
            (Other, false, false, false, None),
            (Other, false, true, false, NOT),
            (Other, false, false, true, NOT),
            (Other, false, true, true, NOT),
        ];
        for (card, approve, single, list, expected) in table {
            assert_eq!(
                expression_choice_refused(single, list, card, approve),
                expected,
                "{card:?} approve={approve} single={single} list={list}"
            );
        }
    }

    /// Which cards are which: only a `workspace_action` whose id is one of the two expression ids is
    /// ever a choice card; the same id on another approval type is not.
    #[test]
    fn only_a_workspace_action_card_of_the_two_ids_has_a_choice() {
        let mut approval = spawn_card(json!({}));
        approval.action_type = ACTION_TYPE_WORKSPACE_ACTION.to_string();
        approval.payload = json!({"action": {"id": "expression.create"}});
        assert_eq!(choice_card(&approval), ChoiceCard::One);
        approval.payload = json!({"action": {"id": "expression.set.create"}});
        assert_eq!(choice_card(&approval), ChoiceCard::Set);
        for other in ["expression.set.plan", "channel.create", ""] {
            approval.payload = json!({"action": {"id": other}});
            assert_eq!(choice_card(&approval), ChoiceCard::Other, "{other}");
        }
        approval.payload = json!({"tool_call": {"name": "x"}});
        assert_eq!(choice_card(&approval), ChoiceCard::Other);
        approval.action_type = "tool_call".into();
        approval.payload = json!({"action": {"id": "expression.set.create"}});
        assert_eq!(
            choice_card(&approval),
            ChoiceCard::Other,
            "the id on an approval that is not a workspace action is nothing"
        );
    }

    /// #6485 Acceptance #3: hitting the 10-member DM cap at agent admission maps
    /// to a defined 409 `action_args_invalid` receipt (0 writes), while
    /// authorization/stale-request refusals keep their existing 403 receipts.
    #[test]
    fn dm_admission_refusal_maps_member_cap_to_409_and_keeps_403_others() {
        use crate::routes::dm_agents::VoteRefusal;

        let approval_id = Uuid::from_u128(0x0064_8501);
        let member_id = Uuid::from_u128(0x0064_8502);
        let now = Utc::now();

        let cap = dm_admission_refusal(approval_id, member_id, VoteRefusal::MemberCap, now);
        assert_eq!(cap.status, StatusCode::CONFLICT);
        assert!(cap.secret_once.is_none());
        let cap_receipt: ApprovalDecisionReceipt =
            serde_json::from_value(cap.receipt).expect("cap receipt decodes");
        assert_eq!(cap_receipt.status, "action_args_invalid");
        assert!(
            cap_receipt
                .decision_reason
                .as_deref()
                .is_some_and(|r| r.contains("max 10")),
            "{:?}",
            cap_receipt.decision_reason
        );

        let forbidden = dm_admission_refusal(approval_id, member_id, VoteRefusal::Forbidden, now);
        assert_eq!(forbidden.status, StatusCode::FORBIDDEN);
        let forbidden_receipt: ApprovalDecisionReceipt =
            serde_json::from_value(forbidden.receipt).expect("forbidden receipt decodes");
        assert_eq!(forbidden_receipt.status, "forbidden");

        // #8126: a request that is over is told, not refused, and names nobody as its decider.
        let over = dm_admission_refusal(approval_id, member_id, VoteRefusal::Over, now);
        assert_eq!(over.status, StatusCode::OK);
        let over_receipt: ApprovalDecisionReceipt =
            serde_json::from_value(over.receipt).expect("over receipt decodes");
        assert_eq!(over_receipt.status, "cancelled");
        assert_eq!(over_receipt.decided_by, None);

        let invalid = dm_admission_refusal(approval_id, member_id, VoteRefusal::Invalid, now);
        assert_eq!(invalid.status, StatusCode::FORBIDDEN);
        let invalid_receipt: ApprovalDecisionReceipt =
            serde_json::from_value(invalid.receipt).expect("invalid receipt decodes");
        assert_eq!(invalid_receipt.status, "args_invalid");
    }
}
