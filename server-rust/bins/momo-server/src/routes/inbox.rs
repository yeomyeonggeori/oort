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

use axum::extract::{Path, Query, State};
use axum::{Extension, Json};
use chrono::{DateTime, SecondsFormat, Utc};
use momo_agent::approval::{is_active_human_member_in_tx, list_approvals_in_tx};
use momo_agent::{
    list_team_memory_admin_notices_in_tx, mark_all_team_memory_admin_notices_read_in_tx,
    mark_team_memory_admin_notice_read_in_tx, unread_team_memory_admin_notice_count_in_tx,
    TeamMemoryAdminNotice,
};
use momo_auth::Principal;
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

use crate::dev_credential::DevCredential;
use crate::dto::{ApprovalDto, MessageRefStubDto};
use crate::error::ApiError;
use crate::routes::approvals::approval_dto;
use crate::routes::messages::ref_stub_dto;
use crate::routes::shared::{
    agent_tenant_tx, path_uuid, require_human, settle_db, workspace_scope, DbRejectable,
};
use crate::AppState;

/// Pending approvals shown on the first page (ADR-0199 D2: merged at read time,
/// never stored). One screenful; the approvals route has the full list.
const APPROVALS_PENDING_LIMIT: i64 = 20;
/// Team-memory admin notifications merged on the first page for full person sessions (#7381 AC6).
const TEAM_MEMORY_NOTICES_LIMIT: i64 = 50;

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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxPageDto {
    pub items: Vec<InboxItemDto>,
    /// `null` on the last page.
    pub next_cursor: Option<String>,
    pub unread_count: i64,
    /// First page only (ADR-0199 D2); empty on a continuation page.
    pub approvals_pending: Vec<ApprovalDto>,
    /// First page of a full person session only (#7381 AC6); omitted when empty.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub team_memory_notices: Vec<TeamMemoryAdminNoticeDto>,
    /// First page of a full person session only (#7733, ADR-0233 D4); omitted when empty.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub event_subscription_notices: Vec<EventSubscriptionNoticeDto>,
    /// First page of a full person session only (ADR-0199 증보 3 R3 · R4, #7508); omitted when absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mention_renotify: Option<MentionRenotifyDto>,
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

/// Combine unread inbox items and unread team-memory admin notices for the inbox wire count.
/// Developer tokens (`is_person_session = false`) never see admin notices in their count.
fn inbox_unread_total(unread_items: i64, unread_notices: i64, is_person_session: bool) -> i64 {
    let notices = if is_person_session { unread_notices } else { 0 };
    unread_items
        .saturating_add(notices)
        .min(momo_messaging::INBOX_UNREAD_COUNT_CAP)
}

/// `GET /v1/workspaces/{ws}/inbox`
///
/// **A developer token (ADR-0216 D4 · F17 · R11, #4660)** reads this page as its person,
/// with every field of the answer decided for it:
/// - `approvalsPending` is always `[]` — approval cards never reach the developer door,
///   so the approval list is not even read;
/// - `items` and `unreadCount` cover only the token's restricted channels (∩ today's
///   memberships) when it has a restriction, as an argument of the domain read so the
///   page size, the cursor and the count agree with each other;
/// - nothing is marked read (this is a `GET`; the read routes are not on the token's
///   table at all).
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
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
    let limit = clamp_inbox_limit(query.limit.as_deref().and_then(|raw| raw.parse().ok()));
    let member_id = principal.member_id;
    let first_page = cursor.is_none();
    let dev_credential = dev_credential.map(|Extension(credential)| credential);
    let is_person_session = dev_credential.is_none();
    // ADR-0216 F17 — decided before the transaction and from the marker alone: a
    // developer token's page never carries approval cards, on any page.
    let with_approvals = first_page && is_person_session;
    // ADR-0216 D4 — the token's channel restriction, owned so the transaction carries it.
    let restricted_to: Option<Vec<Uuid>> =
        dev_credential.and_then(|credential| credential.channel_ids);
    // ADR-0226 D10 · 증보 E6 (#7237) — stubs only, for every door that reads this page.
    let with_refs = state.message_refs_enabled;

    struct InboxListLoaded {
        page: momo_messaging::InboxPage,
        approvals_pending: Vec<ApprovalDto>,
        team_memory_notices: Vec<TeamMemoryAdminNoticeDto>,
        event_subscription_notices: Vec<EventSubscriptionNoticeDto>,
        mention_renotify: Option<MentionRenotifyDto>,
        unread_notices: i64,
    }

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
                let approvals_pending = if with_approvals {
                    list_approvals_in_tx(
                        conn,
                        workspace_id,
                        member_id,
                        "pending",
                        APPROVALS_PENDING_LIMIT,
                    )
                    .await?
                    .iter()
                    .map(approval_dto)
                    .collect()
                } else {
                    Vec::new()
                };
                let team_memory_notices = if with_approvals {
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
                Ok(Ok(InboxListLoaded {
                    page,
                    approvals_pending,
                    team_memory_notices,
                    event_subscription_notices,
                    mention_renotify,
                    unread_notices,
                }))
            })
        })
        .await;

    let InboxListLoaded {
        page,
        approvals_pending,
        team_memory_notices,
        event_subscription_notices,
        mention_renotify,
        unread_notices,
    } = settle_db("inbox.list", outcome)?;
    let unread_count = inbox_unread_total(page.unread_count, unread_notices, is_person_session);
    Ok(Json(InboxPageDto {
        items: page.items.iter().map(item_dto).collect(),
        next_cursor: page.next_cursor.map(|cursor| cursor.encode()),
        unread_count,
        approvals_pending,
        team_memory_notices,
        event_subscription_notices,
        mention_renotify,
    }))
}

/// `PUT /v1/workspaces/{ws}/inbox/{item}/read`
///
/// **A developer token (ADR-0216 증보 L14 · D18 3 · D23)**: the item's channel must be one the
/// person is in today and inside the token's restriction, or it is the missing item's 404; the
/// `unreadCount` it returns counts inside the restriction and excludes admin notices.
pub async fn read_item(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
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
