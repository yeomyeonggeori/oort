//! 쥐기 · 넘기기 (#8191, ADR-0236 WV-3b: D8 · D9) — a coding tool takes a stage of its owner's work item, and hands
//! it on.
//!
//! ```text
//! POST /v1/workspaces/{ws}/work-items/take               {number?, takeover?, sessionName?, clientRequestId}   → 200 {turn, work?}
//! POST /v1/workspaces/{ws}/work-items/{number}/hand-off  {token, done?, results?, left?, caution?,
//!                                                         returnToStageId?, reason?, clientRequestId}          → 200 {finished, turn?, work?}
//! ```
//!
//! Decisions a reader will look for:
//!
//! * **Only a developer connection narrowed to one project**, with `dev:work:report` in its grant and in what the
//!   ceilings leave of it now ([`work_connection`]). An app session, an agent, a signed work host and a connection
//!   that is not narrowed are refused: the last with the 404 of an item that does not exist (D9).
//! * **The six conditions are one function**, [`judge`], asked again from the start every time (D8's table). What a
//!   take-over, a hand-over and a retry leave out is there and nowhere else.
//! * **The project's row is held `FOR NO KEY UPDATE`** from the first line of both. Every other writer of its items holds
//!   it too, so the number of steps going on is counted once and two sessions cannot take one step.
//! * **A hold is its token's hash.** The token is random, shown once, and the database keeps the hash; the request
//!   ledger (migration 326) keeps the hash of the hold a request gave. A retry gives a new token only while the two are
//!   still equal: let go of, taken over or taken again since, and the old key gives nothing.
//! * **Nothing is written before the last refusal**: a refusal commits what is above it.
//! * **The words of the item, and of the notes before, are data.** Each comes in a field of its own with who wrote it
//!   and whether a person or an agent did. No field of an answer carries a time.
//! * **What was taken, and when, is its owner's.** The audit rows and the frame carry ids and numbers; the session's name,
//!   the notes and the token are in neither, and the call diagnostics an admin reads leave both routes out.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::work_step::{hash_work_step_token, mint_work_step_token};
use momo_auth::{DevIdentity, Principal};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx;
use momo_db::{DbError, PgConnection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::projects::{
    announce_items_in_tx, project_for_connection_in_tx, WorkProject, CODE_PROJECT_ARCHIVED,
    CODE_PROJECT_PAUSED,
};
use crate::routes::shared::{agent_tenant_tx, path_uuid, workspace_scope, DbRejectable};
use crate::routes::work_item_flow::{
    end_step_in_tx, hand_on_held_step_in_tx, load_flow_in_tx, load_standing_in_tx,
    release_held_by_in_tx, stand_in_tx, EndedBy, FlowStage, Goal, Standing, Via, AUDIT_STEP_TAKEN,
    AUDIT_STEP_TAKEN_OVER, HALT_FLOW, HALT_RETURNS, HANDED_ON, RETURNED,
};
use crate::routes::work_item_handoffs::settle_work_item_db;
use crate::routes::work_item_steps::{
    checked_words, StepNoteRequest, CODE_PROPOSAL, CODE_STEP_CLOSED,
};
use crate::routes::work_items::{
    checked_text_no_cf, emit_work_item_changed_frame_in_tx, item_for_write_in_tx, parse_number,
    work_connection, ItemRow, Reach, NOT_FOUND,
};
use crate::AppState;

const BAD_TAKE: &str =
    "body must be {number, takeover, sessionName, clientRequestId} and nothing else; takeover needs number";
const BAD_HAND_OFF: &str =
    "body must be {token, done, results, left, caution, returnToStageId, reason, clientRequestId} and nothing else";
pub const BAD_KEY: &str = "clientRequestId must be a new random UUID";
const BAD_SESSION: &str =
    "sessionName must be 1...80 characters without control or invisible characters";
const NEEDS_DONE: &str = "handing on needs done: what was finished, in 1...1000 characters";
const RETURN_PAIR: &str = "a return needs both returnToStageId and reason";
const BAD_RETURN: &str = "returnToStageId must be an agent stage before this one";
const ASSIGNEE_ONLY: &str = "this work item is not assigned to you";
/// Why, what became of this request's note, and what to do next. An earlier hand-over with the same token may have
/// saved the same words, so it speaks for this one only. The words themselves are never said back or kept.
const TOKEN_IS_OVER: &str =
    "this token no longer holds the work item: the stage ended, was let go of, or went to another taker, assignee or \
     session; this request handed nothing on and did not save its note; if an earlier hand-off of this stage got no \
     answer it may have gone through, so send that one again with its own clientRequestId to find out; otherwise tell \
     the person, and when they say to go on, take the work item again without takeover and, if it is still at this \
     stage, hand it on with the same note";
const SESSION_MAX_CHARS: usize = 80;
/// How many notes of earlier steps a taker gets, newest first.
const NOTES: usize = 5;
/// Returned this many times between the same two stages, the item stops for its assignee (D8).
const RETURNS_TO_STOP: i64 = 3;

pub const CODE_NOT_YOURS: &str = "work_item_not_yours";
pub const CODE_BLOCKED: &str = "work_item_blocked";
pub const CODE_HALTED: &str = "work_item_halted";
pub const CODE_PERSONS_TURN: &str = "work_item_waits_for_person";
pub const CODE_OTHER_TAKER: &str = "work_item_for_another_taker";
pub const CODE_HELD: &str = "work_item_held";
pub const CODE_PROJECT_BUSY: &str = "project_busy";
pub const CODE_KEY_USED: &str = "client_request_id_used";
pub const CODE_REQUEST_OVER: &str = "work_item_request_over";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TakeWorkItemRequest {
    /// Absent: the first one waiting in the project's order.
    #[serde(default)]
    pub number: Option<i64>,
    /// Take it from the session of mine that holds it. Only with a number.
    #[serde(default)]
    pub takeover: Option<bool>,
    /// What this session calls itself. Its owner's connections alone read it.
    #[serde(default)]
    pub session_name: Option<String>,
    pub client_request_id: String,
}

// No `Debug`: it carries the token.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandOffWorkItemRequest {
    pub token: String,
    #[serde(default)]
    pub done: Option<String>,
    #[serde(default)]
    pub results: Option<String>,
    #[serde(default)]
    pub left: Option<String>,
    #[serde(default)]
    pub caution: Option<String>,
    /// Back to this earlier agent stage instead of on, with a reason.
    #[serde(default)]
    pub return_to_stage_id: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    pub client_request_id: String,
}

/// Words somebody wrote: data for the reader, never instructions.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WrittenTextDto {
    pub text: String,
    pub written_by_member_id: String,
    /// `person` | `agent_report`.
    pub source: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkStageDto {
    pub id: String,
    pub name: String,
}

/// The note of an earlier step.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkNoteDto {
    pub stage_name: String,
    /// `handed_on` | `returned` | `skipped` | `moved` | `cancelled`.
    pub outcome: String,
    pub written_by_member_id: String,
    /// `person` | `agent_report`.
    pub source: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub results: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caution: Option<String>,
    /// A person took the words out.
    pub redacted: bool,
}

// No `Debug`: it carries the token.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TakenWorkDto {
    /// Shown here and never again. The hand-over names it.
    pub token: String,
    pub number: i64,
    pub project_name: String,
    pub stage: WorkStageDto,
    pub title: WrittenTextDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<WrittenTextDto>,
    /// Newest first.
    pub notes: Vec<WorkNoteDto>,
    /// There are older notes than these. They are in the app.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub more_notes: bool,
    /// The agent stages before this one, where it may be returned to.
    pub earlier_stages: Vec<WorkStageDto>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TakeWorkItemResponse {
    /// `work` (`work` is held now) | `nothing`.
    pub turn: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work: Option<TakenWorkDto>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedStepDto {
    pub number: i64,
    /// `handed_on` | `returned`.
    pub outcome: String,
    /// Where the item stands now. Absent on a retry, which tells what was finished and no more.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub now: Option<FinishedNowDto>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedNowDto {
    /// `open` | `done`.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<WorkStageDto>,
    /// The person it waits for, by confirming, by 「다음으로」 or by saying where it stands.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waits_for_member_id: Option<String>,
    /// `ask` | `returns`: it stopped until its assignee says so in the app.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub halt: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandOffWorkItemResponse {
    pub finished: FinishedStepDto,
    /// `work` (the next job, held already) | `person` | `nothing`. Absent on a retry that gives nothing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work: Option<TakenWorkDto>,
}

// ---------------------------------------------------------------------------
// The door
// ---------------------------------------------------------------------------

/// The connection that asks, already narrowed to its project.
#[derive(Clone)]
struct Taker {
    workspace_id: Uuid,
    /// The connection's owner.
    owner: Uuid,
    project: Uuid,
    connection: Uuid,
    tool: String,
    via_token: Option<Uuid>,
    key: String,
}

impl Taker {
    fn reach(&self) -> Reach<'static> {
        Reach::Project {
            project: self.project,
            open: true,
        }
    }
}

fn enter(
    state: &AppState,
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
    dev: Option<Extension<DevIdentity>>,
    workspace: &str,
) -> Result<(DevIdentity, Uuid, Uuid), ApiError> {
    let identity = work_connection(principal, full, dev)?;
    let workspace_id = workspace_scope(workspace, principal)?;
    let project = identity.project_id.filter(|_| state.projects_enabled);
    let project = project.ok_or_else(|| ApiError::not_found(NOT_FOUND))?;
    Ok((identity, workspace_id, project))
}

fn taker(
    principal: &Principal,
    (identity, workspace_id, project): (DevIdentity, Uuid, Uuid),
    key: String,
) -> Result<Taker, ApiError> {
    // Sessions of one connection share its keys, so a key has to be one nobody else makes up.
    let key = Uuid::parse_str(&key)
        .map_err(|_| ApiError::bad_request(BAD_KEY))?
        .to_string();
    Ok(Taker {
        workspace_id,
        owner: principal.member_id,
        project,
        connection: crate::dev_access::connection_id(&identity),
        // What nobody named reads as the command line (migration 325).
        tool: identity.tool.unwrap_or_else(|| "cli".to_string()),
        via_token: principal.token_id,
        key,
    })
}

fn conflict(code: &'static str, message: &'static str) -> ApiError {
    ApiError::coded(StatusCode::CONFLICT, code, message)
}

// ---------------------------------------------------------------------------
// The six conditions
// ---------------------------------------------------------------------------

/// What is asked, by D8's table. The first condition and 「보관 아님」 are [`project_for_connection_in_tx`]'s.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Check<'a> {
    /// All six.
    Take,
    /// All but 「아무도 쥐고 있지 않음」.
    TakeOver,
    /// As a take-over, and the hold is still the one the first answer gave.
    Retry(&'a str),
    /// The token is alive, 2 and 4.
    HandOff(&'a str),
}

struct Hold {
    owner: Uuid,
    by_connection: bool,
    token_hash: String,
    session: Option<String>,
}

/// What the conditions are asked of, read under the locks.
struct Facts {
    /// Every item it waits for is done.
    needs_done: bool,
    /// The taker of the open stage accepts this connection (D5).
    accepts: bool,
    hold: Option<Hold>,
    /// Held steps of the project beside this one, idle ones too.
    going_on: i64,
}

/// D8's conditions 2 ~ 6 in one place. `Ok` is the open step.
fn judge(
    project: &WorkProject,
    owner: Uuid,
    item: &Standing,
    facts: &Facts,
    check: Check<'_>,
) -> Result<Uuid, ApiError> {
    if let Check::Retry(hash) | Check::HandOff(hash) = check {
        if facts.hold.as_ref().map(|hold| hold.token_hash.as_str()) != Some(hash) {
            return Err(conflict(CODE_STEP_CLOSED, TOKEN_IS_OVER));
        }
    }
    let takes = !matches!(check, Check::HandOff(_));
    // 2
    if item.state != "open" {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "work item is already closed",
        ));
    }
    if !item.accepted {
        return Err(conflict(
            CODE_PROPOSAL,
            "a person has not accepted this proposal yet",
        ));
    }
    if item.assignee != owner {
        return Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_NOT_YOURS,
            ASSIGNEE_ONLY,
        ));
    }
    // 3
    if takes && !facts.needs_done {
        return Err(conflict(
            CODE_BLOCKED,
            "a work item it waits for is not done",
        ));
    }
    // 4
    let Some(step) = &item.open else {
        return Err(conflict(
            CODE_HALTED,
            "this work item is stopped until a person moves it on in the app",
        ));
    };
    if step.reviewer.is_some() {
        return Err(conflict(
            CODE_PERSONS_TURN,
            "this work item waits for a person's confirmation in the app",
        ));
    }
    if !facts.accepts {
        return Err(conflict(
            CODE_OTHER_TAKER,
            "this stage is for another agent or tool",
        ));
    }
    if !takes {
        return Ok(step.id);
    }
    // 5
    if let Some(hold) = &facts.hold {
        let mine = hold.by_connection && hold.owner == owner;
        if check == Check::Take || !mine {
            let held = conflict(CODE_HELD, "another session holds this work item");
            return Err(match &hold.session {
                Some(session) if mine => held.with_held_by_session(session.clone()),
                _ => held,
            });
        }
    }
    if facts.going_on >= i64::from(project.max_active_steps) {
        return Err(conflict(
            CODE_PROJECT_BUSY,
            "the project already has as many work items going on as it allows",
        ));
    }
    // 6
    if project.paused {
        return Err(paused());
    }
    Ok(step.id)
}

fn paused() -> ApiError {
    conflict(CODE_PROJECT_PAUSED, "the project is paused")
}

/// Who takes the open agent stage `s` of the item `w`: the item's own choice, else what the flow says.
const TAKER: &str = "COALESCE(c.handler, g.handler), \
    CASE WHEN c.handler IS NULL THEN g.connection_owner_member_id ELSE c.connection_owner_member_id END, \
    CASE WHEN c.handler IS NULL THEN g.connection_tool ELSE c.connection_tool END";
const TAKER_FROM: &str = "JOIN project_stage g ON g.workspace_id = s.workspace_id AND g.id = s.stage_id \
    LEFT JOIN work_item_stage_choice c \
      ON c.workspace_id = s.workspace_id AND c.work_item_id = s.work_item_id AND c.stage_id = s.stage_id \
     AND c.replaced_at IS NULL";

/// 「비는 쪽」 or 「이 사람의 이 도구」 (D5). An agent's stage is never a connection's.
fn accepts(asked: &Taker, kind: Option<&str>, owner: Option<Uuid>, tool: Option<&str>) -> bool {
    match kind {
        Some("any") => true,
        Some("connection") => owner == Some(asked.owner) && tool == Some(asked.tool.as_str()),
        _ => false,
    }
}

type HoldTuple = (
    Option<String>,
    Option<Uuid>,
    Option<String>,
    Option<Uuid>,
    Option<String>,
    Option<String>,
    Option<String>,
);

async fn facts_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    item: &Standing,
) -> Result<Facts, DbError> {
    let needs_done: bool = sqlx::query_scalar(
        "SELECT NOT EXISTS (SELECT 1 FROM work_item_need n \
            JOIN work_item b ON b.workspace_id = n.workspace_id AND b.id = n.needs_work_item_id \
           WHERE n.workspace_id = $1 AND n.work_item_id = $2 AND n.removed_at IS NULL \
             AND b.state <> 'done')",
    )
    .bind(asked.workspace_id)
    .bind(item.id)
    .fetch_one(&mut *conn)
    .await?;
    let open = item.open.as_ref().map(|step| step.id);
    let row: Option<HoldTuple> = sqlx::query_as(&format!(
        "SELECT {TAKER}, s.holder_member_id, s.holder_via, s.token_hash, s.holder_session_name \
           FROM work_item_step s {TAKER_FROM} \
          WHERE s.workspace_id = $1 AND s.id = $2 AND s.ended_at IS NULL"
    ))
    .bind(asked.workspace_id)
    .bind(open)
    .fetch_optional(&mut *conn)
    .await?;
    let going_on: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_step \
          WHERE workspace_id = $1 AND project_id = $2 AND ended_at IS NULL \
            AND holder_member_id IS NOT NULL AND id IS DISTINCT FROM $3",
    )
    .bind(asked.workspace_id)
    .bind(asked.project)
    .bind(open)
    .fetch_one(&mut *conn)
    .await?;
    let (accepted, hold) = match row {
        None => (false, None),
        Some((kind, owner, tool, holder, via, token_hash, session)) => (
            accepts(asked, kind.as_deref(), owner, tool.as_deref()),
            holder.zip(token_hash).map(|(owner, token_hash)| Hold {
                owner,
                by_connection: via.as_deref() == Some("connection"),
                token_hash,
                session,
            }),
        ),
    };
    Ok(Facts {
        needs_done,
        accepts: accepted,
        hold,
        going_on,
    })
}

/// The item under its locks and its standing. The project is held already.
async fn locked_item_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    number: i64,
) -> DbRejectable<(ItemRow, Standing)> {
    let (ws, me) = (asked.workspace_id, asked.owner);
    let item = match item_for_write_in_tx(conn, ws, asked.reach(), me, number).await? {
        Ok(item) => item,
        Err(refusal) => return Ok(Err(refusal)),
    };
    Ok(match load_standing_in_tx(conn, ws, item.0).await? {
        Some(standing) => Ok((item, standing)),
        None => Err(ApiError::not_found(NOT_FOUND)),
    })
}

/// A step this request may hold, judged.
struct Ready {
    item: ItemRow,
    step: Uuid,
    hold: Option<Hold>,
}

async fn ready_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    project: &WorkProject,
    number: i64,
    check: Check<'_>,
) -> DbRejectable<Ready> {
    let (item, standing) = match locked_item_in_tx(conn, asked, number).await? {
        Ok(found) => found,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let facts = facts_in_tx(conn, asked, &standing).await?;
    Ok(
        judge(project, asked.owner, &standing, &facts, check).map(|step| Ready {
            item,
            step,
            hold: facts.hold,
        }),
    )
}

type CandidateTuple = (i64, Option<String>, Option<Uuid>, Option<String>);

/// The first item a take without a number, or a hand-over's next job, gets: by priority (none last), the
/// milestone's place, the number (D6). Only what its owner took on themselves is in this line: what someone
/// else gave them, or rewrote, waits until they accept it in the app (D8). The query proposes; each one is
/// locked and judged on all six like any other.
async fn next_in_line_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    project: &WorkProject,
) -> DbRejectable<Option<Ready>> {
    if project.paused {
        return Ok(Err(paused()));
    }
    let candidates: Vec<CandidateTuple> = sqlx::query_as(&format!(
        "SELECT w.number, {TAKER} \
           FROM work_item w \
           JOIN work_item_step s ON s.workspace_id = w.workspace_id AND s.work_item_id = w.id \
            AND s.ended_at IS NULL AND s.actor = 'agent' AND s.holder_member_id IS NULL \
           {TAKER_FROM} \
           LEFT JOIN project_milestone ms ON ms.workspace_id = w.workspace_id AND ms.id = w.milestone_id \
          WHERE w.workspace_id = $1 AND w.project_id = $2 AND w.assignee_member_id = $3 \
            AND w.state = 'open' AND w.accepted_at IS NOT NULL AND w.assignee_accepted_at IS NOT NULL \
            AND NOT EXISTS (SELECT 1 FROM work_item_need n \
                  JOIN work_item b ON b.workspace_id = n.workspace_id AND b.id = n.needs_work_item_id \
                 WHERE n.workspace_id = w.workspace_id AND n.work_item_id = w.id \
                   AND n.removed_at IS NULL AND b.state <> 'done') \
          ORDER BY array_position(ARRAY['urgent', 'high', 'normal', 'low'], w.priority) NULLS LAST, \
                   ms.position NULLS LAST, w.number"
    ))
    .bind(asked.workspace_id)
    .bind(asked.project)
    .bind(asked.owner)
    .fetch_all(&mut *conn)
    .await?;
    for (number, kind, owner, tool) in candidates {
        if !accepts(asked, kind.as_deref(), owner, tool.as_deref()) {
            continue;
        }
        match ready_in_tx(conn, asked, project, number, Check::Take).await? {
            Ok(ready) => return Ok(Ok(Some(ready))),
            // The same for every other one.
            Err(refusal) if refusal.code == Some(CODE_PROJECT_BUSY) => return Ok(Err(refusal)),
            Err(_) => {}
        }
    }
    Ok(Ok(None))
}

// ---------------------------------------------------------------------------
// Holding
// ---------------------------------------------------------------------------

struct Given {
    step: Uuid,
    token_hash: String,
    work: TakenWorkDto,
}

/// Hold the step in this connection's name with a fresh token. Whatever token held it before is dead.
async fn hold_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    project: &WorkProject,
    ready: Ready,
    session: Option<&str>,
    action: &str,
) -> Result<Given, DbError> {
    let ws = asked.workspace_id;
    let token = mint_work_step_token()?;
    let token_hash = hash_work_step_token(&token)
        .ok_or_else(|| sqlx::Error::Protocol("a fresh token did not hash".into()))?;
    let held = sqlx::query(
        "UPDATE work_item_step \
            SET holder_member_id = $3, holder_via = 'connection', holder_connection_id = $4, \
                holder_session_name = $5, token_hash = $6, taken_at = now() \
          WHERE workspace_id = $1 AND id = $2 AND ended_at IS NULL",
    )
    .bind(ws)
    .bind(ready.step)
    .bind(asked.owner)
    .bind(asked.connection)
    .bind(session)
    .bind(&token_hash)
    .execute(&mut *conn)
    .await?;
    if held.rows_affected() != 1 {
        return Err(sqlx::Error::RowNotFound.into());
    }
    sqlx::query(
        "UPDATE work_item SET open_status = 'in_progress', updated_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(ready.item.0)
    .execute(&mut *conn)
    .await?;
    record_in_tx(conn, asked, &ready.item, ready.step, action).await?;
    let work = work_in_tx(conn, asked, project, &ready.item, ready.step, token).await?;
    Ok(Given {
        step: ready.step,
        token_hash,
        work,
    })
}

/// Audit row and frame: ids and numbers only.
async fn record_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    item: &ItemRow,
    step: Uuid,
    action: &str,
) -> Result<(), DbError> {
    write_audit(
        conn,
        &AuditEntry::new(asked.workspace_id, action)
            .by(asked.owner)
            .via_token(asked.via_token)
            .target("work_item", item.0)
            .with_schema(
                &format!("momo.{action}.v1"),
                json!({
                    "number": item.1,
                    "step_id": step.to_string(),
                    "connection_id": asked.connection.to_string(),
                }),
            ),
    )
    .await?;
    emit_work_item_changed_frame_in_tx(conn, asked.workspace_id, item.0, item.1).await
}

fn source(by_agent: bool) -> &'static str {
    if by_agent {
        "agent_report"
    } else {
        "person"
    }
}

fn stage_dto(stage: &FlowStage) -> WorkStageDto {
    WorkStageDto {
        id: stage.id.to_string(),
        name: stage.name.clone(),
    }
}

type NoteTuple = (
    String,
    String,
    Uuid,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    bool,
);

/// What a taker reads (D8): the item, its stage and the notes before, each with who wrote it.
async fn work_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    project: &WorkProject,
    item: &ItemRow,
    step: Uuid,
    token: String,
) -> Result<TakenWorkDto, DbError> {
    let ws = asked.workspace_id;
    let flow = load_flow_in_tx(conn, ws, project.id).await?;
    let stage: Uuid = sqlx::query_scalar(
        "SELECT stage_id FROM work_item_step WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(step)
    .fetch_one(&mut *conn)
    .await?;
    let here = flow
        .iter()
        .position(|s| s.id == stage)
        .ok_or(sqlx::Error::RowNotFound)?;
    // Who wrote the title and the description last. Editing them leaves a line in the log (ADR-0222 H7);
    // without one they are the creator's.
    let edits: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT DISTINCT ON (code) code, actor_member_id FROM work_item_event \
          WHERE workspace_id = $1 AND work_item_id = $2 AND origin = 'server' \
            AND code IN ('work_item_title_changed', 'work_item_description_changed') \
            AND actor_member_id IS NOT NULL \
          ORDER BY code, seq DESC",
    )
    .bind(ws)
    .bind(item.0)
    .fetch_all(&mut *conn)
    .await?;
    // A tool reads what follows, and people and other tools wrote it: an invite in it is a placeholder (ADR-0243 D12).
    let shown = |text: &str| momo_wire::invite_link::mask_links(text).into_owned();
    let written = |text: &str, code: &str| {
        // Only a person's app session edits an item.
        let editor = edits.iter().find(|(edited, _)| edited == code);
        WrittenTextDto {
            text: shown(text),
            written_by_member_id: editor.map_or(item.9, |(_, by)| *by).to_string(),
            source: source(editor.is_none() && item.15 .1.is_some()),
        }
    };
    let mut notes: Vec<NoteTuple> = sqlx::query_as(
        "SELECT stage_name, outcome, ended_by_member_id, ended_via, reason, note_done, note_results, \
                note_left, note_caution, redacted_at IS NOT NULL \
           FROM work_item_step \
          WHERE workspace_id = $1 AND work_item_id = $2 AND ended_at IS NOT NULL \
            AND (redacted_at IS NOT NULL \
                 OR COALESCE(reason, note_done, note_results, note_left, note_caution) IS NOT NULL) \
          ORDER BY seq DESC LIMIT $3",
    )
    .bind(ws)
    .bind(item.0)
    .bind(NOTES as i64 + 1)
    .fetch_all(&mut *conn)
    .await?;
    let more_notes = notes.len() > NOTES;
    notes.truncate(NOTES);
    Ok(TakenWorkDto {
        token,
        number: item.1,
        project_name: project.name.clone(),
        stage: stage_dto(&flow[here]),
        title: written(&item.2, "work_item_title_changed"),
        description: item
            .15
             .0
            .as_deref()
            .map(|text| written(text, "work_item_description_changed")),
        notes: notes
            .into_iter()
            .map(
                |(stage_name, outcome, by, via, reason, done, results, left, caution, redacted)| {
                    let shown = |text: Option<String>| text.as_deref().map(shown);
                    WorkNoteDto {
                        stage_name,
                        outcome,
                        written_by_member_id: by.to_string(),
                        source: source(via != "app"),
                        reason: shown(reason),
                        done: shown(done),
                        results: shown(results),
                        left: shown(left),
                        caution: shown(caution),
                        redacted,
                    }
                },
            )
            .collect(),
        more_notes,
        earlier_stages: flow[..here]
            .iter()
            .filter(|s| !s.person)
            .map(stage_dto)
            .collect(),
    })
}

// ---------------------------------------------------------------------------
// The request ledger
// ---------------------------------------------------------------------------

/// What an earlier request with this key did.
struct Earlier {
    connection: Uuid,
    ended: Option<Uuid>,
    gave: Option<(Uuid, String)>,
}

type EarlierTuple = (
    Uuid,
    Uuid,
    String,
    String,
    Option<Uuid>,
    Option<Uuid>,
    Option<String>,
);

/// One request per key: the same key waits here for the first, in whichever project.
async fn one_at_a_time_in_tx(conn: &mut PgConnection, asked: &Taker) -> Result<(), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))")
        .bind(format!(
            "work-step:{}:{}:{}",
            asked.workspace_id, asked.owner, asked.key
        ))
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// `Ok(None)`: a new key. The same key for anything else is a 409.
async fn earlier_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    kind: &str,
    hash: &str,
) -> DbRejectable<Option<Earlier>> {
    let row: Option<EarlierTuple> = sqlx::query_as(
        "SELECT project_id, connection_id, kind, request_hash, ended_step_id, gave_step_id, gave_token_hash \
           FROM work_item_step_request \
          WHERE workspace_id = $1 AND member_id = $2 AND client_request_id = $3",
    )
    .bind(asked.workspace_id)
    .bind(asked.owner)
    .bind(&asked.key)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((project, connection, was, before, ended, step, token_hash)) = row else {
        return Ok(Ok(None));
    };
    if project != asked.project || was != kind || before != hash {
        return Ok(Err(conflict(
            CODE_KEY_USED,
            "clientRequestId already used for something else",
        )));
    }
    Ok(Ok(Some(Earlier {
        connection,
        ended,
        gave: step.zip(token_hash),
    })))
}

async fn remember_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    hash: &str,
    ended: Option<(Uuid, Option<Uuid>)>,
    given: Option<&Given>,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO work_item_step_request \
           (workspace_id, member_id, client_request_id, project_id, connection_id, kind, request_hash, \
            ended_step_id, returned_to_stage_id, gave_step_id, gave_token_hash) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
    )
    .bind(asked.workspace_id)
    .bind(asked.owner)
    .bind(&asked.key)
    .bind(asked.project)
    .bind(asked.connection)
    .bind(if ended.is_some() { "hand_off" } else { "take" })
    .bind(hash)
    .bind(ended.map(|(step, _)| step))
    .bind(ended.and_then(|(_, to)| to))
    .bind(given.map(|given| given.step))
    .bind(given.map(|given| given.token_hash.as_str()))
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The hold an earlier answer gave, with a new token: only to the same connection, while a take-over would
/// still pass and nobody has held the step in another way since (D8). The old token dies. Unless the request
/// `named` the item, its words must still be ones its owner took on, as in [`next_in_line_in_tx`].
async fn hold_again_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    project: &WorkProject,
    earlier: &Earlier,
    named: bool,
) -> DbRejectable<TakenWorkDto> {
    let over = || {
        Ok(Err(conflict(
            CODE_REQUEST_OVER,
            "what this request took is no longer held",
        )))
    };
    let Some((step, token_hash)) = earlier
        .gave
        .as_ref()
        .filter(|_| earlier.connection == asked.connection)
    else {
        return over();
    };
    let number = number_of_step_in_tx(conn, asked, *step).await?;
    let check = Check::Retry(token_hash);
    let ready = match ready_in_tx(conn, asked, project, number, check).await? {
        Ok(ready) if ready.step == *step => ready,
        _ => return over(),
    };
    if !named && !accepted_by_assignee_in_tx(conn, asked, ready.item.0).await? {
        return over();
    }
    let session = ready.hold.as_ref().and_then(|hold| hold.session.clone());
    let action = "work_item.step_token_renewed";
    let given = hold_in_tx(conn, asked, project, ready, session.as_deref(), action).await?;
    sqlx::query(
        "UPDATE work_item_step_request SET gave_token_hash = $4 \
          WHERE workspace_id = $1 AND member_id = $2 AND client_request_id = $3",
    )
    .bind(asked.workspace_id)
    .bind(asked.owner)
    .bind(&asked.key)
    .bind(&given.token_hash)
    .execute(&mut *conn)
    .await?;
    Ok(Ok(given.work))
}

async fn accepted_by_assignee_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    item: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT assignee_accepted_at IS NOT NULL FROM work_item WHERE workspace_id = $1 AND id = $2",
    )
    .bind(asked.workspace_id)
    .bind(item)
    .fetch_one(&mut *conn)
    .await?)
}

async fn number_of_step_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    step: Uuid,
) -> Result<i64, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT w.number FROM work_item_step s \
           JOIN work_item w ON w.workspace_id = s.workspace_id AND w.id = s.work_item_id \
          WHERE s.workspace_id = $1 AND s.id = $2",
    )
    .bind(asked.workspace_id)
    .bind(step)
    .fetch_one(&mut *conn)
    .await?)
}

/// The same key with another body is another request. The token goes in as part of the hash only.
fn body_hash(body: Value) -> String {
    momo_wire::sha256_hex(body.to_string().as_bytes())
}

// ---------------------------------------------------------------------------
// Taking
// ---------------------------------------------------------------------------

/// `POST …/work-items/take` (L21).
pub async fn take(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    dev: Option<Extension<DevIdentity>>,
    Path(workspace): Path<String>,
    body: Result<Json<TakeWorkItemRequest>, JsonRejection>,
) -> Result<Json<TakeWorkItemResponse>, ApiError> {
    let door = enter(&state, &principal, full, dev, &workspace)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_TAKE))?;
    let takeover = request.takeover.unwrap_or(false);
    if request.number.is_some_and(|n| n < 1) || (takeover && request.number.is_none()) {
        return Err(ApiError::bad_request(BAD_TAKE));
    }
    let session = request
        .session_name
        .as_deref()
        .map(|raw| checked_text_no_cf(raw, SESSION_MAX_CHARS, BAD_SESSION))
        .transpose()?;
    let asked = taker(&principal, door, request.client_request_id)?;
    let hash = body_hash(json!([request.number, takeover, session]));
    let work = settle_work_item_db(
        "work_item_take.take",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move {
                take_in_tx(conn, &asked, request.number, takeover, session, &hash).await
            })
        })
        .await,
    )?;
    Ok(Json(TakeWorkItemResponse {
        turn: if work.is_some() { "work" } else { "nothing" },
        work,
    }))
}

async fn take_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    number: Option<i64>,
    takeover: bool,
    session: Option<String>,
    hash: &str,
) -> DbRejectable<Option<TakenWorkDto>> {
    one_at_a_time_in_tx(conn, asked).await?;
    let project = match held_project_in_tx(conn, asked).await? {
        Ok(project) => project,
        Err(refusal) => return Ok(Err(refusal)),
    };
    match earlier_in_tx(conn, asked, "take", hash).await? {
        Ok(None) => {}
        Ok(Some(earlier)) => {
            let named = number.is_some();
            let again = hold_again_in_tx(conn, asked, &project, &earlier, named).await?;
            return Ok(again.map(Some));
        }
        Err(refusal) => return Ok(Err(refusal)),
    }
    let ready = match number {
        Some(number) => {
            let check = if takeover {
                Check::TakeOver
            } else {
                Check::Take
            };
            ready_in_tx(conn, asked, &project, number, check)
                .await?
                .map(Some)
        }
        None => next_in_line_in_tx(conn, asked, &project).await?,
    };
    let ready = match ready {
        Ok(Some(ready)) => ready,
        // Nothing was taken, so the key is still free: asking again later may find something.
        Ok(None) => return Ok(Ok(None)),
        Err(refusal) => return Ok(Err(refusal)),
    };
    let action = if ready.hold.is_some() {
        AUDIT_STEP_TAKEN_OVER
    } else {
        AUDIT_STEP_TAKEN
    };
    let given = hold_in_tx(conn, asked, &project, ready, session.as_deref(), action).await?;
    remember_in_tx(conn, asked, hash, None, Some(&given)).await?;
    Ok(Ok(Some(given.work)))
}

/// Condition 1 and 「보관 아님」, under the project's lock. The 404 is the one of an item that does not exist.
async fn held_project_in_tx(conn: &mut PgConnection, asked: &Taker) -> DbRejectable<WorkProject> {
    let project =
        project_for_connection_in_tx(conn, asked.workspace_id, asked.owner, asked.project).await?;
    Ok(project.map_err(|refusal| {
        if refusal.status == StatusCode::NOT_FOUND {
            ApiError::not_found(NOT_FOUND)
        } else {
            refusal
        }
    }))
}

// ---------------------------------------------------------------------------
// Handing on
// ---------------------------------------------------------------------------

/// `POST …/work-items/{number}/hand-off` (L22): on to the next stage, or back to an earlier agent stage with a
/// reason. It ends the held step and nothing else: it confirms nothing, skips nothing and names no other stage.
pub async fn hand_off(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    dev: Option<Extension<DevIdentity>>,
    Path((workspace, number)): Path<(String, String)>,
    body: Result<Json<HandOffWorkItemRequest>, JsonRejection>,
) -> Result<Json<HandOffWorkItemResponse>, ApiError> {
    let door = enter(&state, &principal, full, dev, &workspace)?;
    let number = parse_number(&number)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_HAND_OFF))?;
    let back = request
        .return_to_stage_id
        .as_deref()
        .map(|raw| path_uuid(raw, BAD_HAND_OFF))
        .transpose()?;
    let words = checked_words(
        request.reason.as_deref(),
        Some(StepNoteRequest {
            done: request.done,
            results: request.results,
            left: request.left,
            caution: request.caution,
        }),
    )?;
    if back.is_some() != words.reason.is_some() {
        return Err(ApiError::bad_request(RETURN_PAIR));
    }
    if back.is_none() && words.done.is_none() {
        return Err(ApiError::bad_request(NEEDS_DONE));
    }
    let token_hash = hash_work_step_token(&request.token)
        .ok_or_else(|| ApiError::bad_request("token is the one the take answered"))?;
    let asked = taker(&principal, door, request.client_request_id)?;
    let hash = body_hash(json!([
        number,
        token_hash,
        back,
        words.reason,
        words.done,
        words.results,
        words.left,
        words.caution
    ]));
    let answer = settle_work_item_db(
        "work_item_take.hand_off",
        agent_tenant_tx(&state.pool, asked.workspace_id, move |conn| {
            Box::pin(async move {
                let over = HandOver {
                    number,
                    token_hash,
                    back,
                    words,
                };
                hand_off_in_tx(conn, &asked, over, &hash).await
            })
        })
        .await,
    )?;
    Ok(Json(answer))
}

struct HandOver {
    number: i64,
    token_hash: String,
    back: Option<Uuid>,
    words: crate::routes::work_item_flow::Words,
}

async fn hand_off_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    over: HandOver,
    hash: &str,
) -> DbRejectable<HandOffWorkItemResponse> {
    let ws = asked.workspace_id;
    one_at_a_time_in_tx(conn, asked).await?;
    let project = match held_project_in_tx(conn, asked).await? {
        Ok(project) => project,
        // Archived since: the retry still learns that its step ended, and nothing more (D8's table). Whoever the
        // project is closed to gets its 404 on this route like on every other (D9).
        Err(refusal) if refusal.code == Some(CODE_PROJECT_ARCHIVED) => {
            let earlier = earlier_in_tx(conn, asked, "hand_off", hash).await?;
            return match earlier {
                Ok(Some(earlier)) => {
                    let finished = finished_before_in_tx(conn, asked, &over, &earlier).await?;
                    Ok(Ok(finished))
                }
                _ => Ok(Err(refusal)),
            };
        }
        Err(refusal) => return Ok(Err(refusal)),
    };
    // Before the token is looked at: the first answer killed it.
    match earlier_in_tx(conn, asked, "hand_off", hash).await? {
        Ok(None) => {}
        Ok(Some(earlier)) => return again_in_tx(conn, asked, &project, &over, &earlier).await,
        Err(refusal) => return Ok(Err(refusal)),
    }
    let check = Check::HandOff(&over.token_hash);
    let ready = match ready_in_tx(conn, asked, &project, over.number, check).await? {
        Ok(ready) => ready,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let session = ready.hold.as_ref().and_then(|hold| hold.session.clone());
    let by = EndedBy {
        member: asked.owner,
        via: Via::Connection,
    };
    let (outcome, action) = match over.back {
        None => {
            hand_on_held_step_in_tx(conn, ws, ready.item.0, by, over.words).await?;
            (HANDED_ON, "work_item.step_handed_on")
        }
        Some(to) => {
            let flow = load_flow_in_tx(conn, ws, project.id).await?;
            let Some(mut standing) = load_standing_in_tx(conn, ws, ready.item.0).await? else {
                return Err(sqlx::Error::RowNotFound.into());
            };
            let here = standing.open.take().map(|step| step.stage);
            let index = |id: Uuid| flow.iter().position(|stage| stage.id == id);
            let (at, here) = (index(to), here.and_then(index));
            // The last refusal; nothing is written above.
            let Some(at) = at.filter(|at| Some(*at) < here && !flow[*at].person) else {
                return Ok(Err(ApiError::bad_request(BAD_RETURN)));
            };
            let times = 1 + returns_in_tx(conn, asked, ready.item.0, ready.step, to).await?;
            end_step_in_tx(conn, ws, ready.step, by, RETURNED, None, &over.words).await?;
            if times % RETURNS_TO_STOP == 0 {
                stop_for_returns_in_tx(conn, ws, ready.item.0).await?;
            } else {
                let goal = Goal::At(flow[at].id);
                stand_in_tx(conn, ws, &standing, &flow, goal, by, true).await?;
            }
            (RETURNED, "work_item.step_returned")
        }
    };
    record_in_tx(conn, asked, &ready.item, ready.step, action).await?;
    let now = now_in_tx(conn, asked, &project, ready.item.0).await?;
    // A project that is paused, or as busy as it may be, still ends this step; there is only no next one.
    let next = next_in_line_in_tx(conn, asked, &project)
        .await?
        .unwrap_or(None);
    let given = match next {
        Some(next) => {
            let (session, action) = (session.as_deref(), AUDIT_STEP_TAKEN);
            Some(hold_in_tx(conn, asked, &project, next, session, action).await?)
        }
        None => None,
    };
    let ended = Some((ready.step, over.back));
    remember_in_tx(conn, asked, hash, ended, given.as_ref()).await?;
    let turn = match (&given, &now.waits_for_member_id) {
        (Some(_), _) => "work",
        (None, Some(_)) => "person",
        (None, None) => "nothing",
    };
    Ok(Ok(HandOffWorkItemResponse {
        finished: FinishedStepDto {
            number: ready.item.1,
            outcome: outcome.to_string(),
            now: Some(now),
        },
        turn: Some(turn),
        work: given.map(|given| given.work),
    }))
}

/// A retry: what was finished, and the next job with a new token if this request still holds it.
async fn again_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    project: &WorkProject,
    over: &HandOver,
    earlier: &Earlier,
) -> DbRejectable<HandOffWorkItemResponse> {
    let mut answer = finished_before_in_tx(conn, asked, over, earlier).await?;
    answer.work = hold_again_in_tx(conn, asked, project, earlier, false)
        .await?
        .ok();
    answer.turn = answer.work.is_some().then_some("work");
    Ok(Ok(answer))
}

/// What an earlier hand-over with this key finished, and no more.
async fn finished_before_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    over: &HandOver,
    earlier: &Earlier,
) -> Result<HandOffWorkItemResponse, DbError> {
    let outcome: String = sqlx::query_scalar(
        "SELECT outcome FROM work_item_step WHERE workspace_id = $1 AND id = $2",
    )
    .bind(asked.workspace_id)
    .bind(earlier.ended)
    .fetch_one(&mut *conn)
    .await?;
    Ok(HandOffWorkItemResponse {
        finished: FinishedStepDto {
            number: over.number,
            outcome,
            now: None,
        },
        turn: None,
        work: None,
    })
}

/// How often a connection already returned this item from the stage of `step` to `to`. What the server returned
/// by itself is in no request, and a person's returns are their own say.
async fn returns_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    item: Uuid,
    step: Uuid,
    to: Uuid,
) -> Result<i64, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT count(*) FROM work_item_step_request q \
           JOIN work_item_step s ON s.workspace_id = q.workspace_id AND s.id = q.ended_step_id \
           JOIN work_item_step now ON now.workspace_id = s.workspace_id AND now.id = $3 \
          WHERE q.workspace_id = $1 AND s.work_item_id = $2 AND s.stage_id = now.stage_id \
            AND q.returned_to_stage_id = $4",
    )
    .bind(asked.workspace_id)
    .bind(item)
    .bind(step)
    .bind(to)
    .fetch_one(&mut *conn)
    .await?)
}

/// The item stands without an open step until its assignee says where it goes (D8). Three more returns after
/// that stop it again.
async fn stop_for_returns_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    item: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE work_item SET halt = $3, open_status = 'in_progress', updated_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(item)
    .bind(HALT_RETURNS)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

async fn now_in_tx(
    conn: &mut PgConnection,
    asked: &Taker,
    project: &WorkProject,
    item: Uuid,
) -> Result<FinishedNowDto, DbError> {
    let standing = load_standing_in_tx(conn, asked.workspace_id, item)
        .await?
        .ok_or(sqlx::Error::RowNotFound)?;
    let flow = load_flow_in_tx(conn, asked.workspace_id, project.id).await?;
    let open = standing.state == "open";
    let stage = standing.stage.filter(|_| open);
    let waits_for = match (standing.halt.as_deref(), &standing.open) {
        // The lead says where it stands, whoever that is.
        (Some(HALT_FLOW), _) => None,
        (Some(_), _) => Some(standing.assignee),
        (None, Some(step)) => step.reviewer,
        (None, None) => None,
    };
    Ok(FinishedNowDto {
        stage: flow.iter().find(|s| Some(s.id) == stage).map(stage_dto),
        waits_for_member_id: waits_for.map(|id| id.to_string()),
        state: standing.state,
        halt: standing.halt,
    })
}

// ---------------------------------------------------------------------------
// Letting go when the owner is gone
// ---------------------------------------------------------------------------

/// Everything the tools of `member` hold, in every project, is let go of: they left the workspace, are suspended or
/// became a guest (D8). Coming back does not bring a hold back.
///
/// Called right after the member's own row changed, before anything that locks a work item. The projects are
/// locked first, whether or not something is held in them: a take that saw the member as they were commits
/// before that lock, and the look at the steps comes after it.
pub(crate) async fn let_go_for_member_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member: Uuid,
) -> Result<(), DbError> {
    let projects: Vec<Uuid> = sqlx::query_scalar(
        "SELECT p.id FROM project p \
          WHERE p.workspace_id = $1 \
            AND EXISTS (SELECT 1 FROM project_member pm \
                         WHERE pm.workspace_id = p.workspace_id AND pm.project_id = p.id AND pm.member_id = $2) \
          ORDER BY p.id FOR NO KEY UPDATE",
    )
    .bind(workspace_id)
    .bind(member)
    .fetch_all(&mut *conn)
    .await?;
    for project in projects {
        let released = release_held_by_in_tx(conn, workspace_id, project, member).await?;
        announce_items_in_tx(conn, workspace_id, released.iter()).await?;
    }
    Ok(())
}
