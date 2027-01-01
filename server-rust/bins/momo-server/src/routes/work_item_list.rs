//! 업무 목록 거르기 (#7266, ADR-0222 증보 2026-12-14 H6 · H9 · D6) — `GET /v1/workspaces/{ws}/work-items`.
//!
//! ```text
//! GET …/work-items?view=mine|mine_or_confirm|team&assignee=&channel=&project=&doer=person|agent
//!                 &dot=none|working|approval&group=open|done&cursor=&limit=
//!                 → 200 {workItems: [{…, activity, now?}], counts, nextCursor?}
//! ```
//!
//! * **Every filter is SQL inside [`visible_item_sql`].** The page, the cursor and the counts are read by the
//!   same predicate, so a filtered-out row never takes a page slot and never moves the cursor.
//! * **A cursor belongs to its query.** A query other than the plain default carries a fingerprint of its
//!   view and filters in the cursor (`<fp>.<number>`); the default query keeps the bare number. A cursor
//!   minted by another query is a 400.
//! * **`activity` is the server's, per viewer.** `approval` = a pending, unexpired approval card of a run
//!   bound to the item, raised in a channel the viewer sits in, on a run in a channel the viewer sits in;
//!   else `working` = an unfinished run bound to the item in a channel the viewer sits in (ADR-0222 증보
//!   H6); else `none`. A closed item is `none`. A run or card the viewer cannot see lights nothing (H6 M4).
//! * **Who closed it, and when, only to those who own it.** On a row the viewer neither is assigned to
//!   nor registered, `closedAtMs` and `closedByMemberId` are left out unless the viewer is a workspace
//!   admin (H8 — no per-person close counts or times rebuilt from the done group).
//! * **Counts by state, never by person.** `counts.open` · `counts.done` use the same filters; when the team
//!   view is filtered to someone else's assignee the done count is left out and the done group is refused
//!   (H8 M6 — who closed how many is not handed out).
//! * **A project's items** (#8191, ADR-0236) are in the same list for a person who sees the project, and
//!   `project=` asks for one project's. One the caller cannot see reads like an unknown id: no row, no
//!   count. A proposal is listed and marked, and is in no count (D8). Who closed a project's item stays
//!   with its assignee and creator: a workspace admin has no wider view of a project.
//! * **「내 업무」 of the phone** (#8202, ADR-0236 D7 · D10) is `view=mine_or_confirm`: what is assigned to the
//!   viewer, and what waits for the viewer's own confirmation whoever it is assigned to. `mine` and `team`
//!   answer what they did. Only this view gives a row its [`WorkItemNowDto`], read in two statements however
//!   many rows the page has. A title in it comes through [`visible_item_sql`]; of an item the viewer cannot
//!   see, only that there is one is told, and its number goes out of `flow.needs` as well.
//! * One entry point, [`list_in_tx`], so the developer-connection list (ADR-0216 L15) passes the same
//!   predicate instead of a copy.

use std::collections::{HashMap, HashSet};

use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::{Extension, Json};
use momo_auth::{DevIdentity, Principal};
use momo_db::sqlx::{self, Row as _};
use momo_db::{DbError, PgConnection};
use uuid::Uuid;

use super::work_item_transfer::{reads_approval_sql, reads_run_sql};
use crate::auth::FullPersonSession;
use crate::dto::{
    WorkItemCountsDto, WorkItemListQuery, WorkItemListResponse, WorkItemListRowDto, WorkItemNowDto,
};
use crate::error::ApiError;
use crate::routes::shared::{agent_tenant_tx, workspace_scope, DbRejectable};
use crate::routes::work_item_flow::load_flow_views_in_tx;
use crate::routes::work_item_handoffs::{
    load_pending_handoffs_for_items_in_tx, settle_work_item_db,
};
use crate::routes::work_item_reports::load_tool_reports_in_tx;
use crate::routes::work_item_steps::WorkItemNeedDto;
use crate::routes::work_items::{
    item_answer, parse_number, project_of, visible_item_sql, work_session, ItemRow, Reach,
    DEFAULT_PAGE, ITEM_COLUMNS, MAX_PAGE,
};
use crate::AppState;

const MINE_WITH_ASSIGNEE: &str = "the assignee filter is only for the team view";
const DONE_OF_OTHERS: &str = "the done group is not listed by another person's assignee";
const BAD_CURSOR: &str = "invalid cursor";

// 옮기기 전에는 실행·승인 채널의 현재 멤버인지만 봐요(360 이전과 같아요).
// 옮긴 업무만 해당 글까지 읽을 수 있어야 해요.
fn activity_sql() -> String {
    let run = reads_run_sql("$2");
    let approval = reads_approval_sql("$2");
    format!("(CASE WHEN w.state <> 'open' THEN 'none'
        WHEN EXISTS (SELECT 1 FROM approval a
            JOIN agent_run r ON r.workspace_id = a.workspace_id AND r.id = a.run_id
            JOIN membership am ON am.workspace_id=a.workspace_id AND am.channel_id=a.channel_id
                AND am.member_id=$2 AND am.left_at IS NULL
            JOIN membership rm ON rm.workspace_id=r.workspace_id AND rm.channel_id=r.channel_id
                AND rm.member_id=$2 AND rm.left_at IS NULL
           WHERE a.workspace_id = w.workspace_id AND r.work_item_id = w.id AND a.status = 'pending'
             AND ($8::uuid[] IS NULL OR (a.channel_id = ANY($8) AND r.channel_id = ANY($8)))
             AND (a.expires_at IS NULL OR a.expires_at > now())
             AND (w.transferred_at IS NULL OR ({run} AND {approval}))) THEN 'approval'
        WHEN EXISTS (SELECT 1 FROM agent_run r
            JOIN membership rm ON rm.workspace_id=r.workspace_id AND rm.channel_id=r.channel_id
                AND rm.member_id=$2 AND rm.left_at IS NULL
           WHERE r.workspace_id = w.workspace_id AND r.work_item_id = w.id
             AND ($8::uuid[] IS NULL OR r.channel_id = ANY($8))
             AND r.status IN ('queued', 'running', 'awaiting_approval', 'paused') AND (w.transferred_at IS NULL OR {run})) THEN 'working'
        ELSE 'none' END)")
}

/// A project's item no person has accepted yet (ADR-0236 D8). Always false on a channel's item.
const PROPOSAL: &str = "(w.project_id IS NOT NULL AND w.accepted_at IS NULL)";

/// The project of the item `w` is not archived: nothing is answered in one that is.
const PROJECT_OPEN: &str = "EXISTS (SELECT 1 FROM project op \
   WHERE op.workspace_id = w.workspace_id AND op.id = w.project_id AND op.archived_at IS NULL)";

/// The open step of the item `w` waits for the viewer `$2` to confirm it (ADR-0236 D7): the rows of the
/// inbox's 「내 확인 차례」. Only beside [`visible_item_sql`], which judges the seat.
fn confirms_now() -> String {
    format!(
        "({PROJECT_OPEN} AND EXISTS (SELECT 1 FROM work_item_step cs \
            WHERE cs.workspace_id = w.workspace_id AND cs.work_item_id = w.id AND cs.ended_at IS NULL \
              AND cs.actor = 'person' AND cs.reviewer_member_id = $2))"
    )
}

/// The filters, shared by the page and the counts. `$3` view, `$4` assignee, `$5` channel, `$6` doer,
/// `$7` dot, `$8` connection channel restriction, `$9` project. 「내 작업」 is the assignee today; the participants join it with W9-A1's table.
fn filters(activity: &str) -> String {
    let run = reads_run_sql("$2");
    let confirms_now = confirms_now();
    format!(
        " AND ($3 = 'team' OR w.assignee_member_id = $2 \
               OR ($3 = 'mine_or_confirm' AND {confirms_now})) \
          AND ($4::uuid IS NULL OR w.assignee_member_id = $4) \
          AND ($5::uuid IS NULL OR w.home_channel_id = $5) \
          AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM agent_run r
            JOIN membership rm ON rm.workspace_id=r.workspace_id AND rm.channel_id=r.channel_id
                AND rm.member_id=$2 AND rm.left_at IS NULL
            WHERE r.workspace_id=w.workspace_id AND r.work_item_id=w.id
              AND ($8::uuid[] IS NULL OR r.channel_id=ANY($8)) AND (w.transferred_at IS NULL OR {run})) = ($6 = 'agent')) \
          AND ($7::text IS NULL OR {activity} = $7) \
          AND (w.project_id IS NOT NULL OR $8::uuid[] IS NULL OR w.home_channel_id = ANY($8)) \
          AND ($9::uuid IS NULL OR w.project_id = $9)"
    )
}

/// Whose items the list is of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum View {
    /// Every item the viewer sees.
    Team,
    /// Assigned to the viewer.
    Mine,
    /// ... or waiting for the viewer's confirmation now.
    MineOrConfirm,
}

impl View {
    const ALL: [&'static str; 3] = ["mine", "mine_or_confirm", "team"];

    /// The word of the query, of the cursor's fingerprint and of `$3` in [`filters`].
    fn name(self) -> &'static str {
        match self {
            View::Team => "team",
            View::Mine => "mine",
            View::MineOrConfirm => "mine_or_confirm",
        }
    }
}

/// A checked list query. Built only by [`parse_list_query`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ListFilter {
    pub view: View,
    pub assignee: Option<Uuid>,
    pub channel: Option<Uuid>,
    pub project: Option<Uuid>,
    pub doer: Option<&'static str>,
    pub dot: Option<&'static str>,
    pub done: bool,
    /// The done count is handed out (not a filter on someone else's assignee).
    pub done_countable: bool,
}

impl ListFilter {
    fn is_default(&self) -> bool {
        self.view == View::Team
            && self.assignee.is_none()
            && self.channel.is_none()
            && self.project.is_none()
            && self.doer.is_none()
            && self.dot.is_none()
            && !self.done
    }

    /// FNV-1a over the canonical query; it only tells queries apart, it guards nothing.
    fn fingerprint(&self) -> String {
        let mut canonical = format!(
            "v1|{}|{}|{}|{}|{}|{}",
            self.view.name(),
            self.assignee.map(|id| id.to_string()).unwrap_or_default(),
            self.channel.map(|id| id.to_string()).unwrap_or_default(),
            self.doer.unwrap_or(""),
            self.dot.unwrap_or(""),
            if self.done { "done" } else { "open" },
        );
        // Only when asked for, so every cursor handed out before this filter still reads.
        if let Some(project) = self.project {
            canonical.push_str(&format!("|project={project}"));
        }
        let hash = canonical.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
        });
        format!("{hash:016x}")
    }

    fn cursor_for(&self, number: i64) -> String {
        if self.is_default() {
            number.to_string()
        } else {
            format!("{}.{number}", self.fingerprint())
        }
    }

    fn parse_cursor(&self, raw: &str) -> Result<i64, ApiError> {
        let number = if self.is_default() {
            raw
        } else {
            let fingerprint = self.fingerprint();
            raw.strip_prefix(fingerprint.as_str())
                .and_then(|rest| rest.strip_prefix('.'))
                .ok_or_else(|| ApiError::bad_request(BAD_CURSOR))?
        };
        parse_number(number).map_err(|_| ApiError::bad_request(BAD_CURSOR))
    }
}

fn one_of(
    raw: Option<&str>,
    allowed: &[&'static str],
    name: &str,
) -> Result<Option<&'static str>, ApiError> {
    raw.map(|value| {
        allowed
            .iter()
            .find(|candidate| **candidate == value)
            .copied()
            .ok_or_else(|| {
                ApiError::bad_request(format!("{name} must be one of {}", allowed.join("|")))
            })
    })
    .transpose()
}

fn uuid_param(raw: Option<&str>, name: &str) -> Result<Option<Uuid>, ApiError> {
    raw.map(|value| {
        Uuid::parse_str(value).map_err(|_| ApiError::bad_request(format!("invalid {name}")))
    })
    .transpose()
}

/// Unknown keys are already refused by `deny_unknown_fields`; unknown values are refused here.
pub(crate) fn parse_list_query(
    query: &WorkItemListQuery,
    viewer: Uuid,
) -> Result<ListFilter, ApiError> {
    let view = match one_of(query.view.as_deref(), &View::ALL, "view")? {
        Some("mine") => View::Mine,
        Some("mine_or_confirm") => View::MineOrConfirm,
        _ => View::Team,
    };
    let assignee = uuid_param(query.assignee.as_deref(), "assignee")?;
    if view != View::Team && assignee.is_some() {
        return Err(ApiError::bad_request(MINE_WITH_ASSIGNEE));
    }
    let done = one_of(query.group.as_deref(), &["open", "done"], "group")? == Some("done");
    let done_countable = assignee.is_none_or(|id| id == viewer);
    if done && !done_countable {
        return Err(ApiError::bad_request(DONE_OF_OTHERS));
    }
    Ok(ListFilter {
        view,
        assignee,
        channel: uuid_param(query.channel.as_deref(), "channel")?,
        project: uuid_param(query.project.as_deref(), "project")?,
        doer: one_of(query.doer.as_deref(), &["person", "agent"], "doer")?,
        dot: one_of(
            query.dot.as_deref(),
            &["none", "working", "approval"],
            "dot",
        )?,
        done,
        done_countable,
    })
}

/// One page of the visible, filtered items with their dots, and the counts of the same scope.
pub(crate) async fn list_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: Uuid,
    filter: &ListFilter,
    reach: Reach<'_>,
    before: Option<i64>,
    limit: i64,
) -> DbRejectable<(Vec<(ItemRow, String)>, WorkItemCountsDto)> {
    let activity = activity_sql();
    let filters = filters(&activity);
    let visible = visible_item_sql(reach);
    let page_sql = format!(
        "SELECT {ITEM_COLUMNS}, {activity} AS activity {visible}{filters} \
           AND (CASE WHEN $10 THEN w.state <> 'open' ELSE w.state = 'open' END) \
           AND ($11::bigint IS NULL OR w.number < $11) \
         ORDER BY w.number DESC LIMIT $12"
    );
    let rows = sqlx::query(&page_sql)
        .bind(workspace_id)
        .bind(viewer)
        .bind(filter.view.name())
        .bind(filter.assignee)
        .bind(filter.channel)
        .bind(filter.doer)
        .bind(filter.dot)
        .bind(reach.channels())
        .bind(filter.project)
        .bind(filter.done)
        .bind(before)
        .bind(limit + 1)
        .fetch_all(&mut *conn)
        .await?;
    // Who closed it and when are handed to the assignee, the creator (등록한 사람) and a workspace
    // admin only, so a done group cannot be regrouped into per-person close counts and times (H8).
    let admin = momo_auth::active_workspace_role(conn, workspace_id, viewer)
        .await?
        .is_some_and(|role| role.is_admin());
    let mut page = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut item = <ItemRow as sqlx::FromRow<_>>::from_row(row)?;
        let admin = admin && project_of(&item).is_none();
        if !(admin || item.5 == viewer || item.9 == viewer) {
            item.11 = None;
            item.12 = None;
        }
        page.push((item, row.try_get::<String, _>("activity")?));
    }
    let count_sql = format!(
        "SELECT count(*) FILTER (WHERE w.state = 'open'), count(*) FILTER (WHERE w.state <> 'open') \
         {visible}{filters} AND NOT {PROPOSAL}"
    );
    let (open, done): (i64, i64) = sqlx::query_as(&count_sql)
        .bind(workspace_id)
        .bind(viewer)
        .bind(filter.view.name())
        .bind(filter.assignee)
        .bind(filter.channel)
        .bind(filter.doer)
        .bind(filter.dot)
        .bind(reach.channels())
        .bind(filter.project)
        .fetch_one(&mut *conn)
        .await?;
    let counts = WorkItemCountsDto {
        open,
        done: filter.done_countable.then_some(done),
    };
    Ok(Ok((page, counts)))
}

/// What one row of 「내 업무」 says beside its item, and the numbers in its `flow.needs` the viewer may read.
#[derive(Debug, Default)]
struct Now {
    row: WorkItemNowDto,
    seen_needs: HashSet<i64>,
}

/// [`Now`] of these project items of one page, all of them seen by `viewer`: two statements for all of them.
async fn load_now_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer: Uuid,
    reach: Reach<'_>,
    items: &[Uuid],
) -> Result<HashMap<Uuid, Now>, DbError> {
    if items.is_empty() {
        return Ok(HashMap::new());
    }
    // An approval card is not a turn here: who decides one is judged card by card, and `activity` says that
    // one waits (ADR-0222 H6).
    let sql = format!(
        "SELECT w.id, st.name AS stage_name, s.holder_member_id, s.holder_connection_id, \
                (w.state = 'open' AND ({} \
                   OR (w.halt IS NOT DISTINCT FROM 'ask' AND w.assignee_member_id = $2 AND {PROJECT_OPEN}))) AS your_turn \
           FROM work_item w \
           LEFT JOIN project_stage st ON st.workspace_id = w.workspace_id AND st.id = w.stage_id \
           LEFT JOIN work_item_step s \
             ON s.workspace_id = w.workspace_id AND s.work_item_id = w.id AND s.ended_at IS NULL \
          WHERE w.workspace_id = $1 AND w.id = ANY($3)",
        confirms_now()
    );
    let mut found = HashMap::with_capacity(items.len());
    for row in sqlx::query(&sql)
        .bind(workspace_id)
        .bind(viewer)
        .bind(items)
        .fetch_all(&mut *conn)
        .await?
    {
        let holder: Option<Uuid> = row.try_get("holder_member_id")?;
        let connection: Option<Uuid> = row.try_get("holder_connection_id")?;
        let now = Now {
            row: WorkItemNowDto {
                stage_name: row.try_get("stage_name")?,
                holder_member_id: holder.map(|id| id.to_string()),
                holder_connection_id: connection
                    .filter(|_| holder == Some(viewer))
                    .map(|id| id.to_string()),
                your_turn: row.try_get("your_turn")?,
                ..WorkItemNowDto::default()
            },
            ..Now::default()
        };
        found.insert(row.try_get::<Uuid, _>("id")?, now);
    }
    let sql = format!(
        "SELECT n.work_item_id, b.state, seen.number, seen.title \
           FROM work_item_need n \
           JOIN work_item b ON b.workspace_id = n.workspace_id AND b.id = n.needs_work_item_id \
           LEFT JOIN LATERAL (SELECT w.number, w.title {} AND w.id = b.id) seen ON true \
          WHERE n.workspace_id = $1 AND n.work_item_id = ANY($3) AND n.removed_at IS NULL \
          ORDER BY n.work_item_id, b.number",
        visible_item_sql(reach)
    );
    for row in sqlx::query(&sql)
        .bind(workspace_id)
        .bind(viewer)
        .bind(items)
        .fetch_all(&mut *conn)
        .await?
    {
        let Some(now) = found.get_mut(&row.try_get::<Uuid, _>("work_item_id")?) else {
            continue;
        };
        let state: String = row.try_get("state")?;
        let waits = state != "done";
        match (row.try_get("number")?, row.try_get("title")?) {
            (Some(number), Some(title)) => {
                now.seen_needs.insert(number);
                if waits {
                    now.row.waits_for.push(WorkItemNeedDto {
                        number,
                        title,
                        state,
                    });
                }
            }
            _ => now.row.waits_for_hidden |= waits,
        }
    }
    Ok(found)
}

/// `GET /v1/workspaces/{ws}/work-items` — app or work read scope (L15).
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    dev: Option<Extension<DevIdentity>>,
    Path(workspace): Path<String>,
    query: Result<Query<WorkItemListQuery>, QueryRejection>,
) -> Result<Json<WorkItemListResponse>, ApiError> {
    let dev = work_session(&principal, full, dev, false)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let Query(query) = query.map_err(|_| ApiError::bad_request("invalid query"))?;
    if dev.is_some()
        && (query.view.is_some()
            || query.assignee.is_some()
            || query.channel.is_some()
            || query.project.is_some()
            || query.doer.is_some()
            || query.dot.is_some()
            || query.group.is_some())
    {
        return Err(ApiError::bad_request("only cursor and limit are allowed"));
    }
    let viewer = principal.member_id;
    let filter = parse_list_query(&query, viewer)?;
    let before = query
        .cursor
        .as_deref()
        .map(|raw| filter.parse_cursor(raw))
        .transpose()?;
    let limit = match query.limit.as_deref() {
        None => DEFAULT_PAGE,
        Some(raw) => raw
            .parse::<i64>()
            .ok()
            .filter(|n| (1..=MAX_PAGE).contains(n))
            .ok_or_else(|| ApiError::bad_request("limit must be 1...100"))?,
    };
    let task_filter = filter.clone();
    let connection = dev.clone();
    let projects = state.projects_enabled;
    let (rows, counts, mut pending, flows, mut reports, mut now) = settle_work_item_db(
        "work_items.list",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let reach = Reach::of(projects, dev.as_ref());
                let (rows, counts) = match list_in_tx(
                    conn,
                    workspace_id,
                    viewer,
                    &task_filter,
                    reach,
                    before,
                    limit,
                )
                .await?
                {
                    Ok(found) => found,
                    Err(refusal) => return Ok(Err(refusal)),
                };
                let shown = || rows.iter().take(limit as usize).map(|(row, _)| row);
                let of_projects: Vec<Uuid> = shown()
                    .filter(|row| project_of(row).is_some())
                    .map(|row| row.0)
                    .collect();
                let mut flows = load_flow_views_in_tx(conn, workspace_id, &of_projects).await?;
                let now = if dev.is_none() && task_filter.view == View::MineOrConfirm {
                    let now =
                        load_now_in_tx(conn, workspace_id, viewer, reach, &of_projects).await?;
                    for (item, flow) in &mut flows {
                        let seen = now.get(item).map(|now| &now.seen_needs);
                        flow.needs
                            .retain(|(number, _)| seen.is_some_and(|seen| seen.contains(number)));
                    }
                    Some(now)
                } else {
                    None
                };
                let ids: Vec<Uuid> = shown().map(|row| row.0).collect();
                let reports =
                    load_tool_reports_in_tx(conn, workspace_id, viewer, dev.is_some(), &ids)
                        .await?;
                if dev.is_some() {
                    return Ok(Ok((rows, counts, Default::default(), flows, reports, None)));
                }
                let pending =
                    load_pending_handoffs_for_items_in_tx(conn, workspace_id, &ids).await?;
                Ok(Ok((rows, counts, pending, flows, reports, now)))
            })
        })
        .await,
    )?;
    let more = rows.len() as i64 > limit;
    let work_items: Vec<WorkItemListRowDto> = rows
        .into_iter()
        .take(limit as usize)
        .map(|(row, activity)| {
            let handoff = pending.remove(&row.0);
            let flow = flows.get(&row.0);
            let report = reports.remove(&row.0);
            // A channel's item stands in no flow: it is in the view, and there is nothing to say.
            let now = now
                .as_mut()
                .map(|now| now.remove(&row.0).unwrap_or_default().row);
            let item = item_answer(row, &principal, connection.as_ref(), handoff, flow, report);
            WorkItemListRowDto {
                item,
                activity,
                now,
            }
        })
        .collect();
    let next_cursor = more
        .then(|| {
            work_items
                .last()
                .map(|row| filter.cursor_for(row.item.number))
        })
        .flatten();
    Ok(Json(WorkItemListResponse {
        work_items,
        counts,
        next_cursor,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dto::WorkItemDto;
    use std::collections::BTreeSet;

    fn parsed(raw: &str) -> Result<WorkItemListQuery, QueryRejection> {
        let uri: axum::http::Uri = format!("/w?{raw}").parse().unwrap();
        Query::<WorkItemListQuery>::try_from_uri(&uri).map(|Query(q)| q)
    }

    fn query(pairs: &[(&str, &str)]) -> WorkItemListQuery {
        let raw: String = pairs.iter().map(|(k, v)| format!("{k}={v}&")).collect();
        parsed(&raw).expect("a known key")
    }

    /// 담당 거르기는 「팀 작업」에서만: `mine` · `mine_or_confirm` + `assignee` is a 400, `team` + `assignee` is not.
    #[test]
    fn the_assignee_filter_is_refused_in_my_view() {
        let me = Uuid::new_v4();
        let other = Uuid::new_v4().to_string();
        for view in ["mine", "mine_or_confirm"] {
            let mine = parse_list_query(&query(&[("view", view), ("assignee", &other)]), me);
            assert_eq!(mine.unwrap_err().message, MINE_WITH_ASSIGNEE, "{view}");
        }
        let team = parse_list_query(&query(&[("view", "team"), ("assignee", &other)]), me).unwrap();
        assert_eq!(team.assignee, Some(other.parse().unwrap()));
        assert!(
            !team.done_countable,
            "someone else's assignee hides the done count"
        );
        let done = parse_list_query(&query(&[("assignee", &other), ("group", "done")]), me);
        assert_eq!(done.unwrap_err().message, DONE_OF_OTHERS);
        let own = parse_list_query(
            &query(&[("assignee", &me.to_string()), ("group", "done")]),
            me,
        );
        assert!(own.unwrap().done_countable);
        for (key, bad) in [
            ("view", "all"),
            ("doer", "bot"),
            ("dot", "red"),
            ("group", "x"),
            ("channel", "1"),
        ] {
            assert!(
                parse_list_query(&query(&[(key, bad)]), me).is_err(),
                "{key}={bad}"
            );
        }
        assert!(parsed("due=overdue").is_err(), "an unknown key is refused");
    }

    /// A cursor is bound to the query that minted it; the default query keeps the bare number.
    #[test]
    fn a_cursor_from_another_query_is_refused() {
        let me = Uuid::new_v4();
        let plain = parse_list_query(&query(&[]), me).unwrap();
        let working = parse_list_query(&query(&[("dot", "working")]), me).unwrap();
        let approval = parse_list_query(&query(&[("dot", "approval")]), me).unwrap();
        assert_eq!(plain.cursor_for(7), "7");
        let minted = working.cursor_for(7);
        assert_eq!(working.parse_cursor(&minted).unwrap(), 7);
        assert!(approval.parse_cursor(&minted).is_err());
        assert!(plain.parse_cursor(&minted).is_err());
        assert!(working.parse_cursor("7").is_err());
        assert!(working
            .parse_cursor(&format!("{}.0", working.fingerprint()))
            .is_err());
    }

    /// The cursors handed out before `mine_or_confirm` existed still read, and it takes none of them (#8202).
    #[test]
    fn the_new_view_leaves_the_old_cursors_alone() {
        let me = Uuid::new_v4();
        let of = |raw: &[(&str, &str)]| parse_list_query(&query(raw), me).unwrap();
        let mine = of(&[("view", "mine")]);
        assert_eq!(mine.cursor_for(7), "72729e8cbd9e0b55.7");
        let working = of(&[("view", "team"), ("dot", "working")]);
        assert_eq!(working.cursor_for(7), "fdb260e814864e94.7");
        let confirm = of(&[("view", "mine_or_confirm")]);
        assert_eq!(
            confirm.parse_cursor(&confirm.cursor_for(7)).unwrap(),
            7,
            "its own"
        );
        for other in ["7".to_string(), mine.cursor_for(7)] {
            assert!(confirm.parse_cursor(&other).is_err(), "{other}");
        }
        assert!(mine.parse_cursor(&confirm.cursor_for(7)).is_err());
    }

    fn keys(value: &serde_json::Value) -> BTreeSet<String> {
        value.as_object().unwrap().keys().cloned().collect()
    }

    /// D6 · H9 · ADR-0220 P4: the list hands out these fields and no other — no elapsed time, no
    /// handled count, no rank, no last-activity time, nothing counted per person. `now` is held to the same.
    #[test]
    fn the_list_response_carries_no_time_count_or_rank_per_person() {
        let id = Uuid::new_v4().to_string();
        let item = WorkItemDto {
            created_via: Some("dev".into()),
            closed_via: None,
            title_source: Some("message".into()),
            id: id.clone(),
            number: 1,
            title: "t".into(),
            home_channel_id: Some(id.clone()),
            project_id: None,
            priority: None,
            proposal: false,
            state: "done".into(),
            assignee_member_id: id.clone(),
            doer_member_id: Some(id.clone()),
            requested_by_member_id: id.clone(),
            on_behalf_of_member_id: id.clone(),
            created_by_member_id: id.clone(),
            created_at_ms: Some(1),
            closed_at_ms: Some(2),
            closed_by_member_id: Some(id.clone()),
            open_status: Some("planned".into()),
            due_date: Some("2026-12-14".into()),
            description: Some("d".into()),
            pending_handoff: None,
            milestone_id: None,
            flow: None,
            tool_report: Some(crate::dto::WorkItemToolReportDto {
                text: "r".into(),
                reported_at_ms: None,
            }),
        };
        let page = serde_json::to_value(WorkItemListResponse {
            work_items: vec![WorkItemListRowDto {
                item,
                activity: "none".into(),
                now: Some(WorkItemNowDto {
                    stage_name: Some("확인".into()),
                    holder_member_id: Some(id.clone()),
                    holder_connection_id: Some(id.clone()),
                    waits_for: vec![WorkItemNeedDto {
                        number: 2,
                        title: "t".into(),
                        state: "open".into(),
                    }],
                    waits_for_hidden: true,
                    your_turn: true,
                }),
            }],
            counts: WorkItemCountsDto {
                open: 1,
                done: Some(1),
            },
            next_cursor: Some("1".into()),
        })
        .unwrap();
        let expect = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<BTreeSet<_>>();
        assert_eq!(keys(&page), expect(&["workItems", "counts", "nextCursor"]));
        assert_eq!(keys(&page["counts"]), expect(&["open", "done"]));
        let now = &page["workItems"][0]["now"];
        assert_eq!(
            keys(now),
            expect(&[
                "stageName",
                "holderMemberId",
                "holderConnectionId",
                "waitsFor",
                "waitsForHidden",
                "yourTurn",
            ])
        );
        assert_eq!(
            keys(&now["waitsFor"][0]),
            expect(&["number", "title", "state"])
        );
        assert_eq!(
            keys(&page["workItems"][0]),
            expect(&[
                "id",
                "number",
                "title",
                "homeChannelId",
                "state",
                "assigneeMemberId",
                "doerMemberId",
                "requestedByMemberId",
                "onBehalfOfMemberId",
                "createdByMemberId",
                "createdAtMs",
                "createdVia",
                "closedVia",
                "titleSource",
                "closedAtMs",
                "closedByMemberId",
                "openStatus",
                "dueDate",
                "description",
                "toolReport",
                "activity",
                "now",
            ])
        );
        // #8080 (ADR-0222 증보 K5): what someone else's coding tool last said, never when.
        assert_eq!(keys(&page["workItems"][0]["toolReport"]), expect(&["text"]));
    }
}
