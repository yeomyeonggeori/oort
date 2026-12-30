//! 함께하는 사람 · 에이전트 (#7263, ADR-0222 증보 2026-12-14 H1 · H2 · H10).
//!
//! ```text
//! GET    /v1/workspaces/{ws}/work-items/{number}/participants              → 200 {participants}
//! POST   /v1/workspaces/{ws}/work-items/{number}/participants  {memberId}  → 201 {participant, created, runId}
//! DELETE /v1/workspaces/{ws}/work-items/{number}/participants/{memberId}   → 204
//! ```
//!
//! Decisions a reader will look for:
//!
//! * **A person's app session only.** The same two layers as every work-item route
//!   ([`person_session`]): no path here is on the agent, developer-token or signed work-host
//!   tables, and the handler refuses anything but a human principal on the full app session marker.
//!   Who may add or remove (H2): an active **non-guest** person of the item's home channel — the
//!   item must be visible to the caller ([`item_for_write_in_tx`], one 404 for a hidden, unknown or
//!   other-workspace number) and the caller's workspace role must be owner, admin or member.
//! * **The target is someone the caller can already see in that channel.** An active member of the
//!   home channel who is not a workspace guest: a person ([`is_eligible_work_item_assignee_in_tx`])
//!   or an agent sitting in the channel, and in both cases a member the roster shows the caller
//!   (`members_visible_to_viewer_in_tx`, ADR-0229 D1-6). Everything else — another channel's member,
//!   a guest, a hidden agent, an unknown id — is one 404 with one body.
//! * **Agents stay closed for now.** [`WORK_ITEM_AGENT_PARTICIPANTS_OPEN`] is `false`: until the plan
//!   stage and the remaining requester sites land, an agent target is the same 404 as a member who
//!   cannot be added, and no call or run is made. The agent path below is built and tested with the
//!   `work-item-agent-participants` test feature.
//! * **Adding grants nothing.** No permission check anywhere reads `work_item_participant`; the
//!   row is who was added, by whom, when (H2 「함께하는 사람은 권한을 얻지 않는다」).
//! * **Adding an agent is a mention the server writes in the caller's name.** One fixed text in the
//!   home channel — the agent's id token and the item number, never the title (a title is caller
//!   free text and the mention pass parses names out of a body) — marked
//!   `message.sent_via = 'server_template'` (a value no request body can choose). It goes through the
//!   ordinary send spine ([`deliver_message_via_in_tx`]: channel sequence + message + outbox in this
//!   transaction, and the mention pass), so an agent the caller could not call in a conversation
//!   answers exactly as it would there. The run that call wakes carries the item's id
//!   (`agent_run.work_item_id`, filled at its INSERT from the stored message and the participant row,
//!   `momo_agent::run`), and its requester is **none** wherever one is derived (H2 · M3).
//! * **One run per add.** The participant row's primary key is the request key: adding the same
//!   member again while it is a participant inserts nothing, sends nothing and answers
//!   `created: false`.
//! * **Traces.** Each add and remove writes one `origin = 'server'` `action` row on the item's
//!   progress log (with its thin `work_item.event` frame) and one audit row with the item number and
//!   the member kind only.
//! * **A project's item** (#8191, ADR-0236 D1): any person of the project adds and removes, only its
//!   people can be added, never an agent (an agent is put on a stage instead). The change is announced by
//!   `work_item.changed` on their personal channels, since the progress line is not.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx;
use momo_db::{DbError, PgConnection};
use momo_messaging::{MessageType, NewMessage, SendRejected, SentVia};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::deliver::{
    deliver_message_via_in_tx, DeliverGates, DeliverRefusal, DeliverRequest,
};
use crate::routes::messages::delivery_refusal;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, workspace_scope, DbRejectable,
};
use crate::routes::work_item_events::record_server_action_in_tx;
use crate::routes::work_item_handoffs::{
    lock_member_for_handoff_serialization_in_tx, settle_work_item_db,
};
use crate::routes::work_items::{
    emit_work_item_changed_frame_in_tx, item_for_write_in_tx, may_own_work_in_tx, parse_number,
    person_session, visible_item_in_tx, ItemRow, Reach, NOT_FOUND,
};
use crate::AppState;

/// Whether an **agent** may be added to a work item (ADR-0222 증보 2026-12-14 H2, #7263).
///
/// Closed (`false`) until the plan stage (H4 — the run an added agent starts may only read and
/// propose a plan until a person says 「진행」) and the remaining 「요청자 없음」 sites (H12-7: the
/// worker's connector-owner check, the gateway's E3 judgement, personal links, restricted runs,
/// team AI) are in. While closed an agent target answers exactly like a member who cannot be
/// added (the one 404), and nothing is written: no participant row, no server call, no run.
/// Opening it is a code change, not a setting; only the `work-item-agent-participants` test
/// feature turns it on so the open path keeps its tests.
pub const WORK_ITEM_AGENT_PARTICIPANTS_OPEN: bool = cfg!(feature = "work-item-agent-participants");

const MEMBER_NOT_FOUND: &str = "member not found";
const NOT_ALLOWED: &str = "only a non-guest person in the work item's channel can do this";
const CLOSED: &str = "work item is already closed";
const BAD_BODY: &str = "body must be {memberId} and nothing else";

/// Progress-log codes (`work_item_event.code`, `origin = 'server'`).
pub(crate) const CODE_PARTICIPANT_ADDED: &str = "participant_added";
pub(crate) const CODE_PARTICIPANT_REMOVED: &str = "participant_removed";

/// `message.props.serverTemplate` on the call an added agent is woken by — what a client reads to
/// draw the line in its own language (the stored body is the server's fixed fallback).
pub(crate) const PARTICIPANT_CALL_TEMPLATE: &str = "work_item_participant_call";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AddParticipantRequest {
    pub member_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemParticipantDto {
    pub member_id: String,
    /// `human` | `agent`.
    pub kind: String,
    pub added_by_member_id: String,
    pub added_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemParticipantsResponse {
    pub participants: Vec<WorkItemParticipantDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddWorkItemParticipantResponse {
    pub participant: WorkItemParticipantDto,
    /// `false` when the member was already a participant: nothing was written or sent.
    pub created: bool,
    /// The root run the server's call woke, when the member is an agent the caller could call.
    pub run_id: Option<String>,
}

type ParticipantRow = (Uuid, String, Uuid, chrono::DateTime<chrono::Utc>);

fn participant_dto(row: ParticipantRow) -> WorkItemParticipantDto {
    let (member, kind, added_by, added_at) = row;
    WorkItemParticipantDto {
        member_id: member.to_string(),
        kind,
        added_by_member_id: added_by.to_string(),
        added_at_ms: epoch_ms(added_at),
    }
}

/// Add and remove belong to an active non-guest person (H2). Read on this request, so a caller
/// demoted to guest is refused from the next request on.
async fn may_change_participants_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller: Uuid,
) -> Result<bool, DbError> {
    Ok(matches!(
        momo_auth::active_workspace_role(conn, workspace_id, caller).await?,
        Some(role) if role != momo_auth::WorkspaceRole::Guest
    ))
}

/// `Some(kind)` when `target` may be added to `item`: a person who could be its assignee, or — on a
/// channel's item only — an active agent sitting in the home channel; in both
/// cases a member the caller's roster shows. `None` is every other case, told apart by nobody.
async fn eligible_target_kind_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: &ItemRow,
    caller: Uuid,
    target: Uuid,
) -> Result<Option<&'static str>, DbError> {
    let visible = momo_messaging::members_visible_to_viewer_in_tx(
        &mut *conn,
        workspace_id,
        caller,
        &[target],
    )
    .await?;
    if !visible.contains(&target) {
        return Ok(None);
    }
    let agent_in_channel: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM member m \
             JOIN membership ms \
               ON ms.workspace_id = m.workspace_id AND ms.member_id = m.id \
              AND ms.channel_id = $2 AND ms.left_at IS NULL \
            WHERE m.workspace_id = $1 AND m.id = $3 AND m.kind = 'agent' \
              AND m.status = 'active' AND m.deleted_at IS NULL)",
    )
    .bind(workspace_id)
    // A project's item has none, and no agent sits in no channel.
    .bind(item.3)
    .bind(target)
    .fetch_one(&mut *conn)
    .await?;
    if agent_in_channel {
        // Closed: an agent is answered like any member who cannot be added (no new 404 shape).
        return Ok(WORK_ITEM_AGENT_PARTICIPANTS_OPEN.then_some("agent"));
    }
    if may_own_work_in_tx(conn, workspace_id, item, target).await? {
        return Ok(Some("human"));
    }
    Ok(None)
}

fn parse_member(raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw).map_err(|_| ApiError::not_found(MEMBER_NOT_FOUND))
}

/// `GET /v1/workspaces/{ws}/work-items/{number}/participants`.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
) -> Result<Json<WorkItemParticipantsResponse>, ApiError> {
    person_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let viewer = principal.member_id;
    let reach = Reach::App {
        projects: state.projects_enabled,
    };
    let rows = settle_work_item_db(
        "work_item_participants.list",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(item) =
                    visible_item_in_tx(conn, workspace_id, reach, viewer, number).await?
                else {
                    return Ok(Err(ApiError::not_found(NOT_FOUND)));
                };
                let rows = sqlx::query_as::<_, ParticipantRow>(
                    "SELECT p.member_id, m.kind::text, p.added_by_member_id, p.added_at \
                       FROM work_item_participant p \
                       JOIN member m ON m.workspace_id = p.workspace_id AND m.id = p.member_id \
                      WHERE p.workspace_id = $1 AND p.work_item_id = $2 \
                      ORDER BY p.added_at, p.member_id",
                )
                .bind(workspace_id)
                .bind(item.0)
                .fetch_all(&mut *conn)
                .await?;
                Ok(Ok(rows))
            })
        })
        .await,
    )?;
    Ok(Json(WorkItemParticipantsResponse {
        participants: rows.into_iter().map(participant_dto).collect(),
    }))
}

/// `POST /v1/workspaces/{ws}/work-items/{number}/participants` → 201.
pub async fn add(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
    body: Result<Json<AddParticipantRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<AddWorkItemParticipantResponse>), ApiError> {
    person_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_BODY))?;
    let target = parse_member(&request.member_id)?;
    let caller = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let gates = DeliverGates::from_state(&state);
    let reach = Reach::App {
        projects: state.projects_enabled,
    };
    let answer = settle_work_item_db(
        "work_item_participants.add",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                add_in_tx(
                    conn,
                    workspace_id,
                    reach,
                    caller,
                    via_token,
                    number,
                    target,
                    gates,
                )
                .await
            })
        })
        .await,
    )?;
    let status = if answer.created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(answer)))
}

#[allow(clippy::too_many_arguments)]
async fn add_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reach: Reach<'_>,
    caller: Uuid,
    via_token: Option<Uuid>,
    number: i64,
    target: Uuid,
    gates: DeliverGates,
) -> DbRejectable<AddWorkItemParticipantResponse> {
    // ---- refusals first: nothing is written above the savepoint ----
    // Lock order (#6534): `member(target) FOR SHARE` before `work_item FOR UPDATE`, the order
    // `set_assignee` and the departure path take, so a concurrent leave cannot deadlock with this.
    lock_member_for_handoff_serialization_in_tx(conn, workspace_id, target).await?;
    let item = match item_for_write_in_tx(conn, workspace_id, reach, caller, number).await? {
        Ok(item) => item,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let (item_id, item_number, home_channel_id) = (item.0, item.1, item.3);
    if !may_change_participants_in_tx(conn, workspace_id, caller).await? {
        return Ok(Err(ApiError::forbidden(NOT_ALLOWED)));
    }
    if item.4 != "open" {
        return Ok(Err(ApiError::new(StatusCode::CONFLICT, CLOSED)));
    }
    let Some(kind) = eligible_target_kind_in_tx(conn, workspace_id, &item, caller, target).await?
    else {
        return Ok(Err(ApiError::not_found(MEMBER_NOT_FOUND)));
    };

    // Everything below writes; a refusal after this point rolls back to here so the answer
    // commits nothing (the rejection channel of `agent_tenant_tx` commits) — the participant row
    // included, so a refused add leaves no row behind to make the retry answer `created: false`.
    sqlx::query("SAVEPOINT work_item_participant_add")
        .execute(&mut *conn)
        .await?;
    // The participant row is the request key: a member already here is answered as it stands.
    let inserted: Option<chrono::DateTime<chrono::Utc>> = sqlx::query_scalar(
        "INSERT INTO work_item_participant (workspace_id, work_item_id, member_id, added_by_member_id) \
         VALUES ($1, $2, $3, $4) \
         ON CONFLICT (workspace_id, work_item_id, member_id) DO NOTHING \
         RETURNING added_at",
    )
    .bind(workspace_id)
    .bind(item_id)
    .bind(target)
    .bind(caller)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(added_at) = inserted else {
        let row = sqlx::query_as::<_, ParticipantRow>(
            "SELECT p.member_id, m.kind::text, p.added_by_member_id, p.added_at \
               FROM work_item_participant p \
               JOIN member m ON m.workspace_id = p.workspace_id AND m.id = p.member_id \
              WHERE p.workspace_id = $1 AND p.work_item_id = $2 AND p.member_id = $3",
        )
        .bind(workspace_id)
        .bind(item_id)
        .bind(target)
        .fetch_one(&mut *conn)
        .await?;
        sqlx::query("RELEASE SAVEPOINT work_item_participant_add")
            .execute(&mut *conn)
            .await?;
        return Ok(Ok(AddWorkItemParticipantResponse {
            participant: participant_dto(row),
            created: false,
            run_id: None,
        }));
    };

    match add_writes_in_tx(
        conn,
        workspace_id,
        caller,
        via_token,
        item_id,
        item_number,
        home_channel_id,
        target,
        kind,
        gates,
    )
    .await?
    {
        Ok(woken) => {
            sqlx::query("RELEASE SAVEPOINT work_item_participant_add")
                .execute(&mut *conn)
                .await?;
            Ok(Ok(AddWorkItemParticipantResponse {
                participant: participant_dto((target, kind.to_string(), caller, added_at)),
                created: true,
                run_id: woken.map(|id| id.to_string()),
            }))
        }
        Err(refusal) => {
            sqlx::query("ROLLBACK TO SAVEPOINT work_item_participant_add")
                .execute(&mut *conn)
                .await?;
            Ok(Err(refusal))
        }
    }
}

/// The call (for an agent), the progress-log line and the audit row. `Ok(Ok(run))` is the root run
/// the call woke, if any.
#[allow(clippy::too_many_arguments)]
async fn add_writes_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller: Uuid,
    via_token: Option<Uuid>,
    item_id: Uuid,
    item_number: i64,
    home_channel_id: Option<Uuid>,
    target: Uuid,
    kind: &'static str,
    gates: DeliverGates,
) -> DbRejectable<Option<Uuid>> {
    let (woken_run, call_message) = if kind == "agent" {
        // Only a channel's item takes an agent (`eligible_target_kind_in_tx`).
        let Some(home_channel_id) = home_channel_id else {
            return Ok(Err(ApiError::not_found(MEMBER_NOT_FOUND)));
        };
        match call_agent_in_tx(
            conn,
            workspace_id,
            caller,
            via_token,
            item_id,
            item_number,
            home_channel_id,
            target,
            gates,
        )
        .await?
        {
            Ok(Some((run, message))) => (run, Some(message)),
            // ADR-0241 D6 (#8175): the agent takes part, and nobody calls it in a conversation that takes nothing new.
            Ok(None) => (None, None),
            Err(refusal) => return Ok(Err(refusal)),
        }
    } else {
        (None, None)
    };
    if let Err(refusal) = record_server_action_in_tx(
        conn,
        workspace_id,
        item_id,
        item_number,
        caller,
        CODE_PARTICIPANT_ADDED,
        woken_run,
        call_message,
    )
    .await?
    {
        return Ok(Err(refusal));
    }
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "work_item.participant_added")
            .by(caller)
            .via_token(via_token)
            .about(target)
            .target("work_item", item_id)
            .with_schema(
                "momo.work_item.participant_added.v1",
                json!({ "number": item_number, "member_kind": kind }),
            ),
    )
    .await?;
    if home_channel_id.is_none() {
        emit_work_item_changed_frame_in_tx(conn, workspace_id, item_id, item_number).await?;
    }
    Ok(Ok(woken_run))
}

/// The server's call, in the caller's name, through the ordinary send spine. Returns the root run
/// it woke (an agent the caller could not call in a conversation wakes none, and the room gets the
/// same notice it would get there) and the message id. `None`: the conversation takes nothing new, and
/// there is no call and no run (the spine refuses before it writes).
#[allow(clippy::too_many_arguments)]
async fn call_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller: Uuid,
    via_token: Option<Uuid>,
    item_id: Uuid,
    item_number: i64,
    home_channel_id: Uuid,
    agent: Uuid,
    gates: DeliverGates,
) -> DbRejectable<Option<(Option<Uuid>, Uuid)>> {
    let message = NewMessage {
        channel_id: home_channel_id,
        author_member_id: caller,
        message_type: MessageType::Text,
        body: Some(participant_call_body(agent, item_number)),
        props: json!({
            "serverTemplate": PARTICIPANT_CALL_TEMPLATE,
            "workItemId": item_id.to_string(),
            "workItemNumber": item_number,
        }),
        root_id: None,
        reply_to_id: None,
        client_msg_id: Some(Uuid::new_v4()),
        run_id: None,
        hlc_ts: None,
        hlc_count: None,
    };
    let delivery = DeliverRequest {
        workspace_id,
        message,
        requested_run_id: None,
        signature_b64: None,
        attachment_ids: Vec::new(),
        via_token_id: via_token,
        opens_stream: false,
        author_is_agent: false,
        author_is_human: true,
        requested_routing: None,
        requested_apps: Vec::new(),
        also_in_channel: false,
        suppress_unfurl: false,
        // The server wrote this text (H12-7): its run already carries the item and has no requester.
        called_from_app: false,
        typed_now: false,
        gates,
    };
    let sent = match deliver_message_via_in_tx(
        conn,
        delivery,
        Some(SentVia::ServerTemplate),
        &mut Vec::new(),
    )
    .await?
    {
        Ok(sent) => sent,
        Err(DeliverRefusal::Send(SendRejected::DmUnavailable)) => return Ok(Ok(None)),
        Err(refusal) => return Ok(Err(delivery_refusal(refusal))),
    };
    let message_id = sent.message.id;
    // Fail closed: the call names one agent, so it may wake that agent's root run and nothing
    // else, and that run must carry this item.
    let runs: Vec<(Uuid, Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT id, agent_member_id, work_item_id FROM agent_run \
          WHERE workspace_id = $1 AND trigger_message_id = $2 AND parent_run_id IS NULL",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_all(&mut *conn)
    .await?;
    if runs.len() > 1
        || runs
            .iter()
            .any(|(_, run_agent, run_item)| *run_agent != agent || *run_item != Some(item_id))
    {
        return Ok(Err(ApiError::internal(
            "work_item_participants.call",
            format_args!("the call woke {} unexpected root run(s)", runs.len()),
        )));
    }
    Ok(Ok(Some((runs.first().map(|(id, _, _)| *id), message_id))))
}

/// The fixed fallback text of the call: the agent's id token (what the mention pass matches, and
/// nothing a caller typed) and the item number. Clients draw it from `props.serverTemplate`.
fn participant_call_body(agent: Uuid, item_number: i64) -> String {
    format!("<@{agent}> 업무 #{item_number}의 작업 계획 초안을 부탁해요.")
}

/// `DELETE /v1/workspaces/{ws}/work-items/{number}/participants/{memberId}` → 204.
pub async fn remove(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number, member)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    person_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let target = parse_member(&member)?;
    let caller = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let reach = Reach::App {
        projects: state.projects_enabled,
    };
    settle_work_item_db(
        "work_item_participants.remove",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let item =
                    match item_for_write_in_tx(conn, workspace_id, reach, caller, number).await? {
                        Ok(item) => item,
                        Err(refusal) => return Ok(Err(refusal)),
                    };
                let (item_id, item_number, home_channel_id, item_state) =
                    (item.0, item.1, item.3, item.4);
                if !may_change_participants_in_tx(conn, workspace_id, caller).await? {
                    return Ok(Err(ApiError::forbidden(NOT_ALLOWED)));
                }
                if item_state != "open" {
                    return Ok(Err(ApiError::new(StatusCode::CONFLICT, CLOSED)));
                }
                sqlx::query("SAVEPOINT work_item_participant_remove")
                    .execute(&mut *conn)
                    .await?;
                let removed: Option<String> = sqlx::query_scalar(
                    "WITH d AS ( \
                       DELETE FROM work_item_participant \
                        WHERE workspace_id = $1 AND work_item_id = $2 AND member_id = $3 \
                       RETURNING member_id ) \
                     SELECT m.kind::text FROM d \
                       JOIN member m ON m.workspace_id = $1 AND m.id = d.member_id",
                )
                .bind(workspace_id)
                .bind(item_id)
                .bind(target)
                .fetch_optional(&mut *conn)
                .await?;
                let Some(kind) = removed else {
                    sqlx::query("ROLLBACK TO SAVEPOINT work_item_participant_remove")
                        .execute(&mut *conn)
                        .await?;
                    return Ok(Err(ApiError::not_found(MEMBER_NOT_FOUND)));
                };
                if let Err(refusal) = record_server_action_in_tx(
                    conn,
                    workspace_id,
                    item_id,
                    item_number,
                    caller,
                    CODE_PARTICIPANT_REMOVED,
                    None,
                    None,
                )
                .await?
                {
                    sqlx::query("ROLLBACK TO SAVEPOINT work_item_participant_remove")
                        .execute(&mut *conn)
                        .await?;
                    return Ok(Err(refusal));
                }
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "work_item.participant_removed")
                        .by(caller)
                        .via_token(via_token)
                        .about(target)
                        .target("work_item", item_id)
                        .with_schema(
                            "momo.work_item.participant_removed.v1",
                            json!({ "number": item_number, "member_kind": kind }),
                        ),
                )
                .await?;
                if home_channel_id.is_none() {
                    emit_work_item_changed_frame_in_tx(conn, workspace_id, item_id, item_number)
                        .await?;
                }
                sqlx::query("RELEASE SAVEPOINT work_item_participant_remove")
                    .execute(&mut *conn)
                    .await?;
                Ok(Ok(()))
            })
        })
        .await,
    )?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The call text holds the agent's id token and the number only — no caller-typed text the
    /// mention pass could read another name out of.
    #[test]
    fn the_call_names_the_agent_by_id_and_the_item_by_number() {
        let agent = Uuid::parse_str("0190c0de-0000-7000-8000-000000000001").unwrap();
        let body = participant_call_body(agent, 142);
        assert!(body.starts_with("<@0190c0de-0000-7000-8000-000000000001> "));
        assert!(body.contains("#142"));
        assert_eq!(body.matches("<@").count(), 1);
    }

    #[test]
    fn an_add_body_is_closed() {
        assert!(serde_json::from_str::<AddParticipantRequest>(r#"{"memberId":"x"}"#).is_ok());
        assert!(
            serde_json::from_str::<AddParticipantRequest>(r#"{"memberId":"x","addedBy":"y"}"#)
                .is_err()
        );
    }
}
