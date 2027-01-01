//! The inbox — what is "to me" (ADR-0199 D6, #3681 E2).
//!
//! ```text
//! GET  /v1/workspaces/{ws}/inbox?filter=&cursor=&limit=&muted=   keyset page
//! PUT  /v1/workspaces/{ws}/inbox/{item}/read                     one item read (idempotent)
//! POST /v1/workspaces/{ws}/inbox/read-all?filter=                every visible unread item read
//! ```
//!
//! **The client never names whose inbox it is.** Every statement binds the
//! authenticated principal's member id; no path, query or body field carries a
//! member. A foreign item id is therefore `404 inbox item not found` — the same
//! answer as an id that never existed — so the route is no existence oracle.
//! The tenant boundary is RLS (`agent_tenant_tx`), the member boundary is that
//! predicate, and `inbox_projection_conformance_pg` / `inbox_api_conformance_pg`
//! prove both separately.
//!
//! Reading an item moves **no channel cursor** (ADR-0199 D3). Humans only
//! (`require_human`, and the agent bearer allow-list does not list these paths):
//! an agent's inbox is the hosted inbox (ADR-0162).
//!
//! Wire keys are camelCase (ADR-0199 D6), unlike the snake_case read-state
//! envelope; the realtime payload (`inbox_item.*`) keeps the read-state
//! broadcast's snake_case so one subscriber decodes both.

use std::collections::HashSet;

use axum::extract::{Path, Query, State};
use axum::{Extension, Json};
use chrono::{DateTime, SecondsFormat, Utc};
use momo_agent::approval::{
    is_active_human_member_in_tx, pending_approvals_in_tx, pending_by_id_in_tx,
};
use momo_agent::teammate_call::{seat_decider, SeatDecider, TeammateCallValue};
use momo_agent::{
    classify_aggregated_channel_read_grant, inert_display_name,
    list_team_memory_admin_notices_in_tx, mark_all_team_memory_admin_notices_read_in_tx,
    mark_team_memory_admin_notice_read_in_tx, unread_team_memory_admin_notice_count_in_tx,
    TeamMemoryAdminNotice,
};
use momo_auth::{
    active_workspace_role, channel_is_open_to_agent_d13,
    evaluate_personal_seat_scopes_and_read_tier, ChannelQuickAddFacts, Principal,
    HOSTED_AGENT_PORT_AUDIENCE, MAX_HOSTED_APPROVED_CHANNELS,
};
use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use momo_messaging::{
    clamp_inbox_limit, inbox_item_reachable_in_tx, inbox_unread_count_in_tx,
    inbox_unread_count_within_in_tx, latest_valid_mention_renotify_in_tx, list_inbox_within_in_tx,
    mark_inbox_item_read_in_tx, mark_inbox_read_all_in_tx, ChannelRestriction, InboxCursor,
    InboxFilter, InboxItemView, MentionRenotifyView,
};
use momo_webhook::{
    list_event_subscription_notices_in_tx, mark_all_event_subscription_notices_read_in_tx,
    mark_event_subscription_notice_read_in_tx, unread_event_subscription_notices_in_tx,
    EventSubscriptionNoticeRow,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dev_credential::DevCredential;
use crate::dto::{ApprovalDto, MessageRefStubDto};
use crate::error::ApiError;
use crate::routes::approvals::approval_dto;
use crate::routes::can_decide::decidable_in_tx;
use crate::routes::hosted_team_quick_add::{channel_is_confidential, map_raw_read_grant};
use crate::routes::messages::ref_stub_dto;
use crate::routes::shared::{
    agent_tenant_tx, path_uuid, require_human, settle_db, workspace_scope, DbRejectable,
};
use crate::routes::work_item_flow::RETURNED;
use crate::AppState;

/// Pending approvals shown on the first page (ADR-0199 D2: merged at read time,
/// never stored). One screenful; the approvals route has the full list.
const APPROVALS_PENDING_LIMIT: i64 = 20;

/// Count after authorization. Keep only the first page of each group in deadline order.
async fn pending_for_viewer(
    conn: &mut PgConnection,
    state: &AppState,
    ws: Uuid,
    viewer: Uuid,
    now: DateTime<Utc>,
    show: bool,
) -> Result<(Vec<ApprovalDto>, i64), DbError> {
    let limit = APPROVALS_PENDING_LIMIT as usize;
    let cap = momo_messaging::INBOX_UNREAD_COUNT_CAP;
    let (mut mine, mut others) = (Vec::new(), Vec::new());
    let mut after = None;
    let mut count = 0;
    loop {
        let (waiting, next) = pending_approvals_in_tx(conn, ws, viewer, after, 256).await?;
        let ids: Vec<_> = waiting.iter().map(|a| a.id).collect();
        let yes = decidable_in_tx(conn, state, ws, viewer, waiting, now).await?;
        count += yes.len() as i64;
        for id in ids {
            let group = if yes.contains(&id) {
                &mut mine
            } else {
                &mut others
            };
            if group.len() < limit {
                group.push(id);
            }
        }
        if count >= cap || next.is_none() {
            break;
        }
        after = next;
    }
    let rows = if show {
        let selected: Vec<_> = mine.iter().chain(&others).copied().take(limit).collect();
        pending_by_id_in_tx(conn, ws, viewer, &selected)
            .await?
            .iter()
            .map(|row| approval_dto(row, mine.contains(&row.id)))
            .collect()
    } else {
        Vec::new()
    };
    Ok((rows, count.min(cap)))
}

/// Pending personal hosted-agent seat requests shown per page of a full
/// human session for eligible workspace admins (#7526 AI-E2, ADR-0162 증보 13 PX2).
/// Callers pass `seatRequestsCursor` from `hostedSeatRequestsNextCursor` to read
/// past the first 50 requests without duplicates or omissions.
const HOSTED_SEAT_REQUESTS_PENDING_LIMIT: i64 = 50;
/// Bounded SQL batch size when scanning full seat-request DTO rows (covers one
/// 50-item page + 1 lookahead + room for skipped rows in a single round-trip).
const HOSTED_SEAT_REQUESTS_PAGE_BATCH_LIMIT: i64 = 64;
/// Bounded SQL batch size when scanning slim seat-request rows for `todoCount`.
const HOSTED_SEAT_REQUESTS_COUNT_BATCH_LIMIT: i64 = 200;
/// Distinct item kind separating personal seat requests from existing `approval`
/// rows (`approvalsPending`) on `GET /v1/workspaces/{ws}/inbox` (#7526 AC 3).
pub const INBOX_HOSTED_SEAT_REQUEST_KIND: &str = "hosted_seat_request";
/// Team-memory admin notifications merged on the first page for full person sessions (#7381 AC6).
const TEAM_MEMORY_NOTICES_LIMIT: i64 = 50;
/// Confirmations shown on the first page (#8191); one screenful, like the approvals.
const WORK_CONFIRMATIONS_LIMIT: i64 = 20;
/// What came to me (#8202, ADR-0236 증보 「업무가 나에게 왔을 때」), shown and counted: one screenful too.
const WORK_ARRIVALS_LIMIT: i64 = 20;

/// 「내 확인 차례」 of the member `$2`, over the open step `s`. The one text of it: what stands as a confirmation
/// is left out of the arrivals by the same words, so an item is never in both and never in neither.
const MY_TURN: &str = "s.actor = 'person' AND s.reviewer_member_id = $2 AND s.ended_at IS NULL";

#[derive(Debug, Default, Deserialize)]
pub struct InboxQuery {
    #[serde(default)]
    pub filter: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    /// Lenient like the other pagers: a bad page size has a safe default.
    #[serde(default)]
    pub limit: Option<String>,
    /// `hide` (default) | `show` — muted channels (ADR-0124).
    #[serde(default)]
    pub muted: Option<String>,
    /// Keyset continuation cursor for `hostedSeatRequestsPending` (same opaque
    /// base64url `(created_at_micros, seat_request_id)` shape as `cursor`).
    #[serde(default, rename = "seatRequestsCursor")]
    pub seat_requests_cursor: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct ReadAllQuery {
    #[serde(default)]
    pub filter: Option<String>,
    #[serde(default)]
    pub muted: Option<String>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InboxChannelDto {
    pub id: String,
    pub name: Option<String>,
    pub kind: String,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InboxMessageDto {
    pub id: String,
    pub seq: i64,
    pub author_member_id: String,
    pub preview: String,
    pub deleted: bool,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InboxQuotedDto {
    pub id: String,
    pub author_member_id: String,
    pub preview: String,
    pub deleted: bool,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InboxItemDto {
    pub id: String,
    pub kind: String,
    pub reasons: Vec<String>,
    pub channel: InboxChannelDto,
    pub message: InboxMessageDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quoted_message: Option<InboxQuotedDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    pub actor_member_id: String,
    pub created_at: String,
    pub read_at: Option<String>,
    /// ADR-0226 증보 E6 (#7237) — the message's reference stubs, omitted when empty like a message
    /// projection's `refs`. Never `onBehalfOfMemberId`: the client asks the resolve read for it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refs: Vec<MessageRefStubDto>,
}

/// One team-memory admin notification surfaced through the existing inbox path
/// (`GET /v1/workspaces/{ws}/inbox`). Carries only the agent name / changed fact
/// in `summaryLine` — zero memory titles, bodies, or counts (#7381 AC4 · AC5 · AC6).
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMemoryAdminNoticeDto {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_member_id: Option<String>,
    pub summary_line: String,
    pub created_at: String,
    pub read_at: Option<String>,
}

/// One latest valid mention re-notification surfaced only on the recipient's
/// own first-page full-person `GET /v1/workspaces/{ws}/inbox` (ADR-0199 증보 3 R3 · R4, #7508).
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MentionRenotifyDto {
    pub inbox_item_id: String,
    pub message_id: String,
    pub channel_id: String,
    pub requester_member_id: String,
    pub requested_at: String,
    pub expires_at: String,
}

/// Requester summary carried by [`HostedSeatRequestInboxDto`] (#7526 AC 2).
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostedSeatRequestRequesterDto {
    pub member_id: String,
    pub display_name: String,
    pub handle: String,
}

/// Agent summary carried by [`HostedSeatRequestInboxDto`] (#7526 AC 2, aligned
/// with #7505 product representation: fixed server enums, `verifiedBrandBadge: null`,
/// zero `clientInfo` or connection secrets).
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostedSeatRequestAgentDto {
    pub member_id: String,
    pub display_name: String,
    pub handle: String,
    pub classification: &'static str,
    pub execution_place: &'static str,
    pub verified_brand_badge: Option<&'static str>,
}

/// Target channel summary carried by [`HostedSeatRequestInboxDto`] (#7526 AC 2),
/// including live guest and confidential flags (ADR-0162 PX2 · ADR-0231 D5).
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostedSeatRequestChannelDto {
    pub id: String,
    pub name: Option<String>,
    pub kind: String,
    pub has_guests: bool,
    pub is_confidential: bool,
}

/// One pending personal hosted-agent channel seat request surfaced in the
/// inbox todo surface for an eligible workspace admin (#7526 AI-E2, ADR-0162
/// 증보 13 PX2 · ADR-0229 R92).
///
/// Decided through the existing
/// `POST /v1/workspaces/{ws}/hosted-seat-requests/{seatRequestId}/decision`
/// route. Carries zero connection values, tokens, URLs, or external `clientInfo`.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostedSeatRequestInboxDto {
    pub kind: &'static str,
    pub seat_request_id: String,
    pub requested_at: String,
    pub requester: HostedSeatRequestRequesterDto,
    pub agent: HostedSeatRequestAgentDto,
    pub channel: HostedSeatRequestChannelDto,
    pub effective_scopes: Vec<String>,
    pub effective_read_tier: &'static str,
    pub effective_read_grant_id: Option<String>,
    pub effective_read_approved_at_ms: Option<i64>,
    pub can_write_messages: bool,
    pub can_report_runs: bool,
    pub can_receive_inbox: bool,
    pub can_claim_jobs: bool,
    pub can_propose_workspace_actions: bool,
    pub callable_audience: &'static str,
}

/// One outbound event-subscription admin notice surfaced on the first page of a full person
/// session (`GET /v1/workspaces/{ws}/inbox`, #7733, ADR-0233 D4). Carries zero channel names,
/// channel ids, destination URLs, signing secrets, or message bodies.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EventSubscriptionNoticeDto {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription_id: Option<String>,
    pub created_at: String,
    pub read_at: Option<String>,
}

/// 「내 확인 차례」 (ADR-0236 D10): a project's work item waiting for the caller's own confirmation. Counted
/// from the open steps each time; nothing of it is an `inbox_item` row.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkConfirmationInboxDto {
    pub number: i64,
    pub title: String,
    pub project_id: String,
    pub project_name: String,
    pub stage_name: String,
    pub step_id: String,
    /// The caller's own wait, told to nobody else.
    pub requested_at: String,
}

/// What came to the caller (ADR-0236 증보 「업무가 나에게 왔을 때」): work someone gave them, work someone returned
/// to them, a project someone put them in. Counted on every read like the confirmations. No time is in it: when it
/// was given or returned would tell when that person works.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkArrivalInboxDto {
    /// `assigned` · `returned` · `joined`.
    pub kind: String,
    pub project_id: String,
    pub project_name: String,
    /// Who did it; absent when nothing says so any more.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by_member_id: Option<String>,
    /// The work item; absent on `joined`, like everything below.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub number: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Why it was returned; absent when its words were taken out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Present, `false` too, only while the caller has not accepted the item.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_description: Option<bool>,
    /// The words 「받기」 names (D8), only when the row shows all of them: nobody accepts a description from a row
    /// that merely says there is one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_version: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxPageDto {
    pub items: Vec<InboxItemDto>,
    /// `null` on the last page.
    pub next_cursor: Option<String>,
    pub unread_count: i64,
    /// First page only (ADR-0199 D2); empty on a continuation page.
    pub approvals_pending: Vec<ApprovalDto>,
    /// Pending personal hosted-agent seat requests the caller can currently decide
    /// (#7526 AI-E2). Up to 50 per page on a full person session for `all`/`unread`
    /// (first page or `seatRequestsCursor` continuation); empty on `cursor`-only
    /// continuation pages, other filters, developer tokens, and non-eligible viewers.
    pub hosted_seat_requests_pending: Vec<HostedSeatRequestInboxDto>,
    /// Keyset continuation cursor for `hostedSeatRequestsPending` when more than 50
    /// decidable personal seat requests exist; `null` on the last page or when seat
    /// requests are not collected on this response.
    pub hosted_seat_requests_next_cursor: Option<String>,
    /// Actionable pending todo count for this full person session:
    /// the pending `approval` rows the caller may decide ([`ApprovalDto::can_decide`]; the others wait
    /// for somebody else) + decidable pending `hosted_seat_request` rows
    /// (1 per distinct request ID; zero addition from `mentionRenotify`) + the work items waiting for the
    /// caller's own confirmation.
    /// Always `0` for developer tokens / non-full sessions.
    pub todo_count: i64,
    /// First page of a full person session only (#7381 AC6); omitted when empty.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub team_memory_notices: Vec<TeamMemoryAdminNoticeDto>,
    /// First page of a full person session only (#7733, ADR-0233 D4); omitted when empty.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub event_subscription_notices: Vec<EventSubscriptionNoticeDto>,
    /// First page of a full person session only (ADR-0199 증보 3 R3 · R4, #7508); omitted when absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mention_renotify: Option<MentionRenotifyDto>,
    /// First page of a full person session only, oldest first, one screenful (ADR-0236 D10); omitted when
    /// empty. `todoCount` counts all of them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub work_confirmations_pending: Vec<WorkConfirmationInboxDto>,
    /// First page of a full person session only, one screenful (ADR-0236 증보 「업무가 나에게 왔을 때」); omitted when
    /// empty. Work newest first, then the projects. In neither `todoCount` nor `unreadCount`: the app counts the rows.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub work_arrivals_pending: Vec<WorkArrivalInboxDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItemReadDto {
    pub id: String,
    pub read_at: String,
    pub unread_count: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxReadAllDto {
    pub marked: i64,
    pub unread_count: i64,
}

fn item_dto(item: &InboxItemView) -> InboxItemDto {
    InboxItemDto {
        id: item.id.to_string(),
        kind: item.kind.clone(),
        reasons: item.reasons.clone(),
        channel: InboxChannelDto {
            id: item.channel.id.to_string(),
            name: item.channel.name.clone(),
            kind: item.channel.kind.clone(),
        },
        message: InboxMessageDto {
            id: item.message.id.to_string(),
            seq: item.message.seq,
            author_member_id: item.message.author_member_id.to_string(),
            preview: item.message.preview.clone(),
            deleted: item.message.deleted,
        },
        quoted_message: item.quoted.as_ref().map(|quoted| InboxQuotedDto {
            id: quoted.id.to_string(),
            author_member_id: quoted.author_member_id.to_string(),
            preview: quoted.preview.clone(),
            deleted: quoted.deleted,
        }),
        root_id: item.root_id.map(|id| id.to_string()),
        actor_member_id: item.actor_member_id.to_string(),
        created_at: iso(item.created_at),
        read_at: item.read_at.map(iso),
        refs: item.refs.iter().map(ref_stub_dto).collect(),
    }
}

fn team_memory_notice_dto(notice: &TeamMemoryAdminNotice) -> TeamMemoryAdminNoticeDto {
    TeamMemoryAdminNoticeDto {
        id: notice.id.to_string(),
        kind: notice.kind.clone(),
        agent_member_id: notice.agent_member_id.map(|id| id.to_string()),
        actor_member_id: notice.actor_member_id.map(|id| id.to_string()),
        summary_line: notice.summary_line.clone(),
        created_at: iso(notice.created_at),
        read_at: notice.read_at.map(iso),
    }
}

fn event_subscription_notice_dto(
    notice: &EventSubscriptionNoticeRow,
) -> EventSubscriptionNoticeDto {
    EventSubscriptionNoticeDto {
        id: notice.id.to_string(),
        kind: notice.kind.clone(),
        subscription_id: notice.subscription_id.map(|id| id.to_string()),
        created_at: iso(notice.created_at),
        read_at: notice.read_at.map(iso),
    }
}

fn mention_renotify_dto(view: MentionRenotifyView) -> MentionRenotifyDto {
    MentionRenotifyDto {
        inbox_item_id: view.inbox_item_id.to_string(),
        message_id: view.message_id.to_string(),
        channel_id: view.channel_id.to_string(),
        requester_member_id: view.requester_member_id.to_string(),
        requested_at: iso(view.requested_at),
        expires_at: iso(view.expires_at),
    }
}

/// RFC 3339, microseconds, `Z` — the precision the keyset cursor orders by.
fn iso(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Micros, true)
}

fn parse_filter(raw: Option<&str>) -> Result<InboxFilter, ApiError> {
    match raw {
        None => Ok(InboxFilter::All),
        Some(raw) => InboxFilter::parse(raw).ok_or_else(|| {
            ApiError::bad_request("filter must be all, unread, mention, reply, dm or thread")
        }),
    }
}

fn parse_muted(raw: Option<&str>) -> Result<bool, ApiError> {
    match raw {
        None | Some("hide") => Ok(false),
        Some("show") => Ok(true),
        Some(_) => Err(ApiError::bad_request("muted must be hide or show")),
    }
}

/// Count decidable pending `hosted_seat_request` rows strictly after `after_cursor`
/// (or from the top when `None`), stopping immediately once `count_budget` is
/// reached. Uses a slim projection with a single `LEFT JOIN LATERAL` over
/// `agent_channel_read_grant` (zero N+1 queries) and SQL pushdown of static
/// eligibility predicates.
async fn count_decidable_hosted_seat_requests_after_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    access_layer_enabled: bool,
    after_cursor: Option<InboxCursor>,
    count_budget: i64,
) -> Result<i64, DbError> {
    if count_budget <= 0 {
        return Ok(0);
    }
    let mut scan_cursor = after_cursor;
    let mut seen_ids: HashSet<Uuid> = HashSet::new();
    let mut total_count: i64 = 0;

    loop {
        let remaining = count_budget.saturating_sub(total_count);
        if remaining <= 0 {
            break;
        }
        let batch_limit = remaining.clamp(1, HOSTED_SEAT_REQUESTS_COUNT_BATCH_LIMIT);
        let cursor_ts = scan_cursor.map(|c| c.created_at);
        let cursor_id = scan_cursor.map(|c| c.id);

        let rows = sqlx::query(concat!(
            "SELECT r.id AS seat_request_id, \
                    r.created_at AS requested_at, \
                    r.requested_by_member_id, \
                    a.personal_external_owner_id, \
                    c.kind::text AS channel_kind, \
                    c.browse_listed, \
                    (agent_ms.id IS NOT NULL) AS agent_active_in_channel, \
                    hc.approved_scopes, \
                    t.scopes AS token_scopes, \
                    rg.live_grant_count, \
                    rg.live_grant_id, \
                    rg.live_grant_tier, \
                    rg.live_grant_approved_at, \
                    rg.has_revoked_grant \
               FROM hosted_seat_request r \
               JOIN membership actor_ms \
                 ON actor_ms.workspace_id = r.workspace_id \
                AND actor_ms.channel_id = r.channel_id \
                AND actor_ms.member_id = $2 \
                AND actor_ms.left_at IS NULL \
               JOIN hosted_agent_connection hc \
                 ON hc.workspace_id = r.workspace_id \
                AND hc.id = r.connection_id \
                AND hc.agent_member_id = r.agent_member_id \
                AND hc.status = 'active' \
                AND hc.proved_at IS NOT NULL \
               JOIN member agm \
                 ON agm.workspace_id = r.workspace_id \
                AND agm.id = r.agent_member_id \
                AND agm.kind = 'agent' \
                AND agm.status = 'active' \
                AND agm.deleted_at IS NULL \
               JOIN workspace_membership agwm \
                 ON agwm.workspace_id = agm.workspace_id \
                AND agwm.member_id = agm.id \
               JOIN agent a \
                 ON a.workspace_id = r.workspace_id \
                AND a.member_id = r.agent_member_id \
                AND a.personal_external_owner_id IS NOT NULL \
                AND a.classification_status = 'classified' \
               JOIN agent_profile ap \
                 ON ap.workspace_id = r.workspace_id \
                AND ap.agent_member_id = r.agent_member_id \
                AND ap.paused = false \
               JOIN channel c \
                 ON c.workspace_id = r.workspace_id \
                AND c.id = r.channel_id \
                AND c.archived_at IS NULL \
                AND c.kind IN ('public', 'private') \
               JOIN token t \
                 ON t.workspace_id = hc.workspace_id \
                AND t.id = hc.active_token_id \
                AND t.actor_member_id = hc.agent_member_id \
                AND t.kind = 'agent_bearer' \
                AND t.credential_class IN ('hosted_active', 'hosted_oauth_access') \
                AND t.hosted_connection_id = hc.id \
                AND t.audience = $3 \
                AND ", momo_wire::hosted_credential_stands_sql!(), " \
               LEFT JOIN membership agent_ms \
                 ON agent_ms.workspace_id = r.workspace_id \
                AND agent_ms.channel_id = r.channel_id \
                AND agent_ms.member_id = r.agent_member_id \
                AND agent_ms.left_at IS NULL \
               LEFT JOIN LATERAL ( \
                 SELECT count(*) FILTER (WHERE g.revoked_at IS NULL) AS live_grant_count, \
                        (array_agg(g.id ORDER BY g.id) FILTER (WHERE g.revoked_at IS NULL))[1] AS live_grant_id, \
                        (array_agg(g.tier ORDER BY g.id) FILTER (WHERE g.revoked_at IS NULL))[1] AS live_grant_tier, \
                        (array_agg(g.approved_at ORDER BY g.id) FILTER (WHERE g.revoked_at IS NULL))[1] AS live_grant_approved_at, \
                        COALESCE(bool_or(g.revoked_at IS NOT NULL), false) AS has_revoked_grant \
                   FROM agent_channel_read_grant g \
                  WHERE g.workspace_id = r.workspace_id \
                    AND g.channel_id = r.channel_id \
                    AND g.agent_member_id = r.agent_member_id \
               ) rg ON true \
              WHERE r.workspace_id = $1 \
                AND r.status = 'pending' \
                AND r.requested_by_member_id <> $2 \
                AND a.personal_external_owner_id <> $2 \
                AND NOT (r.channel_id = ANY(hc.approved_channel_ids) AND agent_ms.id IS NOT NULL) \
                AND (r.channel_id = ANY(hc.approved_channel_ids) OR cardinality(hc.approved_channel_ids) < $4) \
                AND ((c.kind = 'public' AND c.browse_listed) OR agent_ms.id IS NOT NULL) \
                AND EXISTS ( \
                  SELECT 1 FROM member owner_m \
                    JOIN workspace_membership owner_wm \
                      ON owner_wm.workspace_id = owner_m.workspace_id \
                     AND owner_wm.member_id = owner_m.id \
                   WHERE owner_m.workspace_id = r.workspace_id \
                     AND owner_m.id = a.personal_external_owner_id \
                     AND owner_m.kind = 'human' \
                     AND owner_m.status = 'active' \
                     AND owner_m.deleted_at IS NULL \
                     AND owner_wm.role <> 'guest' \
                ) \
                AND ($5::timestamptz IS NULL OR (r.created_at, r.id) < ($5, $6)) \
              ORDER BY r.created_at DESC, r.id DESC \
              LIMIT $7",
        ))
        .bind(workspace_id)
        .bind(actor_member_id)
        .bind(HOSTED_AGENT_PORT_AUDIENCE)
        .bind(MAX_HOSTED_APPROVED_CHANNELS as i32)
        .bind(cursor_ts)
        .bind(cursor_id)
        .bind(batch_limit)
        .fetch_all(&mut *conn)
        .await?;

        let fetched = rows.len() as i64;
        let mut last_scanned: Option<InboxCursor> = None;

        for row in rows {
            let seat_request_id: Uuid = row.try_get("seat_request_id")?;
            let requested_at: DateTime<Utc> = row.try_get("requested_at")?;
            last_scanned = Some(InboxCursor {
                created_at: requested_at,
                id: seat_request_id,
            });
            if !seen_ids.insert(seat_request_id) {
                continue;
            }
            let requested_by_member_id: Uuid = row.try_get("requested_by_member_id")?;
            let owner_member_id: Option<Uuid> = row.try_get("personal_external_owner_id")?;
            if seat_decider(
                actor_member_id,
                true,
                true,
                owner_member_id,
                requested_by_member_id,
            ) != SeatDecider::Allowed
            {
                continue;
            }
            let channel_kind: String = row.try_get("channel_kind")?;
            let browse_listed: bool = row.try_get("browse_listed")?;
            let agent_active_in_channel: bool = row.try_get("agent_active_in_channel")?;
            let channel_facts = ChannelQuickAddFacts {
                kind: &channel_kind,
                browse_listed,
                archived: false,
                has_guests: false,
                is_confidential: false,
            };
            if !channel_is_open_to_agent_d13(&channel_facts, agent_active_in_channel) {
                continue;
            }
            let approved_scopes: Vec<String> = row.try_get("approved_scopes")?;
            let token_scopes: Vec<String> = row.try_get("token_scopes")?;
            let live_grant_count: i64 = row.try_get("live_grant_count")?;
            let live_grant_id: Option<Uuid> = row.try_get("live_grant_id")?;
            let live_grant_tier: Option<String> = row.try_get("live_grant_tier")?;
            let live_grant_approved_at: Option<DateTime<Utc>> =
                row.try_get("live_grant_approved_at")?;
            let has_revoked_grant: bool = row.try_get("has_revoked_grant")?;
            let raw_read_state = classify_aggregated_channel_read_grant(
                live_grant_count,
                live_grant_id,
                live_grant_tier.as_deref(),
                live_grant_approved_at,
                has_revoked_grant,
            );
            if evaluate_personal_seat_scopes_and_read_tier(
                &approved_scopes,
                &token_scopes,
                map_raw_read_grant(raw_read_state),
                access_layer_enabled,
            )
            .is_err()
            {
                continue;
            }
            total_count = total_count.saturating_add(1);
            if total_count >= count_budget {
                return Ok(count_budget);
            }
        }

        if fetched < batch_limit || last_scanned.is_none() {
            break;
        }
        scan_cursor = last_scanned;
    }

    Ok(total_count)
}

/// Load currently decidable pending `hosted_seat_request` rows for one
/// workspace admin (#7526 AI-E2, ADR-0162 증보 13 PX2 · ADR-0229 R92).
///
/// Uses the exact same decider rule ([`seat_decider`]) as
/// `POST /v1/workspaces/{ws}/hosted-seat-requests/{request}/decision`:
/// * caller must be an active workspace `owner`/`admin` (channel-admin-only,
///   regular members, and guests return 0 rows and 0 count without reading
///   `hosted_seat_request`);
/// * caller must be an active member (`left_at IS NULL`) of the target channel;
/// * caller must not be the requester or the personal connection's owner;
/// * actual permissions (active proved connection + live active token +
///   valid scopes + guaranteed tier ① / resolvable channel read tier) and live
///   channel eligibility must be confirmed — otherwise fail closed (0 rows, 0
///   count; the pending DB row is preserved untouched).
///
/// Bundles `agent_channel_read_grant` lookup via `LEFT JOIN LATERAL` (zero N+1),
/// paginates up to 50 items per page via keyset `seat_requests_cursor`, and
/// stops early once both the requested page and `count_budget` are satisfied.
async fn load_decidable_hosted_seat_requests_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
    access_layer_enabled: bool,
    collect_rows: bool,
    seat_requests_cursor: Option<InboxCursor>,
    count_budget: i64,
) -> Result<(Vec<HostedSeatRequestInboxDto>, Option<String>, i64), DbError> {
    let is_admin = active_workspace_role(conn, workspace_id, actor_member_id)
        .await
        .map_err(DbError::from)?
        .is_some_and(|role| role.is_admin());
    if !is_admin {
        return Ok((Vec::new(), None, 0));
    }

    if !collect_rows {
        let count = count_decidable_hosted_seat_requests_after_in_tx(
            conn,
            workspace_id,
            actor_member_id,
            access_layer_enabled,
            None,
            count_budget,
        )
        .await?;
        return Ok((Vec::new(), None, count));
    }

    let page_limit = HOSTED_SEAT_REQUESTS_PENDING_LIMIT as usize;
    let mut out = Vec::with_capacity(page_limit.min(16));
    let mut seen_ids: HashSet<Uuid> = HashSet::new();
    let mut last_collected: Option<InboxCursor> = None;
    let mut has_more = false;
    let mut total_count_from_top: i64 = 0;
    let mut scan_cursor = seat_requests_cursor;
    let mut exhausted = false;

    loop {
        let batch_limit = HOSTED_SEAT_REQUESTS_PAGE_BATCH_LIMIT;
        let cursor_ts = scan_cursor.map(|c| c.created_at);
        let cursor_id = scan_cursor.map(|c| c.id);

        let rows = sqlx::query(concat!(
            "SELECT r.id AS seat_request_id, \
                    r.agent_member_id, \
                    r.channel_id, \
                    r.requested_by_member_id, \
                    r.created_at AS requested_at, \
                    req.display_name AS requester_display_name, \
                    req.handle AS requester_handle, \
                    agm.display_name AS agent_display_name, \
                    agm.handle AS agent_handle, \
                    a.personal_external_owner_id, \
                    hc.approved_scopes, \
                    t.scopes AS token_scopes, \
                    c.name AS channel_name, \
                    c.kind::text AS channel_kind, \
                    c.browse_listed, \
                    (agent_ms.id IS NOT NULL) AS agent_active_in_channel, \
                    EXISTS ( \
                      SELECT 1 FROM membership gm \
                      LEFT JOIN workspace_membership gwm \
                        ON gwm.workspace_id = gm.workspace_id \
                       AND gwm.member_id = gm.member_id \
                      WHERE gm.workspace_id = c.workspace_id \
                        AND gm.channel_id = c.id \
                        AND gm.left_at IS NULL \
                        AND (gm.role = 'guest' OR gwm.role = 'guest') \
                    ) AS has_guests, \
                    rg.live_grant_count, \
                    rg.live_grant_id, \
                    rg.live_grant_tier, \
                    rg.live_grant_approved_at, \
                    rg.has_revoked_grant \
               FROM hosted_seat_request r \
               JOIN membership actor_ms \
                 ON actor_ms.workspace_id = r.workspace_id \
                AND actor_ms.channel_id = r.channel_id \
                AND actor_ms.member_id = $2 \
                AND actor_ms.left_at IS NULL \
               JOIN member req \
                 ON req.workspace_id = r.workspace_id \
                AND req.id = r.requested_by_member_id \
               JOIN hosted_agent_connection hc \
                 ON hc.workspace_id = r.workspace_id \
                AND hc.id = r.connection_id \
                AND hc.agent_member_id = r.agent_member_id \
                AND hc.status = 'active' \
                AND hc.proved_at IS NOT NULL \
               JOIN member agm \
                 ON agm.workspace_id = r.workspace_id \
                AND agm.id = r.agent_member_id \
                AND agm.kind = 'agent' \
                AND agm.status = 'active' \
                AND agm.deleted_at IS NULL \
               JOIN workspace_membership agwm \
                 ON agwm.workspace_id = agm.workspace_id \
                AND agwm.member_id = agm.id \
               JOIN agent a \
                 ON a.workspace_id = r.workspace_id \
                AND a.member_id = r.agent_member_id \
                AND a.personal_external_owner_id IS NOT NULL \
                AND a.classification_status = 'classified' \
               JOIN agent_profile ap \
                 ON ap.workspace_id = r.workspace_id \
                AND ap.agent_member_id = r.agent_member_id \
                AND ap.paused = false \
               JOIN channel c \
                 ON c.workspace_id = r.workspace_id \
                AND c.id = r.channel_id \
                AND c.archived_at IS NULL \
                AND c.kind IN ('public', 'private') \
               JOIN token t \
                 ON t.workspace_id = hc.workspace_id \
                AND t.id = hc.active_token_id \
                AND t.actor_member_id = hc.agent_member_id \
                AND t.kind = 'agent_bearer' \
                AND t.credential_class IN ('hosted_active', 'hosted_oauth_access') \
                AND t.hosted_connection_id = hc.id \
                AND t.audience = $3 \
                AND ", momo_wire::hosted_credential_stands_sql!(), " \
               LEFT JOIN membership agent_ms \
                 ON agent_ms.workspace_id = r.workspace_id \
                AND agent_ms.channel_id = r.channel_id \
                AND agent_ms.member_id = r.agent_member_id \
                AND agent_ms.left_at IS NULL \
               LEFT JOIN LATERAL ( \
                 SELECT count(*) FILTER (WHERE g.revoked_at IS NULL) AS live_grant_count, \
                        (array_agg(g.id ORDER BY g.id) FILTER (WHERE g.revoked_at IS NULL))[1] AS live_grant_id, \
                        (array_agg(g.tier ORDER BY g.id) FILTER (WHERE g.revoked_at IS NULL))[1] AS live_grant_tier, \
                        (array_agg(g.approved_at ORDER BY g.id) FILTER (WHERE g.revoked_at IS NULL))[1] AS live_grant_approved_at, \
                        COALESCE(bool_or(g.revoked_at IS NOT NULL), false) AS has_revoked_grant \
                   FROM agent_channel_read_grant g \
                  WHERE g.workspace_id = r.workspace_id \
                    AND g.channel_id = r.channel_id \
                    AND g.agent_member_id = r.agent_member_id \
               ) rg ON true \
              WHERE r.workspace_id = $1 \
                AND r.status = 'pending' \
                AND r.requested_by_member_id <> $2 \
                AND a.personal_external_owner_id <> $2 \
                AND NOT (r.channel_id = ANY(hc.approved_channel_ids) AND agent_ms.id IS NOT NULL) \
                AND (r.channel_id = ANY(hc.approved_channel_ids) OR cardinality(hc.approved_channel_ids) < $4) \
                AND ((c.kind = 'public' AND c.browse_listed) OR agent_ms.id IS NOT NULL) \
                AND EXISTS ( \
                  SELECT 1 FROM member owner_m \
                    JOIN workspace_membership owner_wm \
                      ON owner_wm.workspace_id = owner_m.workspace_id \
                     AND owner_wm.member_id = owner_m.id \
                   WHERE owner_m.workspace_id = r.workspace_id \
                     AND owner_m.id = a.personal_external_owner_id \
                     AND owner_m.kind = 'human' \
                     AND owner_m.status = 'active' \
                     AND owner_m.deleted_at IS NULL \
                     AND owner_wm.role <> 'guest' \
                ) \
                AND ($5::timestamptz IS NULL OR (r.created_at, r.id) < ($5, $6)) \
              ORDER BY r.created_at DESC, r.id DESC \
              LIMIT $7",
        ))
        .bind(workspace_id)
        .bind(actor_member_id)
        .bind(HOSTED_AGENT_PORT_AUDIENCE)
        .bind(MAX_HOSTED_APPROVED_CHANNELS as i32)
        .bind(cursor_ts)
        .bind(cursor_id)
        .bind(batch_limit)
        .fetch_all(&mut *conn)
        .await?;

        let fetched = rows.len() as i64;
        let mut last_scanned: Option<InboxCursor> = None;

        for row in rows {
            let seat_request_id: Uuid = row.try_get("seat_request_id")?;
            let requested_at: DateTime<Utc> = row.try_get("requested_at")?;
            let row_cursor = InboxCursor {
                created_at: requested_at,
                id: seat_request_id,
            };
            last_scanned = Some(row_cursor);
            if !seen_ids.insert(seat_request_id) {
                continue;
            }
            let requested_by_member_id: Uuid = row.try_get("requested_by_member_id")?;
            let owner_member_id: Option<Uuid> = row.try_get("personal_external_owner_id")?;
            if seat_decider(
                actor_member_id,
                true,
                is_admin,
                owner_member_id,
                requested_by_member_id,
            ) != SeatDecider::Allowed
            {
                continue;
            }
            let channel_id: Uuid = row.try_get("channel_id")?;
            let agent_member_id: Uuid = row.try_get("agent_member_id")?;
            let channel_kind: String = row.try_get("channel_kind")?;
            let browse_listed: bool = row.try_get("browse_listed")?;
            let agent_active_in_channel: bool = row.try_get("agent_active_in_channel")?;
            let has_guests: bool = row.try_get("has_guests")?;
            let is_confidential = channel_is_confidential(conn, workspace_id, channel_id).await?;
            let channel_facts = ChannelQuickAddFacts {
                kind: &channel_kind,
                browse_listed,
                archived: false,
                has_guests,
                is_confidential,
            };
            if !channel_is_open_to_agent_d13(&channel_facts, agent_active_in_channel) {
                continue;
            }

            let approved_scopes: Vec<String> = row.try_get("approved_scopes")?;
            let token_scopes: Vec<String> = row.try_get("token_scopes")?;
            let live_grant_count: i64 = row.try_get("live_grant_count")?;
            let live_grant_id: Option<Uuid> = row.try_get("live_grant_id")?;
            let live_grant_tier: Option<String> = row.try_get("live_grant_tier")?;
            let live_grant_approved_at: Option<DateTime<Utc>> =
                row.try_get("live_grant_approved_at")?;
            let has_revoked_grant: bool = row.try_get("has_revoked_grant")?;
            let raw_read_state = classify_aggregated_channel_read_grant(
                live_grant_count,
                live_grant_id,
                live_grant_tier.as_deref(),
                live_grant_approved_at,
                has_revoked_grant,
            );
            let Ok(scope_verdict) = evaluate_personal_seat_scopes_and_read_tier(
                &approved_scopes,
                &token_scopes,
                map_raw_read_grant(raw_read_state),
                access_layer_enabled,
            ) else {
                continue;
            };

            if seat_requests_cursor.is_none() {
                total_count_from_top = total_count_from_top.saturating_add(1).min(count_budget);
            }

            if out.len() >= page_limit {
                has_more = true;
                // On a continuation page we only need the page + lookahead here;
                // total count is computed separately from the top.
                // On the first page we can stop immediately once count_budget is also met.
                if seat_requests_cursor.is_some() || total_count_from_top >= count_budget {
                    break;
                }
                continue;
            }

            let raw_requester_name: String = row.try_get("requester_display_name")?;
            let requester_handle: String = row.try_get("requester_handle")?;
            let raw_agent_name: String = row.try_get("agent_display_name")?;
            let agent_handle: String = row.try_get("agent_handle")?;
            let channel_name: Option<String> = row.try_get("channel_name")?;

            last_collected = Some(row_cursor);
            out.push(HostedSeatRequestInboxDto {
                kind: INBOX_HOSTED_SEAT_REQUEST_KIND,
                seat_request_id: seat_request_id.to_string(),
                requested_at: iso(requested_at),
                requester: HostedSeatRequestRequesterDto {
                    member_id: requested_by_member_id.to_string(),
                    display_name: inert_display_name(&raw_requester_name),
                    handle: requester_handle,
                },
                agent: HostedSeatRequestAgentDto {
                    member_id: agent_member_id.to_string(),
                    display_name: inert_display_name(&raw_agent_name),
                    handle: agent_handle,
                    classification: "personal",
                    execution_place: "external_connection",
                    verified_brand_badge: None,
                },
                channel: HostedSeatRequestChannelDto {
                    id: channel_id.to_string(),
                    name: channel_name,
                    kind: channel_kind,
                    has_guests,
                    is_confidential,
                },
                effective_scopes: scope_verdict.effective_scopes,
                effective_read_tier: scope_verdict.effective_read_tier.as_str(),
                effective_read_grant_id: scope_verdict
                    .effective_read_grant_id
                    .map(|id| id.to_string()),
                effective_read_approved_at_ms: scope_verdict.effective_read_approved_at_ms,
                can_write_messages: scope_verdict.can_write_messages,
                can_report_runs: scope_verdict.can_report_runs,
                can_receive_inbox: scope_verdict.can_receive_inbox,
                can_claim_jobs: scope_verdict.can_claim_jobs,
                can_propose_workspace_actions: scope_verdict.can_propose_workspace_actions,
                callable_audience: TeammateCallValue::OwnerOnly.as_wire(),
            });
        }

        if fetched < batch_limit || last_scanned.is_none() {
            exhausted = true;
            break;
        }
        scan_cursor = last_scanned;
        if out.len() >= page_limit && has_more {
            break;
        }
    }

    let next_cursor = if has_more {
        last_collected.map(|cursor| cursor.encode())
    } else {
        None
    };

    let total_count = if seat_requests_cursor.is_some() {
        count_decidable_hosted_seat_requests_after_in_tx(
            conn,
            workspace_id,
            actor_member_id,
            access_layer_enabled,
            None,
            count_budget,
        )
        .await?
    } else if !exhausted && total_count_from_top < count_budget {
        let remaining_budget = count_budget.saturating_sub(total_count_from_top);
        let tail = count_decidable_hosted_seat_requests_after_in_tx(
            conn,
            workspace_id,
            actor_member_id,
            access_layer_enabled,
            scan_cursor,
            remaining_budget,
        )
        .await?;
        total_count_from_top.saturating_add(tail).min(count_budget)
    } else {
        total_count_from_top.min(count_budget)
    };

    Ok((out, next_cursor, total_count))
}

/// Combine unread inbox items and unread team-memory admin notices for the inbox wire count.
/// Developer tokens (`is_person_session = false`) never see admin notices in their count.
fn inbox_unread_total(unread_items: i64, unread_notices: i64, is_person_session: bool) -> i64 {
    let notices = if is_person_session { unread_notices } else { 0 };
    unread_items
        .saturating_add(notices)
        .min(momo_messaging::INBOX_UNREAD_COUNT_CAP)
}

/// The open confirmations that are `member`'s to give, oldest first, and how many there are up to `budget`.
/// Only of projects the member is in now and that are not archived: the others cannot be answered.
async fn work_confirmations_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    with_rows: bool,
    budget: i64,
) -> Result<(Vec<WorkConfirmationInboxDto>, i64), DbError> {
    let waiting = format!(
        "FROM work_item_step s \
         JOIN work_item w ON w.workspace_id = s.workspace_id AND w.id = s.work_item_id \
         JOIN LATERAL (SELECT p.name {} AND p.id = s.project_id AND p.archived_at IS NULL) pr ON true \
        WHERE s.workspace_id = $1 AND {MY_TURN}",
        crate::routes::projects::visible_project_sql()
    );
    let count: i64 = sqlx::query_scalar(&format!(
        "SELECT count(*) FROM (SELECT 1 {waiting} LIMIT $3) counted"
    ))
    .bind(workspace_id)
    .bind(member_id)
    .bind(budget.max(0))
    .fetch_one(&mut *conn)
    .await?;
    if !with_rows {
        return Ok((Vec::new(), count));
    }
    let rows = sqlx::query(&format!(
        "SELECT w.number, w.title, s.project_id, pr.name AS project_name, s.stage_name, s.id AS step_id, \
                s.opened_at {waiting} ORDER BY s.opened_at, s.id LIMIT $3"
    ))
    .bind(workspace_id)
    .bind(member_id)
    .bind(WORK_CONFIRMATIONS_LIMIT)
    .fetch_all(&mut *conn)
    .await?;
    let rows = rows
        .iter()
        .map(|row| {
            Ok(WorkConfirmationInboxDto {
                number: row.try_get("number")?,
                title: row.try_get("title")?,
                project_id: row.try_get::<Uuid, _>("project_id")?.to_string(),
                project_name: row.try_get("project_name")?,
                stage_name: row.try_get("stage_name")?,
                step_id: row.try_get::<Uuid, _>("step_id")?.to_string(),
                requested_at: iso(row.try_get("opened_at")?),
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?;
    Ok((rows, count))
}

/// Who last gave the item `q` to its assignee `$2`, or rewrote it for them, and when: only the audit rows know.
/// Naming the assignee it already had gives nothing (`from` is then that same person), and of the edits only someone
/// else's title or description counts: what takes 「받음」 back (`rewrites` in `work_items`). `given_at` is when someone
/// else made `$2` the assignee, and null when they took it on themselves, whoever rewrote it since.
///
/// The last row is the last by `id`, the moment it was written; `created_at` is when its transaction began. One read
/// of the item's rows, by `audit_target_idx`: a `LIMIT 1` would invite a walk back through the whole log.
const LAST_GIVEN: &str = "SELECT (array_agg(a.actor_member_id ORDER BY a.id DESC))[1] AS by_id, \
            (array_agg(a.created_at ORDER BY a.id DESC))[1] AS came, \
            (array_agg(CASE WHEN a.actor_member_id <> $2 THEN a.created_at END ORDER BY a.id DESC) \
               FILTER (WHERE a.action IN ('work_item.assignee_changed', 'work_item.transferred_to_project')))[1] AS given_at \
       FROM audit_log a \
      WHERE q.to_accept \
        AND a.workspace_id = $1 AND a.target_type = 'work_item' AND a.target_id = q.id \
        AND (a.action = 'work_item.transferred_to_project' OR (a.action = 'work_item.assignee_changed' \
              AND a.detail->>'from' IS DISTINCT FROM a.subject_member_id::text) \
          OR (a.action = 'work_item.updated' AND a.actor_member_id <> $2 \
              AND a.detail->'changed' ?| ARRAY['work_item_title_changed', \
                                               'work_item_description_changed']))";

/// The step that ended before the open agent step of `q`, while no tool holds that one. Past the ones the server
/// returned itself: they have a `reason_code`, and stand between a person's return and now when the flow changed
/// in between.
const STEP_BEFORE: &str =
    "SELECT r.actor, r.outcome, r.ended_by_member_id AS by_id, r.reason, r.ended_at \
       FROM work_item_step r \
      WHERE q.step_actor = 'agent' AND q.holder_member_id IS NULL \
        AND r.workspace_id = $1 AND r.work_item_id = q.id AND r.seq < q.seq \
        AND r.reason_code IS NULL \
      ORDER BY r.seq DESC LIMIT 1";

/// What came to `member` and still waits (ADR-0236 증보 가1 · 가7): the work newest first, then the projects. It is
/// what the rows say now, so nothing is written when it comes or goes. What the member did themselves is not in it.
///
/// An item is one row, by this order: 「내 확인 차례」 (left out here) → returned → assigned. Returned comes first
/// when it was returned after someone else gave it to them, or when nobody did or they have accepted it since: a
/// person may work without accepting, and would never see why it came back.
///
/// 내가 차단한 사람이 넣은 들어감은 줄도 수도 없어요(ADR-0236 증보 가5). 맡음과 되돌아옴은 일을 빠뜨리지 않게 그대로 서요.
async fn work_arrivals_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Vec<WorkArrivalInboxDto>, DbError> {
    let seen = crate::routes::projects::visible_project_sql();
    // `IS NOT TRUE`: a halted item has no open step, so MY_TURN is NULL there and `NOT` would lose the item.
    let rows = sqlx::query(&format!(
        "WITH mine AS ( \
           SELECT w.id, w.number, w.title, w.assignee_accepted_at IS NULL AS to_accept, \
                  w.description IS NOT NULL AS has_description, \
                  pr.id AS project_id, pr.name AS project_name, \
                  s.seq, s.actor AS step_actor, s.holder_member_id \
             FROM work_item w \
             JOIN LATERAL (SELECT p.id, p.name {seen} \
                              AND p.id = w.project_id AND p.archived_at IS NULL) pr ON true \
             LEFT JOIN work_item_step s \
               ON s.workspace_id = w.workspace_id AND s.work_item_id = w.id AND s.ended_at IS NULL \
            WHERE w.workspace_id = $1 AND w.assignee_member_id = $2 \
              AND w.state = 'open' AND w.accepted_at IS NOT NULL \
              AND ({MY_TURN}) IS NOT TRUE \
         ), judged AS ( \
           SELECT q.*, g.by_id, g.came, g.given_at, \
                  b.by_id AS back_by, b.reason AS back_reason, b.ended_at AS back_at, \
                  q.to_accept AND g.by_id IS DISTINCT FROM $2 AS assigned, \
                  COALESCE(b.actor = 'person' AND b.outcome = '{RETURNED}' AND b.by_id <> $2, false) \
                    AS came_back \
             FROM mine q \
             LEFT JOIN LATERAL ({LAST_GIVEN}) g ON true \
             LEFT JOIN LATERAL ({STEP_BEFORE}) b ON true \
         ), placed AS ( \
           SELECT j.*, j.came_back \
                       AND (j.given_at IS NULL OR j.back_at > j.given_at) AS returned \
             FROM judged j \
         ) \
         SELECT CASE WHEN l.returned THEN 'returned' ELSE 'assigned' END AS kind, \
                l.project_id, l.project_name, \
                CASE WHEN l.returned THEN l.back_by ELSE l.by_id END AS by_id, \
                l.number, l.title, \
                CASE WHEN l.returned THEN l.back_reason END AS reason, \
                CASE WHEN l.to_accept THEN l.has_description END AS has_description, \
                CASE WHEN l.returned THEN l.back_at ELSE l.came END AS came, 0 AS part \
           FROM placed l WHERE l.returned OR l.assigned \
         UNION ALL \
         SELECT 'joined', p.id, p.name, pm.added_by_member_id, NULL, NULL, NULL, NULL, pm.joined_at, 1 \
           {seen} AND p.archived_at IS NULL AND pm.entry_unseen \
           AND NOT EXISTS (SELECT 1 FROM momo_block_private.blocked_among( \
                             $1, ARRAY[$2]::uuid[], NULL::uuid[], pm.added_by_member_id)) \
          ORDER BY part, came DESC NULLS LAST, number DESC, project_id LIMIT $3"
    ))
    .bind(workspace_id)
    .bind(member_id)
    .bind(WORK_ARRIVALS_LIMIT)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .iter()
        .map(|row| {
            let title: Option<String> = row.try_get("title")?;
            let has_description: Option<bool> = row.try_get("has_description")?;
            let text_version = title
                .as_deref()
                .filter(|_| has_description == Some(false))
                .map(|title| crate::routes::work_items::text_version(title, None));
            Ok(WorkArrivalInboxDto {
                kind: row.try_get("kind")?,
                project_id: row.try_get::<Uuid, _>("project_id")?.to_string(),
                project_name: row.try_get("project_name")?,
                by_member_id: row
                    .try_get::<Option<Uuid>, _>("by_id")?
                    .map(|id| id.to_string()),
                number: row.try_get("number")?,
                title,
                reason: row.try_get("reason")?,
                has_description,
                text_version,
            })
        })
        .collect::<Result<Vec<_>, sqlx::Error>>()?)
}

/// 「열어 봄」 (ADR-0236 증보 가7): the project `member` was put in is not new to them any more. `false`, the answer of an
/// unknown id, unless they see the project now and it is not archived. That they opened it is all that is kept:
/// no time, no audit row, no frame.
async fn mark_project_entry_seen_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    project_id: Uuid,
) -> Result<bool, DbError> {
    let open: bool = sqlx::query_scalar(&format!(
        "SELECT EXISTS (SELECT 1 {} AND p.id = $3 AND p.archived_at IS NULL)",
        crate::routes::projects::visible_project_sql()
    ))
    .bind(workspace_id)
    .bind(member_id)
    .bind(project_id)
    .fetch_one(&mut *conn)
    .await?;
    if open {
        sqlx::query(
            "UPDATE project_member SET entry_unseen = false \
              WHERE workspace_id = $1 AND member_id = $2 AND project_id = $3 \
                AND left_at IS NULL AND entry_unseen",
        )
        .bind(workspace_id)
        .bind(member_id)
        .bind(project_id)
        .execute(&mut *conn)
        .await?;
    }
    Ok(open)
}

/// `GET /v1/workspaces/{ws}/inbox`
///
/// **A developer token (ADR-0216 D4 · F17 · R11, #4660)** reads this page as its person,
/// with every field of the answer decided for it:
/// - `approvalsPending` is always `[]`, `hostedSeatRequestsPending` is always `[]`, and
///   `todoCount` is always `0` — approval cards and personal seat requests never reach the
///   developer door, so those lists are not even read;
/// - `items` and `unreadCount` cover only the token's restricted channels (∩ today's
///   memberships) when it has a restriction, as an argument of the domain read so the
///   page size, the cursor and the count agree with each other;
/// - nothing is marked read (this is a `GET`; the read routes are not on the token's
///   table at all).
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Query(query): Query<InboxQuery>,
    // ADR-0216 (#4660): present only for a developer token, and only able to narrow.
    dev_credential: Option<Extension<DevCredential>>,
) -> Result<Json<InboxPageDto>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    require_human(&principal, "the inbox is for human members")?;
    let filter = parse_filter(query.filter.as_deref())?;
    let show_muted = parse_muted(query.muted.as_deref())?;
    // Strict, like the replies cursor: a bad cursor must not silently restart
    // the list from the top.
    let cursor = match query.cursor.as_deref() {
        None | Some("") => None,
        Some(token) => Some(
            InboxCursor::decode(token)
                .ok_or_else(|| ApiError::bad_request("invalid inbox cursor"))?,
        ),
    };
    let seat_requests_cursor = match query.seat_requests_cursor.as_deref() {
        None | Some("") => None,
        Some(token) => Some(
            InboxCursor::decode(token)
                .ok_or_else(|| ApiError::bad_request("invalid seatRequestsCursor"))?,
        ),
    };
    let limit = clamp_inbox_limit(query.limit.as_deref().and_then(|raw| raw.parse().ok()));
    let member_id = principal.member_id;
    let first_page = cursor.is_none();
    let dev_credential = dev_credential.map(|Extension(credential)| credential);
    let is_person_session = dev_credential.is_none();
    let is_full_person_session = full_person_session.is_some() && is_person_session;
    // ADR-0216 F17 — decided before the transaction and from the marker alone: a
    // developer token's page never carries approval cards, on any page.
    let with_approvals = first_page && is_person_session;
    // #7526 AI-E2 — personal seat requests surface on a full human app session
    // when the filter includes todo items (`all` or `unread`), either on the
    // first page or when explicitly continuing with `seatRequestsCursor`.
    let collect_seat_requests = is_full_person_session
        && matches!(filter, InboxFilter::All | InboxFilter::Unread)
        && (first_page || seat_requests_cursor.is_some());
    // ADR-0216 D4 — the token's channel restriction, owned so the transaction carries it.
    let restricted_to: Option<Vec<Uuid>> =
        dev_credential.and_then(|credential| credential.channel_ids);
    // ADR-0226 D10 · 증보 E6 (#7237) — stubs only, for every door that reads this page.
    let with_refs = state.message_refs_enabled;
    let access_layer_enabled = state.channel_access_layer_enabled;
    // ADR-0236 D10 — a full person session only, and only where projects are on.
    let with_work = is_full_person_session && state.projects_enabled;
    let now = Utc::now();

    struct InboxListLoaded {
        page: momo_messaging::InboxPage,
        approvals_pending: Vec<ApprovalDto>,
        hosted_seat_requests_pending: Vec<HostedSeatRequestInboxDto>,
        hosted_seat_requests_next_cursor: Option<String>,
        todo_count: i64,
        team_memory_notices: Vec<TeamMemoryAdminNoticeDto>,
        event_subscription_notices: Vec<EventSubscriptionNoticeDto>,
        mention_renotify: Option<MentionRenotifyDto>,
        work_confirmations_pending: Vec<WorkConfirmationInboxDto>,
        work_arrivals_pending: Vec<WorkArrivalInboxDto>,
        unread_notices: i64,
    }

    let read_state = state.clone();
    let outcome: DbRejectable<InboxListLoaded> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if !is_active_human_member_in_tx(conn, member_id).await? {
                    return Ok(Err(ApiError::forbidden(
                        "not an active human workspace member",
                    )));
                }
                let page = list_inbox_within_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    filter,
                    cursor,
                    limit,
                    show_muted,
                    ChannelRestriction::from_channel_ids(restricted_to.as_deref()),
                    with_refs,
                )
                .await?;
                let (approvals_pending, count) = if with_approvals || is_full_person_session {
                    pending_for_viewer(
                        conn,
                        &read_state,
                        workspace_id,
                        member_id,
                        now,
                        with_approvals,
                    )
                    .await?
                } else {
                    (Vec::new(), 0)
                };
                let approvals_to_decide = if is_full_person_session { count } else { 0 };
                let seat_requests_count_budget =
                    momo_messaging::INBOX_UNREAD_COUNT_CAP.saturating_sub(approvals_to_decide);
                let (
                    hosted_seat_requests_pending,
                    hosted_seat_requests_next_cursor,
                    seat_requests_count,
                ) = if is_full_person_session {
                    load_decidable_hosted_seat_requests_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        access_layer_enabled,
                        collect_seat_requests,
                        seat_requests_cursor,
                        seat_requests_count_budget,
                    )
                    .await?
                } else {
                    (Vec::new(), None, 0)
                };
                let (work_confirmations_pending, confirmations_count) = if with_work {
                    work_confirmations_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        first_page,
                        momo_messaging::INBOX_UNREAD_COUNT_CAP,
                    )
                    .await?
                } else {
                    (Vec::new(), 0)
                };
                let work_arrivals_pending = if with_work && first_page {
                    work_arrivals_in_tx(conn, workspace_id, member_id).await?
                } else {
                    Vec::new()
                };
                let todo_count = approvals_to_decide
                    .saturating_add(seat_requests_count)
                    .saturating_add(confirmations_count)
                    .min(momo_messaging::INBOX_UNREAD_COUNT_CAP);
                let team_memory_notices = if first_page && is_full_person_session {
                    list_team_memory_admin_notices_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        TEAM_MEMORY_NOTICES_LIMIT,
                    )
                    .await?
                    .iter()
                    .map(team_memory_notice_dto)
                    .collect()
                } else {
                    Vec::new()
                };
                let event_subscription_notices = if with_approvals {
                    list_event_subscription_notices_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        TEAM_MEMORY_NOTICES_LIMIT,
                    )
                    .await?
                    .iter()
                    .map(event_subscription_notice_dto)
                    .collect()
                } else {
                    Vec::new()
                };
                let mention_renotify = if with_approvals {
                    latest_valid_mention_renotify_in_tx(conn, workspace_id, member_id)
                        .await?
                        .map(mention_renotify_dto)
                } else {
                    None
                };
                let mut unread_notices = if is_person_session {
                    unread_event_subscription_notices_in_tx(conn, workspace_id, member_id).await?
                } else {
                    0
                };
                if is_full_person_session {
                    unread_notices = unread_notices.saturating_add(
                        unread_team_memory_admin_notice_count_in_tx(conn, workspace_id, member_id)
                            .await?,
                    );
                }
                Ok(Ok(InboxListLoaded {
                    page,
                    approvals_pending,
                    hosted_seat_requests_pending,
                    hosted_seat_requests_next_cursor,
                    todo_count,
                    team_memory_notices,
                    event_subscription_notices,
                    mention_renotify,
                    work_confirmations_pending,
                    work_arrivals_pending,
                    unread_notices,
                }))
            })
        })
        .await;

    let InboxListLoaded {
        page,
        approvals_pending,
        hosted_seat_requests_pending,
        hosted_seat_requests_next_cursor,
        todo_count,
        team_memory_notices,
        event_subscription_notices,
        mention_renotify,
        work_confirmations_pending,
        work_arrivals_pending,
        unread_notices,
    } = settle_db("inbox.list", outcome)?;
    let unread_count = inbox_unread_total(page.unread_count, unread_notices, is_person_session);
    Ok(Json(InboxPageDto {
        items: page.items.iter().map(item_dto).collect(),
        next_cursor: page.next_cursor.map(|cursor| cursor.encode()),
        unread_count,
        approvals_pending,
        hosted_seat_requests_pending,
        hosted_seat_requests_next_cursor,
        todo_count,
        team_memory_notices,
        event_subscription_notices,
        mention_renotify,
        work_confirmations_pending,
        work_arrivals_pending,
    }))
}

/// `PUT /v1/workspaces/{ws}/inbox/{item}/read`
///
/// **A developer token (ADR-0216 증보 L14 · D18 3 · D23)**: the item's channel must be one the
/// person is in today and inside the token's restriction, or it is the missing item's 404; the
/// `unreadCount` it returns counts inside the restriction and excludes admin notices.
///
/// The id of a project clears its `joined` row of `workArrivalsPending` (ADR-0236 증보 가7), last of all and for a full
/// person session only.
pub async fn read_item(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, item)): Path<(String, String)>,
    dev_credential: Option<Extension<DevCredential>>,
) -> Result<Json<InboxItemReadDto>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    require_human(&principal, "the inbox is for human members")?;
    let item_id = path_uuid(&item, "invalid inbox item id")?;
    let member_id = principal.member_id;
    let dev_credential = dev_credential.map(|Extension(credential)| credential);
    let from_dev = dev_credential.is_some();
    let is_person_session = !from_dev;
    let opens_projects = full_person_session.is_some() && state.projects_enabled;
    let restricted_to: Option<Vec<Uuid>> =
        dev_credential.and_then(|credential| credential.channel_ids);

    let outcome: DbRejectable<InboxItemReadDto> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if !is_active_human_member_in_tx(conn, member_id).await? {
                    return Ok(Err(ApiError::forbidden(
                        "not an active human workspace member",
                    )));
                }
                let restriction = ChannelRestriction::from_channel_ids(restricted_to.as_deref());
                if from_dev
                    && !inbox_item_reachable_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        item_id,
                        restriction,
                    )
                    .await?
                {
                    return Ok(Err(ApiError::not_found("inbox item not found")));
                }
                let read_at = if let Some(read) =
                    mark_inbox_item_read_in_tx(conn, workspace_id, member_id, item_id).await?
                {
                    read.read_at
                } else if is_person_session {
                    if let Some(notice_read_at) = mark_team_memory_admin_notice_read_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        item_id,
                    )
                    .await?
                    {
                        notice_read_at
                    } else if let Some(notice_read_at) = mark_event_subscription_notice_read_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        item_id,
                    )
                    .await?
                    {
                        notice_read_at
                    } else if opens_projects
                        && mark_project_entry_seen_in_tx(conn, workspace_id, member_id, item_id)
                            .await?
                    {
                        // The time of this answer, which the app expects. It is written nowhere.
                        Utc::now()
                    } else {
                        return Ok(Err(ApiError::not_found("inbox item not found")));
                    }
                } else {
                    return Ok(Err(ApiError::not_found("inbox item not found")));
                };
                let unread_items = inbox_unread_count_within_in_tx(
                    conn,
                    workspace_id,
                    member_id,
                    false,
                    restriction,
                )
                .await?;
                let unread_notices = if is_person_session {
                    unread_team_memory_admin_notice_count_in_tx(conn, workspace_id, member_id)
                        .await?
                        .saturating_add(
                            unread_event_subscription_notices_in_tx(conn, workspace_id, member_id)
                                .await?,
                        )
                } else {
                    0
                };
                let unread_count =
                    inbox_unread_total(unread_items, unread_notices, is_person_session);
                Ok(Ok(InboxItemReadDto {
                    id: item_id.to_string(),
                    read_at: iso(read_at),
                    unread_count,
                }))
            })
        })
        .await;
    Ok(Json(settle_db("inbox.read_item", outcome)?))
}

/// `POST /v1/workspaces/{ws}/inbox/read-all`
pub async fn read_all(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Query(query): Query<ReadAllQuery>,
) -> Result<Json<InboxReadAllDto>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    require_human(&principal, "the inbox is for human members")?;
    let filter = parse_filter(query.filter.as_deref())?;
    let show_muted = parse_muted(query.muted.as_deref())?;
    let member_id = principal.member_id;

    let outcome: DbRejectable<InboxReadAllDto> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if !is_active_human_member_in_tx(conn, member_id).await? {
                    return Ok(Err(ApiError::forbidden(
                        "not an active human workspace member",
                    )));
                }
                let done =
                    mark_inbox_read_all_in_tx(conn, workspace_id, member_id, filter, show_muted)
                        .await?;
                let marked_notices = if matches!(filter, InboxFilter::All | InboxFilter::Unread) {
                    mark_all_team_memory_admin_notices_read_in_tx(conn, workspace_id, member_id)
                        .await?
                        .saturating_add(
                            mark_all_event_subscription_notices_read_in_tx(
                                conn,
                                workspace_id,
                                member_id,
                            )
                            .await?,
                        )
                } else {
                    0
                };
                let unread_items =
                    inbox_unread_count_in_tx(conn, workspace_id, member_id, show_muted).await?;
                let unread_notices =
                    unread_team_memory_admin_notice_count_in_tx(conn, workspace_id, member_id)
                        .await?
                        .saturating_add(
                            unread_event_subscription_notices_in_tx(conn, workspace_id, member_id)
                                .await?,
                        );
                let unread_count = unread_items
                    .saturating_add(unread_notices)
                    .min(momo_messaging::INBOX_UNREAD_COUNT_CAP);
                Ok(Ok(InboxReadAllDto {
                    marked: done.marked.saturating_add(marked_notices),
                    unread_count,
                }))
            })
        })
        .await;
    Ok(Json(settle_db("inbox.read_all", outcome)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_messaging::{
        InboxChannel, InboxMessage, MessageRefKind, MessageRefRole, MessageRefStub,
    };
    use uuid::Uuid;

    #[test]
    fn the_wire_is_camel_case_and_names_no_member_of_the_inbox() {
        let item = InboxItemView {
            id: Uuid::from_u128(1),
            kind: "reply_to_me".into(),
            reasons: vec!["reply_to_me".into()],
            channel: InboxChannel {
                id: Uuid::from_u128(2),
                name: Some("agent-lab".into()),
                kind: "public".into(),
            },
            message: InboxMessage {
                id: Uuid::from_u128(3),
                seq: 9,
                author_member_id: Uuid::from_u128(4),
                preview: "hi".into(),
                deleted: false,
            },
            quoted: None,
            root_id: None,
            actor_member_id: Uuid::from_u128(4),
            created_at: Utc::now(),
            read_at: None,
            refs: Vec::new(),
        };
        let json = serde_json::to_value(item_dto(&item)).unwrap();
        for key in [
            "id",
            "kind",
            "reasons",
            "channel",
            "message",
            "actorMemberId",
            "createdAt",
            "readAt",
        ] {
            assert!(json.get(key).is_some(), "missing {key}: {json}");
        }
        assert_eq!(
            json["message"]["authorMemberId"],
            Uuid::from_u128(4).to_string()
        );
        assert!(json.get("quotedMessage").is_none(), "absent, not null");
        assert!(
            json.get("memberId").is_none(),
            "an item never names its owner on the wire"
        );
        assert!(json["readAt"].is_null());
        assert!(json.get("refs").is_none(), "no stubs: absent, not []");

        // ADR-0226 증보 E6 (#7237): a stub is exactly id · role · kind · ordinal.
        let mut with_refs = item;
        with_refs.refs = vec![MessageRefStub {
            id: Uuid::from_u128(5),
            role: MessageRefRole::Origin,
            kind: MessageRefKind::Message,
            ordinal: 0,
        }];
        let json = serde_json::to_value(item_dto(&with_refs)).unwrap();
        assert_eq!(
            json["refs"],
            serde_json::json!([{"id": Uuid::from_u128(5).to_string(), "role": "origin", "kind": "message", "ordinal": 0}])
        );
    }

    #[test]
    fn query_values_are_closed() {
        assert_eq!(parse_filter(None).unwrap(), InboxFilter::All);
        assert!(parse_filter(Some("task")).is_err());
        assert!(!parse_muted(None).unwrap());
        assert!(parse_muted(Some("show")).unwrap());
        assert!(parse_muted(Some("maybe")).is_err());
    }

    #[test]
    fn team_memory_notice_dto_carries_only_fact_and_zero_memory_keys() {
        let notice = TeamMemoryAdminNotice {
            id: Uuid::from_u128(10),
            workspace_id: Uuid::from_u128(11),
            recipient_member_id: Uuid::from_u128(12),
            kind: momo_agent::TEAM_MEMORY_NOTIF_KIND_TEAMMATE_CALL.to_string(),
            agent_member_id: Some(Uuid::from_u128(13)),
            actor_member_id: Some(Uuid::from_u128(14)),
            summary_line: momo_agent::teammate_call_enabled_admin_notice_line("내 비서"),
            created_at: Utc::now(),
            read_at: None,
        };
        let wire = serde_json::to_value(team_memory_notice_dto(&notice)).unwrap();
        let obj = wire.as_object().expect("json object");
        assert_eq!(obj["kind"], "teammate_call_enabled");
        assert!(obj["summaryLine"].as_str().unwrap().contains("내 비서"));
        assert!(
            obj.get("recipientMemberId").is_none(),
            "wire never names its recipient"
        );
        for forbidden in [
            "title",
            "body",
            "content",
            "items",
            "digests",
            "topics",
            "count",
            "memoryCount",
        ] {
            assert!(
                !obj.contains_key(forbidden),
                "team memory notice DTO must not carry `{forbidden}`"
            );
        }
    }

    #[test]
    fn hosted_seat_request_inbox_dto_carries_required_fields_and_zero_connection_or_token_keys() {
        let dto = HostedSeatRequestInboxDto {
            kind: INBOX_HOSTED_SEAT_REQUEST_KIND,
            seat_request_id: Uuid::from_u128(100).to_string(),
            requested_at: "2026-12-16T03:00:00.000000Z".to_string(),
            requester: HostedSeatRequestRequesterDto {
                member_id: Uuid::from_u128(101).to_string(),
                display_name: "Member A".to_string(),
                handle: "member-a".to_string(),
            },
            agent: HostedSeatRequestAgentDto {
                member_id: Uuid::from_u128(102).to_string(),
                display_name: "Personal Assistant".to_string(),
                handle: "personal-assistant".to_string(),
                classification: "personal",
                execution_place: "external_connection",
                verified_brand_badge: None,
            },
            channel: HostedSeatRequestChannelDto {
                id: Uuid::from_u128(103).to_string(),
                name: Some("general".to_string()),
                kind: "public".to_string(),
                has_guests: true,
                is_confidential: false,
            },
            effective_scopes: vec![
                "agent:inbox:read".to_string(),
                "agent:port:connect".to_string(),
                "messages:read".to_string(),
                "messages:write".to_string(),
            ],
            effective_read_tier: "mention_thread",
            effective_read_grant_id: None,
            effective_read_approved_at_ms: None,
            can_write_messages: true,
            can_report_runs: false,
            can_receive_inbox: true,
            can_claim_jobs: false,
            can_propose_workspace_actions: false,
            callable_audience: TeammateCallValue::OwnerOnly.as_wire(),
        };

        let wire = serde_json::to_value(&dto).unwrap();
        let obj = wire.as_object().expect("json object");
        assert_eq!(obj["kind"], "hosted_seat_request");
        assert_eq!(obj["seatRequestId"], Uuid::from_u128(100).to_string());
        assert_eq!(obj["requestedAt"], "2026-12-16T03:00:00.000000Z");
        assert_eq!(obj["requester"]["handle"], "member-a");
        assert_eq!(obj["agent"]["handle"], "personal-assistant");
        assert_eq!(obj["agent"]["classification"], "personal");
        assert_eq!(obj["agent"]["executionPlace"], "external_connection");
        assert!(obj["agent"]["verifiedBrandBadge"].is_null());
        assert_eq!(obj["channel"]["hasGuests"], true);
        assert_eq!(obj["channel"]["isConfidential"], false);
        assert_eq!(obj["effectiveReadTier"], "mention_thread");
        assert_eq!(obj["callableAudience"], "owner_only");

        let serialized = wire.to_string();
        for forbidden in [
            "connectionId",
            "activeTokenId",
            "activeCredentialId",
            "tokenHash",
            "bearer",
            "accessToken",
            "refreshToken",
            "baseUrl",
            "doorbellUrl",
            "doorbellSecret",
            "pairingCode",
            "pairingSecret",
            "pairingChallenge",
            "clientInfo",
            "detectedClientName",
            "detectedClientVersion",
            "authMode",
            "personalExternalOwnerId",
            "ownerHumanId",
        ] {
            assert!(
                !serialized.contains(forbidden),
                "hosted seat request inbox DTO must never expose `{forbidden}`: {serialized}"
            );
        }

        let page = InboxPageDto {
            items: Vec::new(),
            next_cursor: None,
            unread_count: 0,
            approvals_pending: Vec::new(),
            hosted_seat_requests_pending: vec![dto],
            hosted_seat_requests_next_cursor: None,
            todo_count: 1,
            team_memory_notices: Vec::new(),
            event_subscription_notices: Vec::new(),
            mention_renotify: None,
            work_confirmations_pending: Vec::new(),
            work_arrivals_pending: Vec::new(),
        };
        let page_wire = serde_json::to_value(&page).unwrap();
        assert_eq!(page_wire["todoCount"], 1);
        assert!(page_wire["hostedSeatRequestsNextCursor"].is_null());
        assert_eq!(
            page_wire["hostedSeatRequestsPending"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(page_wire["approvalsPending"].as_array().unwrap().len(), 0);
        assert_eq!(page_wire["unreadCount"], 0);
    }

    #[test]
    fn inbox_unread_total_excludes_admin_notices_for_dev_tokens_and_caps_sessions() {
        assert_eq!(inbox_unread_total(1, 3, false), 1);
        assert_eq!(inbox_unread_total(0, 5, false), 0);
        assert_eq!(inbox_unread_total(1, 3, true), 4);
        assert_eq!(
            inbox_unread_total(momo_messaging::INBOX_UNREAD_COUNT_CAP, 5, true),
            momo_messaging::INBOX_UNREAD_COUNT_CAP
        );
    }

    #[test]
    fn event_subscription_notice_dto_omits_channel_url_secret_and_hides_sub_id_on_auto_pause() {
        let orphan = EventSubscriptionNoticeRow {
            id: Uuid::from_u128(20),
            workspace_id: Uuid::from_u128(21),
            kind: momo_webhook::NOTICE_KIND_ORPHANED.to_string(),
            subscription_id: Some(Uuid::from_u128(22)),
            created_at: Utc::now(),
            read_at: None,
        };
        let orphan_json = serde_json::to_value(event_subscription_notice_dto(&orphan)).unwrap();
        assert_eq!(orphan_json["kind"], "orphaned");
        assert_eq!(
            orphan_json["subscriptionId"],
            Uuid::from_u128(22).to_string()
        );

        let paused = EventSubscriptionNoticeRow {
            id: Uuid::from_u128(30),
            workspace_id: Uuid::from_u128(21),
            kind: momo_webhook::NOTICE_KIND_AUTO_PAUSED_NO_CHANNEL_ADMIN.to_string(),
            subscription_id: None,
            created_at: Utc::now(),
            read_at: None,
        };
        let paused_json = serde_json::to_value(event_subscription_notice_dto(&paused)).unwrap();
        assert_eq!(paused_json["kind"], "auto_paused_no_channel_admin");
        assert!(paused_json.get("subscriptionId").is_none());
        for wire in [&orphan_json, &paused_json] {
            let obj = wire.as_object().expect("json object");
            for forbidden in [
                "channelId",
                "channelName",
                "url",
                "secret",
                "body",
                "recipientMemberId",
            ] {
                assert!(
                    !obj.contains_key(forbidden),
                    "event subscription notice DTO must never carry `{forbidden}`: {wire}"
                );
            }
        }
    }
}
