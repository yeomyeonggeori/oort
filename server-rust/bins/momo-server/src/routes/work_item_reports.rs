//! 코딩 도구의 진행 보고 (#8080, ADR-0222 증보 2026-12-22 K5) — 담당 본인의 연결이 자기 업무에 「지금 어디」를 남긴다.
//!
//! ```text
//! POST   /v1/workspaces/{ws}/work-items/{number}/report
//!        {clientRequestId, openStatus?: planned|in_progress, text?, linkUrl?}  → 200 {workItem}
//! DELETE /v1/workspaces/{ws}/work-items/{number}/tool-reports/{line}            → 204
//! ```
//!
//! * **A connection only** (`dev:work:report` with `dev:work:read`, ADR-0216 L20). An app session, an
//!   agent, a guest's connection and a work host are refused: the app has its own edit, progress and link
//!   routes, and those keep refusing connections.
//! * **The caller's own open item.** Judged after visibility and the channel restriction, so an item the
//!   connection cannot see is the 404 of a number that does not exist. A workspace admin's connection
//!   has no more reach than anyone's.
//! * **A project's item takes the line and the link, never the status** (ADR-0236 D6 · D8). Its status comes from its
//!   stages, so 예정 ↔ 진행 중 is a 409 that says to take it. The project's own rules hold: a connection limited to
//!   it, 「쓰지 않기」, no write once it is archived. A paused project still takes a line.
//! * **Another table.** What is written here goes to `work_item_tool_report`, never to the progress log:
//!   no row, no `seq` gap, no `work_item.event` frame. The table itself is the 「에이전트 보고」 mark, so the
//!   body has no origin, author or time to give.
//! * **When and how much is the writer's own.** Everyone else gets the text of the latest line by the
//!   current assignee and nothing about time or count ([`load_tool_reports_in_tx`]); the writer reads the
//!   lines and their times on the events' first page ([`own_tool_reports_in_tx`]).
//! * **One request is one write.** Up to one row per kind, all with the request's key and body
//!   fingerprint, all in this transaction. Every refusal is returned before the first write. The same key
//!   with the same body answers again without writing; with another body it is a 409.
//! * **A line can be taken back by the one whose tool wrote it**, in the app, in an archived project too (ADR-0236
//!   D8): a secret may have slipped into it. Only a line; a status that moved and a link stay what happened. One who
//!   left the channel or the project cannot reach it any more, and then nobody is shown it.
//! * **Not a person's approval.** Nothing reads this table to allow anything (ADR-0222 증보 G4 · K5).

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use chrono::{DateTime, Utc};
use momo_auth::dev_token::DevIdentity;
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx;
use momo_db::PgConnection;
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::{
    ReportWorkItemRequest, WorkItemResponse, WorkItemToolReportDto, WorkItemToolReportRowDto,
};
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, workspace_scope, DbRejectable,
};
use crate::routes::work_item_events::CODE_WORK_ITEM_CLOSED;
use crate::routes::work_item_handoffs::settle_work_item_db;
use crate::routes::work_item_links::{
    attach_reported_link_in_tx, parse_link_url, tool_links_full_in_tx, ParsedLink, BAD_LINK_URL,
    CODE_TOOL_LINKS_FULL,
};
use crate::routes::work_item_take::{BAD_KEY, CODE_NOT_YOURS};
use crate::routes::work_items::{
    checked_text_no_cf, emit_work_item_changed_frame_in_tx, flow_view_in_tx, item_answer,
    item_for_redaction_in_tx, item_for_write_in_tx, item_seen_by_sql, parse_number, person_session,
    project_of, work_connection, ItemRow, Reach, CODE_STATE_FROM_STAGES, ITEM_COLUMNS,
};
use crate::AppState;

/// One line, the progress log's own limit and character rule.
pub const REPORT_TEXT_MAX_CHARS: usize = 200;
/// Reports one item takes per minute, REST and MCP together (K5 [추정]). The connection's write budget
/// is spent beside it.
pub const REPORTS_PER_ITEM_PER_MINUTE: u32 = 6;
/// Lines kept per item and author (K5 [추정]). The rows of one request go together.
pub const MAX_REPORT_ROWS_PER_AUTHOR: i64 = 200;

const BAD_REPORT: &str = "body must be {clientRequestId, openStatus?: planned|in_progress, text?, linkUrl?} with at least one of the last three and nothing else";
const BAD_REPORT_TEXT: &str =
    "text must be one line of 1...200 characters without control or invisible characters";
const TAKE_IT: &str =
    "a project's work item moves with its stages: take it with oort_me_work_take \
     (oort work take), and hand it on when its stage is done";
const TOO_MANY_LINKS: &str =
    "this work item holds 50 links from coding tools: report without the link, or have a person take one off in the app";
const LINE_NOT_FOUND: &str = "line not found";
const NOT_MY_ITEM: &str =
    "a developer connection reports only on a work item assigned to its owner";

/// A report body after its own checks, before any connection.
struct Report {
    key: String,
    open_status: Option<&'static str>,
    text: Option<String>,
    link: Option<ParsedLink>,
}

impl Report {
    fn checked(request: ReportWorkItemRequest) -> Result<Report, ApiError> {
        // As at the take (ADR-0236 D8): one connection's sessions share its keys.
        let key = Uuid::parse_str(&request.client_request_id)
            .map_err(|_| ApiError::bad_request(BAD_KEY))?
            .to_string();
        let open_status = match request.open_status.as_deref() {
            None => None,
            Some("planned") => Some("planned"),
            Some("in_progress") => Some("in_progress"),
            Some(_) => return Err(ApiError::bad_request(BAD_REPORT)),
        };
        let text = request
            .text
            .as_deref()
            .map(|raw| checked_text_no_cf(raw, REPORT_TEXT_MAX_CHARS, BAD_REPORT_TEXT))
            .transpose()?;
        let link = request
            .link_url
            .as_deref()
            .map(|raw| parse_link_url(raw).ok_or_else(|| ApiError::bad_request(BAD_LINK_URL)))
            .transpose()?;
        if open_status.is_none() && text.is_none() && link.is_none() {
            return Err(ApiError::bad_request(BAD_REPORT));
        }
        Ok(Report {
            key,
            open_status,
            text,
            link,
        })
    }

    /// The same normalized body has the same fingerprint, whichever door sent it.
    fn fingerprint(&self) -> String {
        let canonical = json!([
            "work-report-v1",
            self.open_status,
            self.text,
            self.link.as_ref().map(|link| &link.url),
        ]);
        momo_wire::signing::sha256_hex(canonical.to_string().as_bytes())
    }
}

/// `POST /v1/workspaces/{ws}/work-items/{number}/report`.
pub async fn report(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    dev: Option<Extension<DevIdentity>>,
    Path((workspace, number)): Path<(String, String)>,
    body: Result<Json<ReportWorkItemRequest>, JsonRejection>,
) -> Result<Json<WorkItemResponse>, ApiError> {
    let dev = work_connection(&principal, full, dev)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let Json(request) = body.map_err(|_| ApiError::bad_request(BAD_REPORT))?;
    let report = Report::checked(request)?;
    let caller = principal.member_id;
    let via_token = principal.token_id;
    let budget = state.clone();
    let connection = dev.clone();
    let (row, flow, line) = settle_work_item_db(
        "work_item_reports.report",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let row = match report_in_tx(
                    conn,
                    &budget,
                    workspace_id,
                    caller,
                    via_token,
                    &dev,
                    number,
                    &report,
                )
                .await?
                {
                    Ok(row) => row,
                    Err(refusal) => return Ok(Err(refusal)),
                };
                let line = load_tool_reports_in_tx(conn, workspace_id, caller, true, &[row.0])
                    .await?
                    .remove(&row.0);
                let flow = flow_view_in_tx(conn, workspace_id, &row).await?;
                Ok(Ok((row, flow, line)))
            })
        })
        .await,
    )?;
    // ADR-0222 증보 K2-6 · ADR-0243 D12: every work-item answer a connection gets is this one.
    let work_item = item_answer(
        row,
        &principal,
        Some(&connection),
        None,
        flow.as_ref(),
        line,
    );
    Ok(Json(WorkItemResponse { work_item }))
}

#[allow(clippy::too_many_arguments)]
async fn report_in_tx(
    conn: &mut PgConnection,
    state: &AppState,
    workspace_id: Uuid,
    caller: Uuid,
    via_token: Option<Uuid>,
    dev: &DevIdentity,
    number: i64,
    report: &Report,
) -> DbRejectable<ItemRow> {
    // ---- refusals first: nothing is written above the line below ----
    let reach = Reach::of(state.projects_enabled, Some(dev));
    let mut item = match item_for_write_in_tx(conn, workspace_id, reach, caller, number).await? {
        Ok(item) => item,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let role = momo_auth::active_workspace_role(conn, workspace_id, caller).await?;
    if caller != item.5 || !role.is_some_and(|r| r != momo_auth::WorkspaceRole::Guest) {
        return Ok(Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_NOT_YOURS,
            NOT_MY_ITEM,
        )));
    }
    if report.open_status.is_some() && project_of(&item).is_some() {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_STATE_FROM_STAGES,
            TAKE_IT,
        )));
    }
    let fingerprint = report.fingerprint();
    // The item row is locked, so two sends of one key are judged one after the other.
    let earlier: Option<String> = sqlx::query_scalar(
        "SELECT request_hash FROM work_item_tool_report \
          WHERE workspace_id = $1 AND work_item_id = $2 AND author_member_id = $3 \
            AND client_request_id = $4 LIMIT 1",
    )
    .bind(workspace_id)
    .bind(item.0)
    .bind(caller)
    .bind(&report.key)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(earlier) = earlier {
        return Ok(if earlier == fingerprint {
            Ok(item)
        } else {
            Err(ApiError::new(
                StatusCode::CONFLICT,
                "clientRequestId already used",
            ))
        });
    }
    if item.4 != "open" {
        return Ok(Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_WORK_ITEM_CLOSED,
            "work item is already closed",
        )));
    }
    if let Some(link) = &report.link {
        if tool_links_full_in_tx(conn, workspace_id, item.0, link).await? {
            return Ok(Err(ApiError::coded(
                StatusCode::CONFLICT,
                CODE_TOOL_LINKS_FULL,
                TOO_MANY_LINKS,
            )));
        }
    }
    if let Err(seconds) = spend_item_budget(state, item.0) {
        return Ok(Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "too many reports on this work item",
        )
        .with_retry_after(seconds)));
    }

    // ---- writes ----
    // The row lock is held, so this moment orders the item's lines; `now()` is when the
    // transaction began, which two waiting reports can have the other way round.
    let at: DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut *conn)
        .await?;
    let mut changed: Vec<&'static str> = Vec::new();
    let mut rows: Vec<(&'static str, Option<&str>, Option<Uuid>)> = Vec::new();
    if let Some(status) = report
        .open_status
        .filter(|s| item.13.as_deref() != Some(*s))
    {
        let sql = format!(
            "WITH w AS ( \
               UPDATE work_item SET open_status = $3, updated_at = now(), \
                      status_set_at = CASE WHEN created_via = 'run' THEN now() ELSE status_set_at END \
                WHERE workspace_id = $1 AND id = $2 \
               RETURNING * ) \
             SELECT {ITEM_COLUMNS} FROM w"
        );
        item = sqlx::query_as::<_, ItemRow>(&sql)
            .bind(workspace_id)
            .bind(item.0)
            .bind(status)
            .fetch_one(&mut *conn)
            .await?;
        changed.push("status");
        rows.push(("status", None, None));
    }
    if let Some(text) = report.text.as_deref() {
        rows.push(("note", Some(text), None));
    }
    if let Some(link) = &report.link {
        let attached = attach_reported_link_in_tx(conn, workspace_id, item.0, caller, link).await?;
        if let Some(id) = attached {
            changed.push("link");
            rows.push(("link", None, Some(id)));
        }
    }
    for (kind, body, link_id) in &rows {
        sqlx::query(
            "INSERT INTO work_item_tool_report (workspace_id, work_item_id, author_member_id, kind, \
                    body, link_id, client_request_id, request_hash, created_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        )
        .bind(workspace_id)
        .bind(item.0)
        .bind(caller)
        .bind(kind)
        .bind(body)
        .bind(link_id)
        .bind(&report.key)
        .bind(&fingerprint)
        .bind(at)
        .execute(&mut *conn)
        .await?;
    }
    if !rows.is_empty() {
        roll_in_tx(conn, workspace_id, item.0, caller).await?;
    }
    // A line alone leaves no frame and no work-item audit row: either would tell the room, or an
    // operator's log, when this person's tool was at work. The door's own `used` row is already there.
    if !changed.is_empty() {
        write_audit(
            conn,
            &AuditEntry::new(workspace_id, "work_item.reported")
                .by(caller)
                .via_token(via_token)
                .target("work_item", item.0)
                .with_schema(
                    "momo.work_item.reported.v1",
                    json!({
                        "connection_id": crate::dev_access::connection_id(dev),
                        "changed": changed,
                    }),
                ),
        )
        .await?;
        emit_work_item_changed_frame_in_tx(conn, workspace_id, item.0, item.1).await?;
    }
    Ok(Ok(item))
}

/// `DELETE …/work-items/{number}/tool-reports/{line}`: the person takes back a line their own tool left. Anyone
/// else's, and a line that is no note, are the 404 of one that does not exist.
pub async fn remove_line(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, number, line)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    person_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let number = parse_number(&number)?;
    let line = path_uuid(&line, "invalid line id")?;
    let caller = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let reach = Reach::App {
        projects: state.projects_enabled,
    };
    settle_work_item_db(
        "work_item_reports.remove_line",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let item = match item_for_redaction_in_tx(conn, workspace_id, reach, caller, number)
                    .await?
                {
                    Ok(item) => item,
                    Err(refusal) => return Ok(Err(refusal)),
                };
                let removed = sqlx::query(
                    "DELETE FROM work_item_tool_report \
                      WHERE workspace_id = $1 AND work_item_id = $2 AND id = $3 \
                        AND author_member_id = $4 AND kind = 'note'",
                )
                .bind(workspace_id)
                .bind(item.0)
                .bind(line)
                .bind(caller)
                .execute(&mut *conn)
                .await?;
                if removed.rows_affected() == 0 {
                    return Ok(Err(ApiError::not_found(LINE_NOT_FOUND)));
                }
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "work_item.report_removed")
                        .by(caller)
                        .via_token(via_token)
                        .target("work_item", item.0)
                        .with_schema(
                            "momo.work_item.report_removed.v1",
                            json!({ "number": item.1 }),
                        ),
                )
                .await?;
                // Others may have the line on their screen: they read the item again.
                emit_work_item_changed_frame_in_tx(conn, workspace_id, item.0, item.1).await?;
                Ok(Ok(()))
            })
        })
        .await,
    )?;
    Ok(StatusCode::NO_CONTENT)
}

/// Six a minute per item, from one counter for REST and MCP. Spent only after the caller proved to be
/// the assignee, so nobody else can use it up.
fn spend_item_budget(state: &AppState, work_item_id: Uuid) -> Result<(), u64> {
    let verdict = state.agent_port.limiter.check(
        &format!("work-report:{work_item_id}"),
        REPORTS_PER_ITEM_PER_MINUTE,
        Duration::from_secs(60),
    );
    if verdict.allowed {
        Ok(())
    } else {
        Err(verdict.retry_after_seconds.max(1))
    }
}

/// Keep the newest requests whose rows fit in [`MAX_REPORT_ROWS_PER_AUTHOR`]; never part of one.
async fn roll_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    author: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "DELETE FROM work_item_tool_report t USING ( \
           SELECT client_request_id, \
                  sum(count(*)) OVER (ORDER BY max(created_at) DESC, client_request_id) AS kept \
             FROM work_item_tool_report \
            WHERE workspace_id = $1 AND work_item_id = $2 AND author_member_id = $3 \
            GROUP BY client_request_id) old \
         WHERE t.workspace_id = $1 AND t.work_item_id = $2 AND t.author_member_id = $3 \
           AND t.client_request_id = old.client_request_id AND old.kept > $4",
    )
    .bind(workspace_id)
    .bind(work_item_id)
    .bind(author)
    .bind(MAX_REPORT_ROWS_PER_AUTHOR)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// 「지금」 한 줄 per item: the latest line the **current** assignee's tool left, while they can still see the item. Its
/// time goes only to the person who wrote it; a connection (`own_only`) gets nobody else's line at all (ADR-0216
/// D18-9). Only the writer may take a line back ([`remove_line`]), so one whose writer no longer reaches it is shown
/// to nobody; it is there again when they are.
pub(crate) async fn load_tool_reports_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: Uuid,
    own_only: bool,
    items: &[Uuid],
) -> Result<HashMap<Uuid, WorkItemToolReportDto>, sqlx::Error> {
    if items.is_empty() {
        return Ok(HashMap::new());
    }
    static SQL: LazyLock<String> = LazyLock::new(|| {
        format!(
            "SELECT DISTINCT ON (r.work_item_id) \
                    r.work_item_id, r.author_member_id, r.body, r.created_at \
               FROM work_item_tool_report r \
               JOIN work_item w \
                 ON w.workspace_id = r.workspace_id AND w.id = r.work_item_id \
                AND w.assignee_member_id = r.author_member_id \
              WHERE r.workspace_id = $1 AND r.work_item_id = ANY($2) AND r.kind = 'note' \
                AND (w.transferred_at IS NULL OR r.created_at > w.transferred_at) \
                AND (NOT $4 OR r.author_member_id = $3) AND {} \
              ORDER BY r.work_item_id, r.created_at DESC",
            item_seen_by_sql("w.assignee_member_id")
        )
    });
    let rows: Vec<(Uuid, Uuid, String, DateTime<Utc>)> = sqlx::query_as(SQL.as_str())
        .bind(workspace_id)
        .bind(items)
        .bind(viewer)
        .bind(own_only)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows
        .into_iter()
        .map(|(item, author, text, at)| {
            let reported_at_ms = (author == viewer).then(|| epoch_ms(at));
            (
                item,
                WorkItemToolReportDto {
                    text,
                    reported_at_ms,
                },
            )
        })
        .collect())
}

type OwnLineTuple = (Uuid, String, Option<String>, Option<Uuid>, DateTime<Utc>);

/// The reader's own lines on the item, oldest first; `None` when there is none — so the answer says
/// nothing about anyone else's.
pub(crate) async fn own_tool_reports_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    work_item_id: Uuid,
    viewer: Uuid,
) -> Result<Option<Vec<WorkItemToolReportRowDto>>, sqlx::Error> {
    let rows: Vec<OwnLineTuple> = sqlx::query_as(
        "SELECT r.id, r.kind, r.body, r.link_id, r.created_at FROM work_item_tool_report r \
           JOIN work_item w ON w.workspace_id = r.workspace_id AND w.id = r.work_item_id \
            AND (w.transferred_at IS NULL OR r.created_at > w.transferred_at) \
          WHERE r.workspace_id = $1 AND r.work_item_id = $2 AND r.author_member_id = $3 \
          ORDER BY r.created_at, array_position(ARRAY['status', 'note', 'link'], kind)",
    )
    .bind(workspace_id)
    .bind(work_item_id)
    .bind(viewer)
    .fetch_all(&mut *conn)
    .await?;
    let rows: Vec<WorkItemToolReportRowDto> = rows
        .into_iter()
        .map(|(id, kind, text, link_id, at)| WorkItemToolReportRowDto {
            id: id.to_string(),
            kind,
            text,
            link_id: link_id.map(|id| id.to_string()),
            created_at_ms: epoch_ms(at),
        })
        .collect();
    Ok((!rows.is_empty()).then_some(rows))
}
