//! 작업 원장 1 (#6066, ADR-0222 D2·데이터 계약) — 번호로 부르는 작업.
//!
//! ```text
//! POST /v1/workspaces/{ws}/work-items                      {title, homeChannelId}  → 201 {workItem}
//! GET  /v1/workspaces/{ws}/work-items?cursor=&limit=                               → 200 {workItems, nextCursor}
//! GET  /v1/workspaces/{ws}/work-items/{number}                                     → 200 {workItem}
//! POST /v1/workspaces/{ws}/work-items/{number}/close        {state: done|cancelled} → 200 {workItem}
//! PUT  /v1/workspaces/{ws}/work-items/{number}/assignee     {memberId}             → 200 {workItem}
//! PATCH /v1/workspaces/{ws}/work-items/{number}  {title?, description?, openStatus?, dueDate?} → 200 {workItem}
//! ```
//!
//! Decisions a reader will look for:
//!
//! * **Two layers** (ADR-0216 D19). Only list, get, create and close here — and the one report route of
//!   `work_item_reports` (#8080) — admit a verified developer connection for this person with the
//!   effective work scopes. Every other operation still requires the full app session. See `tests/work_item_gates.rs`.
//! * **The server names the requester.** The create body is closed (`deny_unknown_fields`):
//!   `requestedBy`, `onBehalfOf`, `assignee` or an actor field is a 400 before any
//!   connection. Requester, on-behalf-of, creator and assignee are all the authenticated caller
//!   (ADR-0222 D2 「만들 때의 기본값은 만드는 사람」, 데이터 계약 「요청 본문에서 받지 않는다」).
//! * **The number comes from the database.** `work_item_assign_number` (migration 187) bumps the
//!   per-workspace counter row inside the insert, so no request can choose a number, and a refused
//!   or failed insert rolls the counter back with it: every refusal below is returned before the
//!   insert, so a refusal never burns a number.
//! * **One owner (#8191, ADR-0236 D1).** A work item belongs to its home channel or to a project,
//!   exactly one of the two (`work_item_owner_ck`). What this page says of a home channel is unchanged;
//!   a project's item is judged by the project instead: seen by its current people only, edited and
//!   reassigned by the project's roles (ADR-0236 D13 — being a workspace admin adds nothing), closed as
//!   done by no one here (its stages will), and written only under [`item_for_write_in_tx`].
//! * **The credential's reach is named by every caller** ([`Reach`]). A project's item exists for a
//!   person's app session only; an agent and a developer connection get the 404 of an unknown number.
//! * **One visibility predicate, one 404.** A work item is visible to an active member of its
//!   home channel (not archived) — ADR-0222 D2, the same rule as the team board. Every read and
//!   every write starts from [`visible_item_sql`]; a number the caller cannot see, a number that
//!   does not exist and another workspace's number (RLS) are the same 404 with the same body.
//!   Authority (close, reassign) is judged only after visibility: the assignee while not a workspace
//!   guest, or a workspace owner/admin (ADR-0222 증보 F1.1 「홈 채널 안의 활성 비게스트 사람인 현재
//!   담당자 또는 공간 관리자」); anyone else who can see the item gets 403 — an assignee who was
//!   demoted to guest too (F1.2: an admin in the home channel hands the item on). An admin who is
//!   not in the home channel cannot see the item and gets the 404.
//! * **The new assignee is a person who can see the item.** An active human member of the home
//!   channel who is not a workspace guest; an agent, a guest, an unknown id and another
//!   workspace's id are one 400. Only an owner, admin or member creates a work item: a guest, or a
//!   caller with no active workspace role, is 403 with nothing written — a guest neither creates nor
//!   owns work (planner decision on #6066's security review r1 M3), and the check is an allow list so
//!   a missing or unknown role closes it too. Reading what their channels hold is unchanged. The
//!   per-member write budget `MemberWrite::WorkItemCreate` is spent before the handler. The database
//!   trigger (`work_item_people_guard`) refuses an agent assignee even without this check.
//! * **One thin frame per change (#7264, ADR-0222 증보 H10).** Create, edit, close and reassign each
//!   put one `work_item.changed` frame on the home channel's room in the same transaction — the id
//!   and the number only, never the title or the description; the screen reads the item again. A
//!   project's item puts it on each of its people's personal channels and on no room, without a time
//!   (ADR-0236 D10). The emitter reads the owner itself ([`item_owner_in_tx`]).
//! * **Editing (#7264, ADR-0222 증보 H5 · H7).** `PATCH` takes title, description, open status and due
//!   date only (`deny_unknown_fields`); it neither closes nor reassigns. Moving 예정 ↔ 진행 중 is open to
//!   any active non-guest person who sees the item; title, description and due date to the assignee,
//!   the creator (등록한 사람) and a workspace admin who sees it. Each changed field leaves one
//!   `server` line in the progress log naming the field, not its new text. A project's item also takes a
//!   priority, and follows the project's own roles (above); its open status is not set by hand (409).

use std::borrow::Cow;
use std::sync::LazyLock;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::dev_token::{
    DevForm, DevIdentity, SCOPE_DEV_MESSAGES_READ, SCOPE_DEV_WORK_READ, SCOPE_DEV_WORK_REPORT,
    SCOPE_DEV_WORK_WRITE,
};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx;
use momo_db::{DbError, PgConnection};
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{
    CloseWorkItemRequest, CreateWorkItemRequest, SetWorkItemAssigneeRequest, UpdateWorkItemRequest,
    WorkItemDto, WorkItemFlowDto, WorkItemNeedRefDto, WorkItemPendingHandoffDto, WorkItemResponse,
    WorkItemToolReportDto,
};
use crate::error::ApiError;
use crate::routes::projects::{
    self, hold_project_for_redaction_in_tx, hold_project_for_work_in_tx, open_to_connections_in_tx,
    project_people_in_tx, project_role_in_tx, visible_project_sql, ProjectRole,
    CONNECTIONS_ALLOWED,
};
use crate::routes::shared::{
    agent_tenant_tx, epoch_ms, require_human, workspace_scope, DbRejectable,
};
use crate::routes::work_item_events::record_work_item_field_change_in_tx;
use crate::routes::work_item_flow::{
    end_step_in_tx, first_goal, load_flow_in_tx, load_flow_views_in_tx, load_standing_in_tx,
    release_in_tx, reopen_if_reviewer_changed_in_tx, stand_in_tx, EndedBy, FlowStage, FlowView,
    Standing, Words, CANCELLED,
};
use crate::routes::work_item_handoffs::{
    active_channel_role_in_tx, close_pending_handoff_on_work_item_close_in_tx,
    is_eligible_work_item_assignee_in_tx, load_pending_handoffs_for_items_in_tx,
    lock_member_for_handoff_serialization_in_tx, lock_pending_handoff_for_item_in_tx,
    may_reassign_work_item, resolve_handoff_and_release_questions_in_tx, settle_work_item_db,
};
use crate::routes::work_item_reports::load_tool_reports_in_tx;
use crate::AppState;

/// `GET …/work-items` lives with its filters (#7266); the route table and the gate tests keep this path.
pub use crate::routes::work_item_list::list;

pub(crate) const HUMAN_ONLY: &str = "work items require a signed-in person";
pub(crate) const NOT_FOUND: &str = "work item not found";
const CONNECTION_ONLY: &str = "only a developer connection takes work and hands it on";
const CHANNEL_NOT_FOUND: &str = "channel not found";
const NOT_ALLOWED: &str = "only the assignee or a workspace admin can do this";
const BAD_SET_ASSIGNEE: &str = "body must be {memberId}";
const BAD_ASSIGNEE: &str = "assignee must be a person in the work item's channel";
pub(crate) const GUEST_NOT_ALLOWED: &str = "workspace guests cannot create work items";
pub(crate) const NOT_A_MEMBER: &str = "only workspace members can create work items";
const BAD_TITLE: &str = "title must be 1...200 characters without control or invisible characters";
const BAD_DESCRIPTION: &str =
    "description must be 1...4000 characters without control or invisible characters except line breaks";
const BAD_UPDATE: &str =
    "body must be {title, description, openStatus: planned|in_progress, dueDate: YYYY-MM-DD} and nothing else";
const NOT_ALLOWED_EDIT: &str = "only the assignee, the creator or a workspace admin can do this";
const BAD_CREATE: &str = "body must be {title, homeChannelId, clientRequestId?} and nothing else";
const BAD_START: &str =
    "skipStageIds must name agent stages of the project and leave at least one stage";
const MAX_NEEDS: usize = 20;
const BAD_NEEDS: &str = "needs must be up to 20 numbers of the project's work items";
const BAD_MILESTONE: &str = "milestoneId must be a milestone of the project";
const ONE_OWNER: &str = "name either homeChannelId or projectId, not both";
const NOT_ALLOWED_IN_PROJECT: &str = "only the assignee or a project lead can do this";
const NOT_ALLOWED_EDIT_IN_PROJECT: &str =
    "only the assignee, the creator or a project lead can do this";
const LEAD_NAMES_REVIEWER: &str =
    "this work item waits for its assignee to confirm; only a project lead names another";
const BAD_ASSIGNEE_IN_PROJECT: &str = "assignee must be a person in the project";
/// 409: the state of a project's item is not set by hand (ADR-0236 D6).
pub const CODE_STATE_FROM_STAGES: &str = "work_item_state_from_stages";
/// 409: accepting words that were rewritten since they were read (ADR-0236 D8).
pub const CODE_TEXT_CHANGED: &str = "work_item_text_changed";
const NOT_ALLOWED_STATUS: &str = "only a workspace member in the channel can do this";
/// Room frame type for one changed work item (`momo-relay` `ROOM_EVENTS`).
const WORK_ITEM_CHANGED_FRAME_TYPE: &str = "work_item.changed";
/// Description limit (ADR-0222 증보 H7 [추정] 4,000자).
pub const DESCRIPTION_MAX_CHARS: usize = 4000;

/// Title limit (ADR-0222 데이터 계약 「제목(1~200자, 제어·서식 문자 금지)」).
pub const TITLE_MAX_CHARS: usize = 200;
pub const DEFAULT_PAGE: i64 = 50;
pub const MAX_PAGE: i64 = 100;

/// The channel half of [`visible_item_sql`]. Same shape as the team board's
/// (`momo_t3::work_board`): the home channel is not archived, the viewer sits in it, and the viewer is
/// an active member — and, when the title came from a message (#8071, ADR-0222 증보 K2-4), the viewer's
/// history starts at or before that message. A member who may not read the message gets the same answer
/// as for an item that does not exist. The seq stays after the message is deleted, so deleting it opens
/// nothing. [`TITLE_ABOVE_FLOOR`] is the same condition for the two handoff reads that name the title on
/// their own. `viewer` is a parameter or a column of the outer query.
fn in_home_channel_sql(viewer: &str) -> String {
    format!(
        "(w.project_id IS NULL AND EXISTS ( \
           SELECT 1 FROM channel c \
             JOIN membership ms \
               ON ms.workspace_id = c.workspace_id AND ms.channel_id = c.id \
              AND ms.member_id = {viewer} AND ms.left_at IS NULL \
             JOIN member v \
               ON v.workspace_id = c.workspace_id AND v.id = ms.member_id \
              AND v.status = 'active' AND v.deleted_at IS NULL \
            WHERE c.workspace_id = w.workspace_id AND c.id = w.home_channel_id \
              AND c.archived_at IS NULL AND {TITLE_ABOVE_FLOOR}))"
    )
}

/// Whether the member `viewer` names sees the item `w` now, in the app: its channel half and its project half,
/// over `FROM work_item w`. `$1` is the workspace.
pub(crate) fn item_seen_by_sql(viewer: &str) -> String {
    format!(
        "({} OR (w.home_channel_id IS NULL AND EXISTS (SELECT 1 {} AND p.id = w.project_id)))",
        in_home_channel_sql(viewer),
        crate::routes::projects::visible_project_to_sql(viewer)
    )
}

/// What the caller's credential reaches, on top of what the person sees. Every read and write of a work
/// item names one, so a door that does not reach projects cannot leave it unsaid (ADR-0236 D4 · D9).
#[derive(Debug, Clone, Copy)]
pub(crate) enum Reach<'a> {
    /// A person's app session. `projects` is the operator's switch: off, a project's item is not there.
    App { projects: bool },
    /// An agent's bearer: channel items only, whatever seat, doer column or live lease it holds (D4).
    Agent,
    /// A developer connection narrowed to no project: channel items only, inside its channels when it was
    /// narrowed to some (D9). Whatever scopes it holds, a project's item is not there.
    Connection { channels: Option<&'a [Uuid]> },
    /// A developer connection narrowed to one project: that project's items and nothing else, while its
    /// owner is in the project and no lead has turned their connections off (D4 · D9). `open` is the
    /// operator's switch.
    Project { project: Uuid, open: bool },
}

impl<'a> Reach<'a> {
    pub(crate) fn of(projects: bool, dev: Option<&'a DevIdentity>) -> Self {
        match dev {
            None => Reach::App { projects },
            Some(id) => match id.project_id {
                Some(project) => Reach::Project {
                    project,
                    open: projects,
                },
                None => Reach::Connection {
                    channels: id.channel_ids.as_deref(),
                },
            },
        }
    }

    /// The channels a read of rooms and runs beside the items is held to; `None` is no restriction. A
    /// connection narrowed to a project is in none.
    pub(crate) fn channels(self) -> Option<&'a [Uuid]> {
        match self {
            Reach::Connection { channels } => channels,
            Reach::Project { .. } => Some(&[]),
            Reach::App { .. } | Reach::Agent => None,
        }
    }

    fn projects(self) -> bool {
        matches!(
            self,
            Reach::App { projects: true } | Reach::Project { open: true, .. }
        )
    }
}

/// The visibility predicate every route here starts from: `FROM work_item w WHERE …`. `$1` is the
/// workspace, `$2` the viewer. An item of a channel is judged by its home channel and an item of a
/// project by [`visible_project_sql`]; each half names its own owner column, so a row reaches exactly
/// one of them. Without the project half such an item is not there; a connection narrowed to a project has
/// that half alone. Its project is written into the text rather than bound, so no caller of this can forget
/// to pass it on.
pub(crate) fn visible_item_sql(reach: Reach<'_>) -> Cow<'static, str> {
    static CHANNELS: LazyLock<String> = LazyLock::new(|| {
        format!(
            "FROM work_item w WHERE w.workspace_id = $1 AND {}",
            in_home_channel_sql("$2")
        )
    });
    static CHANNELS_AND_PROJECTS: LazyLock<String> = LazyLock::new(|| {
        format!(
            "FROM work_item w WHERE w.workspace_id = $1 AND {}",
            item_seen_by_sql("$2")
        )
    });
    match reach {
        Reach::App { projects: true } => Cow::Borrowed(CHANNELS_AND_PROJECTS.as_str()),
        Reach::App { projects: false } | Reach::Agent | Reach::Connection { .. } => {
            Cow::Borrowed(CHANNELS.as_str())
        }
        Reach::Project {
            project,
            open: true,
        } => Cow::Owned(format!(
            "FROM work_item w WHERE w.workspace_id = $1 AND w.home_channel_id IS NULL \
               AND w.project_id = '{project}'::uuid \
               AND EXISTS (SELECT 1 {} AND {CONNECTIONS_ALLOWED} AND p.id = w.project_id)",
            visible_project_sql()
        )),
        // Projects are switched off, and it reaches nothing beside its own.
        Reach::Project { open: false, .. } => {
            Cow::Borrowed("FROM work_item w WHERE w.workspace_id = $1 AND $2::uuid IS NULL")
        }
    }
}

/// [`visible_item_sql`]'s history condition on its own, over the same aliases (`w` the item, `ms` the
/// viewer's membership of its home channel).
pub(crate) const TITLE_ABOVE_FLOOR: &str =
    "(w.title_message_seq IS NULL OR ms.history_from_seq IS NULL \
      OR w.title_message_seq >= ms.history_from_seq)";

/// What an item with no words of its own is stored as; the screen draws its own language's word from
/// `titleSource` (ADR-0222 증보 K2-2).
pub(crate) const TITLE_PLACEHOLDER: &str = "업무";

/// Key in the two work-item frames' payload: the seq of the message the title came from. The relay
/// (`momo-relay` `audience.rs`) sends such a frame only to members whose history reaches it.
pub(crate) const TITLE_MESSAGE_SEQ_KEY: &str = "title_message_seq";

pub(crate) const ITEM_COLUMNS: &str = "w.id, w.number, w.title, w.home_channel_id, w.state, \
    w.assignee_member_id, w.doer_member_id, w.requested_by_member_id, \
    w.on_behalf_of_member_id, w.created_by_member_id, w.created_at, w.closed_at, \
    w.closed_by_member_id, \
    CASE WHEN w.state = 'open' THEN COALESCE(w.open_status, 'planned') END, w.due_on, \
    ROW(w.description, w.created_via, w.closed_via, w.title_source, w.project_id, w.priority, \
        w.accepted_at IS NOT NULL)";

// SQLx maps tuples up to 16 columns. The last column groups the four nullable texts, then the owning
// project, its priority and whether a person accepted it.
pub(crate) type ItemRow = (
    Uuid,
    i64,
    String,
    Option<Uuid>,
    String,
    Uuid,
    Option<Uuid>,
    Uuid,
    Uuid,
    Uuid,
    chrono::DateTime<chrono::Utc>,
    Option<chrono::DateTime<chrono::Utc>>,
    Option<Uuid>,
    Option<String>,
    Option<chrono::NaiveDate>,
    (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<Uuid>,
        Option<String>,
        bool,
    ),
);

/// The project that owns the item; `None` for a channel's.
pub(crate) fn project_of(row: &ItemRow) -> Option<Uuid> {
    row.15 .4
}

/// ADR-0222 증보 K2-6: a title that came from a channel message is message text. A developer connection
/// gets it only while its own reach includes reading messages (scope, workspace cap and role cap, all
/// as of this request); otherwise the fixed word and `withheld`. Every work-item answer a connection
/// gets goes through here ([`item_answer`]). An app session, a title a person set and a 「맡기기」 title pass unchanged.
fn withhold_message_title(
    mut row: ItemRow,
    principal: &Principal,
    dev: Option<&DevIdentity>,
) -> ItemRow {
    let Some(identity) = dev else { return row };
    let reads_messages = identity.has_scope(SCOPE_DEV_MESSAGES_READ)
        && principal
            .scopes
            .iter()
            .any(|scope| scope == SCOPE_DEV_MESSAGES_READ);
    if !reads_messages && row.15 .3.as_deref() == Some("message") {
        row.2 = TITLE_PLACEHOLDER.to_string();
        row.15 .3 = Some("withheld".to_string());
    }
    row
}

/// The item as the answer to whoever asked for it: every route a connection reaches answers with this.
///
/// People write the title and the description, a tool the line of its own, and on a connection a tool reads all
/// three: an invite in one is a placeholder there (ADR-0243 D12). That comes last, so `flow.textVersion` stays the
/// version of the words as they were written. The app's own screen shows those.
pub(crate) fn item_answer(
    row: ItemRow,
    principal: &Principal,
    dev: Option<&DevIdentity>,
    pending_handoff: Option<WorkItemPendingHandoffDto>,
    flow: Option<&FlowView>,
    tool_report: Option<WorkItemToolReportDto>,
) -> WorkItemDto {
    let row = withhold_message_title(row, principal, dev);
    let mut item = dto(row, pending_handoff, flow, principal.member_id);
    item.tool_report = tool_report;
    if dev.is_some() {
        let written = [
            Some(&mut item.title),
            item.description.as_mut(),
            item.tool_report.as_mut().map(|report| &mut report.text),
        ];
        for text in written.into_iter().flatten() {
            if let Cow::Owned(masked) = momo_wire::invite_link::mask_links(text) {
                *text = masked;
            }
        }
    }
    item
}

/// The answer to `viewer`. A time that would tell when a person's connection worked is left out for
/// everyone else — the assignee, a lead and a workspace admin too (ADR-0236 D8 「시각」). An allow list: only
/// what a person made in the app shows its time to all. (A project's item also gets an id that carries no
/// time, see `create_in_tx`.)
fn dto(
    row: ItemRow,
    pending_handoff: Option<WorkItemPendingHandoffDto>,
    flow: Option<&FlowView>,
    viewer: Uuid,
) -> WorkItemDto {
    let (
        id,
        number,
        title,
        home_channel_id,
        state,
        assignee,
        doer,
        requested_by,
        on_behalf_of,
        created_by,
        created_at,
        closed_at,
        closed_by,
        open_status,
        due_on,
        (description, created_via, closed_via, title_source, project_id, priority, accepted),
    ) = row;
    let shows_created_at = project_id.is_none() || created_via.is_none() || created_by == viewer;
    // Nobody closed it: an agent's report did, and when is that connection's owner's alone (D8).
    let shows_closed_at = project_id.is_none()
        || closed_by.is_some()
        || flow.is_some_and(|flow| flow.finished_by_report_of == Some(viewer));
    let flow_now = flow.map(|flow| flow_dto(flow, text_version(&title, description.as_deref())));
    WorkItemDto {
        id: id.to_string(),
        number,
        title,
        home_channel_id: home_channel_id.map(|id| id.to_string()),
        project_id: project_id.map(|id| id.to_string()),
        priority,
        proposal: project_id.is_some() && !accepted,
        state,
        assignee_member_id: assignee.to_string(),
        doer_member_id: doer.map(|id| id.to_string()),
        requested_by_member_id: requested_by.to_string(),
        on_behalf_of_member_id: on_behalf_of.to_string(),
        created_by_member_id: created_by.to_string(),
        created_at_ms: shows_created_at.then(|| epoch_ms(created_at)),
        closed_at_ms: closed_at.filter(|_| shows_closed_at).map(epoch_ms),
        closed_by_member_id: closed_by.map(|id| id.to_string()),
        open_status,
        due_date: due_on.map(|d| d.to_string()),
        description,
        created_via,
        closed_via,
        title_source,
        pending_handoff,
        milestone_id: flow.and_then(|flow| flow.milestone.map(|id| id.to_string())),
        flow: flow_now,
        tool_report: None,
    }
}

/// Which title and description someone read. Accepting names it, so nobody accepts words that were
/// rewritten while they looked at the old ones (ADR-0236 D8).
pub(crate) fn text_version(title: &str, description: Option<&str>) -> String {
    momo_wire::signing::sha256_hex(json!([title, description]).to_string().as_bytes())
}

fn flow_dto(flow: &FlowView, text_version: String) -> WorkItemFlowDto {
    WorkItemFlowDto {
        text_version,
        stage_id: flow.stage.map(|id| id.to_string()),
        step_id: flow.step.as_ref().map(|step| step.id.to_string()),
        reviewer_member_id: flow
            .step
            .as_ref()
            .and_then(|step| step.reviewer.map(|id| id.to_string())),
        reviewer_available: flow
            .step
            .as_ref()
            .filter(|step| step.reviewer.is_some())
            .map(|step| step.reviewer_available),
        held: flow.step.as_ref().is_some_and(|step| step.held),
        halt: flow.halt.clone(),
        blocked: flow.blocked,
        needs: flow
            .needs
            .iter()
            .map(|(number, state)| WorkItemNeedRefDto {
                number: *number,
                state: state.clone(),
            })
            .collect(),
        assignee_accepted: flow.assignee_accepted,
        assignee_available: flow.assignee_available,
        by_hand: flow.by_hand,
    }
}

/// The item as it is now, for a caller already judged under its lock.
pub(crate) async fn answer_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: Uuid,
    viewer: Uuid,
) -> Result<WorkItemDto, DbError> {
    let sql =
        format!("SELECT {ITEM_COLUMNS} FROM work_item w WHERE w.workspace_id = $1 AND w.id = $2");
    let row = sqlx::query_as::<_, ItemRow>(&sql)
        .bind(workspace_id)
        .bind(item)
        .fetch_one(&mut *conn)
        .await?;
    let flow = flow_view_in_tx(conn, workspace_id, &row).await?;
    Ok(dto(row, None, flow.as_ref(), viewer))
}

/// Where a project's item stands; `None`, without a read, for a channel's.
pub(crate) async fn flow_view_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    row: &ItemRow,
) -> Result<Option<FlowView>, DbError> {
    if project_of(row).is_none() {
        return Ok(None);
    }
    Ok(load_flow_views_in_tx(conn, workspace_id, &[row.0])
        .await?
        .remove(&row.0))
}

/// `{number}` is a positive decimal without sign or leading zero that fits an i64. Anything else
/// is a 400 that says nothing about which numbers exist.
pub(crate) fn parse_number(raw: &str) -> Result<i64, ApiError> {
    let well_formed = !raw.is_empty()
        && raw.len() <= 19
        && raw.bytes().all(|b| b.is_ascii_digit())
        && !raw.starts_with('0');
    well_formed
        .then(|| raw.parse::<i64>().ok())
        .flatten()
        .ok_or_else(|| ApiError::bad_request("invalid work item number"))
}

/// The app-only second layer: a human principal on a person's **full** app session.
/// The marker is the allow list ([`FullPersonSession`], inserted only by the plain access-token arm of
/// `require_principal`), so a developer token, a push token and any door added later fail closed here
/// even if a route table is widened. Same judgement as the expression grants and the media list.
pub(crate) fn person_session(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    require_human(principal, HUMAN_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(HUMAN_ONLY));
    }
    Ok(())
}

/// Only L15–L18. The verified identity binds the owner and the original grant.
/// The principal carries the effective scopes after the live workspace and role caps.
pub(crate) fn work_session(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
    dev: Option<Extension<DevIdentity>>,
    write: bool,
) -> Result<Option<DevIdentity>, ApiError> {
    let Some(Extension(identity)) = dev else {
        person_session(principal, full)?;
        return Ok(None);
    };
    connection_holds(
        principal,
        full.is_some(),
        &identity,
        write.then_some(SCOPE_DEV_WORK_WRITE),
    )?;
    Ok(Some(identity))
}

/// Leaving progress on work, taking it and handing it on (L20 ~ L22, ADR-0222 증보 K5 · ADR-0236 D9): a developer
/// connection only, with `dev:work:report`. A person's app session does none of them, whoever they are.
pub(crate) fn work_connection(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
    dev: Option<Extension<DevIdentity>>,
) -> Result<DevIdentity, ApiError> {
    let Some(Extension(identity)) = dev else {
        return Err(ApiError::forbidden(CONNECTION_ONLY));
    };
    connection_holds(
        principal,
        full.is_some(),
        &identity,
        Some(SCOPE_DEV_WORK_REPORT),
    )?;
    Ok(identity)
}

/// The identity is this principal's own live connection, of a person who is no guest, and it carries
/// `dev:work:read` and `also`, both in its grant and in what the ceilings leave of it now.
fn connection_holds(
    principal: &Principal,
    app_session: bool,
    identity: &DevIdentity,
    also: Option<&str>,
) -> Result<(), ApiError> {
    require_human(principal, HUMAN_ONLY)?;
    let has =
        |scope: &str| identity.has_scope(scope) && principal.scopes.iter().any(|s| s == scope);
    if app_session
        || identity.member_id != principal.member_id
        || identity.workspace_id != principal.workspace_id
        || Some(identity.token_id) != principal.token_id
        || !matches!(identity.form, DevForm::Card | DevForm::Access)
        || !matches!(identity.role.as_str(), "owner" | "admin" | "member")
        || !has(SCOPE_DEV_WORK_READ)
        || also.is_some_and(|scope| !has(scope))
    {
        return Err(ApiError::forbidden(HUMAN_ONLY));
    }
    Ok(())
}

/// Shared short-text validation for work-item fields (ADR-0222 데이터 계약): `momo_wire::report_text::checked_text`
/// plus every Unicode format character (general category `Cf`). Reused by titles and event bodies
/// with only the character limit differing.
pub(crate) fn checked_text_no_cf(
    raw: &str,
    max_chars: usize,
    error_message: &'static str,
) -> Result<String, ApiError> {
    use unicode_properties::{GeneralCategory, UnicodeGeneralCategory as _};
    let text = momo_wire::report_text::checked_text(raw, max_chars)
        .map_err(|_| ApiError::bad_request(error_message))?;
    if text
        .chars()
        .any(|c| c.general_category() == GeneralCategory::Format)
    {
        return Err(ApiError::bad_request(error_message));
    }
    Ok(text)
}

/// ADR-0222 데이터 계약 「제목(1~200자, 제어·서식 문자 금지)」.
pub(super) fn checked_title(raw: &str) -> Result<String, ApiError> {
    checked_text_no_cf(raw, TITLE_MAX_CHARS, BAD_TITLE)
}

/// ADR-0222 증보 H7: the title rule plus line breaks (`\n` only — no `\r`, tab or other control).
fn checked_description(raw: &str) -> Result<String, ApiError> {
    checked_text_with_breaks(raw, DESCRIPTION_MAX_CHARS, BAD_DESCRIPTION)
}

/// [`checked_text_no_cf`]'s rule plus line breaks: descriptions and the hand-over notes of a step.
pub(crate) fn checked_text_with_breaks(
    raw: &str,
    max_chars: usize,
    error_message: &'static str,
) -> Result<String, ApiError> {
    use unicode_properties::{GeneralCategory, UnicodeGeneralCategory as _};
    let text = raw.trim();
    let length = text.chars().count();
    let bad = |c: char| {
        c != '\n'
            && (momo_wire::report_text::is_unsafe_char(c)
                || c.general_category() == GeneralCategory::Format)
    };
    if !(1..=max_chars).contains(&length) || text.chars().any(bad) {
        return Err(ApiError::bad_request(error_message));
    }
    Ok(text.to_string())
}

/// `YYYY-MM-DD` exactly; anything else is the body 400.
pub(crate) fn checked_due_date(raw: &str) -> Result<chrono::NaiveDate, ApiError> {
    let well_formed = raw.len() == 10
        && raw.bytes().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        });
    well_formed
        .then(|| chrono::NaiveDate::parse_from_str(raw, "%Y-%m-%d").ok())
        .flatten()
        .ok_or_else(|| ApiError::bad_request(BAD_UPDATE))
}

/// Who owns an item, as the two frame emitters need it.
pub(crate) enum ItemOwner {
    Channel {
        home_channel_id: Uuid,
        /// The seq of the message the title came from, `None` for every other item.
        title_message_seq: Option<i64>,
    },
    Project(Uuid),
}

/// Read by the frame emitters themselves, so no caller can send a project's item or a floored one to a
/// room by leaving something out.
pub(crate) async fn item_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
) -> Result<Option<ItemOwner>, sqlx::Error> {
    let row: Option<(Option<Uuid>, Option<Uuid>, Option<i64>)> = sqlx::query_as(
        "SELECT home_channel_id, project_id, title_message_seq FROM work_item \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(work_item_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match row {
        Some((Some(home_channel_id), None, title_message_seq)) => Some(ItemOwner::Channel {
            home_channel_id,
            title_message_seq,
        }),
        Some((None, Some(project), _)) => Some(ItemOwner::Project(project)),
        // work_item_owner_ck refuses every other shape.
        _ => None,
    })
}

/// One thin `work_item.changed` in the caller's transaction, to whoever may see the item: the home
/// channel's room, or the personal channel of each person in the project. The id and the number only (no
/// title, no description). Listed in `momo-relay/tests/room_event_inventory.rs`.
pub(crate) async fn emit_work_item_changed_frame_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
) -> Result<(), DbError> {
    let (home_channel_id, title_seq) =
        match item_owner_in_tx(conn, workspace_id, work_item_id).await? {
            Some(ItemOwner::Channel {
                home_channel_id,
                title_message_seq,
            }) => (home_channel_id, title_message_seq),
            Some(ItemOwner::Project(project)) => {
                return emit_project_item_changed_frames_in_tx(
                    conn,
                    workspace_id,
                    project,
                    work_item_id,
                    work_item_number,
                )
                .await;
            }
            None => return Ok(()),
        };
    let channel = momo_messaging::cent_channel(workspace_id, home_channel_id);
    let mut payload = json!({
        "channel": channel,
        "data": {
            "type": WORK_ITEM_CHANGED_FRAME_TYPE,
            "v": 1,
            "ts": epoch_ms(chrono::Utc::now()),
            "payload": {
                "work_item_id": work_item_id.to_string(),
                "work_item_number": work_item_number,
            }
        },
        "idempotency_key": format!(
            "{channel}:{WORK_ITEM_CHANGED_FRAME_TYPE}:{work_item_id}:{}",
            Uuid::new_v4()
        ),
    });
    if let Some(seq) = title_seq {
        payload["data"]["payload"][TITLE_MESSAGE_SEQ_KEY] = json!(seq);
    }
    momo_outbox::emit_outbox(
        &mut *conn,
        workspace_id,
        momo_outbox::OutboxKind::Broadcast,
        "publish",
        &payload,
        Some(home_channel_id),
    )
    .await?;
    Ok(())
}

/// ADR-0236 D10: a project has no room, so its frame goes to each person who sees the project in this
/// transaction. Ids and the number, and no `ts`: the frame says that something changed, not when.
async fn emit_project_item_changed_frames_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
) -> Result<(), DbError> {
    let change = Uuid::new_v4();
    for person in project_people_in_tx(conn, workspace_id, project_id).await? {
        let channel = momo_messaging::read_state_channel(person);
        let payload = json!({
            "channel": channel,
            "data": {
                "type": WORK_ITEM_CHANGED_FRAME_TYPE,
                "v": 1,
                "payload": {
                    "work_item_id": work_item_id.to_string(),
                    "work_item_number": work_item_number,
                    "project_id": project_id.to_string(),
                }
            },
            "idempotency_key": format!(
                "{channel}:{WORK_ITEM_CHANGED_FRAME_TYPE}:{work_item_id}:{change}"
            ),
        });
        momo_outbox::emit_outbox(
            &mut *conn,
            workspace_id,
            momo_outbox::OutboxKind::Broadcast,
            "publish",
            &payload,
            None,
        )
        .await?;
    }
    Ok(())
}

fn body_error(message: &'static str) -> impl FnOnce(JsonRejection) -> ApiError {
    move |_rejection| ApiError::bad_request(message)
}

/// The visible item, for a read. `None` is every case the caller may not tell apart: no such number, not
/// visible, out of the credential's reach, another workspace (RLS). A write takes
/// [`item_for_write_in_tx`] instead.
pub(crate) async fn visible_item_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reach: Reach<'_>,
    viewer: Uuid,
    number: i64,
) -> Result<Option<ItemRow>, sqlx::Error> {
    fetch_item_in_tx(conn, workspace_id, reach, viewer, number, "").await
}

async fn fetch_item_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reach: Reach<'_>,
    viewer: Uuid,
    number: i64,
    lock: &str,
) -> Result<Option<ItemRow>, sqlx::Error> {
    let sql = format!(
        "SELECT {ITEM_COLUMNS} {} AND w.number = $3 \
         AND (w.project_id IS NOT NULL OR $4::uuid[] IS NULL OR w.home_channel_id = ANY($4)){lock}",
        visible_item_sql(reach)
    );
    sqlx::query_as::<_, ItemRow>(&sql)
        .bind(workspace_id)
        .bind(viewer)
        .bind(number)
        .bind(reach.channels())
        .fetch_optional(&mut *conn)
        .await
}

/// The visible item, locked for a write: the one way every write route takes an item. A project's item
/// is written only while its project is held and still active — the project's row comes before the
/// item's in the lock order (ADR-0236 「잠금 순서」), so its owner is read first without a lock. An archived
/// project is a 409.
pub(crate) async fn item_for_write_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reach: Reach<'_>,
    caller: Uuid,
    number: i64,
) -> DbRejectable<ItemRow> {
    held_item_in_tx(conn, workspace_id, reach, caller, number, false).await
}

/// The same for taking the words out of a step, which an archived project still allows (ADR-0236 D1 · D8).
/// Taking back a line one's own tool left (`work_item_reports::remove_line`) is the other one; nothing else calls it.
pub(crate) async fn item_for_redaction_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reach: Reach<'_>,
    caller: Uuid,
    number: i64,
) -> DbRejectable<ItemRow> {
    held_item_in_tx(conn, workspace_id, reach, caller, number, true).await
}

async fn held_item_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reach: Reach<'_>,
    caller: Uuid,
    number: i64,
    archived_too: bool,
) -> DbRejectable<ItemRow> {
    let not_found = || Ok(Err(ApiError::not_found(NOT_FOUND)));
    let mut project = None;
    if reach.projects() {
        let Some(item) = visible_item_in_tx(conn, workspace_id, reach, caller, number).await?
        else {
            return not_found();
        };
        project = project_of(&item);
    }
    if let Some(project) = project {
        let held = if archived_too {
            hold_project_for_redaction_in_tx(conn, workspace_id, caller, project).await?
        } else {
            hold_project_for_work_in_tx(conn, workspace_id, caller, project).await?
        };
        match held {
            Ok(()) => {}
            Err(refusal) if refusal.status == StatusCode::NOT_FOUND => return not_found(),
            Err(refusal) => return Ok(Err(refusal)),
        }
    }
    // `NO KEY`: every writer of the item still waits its turn, but a child run's foreign key does not —
    // see `lock_work_item_row_in_tx` (#8071, ADR-0222 증보 K7).
    let item = fetch_item_in_tx(
        conn,
        workspace_id,
        reach,
        caller,
        number,
        " FOR NO KEY UPDATE OF w",
    )
    .await?;
    match item {
        // An owner other than the one held is a move between the two reads: closed, the caller asks again.
        Some(item) if project_of(&item) == project => Ok(Ok(item)),
        _ => not_found(),
    }
}

/// Close and reassign. A channel's item: the assignee while an active non-guest member, or a workspace
/// owner/admin (ADR-0222 증보 F1.1); the caller's role is read on this request, so an assignee demoted to
/// guest (or with no active role) is refused from the next request on (F1.2). A project's item: the
/// assignee or a lead of the project, both as they are now (ADR-0236 D13).
async fn may_steer_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller: Uuid,
    item: &ItemRow,
) -> Result<bool, DbError> {
    if let Some(project) = project_of(item) {
        let role = project_role_in_tx(conn, workspace_id, project, caller).await?;
        return Ok(match role {
            Some(ProjectRole::Lead) => true,
            Some(ProjectRole::Member) => caller == item.5,
            None => false,
        });
    }
    let Some(role) = momo_auth::active_workspace_role(conn, workspace_id, caller).await? else {
        return Ok(false);
    };
    Ok(role.is_admin() || (caller == item.5 && role != momo_auth::WorkspaceRole::Guest))
}

fn not_allowed_to_steer(item: &ItemRow) -> ApiError {
    ApiError::forbidden(if project_of(item).is_some() {
        NOT_ALLOWED_IN_PROJECT
    } else {
        NOT_ALLOWED
    })
}

pub(crate) fn text_changed() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        CODE_TEXT_CHANGED,
        "the title or the description changed since it was read",
    )
}

fn state_from_stages() -> ApiError {
    ApiError::coded(
        StatusCode::CONFLICT,
        CODE_STATE_FROM_STAGES,
        "a project's work item moves with its stages",
    )
}

/// `POST /v1/workspaces/{ws}/work-items` → 201.
pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    dev: Option<Extension<DevIdentity>>,
    Path(workspace): Path<String>,
    body: Result<Json<CreateWorkItemRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<WorkItemResponse>), ApiError> {
    let dev = work_session(&principal, full, dev, true)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let Json(request) = body.map_err(body_error(BAD_CREATE))?;
    // Both answers a channel request can get here stay the ones it got before projects. A connection
    // narrowed to a project makes that project's items, whether it says so or not (ADR-0236 D9).
    let narrowed = dev.as_ref().and_then(|id| id.project_id);
    if narrowed.is_none() && request.home_channel_id.is_none() && request.project_id.is_none() {
        return Err(ApiError::bad_request(BAD_CREATE));
    }
    let title = checked_title(&request.title)?;
    let owner = match (&request.home_channel_id, &request.project_id) {
        (Some(home), None) => NewOwner::Channel(
            Uuid::parse_str(home).map_err(|_| ApiError::bad_request("invalid homeChannelId"))?,
        ),
        (None, Some(project)) => NewOwner::Project(
            Uuid::parse_str(project).map_err(|_| ApiError::bad_request("invalid projectId"))?,
        ),
        (None, None) => match narrowed {
            Some(project) => NewOwner::Project(project),
            None => return Err(ApiError::bad_request(BAD_CREATE)),
        },
        (Some(_), Some(_)) => return Err(ApiError::bad_request(ONE_OWNER)),
    };
    if let Some(key) = &request.client_request_id {
        momo_messaging::validate_client_request_id(key)
            .map_err(|_| ApiError::bad_request("invalid clientRequestId"))?;
    }
    let projects = state.projects_enabled;
    let start = checked_start(&request, owner)?;
    // What the app makes is accepted from the start; its needs are added one by one, where a circle or a
    // proposal is told by its own code.
    if !start.needs.is_empty() && dev.is_none() {
        return Err(ApiError::bad_request(BAD_CREATE));
    }
    match owner {
        NewOwner::Channel(home_channel_id) => {
            if narrowed.is_some()
                || dev
                    .as_ref()
                    .and_then(|id| id.channel_ids.as_ref())
                    .is_some_and(|ids| !ids.contains(&home_channel_id))
            {
                return Err(ApiError::not_found(CHANNEL_NOT_FOUND));
            }
        }
        // Before the request key is looked at, and the answer an unknown project gets: a connection reaches
        // the one project it is narrowed to and no other (ADR-0236 D9), and off is off.
        NewOwner::Project(project) => {
            if !projects || (dev.is_some() && narrowed != Some(project)) {
                return Err(ApiError::not_found(projects::NOT_FOUND));
            }
            // What a proposal skips and which milestone it is for is a person's to say, in the app (D5 · D13).
            if dev.is_some() && (request.skip_stage_ids.is_some() || request.milestone_id.is_some())
            {
                return Err(ApiError::bad_request(BAD_CREATE));
            }
        }
    }
    let caller = principal.member_id;
    let via_token = principal.token_id;
    let connection = dev.clone();

    let (row, flow) = settle_work_item_db(
        "work_items.create",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let origin = CreateOrigin {
                    dev,
                    key: request.client_request_id,
                    projects,
                };
                let created = create_in_tx(
                    conn,
                    workspace_id,
                    caller,
                    via_token,
                    owner,
                    title,
                    start,
                    origin,
                )
                .await?;
                Ok(match created {
                    Ok(row) => {
                        let flow = flow_view_in_tx(conn, workspace_id, &row).await?;
                        Ok((row, flow))
                    }
                    Err(refusal) => Err(refusal),
                })
            })
        })
        .await,
    )?;
    Ok((
        StatusCode::CREATED,
        Json(WorkItemResponse {
            work_item: item_answer(
                row,
                &principal,
                connection.as_ref(),
                None,
                flow.as_ref(),
                None,
            ),
        }),
    ))
}

/// What a new item starts with besides its title. A channel's has a description at most.
#[derive(Default)]
struct Start {
    description: Option<String>,
    /// Agent stages this item leaves out, sorted.
    skip: Vec<Uuid>,
    milestone: Option<Uuid>,
    /// The numbers of the items it waits for, sorted.
    needs: Vec<i64>,
}

impl Start {
    /// What the request key is matched on. The title alone when nothing else was named, so every key
    /// written before these fields still matches.
    fn digest(&self, title: &str) -> String {
        let mut text = title.to_string();
        if !self.skip.is_empty() {
            let skip: Vec<String> = self.skip.iter().map(Uuid::to_string).collect();
            text.push_str(&format!("\nskip={}", skip.join(",")));
        }
        if let Some(milestone) = self.milestone {
            text.push_str(&format!("\nmilestone={milestone}"));
        }
        if !self.needs.is_empty() {
            text.push_str(&format!("\nneeds={:?}", self.needs));
        }
        // Hashed: it may hold line breaks, and must not read as one of the fields above.
        if let Some(description) = &self.description {
            let hash = momo_wire::signing::sha256_hex(description.as_bytes());
            text.push_str(&format!("\ndescription={hash}"));
        }
        momo_wire::signing::sha256_hex(text.as_bytes())
    }
}

/// The description, and the fields a project's item may add. Naming one for a channel is the 400 the unknown field always was.
fn checked_start(request: &CreateWorkItemRequest, owner: NewOwner) -> Result<Start, ApiError> {
    if matches!(owner, NewOwner::Channel(_))
        && (request.skip_stage_ids.is_some()
            || request.milestone_id.is_some()
            || request.needs.is_some())
    {
        return Err(ApiError::bad_request(BAD_CREATE));
    }
    let id = |raw: &String| Uuid::parse_str(raw).map_err(|_| ApiError::bad_request(BAD_START));
    let raw = request.skip_stage_ids.as_deref().unwrap_or_default();
    if raw.len() > projects::MAX_PROJECT_STAGES {
        return Err(ApiError::bad_request(BAD_START));
    }
    let mut skip = raw.iter().map(id).collect::<Result<Vec<_>, _>>()?;
    skip.sort_unstable();
    skip.dedup();
    let mut needs = request.needs.clone().unwrap_or_default();
    needs.sort_unstable();
    needs.dedup();
    if needs.len() > MAX_NEEDS || needs.first().is_some_and(|n| *n < 1) {
        return Err(ApiError::bad_request(BAD_NEEDS));
    }
    Ok(Start {
        description: request
            .description
            .as_deref()
            .map(checked_description)
            .transpose()?,
        needs,
        skip,
        milestone: request.milestone_id.as_ref().map(id).transpose()?,
    })
}

/// A person's stage is never left out up front (D6 only skips an agent's), and something must be left.
fn start_fits(flow: &[FlowStage], skip: &[Uuid]) -> bool {
    skip.iter()
        .all(|id| flow.iter().any(|s| s.id == *id && !s.person))
        && flow.iter().any(|s| !skip.contains(&s.id))
}

/// The milestone is one of this project's, or 400.
async fn milestone_of_project_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project: Uuid,
    milestone: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM project_milestone \
                         WHERE workspace_id = $1 AND project_id = $2 AND id = $3)",
    )
    .bind(workspace_id)
    .bind(project)
    .bind(milestone)
    .fetch_one(&mut *conn)
    .await?)
}

/// The one owner a create names.
#[derive(Clone, Copy)]
enum NewOwner {
    Channel(Uuid),
    Project(Uuid),
}

impl NewOwner {
    fn owns(self, row: &ItemRow) -> bool {
        match self {
            NewOwner::Channel(home) => row.3 == Some(home),
            NewOwner::Project(project) => project_of(row) == Some(project),
        }
    }
}

struct CreateOrigin {
    dev: Option<DevIdentity>,
    key: Option<String>,
    /// The operator's projects switch, for the [`Reach`] of a replay.
    projects: bool,
}

#[allow(clippy::too_many_arguments)]
async fn create_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller: Uuid,
    via_token: Option<Uuid>,
    owner: NewOwner,
    title: String,
    start: Start,
    origin: CreateOrigin,
) -> DbRejectable<ItemRow> {
    // ---- serialize with concurrent workspace departure of `caller` (#6534 Acceptance #1) ----
    // Take `FOR SHARE` on the caller's `member` row before reading standing or inserting the new
    // open work item (whose assignee is `caller`), so a simultaneous leave/removal either commits
    // first (making `active_workspace_role` below refuse with 403) or waits until this insert
    // commits (so `record_departure_handoffs_in_tx` sees the item and creates its pending handoff).
    lock_member_for_handoff_serialization_in_tx(conn, workspace_id, caller).await?;

    // ---- refusals first: nothing (not even the counter) is written above this line ----
    // Only an owner, admin or member creates a work item: a workspace guest neither creates nor owns
    // work items (planner decision on #6066 r1 M3), and a caller with no active role (no row, an
    // unknown label) is refused too — an allow list, the shape of the browse judgement
    // (`momo_messaging::channel_browse::judge_browse_person`). The caller's own role, judged before any
    // channel is read, so the answer says nothing about it.
    match momo_auth::active_workspace_role(conn, workspace_id, caller).await? {
        Some(momo_auth::WorkspaceRole::Guest) => {
            return Ok(Err(ApiError::forbidden(GUEST_NOT_ALLOWED)));
        }
        None => return Ok(Err(ApiError::forbidden(NOT_A_MEMBER))),
        Some(_) => {}
    }
    match owner {
        NewOwner::Project(project) => {
            // Asked again under the hold: a lead may turn the owner's connections off meanwhile.
            let connection = origin.dev.is_some();
            for held in [false, true] {
                if held {
                    let hold = hold_project_for_work_in_tx(conn, workspace_id, caller, project);
                    if let Err(refusal) = hold.await? {
                        return Ok(Err(refusal));
                    }
                }
                if connection
                    && !open_to_connections_in_tx(conn, workspace_id, project, caller).await?
                {
                    return Ok(Err(ApiError::not_found(projects::NOT_FOUND)));
                }
            }
        }
        NewOwner::Channel(home_channel_id) => {
            let channel_visible: bool = sqlx::query_scalar(
                "SELECT EXISTS ( \
                   SELECT 1 FROM channel c \
                     JOIN membership ms \
                       ON ms.workspace_id = c.workspace_id AND ms.channel_id = c.id \
                      AND ms.member_id = $3 AND ms.left_at IS NULL \
                     JOIN member v \
                       ON v.workspace_id = c.workspace_id AND v.id = ms.member_id \
                      AND v.status = 'active' AND v.deleted_at IS NULL \
                    WHERE c.workspace_id = $1 AND c.id = $2 AND c.archived_at IS NULL)",
            )
            .bind(workspace_id)
            .bind(home_channel_id)
            .bind(caller)
            .fetch_one(&mut *conn)
            .await?;
            if !channel_visible {
                return Ok(Err(ApiError::not_found(CHANNEL_NOT_FOUND)));
            }
        }
    }

    // The title can be edited later. Match the original normalized title digest and the
    // immutable owner, after checking visibility of both the request and any earlier item.
    // Serialize before INSERT: even an ON CONFLICT attempt would run the numbering trigger.
    let digest = origin.key.as_ref().map(|_| start.digest(&title));
    if let Some(key) = &origin.key {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))")
            .bind(format!("work-create:{workspace_id}:{caller}:{key}"))
            .execute(&mut *conn)
            .await?;
        let previous: Option<(i64, String)> = sqlx::query_as(
            "SELECT number, client_request_title_hash FROM work_item \
             WHERE workspace_id = $1 AND created_by_member_id = $2 AND client_request_id = $3",
        )
        .bind(workspace_id)
        .bind(caller)
        .bind(key)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some((number, hash)) = previous {
            let reach = Reach::of(origin.projects, origin.dev.as_ref());
            let Some(row) = visible_item_in_tx(conn, workspace_id, reach, caller, number).await?
            else {
                return Ok(Err(ApiError::not_found(NOT_FOUND)));
            };
            if !owner.owns(&row) || digest.as_ref() != Some(&hash) {
                return Ok(Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "clientRequestId already used",
                )));
            }
            return Ok(Ok(row));
        }
    }

    // ---- where a project's item will stand: its flow, held by the project's row ----
    let flow = match owner {
        NewOwner::Channel(_) => Vec::new(),
        NewOwner::Project(project) => {
            let flow = load_flow_in_tx(conn, workspace_id, project).await?;
            if !start_fits(&flow, &start.skip) {
                return Ok(Err(ApiError::bad_request(BAD_START)));
            }
            if let Some(milestone) = start.milestone {
                if !milestone_of_project_in_tx(conn, workspace_id, project, milestone).await? {
                    return Ok(Err(ApiError::bad_request(BAD_MILESTONE)));
                }
            }
            flow
        }
    };

    // What a proposal waits for (D8): items of the same project. Nothing waits for a new item, so there is no
    // circle to find, and a proposal may wait for another.
    let mut needs = Vec::with_capacity(start.needs.len());
    for number in &start.needs {
        let reach = Reach::of(origin.projects, origin.dev.as_ref());
        let needed = visible_item_in_tx(conn, workspace_id, reach, caller, *number).await?;
        match needed.filter(|row| owner.owns(row)) {
            Some(needed) => needs.push(needed.0),
            None => return Ok(Err(ApiError::not_found(NOT_FOUND))),
        }
    }

    // ---- write: the number is the trigger's, every person column is the caller ----
    let (home_channel_id, project_id) = match owner {
        NewOwner::Channel(home) => (Some(home), None),
        NewOwner::Project(project) => (None, Some(project)),
    };
    // A project's item gets a random id: the table's default is a v7, which spells the time it was made,
    // and that time is not everyone's to know (see `dto`). What a person makes in the app is accepted from
    // the start; anything else in a project is a proposal until a person takes it (ADR-0236 D8).
    let sql = format!(
        "WITH w AS ( \
           INSERT INTO work_item (id, workspace_id, number, home_channel_id, title, \
                                  assignee_member_id, requested_by_member_id, \
                                  on_behalf_of_member_id, created_by_member_id, \
                                  created_via, client_request_id, client_request_title_hash, \
                                  project_id, accepted_at, assignee_accepted_at, \
                                  skip_stage_ids, milestone_id, description) \
           VALUES (CASE WHEN $8::uuid IS NULL THEN uuidv7() ELSE gen_random_uuid() END, \
                   $1, 0, $2, $3, $4, $4, $4, $4, $5, $6, $7, $8, \
                   CASE WHEN $8::uuid IS NOT NULL AND $5::text IS NULL THEN now() END, \
                   CASE WHEN $8::uuid IS NOT NULL THEN now() END, $9, $10, $11) \
           RETURNING * ) \
         SELECT {ITEM_COLUMNS} FROM w"
    );
    let row = sqlx::query_as::<_, ItemRow>(&sql)
        .bind(workspace_id)
        .bind(home_channel_id)
        .bind(&title)
        .bind(caller)
        .bind(origin.dev.as_ref().map(|_| "dev"))
        .bind(origin.key)
        .bind(digest)
        .bind(project_id)
        .bind(&start.skip)
        .bind(start.milestone)
        .bind(&start.description)
        .fetch_one(&mut *conn)
        .await?;
    if !needs.is_empty() {
        sqlx::query(
            "INSERT INTO work_item_need \
               (workspace_id, project_id, work_item_id, needs_work_item_id, added_by_member_id) \
             SELECT $1, $2, $3, needed, $5 FROM unnest($4::uuid[]) AS needed",
        )
        .bind(workspace_id)
        .bind(project_id)
        .bind(row.0)
        .bind(&needs)
        .bind(caller)
        .execute(&mut *conn)
        .await?;
    }
    // Accepted from the start, so it stands on its first stage; a proposal stands nowhere yet (D8).
    if project_id.is_some() && origin.dev.is_none() {
        let Some(standing) = load_standing_in_tx(conn, workspace_id, row.0).await? else {
            return Err(sqlx::Error::RowNotFound.into());
        };
        let goal = first_goal(&flow, &standing);
        let by = EndedBy::app(caller);
        stand_in_tx(conn, workspace_id, &standing, &flow, goal, by, false).await?;
    }
    write_audit(
        conn,
        &AuditEntry::new(workspace_id, "work_item.created")
            .by(caller)
            .via_token(via_token)
            .target("work_item", row.0)
            .with_schema(
                "momo.work_item.created.v1",
                match (&origin.dev, owner) {
                    (Some(id), _) => json!({"connection_id": crate::dev_access::connection_id(id)}),
                    (None, NewOwner::Channel(home)) => {
                        json!({ "number": row.1, "home_channel_id": home.to_string() })
                    }
                    (None, NewOwner::Project(project)) => {
                        json!({ "number": row.1, "project_id": project.to_string() })
                    }
                },
            ),
    )
    .await?;
    emit_work_item_changed_frame_in_tx(conn, workspace_id, row.0, row.1).await?;
    Ok(Ok(row))
}

/// `GET /v1/workspaces/{ws}/work-items/{number}`.
pub async fn get_one(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    dev: Option<Extension<DevIdentity>>,
    Path((workspace, number)): Path<(String, String)>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let dev = work_session(&principal, full, dev, false)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let viewer = principal.member_id;
    let projects = state.projects_enabled;
    let connection = dev.clone();
    let row = settle_work_item_db(
        "work_items.get",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let reach = Reach::of(projects, dev.as_ref());
                let Some(item) =
                    visible_item_in_tx(conn, workspace_id, reach, viewer, number).await?
                else {
                    return Ok(Ok(None));
                };
                let flow = flow_view_in_tx(conn, workspace_id, &item).await?;
                let report =
                    load_tool_reports_in_tx(conn, workspace_id, viewer, dev.is_some(), &[item.0])
                        .await?
                        .remove(&item.0);
                if dev.is_some() {
                    return Ok(Ok(Some((item, None, flow, report))));
                }
                let mut handoffs =
                    load_pending_handoffs_for_items_in_tx(conn, workspace_id, &[item.0]).await?;
                let pending = handoffs.remove(&item.0);
                Ok(Ok(Some((item, pending, flow, report))))
            })
        })
        .await,
    )?;
    row.map(|(row, pending, flow, report)| {
        let work_item = item_answer(
            row,
            &principal,
            connection.as_ref(),
            pending,
            flow.as_ref(),
            report,
        );
        Json(WorkItemResponse { work_item })
    })
    .ok_or_else(|| ApiError::not_found(NOT_FOUND))
}

/// `POST /v1/workspaces/{ws}/work-items/{number}/close` — 완료 or 취소, by the assignee or an admin.
pub async fn close(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    dev: Option<Extension<DevIdentity>>,
    Path((workspace, number)): Path<(String, String)>,
    body: Result<Json<CloseWorkItemRequest>, JsonRejection>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let dev = work_session(&principal, full, dev, true)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let Json(request) = body.map_err(body_error("body must be {state: done|cancelled}"))?;
    let target_state: &'static str = match request.state.as_str() {
        "done" => "done",
        "cancelled" => "cancelled",
        _ => {
            return Err(ApiError::bad_request(
                "body must be {state: done|cancelled}",
            ))
        }
    };
    let caller = principal.member_id;
    let via_token = principal.token_id;
    let projects = state.projects_enabled;
    let connection = dev.clone();
    let (row, flow) = settle_work_item_db(
        "work_items.close",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let reach = Reach::of(projects, dev.as_ref());
                let item =
                    match item_for_write_in_tx(conn, workspace_id, reach, caller, number).await? {
                        Ok(item) => item,
                        Err(refusal) => return Ok(Err(refusal)),
                    };
                // ADR-0236 D6: a project's item is done by passing its last stage and by nothing else, and a
                // connection does not cancel one either.
                if project_of(&item).is_some() && (dev.is_some() || target_state == "done") {
                    return Ok(Err(state_from_stages()));
                }
                if dev.is_some() && caller != item.5 {
                    return Ok(Err(ApiError::forbidden(
                        "only the assignee can close via a developer connection",
                    )));
                }
                if !may_steer_in_tx(conn, workspace_id, caller, &item).await? {
                    return Ok(Err(not_allowed_to_steer(&item)));
                }
                if item.4 != "open" {
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "work item is already closed",
                    )));
                }
                // A cancelled project item stands nowhere: its open step ends with it, whoever held it.
                let standing = load_standing_in_tx(conn, workspace_id, item.0).await?;
                if let Some(step) = standing.and_then(|standing| standing.open) {
                    let by = EndedBy::app(caller);
                    let words = Words::default();
                    end_step_in_tx(conn, workspace_id, step.id, by, CANCELLED, None, &words)
                        .await?;
                }
                let sql = format!(
                    "WITH w AS ( \
                       UPDATE work_item SET state = $3, closed_at = now(), halt = NULL, \
                              closed_by_member_id = $4, closed_via = $5, open_status = NULL, \
                              status_set_at = CASE WHEN created_via = 'run' THEN now() END, \
                              updated_at = now() \
                        WHERE workspace_id = $1 AND id = $2 \
                       RETURNING * ) \
                     SELECT {ITEM_COLUMNS} FROM w"
                );
                let row = sqlx::query_as::<_, ItemRow>(&sql)
                    .bind(workspace_id)
                    .bind(item.0)
                    .bind(target_state)
                    .bind(caller)
                    .bind(dev.as_ref().map(|_| "dev"))
                    .fetch_one(&mut *conn)
                    .await?;
                // ADR-0222 F1.4: close authority stays unchanged (workspace admin or current
                // non-guest assignee only). If a workspace admin closes an item while a departure
                // handoff is pending, close the handoff and cancel any held questions.
                close_pending_handoff_on_work_item_close_in_tx(conn, workspace_id, item.0, caller)
                    .await?;
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "work_item.closed")
                        .by(caller)
                        .via_token(via_token)
                        .target("work_item", item.0)
                        .with_schema(
                            "momo.work_item.closed.v1",
                            match &dev {
                                Some(id) => {
                                    json!({"connection_id": crate::dev_access::connection_id(id)})
                                }
                                None => json!({ "number": item.1, "state": target_state }),
                            },
                        ),
                )
                .await?;
                emit_work_item_changed_frame_in_tx(conn, workspace_id, item.0, item.1).await?;
                let flow = flow_view_in_tx(conn, workspace_id, &row).await?;
                Ok(Ok((row, flow)))
            })
        })
        .await,
    )?;
    Ok(Json(WorkItemResponse {
        work_item: item_answer(
            row,
            &principal,
            connection.as_ref(),
            None,
            flow.as_ref(),
            None,
        ),
    }))
}

/// `PUT /v1/workspaces/{ws}/work-items/{number}/assignee` — hand the item to another person.
pub async fn set_assignee(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
    body: Result<Json<SetWorkItemAssigneeRequest>, JsonRejection>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    person_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let Json(request) = body.map_err(body_error(BAD_SET_ASSIGNEE))?;
    let new_assignee =
        Uuid::parse_str(&request.member_id).map_err(|_| ApiError::bad_request(BAD_ASSIGNEE))?;
    let caller = principal.member_id;
    let via_token = principal.token_id;
    let projects = state.projects_enabled;
    let (row, flow) = settle_work_item_db(
        "work_items.set_assignee",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // Lock ordering (#6534 Acceptance #1): `member(new_assignee) FOR SHARE` ->
                // `work_item FOR UPDATE` -> `work_item_handoff FOR UPDATE` ->
                // `work_item_held_question FOR UPDATE`. Taking `FOR SHARE` on `new_assignee`
                // before `work_item FOR UPDATE` matches `terminate_workspace_membership_in_tx` +
                // `record_departure_handoffs_in_tx` (avoiding AB-BA deadlock when reassigning an
                // item already assigned to a departing member) and serializes concurrent departure
                // with assignment so no open item can end up assigned to a deleted member without
                // a pending handoff.
                lock_member_for_handoff_serialization_in_tx(conn, workspace_id, new_assignee)
                    .await?;
                let reach = Reach::App { projects };
                let item =
                    match item_for_write_in_tx(conn, workspace_id, reach, caller, number).await? {
                        Ok(item) => item,
                        Err(refusal) => return Ok(Err(refusal)),
                    };
                // Lock ordering: work_item (above) -> work_item_handoff -> work_item_held_question.
                let pending_handoff =
                    lock_pending_handoff_for_item_in_tx(conn, workspace_id, item.0).await?;
                let item_is_open = item.4 == "open";
                // ADR-0222 F1.1 · F1.4 · ADR-0229 R61 · R71:
                // workspace admin or active non-guest current assignee may steer, and while a
                // departure handoff is pending on an open item, a non-guest home-channel admin may
                // also reassign it to an active non-guest human in the same home channel. A project's
                // item has no handoff: its lead or its assignee hands it on (ADR-0236 D3 · D13).
                let allowed = match item.3 {
                    Some(home_channel_id) => may_reassign_work_item(
                        momo_auth::active_workspace_role(conn, workspace_id, caller).await?,
                        active_channel_role_in_tx(conn, workspace_id, home_channel_id, caller)
                            .await?,
                        caller == item.5,
                        item_is_open,
                        pending_handoff.is_some(),
                    ),
                    None => may_steer_in_tx(conn, workspace_id, caller, &item).await?,
                };
                if !allowed {
                    return Ok(Err(not_allowed_to_steer(&item)));
                }
                if !item_is_open {
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "work item is already closed",
                    )));
                }
                if !may_own_work_in_tx(conn, workspace_id, &item, new_assignee).await? {
                    return Ok(Err(ApiError::bad_request(if project_of(&item).is_some() {
                        BAD_ASSIGNEE_IN_PROJECT
                    } else {
                        BAD_ASSIGNEE
                    })));
                }
                let seen = request.text_version.as_deref();
                if seen.is_some() && project_of(&item).is_none() {
                    // A channel's item has no such field: the answer the unknown one always got.
                    return Ok(Err(ApiError::bad_request(BAD_SET_ASSIGNEE)));
                }
                if seen.is_some_and(|seen| seen != text_version(&item.2, item.15 .0.as_deref())) {
                    return Ok(Err(text_changed()));
                }
                // Whoever the assignee is confirms the stages the flow leaves to them. While one of those
                // waits, naming another assignee is naming its reviewer, which is a lead's (D7).
                let standing = load_standing_in_tx(conn, workspace_id, item.0).await?;
                let changes = new_assignee != item.5;
                if let Some(standing) = standing.as_ref().filter(|_| changes) {
                    let waits_for_assignee = standing
                        .open
                        .as_ref()
                        .is_some_and(|step| step.reviewer_is_assignee);
                    if waits_for_assignee
                        && project_role_in_tx(conn, workspace_id, standing.project, caller).await?
                            != Some(ProjectRole::Lead)
                    {
                        return Ok(Err(ApiError::forbidden(LEAD_NAMES_REVIEWER)));
                    }
                }
                let sql = format!(
                    "WITH w AS ( \
                       UPDATE work_item SET assignee_member_id = $3, updated_at = now(), \
                              assignee_accepted_at = CASE \
                                WHEN project_id IS NULL THEN NULL \
                                WHEN assignee_member_id = $3 THEN assignee_accepted_at \
                                WHEN $3 = $4 AND $5 THEN now() END \
                        WHERE workspace_id = $1 AND id = $2 \
                       RETURNING * ) \
                     SELECT {ITEM_COLUMNS} FROM w"
                );
                let mut row = sqlx::query_as::<_, ItemRow>(&sql)
                    .bind(workspace_id)
                    .bind(item.0)
                    .bind(new_assignee)
                    .bind(caller)
                    .bind(seen.is_some())
                    .fetch_one(&mut *conn)
                    .await?;
                if let Some(mut standing) = standing.filter(|_| changes) {
                    standing.assignee = new_assignee;
                    follow_new_assignee_in_tx(conn, workspace_id, &standing, caller).await?;
                    // Letting go of its step may have put it back to 예정.
                    let sql = format!(
                        "SELECT {ITEM_COLUMNS} FROM work_item w WHERE w.workspace_id = $1 AND w.id = $2"
                    );
                    row = sqlx::query_as::<_, ItemRow>(&sql)
                        .bind(workspace_id)
                        .bind(item.0)
                        .fetch_one(&mut *conn)
                        .await?;
                }
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "work_item.assignee_changed")
                        .by(caller)
                        .via_token(via_token)
                        .about(new_assignee)
                        .target("work_item", item.0)
                        .with_schema(
                            "momo.work_item.assignee_changed.v1",
                            json!({ "number": item.1, "from": item.5.to_string() }),
                        ),
                )
                .await?;
                if let (Some(pending), Some(home_channel_id)) = (pending_handoff, item.3) {
                    resolve_handoff_and_release_questions_in_tx(
                        conn,
                        workspace_id,
                        pending.id,
                        item.0,
                        item.1,
                        home_channel_id,
                        new_assignee,
                        caller,
                        via_token,
                    )
                    .await?;
                }
                emit_work_item_changed_frame_in_tx(conn, workspace_id, item.0, item.1).await?;
                let flow = flow_view_in_tx(conn, workspace_id, &row).await?;
                Ok(Ok((row, flow)))
            })
        })
        .await,
    )?;
    Ok(Json(WorkItemResponse {
        work_item: dto(row, None, flow.as_ref(), caller),
    }))
}

/// The open step after the assignee changed: an agent's stage is let go of (D8 「담당이 바뀌면 놓여요」), a
/// confirmation that waited for the assignee is returned and opens again for the new one.
async fn follow_new_assignee_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: &Standing,
    caller: Uuid,
) -> Result<(), DbError> {
    let Some(step) = &item.open else {
        return Ok(());
    };
    if step.held {
        return release_in_tx(conn, workspace_id, step.id).await;
    }
    let flow = load_flow_in_tx(conn, workspace_id, item.project).await?;
    if let Some(stage) = flow.iter().find(|s| s.id == step.stage) {
        reopen_if_reviewer_changed_in_tx(conn, workspace_id, item, &flow, stage, caller).await?;
    }
    Ok(())
}

/// Whether `member` may be the item's assignee, or be on it with the others: an active non-guest person
/// of its home channel, or of its project (ADR-0236 D1). The caller holds the item, and the project with it.
pub(crate) async fn may_own_work_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: &ItemRow,
    member: Uuid,
) -> Result<bool, DbError> {
    if let Some(project) = project_of(item) {
        return Ok(project_role_in_tx(conn, workspace_id, project, member)
            .await?
            .is_some());
    }
    match item.3 {
        Some(home_channel_id) => {
            is_eligible_work_item_assignee_in_tx(conn, workspace_id, home_channel_id, member).await
        }
        None => Ok(false),
    }
}

/// A `PATCH` body after its own checks, before any connection.
struct WorkItemEdit {
    title: Option<String>,
    description: Option<Option<String>>,
    open_status: Option<&'static str>,
    due_on: Option<Option<chrono::NaiveDate>>,
    priority: Option<Option<&'static str>>,
    milestone: Option<Option<Uuid>>,
}

/// ADR-0236 D6; 없음 is no value.
const PRIORITIES: [&str; 4] = ["urgent", "high", "normal", "low"];

fn checked_edit(request: UpdateWorkItemRequest) -> Result<WorkItemEdit, ApiError> {
    let open_status = match request.open_status.as_deref() {
        None => None,
        Some("planned") => Some("planned"),
        Some("in_progress") => Some("in_progress"),
        Some(_) => return Err(ApiError::bad_request(BAD_UPDATE)),
    };
    let edit = WorkItemEdit {
        title: request.title.as_deref().map(checked_title).transpose()?,
        description: request
            .description
            .map(|d| d.as_deref().map(checked_description).transpose())
            .transpose()?,
        open_status,
        due_on: request
            .due_date
            .map(|d| d.as_deref().map(checked_due_date).transpose())
            .transpose()?,
        priority: request
            .priority
            .map(|p| {
                p.map(|raw| {
                    PRIORITIES
                        .into_iter()
                        .find(|known| *known == raw)
                        .ok_or_else(|| ApiError::bad_request(BAD_UPDATE))
                })
                .transpose()
            })
            .transpose()?,
        milestone: request
            .milestone_id
            .map(|m| m.as_deref().map(Uuid::parse_str).transpose())
            .transpose()
            .map_err(|_| ApiError::bad_request(BAD_MILESTONE))?,
    };
    if edit.title.is_none()
        && edit.description.is_none()
        && edit.open_status.is_none()
        && edit.due_on.is_none()
        && edit.priority.is_none()
        && edit.milestone.is_none()
    {
        return Err(ApiError::bad_request(BAD_UPDATE));
    }
    Ok(edit)
}

/// `PATCH /v1/workspaces/{ws}/work-items/{number}` (#7264, ADR-0222 증보 H5 · H7).
pub async fn update(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
    body: Result<Json<UpdateWorkItemRequest>, JsonRejection>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    person_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let Json(request) = body.map_err(body_error(BAD_UPDATE))?;
    let edit = checked_edit(request)?;
    let caller = principal.member_id;
    let via_token = principal.token_id;
    let reach = Reach::App {
        projects: state.projects_enabled,
    };
    let row = settle_work_item_db(
        "work_items.update",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let row =
                    match update_in_tx(conn, workspace_id, reach, caller, via_token, number, edit)
                        .await?
                    {
                        Ok(row) => row,
                        Err(refusal) => return Ok(Err(refusal)),
                    };
                let mut handoffs =
                    load_pending_handoffs_for_items_in_tx(conn, workspace_id, &[row.0]).await?;
                let pending = handoffs.remove(&row.0);
                let flow = flow_view_in_tx(conn, workspace_id, &row).await?;
                Ok(Ok((row, pending, flow)))
            })
        })
        .await,
    )?;
    let (row, pending, flow) = row;
    Ok(Json(WorkItemResponse {
        work_item: dto(row, pending, flow.as_ref(), caller),
    }))
}

async fn update_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    reach: Reach<'_>,
    caller: Uuid,
    via_token: Option<Uuid>,
    number: i64,
    edit: WorkItemEdit,
) -> DbRejectable<ItemRow> {
    use momo_db::sqlx::Connection as _;
    let item = match item_for_write_in_tx(conn, workspace_id, reach, caller, number).await? {
        Ok(item) => item,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let project = project_of(&item);
    if project.is_none() && (edit.priority.is_some() || edit.milestone.is_some()) {
        // A channel's item has neither (ADR-0222 증보 H7): the answer the unknown field always got.
        return Ok(Err(ApiError::bad_request(BAD_UPDATE)));
    }
    if project.is_some() && edit.open_status.is_some() {
        return Ok(Err(state_from_stages()));
    }
    // ADR-0222 증보 H5: 예정 ↔ 진행 중 — an active non-guest person who sees the item. H7: title,
    // description and due date — also the assignee, the creator or a workspace admin. The role is
    // read on this request, like close and reassign.
    let role = momo_auth::active_workspace_role(conn, workspace_id, caller).await?;
    let Some(role) = role.filter(|r| *r != momo_auth::WorkspaceRole::Guest) else {
        return Ok(Err(ApiError::forbidden(NOT_ALLOWED_STATUS)));
    };
    let edits_text = edit.title.is_some() || edit.description.is_some();
    if let Some(project) = project {
        // ADR-0236 D13: the due date and the priority are any person's of the project, the words the
        // assignee's, the creator's and a lead's. A workspace admin has no say of their own here.
        if edits_text
            && !(caller == item.5 || caller == item.9)
            && project_role_in_tx(conn, workspace_id, project, caller).await?
                != Some(ProjectRole::Lead)
        {
            return Ok(Err(ApiError::forbidden(NOT_ALLOWED_EDIT_IN_PROJECT)));
        }
    } else if (edits_text || edit.due_on.is_some())
        && !(role.is_admin() || caller == item.5 || caller == item.9)
    {
        return Ok(Err(ApiError::forbidden(NOT_ALLOWED_EDIT)));
    }
    if item.4 != "open" {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work item is already closed",
        )));
    }
    let old_milestone: Option<Uuid> = match (project, edit.milestone) {
        (Some(project), Some(milestone)) => {
            if let Some(milestone) = milestone {
                if !milestone_of_project_in_tx(conn, workspace_id, project, milestone).await? {
                    return Ok(Err(ApiError::bad_request(BAD_MILESTONE)));
                }
            }
            sqlx::query_scalar(
                "SELECT milestone_id FROM work_item WHERE workspace_id = $1 AND id = $2",
            )
            .bind(workspace_id)
            .bind(item.0)
            .fetch_one(&mut *conn)
            .await?
        }
        _ => None,
    };
    let mut changed: Vec<&'static str> = Vec::new();
    if edit.title.as_ref().is_some_and(|t| *t != item.2) {
        changed.push("work_item_title_changed");
    }
    let (description, _, _, _, _, priority, _) = &item.15;
    if edit.description.as_ref().is_some_and(|d| d != description) {
        changed.push("work_item_description_changed");
    }
    match edit.open_status {
        Some(s) if Some(s) != item.13.as_deref() => changed.push(if s == "planned" {
            "work_item_status_planned"
        } else {
            "work_item_status_in_progress"
        }),
        _ => {}
    }
    if edit.due_on.is_some_and(|d| d != item.14) {
        changed.push("work_item_due_date_changed");
    }
    if edit.priority.is_some_and(|p| p != priority.as_deref()) {
        changed.push("work_item_priority_changed");
    }
    if edit.milestone.is_some_and(|m| m != old_milestone) {
        changed.push("work_item_milestone_changed");
    }
    if changed.is_empty() {
        return Ok(Ok(item));
    }
    // ADR-0222 증보 K2-3 · K3: a title a person set no longer follows the message it came from, and a
    // status a person moved is theirs — the server stops following the item. Neither applies to a
    // request that names the value the item already has.
    let sets_title = changed.contains(&"work_item_title_changed");
    let sets_status = changed
        .iter()
        .any(|code| code.starts_with("work_item_status_"));
    // ADR-0236 D8: words someone else rewrote are the assignee's to accept before their tools read them.
    let rewrites =
        caller != item.5 && (sets_title || changed.contains(&"work_item_description_changed"));
    // A savepoint, so a refusal found after the first write (the progress log's durable cap) takes
    // the field change back with it — an `Ok(Err)` otherwise commits.
    let mut sp = conn.begin().await?;
    let sql = format!(
        "WITH w AS ( \
           UPDATE work_item SET title = COALESCE($3, title), \
                  description = CASE WHEN $4::boolean THEN $5::text ELSE description END, \
                  open_status = COALESCE($6::text, open_status), \
                  due_on = CASE WHEN $7::boolean THEN $8::date ELSE due_on END, \
                  priority = CASE WHEN $11::boolean THEN $12::text ELSE priority END, \
                  milestone_id = CASE WHEN $13::boolean THEN $14::uuid ELSE milestone_id END, \
                  assignee_accepted_at = CASE WHEN NOT $15::boolean THEN assignee_accepted_at END, \
                  title_source = CASE WHEN $9::boolean THEN NULL ELSE title_source END, \
                  title_message_id = CASE WHEN $9::boolean THEN NULL ELSE title_message_id END, \
                  title_message_seq = CASE WHEN $9::boolean THEN NULL ELSE title_message_seq END, \
                  status_set_at = CASE WHEN $10::boolean AND created_via = 'run' THEN now() \
                                       ELSE status_set_at END, \
                  updated_at = now() \
            WHERE workspace_id = $1 AND id = $2 \
           RETURNING * ) \
         SELECT {ITEM_COLUMNS} FROM w"
    );
    let row = sqlx::query_as::<_, ItemRow>(&sql)
        .bind(workspace_id)
        .bind(item.0)
        .bind(&edit.title)
        .bind(edit.description.is_some())
        .bind(edit.description.flatten())
        .bind(edit.open_status)
        .bind(edit.due_on.is_some())
        .bind(edit.due_on.flatten())
        .bind(sets_title)
        .bind(sets_status)
        .bind(edit.priority.is_some())
        .bind(edit.priority.flatten())
        .bind(edit.milestone.is_some())
        .bind(edit.milestone.flatten())
        .bind(rewrites)
        .fetch_one(&mut *sp)
        .await?;
    if sets_title && project.is_some() {
        super::project_news::invalidate_title_in_tx(&mut sp, workspace_id, item.0).await?;
    }
    for code in &changed {
        let line = record_work_item_field_change_in_tx(
            &mut sp,
            workspace_id,
            item.0,
            item.1,
            caller,
            code,
        )
        .await?;
        if let Err(refusal) = line {
            sp.rollback().await?;
            return Ok(Err(refusal));
        }
    }
    write_audit(
        &mut sp,
        &AuditEntry::new(workspace_id, "work_item.updated")
            .by(caller)
            .via_token(via_token)
            .target("work_item", item.0)
            .with_schema(
                "momo.work_item.updated.v1",
                json!({ "number": item.1, "changed": changed }),
            ),
    )
    .await?;
    emit_work_item_changed_frame_in_tx(&mut sp, workspace_id, item.0, item.1).await?;
    sp.commit().await?;
    Ok(Ok(row))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ADR-0236 D9: narrowed to a project is in no channel, so the dot of a run in one is not read for it.
    #[test]
    fn a_connection_to_a_project_is_in_no_channel() {
        let project = Uuid::from_u128(7);
        for open in [true, false] {
            let reach = Reach::Project { project, open };
            assert_eq!(reach.channels(), Some(&[][..]));
            assert_eq!(visible_item_sql(reach).contains(&project.to_string()), open);
            assert!(!visible_item_sql(reach).contains("membership ms"));
        }
        assert!(!visible_item_sql(Reach::Connection { channels: None }).contains("project_member"));
    }

    #[test]
    fn a_number_is_a_plain_positive_decimal() {
        assert_eq!(parse_number("1").unwrap(), 1);
        assert_eq!(parse_number("142").unwrap(), 142);
        assert_eq!(parse_number("9223372036854775807").unwrap(), i64::MAX);
        for bad in [
            "",
            "0",
            "01",
            "-1",
            "+1",
            "1.0",
            "1e3",
            " 1",
            "abc",
            "9223372036854775808",
            "99999999999999999999",
        ] {
            assert!(parse_number(bad).is_err(), "{bad:?}");
        }
    }

    /// ADR-0222 데이터 계약 「제어·서식 문자 금지」 (#6101): format characters (Cf) across scripts are
    /// refused; an ordinary emoji is not. U+FE0F (the emoji presentation selector,
    /// a mark, not a format character) stays refused by the shared rule until the decision says
    /// otherwise.
    #[test]
    fn a_title_refuses_every_format_character_and_keeps_an_emoji() {
        assert_eq!(
            checked_title("  디자인 시안 정리  ").unwrap(),
            "디자인 시안 정리"
        );
        assert!(checked_title("🚀 배포 확인").is_ok());
        for bad in [
            "\u{0600}12",
            "a\u{06DD}b",
            "a\u{070F}b",
            "a\u{08E2}b",
            "a\u{110BD}b",
            "a\u{13430}b",
            "a\u{1BCA0}b",
            "a\u{1D173}b",
            "a\u{200D}b",
            "a\u{202E}b",
            "a\u{0007}b",
            "",
        ] {
            assert!(checked_title(bad).is_err(), "{bad:?}");
        }
        assert!(checked_title("\u{26A0}\u{FE0F} 배포 확인").is_err());
    }
}
