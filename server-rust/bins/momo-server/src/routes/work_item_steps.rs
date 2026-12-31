//! 단계 줄 · 확인 · 앞 업무 · 제안 · 쪽지 가리기 (#8191, ADR-0236 WV-3a: D5 ~ D8 · D13).
//!
//! ```text
//! GET    /v1/workspaces/{ws}/work-items/{number}/steps?before=                                        → 200 {steps, …}
//! POST   /v1/workspaces/{ws}/work-items/{number}/confirm    {stepId, decision, reason?, toStageId?, note?} → 200 {workItem}
//! POST   /v1/workspaces/{ws}/work-items/{number}/next                                                  → 200 {workItem}
//! POST   /v1/workspaces/{ws}/work-items/{number}/move       {stageId | done: true, reason?}            → 200 {workItem}
//! PUT    /v1/workspaces/{ws}/work-items/{number}/stages/{stage}   {handler: … | null}                  → 200 {workItem}
//! PUT    /v1/workspaces/{ws}/work-items/{number}/needs/{other}                                         → 200 {workItem}
//! DELETE /v1/workspaces/{ws}/work-items/{number}/needs/{other}                                         → 200 {workItem}
//! POST   /v1/workspaces/{ws}/work-items/{number}/assignee/accept   {textVersion}                       → 200 {workItem}
//! POST   /v1/workspaces/{ws}/work-items/{number}/steps/{step}/redact                                   → 200 {step}
//! POST   /v1/workspaces/{ws}/work-items/{number}/steps/{step}/release                                  → 200 {workItem}
//! POST   /v1/workspaces/{ws}/work-items/accept              {items: [{number, textVersion}]}           → 200 {workItems}
//! ```
//!
//! Decisions a reader will look for:
//!
//! * **A person's app session only** ([`person_session`]) on every path. None is on the agent,
//!   developer-token or signed work-host tables: the same person's connection cannot confirm (D7).
//! * **Only the reviewer frozen on the step confirms, returns or skips it.** Not the lead, not the
//!   assignee, not a workspace admin. `stepId` is required, so a late press on a step that ended is a 409 and
//!   never lands on the next one.
//! * **Moving is not a way around it.** Only the assignee or a lead moves an item; one that waits for a
//!   confirmation only if they are its reviewer too. Moving forward past a person stage is skipping it:
//!   every such stage must be the caller's own.
//! * **Who may do what is D13.** Naming a reviewer is a lead's; the rest of an item's stages, its needs and
//!   accepting a proposal any person's of the project; 「다음으로」 and accepting an assignment the assignee's.
//! * **A step's times are its own person's**: the owner of the connection that held it, or its reviewer.
//!   Everyone else gets the order and the words (D8 「시각」). What an agent wrote is always marked as its report.
//! * **Accepting names the words that were read.** `textVersion` is of the title and description the answer
//!   carried; words rewritten since are a 409 and nothing is accepted.
//! * **An archived project keeps one write: taking words out** ([`redact`], D1). Every other path here goes
//!   through [`item_for_write_in_tx`] and is a 409.
//! * **Audit rows carry ids, stage ids and numbers** — no reason, note, title or session name.

use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::{self, Connection as _, Row as _};
use momo_db::{DbError, PgConnection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{WorkItemDto, WorkItemResponse};
use crate::error::ApiError;
use crate::routes::projects::{
    checked_handler, hold_project_for_work_in_tx, project_role_in_tx, seats_of_in_tx, Handler,
    ProjectRole, ProjectStageHandlerDto, StageHandlerRequest,
};
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, workspace_scope, DbRejectable,
};
use crate::routes::work_item_flow::{
    end_step_in_tx, first_goal, first_unconfirmed, go_on_in_tx, load_flow_in_tx,
    load_standing_in_tx, release_in_tx, reopen_if_reviewer_changed_in_tx, reviewer_in_tx,
    stand_in_tx, EndedBy, FlowStage, Goal, Place, Standing, Words, HALT_ASK, HALT_FLOW, HANDED_ON,
    MOVED, RETURNED, SKIPPED,
};
use crate::routes::work_item_handoffs::settle_work_item_db;
use crate::routes::work_item_links::parse_link_url;
use crate::routes::work_items::{
    answer_in_tx, checked_text_no_cf, checked_text_with_breaks, emit_work_item_changed_frame_in_tx,
    item_for_redaction_in_tx, item_for_write_in_tx, parse_number, person_session, project_of,
    text_changed, text_version, visible_item_in_tx, ItemRow, Reach, NOT_FOUND,
};
use crate::AppState;

const REVIEWER_ONLY: &str = "only the person who confirms this stage can do this";
const ASSIGNEE_ONLY: &str = "only the assignee can do this";
const LEAD_ONLY: &str = "only a project lead can do this";
const STEER_ONLY: &str = "only the assignee or a project lead can do this";
const REDACT_ONLY: &str = "only its writer, the assignee or a project lead can do this";
const STAGE_NOT_FOUND: &str = "stage not found";
const STEP_NOT_FOUND: &str = "step not found";
const BAD_CONFIRM: &str =
    "body must be {stepId, decision: pass|return|skip, reason?, toStageId?, note?} and nothing else";
const BAD_REASON: &str =
    "a return needs a reason of 1...200 characters without control or invisible characters";
const BAD_NOTE: &str =
    "a note field is 1...1000 characters without control or invisible characters except line breaks";
const BAD_RESULTS: &str =
    "an address in the results must be an https link on github.com (pull, issue, commit, branch, release) or linear.app (issue)";
const BAD_RETURN: &str = "toStageId must be an agent stage before this one";
const BAD_MOVE: &str = "body must be {stageId or done: true, reason?} and nothing else";
const BAD_HANDLER_BODY: &str = "body must be {handler} and nothing else";
const BAD_HANDLER: &str = "handler must name someone in this project who can take this stage";
const BAD_ACCEPT: &str =
    "body must be {items: 1...50 of {number, textVersion}, each once, of one project}";
const BAD_ACCEPT_ONE: &str = "body must be {textVersion} and nothing else";
const MAX_ACCEPT: usize = 50;
const STEPS_PAGE: i64 = 100;
const REASON_MAX_CHARS: usize = 200;
const NOTE_MAX_CHARS: usize = 1000;

/// 409s of a project's item that is not where the caller thinks it is.
pub const CODE_NO_STAGES: &str = "work_item_has_no_stages";
pub const CODE_STEP_CLOSED: &str = "work_item_step_closed";
pub const CODE_NOT_WAITING: &str = "work_item_not_waiting";
pub const CODE_PROPOSAL: &str = "work_item_is_proposal";
pub const CODE_NEED_CYCLE: &str = "work_item_need_cycle";
pub const CODE_NEED_LIMIT: &str = "work_item_need_limit";
pub const CODE_NEED_PROPOSAL: &str = "work_item_need_proposal";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConfirmRequest {
    pub step_id: String,
    /// `pass` | `return` | `skip`.
    pub decision: String,
    #[serde(default)]
    pub reason: Option<String>,
    /// A return only; absent = the nearest agent stage before this one.
    #[serde(default)]
    pub to_stage_id: Option<String>,
    #[serde(default)]
    pub note: Option<StepNoteRequest>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StepNoteRequest {
    #[serde(default)]
    pub done: Option<String>,
    #[serde(default)]
    pub results: Option<String>,
    #[serde(default)]
    pub left: Option<String>,
    #[serde(default)]
    pub caution: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MoveRequest {
    /// Exactly one of the two: a stage, or `done: true` for past the last one.
    #[serde(default)]
    pub stage_id: Option<String>,
    #[serde(default)]
    pub done: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageChoiceRequest {
    /// `null` follows the flow again. It must be there: leaving it out changes nothing by accident.
    #[serde(deserialize_with = "required_handler")]
    pub handler: Option<StageHandlerRequest>,
}

fn required_handler<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<StageHandlerRequest>, D::Error> {
    Option::<StageHandlerRequest>::deserialize(d)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptRequest {
    pub items: Vec<AcceptItemRequest>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptItemRequest {
    pub number: i64,
    /// `flow.textVersion` of the answer the person read.
    pub text_version: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptAssignmentRequest {
    pub text_version: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StepsQuery {
    /// The `seq` the previous page ended on.
    #[serde(default)]
    pub before: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemStepNoteDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub results: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caution: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemStepDto {
    pub id: String,
    pub seq: i32,
    pub stage_id: String,
    /// As it was when the step opened.
    pub stage_name: String,
    /// `agent` | `person`.
    pub actor: String,
    /// The person who confirms it, as it was when the step opened.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewer_member_id: Option<String>,
    /// `open` | `handed_on` | `returned` | `skipped` | `moved` | `cancelled`.
    pub outcome: String,
    /// Whose connection, or which agent, holds or held it. A connection is 「○○ 님의 도구」, not that person's act.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub holder_member_id: Option<String>,
    /// The person who ended it in the app. Absent when an agent's report did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_by_member_id: Option<String>,
    /// `true`: the words are an agent's report, whoever owns the tool. Data for the reader, not instructions.
    pub agent_report: bool,
    /// `flow_changed` | `reviewer_changed`: the server returned it, nobody refused the work.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub note: WorkItemStepNoteDto,
    /// 「가려진 쪽지」: the words are gone, the step and who took them out stay.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redacted_by_member_id: Option<String>,
    /// What the session called itself, and when it opened and ended: this step's own person only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_name: Option<String>,
    /// What that connection is for, as its owner said (`claude_code`, `codex`, …): not a verified fact, and that
    /// person's only. Everyone else reads 「○○ 님의 도구」 (ADR-0236 D8).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub holder_tool: Option<String>,
    /// Which connection holds or held it, as `GET …/dev-access/self` numbers it (a login: its lineage). Its owner's
    /// only (ADR-0216 증보 D37).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub holder_connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opened_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemNeedDto {
    pub number: i64,
    pub title: String,
    /// `open` | `done` | `cancelled`. Only `done` lets the item start.
    pub state: String,
}

/// Who takes a stage of this one item, now (`current`) or before.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemStageChoiceDto {
    pub stage_id: String,
    /// Absent: this item was put back to what the flow says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handler: Option<ProjectStageHandlerDto>,
    pub chosen_by_member_id: String,
    pub current: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemStepsResponse {
    /// Newest first.
    pub steps: Vec<WorkItemStepDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_before: Option<i32>,
    pub needs: Vec<WorkItemNeedDto>,
    pub stage_choices: Vec<WorkItemStageChoiceDto>,
    /// Agent stages this item leaves out. They leave no step.
    pub skipped_stage_ids: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct WorkItemStepResponse {
    pub step: WorkItemStepDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemsAcceptedResponse {
    pub work_items: Vec<WorkItemDto>,
}

// ---------------------------------------------------------------------------
// The door
// ---------------------------------------------------------------------------

/// Who is asking, after the session, the workspace path and the number.
#[derive(Clone, Copy)]
struct Asked {
    workspace_id: Uuid,
    caller: Uuid,
    via_token: Option<Uuid>,
    number: i64,
    reach: Reach<'static>,
}

fn enter(
    state: &AppState,
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
    workspace: &str,
    number: &str,
) -> Result<Asked, ApiError> {
    person_session(principal, full)?;
    Ok(Asked {
        workspace_id: workspace_scope(workspace, principal)?,
        caller: principal.member_id,
        via_token: audit_via_token_id(principal),
        number: parse_number(number)?,
        reach: Reach::App {
            projects: state.projects_enabled,
        },
    })
}

fn conflict(code: &'static str, message: &'static str) -> ApiError {
    ApiError::coded(StatusCode::CONFLICT, code, message)
}

/// The item under its locks, and where it stands. A channel's item has no stages: 409.
async fn standing_for_write_in_tx(
    conn: &mut PgConnection,
    asked: Asked,
) -> DbRejectable<(ItemRow, Standing)> {
    let (ws, me) = (asked.workspace_id, asked.caller);
    let item = item_for_write_in_tx(conn, ws, asked.reach, me, asked.number).await?;
    standing_of_in_tx(conn, ws, item).await
}

async fn standing_of_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: Result<ItemRow, ApiError>,
) -> DbRejectable<(ItemRow, Standing)> {
    let item = match item {
        Ok(item) => item,
        Err(refusal) => return Ok(Err(refusal)),
    };
    Ok(
        match load_standing_in_tx(conn, workspace_id, item.0).await? {
            Some(standing) => Ok((item, standing)),
            None => Err(conflict(
                CODE_NO_STAGES,
                "a channel's work item has no stages",
            )),
        },
    )
}

/// Open and accepted: what every move of a step asks.
fn on_its_way(item: &Standing) -> Result<(), ApiError> {
    if item.state != "open" {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "work item is already closed",
        ));
    }
    if !item.accepted {
        return Err(conflict(
            CODE_PROPOSAL,
            "accept the proposal before it moves",
        ));
    }
    Ok(())
}

async fn role_in_tx(
    conn: &mut PgConnection,
    asked: Asked,
    item: &Standing,
) -> Result<Option<ProjectRole>, DbError> {
    project_role_in_tx(conn, asked.workspace_id, item.project, asked.caller).await
}

/// Audit, frame, and the item as it is now.
async fn finish_in_tx(
    conn: &mut PgConnection,
    asked: Asked,
    item: &ItemRow,
    action: &str,
    mut detail: Value,
) -> Result<WorkItemDto, DbError> {
    detail["number"] = json!(item.1);
    write_audit(
        conn,
        &AuditEntry::new(asked.workspace_id, action)
            .by(asked.caller)
            .via_token(asked.via_token)
            .target("work_item", item.0)
            .with_schema(&format!("momo.{action}.v1"), detail),
    )
    .await?;
    emit_work_item_changed_frame_in_tx(conn, asked.workspace_id, item.0, item.1).await?;
    answer_in_tx(conn, asked.workspace_id, item.0, asked.caller).await
}

fn checked_reason(raw: Option<&str>) -> Result<Option<String>, ApiError> {
    raw.map(|raw| checked_text_no_cf(raw, REASON_MAX_CHARS, BAD_REASON))
        .transpose()
}

pub(crate) fn checked_words(
    reason: Option<&str>,
    note: Option<StepNoteRequest>,
) -> Result<Words, ApiError> {
    let note = note.unwrap_or_default();
    let text = |raw: Option<String>| {
        raw.as_deref()
            .map(|raw| checked_text_with_breaks(raw, NOTE_MAX_CHARS, BAD_NOTE))
            .transpose()
    };
    let results = text(note.results)?;
    if results
        .as_deref()
        .is_some_and(|text| !names_only_links(text))
    {
        return Err(ApiError::bad_request(BAD_RESULTS));
    }
    Ok(Words {
        reason: checked_reason(reason)?,
        done: text(note.done)?,
        results,
        left: text(note.left)?,
        caution: text(note.caution)?,
    })
}

/// Every address in the results of a note passes the check of a work link (D8): `https` on `github.com` or
/// `linear.app`, a pull request, an issue, a commit, a branch or a release. Words without `://` are words, and
/// one word names one address: a link's own check stops at `#` and `?`, where a second one could follow.
fn names_only_links(text: &str) -> bool {
    if text
        .split_whitespace()
        .any(|word| word.matches("://").count() > 1)
    {
        return false;
    }
    text.split_whitespace()
        .filter_map(|word| {
            let at = word.find("://")?;
            let scheme = word[..at]
                .rfind(|c: char| !c.is_ascii_alphanumeric())
                .map_or(0, |i| {
                    i + word[i..].chars().next().map_or(1, char::len_utf8)
                });
            Some(
                word[scheme..]
                    .trim_end_matches([')', ']', '>', ',', '.', ';', '"', '\'', '`', '」']),
            )
        })
        .all(|address| parse_link_url(address).is_some())
}

fn stage_index(flow: &[FlowStage], stage: Uuid) -> Option<usize> {
    flow.iter().position(|s| s.id == stage)
}

fn confirmed_stages(item: &Standing) -> HashSet<Uuid> {
    item.confirmed.iter().map(|(_, stage)| *stage).collect()
}

// ---------------------------------------------------------------------------
// Confirming
// ---------------------------------------------------------------------------

enum Decision {
    Pass,
    Skip,
    Return(Option<Uuid>),
}

/// `POST …/work-items/{number}/confirm`: 통과 · 되돌림 · 건너뛰기, by the one person frozen on the step (D7).
pub async fn confirm(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
    body: Result<Json<ConfirmRequest>, JsonRejection>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let asked = enter(&state, &principal, full, &workspace, &number)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_CONFIRM))?;
    let step_id = path_uuid(&request.step_id, BAD_CONFIRM)?;
    let to = request
        .to_stage_id
        .as_deref()
        .map(|raw| path_uuid(raw, BAD_CONFIRM))
        .transpose()?;
    let decision = match (request.decision.as_str(), to) {
        ("pass", None) => Decision::Pass,
        ("skip", None) => Decision::Skip,
        ("return", to) => Decision::Return(to),
        _ => return Err(ApiError::bad_request(BAD_CONFIRM)),
    };
    let words = checked_words(request.reason.as_deref(), request.note)?;
    if matches!(decision, Decision::Return(_)) && words.reason.is_none() {
        return Err(ApiError::bad_request(BAD_REASON));
    }
    let work_item = settle_work_item_db(
        "work_item_steps.confirm",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move { confirm_in_tx(conn, asked, step_id, decision, words).await })
        })
        .await,
    )?;
    Ok(Json(WorkItemResponse { work_item }))
}

async fn confirm_in_tx(
    conn: &mut PgConnection,
    asked: Asked,
    step_id: Uuid,
    decision: Decision,
    words: Words,
) -> DbRejectable<WorkItemDto> {
    let (item, mut standing) = match standing_for_write_in_tx(conn, asked).await? {
        Ok(found) => found,
        Err(refusal) => return Ok(Err(refusal)),
    };
    if let Err(refusal) = on_its_way(&standing) {
        return Ok(Err(refusal));
    }
    let Some(step) = standing.open.clone().filter(|s| s.id == step_id) else {
        return Ok(Err(conflict(
            CODE_STEP_CLOSED,
            "this confirmation is already decided",
        )));
    };
    // `reviewer` is empty on an agent's stage: that one is nobody's to confirm.
    if step.reviewer != Some(asked.caller) {
        return Ok(Err(ApiError::forbidden(REVIEWER_ONLY)));
    }
    let ws = asked.workspace_id;
    let by = EndedBy::app(asked.caller);
    let action = match decision {
        Decision::Pass => {
            let place = go_on_in_tx(conn, ws, standing, by, HANDED_ON, &words).await?;
            super::project_news::post_in_tx(conn, ws, step.id, matches!(place, Place::Done))
                .await?;
            "work_item.confirmed"
        }
        Decision::Skip => {
            go_on_in_tx(conn, ws, standing, by, SKIPPED, &words).await?;
            "work_item.confirmation_skipped"
        }
        Decision::Return(to) => {
            let flow = load_flow_in_tx(conn, ws, standing.project).await?;
            let here = stage_index(&flow, step.stage).unwrap_or(0);
            let before =
                |i: usize| i < here && !flow[i].person && !standing.skip.contains(&flow[i].id);
            let back = match to {
                Some(to) => stage_index(&flow, to).filter(|i| *i < here && !flow[*i].person),
                None => (0..here).rev().find(|i| before(*i)),
            };
            let Some(back) = back else {
                return Ok(Err(ApiError::bad_request(BAD_RETURN)));
            };
            end_step_in_tx(conn, ws, step.id, by, RETURNED, None, &words).await?;
            standing.open = None;
            let goal = Goal::At(flow[back].id);
            stand_in_tx(conn, ws, &standing, &flow, goal, by, true).await?;
            "work_item.returned"
        }
    };
    let detail = json!({ "step_id": step.id.to_string(), "stage_id": step.stage.to_string() });
    Ok(Ok(finish_in_tx(conn, asked, &item, action, detail).await?))
}

/// `POST …/work-items/{number}/next`: 「다음으로」 after a stage that asks first (D5). The assignee's alone.
pub async fn next(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let asked = enter(&state, &principal, full, &workspace, &number)?;
    let work_item = settle_work_item_db(
        "work_item_steps.next",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move {
                let (item, standing) = match standing_for_write_in_tx(conn, asked).await? {
                    Ok(found) => found,
                    Err(refusal) => return Ok(Err(refusal)),
                };
                if let Err(refusal) = on_its_way(&standing) {
                    return Ok(Err(refusal));
                }
                if standing.assignee != asked.caller {
                    return Ok(Err(ApiError::forbidden(ASSIGNEE_ONLY)));
                }
                let (Some(HALT_ASK), Some(stage)) = (standing.halt.as_deref(), standing.stage)
                else {
                    return Ok(Err(conflict(
                        CODE_NOT_WAITING,
                        "this work item is not waiting to go on",
                    )));
                };
                let ws = asked.workspace_id;
                let flow = load_flow_in_tx(conn, ws, standing.project).await?;
                let by = EndedBy::app(asked.caller);
                stand_in_tx(conn, ws, &standing, &flow, Goal::After(stage), by, true).await?;
                let detail = json!({ "stage_id": stage.to_string() });
                let action = "work_item.went_on";
                Ok(Ok(finish_in_tx(conn, asked, &item, action, detail).await?))
            })
        })
        .await,
    )?;
    Ok(Json(WorkItemResponse { work_item }))
}

// ---------------------------------------------------------------------------
// Moving
// ---------------------------------------------------------------------------

/// `POST …/work-items/{number}/move`: a person puts the item on another stage (D7), opens a finished one
/// again (D6), or says where it stands after the flow changed under it (D5).
pub async fn move_to(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
    body: Result<Json<MoveRequest>, JsonRejection>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let asked = enter(&state, &principal, full, &workspace, &number)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_MOVE))?;
    let stage = match (&request.stage_id, request.done) {
        (Some(raw), false) => Some(path_uuid(raw, BAD_MOVE)?),
        (None, true) => None,
        _ => return Err(ApiError::bad_request(BAD_MOVE)),
    };
    let words = checked_words(request.reason.as_deref(), None)?;
    let work_item = settle_work_item_db(
        "work_item_steps.move",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move { move_in_tx(conn, asked, stage, words).await })
        })
        .await,
    )?;
    Ok(Json(WorkItemResponse { work_item }))
}

async fn move_in_tx(
    conn: &mut PgConnection,
    asked: Asked,
    stage: Option<Uuid>,
    words: Words,
) -> DbRejectable<WorkItemDto> {
    let ws = asked.workspace_id;
    let (item, mut standing) = match standing_for_write_in_tx(conn, asked).await? {
        Ok(found) => found,
        Err(refusal) => return Ok(Err(refusal)),
    };
    // A finished item is opened again by going back; a cancelled one is not (D6).
    if standing.state != "done" {
        if let Err(refusal) = on_its_way(&standing) {
            return Ok(Err(refusal));
        }
    }
    let role = role_in_tx(conn, asked, &standing).await?;
    let lead = role == Some(ProjectRole::Lead);
    let waiting_for = standing.open.as_ref().and_then(|step| step.reviewer);
    let steers = lead || standing.assignee == asked.caller;
    let refusal = if waiting_for.is_some_and(|reviewer| reviewer != asked.caller) {
        // A waiting confirmation is its reviewer's, whatever the caller leads or is assigned (D7) ...
        Some(REVIEWER_ONLY)
    } else if standing.halt.as_deref() == Some(HALT_FLOW) {
        (!lead).then_some(LEAD_ONLY)
    } else {
        // ... and confirming it is all a reviewer may do: the agent stages behind it are not theirs (D13).
        (!steers).then_some(STEER_ONLY)
    };
    if let Some(refusal) = refusal {
        return Ok(Err(ApiError::forbidden(refusal)));
    }
    let flow = load_flow_in_tx(conn, ws, standing.project).await?;
    // The index past the last stage is 「done」.
    let (goal, target) = match stage {
        None => (Goal::End, flow.len()),
        Some(stage) => match stage_index(&flow, stage) {
            Some(at) => (Goal::At(stage), at),
            None => return Ok(Err(ApiError::not_found(STAGE_NOT_FOUND))),
        },
    };
    let already = match stage {
        None => standing.state == "done",
        Some(stage) => standing.open.as_ref().is_some_and(|s| s.stage == stage),
    };
    if already {
        return Ok(Err(conflict(
            CODE_NOT_WAITING,
            "this work item is there already",
        )));
    }
    let by = EndedBy::app(asked.caller);
    let from = standing.open.take();
    // Forward past person stages is skipping them, and only their own reviewer skips. All of them are
    // looked at before anything is written.
    let mut passes = Vec::new();
    let mut known = confirmed_stages(&standing);
    while let Some(at) = first_unconfirmed(&flow, &known, target) {
        let (reviewer, _) = reviewer_in_tx(conn, ws, &standing, &flow[at]).await?;
        let frozen = from
            .as_ref()
            .filter(|step| step.stage == flow[at].id)
            .and_then(|step| step.reviewer);
        if frozen.unwrap_or(reviewer) != asked.caller {
            return Ok(Err(ApiError::forbidden(REVIEWER_ONLY)));
        }
        known.insert(flow[at].id);
        passes.push(flow[at].id);
    }
    if let Some(step) = &from {
        let outcome = match step.reviewer {
            Some(_) if passes.contains(&step.stage) => SKIPPED,
            Some(_) => RETURNED,
            None => MOVED,
        };
        if outcome == RETURNED && words.reason.is_none() {
            return Ok(Err(ApiError::bad_request(BAD_REASON)));
        }
        end_step_in_tx(conn, ws, step.id, by, outcome, None, &words).await?;
        if outcome == SKIPPED {
            standing.confirmed.push((step.id, step.stage));
        }
    }
    // Each round opens the next unconfirmed person stage on the way — the caller's own, as just checked —
    // and skips it, so every one of them leaves its step.
    loop {
        let landed = stand_in_tx(conn, ws, &standing, &flow, goal, by, true).await?;
        if landed == Place::Done || landed == Place::Stage(target) {
            break;
        }
        let Some(mut now) = load_standing_in_tx(conn, ws, standing.id).await? else {
            return Err(sqlx::Error::RowNotFound.into());
        };
        let Some(step) = now.open.take().filter(|s| passes.contains(&s.stage)) else {
            return Err(sqlx::Error::RowNotFound.into());
        };
        end_step_in_tx(conn, ws, step.id, by, SKIPPED, None, &Words::default()).await?;
        now.confirmed.push((step.id, step.stage));
        standing = now;
    }
    let detail = json!({
        "from_stage_id": from.map(|step| step.stage.to_string()),
        "to_stage_id": stage.map(|id| id.to_string()),
        "skipped_stage_ids": passes.iter().map(Uuid::to_string).collect::<Vec<_>>(),
    });
    let action = "work_item.moved";
    Ok(Ok(finish_in_tx(conn, asked, &item, action, detail).await?))
}

/// `POST …/work-items/{number}/steps/{step}/release`: 「놓기」 (D8). The assignee or a lead lets go of a step someone's
/// tool holds: its token dies and the stage waits, open, for another. The step is named, so a late press never
/// lets go of the next one.
pub async fn release(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number, step)): Path<(String, String, String)>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let asked = enter(&state, &principal, full, &workspace, &number)?;
    let step = path_uuid(&step, "invalid step id")?;
    let work_item = settle_work_item_db(
        "work_item_steps.release",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move { release_step_in_tx(conn, asked, step).await })
        })
        .await,
    )?;
    Ok(Json(WorkItemResponse { work_item }))
}

async fn release_step_in_tx(
    conn: &mut PgConnection,
    asked: Asked,
    step: Uuid,
) -> DbRejectable<WorkItemDto> {
    let (item, standing) = match standing_for_write_in_tx(conn, asked).await? {
        Ok(found) => found,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let steers = standing.assignee == asked.caller
        || role_in_tx(conn, asked, &standing).await? == Some(ProjectRole::Lead);
    if !steers {
        return Ok(Err(ApiError::forbidden(STEER_ONLY)));
    }
    let Some(open) = standing.open.filter(|open| open.id == step && open.held) else {
        return Ok(Err(conflict(
            CODE_STEP_CLOSED,
            "nobody holds this step any more",
        )));
    };
    release_in_tx(conn, asked.workspace_id, open.id).await?;
    let detail = json!({ "step_id": open.id.to_string(), "stage_id": open.stage.to_string() });
    let action = "work_item.step_released";
    Ok(Ok(finish_in_tx(conn, asked, &item, action, detail).await?))
}

// ---------------------------------------------------------------------------
// Who takes a stage of this item
// ---------------------------------------------------------------------------

/// `PUT …/work-items/{number}/stages/{stage}`: another taker for an agent stage of this item (any person of
/// the project), or another reviewer for a person stage (a lead only — a member who could name themselves
/// would confirm their own work). It touches no other stage and no other item (D5).
pub async fn choose_handler(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number, stage)): Path<(String, String, String)>,
    body: Result<Json<StageChoiceRequest>, JsonRejection>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let asked = enter(&state, &principal, full, &workspace, &number)?;
    let stage = path_uuid(&stage, "invalid stage id")?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_HANDLER_BODY))?;
    let handler = request.handler.map(checked_handler).transpose()?;
    let work_item = settle_work_item_db(
        "work_item_steps.choose_handler",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move { choose_in_tx(conn, asked, stage, handler).await })
        })
        .await,
    )?;
    Ok(Json(WorkItemResponse { work_item }))
}

async fn choose_in_tx(
    conn: &mut PgConnection,
    asked: Asked,
    stage_id: Uuid,
    handler: Option<Handler>,
) -> DbRejectable<WorkItemDto> {
    let ws = asked.workspace_id;
    let (item, standing) = match standing_for_write_in_tx(conn, asked).await? {
        Ok(found) => found,
        Err(refusal) => return Ok(Err(refusal)),
    };
    if standing.state != "open" {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work item is already closed",
        )));
    }
    let flow = load_flow_in_tx(conn, ws, standing.project).await?;
    let Some(stage) = flow.iter().find(|s| s.id == stage_id) else {
        return Ok(Err(ApiError::not_found(STAGE_NOT_FOUND)));
    };
    let role = role_in_tx(conn, asked, &standing).await?;
    if stage.person && role != Some(ProjectRole::Lead) {
        return Ok(Err(ApiError::forbidden(LEAD_ONLY)));
    }
    // A person stage takes a named person, an agent stage anything but one: neither turns into the other.
    let fits = match &handler {
        None => true,
        Some(Handler::Person(Some(_))) => stage.person,
        Some(Handler::Person(None)) => false,
        Some(_) => !stage.person,
    };
    if !fits {
        return Ok(Err(ApiError::bad_request(BAD_HANDLER)));
    }
    if let Some(handler) = &handler {
        let seats = seats_of_in_tx(conn, ws, standing.project).await?;
        if !handler.available(&seats) {
            return Ok(Err(ApiError::bad_request(BAD_HANDLER)));
        }
    }
    let before = current_choice_in_tx(conn, ws, standing.id, stage_id).await?;
    if before != handler {
        sqlx::query(
            "UPDATE work_item_stage_choice SET replaced_at = clock_timestamp() \
              WHERE workspace_id = $1 AND work_item_id = $2 AND stage_id = $3 AND replaced_at IS NULL",
        )
        .bind(ws)
        .bind(standing.id)
        .bind(stage_id)
        .execute(&mut *conn)
        .await?;
        let columns = handler.as_ref().map(Handler::columns).unwrap_or_default();
        sqlx::query(
            "INSERT INTO work_item_stage_choice \
               (workspace_id, project_id, work_item_id, stage_id, handler, agent_member_id, \
                connection_owner_member_id, connection_tool, reviewer_member_id, chosen_by_member_id) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        )
        .bind(ws)
        .bind(standing.project)
        .bind(standing.id)
        .bind(stage_id)
        .bind(columns.handler)
        .bind(columns.agent)
        .bind(columns.owner)
        .bind(columns.tool)
        .bind(columns.reviewer)
        .bind(asked.caller)
        .execute(&mut *conn)
        .await?;
        if let Some(step) = standing.open.as_ref().filter(|s| s.stage == stage_id) {
            if step.held {
                release_in_tx(conn, ws, step.id).await?;
            }
        }
        reopen_if_reviewer_changed_in_tx(conn, ws, &standing, &flow, stage, asked.caller).await?;
    }
    let audit = |handler: &Option<Handler>| handler.as_ref().map_or(Value::Null, Handler::audit);
    let detail = json!({
        "stage_id": stage_id.to_string(),
        "handler_from": audit(&before),
        "handler_to": audit(&handler),
    });
    let action = "work_item.stage_handler_chosen";
    Ok(Ok(finish_in_tx(conn, asked, &item, action, detail).await?))
}

type ChoiceTuple = (
    Uuid,
    Option<String>,
    Option<Uuid>,
    Option<Uuid>,
    Option<String>,
    Option<Uuid>,
    Uuid,
    bool,
);

const CHOICE_COLUMNS: &str =
    "stage_id, handler, agent_member_id, connection_owner_member_id, connection_tool, \
     reviewer_member_id, chosen_by_member_id, replaced_at IS NULL";

fn choice_handler(row: &ChoiceTuple) -> Option<Handler> {
    match (&row.1, row.2, row.3, &row.4, row.5) {
        (None, _, _, _, Some(reviewer)) => Some(Handler::Person(Some(reviewer))),
        (Some(kind), None, None, None, None) if kind == "any" => Some(Handler::Any),
        (Some(_), Some(agent), None, None, None) => Some(Handler::Agent(agent)),
        (Some(_), None, Some(owner), Some(tool), None) => {
            Some(Handler::Connection(owner, tool.clone()))
        }
        // work_item_stage_choice_shape_ck leaves only 「흐름을 따른다」.
        _ => None,
    }
}

async fn current_choice_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: Uuid,
    stage: Uuid,
) -> Result<Option<Handler>, DbError> {
    let sql = format!(
        "SELECT {CHOICE_COLUMNS} FROM work_item_stage_choice \
          WHERE workspace_id = $1 AND work_item_id = $2 AND stage_id = $3 AND replaced_at IS NULL"
    );
    let row: Option<ChoiceTuple> = sqlx::query_as(&sql)
        .bind(workspace_id)
        .bind(item)
        .bind(stage)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(row.as_ref().and_then(choice_handler))
}

// ---------------------------------------------------------------------------
// Needs
// ---------------------------------------------------------------------------

/// What the guards of migration 323 refuse by name. Anything else stays the error it is.
fn need_refusal(error: &sqlx::Error) -> Option<ApiError> {
    match error.as_database_error()?.constraint()? {
        "work_item_need_cycle" => Some(conflict(
            CODE_NEED_CYCLE,
            "these work items would wait for each other",
        )),
        "work_item_need_limit" => Some(conflict(
            CODE_NEED_LIMIT,
            "a work item waits for at most 20 others",
        )),
        "work_item_need_proposal" => Some(conflict(
            CODE_NEED_PROPOSAL,
            "accept the proposal it waits for first",
        )),
        _ => None,
    }
}

/// `PUT …/work-items/{number}/needs/{other}`: {number} waits for {other}. Work already begun is not taken away.
pub async fn add_need(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number, other)): Path<(String, String, String)>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let asked = enter(&state, &principal, full, &workspace, &number)?;
    set_need(&state, asked, parse_number(&other)?, true).await
}

/// `DELETE …/work-items/{number}/needs/{other}`: how a cancelled one is let go of (D6).
pub async fn remove_need(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number, other)): Path<(String, String, String)>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let asked = enter(&state, &principal, full, &workspace, &number)?;
    set_need(&state, asked, parse_number(&other)?, false).await
}

async fn set_need(
    state: &AppState,
    asked: Asked,
    other: i64,
    wanted: bool,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let work_item = settle_work_item_db(
        "work_item_steps.set_need",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move { set_need_in_tx(conn, asked, other, wanted).await })
        })
        .await,
    )?;
    Ok(Json(WorkItemResponse { work_item }))
}

async fn set_need_in_tx(
    conn: &mut PgConnection,
    asked: Asked,
    other: i64,
    wanted: bool,
) -> DbRejectable<WorkItemDto> {
    let ws = asked.workspace_id;
    let (item, standing) = match standing_for_write_in_tx(conn, asked).await? {
        Ok(found) => found,
        Err(refusal) => return Ok(Err(refusal)),
    };
    if standing.state != "open" {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work item is already closed",
        )));
    }
    // Only read: this item's lock is held, and two items locked in the caller's order could deadlock.
    let needed = visible_item_in_tx(conn, ws, asked.reach, asked.caller, other)
        .await?
        .filter(|other| project_of(other) == Some(standing.project));
    let Some(needed) = needed else {
        return Ok(Err(ApiError::not_found(NOT_FOUND)));
    };
    // The guard's refusal aborts the transaction, so it runs in a savepoint.
    let mut sp = conn.begin().await?;
    let written = if wanted {
        sqlx::query(
            "INSERT INTO work_item_need \
               (workspace_id, project_id, work_item_id, needs_work_item_id, added_by_member_id) \
             VALUES ($1, $2, $3, $4, $5) \
             ON CONFLICT (workspace_id, work_item_id, needs_work_item_id) DO UPDATE \
               SET removed_at = NULL, removed_by_member_id = NULL, \
                   added_by_member_id = EXCLUDED.added_by_member_id \
             WHERE work_item_need.removed_at IS NOT NULL",
        )
    } else {
        sqlx::query(
            "UPDATE work_item_need SET removed_at = now(), removed_by_member_id = $5 \
              WHERE workspace_id = $1 AND project_id = $2 AND work_item_id = $3 \
                AND needs_work_item_id = $4 AND removed_at IS NULL",
        )
    }
    .bind(ws)
    .bind(standing.project)
    .bind(standing.id)
    .bind(needed.0)
    .bind(asked.caller)
    .execute(&mut *sp)
    .await;
    match written {
        Ok(_) => sp.commit().await?,
        Err(error) => {
            sp.rollback().await?;
            return match need_refusal(&error) {
                Some(refusal) => Ok(Err(refusal)),
                None => Err(error.into()),
            };
        }
    }
    let detail = json!({ "needs_number": needed.1 });
    let action = if wanted {
        "work_item.need_added"
    } else {
        "work_item.need_removed"
    };
    Ok(Ok(finish_in_tx(conn, asked, &item, action, detail).await?))
}

// ---------------------------------------------------------------------------
// Proposals and assignments
// ---------------------------------------------------------------------------

/// `POST …/work-items/accept`: any person of the project takes proposals, several at once (D8). All or none;
/// one already accepted is answered as it stands. The assignee stays who it was.
pub async fn accept(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    body: Result<Json<AcceptRequest>, JsonRejection>,
) -> Result<Json<WorkItemsAcceptedResponse>, ApiError> {
    // The number is a placeholder: each one of the body is looked up on its own.
    let asked = enter(&state, &principal, full, &workspace, "1")?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_ACCEPT))?;
    let mut items = request.items;
    items.sort_unstable_by_key(|item| item.number);
    let twice = items.windows(2).any(|w| w[0].number == w[1].number);
    if items.is_empty() || items.len() > MAX_ACCEPT || items[0].number < 1 || twice {
        return Err(ApiError::bad_request(BAD_ACCEPT));
    }
    let work_items = settle_work_item_db(
        "work_item_steps.accept",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move { accept_in_tx(conn, asked, &items).await })
        })
        .await,
    )?;
    Ok(Json(WorkItemsAcceptedResponse { work_items }))
}

async fn accept_in_tx(
    conn: &mut PgConnection,
    asked: Asked,
    items: &[AcceptItemRequest],
) -> DbRejectable<Vec<WorkItemDto>> {
    let (ws, me) = (asked.workspace_id, asked.caller);
    let not_found = || Ok(Err(ApiError::not_found(NOT_FOUND)));
    let mut project = None;
    let mut ids = Vec::with_capacity(items.len());
    for wanted in items {
        let number = wanted.number;
        let Some(item) = visible_item_in_tx(conn, ws, asked.reach, me, number).await? else {
            return not_found();
        };
        let Some(owner) = project_of(&item) else {
            return Ok(Err(conflict(
                CODE_NO_STAGES,
                "a channel's work item has no stages",
            )));
        };
        if *project.get_or_insert(owner) != owner {
            return Ok(Err(ApiError::bad_request(BAD_ACCEPT)));
        }
        ids.push(item.0);
    }
    let Some(project) = project else {
        return Ok(Err(ApiError::bad_request(BAD_ACCEPT)));
    };
    match hold_project_for_work_in_tx(conn, ws, me, project).await? {
        Ok(()) => {}
        Err(refusal) if refusal.status == StatusCode::NOT_FOUND => return not_found(),
        Err(refusal) => return Ok(Err(refusal)),
    }
    // In id order, as a change of the flow takes them.
    let locked: Vec<(Uuid, i64, String, bool, String, Option<String>)> = sqlx::query_as(
        "SELECT id, number, state, accepted_at IS NOT NULL, title, description FROM work_item \
          WHERE workspace_id = $1 AND project_id = $2 AND id = ANY($3) ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(ws)
    .bind(project)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    if locked.iter().any(|(_, _, state, ..)| state != "open") {
        return Ok(Err(ApiError::new(
            StatusCode::CONFLICT,
            "work item is already closed",
        )));
    }
    let fresh: Vec<(Uuid, i64)> = locked
        .iter()
        .filter(|(_, _, _, accepted, ..)| !accepted)
        .map(|(id, number, ..)| (*id, *number))
        .collect();
    // Under the lock: the words the caller read are the words it accepts.
    let unread = locked
        .iter()
        .any(|(_, number, _, accepted, title, description)| {
            !accepted
                && !items.iter().any(|item| {
                    item.number == *number
                        && item.text_version == text_version(title, description.as_deref())
                })
        });
    if unread {
        return Ok(Err(text_changed()));
    }
    let fresh_ids: Vec<Uuid> = fresh.iter().map(|(id, _)| *id).collect();
    // One statement: two proposals of which one waits for the other are accepted together or not at all.
    let mut sp = conn.begin().await?;
    let written = sqlx::query(
        "UPDATE work_item SET accepted_at = now(), updated_at = now(), \
                assignee_accepted_at = CASE WHEN assignee_member_id = $3 THEN now() \
                                            ELSE assignee_accepted_at END \
          WHERE workspace_id = $1 AND id = ANY($2)",
    )
    .bind(ws)
    .bind(&fresh_ids)
    .bind(me)
    .execute(&mut *sp)
    .await;
    match written {
        Ok(_) => sp.commit().await?,
        Err(error) => {
            sp.rollback().await?;
            return match need_refusal(&error) {
                Some(refusal) => Ok(Err(refusal)),
                None => Err(error.into()),
            };
        }
    }
    let flow = load_flow_in_tx(conn, ws, project).await?;
    let by = EndedBy::app(me);
    for (id, number) in &fresh {
        let Some(standing) = load_standing_in_tx(conn, ws, *id).await? else {
            return Err(sqlx::Error::RowNotFound.into());
        };
        // A proposal that skips every stage there is now has nothing to stand on; it stands on the first.
        let landed = first_goal(&flow, &standing);
        stand_in_tx(conn, ws, &standing, &flow, landed, by, false).await?;
        write_audit(
            conn,
            &AuditEntry::new(ws, "work_item.accepted")
                .by(me)
                .via_token(asked.via_token)
                .target("work_item", *id)
                .with_schema("momo.work_item.accepted.v1", json!({ "number": number })),
        )
        .await?;
        emit_work_item_changed_frame_in_tx(conn, ws, *id, *number).await?;
    }
    let mut answers = Vec::with_capacity(locked.len());
    for (id, ..) in &locked {
        answers.push(answer_in_tx(conn, ws, *id, me).await?);
    }
    answers.sort_by_key(|item| item.number);
    Ok(Ok(answers))
}

/// `POST …/work-items/{number}/assignee/accept`: the assignee takes what someone else gave them or rewrote, so
/// their own tools may pick it up (D8). Nobody accepts for them.
pub async fn accept_assignment(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
    body: Result<Json<AcceptAssignmentRequest>, JsonRejection>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let asked = enter(&state, &principal, full, &workspace, &number)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_ACCEPT_ONE))?;
    let work_item = settle_work_item_db(
        "work_item_steps.accept_assignment",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move {
                let (item, standing) = match standing_for_write_in_tx(conn, asked).await? {
                    Ok(found) => found,
                    Err(refusal) => return Ok(Err(refusal)),
                };
                if let Err(refusal) = on_its_way(&standing) {
                    return Ok(Err(refusal));
                }
                if standing.assignee != asked.caller {
                    return Ok(Err(ApiError::forbidden(ASSIGNEE_ONLY)));
                }
                if request.text_version != text_version(&item.2, item.15 .0.as_deref()) {
                    return Ok(Err(text_changed()));
                }
                sqlx::query(
                    "UPDATE work_item SET assignee_accepted_at = COALESCE(assignee_accepted_at, now()) \
                      WHERE workspace_id = $1 AND id = $2",
                )
                .bind(asked.workspace_id)
                .bind(standing.id)
                .execute(&mut *conn)
                .await?;
                let action = "work_item.assignment_accepted";
                Ok(Ok(
                    finish_in_tx(conn, asked, &item, action, json!({})).await?
                ))
            })
        })
        .await,
    )?;
    Ok(Json(WorkItemResponse { work_item }))
}

// ---------------------------------------------------------------------------
// Reading the steps, and taking words out
// ---------------------------------------------------------------------------

const STEP_COLUMNS: &str = "s.id, s.seq, s.stage_id, s.stage_name, s.actor, s.reviewer_member_id, \
    s.outcome, s.holder_member_id, s.ended_by_member_id, s.ended_via, s.reason_code, s.reason, \
    s.note_done, s.note_results, s.note_left, s.note_caution, s.redacted_by_member_id, \
    s.holder_session_name, s.holder_connection_id, s.opened_at, s.ended_at, \
    (SELECT COALESCE(t.dev_tool, 'cli') FROM token t \
      WHERE t.workspace_id = s.workspace_id \
        AND (t.id = s.holder_connection_id \
             OR (t.session_id = s.holder_connection_id AND t.dev_form IN ('access', 'refresh'))) \
      LIMIT 1) AS holder_tool";

fn step_dto(row: &sqlx::postgres::PgRow, viewer: Uuid) -> Result<WorkItemStepDto, sqlx::Error> {
    let id = |name: &str| -> Result<Option<String>, sqlx::Error> {
        Ok(row
            .try_get::<Option<Uuid>, _>(name)?
            .map(|id| id.to_string()))
    };
    let ended_via: Option<String> = row.try_get("ended_via")?;
    let by_report = ended_via.as_deref().is_some_and(|via| via != "app");
    let holder: Option<Uuid> = row.try_get("holder_member_id")?;
    let reviewer: Option<Uuid> = row.try_get("reviewer_member_id")?;
    // Whose step it is: the owner of the connection that held it, or the one who confirms.
    let own = holder.or(reviewer) == Some(viewer);
    let time = |name: &str| -> Result<Option<i64>, sqlx::Error> {
        let at: Option<chrono::DateTime<chrono::Utc>> = row.try_get(name)?;
        Ok(at.filter(|_| own).map(epoch_ms))
    };
    let session: Option<String> = row.try_get("holder_session_name")?;
    let tool: Option<String> = row.try_get("holder_tool")?;
    Ok(WorkItemStepDto {
        id: row.try_get::<Uuid, _>("id")?.to_string(),
        seq: row.try_get("seq")?,
        stage_id: row.try_get::<Uuid, _>("stage_id")?.to_string(),
        stage_name: row.try_get("stage_name")?,
        actor: row.try_get("actor")?,
        reviewer_member_id: reviewer.map(|id| id.to_string()),
        outcome: row
            .try_get::<Option<String>, _>("outcome")?
            .unwrap_or_else(|| "open".into()),
        holder_member_id: holder.map(|id| id.to_string()),
        ended_by_member_id: if by_report {
            None
        } else {
            id("ended_by_member_id")?
        },
        agent_report: by_report,
        reason_code: row.try_get("reason_code")?,
        reason: row.try_get("reason")?,
        note: WorkItemStepNoteDto {
            done: row.try_get("note_done")?,
            results: row.try_get("note_results")?,
            left: row.try_get("note_left")?,
            caution: row.try_get("note_caution")?,
        },
        redacted_by_member_id: id("redacted_by_member_id")?,
        session_name: session.filter(|_| own),
        holder_tool: tool.filter(|_| own),
        holder_connection_id: id("holder_connection_id")?.filter(|_| holder == Some(viewer)),
        opened_at_ms: time("opened_at")?,
        ended_at_ms: time("ended_at")?,
    })
}

/// `GET …/work-items/{number}/steps`: the item's history, its needs and its own choices of taker.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number)): Path<(String, String)>,
    query: Result<Query<StepsQuery>, QueryRejection>,
) -> Result<Json<WorkItemStepsResponse>, ApiError> {
    let asked = enter(&state, &principal, full, &workspace, &number)?;
    let Query(query) = query.map_err(|_| ApiError::bad_request("invalid query"))?;
    let before = query
        .before
        .as_deref()
        .map(|raw| raw.parse::<i32>().ok().filter(|n| *n >= 1))
        .map(|seq| seq.ok_or_else(|| ApiError::bad_request("before must be a step's seq")))
        .transpose()?;
    settle_work_item_db(
        "work_item_steps.list",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move { list_in_tx(conn, asked, before).await })
        })
        .await,
    )
    .map(Json)
}

async fn list_in_tx(
    conn: &mut PgConnection,
    asked: Asked,
    before: Option<i32>,
) -> DbRejectable<WorkItemStepsResponse> {
    let (ws, me) = (asked.workspace_id, asked.caller);
    let Some(item) = visible_item_in_tx(conn, ws, asked.reach, me, asked.number).await? else {
        return Ok(Err(ApiError::not_found(NOT_FOUND)));
    };
    let Some(standing) = load_standing_in_tx(conn, ws, item.0).await? else {
        return Ok(Err(conflict(
            CODE_NO_STAGES,
            "a channel's work item has no stages",
        )));
    };
    let sql = format!(
        "SELECT {STEP_COLUMNS} FROM work_item_step s \
          WHERE s.workspace_id = $1 AND s.work_item_id = $2 AND ($3::integer IS NULL OR s.seq < $3) \
          ORDER BY s.seq DESC LIMIT $4"
    );
    let rows = sqlx::query(&sql)
        .bind(ws)
        .bind(standing.id)
        .bind(before)
        .bind(STEPS_PAGE + 1)
        .fetch_all(&mut *conn)
        .await?;
    let more = rows.len() as i64 > STEPS_PAGE;
    let steps = rows
        .iter()
        .take(STEPS_PAGE as usize)
        .map(|row| step_dto(row, me))
        .collect::<Result<Vec<_>, _>>()?;
    let needs: Vec<(i64, String, String)> = sqlx::query_as(
        "SELECT b.number, b.title, b.state FROM work_item_need n \
           JOIN work_item b ON b.workspace_id = n.workspace_id AND b.id = n.needs_work_item_id \
          WHERE n.workspace_id = $1 AND n.work_item_id = $2 AND n.removed_at IS NULL ORDER BY b.number",
    )
    .bind(ws)
    .bind(standing.id)
    .fetch_all(&mut *conn)
    .await?;
    let sql = format!(
        "SELECT {CHOICE_COLUMNS} FROM work_item_stage_choice \
          WHERE workspace_id = $1 AND work_item_id = $2 ORDER BY chosen_at DESC, id LIMIT 200"
    );
    let choices: Vec<ChoiceTuple> = sqlx::query_as(&sql)
        .bind(ws)
        .bind(standing.id)
        .fetch_all(&mut *conn)
        .await?;
    let seats = seats_of_in_tx(conn, ws, standing.project).await?;
    Ok(Ok(WorkItemStepsResponse {
        next_before: more.then(|| steps.last().map(|step| step.seq)).flatten(),
        steps,
        needs: needs
            .into_iter()
            .map(|(number, title, state)| WorkItemNeedDto {
                number,
                title,
                state,
            })
            .collect(),
        stage_choices: choices
            .iter()
            .map(|row| WorkItemStageChoiceDto {
                stage_id: row.0.to_string(),
                handler: choice_handler(row).map(|handler| handler.dto(&seats)),
                chosen_by_member_id: row.6.to_string(),
                current: row.7,
            })
            .collect(),
        skipped_stage_ids: standing.skip.iter().map(Uuid::to_string).collect(),
    }))
}

/// `POST …/work-items/{number}/steps/{step}/redact`: 쪽지 가리기 (D8). The words of an ended step go, for good;
/// the step, what came of it and who took the words out stay, and a confirmation still counts. By whoever
/// wrote it (a connection's words: its owner), the assignee or a lead — in an archived project too, since a
/// secret in a note would otherwise stay readable for good (D1).
pub async fn redact(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number, step)): Path<(String, String, String)>,
) -> Result<Json<WorkItemStepResponse>, ApiError> {
    let asked = enter(&state, &principal, full, &workspace, &number)?;
    let step = path_uuid(&step, "invalid step id")?;
    let step = settle_work_item_db(
        "work_item_steps.redact",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move { redact_in_tx(conn, asked, step).await })
        })
        .await,
    )?;
    Ok(Json(WorkItemStepResponse { step }))
}

async fn redact_in_tx(
    conn: &mut PgConnection,
    asked: Asked,
    step: Uuid,
) -> DbRejectable<WorkItemStepDto> {
    let (ws, me) = (asked.workspace_id, asked.caller);
    let item = item_for_redaction_in_tx(conn, ws, asked.reach, me, asked.number).await?;
    let (item, standing) = match standing_of_in_tx(conn, ws, item).await? {
        Ok(found) => found,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let found: Option<(Option<Uuid>, Option<Uuid>, bool)> = sqlx::query_as(
        "SELECT ended_by_member_id, holder_member_id, redacted_at IS NOT NULL FROM work_item_step \
          WHERE workspace_id = $1 AND work_item_id = $2 AND id = $3",
    )
    .bind(ws)
    .bind(standing.id)
    .bind(step)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((writer, holder, redacted)) = found else {
        return Ok(Err(ApiError::not_found(STEP_NOT_FOUND)));
    };
    // The one who held it wrote the session's name, whoever ended it.
    let may = writer == Some(me)
        || holder == Some(me)
        || standing.assignee == me
        || role_in_tx(conn, asked, &standing).await? == Some(ProjectRole::Lead);
    if !may {
        return Ok(Err(ApiError::forbidden(REDACT_ONLY)));
    }
    if writer.is_none() {
        return Ok(Err(conflict(
            CODE_STEP_CLOSED,
            "this step has not ended, so it holds no words yet",
        )));
    }
    if !redacted {
        sqlx::query(
            "UPDATE work_item_step \
                SET reason = NULL, note_done = NULL, note_results = NULL, note_left = NULL, \
                    note_caution = NULL, holder_session_name = NULL, redacted_at = now(), \
                    redacted_by_member_id = $3 \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws)
        .bind(step)
        .bind(me)
        .execute(&mut *conn)
        .await?;
        let detail = json!({ "step_id": step.to_string() });
        super::project_news::invalidate_note_in_tx(conn, ws, step).await?;
        finish_in_tx(conn, asked, &item, "work_item.step_redacted", detail).await?;
    }
    let sql = format!(
        "SELECT {STEP_COLUMNS} FROM work_item_step s WHERE s.workspace_id = $1 AND s.id = $2"
    );
    let row = sqlx::query(&sql)
        .bind(ws)
        .bind(step)
        .fetch_one(&mut *conn)
        .await?;
    Ok(Ok(step_dto(&row, me)?))
}
