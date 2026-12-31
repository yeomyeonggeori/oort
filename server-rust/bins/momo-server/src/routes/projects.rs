//! 프로젝트 — 사람 · 쓸 에이전트 · 단계 · 묶음 (#8123, ADR-0236 WV-2a: D2 ~ D6 · D13).
//!
//! ```text
//! POST   /v1/workspaces/{ws}/projects                                  {name, goal?, template}  → 201 detail
//! GET    /v1/workspaces/{ws}/projects?state=&cursor=&limit=                                     → 200 {projects, nextCursor}
//! GET    /v1/workspaces/{ws}/projects/leaderless                       (workspace admin)        → 200 {projects}
//! GET    /v1/workspaces/{ws}/projects/{project}                                                 → 200 detail
//! PATCH  /v1/workspaces/{ws}/projects/{project}                        {name?, goal?, maxActiveSteps?, paused?, state?}
//! PUT    /v1/workspaces/{ws}/projects/{project}/news-channel           {channelId: UUID | null}
//! POST   /v1/workspaces/{ws}/projects/{project}/lead                   {memberId} (workspace admin) → 204
//! POST   /v1/workspaces/{ws}/projects/{project}/members                {memberId}               → 201 · 200 detail
//! PATCH  /v1/workspaces/{ws}/projects/{project}/members/{member}       {role?, connectionsBlocked?}
//! DELETE /v1/workspaces/{ws}/projects/{project}/members/{member}                                → 204
//! POST   /v1/workspaces/{ws}/projects/{project}/stages                 {name, handler, onDone?, position?} → 201 detail
//! PATCH  /v1/workspaces/{ws}/projects/{project}/stages/{stage}         {name?, handler?, onDone?, position?}
//! DELETE /v1/workspaces/{ws}/projects/{project}/stages/{stage}                                  → 200 detail
//! GET    /v1/workspaces/{ws}/projects/{project}/stages/{stage}/impact                           → 200 {standing, waiting, ahead}
//! POST   /v1/workspaces/{ws}/projects/{project}/milestones             {name, dueDate?}         → 201 detail
//! PATCH  /v1/workspaces/{ws}/projects/{project}/milestones/{milestone} {name?, dueDate?, position?}
//! ```
//!
//! Decisions a reader will look for:
//!
//! * **A person's app session only** ([`person_session`]). No path here is on the agent,
//!   developer-token or signed work-host tables, and every handler refuses anything without the
//!   [`FullPersonSession`] marker first. Then the switch: off, every path is one 404.
//! * **One visibility predicate, one 404.** [`visible_project_sql`]: a current seat of an active,
//!   non-guest person. A workspace admin without a seat gets the bytes an unknown id gets. A
//!   suspended member or a guest keeps the seat and only stops seeing (D3).
//! * **Judged, locked, judged again.** A caller who may not do this is refused by a read that takes
//!   no lock, so an outsider cannot hold a project's row. Then the project row is locked and the
//!   same judgement is made again in a new statement: the seat read before the wait may be stale.
//!   The number of active leads is only ever counted under that lock.
//! * **Lock order** (ADR-0236 「잠금 순서」): member → (agent) → project → project_member. The member being
//!   seated is locked `FOR SHARE` first, so a concurrent departure either waits and then closes the
//!   new seat, or commits first and the seat is refused.
//! * **An archived project is read only, but for getting out of it** (ADR-0236 D1 · D3): a lead still
//!   takes a person out and a person still leaves. Everything else is a 409.
//! * **The leaderless door is separate.** While a project has no active lead, a workspace admin may
//!   read its name and remaining people and make one of them the lead, and nothing else. That read
//!   is never mixed into the ordinary list or detail.
//! * **A seat grants nothing.** No call, channel-read or billing judgement reads these tables (D4).
//!   Seating an agent asks the group-DM question 「can this person call it now」 with no room.
//! * **A departed reviewer is not cleared.** `null` means 「the item's assignee」; a named reviewer who
//!   can no longer answer reads `available: false` and stays named until a lead picks again (D5).
//! * **Changing the flow never makes a confirmation out of a waiting one** (WV-3a, D5). In the same
//!   transaction, before the stage changes, what waits on it ends as returned and those items halt until a
//!   lead says where they stand; for another reviewer the stage opens again for the new person. A stage that
//!   moves takes every stage it passes with it: what waits there is returned too, and the confirmations
//!   already given there no longer count.
//! * **Audit rows carry ids, field names and numbers only** — no project, stage or milestone name.

use std::collections::HashMap;

use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::dev_token::DevTool;
use momo_auth::{project_seat, Principal, WorkspaceRole};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx;
use momo_db::{DbError, PgConnection};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{NewsChannelDto, NewsChannelIdentity, NewsChannelResponse};
use crate::error::ApiError;
use crate::routes::agent_mentions::prove_group_dm_agents_in_tx;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, workspace_scope, DbRejectable,
};
use crate::routes::work_item_flow::{
    forget_choices_in_tx, halt_items_on_stages_in_tx, release_held_by_in_tx, release_stage_in_tx,
    reopen_for_new_reviewer_in_tx, StageChange,
};
use crate::routes::work_item_handoffs::{
    lock_member_for_handoff_serialization_in_tx, settle_work_item_db,
};
use crate::routes::work_items::{
    checked_due_date, checked_text_no_cf, emit_work_item_changed_frame_in_tx, person_session,
};
use crate::AppState;

/// ADR-0236 D3 [추정]: current seats of one project, people and agents together.
pub const MAX_PROJECT_MEMBERS: usize = 50;
/// A bound on one detail answer, not a product limit.
pub const MAX_PROJECT_MILESTONES: usize = 100;
/// A bound on one flow, not a product limit.
pub const MAX_PROJECT_STAGES: usize = 20;
const NAME_MAX_CHARS: usize = 100;
const GOAL_MAX_CHARS: usize = 200;
const STAGE_NAME_MAX_CHARS: usize = 40;
const DEFAULT_PAGE: i64 = 50;
const MAX_PAGE: i64 = 100;

pub(crate) const NOT_FOUND: &str = "project not found";
const MEMBER_NOT_FOUND: &str = "member not found";
const STAGE_NOT_FOUND: &str = "stage not found";
const MILESTONE_NOT_FOUND: &str = "milestone not found";
const LEAD_ONLY: &str = "only a project lead can do this";
const ADMIN_ONLY: &str = "workspace admin required";
const MEMBERS_CREATE: &str = "only workspace members can create projects";
const BAD_NAME: &str = "name must be short text without control or invisible characters";
const BAD_GOAL: &str = "goal must be 1...200 characters without control or invisible characters";
const BAD_HANDLER: &str = "handler must name a current member of this project who can take it";
const BAD_LEAD: &str = "a lead must be an active person in this project";
const PEOPLE_ONLY: &str = "only a person has developer connections";
const BAD_CREATE: &str =
    "body must be {name, goal?, template: development|writing} and nothing else";
const BAD_UPDATE: &str =
    "body must be {name, goal, maxActiveSteps: 1...10, paused, state: archived} and nothing else";
const BAD_MEMBER: &str = "body must be {memberId} and nothing else";
const BAD_MEMBER_UPDATE: &str =
    "body must be {role: lead|member, connectionsBlocked} and nothing else";
const BAD_STAGE: &str =
    "body must be {name, handler, onDone: continue|ask, position} and nothing else";
const BAD_MILESTONE: &str = "body must be {name, dueDate: YYYY-MM-DD, position} and nothing else";
const BAD_LIST: &str = "query must be state=active|archived, cursor and limit";

pub const CODE_PROJECT_ARCHIVED: &str = "project_archived";
pub const CODE_PROJECT_LAST_LEAD: &str = "project_last_lead";
pub const CODE_PROJECT_FULL: &str = "project_full";
pub const CODE_PROJECT_PAUSED: &str = "project_paused";
pub const CODE_PROJECT_LAST_STAGE: &str = "project_last_stage";

/// [`project_seat::STANDING_SQL`]: 「활성 비게스트」, the one text of it.
const STANDING: &str = project_seat::STANDING_SQL;

/// The seat's owner may use developer connections in the project (「쓰지 않기」 is not on, ADR-0236 D4), over
/// the `pm` of [`visible_project_sql`].
pub(crate) const CONNECTIONS_ALLOWED: &str = "pm.connections_blocked_at IS NULL";

/// The visibility predicate every project read and write starts from (ADR-0236 D2). `$1` is the
/// workspace, `$2` the viewer, `p` the project, `pm` the viewer's own current seat.
///
/// The work-item reads ask it too, whole, inside their own predicate (`work_items::visible_item_sql`):
/// who sees a project's work is who sees the project, with no second copy of the rule.
pub(crate) fn visible_project_sql() -> String {
    visible_project_to_sql("$2")
}

/// The same question about another member: whether the one `viewer` names (a parameter or a column of the
/// outer query) sees the project now. `$1` is the workspace.
pub(crate) fn visible_project_to_sql(viewer: &str) -> String {
    project_seat::visible_project_sql(viewer)
}

/// Whether a connection of `owner` narrowed to `project` reaches it now: the owner sees it, and no lead has
/// turned their connections off. It holds for connections made after that too: the seat carries it (D4).
pub(crate) async fn open_to_connections_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project: Uuid,
    owner: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(&format!(
        "SELECT EXISTS (SELECT 1 {} AND {CONNECTIONS_ALLOWED} AND p.id = $3)",
        visible_project_sql()
    ))
    .bind(workspace_id)
    .bind(owner)
    .bind(project)
    .fetch_one(&mut *conn)
    .await?)
}

// ---------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------

/// A field that may be `null` but must be there: a reviewer is never changed by leaving it out.
fn required_nullable<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(d)
}

/// `Some(None)` is an explicit `null` (clear it); an absent field is `None`.
fn present_or_null<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateProjectRequest {
    #[serde(default)]
    pub personal: bool,
    pub name: String,
    #[serde(default)]
    pub goal: Option<String>,
    /// `development` | `writing`.
    pub template: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateProjectRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "present_or_null")]
    pub goal: Option<Option<String>>,
    #[serde(default)]
    pub max_active_steps: Option<i16>,
    #[serde(default)]
    pub paused: Option<bool>,
    /// `archived` only: archiving is one way (D1).
    #[serde(default)]
    pub state: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectListQuery {
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectMemberRequest {
    pub member_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateProjectMemberRequest {
    /// `lead` | `member`.
    #[serde(default)]
    pub role: Option<String>,
    /// 「이 프로젝트에서 쓰지 않기」 (D4), on the person and so on every connection they make later.
    #[serde(default)]
    pub connections_blocked: Option<bool>,
}

/// Who takes a stage (D5). `person` makes it a confirmation stage, the other three an agent stage.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum StageHandlerRequest {
    Agent {
        member_id: String,
    },
    Connection {
        owner_member_id: String,
        tool: String,
    },
    Any {},
    /// `null` is the assignee of each work item.
    Person {
        #[serde(deserialize_with = "required_nullable")]
        member_id: Option<String>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateProjectStageRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub handler: Option<StageHandlerRequest>,
    /// `continue` | `ask`.
    #[serde(default)]
    pub on_done: Option<String>,
    /// 1-based; the others move over.
    #[serde(default)]
    pub position: Option<i16>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateProjectStageRequest {
    pub name: String,
    pub handler: StageHandlerRequest,
    /// `continue` (default) | `ask`.
    #[serde(default)]
    pub on_done: Option<String>,
    /// 1-based; absent = at the end.
    #[serde(default)]
    pub position: Option<i16>,
}

/// What a change of a stage meets (D5): the window says it before a lead changes the flow.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStageImpactResponse {
    /// Open items standing on the stages the change touches, or stopped after one: this stage, and with
    /// `position` every stage it would pass.
    pub standing: i64,
    /// Of those, the ones waiting for a person's confirmation.
    pub waiting: i64,
    /// Of those, the ones the change stops until a lead says where they stand: with `position` for the
    /// move, without it for taking the stage out or turning it into the other kind.
    pub stops: i64,
    /// Open items that have not come this far: they follow the new flow.
    pub ahead: i64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StageImpactQuery {
    /// Where the stage would move, 1-based.
    #[serde(default)]
    pub position: Option<i16>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateProjectMilestoneRequest {
    pub name: String,
    #[serde(default)]
    pub due_date: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateProjectMilestoneRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "present_or_null")]
    pub due_date: Option<Option<String>>,
    /// 1-based; the others move over.
    #[serde(default)]
    pub position: Option<i16>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personal_owner_id: Option<Uuid>,
    pub id: String,
    pub name: String,
    pub goal: Option<String>,
    /// `active` | `archived`.
    pub state: String,
    pub max_active_steps: i16,
    pub paused: bool,
    /// The reader's own role: `lead` | `member`.
    pub my_role: String,
    pub created_by_member_id: String,
    pub created_at_ms: i64,
    pub archived_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMemberDto {
    pub member_id: String,
    /// `human` | `agent`.
    pub kind: String,
    /// `lead` | `member`.
    pub role: String,
    /// `false` while the seat is kept but its member cannot act (suspended, a guest, switched off).
    pub available: bool,
    pub connections_blocked: bool,
    pub added_by_member_id: String,
    pub joined_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStageHandlerDto {
    /// `agent` | `connection` | `any` | `person`.
    pub kind: String,
    /// The agent, or the person who confirms (`null`: the item's assignee).
    pub member_id: Option<String>,
    pub owner_member_id: Option<String>,
    /// What the owner said the connection is for; not a verified fact.
    pub tool: Option<String>,
    /// `false` when the one named here cannot take the stage now. Nobody else is put in their place.
    pub available: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStageDto {
    pub id: String,
    pub position: i16,
    pub name: String,
    pub handler: ProjectStageHandlerDto,
    /// `continue` | `ask`.
    pub on_done: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMilestoneDto {
    pub id: String,
    pub position: i16,
    pub name: String,
    pub due_date: Option<String>,
}

/// Every write that leaves the caller inside answers with this, read in the same transaction.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDetailResponse {
    pub project: ProjectDto,
    pub members: Vec<ProjectMemberDto>,
    pub stages: Vec<ProjectStageDto>,
    pub milestones: Vec<ProjectMilestoneDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub news_channel: Option<NewsChannelDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectListResponse {
    pub projects: Vec<ProjectDto>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaderlessPersonDto {
    pub member_id: String,
    pub available: bool,
}

/// The name and the remaining people, and nothing else about the project (D3).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaderlessProjectDto {
    pub id: String,
    pub name: String,
    pub people: Vec<LeaderlessPersonDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaderlessProjectsResponse {
    pub projects: Vec<LeaderlessProjectDto>,
}

// ---------------------------------------------------------------------------
// The door
// ---------------------------------------------------------------------------

/// Who is asking, after the session, the switch and the workspace path.
#[derive(Clone, Copy)]
struct Caller {
    workspace_id: Uuid,
    member_id: Uuid,
    via_token: Option<Uuid>,
}

fn enter(
    state: &AppState,
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
    workspace: &str,
) -> Result<Caller, ApiError> {
    person_session(principal, full)?;
    if !state.projects_enabled {
        return Err(ApiError::not_found("not found"));
    }
    Ok(Caller {
        workspace_id: workspace_scope(workspace, principal)?,
        member_id: principal.member_id,
        via_token: audit_via_token_id(principal),
    })
}

fn body<T>(body: Result<Json<T>, JsonRejection>, message: &'static str) -> Result<T, ApiError> {
    body.map(|Json(value)| value)
        .map_err(|_| ApiError::bad_request(message))
}

fn checked_name(raw: &str, max: usize) -> Result<String, ApiError> {
    checked_text_no_cf(raw, max, BAD_NAME)
}

fn checked_date(raw: &str) -> Result<chrono::NaiveDate, ApiError> {
    checked_due_date(raw).map_err(|_| ApiError::bad_request(BAD_MILESTONE))
}

fn conflict(code: &'static str, message: &'static str) -> ApiError {
    ApiError::coded(StatusCode::CONFLICT, code, message)
}

fn archived() -> ApiError {
    conflict(CODE_PROJECT_ARCHIVED, "project is archived")
}

fn last_lead() -> ApiError {
    conflict(
        CODE_PROJECT_LAST_LEAD,
        "a project keeps at least one active lead",
    )
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

type ProjectTuple = (
    Uuid,
    String,
    Option<String>,
    String,
    i16,
    bool,
    String,
    Uuid,
    chrono::DateTime<chrono::Utc>,
    Option<chrono::DateTime<chrono::Utc>>,
    Option<Uuid>,
);

const PROJECT_COLUMNS: &str = "p.id, p.name, p.goal, p.state, p.max_active_steps, p.paused, \
    pm.role, p.created_by_member_id, p.created_at, p.archived_at, p.personal_owner_id";

struct ProjectRow {
    personal_owner_id: Option<Uuid>,
    id: Uuid,
    name: String,
    goal: Option<String>,
    state: String,
    max_active_steps: i16,
    paused: bool,
    my_role: String,
    created_by: Uuid,
    created_at: chrono::DateTime<chrono::Utc>,
    archived_at: Option<chrono::DateTime<chrono::Utc>>,
}

impl From<ProjectTuple> for ProjectRow {
    fn from(t: ProjectTuple) -> Self {
        ProjectRow {
            id: t.0,
            name: t.1,
            goal: t.2,
            state: t.3,
            max_active_steps: t.4,
            paused: t.5,
            my_role: t.6,
            created_by: t.7,
            created_at: t.8,
            archived_at: t.9,
            personal_owner_id: t.10,
        }
    }
}

impl ProjectRow {
    fn is_lead(&self) -> bool {
        self.my_role == "lead"
    }

    fn dto(self) -> ProjectDto {
        ProjectDto {
            id: self.id.to_string(),
            name: self.name,
            goal: self.goal,
            state: self.state,
            max_active_steps: self.max_active_steps,
            paused: self.paused,
            my_role: self.my_role,
            created_by_member_id: self.created_by.to_string(),
            created_at_ms: epoch_ms(self.created_at),
            archived_at_ms: self.archived_at.map(epoch_ms),
            personal_owner_id: self.personal_owner_id,
        }
    }
}

async fn visible_project_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: Uuid,
    project_id: Uuid,
) -> Result<Option<ProjectRow>, DbError> {
    let sql = format!(
        "SELECT {PROJECT_COLUMNS} {} AND p.id = $3",
        visible_project_sql()
    );
    Ok(sqlx::query_as::<_, ProjectTuple>(&sql)
        .bind(workspace_id)
        .bind(viewer)
        .bind(project_id)
        .fetch_optional(&mut *conn)
        .await?
        .map(ProjectRow::from))
}

/// One current seat (`left_at IS NULL`), a suspended person's or a guest's included.
pub(crate) struct Seat {
    member_id: Uuid,
    kind: String,
    role: String,
    available: bool,
    connections_blocked: bool,
    added_by: Uuid,
    joined_at: chrono::DateTime<chrono::Utc>,
}

impl Seat {
    fn is_person(&self) -> bool {
        self.kind == "human"
    }

    fn is_active_lead(&self) -> bool {
        self.is_person() && self.available && self.role == "lead"
    }

    fn dto(&self) -> ProjectMemberDto {
        ProjectMemberDto {
            member_id: self.member_id.to_string(),
            kind: self.kind.clone(),
            role: self.role.clone(),
            available: self.available,
            connections_blocked: self.connections_blocked,
            added_by_member_id: self.added_by.to_string(),
            joined_at_ms: epoch_ms(self.joined_at),
        }
    }
}

type SeatTuple = (
    Uuid,
    Uuid,
    String,
    String,
    bool,
    bool,
    Uuid,
    chrono::DateTime<chrono::Utc>,
);

/// The current seats of these projects, people first. Every count of leads, people or seats in this
/// file is made over this one read.
async fn load_seats_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    projects: &[Uuid],
) -> Result<HashMap<Uuid, Vec<Seat>>, DbError> {
    let sql = format!(
        "SELECT s.project_id, s.member_id, m.kind::text, s.role, {STANDING}, \
                s.connections_blocked_at IS NOT NULL, s.added_by_member_id, s.joined_at \
           FROM project_member s \
           JOIN member m ON m.workspace_id = s.workspace_id AND m.id = s.member_id \
           LEFT JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
          WHERE s.workspace_id = $1 AND s.project_id = ANY($2) AND s.left_at IS NULL \
          ORDER BY m.kind::text DESC, s.joined_at, s.member_id"
    );
    let rows = sqlx::query_as::<_, SeatTuple>(&sql)
        .bind(workspace_id)
        .bind(projects)
        .fetch_all(&mut *conn)
        .await?;
    let mut seats: HashMap<Uuid, Vec<Seat>> = HashMap::new();
    for (project, member_id, kind, role, available, connections_blocked, added_by, joined_at) in
        rows
    {
        seats.entry(project).or_default().push(Seat {
            member_id,
            kind,
            role,
            available,
            connections_blocked,
            added_by,
            joined_at,
        });
    }
    Ok(seats)
}

pub(crate) async fn seats_of_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
) -> Result<Vec<Seat>, DbError> {
    Ok(load_seats_in_tx(conn, workspace_id, &[project_id])
        .await?
        .remove(&project_id)
        .unwrap_or_default())
}

/// The stored handler of one stage, in the shape the CHECK allows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Handler {
    Agent(Uuid),
    Connection(Uuid, String),
    Any,
    Person(Option<Uuid>),
}

impl Handler {
    /// Whether the one named here can take the stage now (D4 · D5). Setting and reading ask the same.
    pub(crate) fn available(&self, seats: &[Seat]) -> bool {
        let seat = |id: &Uuid| seats.iter().find(|s| s.member_id == *id && s.available);
        match self {
            Handler::Agent(id) => seat(id).is_some_and(|s| !s.is_person()),
            Handler::Connection(owner, _) => {
                seat(owner).is_some_and(|s| s.is_person() && !s.connections_blocked)
            }
            Handler::Any | Handler::Person(None) => true,
            Handler::Person(Some(id)) => seat(id).is_some_and(Seat::is_person),
        }
    }

    pub(crate) fn dto(&self, seats: &[Seat]) -> ProjectStageHandlerDto {
        let (kind, member, owner, tool) = match self {
            Handler::Agent(id) => ("agent", Some(*id), None, None),
            Handler::Connection(owner, tool) => {
                ("connection", None, Some(*owner), Some(tool.clone()))
            }
            Handler::Any => ("any", None, None, None),
            Handler::Person(id) => ("person", *id, None, None),
        };
        ProjectStageHandlerDto {
            kind: kind.to_string(),
            member_id: member.map(|id| id.to_string()),
            owner_member_id: owner.map(|id| id.to_string()),
            tool,
            available: self.available(seats),
        }
    }

    /// As `project_stage` and `work_item_stage_choice` store it.
    pub(crate) fn columns(&self) -> HandlerColumns<'_> {
        let mut columns = HandlerColumns::default();
        match self {
            Handler::Agent(id) => {
                columns.handler = Some("agent");
                columns.agent = Some(*id);
            }
            Handler::Connection(owner, tool) => {
                columns.handler = Some("connection");
                columns.owner = Some(*owner);
                columns.tool = Some(tool);
            }
            Handler::Any => columns.handler = Some("any"),
            Handler::Person(id) => columns.reviewer = *id,
        }
        columns
    }

    fn is_person(&self) -> bool {
        matches!(self, Handler::Person(_))
    }

    /// Ids and the tool kind only.
    pub(crate) fn audit(&self) -> Value {
        match self {
            Handler::Agent(id) => json!({ "kind": "agent", "member_id": id.to_string() }),
            Handler::Connection(owner, tool) => {
                json!({ "kind": "connection", "owner_member_id": owner.to_string(), "tool": tool })
            }
            Handler::Any => json!({ "kind": "any" }),
            Handler::Person(id) => {
                json!({ "kind": "person", "member_id": id.map(|id| id.to_string()) })
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct HandlerColumns<'a> {
    pub handler: Option<&'static str>,
    pub agent: Option<Uuid>,
    pub owner: Option<Uuid>,
    pub tool: Option<&'a str>,
    pub reviewer: Option<Uuid>,
}

struct StageRow {
    id: Uuid,
    position: i16,
    name: String,
    handler: Handler,
    on_done: String,
}

type StageTuple = (
    Uuid,
    i16,
    String,
    String,
    Option<String>,
    Option<Uuid>,
    Option<Uuid>,
    Option<String>,
    Option<Uuid>,
    String,
);

async fn load_stages_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
) -> Result<Vec<StageRow>, DbError> {
    let rows = sqlx::query_as::<_, StageTuple>(
        "SELECT id, position, name, actor, handler, agent_member_id, connection_owner_member_id, \
                connection_tool, reviewer_member_id, on_done \
           FROM project_stage \
          WHERE workspace_id = $1 AND project_id = $2 AND removed_at IS NULL \
          ORDER BY position",
    )
    .bind(workspace_id)
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.into_iter()
        .map(
            |(id, position, name, actor, handler, agent, owner, tool, reviewer, on_done)| {
                let handler = match (actor.as_str(), handler.as_deref(), agent, owner, tool) {
                    ("person", None, None, None, None) => Handler::Person(reviewer),
                    ("agent", Some("any"), None, None, None) => Handler::Any,
                    ("agent", Some("agent"), Some(agent), None, None) => Handler::Agent(agent),
                    ("agent", Some("connection"), None, Some(owner), Some(tool)) => {
                        Handler::Connection(owner, tool)
                    }
                    // project_stage_handler_ck refuses every other shape.
                    _ => {
                        return Err(sqlx::Error::Decode("unknown project_stage shape".into()).into())
                    }
                };
                Ok(StageRow {
                    id,
                    position,
                    name,
                    handler,
                    on_done,
                })
            },
        )
        .collect()
}

type MilestoneTuple = (Uuid, i16, String, Option<chrono::NaiveDate>);

async fn load_milestones_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
) -> Result<Vec<MilestoneTuple>, DbError> {
    Ok(sqlx::query_as::<_, MilestoneTuple>(
        "SELECT id, position, name, due_on FROM project_milestone \
          WHERE workspace_id = $1 AND project_id = $2 \
          ORDER BY position",
    )
    .bind(workspace_id)
    .bind(project_id)
    .fetch_all(&mut *conn)
    .await?)
}

/// The whole project for a viewer who sees it; the one 404 otherwise.
async fn detail_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: Uuid,
    project_id: Uuid,
) -> DbRejectable<ProjectDetailResponse> {
    let Some(project) = visible_project_in_tx(conn, workspace_id, viewer, project_id).await? else {
        return Ok(Err(ApiError::not_found(NOT_FOUND)));
    };
    let seats = seats_of_in_tx(conn, workspace_id, project_id).await?;
    let stages = load_stages_in_tx(conn, workspace_id, project_id).await?;
    let milestones = load_milestones_in_tx(conn, workspace_id, project_id).await?;
    Ok(Ok(ProjectDetailResponse {
        news_channel: if project.is_lead() {
            Some(news_channel_in_tx(conn, workspace_id, viewer, project_id).await?)
        } else {
            None
        },
        project: project.dto(),
        members: seats.iter().map(Seat::dto).collect(),
        stages: stages
            .into_iter()
            .map(|s| ProjectStageDto {
                id: s.id.to_string(),
                position: s.position,
                handler: s.handler.dto(&seats),
                name: s.name,
                on_done: s.on_done,
            })
            .collect(),
        milestones: milestones
            .into_iter()
            .map(|(id, position, name, due_on)| ProjectMilestoneDto {
                id: id.to_string(),
                position,
                name,
                due_date: due_on.map(|d| d.to_string()),
            })
            .collect(),
    }))
}

// ---------------------------------------------------------------------------
// Judging a write
// ---------------------------------------------------------------------------

/// Taking a person out, the one thing a lead still does to an archived project: fewer people who see it
/// (ADR-0236 D1 · D3). Not visible → 404, not a lead → 403.
fn judge_lead_even_archived(row: Option<ProjectRow>) -> Result<ProjectRow, ApiError> {
    let row = judge_seen(row)?;
    if !row.is_lead() {
        return Err(ApiError::forbidden(LEAD_ONLY));
    }
    Ok(row)
}

/// Visible at all, archived or not: what leaving asks.
fn judge_seen(row: Option<ProjectRow>) -> Result<ProjectRow, ApiError> {
    row.ok_or_else(|| ApiError::not_found(NOT_FOUND))
}

/// Not visible → the 404 before anything else; visible and not a lead → 403; archived → 409.
fn judge_lead(row: Option<ProjectRow>) -> Result<ProjectRow, ApiError> {
    let row = judge_open(row)?;
    if !row.is_lead() {
        return Err(ApiError::forbidden(LEAD_ONLY));
    }
    Ok(row)
}

fn judge_open(row: Option<ProjectRow>) -> Result<ProjectRow, ApiError> {
    let row = judge_seen(row)?;
    if row.state != "active" {
        return Err(archived());
    }
    Ok(row)
}

/// `FOR NO KEY UPDATE`: writers of one project queue here, and a row pointing at the project
/// (`FOR KEY SHARE`) does not.
async fn lock_project_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query("SELECT 1 FROM project WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE")
        .bind(workspace_id)
        .bind(project_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Judge, lock, judge again (module docs). What it returns was read under the lock.
async fn locked_project_in_tx(
    conn: &mut PgConnection,
    caller: Caller,
    project_id: Uuid,
    judge: fn(Option<ProjectRow>) -> Result<ProjectRow, ApiError>,
) -> DbRejectable<ProjectRow> {
    let (ws, me) = (caller.workspace_id, caller.member_id);
    if let Err(refusal) = judge(visible_project_in_tx(conn, ws, me, project_id).await?) {
        return Ok(Err(refusal));
    }
    lock_project_in_tx(conn, ws, project_id).await?;
    // Load-bearing: the caller's seat may have changed while this transaction waited.
    Ok(judge(
        visible_project_in_tx(conn, ws, me, project_id).await?,
    ))
}

// ---------------------------------------------------------------------------
// What a work item asks its project (WV-2b)
// ---------------------------------------------------------------------------

/// The project of a work item about to be written: judged, held `FOR SHARE`, judged again. Archiving,
/// a seat closing and a lead changing all update this row first, so none of them lands between this
/// answer and the commit; two writers of work do not wait for each other here. Taken after `member`
/// and before `work_item` (ADR-0236 「잠금 순서」).
pub(crate) async fn hold_project_for_work_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller: Uuid,
    project_id: Uuid,
) -> DbRejectable<()> {
    hold_project_in_tx(conn, workspace_id, caller, project_id, judge_open).await
}

/// The same for taking the words out of a step, and for nothing else: the one write of a work item that an
/// archived project still allows (ADR-0236 D1 · D8).
pub(crate) async fn hold_project_for_redaction_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller: Uuid,
    project_id: Uuid,
) -> DbRejectable<()> {
    hold_project_in_tx(conn, workspace_id, caller, project_id, judge_seen).await
}

/// The project of a developer connection narrowed to it, as its take and hand-over need it (WV-3b).
pub(crate) struct WorkProject {
    pub id: Uuid,
    pub name: String,
    pub paused: bool,
    pub max_active_steps: i16,
}

/// D8's first condition and 「보관 아님」 of a take and a hand-over: the owner is a person of the project now, no
/// lead has turned their connections off, and it is not archived. The row is held `FOR NO KEY UPDATE`, not
/// `FOR SHARE` as other writers of work hold it: how many steps go on is counted under it, once (「잠금 순서」).
pub(crate) async fn project_for_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner: Uuid,
    project_id: Uuid,
) -> DbRejectable<WorkProject> {
    let judged = judged_for_connection_in_tx(conn, workspace_id, owner, project_id).await?;
    if let Err(refusal) = judged {
        return Ok(Err(refusal));
    }
    lock_project_in_tx(conn, workspace_id, project_id).await?;
    // Load-bearing: the seat, the switch or the state may have changed while this transaction waited.
    let judged = judged_for_connection_in_tx(conn, workspace_id, owner, project_id).await?;
    Ok(judged.map(|row| WorkProject {
        id: row.id,
        name: row.name,
        paused: row.paused,
        max_active_steps: row.max_active_steps,
    }))
}

async fn judged_for_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner: Uuid,
    project_id: Uuid,
) -> DbRejectable<ProjectRow> {
    if !open_to_connections_in_tx(conn, workspace_id, project_id, owner).await? {
        return Ok(Err(ApiError::not_found(NOT_FOUND)));
    }
    Ok(judge_open(
        visible_project_in_tx(conn, workspace_id, owner, project_id).await?,
    ))
}

async fn hold_project_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    caller: Uuid,
    project_id: Uuid,
    judge: fn(Option<ProjectRow>) -> Result<ProjectRow, ApiError>,
) -> DbRejectable<()> {
    if let Err(refusal) =
        judge(visible_project_in_tx(conn, workspace_id, caller, project_id).await?)
    {
        return Ok(Err(refusal));
    }
    sqlx::query("SELECT 1 FROM project WHERE workspace_id = $1 AND id = $2 FOR SHARE")
        .bind(workspace_id)
        .bind(project_id)
        .execute(&mut *conn)
        .await?;
    // Load-bearing: the seat or the state may have changed while this transaction waited.
    Ok(judge(visible_project_in_tx(conn, workspace_id, caller, project_id).await?).map(|_| ()))
}

/// The role `member` holds now as a person who sees the project; `None` for everyone else — an agent
/// with a seat, a guest, a suspended person, someone who left.
pub(crate) async fn project_role_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
    member: Uuid,
) -> Result<Option<ProjectRole>, DbError> {
    Ok(
        visible_project_in_tx(conn, workspace_id, member, project_id)
            .await?
            .map(|row| {
                if row.is_lead() {
                    ProjectRole::Lead
                } else {
                    ProjectRole::Member
                }
            }),
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProjectRole {
    Lead,
    Member,
}

/// Everyone who sees the project now: the audience of its realtime frames (ADR-0236 D10).
pub(crate) async fn project_people_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
) -> Result<Vec<Uuid>, DbError> {
    Ok(seats_of_in_tx(conn, workspace_id, project_id)
        .await?
        .iter()
        .filter(|seat| seat.is_person() && seat.available)
        .map(|seat| seat.member_id)
        .collect())
}

async fn audit_in_tx(
    conn: &mut PgConnection,
    caller: Caller,
    project_id: Uuid,
    action: &str,
    about: Option<Uuid>,
    detail: Value,
) -> Result<(), DbError> {
    write_audit(
        conn,
        &AuditEntry::new(caller.workspace_id, action)
            .by(caller.member_id)
            .about_optional(about)
            .via_token(caller.via_token)
            .target("project", project_id)
            .with_schema(&format!("momo.{action}.v1"), detail),
    )
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

/// D5 「본(개발 · 글)」: names and which one a person confirms. Every agent stage starts as 「비는 쪽」,
/// and the confirmation as the item's assignee.
fn template(name: &str) -> Option<[(&'static str, bool); 5]> {
    match name {
        "development" => Some([
            ("정하기", false),
            ("만들기", false),
            ("검토", false),
            ("확인", true),
            ("출시", false),
        ]),
        "writing" => Some([
            ("고르기", false),
            ("쓰기", false),
            ("다듬기", false),
            ("확인", true),
            ("보내기", false),
        ]),
        _ => None,
    }
}

/// `POST /v1/workspaces/{ws}/projects` → 201. Any active non-guest person; the maker leads it (D3).
pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    request: Result<Json<CreateProjectRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<ProjectDetailResponse>), ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let request = body(request, BAD_CREATE)?;
    if request.personal && !state.project_panes_enabled {
        return Err(ApiError::not_found("not found"));
    }
    let name = checked_name(&request.name, NAME_MAX_CHARS)?;
    let goal = request
        .goal
        .as_deref()
        .map(|raw| checked_text_no_cf(raw, GOAL_MAX_CHARS, BAD_GOAL))
        .transpose()?;
    let stages = template(&request.template).ok_or_else(|| ApiError::bad_request(BAD_CREATE))?;
    let detail = settle_work_item_db(
        "projects.create",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, me) = (caller.workspace_id, caller.member_id);
                lock_member_for_handoff_serialization_in_tx(conn, ws, me).await?;
                match momo_auth::active_workspace_role(conn, ws, me).await? {
                    Some(WorkspaceRole::Owner | WorkspaceRole::Admin | WorkspaceRole::Member) => {}
                    Some(WorkspaceRole::Guest) | None => {
                        return Ok(Err(ApiError::forbidden(MEMBERS_CREATE)))
                    }
                }
                let project_id: Uuid = sqlx::query_scalar(
                    "INSERT INTO project (workspace_id, name, goal, created_by_member_id, personal_owner_id) \
                     VALUES ($1, $2, $3, $4, $5) RETURNING id",
                )
                .bind(ws)
                .bind(&name)
                .bind(&goal)
                .bind(me)
                .bind(request.personal.then_some(me))
                .fetch_one(&mut *conn)
                .await?;
                sqlx::query(
                    "INSERT INTO project_member \
                       (workspace_id, project_id, member_id, role, added_by_member_id) \
                     VALUES ($1, $2, $3, 'lead', $3)",
                )
                .bind(ws)
                .bind(project_id)
                .bind(me)
                .execute(&mut *conn)
                .await?;
                for (index, (stage, person)) in stages.into_iter().enumerate() {
                    sqlx::query(
                        "INSERT INTO project_stage \
                           (workspace_id, project_id, position, name, actor, handler) \
                         VALUES ($1, $2, $3, $4, \
                                 CASE WHEN $5 THEN 'person' ELSE 'agent' END, \
                                 CASE WHEN $5 THEN NULL ELSE 'any' END)",
                    )
                    .bind(ws)
                    .bind(project_id)
                    .bind(index as i16 + 1)
                    .bind(stage)
                    .bind(person)
                    .execute(&mut *conn)
                    .await?;
                }
                audit_in_tx(
                    conn,
                    caller,
                    project_id,
                    "project.created",
                    None,
                    json!({ "template": request.template }),
                )
                .await?;
                detail_in_tx(conn, ws, me, project_id).await
            })
        })
        .await,
    )?;
    Ok((StatusCode::CREATED, Json(detail)))
}

/// `GET /v1/workspaces/{ws}/projects` — the caller's own projects, newest first.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    query: Result<Query<ProjectListQuery>, QueryRejection>,
) -> Result<Json<ProjectListResponse>, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let bad = || ApiError::bad_request(BAD_LIST);
    let Query(query) = query.map_err(|_| bad())?;
    let wanted = match query.state.as_deref() {
        None | Some("active") => "active",
        Some("archived") => "archived",
        Some(_) => return Err(bad()),
    };
    let cursor = query
        .cursor
        .as_deref()
        .map(Uuid::parse_str)
        .transpose()
        .map_err(|_| bad())?;
    let limit = match query.limit.as_deref() {
        None => DEFAULT_PAGE,
        Some(raw) => raw
            .parse::<i64>()
            .ok()
            .filter(|n| (1..=MAX_PAGE).contains(n))
            .ok_or_else(bad)?,
    };
    let mut rows = settle_work_item_db(
        "projects.list",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let sql = format!(
                    "SELECT {PROJECT_COLUMNS} {} \
                       AND p.state = $3 AND ($4::uuid IS NULL OR p.id < $4) \
                     ORDER BY p.id DESC LIMIT $5",
                    visible_project_sql()
                );
                let rows = sqlx::query_as::<_, ProjectTuple>(&sql)
                    .bind(caller.workspace_id)
                    .bind(caller.member_id)
                    .bind(wanted)
                    .bind(cursor)
                    .bind(limit + 1)
                    .fetch_all(&mut *conn)
                    .await?;
                Ok(Ok(rows))
            })
        })
        .await,
    )?;
    let more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let next_cursor = more
        .then(|| rows.last().map(|row| row.0.to_string()))
        .flatten();
    Ok(Json(ProjectListResponse {
        projects: rows
            .into_iter()
            .map(|row| ProjectRow::from(row).dto())
            .collect(),
        next_cursor,
    }))
}

/// `GET /v1/workspaces/{ws}/projects/{project}`.
pub async fn get_one(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project)): Path<(String, String)>,
) -> Result<Json<ProjectDetailResponse>, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    settle_work_item_db(
        "projects.get",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                detail_in_tx(conn, caller.workspace_id, caller.member_id, project_id).await
            })
        })
        .await,
    )
    .map(Json)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewsChannelRequest {
    #[serde(deserialize_with = "required_nullable")]
    channel_id: Option<String>,
}

async fn news_channel_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    viewer: Uuid,
    project: Uuid,
) -> Result<NewsChannelDto, DbError> {
    let link: Option<(Uuid, bool)> = sqlx::query_as(&format!(
        "SELECT pc.channel_id, NOT ({}) FROM project_channel pc \
          WHERE pc.workspace_id = $1 AND pc.project_id = $2 AND pc.unlinked_at IS NULL",
        super::project_news::can_publish_sql()
    ))
    .bind(ws)
    .bind(project)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((channel_id, stopped)) = link else {
        return Ok(NewsChannelDto {
            linked: false,
            stopped: false,
            channel: None,
        });
    };
    Ok(NewsChannelDto {
        linked: true,
        stopped,
        channel: visible_news_channel_in_tx(conn, ws, viewer, channel_id).await?,
    })
}

async fn visible_news_channel_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    viewer: Uuid,
    channel_id: Uuid,
) -> Result<Option<NewsChannelIdentity>, DbError> {
    let row: Option<(String, String)> = sqlx::query_as(&format!(
        "SELECT c.name, c.kind::text FROM channel c \
         JOIN membership ms ON ms.workspace_id = c.workspace_id AND ms.channel_id = c.id \
          WHERE c.workspace_id = $1 AND c.id = $2 AND ms.member_id = $3 AND ms.left_at IS NULL \
            AND {}",
        super::project_news::ELIGIBLE_CHANNEL
    ))
    .bind(ws)
    .bind(channel_id)
    .bind(viewer)
    .fetch_optional(conn)
    .await?;
    Ok(row.map(|(name, kind)| NewsChannelIdentity {
        channel_id,
        name,
        kind,
    }))
}

/// PUT …/projects/{project}/news-channel. The project row serializes all changes of destination.
pub async fn set_news_channel(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project)): Path<(String, String)>,
    request: Result<Json<NewsChannelRequest>, JsonRejection>,
) -> Result<Json<NewsChannelResponse>, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let ws = caller.workspace_id;
    let project = path_uuid(&project, "invalid project id")?;
    let target = body(
        request,
        "body must be {channelId: UUID or null} and nothing else",
    )?
    .channel_id
    .as_deref()
    .map(|id| path_uuid(id, "invalid channel id"))
    .transpose()?;
    settle_work_item_db(
        "projects.news_channel",
        agent_tenant_tx(&state.pool, ws, move |conn| {
            Box::pin(async move {
                if let Err(refusal) = locked_project_in_tx(conn, caller, project, judge_lead).await? {
                    return Ok(Err(refusal));
                }
                if let Some(channel) = target {
                    if visible_news_channel_in_tx(conn, ws, caller.member_id, channel).await?.is_none() {
                        return Ok(Err(ApiError::not_found("channel not found")));
                    }
                }
                let old: Option<Uuid> = sqlx::query_scalar(
                    "SELECT channel_id FROM project_channel \
                      WHERE workspace_id = $1 AND project_id = $2 AND unlinked_at IS NULL",
                ).bind(ws).bind(project).fetch_optional(&mut *conn).await?;
                let changed = if old != target {
                    if old.is_some() {
                        super::project_news::invalidate_link_in_tx(conn, ws, project).await?;
                        sqlx::query(
                            "UPDATE project_channel SET unlinked_at = clock_timestamp(), is_workplace = false \
                              WHERE workspace_id = $1 AND project_id = $2 AND unlinked_at IS NULL",
                        )
                        .bind(ws).bind(project).execute(&mut *conn).await?;
                    }
                    if let Some(channel) = target {
                        sqlx::query(
                            "INSERT INTO project_channel (workspace_id, project_id, channel_id, linked_by_member_id, linked_at) \
                             VALUES ($1, $2, $3, $4, clock_timestamp()) \
                             ON CONFLICT (workspace_id, project_id, channel_id) DO UPDATE SET \
                                linked_by_member_id = EXCLUDED.linked_by_member_id, unlinked_at = NULL, \
                                linked_at = GREATEST(EXCLUDED.linked_at, project_channel.linked_at + interval '1 microsecond')",
                        )
                        .bind(ws).bind(project).bind(channel).bind(caller.member_id)
                        .execute(&mut *conn).await?;
                    }
                    true
                } else if let Some(channel) = target {
                    // Keep linked_at: existing cards belong to this same link.
                    sqlx::query(&format!(
                        "UPDATE project_channel pc SET linked_by_member_id = $4 \
                          WHERE pc.workspace_id = $1 AND pc.project_id = $2 AND pc.channel_id = $3 \
                            AND pc.unlinked_at IS NULL AND pc.linked_by_member_id <> $4 AND NOT ({})",
                        super::project_news::linker_eligible_sql()
                    )).bind(ws).bind(project).bind(channel).bind(caller.member_id)
                      .execute(&mut *conn).await?.rows_affected() == 1
                } else {
                    false
                };
                if changed {
                    audit_in_tx(conn, caller, project, "project.news_channel_changed", None,
                        json!({"previous_channel_id": old, "channel_id": target})).await?;
                }
                let news_channel = news_channel_in_tx(conn, ws, caller.member_id, project).await?;
                Ok(Ok(NewsChannelResponse { news_channel }))
            })
        }).await,
    ).map(Json)
}

/// `PATCH /v1/workspaces/{ws}/projects/{project}` — a lead; archiving is one way (D1).
pub async fn update(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project)): Path<(String, String)>,
    request: Result<Json<UpdateProjectRequest>, JsonRejection>,
) -> Result<Json<ProjectDetailResponse>, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    let request = body(request, BAD_UPDATE)?;
    let bad = || ApiError::bad_request(BAD_UPDATE);
    let name = request
        .name
        .as_deref()
        .map(|raw| checked_name(raw, NAME_MAX_CHARS))
        .transpose()?;
    let goal = request
        .goal
        .map(|goal| {
            goal.as_deref()
                .map(|raw| checked_text_no_cf(raw, GOAL_MAX_CHARS, BAD_GOAL))
                .transpose()
        })
        .transpose()?;
    let archive = match request.state.as_deref() {
        None => false,
        Some("archived") => true,
        Some(_) => return Err(bad()),
    };
    let (max_active_steps, paused) = (request.max_active_steps, request.paused);
    if max_active_steps.is_some_and(|n| !(1..=10).contains(&n))
        || (name.is_none()
            && goal.is_none()
            && max_active_steps.is_none()
            && paused.is_none()
            && !archive)
    {
        return Err(bad());
    }
    settle_work_item_db(
        "projects.update",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let row = match locked_project_in_tx(conn, caller, project_id, judge_lead).await? {
                    Ok(row) => row,
                    Err(refusal) => return Ok(Err(refusal)),
                };
                let mut fields = Vec::new();
                if name.as_ref().is_some_and(|n| *n != row.name) {
                    fields.push("name");
                }
                if goal.as_ref().is_some_and(|g| *g != row.goal) {
                    fields.push("goal");
                }
                if max_active_steps.is_some_and(|n| n != row.max_active_steps) {
                    fields.push("max_active_steps");
                }
                if paused.is_some_and(|p| p != row.paused) {
                    fields.push("paused");
                }
                if !fields.is_empty() || archive {
                    sqlx::query(
                        "UPDATE project SET name = COALESCE($3, name), \
                                goal = CASE WHEN $4 THEN $5 ELSE goal END, \
                                max_active_steps = COALESCE($6, max_active_steps), \
                                paused = COALESCE($7, paused), \
                                state = CASE WHEN $8 THEN 'archived' ELSE state END, \
                                archived_at = CASE WHEN $8 THEN now() END, \
                                archived_by_member_id = CASE WHEN $8 THEN $9::uuid END, \
                                updated_at = now() \
                          WHERE workspace_id = $1 AND id = $2",
                    )
                    .bind(caller.workspace_id)
                    .bind(project_id)
                    .bind(&name)
                    .bind(goal.is_some())
                    .bind(goal.flatten())
                    .bind(max_active_steps)
                    .bind(paused)
                    .bind(archive)
                    .bind(caller.member_id)
                    .execute(&mut *conn)
                    .await?;
                }
                if !fields.is_empty() {
                    audit_in_tx(
                        conn,
                        caller,
                        project_id,
                        "project.updated",
                        None,
                        json!({
                            "fields": fields,
                            "max_active_steps": max_active_steps.unwrap_or(row.max_active_steps),
                            "paused": paused.unwrap_or(row.paused),
                        }),
                    )
                    .await?;
                }
                if archive {
                    super::project_news::invalidate_link_in_tx(
                        conn,
                        caller.workspace_id,
                        project_id,
                    )
                    .await?;
                    audit_in_tx(
                        conn,
                        caller,
                        project_id,
                        "project.archived",
                        None,
                        json!({}),
                    )
                    .await?;
                }
                detail_in_tx(conn, caller.workspace_id, caller.member_id, project_id).await
            })
        })
        .await,
    )
    .map(Json)
}

// ---------------------------------------------------------------------------
// People and agents
// ---------------------------------------------------------------------------

/// Whether `target` may be given a seat by `caller`: a member the caller's roster shows, active and
/// not a guest; an agent only if the caller can call it now (D4). Every `false` is told apart by
/// nobody.
async fn may_seat_in_tx(
    conn: &mut PgConnection,
    state: &AppState,
    workspace_id: Uuid,
    caller: Uuid,
    target: Uuid,
) -> Result<bool, DbError> {
    let shown = momo_messaging::members_visible_to_viewer_in_tx(
        &mut *conn,
        workspace_id,
        caller,
        &[target],
    )
    .await?;
    if !shown.contains(&target) {
        return Ok(false);
    }
    let sql = format!(
        "SELECT m.kind::text FROM member m \
           JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
          WHERE m.workspace_id = $1 AND m.id = $2 AND {STANDING}"
    );
    let kind: Option<String> = sqlx::query_scalar(&sql)
        .bind(workspace_id)
        .bind(target)
        .fetch_optional(&mut *conn)
        .await?;
    match kind.as_deref() {
        Some("human") => Ok(true),
        Some("agent") => {
            Ok(
                prove_group_dm_agents_in_tx(conn, state, workspace_id, caller, &[target])
                    .await?
                    .is_some(),
            )
        }
        _ => Ok(false),
    }
}

/// `POST …/projects/{project}/members` → 201, or 200 when the seat was already there.
pub async fn add_member(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project)): Path<(String, String)>,
    request: Result<Json<ProjectMemberRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<ProjectDetailResponse>), ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    let target = path_uuid(&body(request, BAD_MEMBER)?.member_id, BAD_MEMBER)?;
    let state_tx = state.clone();
    let (added, detail) = settle_work_item_db(
        "projects.add_member",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, me) = (caller.workspace_id, caller.member_id);
                // Refused before a lock is taken; judged again under the project's lock below.
                match judge_lead(visible_project_in_tx(conn, ws, me, project_id).await?) {
                    Err(refusal) => return Ok(Err(refusal)),
                    Ok(project) if project.personal_owner_id.is_some() => {
                        return Ok(Err(ApiError::forbidden("personal project")))
                    }
                    Ok(_) => {}
                }
                // member → agent → project: the target's own rows come before the project's.
                lock_member_for_handoff_serialization_in_tx(conn, ws, target).await?;
                if !may_seat_in_tx(conn, &state_tx, ws, me, target).await? {
                    return Ok(Err(ApiError::not_found(MEMBER_NOT_FOUND)));
                }
                if let Err(refusal) =
                    locked_project_in_tx(conn, caller, project_id, judge_lead).await?
                {
                    return Ok(Err(refusal));
                }
                let seats = seats_of_in_tx(conn, ws, project_id).await?;
                let added = !seats.iter().any(|s| s.member_id == target);
                if added {
                    if seats.len() >= MAX_PROJECT_MEMBERS {
                        return Ok(Err(conflict(CODE_PROJECT_FULL, "project is full")));
                    }
                    // A returning member takes the same row back as a plain member. Their
                    // connections_blocked_* stay as they were (D4). A person who is put in has it in
                    // their inbox until they open it (증보 가3), each time: the lead who puts them in
                    // has a seat already, so it is never themselves.
                    sqlx::query(
                        "INSERT INTO project_member \
                           (workspace_id, project_id, member_id, added_by_member_id, entry_unseen) \
                         VALUES ($1, $2, $3, $4, work_item_member_is_human($1, $3)) \
                         ON CONFLICT (workspace_id, project_id, member_id) DO UPDATE \
                           SET left_at = NULL, role = 'member', joined_at = now(), \
                               added_by_member_id = EXCLUDED.added_by_member_id, \
                               entry_unseen = EXCLUDED.entry_unseen",
                    )
                    .bind(ws)
                    .bind(project_id)
                    .bind(target)
                    .bind(me)
                    .execute(&mut *conn)
                    .await?;
                    audit_in_tx(
                        conn,
                        caller,
                        project_id,
                        "project.member_added",
                        Some(target),
                        json!({}),
                    )
                    .await?;
                }
                Ok(detail_in_tx(conn, ws, me, project_id)
                    .await?
                    .map(|detail| (added, detail)))
            })
        })
        .await,
    )?;
    let status = if added {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(detail)))
}

/// `PATCH …/projects/{project}/members/{member}` — the role, and 「이 프로젝트에서 쓰지 않기」.
pub async fn update_member(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project, member)): Path<(String, String, String)>,
    request: Result<Json<UpdateProjectMemberRequest>, JsonRejection>,
) -> Result<Json<ProjectDetailResponse>, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    let target = path_uuid(&member, "invalid member id")?;
    let request = body(request, BAD_MEMBER_UPDATE)?;
    let role = match request.role.as_deref() {
        None => None,
        Some("lead") => Some("lead"),
        Some("member") => Some("member"),
        Some(_) => return Err(ApiError::bad_request(BAD_MEMBER_UPDATE)),
    };
    let blocked = request.connections_blocked;
    if role.is_none() && blocked.is_none() {
        return Err(ApiError::bad_request(BAD_MEMBER_UPDATE));
    }
    settle_work_item_db(
        "projects.update_member",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, me) = (caller.workspace_id, caller.member_id);
                if let Err(refusal) =
                    locked_project_in_tx(conn, caller, project_id, judge_lead).await?
                {
                    return Ok(Err(refusal));
                }
                let seats = seats_of_in_tx(conn, ws, project_id).await?;
                let Some(seat) = seats.iter().find(|s| s.member_id == target) else {
                    return Ok(Err(ApiError::not_found(MEMBER_NOT_FOUND)));
                };
                // ---- refusals first, both halves of the body ----
                let role = role.filter(|role| *role != seat.role);
                let blocked = blocked.filter(|blocked| *blocked != seat.connections_blocked);
                if role == Some("lead") && !(seat.is_person() && seat.available) {
                    return Ok(Err(ApiError::bad_request(BAD_LEAD)));
                }
                if role == Some("member") && !another_active_lead(&seats, target) {
                    return Ok(Err(last_lead()));
                }
                if blocked == Some(true) && !seat.is_person() {
                    return Ok(Err(ApiError::bad_request(PEOPLE_ONLY)));
                }
                if let Some(role) = role {
                    sqlx::query(
                        "UPDATE project_member SET role = $4 \
                          WHERE workspace_id = $1 AND project_id = $2 AND member_id = $3 \
                            AND left_at IS NULL",
                    )
                    .bind(ws)
                    .bind(project_id)
                    .bind(target)
                    .bind(role)
                    .execute(&mut *conn)
                    .await?;
                    audit_in_tx(
                        conn,
                        caller,
                        project_id,
                        "project.member_role_changed",
                        Some(target),
                        json!({ "from": seat.role, "to": role }),
                    )
                    .await?;
                }
                if let Some(blocked) = blocked {
                    sqlx::query(
                        "UPDATE project_member \
                            SET connections_blocked_at = CASE WHEN $4 THEN now() END, \
                                connections_blocked_by_member_id = CASE WHEN $4 THEN $5::uuid END \
                          WHERE workspace_id = $1 AND project_id = $2 AND member_id = $3",
                    )
                    .bind(ws)
                    .bind(project_id)
                    .bind(target)
                    .bind(blocked)
                    .bind(me)
                    .execute(&mut *conn)
                    .await?;
                    // What their tools hold here is let go of (D4); the stage waits for another.
                    if blocked {
                        let released = release_held_by_in_tx(conn, ws, project_id, target).await?;
                        announce_items_in_tx(conn, ws, released.iter()).await?;
                    }
                    audit_in_tx(
                        conn,
                        caller,
                        project_id,
                        "project.member_connections_changed",
                        Some(target),
                        json!({ "blocked": blocked }),
                    )
                    .await?;
                }
                detail_in_tx(conn, ws, me, project_id).await
            })
        })
        .await,
    )
    .map(Json)
}

/// D3: a suspended lead or one turned guest does not count.
fn another_active_lead(seats: &[Seat], but: Uuid) -> bool {
    seats
        .iter()
        .any(|s| s.member_id != but && s.is_active_lead())
}

/// `DELETE …/projects/{project}/members/{member}` → 204. A lead removes anyone; a person may leave. Both
/// still work on an archived project, for people only: an agent's seat reads nothing, so nothing is
/// gained by taking it out, and nobody can be put back (ADR-0236 D3).
pub async fn remove_member(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project, member)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    let target = path_uuid(&member, "invalid member id")?;
    settle_work_item_db(
        "projects.remove_member",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, me) = (caller.workspace_id, caller.member_id);
                let judge = if target == me {
                    judge_seen
                } else {
                    judge_lead_even_archived
                };
                let row = match locked_project_in_tx(conn, caller, project_id, judge).await? {
                    Ok(row) => row,
                    Err(refusal) => return Ok(Err(refusal)),
                };
                let seats = seats_of_in_tx(conn, ws, project_id).await?;
                let Some(seat) = seats.iter().find(|s| s.member_id == target) else {
                    return Ok(Err(ApiError::not_found(MEMBER_NOT_FOUND)));
                };
                if row.state != "active" && !seat.is_person() {
                    return Ok(Err(archived()));
                }
                if seat.role == "lead" && !another_active_lead(&seats, target) {
                    return Ok(Err(last_lead()));
                }
                sqlx::query(
                    "UPDATE project_member SET left_at = now(), role = 'member' \
                      WHERE workspace_id = $1 AND project_id = $2 AND member_id = $3 \
                        AND left_at IS NULL",
                )
                .bind(ws)
                .bind(project_id)
                .bind(target)
                .execute(&mut *conn)
                .await?;
                // What their tools hold here is let go of (D8), in an archived project too.
                let released = release_held_by_in_tx(conn, ws, project_id, target).await?;
                announce_items_in_tx(conn, ws, released.iter()).await?;
                audit_in_tx(
                    conn,
                    caller,
                    project_id,
                    "project.member_left",
                    Some(target),
                    json!({ "reason": if target == me { "left" } else { "removed" } }),
                )
                .await?;
                Ok(Ok(()))
            })
        })
        .await,
    )?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Projects without an active lead (D3) — the workspace admin's one exception
// ---------------------------------------------------------------------------

async fn is_workspace_admin_in_tx(
    conn: &mut PgConnection,
    caller: Caller,
) -> Result<bool, DbError> {
    Ok(
        momo_auth::active_workspace_role(conn, caller.workspace_id, caller.member_id)
            .await?
            .is_some_and(|role| role.is_admin()),
    )
}

/// The projects (all, or this one) with no active lead: id, name, current people. An archived one is here
/// too, so that somebody can still take people out of it (ADR-0236 D3) — but only while a person holds a
/// seat: with nobody left there is no one to put in charge, and an admin does not step into an archived
/// project, so its name is not told.
async fn leaderless_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    only: Option<Uuid>,
) -> Result<Vec<(Uuid, String, Vec<Seat>)>, DbError> {
    let sql = format!(
        "SELECT p.id, p.name FROM project p \
          WHERE p.workspace_id = $1 AND p.personal_owner_id IS NULL AND ($2::uuid IS NULL OR p.id = $2) \
            AND (p.state = 'active' OR EXISTS ( \
              SELECT 1 FROM project_member k \
                JOIN member h ON h.workspace_id = k.workspace_id AND h.id = k.member_id \
               WHERE k.workspace_id = p.workspace_id AND k.project_id = p.id \
                 AND k.left_at IS NULL AND h.kind = 'human')) \
            AND NOT EXISTS ( \
              SELECT 1 FROM project_member s \
                JOIN member m ON m.workspace_id = s.workspace_id AND m.id = s.member_id \
                JOIN workspace_membership wm \
                  ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
               WHERE s.workspace_id = p.workspace_id AND s.project_id = p.id \
                 AND s.left_at IS NULL AND s.role = 'lead' AND m.kind = 'human' AND {STANDING}) \
          ORDER BY p.id DESC"
    );
    let rows: Vec<(Uuid, String)> = sqlx::query_as(&sql)
        .bind(workspace_id)
        .bind(only)
        .fetch_all(&mut *conn)
        .await?;
    let ids: Vec<Uuid> = rows.iter().map(|(id, _)| *id).collect();
    let mut seats = load_seats_in_tx(conn, workspace_id, &ids).await?;
    Ok(rows
        .into_iter()
        .map(|(id, name)| {
            let mut people = seats.remove(&id).unwrap_or_default();
            people.retain(Seat::is_person);
            (id, name, people)
        })
        .collect())
}

/// `GET /v1/workspaces/{ws}/projects/leaderless` — workspace admins only.
pub async fn list_leaderless(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<LeaderlessProjectsResponse>, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let rows = settle_work_item_db(
        "projects.list_leaderless",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                if !is_workspace_admin_in_tx(conn, caller).await? {
                    return Ok(Err(ApiError::forbidden(ADMIN_ONLY)));
                }
                Ok(Ok(leaderless_in_tx(conn, caller.workspace_id, None).await?))
            })
        })
        .await,
    )?;
    Ok(Json(LeaderlessProjectsResponse {
        projects: rows
            .into_iter()
            .map(|(id, name, people)| LeaderlessProjectDto {
                id: id.to_string(),
                name,
                people: people
                    .iter()
                    .map(|s| LeaderlessPersonDto {
                        member_id: s.member_id.to_string(),
                        available: s.available,
                    })
                    .collect(),
            })
            .collect(),
    }))
}

/// Who a workspace admin may put in charge of a project with no active lead.
#[derive(Debug, PartialEq, Eq)]
enum Restore {
    /// One of the remaining active people.
    Remaining,
    /// Nobody holds a seat any more, not even a suspended person or a guest: the admin steps in. Never an
    /// archived project (`leaderless_in_tx` leaves it out).
    TakeOver,
    Refused,
}

fn judge_restore(people: &[Seat], admin: Uuid, target: Uuid) -> Restore {
    if target != admin {
        return match people.iter().any(|s| s.member_id == target && s.available) {
            true => Restore::Remaining,
            false => Restore::Refused,
        };
    }
    if people.is_empty() {
        return Restore::TakeOver;
    }
    // Themselves only as the one active person left.
    let mut active = people.iter().filter(|s| s.available);
    match (active.next(), active.next()) {
        (Some(only), None) if only.member_id == admin => Restore::Remaining,
        _ => Restore::Refused,
    }
}

/// `POST …/projects/{project}/lead` → 204. A project with an active lead, an archived one with nobody left
/// and an unknown id are one 404, so this door says nothing about a project that runs.
pub async fn restore_lead(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project)): Path<(String, String)>,
    request: Result<Json<ProjectMemberRequest>, JsonRejection>,
) -> Result<StatusCode, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    let target = path_uuid(&body(request, BAD_MEMBER)?.member_id, BAD_MEMBER)?;
    settle_work_item_db(
        "projects.restore_lead",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, me) = (caller.workspace_id, caller.member_id);
                if !is_workspace_admin_in_tx(conn, caller).await? {
                    return Ok(Err(ApiError::forbidden(ADMIN_ONLY)));
                }
                if leaderless_in_tx(conn, ws, Some(project_id))
                    .await?
                    .is_empty()
                {
                    return Ok(Err(ApiError::not_found(NOT_FOUND)));
                }
                lock_member_for_handoff_serialization_in_tx(conn, ws, target).await?;
                lock_project_in_tx(conn, ws, project_id).await?;
                // Again under the locks: the caller's role, and that nobody leads it yet.
                if !is_workspace_admin_in_tx(conn, caller).await? {
                    return Ok(Err(ApiError::forbidden(ADMIN_ONLY)));
                }
                let Some((_, _, people)) =
                    leaderless_in_tx(conn, ws, Some(project_id)).await?.pop()
                else {
                    return Ok(Err(ApiError::not_found(NOT_FOUND)));
                };
                let action = match judge_restore(&people, me, target) {
                    Restore::Remaining => "project.lead_restored",
                    Restore::TakeOver => "project.taken_over",
                    Restore::Refused => return Ok(Err(ApiError::forbidden(BAD_LEAD))),
                };
                // Stepping in is not being put in: only what already waited in a seat still held stays.
                sqlx::query(
                    "INSERT INTO project_member \
                       (workspace_id, project_id, member_id, role, added_by_member_id) \
                     VALUES ($1, $2, $3, 'lead', $4) \
                     ON CONFLICT (workspace_id, project_id, member_id) DO UPDATE \
                       SET role = 'lead', left_at = NULL, \
                           entry_unseen = project_member.entry_unseen \
                                          AND project_member.left_at IS NULL",
                )
                .bind(ws)
                .bind(project_id)
                .bind(target)
                .bind(me)
                .execute(&mut *conn)
                .await?;
                audit_in_tx(conn, caller, project_id, action, Some(target), json!({})).await?;
                Ok(Ok(()))
            })
        })
        .await,
    )?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Stages and milestones
// ---------------------------------------------------------------------------

pub(crate) fn checked_handler(request: StageHandlerRequest) -> Result<Handler, ApiError> {
    let id = |raw: &str| path_uuid(raw, BAD_STAGE);
    Ok(match request {
        StageHandlerRequest::Agent { member_id } => Handler::Agent(id(&member_id)?),
        StageHandlerRequest::Connection {
            owner_member_id,
            tool,
        } => {
            let tool =
                DevTool::from_db_label(&tool).ok_or_else(|| ApiError::bad_request(BAD_STAGE))?;
            Handler::Connection(id(&owner_member_id)?, tool.as_db_label().to_string())
        }
        StageHandlerRequest::Any {} => Handler::Any,
        StageHandlerRequest::Person { member_id } => {
            Handler::Person(member_id.as_deref().map(id).transpose()?)
        }
    })
}

/// `PATCH …/projects/{project}/stages/{stage}` — the name, who takes it, 「끝나면」 and its place. A lead only:
/// a member who could name themselves the reviewer would confirm their own work (D5 · D7). What stands on
/// the stage is settled in this transaction, before the stage changes (D5 「흐름을 고칠 때」).
pub async fn update_stage(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project, stage)): Path<(String, String, String)>,
    request: Result<Json<UpdateProjectStageRequest>, JsonRejection>,
) -> Result<Json<ProjectDetailResponse>, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    let stage_id = path_uuid(&stage, "invalid stage id")?;
    let request = body(request, BAD_STAGE)?;
    let edit = StageEdit {
        name: request
            .name
            .as_deref()
            .map(|raw| checked_name(raw, STAGE_NAME_MAX_CHARS))
            .transpose()?,
        handler: request.handler.map(checked_handler).transpose()?,
        on_done: checked_on_done(request.on_done.as_deref())?,
        position: request.position,
    };
    if edit.name.is_none()
        && edit.handler.is_none()
        && edit.on_done.is_none()
        && edit.position.is_none()
    {
        return Err(ApiError::bad_request(BAD_STAGE));
    }
    settle_work_item_db(
        "projects.update_stage",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(
                async move { update_stage_in_tx(conn, caller, project_id, stage_id, edit).await },
            )
        })
        .await,
    )
    .map(Json)
}

struct StageEdit {
    name: Option<String>,
    handler: Option<Handler>,
    on_done: Option<&'static str>,
    position: Option<i16>,
}

fn checked_on_done(raw: Option<&str>) -> Result<Option<&'static str>, ApiError> {
    match raw {
        None => Ok(None),
        Some("continue") => Ok(Some("continue")),
        Some("ask") => Ok(Some("ask")),
        Some(_) => Err(ApiError::bad_request(BAD_STAGE)),
    }
}

async fn update_stage_in_tx(
    conn: &mut PgConnection,
    caller: Caller,
    project_id: Uuid,
    stage_id: Uuid,
    edit: StageEdit,
) -> DbRejectable<ProjectDetailResponse> {
    let (ws, me) = (caller.workspace_id, caller.member_id);
    if let Err(refusal) = locked_project_in_tx(conn, caller, project_id, judge_lead).await? {
        return Ok(Err(refusal));
    }
    let stages = load_stages_in_tx(conn, ws, project_id).await?;
    let count = stages.len();
    let Some(old) = stages.iter().find(|s| s.id == stage_id) else {
        return Ok(Err(ApiError::not_found(STAGE_NOT_FOUND)));
    };
    if edit.position.is_some_and(|p| p < 1 || p as usize > count) {
        return Ok(Err(ApiError::bad_request(BAD_STAGE)));
    }
    let handler = edit.handler.filter(|h| *h != old.handler);
    if let Some(handler) = &handler {
        let seats = seats_of_in_tx(conn, ws, project_id).await?;
        if !handler.available(&seats) {
            return Ok(Err(ApiError::bad_request(BAD_HANDLER)));
        }
    }
    let to = edit.position.unwrap_or(old.position);
    let mut fields = Vec::new();
    if edit.name.as_ref().is_some_and(|n| *n != old.name) {
        fields.push("name");
    }
    if handler.is_some() {
        fields.push("handler");
    }
    if edit.on_done.is_some_and(|d| d != old.on_done) {
        fields.push("on_done");
    }
    if to != old.position {
        fields.push("position");
    }
    if fields.is_empty() {
        return detail_in_tx(conn, ws, me, project_id).await;
    }
    let next = handler.as_ref().unwrap_or(&old.handler);

    // ---- what stands here, before the stage changes ----
    let changes_hands = next.is_person() != old.handler.is_person();
    // Every stage it passes changes places with it. The database gives each of them a new `place_rev`, so
    // the confirmations given there count no more, on open and on finished items (migration 323).
    let passed = old.position.min(to)..=old.position.max(to);
    let changes: Vec<(Uuid, StageChange)> = stages
        .iter()
        .filter_map(|s| match s.id == stage_id {
            true if changes_hands => Some((s.id, StageChange::Gone)),
            _ if to != old.position && passed.contains(&s.position) => {
                Some((s.id, StageChange::Moved))
            }
            _ => None,
        })
        .collect();
    let halted = halt_items_on_stages_in_tx(conn, ws, project_id, &changes, me).await?;
    if changes_hands {
        forget_choices_in_tx(conn, ws, stage_id).await?;
    }

    let columns = next.columns();
    // One statement, so the deferrable unique position is checked once, at its end.
    sqlx::query(
        "UPDATE project_stage SET \
                name = CASE WHEN id = $3 THEN COALESCE($4, name) ELSE name END, \
                on_done = CASE WHEN id = $3 THEN COALESCE($5, on_done) ELSE on_done END, \
                actor = CASE WHEN id <> $3 THEN actor WHEN $6 THEN 'person' ELSE 'agent' END, \
                handler = CASE WHEN id = $3 THEN $7 ELSE handler END, \
                agent_member_id = CASE WHEN id = $3 THEN $8 ELSE agent_member_id END, \
                connection_owner_member_id = \
                  CASE WHEN id = $3 THEN $9 ELSE connection_owner_member_id END, \
                connection_tool = CASE WHEN id = $3 THEN $10 ELSE connection_tool END, \
                reviewer_member_id = CASE WHEN id = $3 THEN $11 ELSE reviewer_member_id END, \
                position = CASE WHEN id = $3 THEN $13 \
                                WHEN $13 < $12 THEN position + 1 \
                                ELSE position - 1 END, \
                updated_at = now() \
          WHERE workspace_id = $1 AND project_id = $2 AND removed_at IS NULL \
            AND position BETWEEN LEAST($12, $13) AND GREATEST($12, $13)",
    )
    .bind(ws)
    .bind(project_id)
    .bind(stage_id)
    .bind(&edit.name)
    .bind(edit.on_done)
    .bind(next.is_person())
    .bind(columns.handler)
    .bind(columns.agent)
    .bind(columns.owner)
    .bind(columns.tool)
    .bind(columns.reviewer)
    .bind(old.position)
    .bind(to)
    .execute(&mut *conn)
    .await?;

    // ---- and after it ----
    let reopened = if handler.is_some() && next.is_person() && !changes_hands {
        reopen_for_new_reviewer_in_tx(conn, ws, project_id, stage_id, me).await?
    } else {
        Vec::new()
    };
    let released = if handler.is_some() && !next.is_person() && !changes_hands {
        release_stage_in_tx(conn, ws, stage_id).await?
    } else {
        Vec::new()
    };
    audit_in_tx(
        conn,
        caller,
        project_id,
        "project.stage_updated",
        None,
        json!({
            "stage_id": stage_id.to_string(),
            "position": old.position,
            "position_to": to,
            "fields": fields,
            "handler_from": old.handler.audit(),
            "handler_to": next.audit(),
            "halted": halted.len(),
            "reopened": reopened.len(),
        }),
    )
    .await?;
    let touched = halted.iter().chain(&reopened).chain(&released);
    announce_items_in_tx(conn, ws, touched).await?;
    detail_in_tx(conn, ws, me, project_id).await
}

/// The items a change of the flow touched, each to its people (D10).
pub(crate) async fn announce_items_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    items: impl Iterator<Item = &Uuid>,
) -> Result<(), DbError> {
    let ids: Vec<Uuid> = items.copied().collect();
    if ids.is_empty() {
        return Ok(());
    }
    let numbers: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT id, number FROM work_item WHERE workspace_id = $1 AND id = ANY($2) ORDER BY number",
    )
    .bind(workspace_id)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    for (id, number) in numbers {
        emit_work_item_changed_frame_in_tx(conn, workspace_id, id, number).await?;
    }
    Ok(())
}

/// `POST …/projects/{project}/stages` → 201. An item already past the place of a new person stage meets it
/// before it goes any further (D6).
pub async fn create_stage(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project)): Path<(String, String)>,
    request: Result<Json<CreateProjectStageRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<ProjectDetailResponse>), ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    let request = body(request, BAD_STAGE)?;
    let name = checked_name(&request.name, STAGE_NAME_MAX_CHARS)?;
    let handler = checked_handler(request.handler)?;
    let on_done = checked_on_done(request.on_done.as_deref())?.unwrap_or("continue");
    let position = request.position;
    let detail = settle_work_item_db(
        "projects.create_stage",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, me) = (caller.workspace_id, caller.member_id);
                if let Err(refusal) =
                    locked_project_in_tx(conn, caller, project_id, judge_lead).await?
                {
                    return Ok(Err(refusal));
                }
                let count = load_stages_in_tx(conn, ws, project_id).await?.len();
                if count >= MAX_PROJECT_STAGES {
                    return Ok(Err(conflict(CODE_PROJECT_FULL, "too many stages")));
                }
                let at = position.unwrap_or(count as i16 + 1);
                if at < 1 || at as usize > count + 1 {
                    return Ok(Err(ApiError::bad_request(BAD_STAGE)));
                }
                let seats = seats_of_in_tx(conn, ws, project_id).await?;
                if !handler.available(&seats) {
                    return Ok(Err(ApiError::bad_request(BAD_HANDLER)));
                }
                sqlx::query(
                    "UPDATE project_stage SET position = position + 1, updated_at = now() \
                      WHERE workspace_id = $1 AND project_id = $2 AND removed_at IS NULL \
                        AND position >= $3",
                )
                .bind(ws)
                .bind(project_id)
                .bind(at)
                .execute(&mut *conn)
                .await?;
                let columns = handler.columns();
                let id: Uuid = sqlx::query_scalar(
                    "INSERT INTO project_stage \
                       (workspace_id, project_id, position, name, actor, handler, agent_member_id, \
                        connection_owner_member_id, connection_tool, reviewer_member_id, on_done) \
                     VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN 'person' ELSE 'agent' END, \
                             $6, $7, $8, $9, $10, $11) RETURNING id",
                )
                .bind(ws)
                .bind(project_id)
                .bind(at)
                .bind(&name)
                .bind(handler.is_person())
                .bind(columns.handler)
                .bind(columns.agent)
                .bind(columns.owner)
                .bind(columns.tool)
                .bind(columns.reviewer)
                .bind(on_done)
                .fetch_one(&mut *conn)
                .await?;
                audit_in_tx(
                    conn,
                    caller,
                    project_id,
                    "project.stage_added",
                    None,
                    json!({
                        "stage_id": id.to_string(),
                        "position": at,
                        "handler": handler.audit(),
                    }),
                )
                .await?;
                detail_in_tx(conn, ws, me, project_id).await
            })
        })
        .await,
    )?;
    Ok((StatusCode::CREATED, Json(detail)))
}

/// `DELETE …/projects/{project}/stages/{stage}` → the flow without it. Its steps stay in every item's history.
pub async fn remove_stage(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project, stage)): Path<(String, String, String)>,
) -> Result<Json<ProjectDetailResponse>, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    let stage_id = path_uuid(&stage, "invalid stage id")?;
    settle_work_item_db(
        "projects.remove_stage",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, me) = (caller.workspace_id, caller.member_id);
                if let Err(refusal) =
                    locked_project_in_tx(conn, caller, project_id, judge_lead).await?
                {
                    return Ok(Err(refusal));
                }
                let stages = load_stages_in_tx(conn, ws, project_id).await?;
                let count = stages.len();
                let Some(old) = stages.into_iter().find(|s| s.id == stage_id) else {
                    return Ok(Err(ApiError::not_found(STAGE_NOT_FOUND)));
                };
                if count == 1 {
                    return Ok(Err(conflict(
                        CODE_PROJECT_LAST_STAGE,
                        "a project keeps at least one stage",
                    )));
                }
                let gone = [(stage_id, StageChange::Gone)];
                let halted = halt_items_on_stages_in_tx(conn, ws, project_id, &gone, me).await?;
                forget_choices_in_tx(conn, ws, stage_id).await?;
                sqlx::query(
                    "UPDATE project_stage \
                        SET position = CASE WHEN id = $3 THEN NULL ELSE position - 1 END, \
                            removed_at = CASE WHEN id = $3 THEN now() END, updated_at = now() \
                      WHERE workspace_id = $1 AND project_id = $2 AND removed_at IS NULL \
                        AND position >= $4",
                )
                .bind(ws)
                .bind(project_id)
                .bind(stage_id)
                .bind(old.position)
                .execute(&mut *conn)
                .await?;
                audit_in_tx(
                    conn,
                    caller,
                    project_id,
                    "project.stage_removed",
                    None,
                    json!({
                        "stage_id": stage_id.to_string(),
                        "position": old.position,
                        "handler": old.handler.audit(),
                        "halted": halted.len(),
                    }),
                )
                .await?;
                announce_items_in_tx(conn, ws, halted.iter()).await?;
                detail_in_tx(conn, ws, me, project_id).await
            })
        })
        .await,
    )
    .map(Json)
}

/// `GET …/projects/{project}/stages/{stage}/impact`: how many items a change of this stage meets. Counts of
/// the project's own items, for any person in it; never by person.
pub async fn stage_impact(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project, stage)): Path<(String, String, String)>,
    query: Result<Query<StageImpactQuery>, QueryRejection>,
) -> Result<Json<ProjectStageImpactResponse>, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    let stage_id = path_uuid(&stage, "invalid stage id")?;
    let Query(StageImpactQuery { position }) =
        query.map_err(|_| ApiError::bad_request("invalid query"))?;
    settle_work_item_db(
        "projects.stage_impact",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, me) = (caller.workspace_id, caller.member_id);
                if let Err(refusal) =
                    judge_seen(visible_project_in_tx(conn, ws, me, project_id).await?)
                {
                    return Ok(Err(refusal));
                }
                let stages = load_stages_in_tx(conn, ws, project_id).await?;
                let Some(stage) = stages.iter().find(|s| s.id == stage_id) else {
                    return Ok(Err(ApiError::not_found(STAGE_NOT_FOUND)));
                };
                if position.is_some_and(|p| p < 1 || p as usize > stages.len()) {
                    return Ok(Err(ApiError::bad_request(BAD_STAGE)));
                }
                let to = position.unwrap_or(stage.position);
                // What `halt_items_on_stages_in_tx` stops, asked without changing anything.
                let (standing, waiting, asking, ahead): (i64, i64, i64, i64) = sqlx::query_as(
                    "SELECT count(*) FILTER (WHERE g.position BETWEEN $3 AND $4), \
                            count(*) FILTER (WHERE g.position BETWEEN $3 AND $4 AND s.actor = 'person'), \
                            count(*) FILTER (WHERE g.position BETWEEN $3 AND $4 AND w.halt = 'ask'), \
                            count(*) FILTER (WHERE g.position < $3) \
                       FROM work_item w \
                       JOIN project_stage g ON g.workspace_id = w.workspace_id AND g.id = w.stage_id \
                       LEFT JOIN work_item_step s \
                         ON s.workspace_id = w.workspace_id AND s.work_item_id = w.id \
                        AND s.ended_at IS NULL \
                      WHERE w.workspace_id = $1 AND w.project_id = $2 AND w.state = 'open' \
                        AND w.accepted_at IS NOT NULL",
                )
                .bind(ws)
                .bind(project_id)
                .bind(stage.position.min(to))
                .bind(stage.position.max(to))
                .fetch_one(&mut *conn)
                .await?;
                let stops = match position {
                    None => standing,
                    Some(to) if to == stage.position => 0,
                    Some(_) => waiting + asking,
                };
                Ok(Ok(ProjectStageImpactResponse {
                    standing,
                    waiting,
                    stops,
                    ahead,
                }))
            })
        })
        .await,
    )
    .map(Json)
}

/// `POST …/projects/{project}/milestones` → 201, at the end.
pub async fn create_milestone(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project)): Path<(String, String)>,
    request: Result<Json<CreateProjectMilestoneRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<ProjectDetailResponse>), ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    let request = body(request, BAD_MILESTONE)?;
    let name = checked_name(&request.name, NAME_MAX_CHARS)?;
    let due_on = request.due_date.as_deref().map(checked_date).transpose()?;
    let detail = settle_work_item_db(
        "projects.create_milestone",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, me) = (caller.workspace_id, caller.member_id);
                if let Err(refusal) =
                    locked_project_in_tx(conn, caller, project_id, judge_lead).await?
                {
                    return Ok(Err(refusal));
                }
                let position = load_milestones_in_tx(conn, ws, project_id).await?.len() + 1;
                if position > MAX_PROJECT_MILESTONES {
                    return Ok(Err(conflict(CODE_PROJECT_FULL, "too many milestones")));
                }
                let id: Uuid = sqlx::query_scalar(
                    "INSERT INTO project_milestone \
                       (workspace_id, project_id, position, name, due_on, created_by_member_id) \
                     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
                )
                .bind(ws)
                .bind(project_id)
                .bind(position as i16)
                .bind(&name)
                .bind(due_on)
                .bind(me)
                .fetch_one(&mut *conn)
                .await?;
                audit_in_tx(
                    conn,
                    caller,
                    project_id,
                    "project.milestone_created",
                    None,
                    json!({ "milestone_id": id.to_string() }),
                )
                .await?;
                detail_in_tx(conn, ws, me, project_id).await
            })
        })
        .await,
    )?;
    Ok((StatusCode::CREATED, Json(detail)))
}

/// `PATCH …/projects/{project}/milestones/{milestone}`.
pub async fn update_milestone(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, project, milestone)): Path<(String, String, String)>,
    request: Result<Json<UpdateProjectMilestoneRequest>, JsonRejection>,
) -> Result<Json<ProjectDetailResponse>, ApiError> {
    let caller = enter(&state, &principal, full, &workspace)?;
    let project_id = path_uuid(&project, "invalid project id")?;
    let milestone_id = path_uuid(&milestone, "invalid milestone id")?;
    let request = body(request, BAD_MILESTONE)?;
    let name = request
        .name
        .as_deref()
        .map(|raw| checked_name(raw, NAME_MAX_CHARS))
        .transpose()?;
    let due_on = request
        .due_date
        .map(|due| due.as_deref().map(checked_date).transpose())
        .transpose()?;
    let position = request.position;
    if name.is_none() && due_on.is_none() && position.is_none() {
        return Err(ApiError::bad_request(BAD_MILESTONE));
    }
    settle_work_item_db(
        "projects.update_milestone",
        agent_tenant_tx(&state.pool, caller.workspace_id, move |conn| {
            Box::pin(async move {
                let (ws, me) = (caller.workspace_id, caller.member_id);
                if let Err(refusal) =
                    locked_project_in_tx(conn, caller, project_id, judge_lead).await?
                {
                    return Ok(Err(refusal));
                }
                let milestones = load_milestones_in_tx(conn, ws, project_id).await?;
                let Some(old) = milestones.iter().find(|m| m.0 == milestone_id) else {
                    return Ok(Err(ApiError::not_found(MILESTONE_NOT_FOUND)));
                };
                if position.is_some_and(|p| p < 1 || p as usize > milestones.len()) {
                    return Ok(Err(ApiError::bad_request(BAD_MILESTONE)));
                }
                let mut fields = Vec::new();
                if name.as_ref().is_some_and(|n| *n != old.2) {
                    fields.push("name");
                }
                if due_on.is_some_and(|d| d != old.3) {
                    fields.push("due_on");
                }
                let to = position.unwrap_or(old.1);
                if to != old.1 {
                    fields.push("position");
                }
                if fields.is_empty() {
                    return detail_in_tx(conn, ws, me, project_id).await;
                }
                // One statement, so the deferrable unique position is checked once, at its end.
                sqlx::query(
                    "UPDATE project_milestone \
                        SET name = CASE WHEN id = $3 THEN COALESCE($4, name) ELSE name END, \
                            due_on = CASE WHEN id = $3 AND $5 THEN $6 ELSE due_on END, \
                            position = CASE WHEN id = $3 THEN $8 \
                                            WHEN $8 < $7 THEN position + 1 \
                                            ELSE position - 1 END, \
                            updated_at = now() \
                      WHERE workspace_id = $1 AND project_id = $2 \
                        AND position BETWEEN LEAST($7, $8) AND GREATEST($7, $8)",
                )
                .bind(ws)
                .bind(project_id)
                .bind(milestone_id)
                .bind(&name)
                .bind(due_on.is_some())
                .bind(due_on.flatten())
                .bind(old.1)
                .bind(to)
                .execute(&mut *conn)
                .await?;
                audit_in_tx(
                    conn,
                    caller,
                    project_id,
                    "project.milestone_updated",
                    None,
                    json!({ "milestone_id": milestone_id.to_string(), "fields": fields }),
                )
                .await?;
                detail_in_tx(conn, ws, me, project_id).await
            })
        })
        .await,
    )
    .map(Json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seat(id: u128, role: &str, available: bool) -> Seat {
        Seat {
            member_id: Uuid::from_u128(id),
            kind: "human".into(),
            role: role.into(),
            available,
            connections_blocked: false,
            added_by: Uuid::from_u128(1),
            joined_at: chrono::Utc::now(),
        }
    }

    /// D3, every shape of 「who may the admin put in charge」.
    #[test]
    fn an_admin_restores_a_remaining_person_and_themselves_only_as_the_last_one() {
        let (admin, a, b) = (Uuid::from_u128(9), Uuid::from_u128(1), Uuid::from_u128(2));
        let gone = [seat(1, "lead", false)];
        assert_eq!(judge_restore(&[], admin, admin), Restore::TakeOver);
        assert_eq!(judge_restore(&[], admin, a), Restore::Refused);
        assert_eq!(judge_restore(&gone, admin, admin), Restore::Refused);
        assert_eq!(judge_restore(&gone, admin, a), Restore::Refused);
        let mixed = [seat(1, "lead", false), seat(2, "member", true)];
        assert_eq!(judge_restore(&mixed, admin, b), Restore::Remaining);
        assert_eq!(judge_restore(&mixed, admin, admin), Restore::Refused);
        let with_admin = [seat(9, "member", true), seat(2, "member", true)];
        assert_eq!(judge_restore(&with_admin, admin, admin), Restore::Refused);
        assert_eq!(judge_restore(&with_admin, admin, b), Restore::Remaining);
        let only_admin = [seat(1, "lead", false), seat(9, "member", true)];
        assert_eq!(judge_restore(&only_admin, admin, admin), Restore::Remaining);
    }

    #[test]
    fn a_handler_body_is_closed_and_a_reviewer_is_never_left_out() {
        let ok = |raw: &str| serde_json::from_str::<UpdateProjectStageRequest>(raw).is_ok();
        assert!(ok(r#"{"handler":{"kind":"any"}}"#));
        assert!(ok(r#"{"handler":{"kind":"agent","memberId":"x"}}"#));
        assert!(ok(r#"{"handler":{"kind":"person","memberId":null}}"#));
        assert!(!ok(r#"{"handler":{"kind":"person"}}"#));
        assert!(!ok(r#"{"handler":{"kind":"any","memberId":"x"}}"#));
        assert!(!ok(
            r#"{"handler":{"kind":"agent","memberId":"x","tool":"cli"}}"#
        ));
        assert!(!ok(r#"{"reviewerMemberId":"x"}"#));
    }

    #[test]
    fn both_templates_have_exactly_one_confirmation_stage() {
        for name in ["development", "writing"] {
            let stages = template(name).expect("known template");
            assert_eq!(stages.iter().filter(|(_, person)| *person).count(), 1);
        }
        assert!(template("other").is_none());
    }
}
