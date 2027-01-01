//! ADR-0236 WV-7. 확인한 업무를 한 거래에서 옮겨요.
use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_auth::{project_seat, Principal};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use super::project_news::ELIGIBLE_CHANNEL;
use super::projects::project_people_in_tx;
use super::shared::{agent_tenant_tx, path_uuid, workspace_scope, DbRejectable};
use super::work_item_flow::{
    load_flow_in_tx, load_standing_in_tx, stand_in_tx, EndedBy, FlowStage, Goal, Place,
};
use super::work_item_handoffs::settle_work_item_db;
use super::work_items::{
    checked_title, emit_work_item_changed_frame_in_tx, item_seen_by_sql, person_session, NOT_FOUND,
};
use crate::{auth::FullPersonSession, error::ApiError, AppState};

const BAD: &str = "invalid work item transfer";
type Answer = (StatusCode, Json<Value>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    preview: bool,
    channel_id: Uuid,
    project_id: Uuid,
    #[serde(default, deserialize_with = "present")]
    numbers: Option<Vec<i64>>,
    #[serde(default, deserialize_with = "present")]
    keep_in_channel: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    new_viewer_ids: Option<Vec<Uuid>>,
    #[serde(default, deserialize_with = "present")]
    items: Option<Vec<Confirmation>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Confirmation {
    number: i64,
    text_version: String,
    #[serde(deserialize_with = "required_date")]
    due_date: Option<chrono::NaiveDate>,
    link_ids: Vec<Uuid>,
    #[serde(default, deserialize_with = "present")]
    title: Option<String>,
}

fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

fn required_date<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<chrono::NaiveDate>, D::Error> {
    Option::<String>::deserialize(d)?
        .map(|v| super::work_items::checked_due_date(&v).map_err(|_| serde::de::Error::custom(BAD)))
        .transpose()
}

fn unique<T: Ord>(values: &mut [T]) -> bool {
    values.sort_unstable();
    !values.windows(2).any(|pair| pair[0] == pair[1])
}

impl Request {
    fn validate(&mut self) -> Result<Vec<i64>, ApiError> {
        let bad = || ApiError::bad_request(BAD);
        let mut numbers = match (
            &mut self.numbers,
            &mut self.items,
            &mut self.new_viewer_ids,
            self.keep_in_channel,
            self.preview,
        ) {
            (Some(ns), None, None, None, true) => std::mem::take(ns),
            (None, Some(items), Some(viewers), Some(_), false) => {
                if !unique(viewers) {
                    return Err(bad());
                }
                for item in items.iter_mut() {
                    if !unique(&mut item.link_ids) || item.text_version.is_empty() {
                        return Err(bad());
                    }
                    if let Some(title) = &item.title {
                        item.title = Some(checked_title(title)?);
                    }
                }
                items.iter().map(|i| i.number).collect()
            }
            _ => return Err(bad()),
        };
        if !(1..=50).contains(&numbers.len()) || !unique(&mut numbers) || numbers[0] < 1 {
            return Err(bad());
        }
        Ok(numbers)
    }
}

fn missing() -> ApiError {
    ApiError::not_found(NOT_FOUND)
}

pub async fn transfer(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    body: Result<Json<Request>, JsonRejection>,
) -> Result<Answer, ApiError> {
    person_session(&principal, full)?;
    let ws = workspace_scope(&workspace, &principal)?;
    if !state.projects_enabled {
        return Err(missing());
    }
    let Json(mut request) = body.map_err(|_| ApiError::bad_request(BAD))?;
    let numbers = request.validate()?;
    let preview = request.preview;
    let outcome = momo_db::with_tenant_tx_prelude(
        &state.pool,
        ws,
        move |conn| {
            Box::pin(async move {
                if preview {
                    return momo_messaging::begin_preview_snapshot(conn).await;
                }
                sqlx::query("SET LOCAL lock_timeout = '2s'")
                    .execute(&mut *conn)
                    .await?;
                // 나가기·내보내기와 같은 순서로, 행을 잡기 전에 멤버십 변경과 직렬화해요.
                momo_settings::lock_membership_state_shared(conn, ws).await
            })
        },
        |_| Box::pin(async { Ok(()) }),
        move |conn| {
            Box::pin(transfer_in_tx(
                conn,
                ws,
                principal.member_id,
                request,
                numbers,
            ))
        },
    )
    .await;
    settle_work_item_db("work_item.transfer", outcome)
}

struct BeforeLock {
    eligible: bool,
    assigned_to_me: bool,
}

// 확인 요청만 잠가요. 프로젝트 명단을 고정하고 채널 멤버십 → 멤버 → 업무 순서로 잡아요.
async fn lock_batch(
    conn: &mut PgConnection,
    ws: Uuid,
    me: Uuid,
    req: &Request,
    numbers: &[i64],
) -> Result<Option<BeforeLock>, sqlx::Error> {
    // 잠금을 기다리는 동안 자격이 바뀌면 새로 읽게 해요. 허용 여부는 잠근 뒤 다시 판단해요.
    let channel = sqlx::query_as::<_, (bool, bool)>(&format!(
        "SELECT {ELIGIBLE_CHANNEL},
            (SELECT count(*) FROM work_item w WHERE w.workspace_id=$1 AND w.home_channel_id=c.id
                AND w.number=ANY($4) AND w.assignee_member_id=$2)=cardinality($4)
        FROM channel c
        JOIN membership ms ON ms.workspace_id=c.workspace_id
        AND ms.channel_id=c.id AND ms.member_id=$2 AND ms.left_at IS NULL
        WHERE c.workspace_id=$1 AND c.id=$3"
    ))
    .bind(ws)
    .bind(me)
    .bind(req.channel_id)
    .bind(numbers)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((eligible, assigned_to_me)) = channel else {
        return Ok(None);
    };
    let project = sqlx::query(&format!(
        "SELECT p.id {} AND p.id=$3 FOR SHARE OF p",
        project_seat::visible_project_sql("$2")
    ))
    .bind(ws)
    .bind(me)
    .bind(req.project_id)
    .fetch_optional(&mut *conn)
    .await?;
    if project.is_none() {
        return Ok(None);
    }
    sqlx::query(
        "SELECT member_id FROM membership WHERE workspace_id=$1 AND channel_id=$2
         AND member_id IN (SELECT member_id FROM project_member WHERE workspace_id=$1 AND project_id=$3)
         ORDER BY member_id FOR SHARE",
    )
    .bind(ws)
    .bind(req.channel_id)
    .bind(req.project_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "SELECT pm.member_id FROM project_member pm
        JOIN member m ON m.workspace_id=pm.workspace_id AND m.id=pm.member_id
        JOIN workspace_membership wm ON wm.workspace_id=m.workspace_id AND wm.member_id=m.id
        WHERE pm.workspace_id=$1 AND pm.project_id=$2 AND pm.left_at IS NULL
        ORDER BY pm.member_id FOR SHARE OF pm,m,wm",
    )
    .bind(ws)
    .bind(req.project_id)
    .execute(&mut *conn)
    .await?;
    let ids: Vec<Uuid> = sqlx::query_scalar(&format!(
        "SELECT w.id FROM work_item w WHERE w.workspace_id=$1
        AND w.number=ANY($3) AND {} ORDER BY w.id FOR NO KEY UPDATE OF w",
        item_seen_by_sql("$2")
    ))
    .bind(ws)
    .bind(me)
    .bind(numbers)
    .fetch_all(&mut *conn)
    .await?;
    if ids.len() != numbers.len() {
        return Ok(None);
    }
    // 업무를 기다릴 때는 글 보내기를 막지 않아요. 정책이 있으면 두 행 모두
    // SHARE로 보호해도 보관과 기밀 변경을 막고, 글의 FK 검사(KEY SHARE)는 통과해요.
    let policy = sqlx::query(
        "SELECT c.id FROM channel c JOIN channel_file_policy fp
           ON fp.workspace_id=c.workspace_id AND fp.channel_id=c.id
         WHERE c.workspace_id=$1 AND c.id=$2 FOR SHARE OF c,fp",
    )
    .bind(ws)
    .bind(req.channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    if policy.is_none() {
        // 첫 정책 INSERT의 FK 검사를 막으려면 UPDATE가 필요해요.
        // 그 사이 먼저 생긴 정책도 새 스냅샷에서 잡아요.
        sqlx::query("SELECT id FROM channel WHERE workspace_id=$1 AND id=$2 FOR UPDATE")
            .bind(ws)
            .bind(req.channel_id)
            .execute(&mut *conn)
            .await?;
        sqlx::query(
            "SELECT channel_id FROM channel_file_policy
        WHERE workspace_id=$1 AND channel_id=$2 FOR SHARE",
        )
        .bind(ws)
        .bind(req.channel_id)
        .execute(&mut *conn)
        .await?;
    }
    Ok(Some(BeforeLock {
        eligible,
        assigned_to_me,
    }))
}

async fn transfer_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    me: Uuid,
    req: Request,
    numbers: Vec<i64>,
) -> DbRejectable<Answer> {
    let (home, project) = (req.channel_id, req.project_id);
    let before = if req.preview {
        None
    } else {
        let Some(before) = lock_batch(conn, ws, me, &req, &numbers).await? else {
            return Ok(Err(missing()));
        };
        Some(before)
    };
    let channel = sqlx::query(&format!(
        "SELECT c.kind::text AS kind, {ELIGIBLE_CHANNEL} AS eligible,
        p.team, p.admin
        FROM channel c CROSS JOIN (SELECT p.state='active' AND p.personal_owner_id IS NULL AS team,
            wm.role IN ('owner','admin') AS admin {} AND p.id=$3) p
        WHERE c.workspace_id=$1 AND c.id=$4 AND EXISTS (SELECT 1 FROM membership ms
        WHERE ms.workspace_id=$1 AND ms.channel_id=$4
        AND ms.member_id=$2 AND ms.left_at IS NULL AND ms.role<>'guest')",
        project_seat::visible_project_sql("$2")
    ))
    .bind(ws)
    .bind(me)
    .bind(project)
    .bind(home)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(channel) = channel else {
        return Ok(Err(missing()));
    };
    let rows = sqlx::query(&format!(
        "SELECT w.id,w.number,w.title,w.description,w.due_on,w.title_source,w.assignee_member_id,
        w.home_channel_id,w.origin_channel_id,w.project_id,w.state,
        EXISTS (SELECT 1 FROM work_item_handoff h WHERE h.workspace_id=$1
            AND h.work_item_id=w.id AND h.status='pending') AS pending,
        ARRAY(SELECT l.id FROM work_item_link l WHERE l.workspace_id=$1 AND l.work_item_id=w.id
            AND l.detached_at IS NULL ORDER BY l.id) AS links,
        ARRAY(SELECT l.url FROM work_item_link l WHERE l.workspace_id=$1 AND l.work_item_id=w.id
            AND l.detached_at IS NULL ORDER BY l.id) AS urls
        FROM work_item w WHERE w.workspace_id=$1 AND w.number=ANY($3) AND {} ORDER BY w.number",
        item_seen_by_sql("$2")
    ))
    .bind(ws)
    .bind(me)
    .bind(&numbers)
    .fetch_all(&mut *conn)
    .await?;
    if rows.len() != numbers.len() {
        return Ok(Err(missing()));
    }
    let moved = || (StatusCode::OK, Json(json!({"movedNumbers":numbers})));
    let conflict = |number: i64, reason: &str| {
        (
            StatusCode::CONFLICT,
            Json(json!({"errors":[{"number":number,"reason":reason}]})),
        )
    };
    if before.as_ref().is_some_and(|b| b.eligible) && !channel.try_get::<bool, _>("eligible")? {
        return Ok(Err(missing()));
    }
    if !channel.try_get::<bool, _>("eligible")? || !channel.try_get::<bool, _>("team")? {
        return Ok(Err(ApiError::forbidden("transfer not allowed")));
    }
    let mut already = Vec::new();
    for row in &rows {
        let number = row.try_get("number")?;
        if let Some(dest) = row.try_get::<Option<Uuid>, _>("project_id")? {
            if dest != project || row.try_get::<Option<Uuid>, _>("origin_channel_id")? != Some(home)
            {
                return Ok(Ok(conflict(number, "destination_changed")));
            }
            already.push(number);
        } else if row.try_get::<Uuid, _>("home_channel_id")? != home {
            return Ok(Err(ApiError::forbidden("transfer not allowed")));
        }
    }
    if already.len() == rows.len() && !req.preview {
        return Ok(Ok(moved()));
    }
    if let Some(number) = already.first() {
        return Ok(Ok(conflict(*number, "already_transferred")));
    }
    let members = project_people_in_tx(conn, ws, project).await?;
    let people: Vec<(Uuid, String)> = sqlx::query_as(&format!(
        "SELECT person.id,person.display_name FROM member person
          WHERE person.workspace_id=$1 AND person.id=ANY($2)
            AND EXISTS (SELECT 1 FROM work_item w WHERE w.workspace_id=$1
                 AND w.number=ANY($3) AND NOT {}) ORDER BY person.id",
        item_seen_by_sql("person.id")
    ))
    .bind(ws)
    .bind(&members)
    .bind(&numbers)
    .fetch_all(&mut *conn)
    .await?;
    let viewers: Vec<_> = people.iter().map(|p| p.0).collect();
    let flow = load_flow_in_tx(conn, ws, project).await?;
    // 자격을 모두 확인하기 전에는 어느 번호가 막혔는지 말하지 않아요.
    if !channel.try_get::<bool, _>("admin")? {
        for row in &rows {
            if me != row.try_get::<Uuid, _>("assignee_member_id")? {
                if before.as_ref().is_some_and(|b| b.assigned_to_me) {
                    return Ok(Err(missing()));
                }
                return Ok(Err(ApiError::forbidden("transfer not allowed")));
            }
        }
    }
    let mut summary = Vec::new();
    let mut ready = Vec::new();
    for row in &rows {
        let number: i64 = row.try_get("number")?;
        let assignee: Uuid = row.try_get("assignee_member_id")?;
        let reason = if row.try_get::<&str, _>("state")? != "open" {
            Some("closed")
        } else if row.try_get("pending")? {
            Some("handoff_pending")
        } else if !members.contains(&assignee) {
            Some("assignee_missing")
        } else if flow.is_empty() {
            Some("no_first_stage")
        } else if req.new_viewer_ids.as_ref().is_some_and(|v| v != &viewers) {
            Some("viewers_changed")
        } else {
            None
        };
        if let Some(reason) = reason {
            return Ok(Ok(conflict(number, reason)));
        }
        let mut title: String = row.try_get("title")?;
        let description: Option<String> = row.try_get("description")?;
        let due: Option<chrono::NaiveDate> = row.try_get("due_on")?;
        let links: Vec<Uuid> = row.try_get("links")?;
        let needs_title = row.try_get::<Option<&str>, _>("title_source")? == Some("removed");
        // 확인 요청에는 담당 칸이 없어서 본 판에 담당도 함께 묶어요.
        let version = momo_wire::signing::sha256_hex(
            json!([title, description, assignee, needs_title])
                .to_string()
                .as_bytes(),
        );
        if let Some(items) = &req.items {
            let Some(item) = items.iter().find(|i| i.number == number) else {
                return Ok(Err(ApiError::bad_request(BAD)));
            };
            if item.text_version != version || item.due_date != due || item.link_ids != links {
                return Ok(Ok(conflict(number, "confirmation_changed")));
            }
            if item.title.is_some() != needs_title {
                return Ok(Err(ApiError::bad_request(BAD)));
            }
            if let Some(replacement) = &item.title {
                title.clone_from(replacement);
            }
            ready.push(Ready {
                id: row.try_get("id")?,
                number,
                assignee,
                title,
            });
        } else {
            let urls: Vec<String> = row.try_get("urls")?;
            let links: Vec<_> = links
                .into_iter()
                .zip(urls)
                .map(|(id, url)| json!({"id":id,"url":url}))
                .collect();
            summary.push(json!({"number":number,"title":(!needs_title).then_some(title),"description":description,
                "dueDate":due.map(|d|d.to_string()),"links":links,"assigneeMemberId":assignee,"titleRequired":needs_title,"textVersion":version}));
        }
    }
    if req.preview {
        let new_viewers: Vec<_> = people
            .iter()
            .map(|p| json!({"id":p.0,"name":p.1}))
            .collect();
        return Ok(Ok((
            StatusCode::OK,
            Json(json!({"items":summary,"newViewers":new_viewers,
            "newViewerCount":viewers.len(),"isPrivate":channel.try_get::<&str,_>("kind")?=="private"})),
        )));
    }
    move_all(conn, ws, me, &req, &members, &flow, ready).await?;
    Ok(Ok(moved()))
}

struct Ready {
    id: Uuid,
    number: i64,
    assignee: Uuid,
    title: String,
}

// 이 지점부터는 실패하면 거래 전체를 되돌려요.
async fn move_all(
    conn: &mut PgConnection,
    ws: Uuid,
    me: Uuid,
    req: &Request,
    members: &[Uuid],
    flow: &[FlowStage],
    ready: Vec<Ready>,
) -> Result<(), DbError> {
    let (home, project) = (req.channel_id, req.project_id);
    let keep = req.keep_in_channel.ok_or(sqlx::Error::RowNotFound)?;
    let batch = Uuid::new_v4();
    for Ready {
        id,
        number,
        assignee,
        title,
    } in ready
    {
        sqlx::query(
            "UPDATE work_item w SET origin_channel_id=home_channel_id, home_channel_id=NULL,
            project_id=$3, title=$4, keep_in_channel=CASE WHEN $5 THEN $4 END,
            origin_last_event_seq=COALESCE((SELECT last_seq FROM work_item_event_counter
                WHERE workspace_id=$1 AND work_item_id=$2),0),
            origin_title_message_seq=title_message_seq, title_source=NULL, title_message_id=NULL,
            title_message_seq=NULL, doer_member_id=NULL, open_status=NULL,
            transferred_at=clock_timestamp(), accepted_at=now(), updated_at=now(),
            status_set_at=CASE WHEN created_via='run' THEN now() END,
            assignee_accepted_at=CASE WHEN assignee_member_id=$6 THEN now() END
            WHERE w.workspace_id=$1 AND w.id=$2 AND w.home_channel_id=$7 RETURNING w.id",
        )
        .bind(ws)
        .bind(id)
        .bind(project)
        .bind(title)
        .bind(keep)
        .bind(me)
        .bind(home)
        .fetch_one(&mut *conn)
        .await?;
        sqlx::query(
            "DELETE FROM work_item_participant
            WHERE workspace_id=$1 AND work_item_id=$2 AND NOT(member_id=ANY($3))",
        )
        .bind(ws)
        .bind(id)
        .bind(members)
        .execute(&mut *conn)
        .await?;
        let standing = load_standing_in_tx(conn, ws, id)
            .await?
            .ok_or(sqlx::Error::RowNotFound)?;
        let place = stand_in_tx(
            conn,
            ws,
            &standing,
            flow,
            Goal::First,
            EndedBy::app(me),
            false,
        )
        .await?;
        if place != Place::Stage(0) {
            return Err(DbError::from(sqlx::Error::RowNotFound));
        }
        write_audit(
            conn,
            &AuditEntry::new(ws, "work_item.transferred_to_project")
                .by(me)
                .about(assignee)
                .target("work_item", id)
                .with_schema(
                    "momo.work_item.transferred_to_project.v1",
                    json!({
                        "number": number,
                        "origin_channel_id": home,
                        "project_id": project,
                        "keep_in_channel": keep,
                        "batch_id": batch
                    }),
                ),
        )
        .await?;
        emit_work_item_changed_frame_in_tx(conn, ws, id, number).await?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Page {
    cursor: Option<i64>,
}

pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
    query: Result<Query<Page>, QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    person_session(&principal, full)?;
    let ws = workspace_scope(&workspace, &principal)?;
    if !state.projects_enabled {
        return Err(missing());
    }
    let channel = path_uuid(&channel, BAD)?;
    let Query(page) = query.map_err(|_| ApiError::bad_request(BAD))?;
    if page.cursor.is_some_and(|n| n < 1) {
        return Err(ApiError::bad_request(BAD));
    }
    // 같은 문장에서 자격과 줄을 읽어요. 왼쪽 조인으로 빈 목록과 못 보는 채널을 갈라요.
    let sql = format!(
        "SELECT w.number,w.keep_in_channel,
        CASE WHEN w.state<>'open' THEN w.state
             WHEN w.open_status='in_progress' THEN 'inProgress' ELSE 'planned' END
        FROM channel c JOIN membership ms ON ms.workspace_id=c.workspace_id AND ms.channel_id=c.id
        JOIN member m ON m.workspace_id=ms.workspace_id AND m.id=ms.member_id
        JOIN workspace_membership wm ON wm.workspace_id=m.workspace_id AND wm.member_id=m.id
        LEFT JOIN work_item w ON w.workspace_id=c.workspace_id AND w.origin_channel_id=c.id
            AND w.keep_in_channel IS NOT NULL AND ($4::bigint IS NULL OR w.number<$4)
            AND (ms.history_from_seq IS NULL OR w.origin_title_message_seq IS NULL
                 OR w.origin_title_message_seq>=ms.history_from_seq)
        WHERE c.workspace_id=$1 AND ms.member_id=$2 AND c.id=$3 AND ms.left_at IS NULL
            AND ms.role<>'guest' AND m.kind='human' AND {} AND {ELIGIBLE_CHANNEL}
        ORDER BY w.number DESC LIMIT 51",
        project_seat::STANDING_SQL
    );
    let rows: Vec<(Option<i64>, Option<String>, String)> = settle_work_item_db(
        "work_item.transfer.list",
        agent_tenant_tx(&state.pool, ws, move |conn| {
            Box::pin(async move {
                Ok(Ok(sqlx::query_as(&sql)
                    .bind(ws)
                    .bind(principal.member_id)
                    .bind(channel)
                    .bind(page.cursor)
                    .fetch_all(conn)
                    .await?))
            })
        })
        .await,
    )?;
    if rows.is_empty() {
        return Err(missing());
    }
    let next = (rows.len() > 50).then(|| rows[49].0).flatten();
    let items: Vec<_> = rows
        .into_iter()
        .take(50)
        .filter(|r| r.0.is_some())
        .map(|(number, title, status)| json!({"number":number,"title":title,"status":status}))
        .collect();
    Ok(Json(json!({"items":items,"nextCursor":next})))
}

/// 실행과 승인은 각각 자기 채널과 글을 읽을 수 있어야 해요.
/// 인자는 서버가 정한 열 이름과 바인드 자리만 써요.
pub(super) fn reads_message_sql(viewer: &str, channel: &str, message: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM channel c
        JOIN membership ms ON ms.workspace_id=c.workspace_id AND ms.channel_id=c.id
        JOIN member m ON m.workspace_id=ms.workspace_id AND m.id=ms.member_id
        JOIN workspace_membership wm ON wm.workspace_id=m.workspace_id AND wm.member_id=m.id
        WHERE c.workspace_id=$1 AND c.id={channel} AND ms.member_id={viewer}
          AND ms.left_at IS NULL AND ms.role<>'guest' AND {} AND c.archived_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM channel_file_policy fp WHERE fp.workspace_id=$1
                         AND fp.channel_id=c.id AND fp.is_confidential)
          AND (ms.history_from_seq IS NULL OR EXISTS(SELECT 1 FROM message msg
                WHERE msg.workspace_id=$1 AND msg.channel_id=c.id AND msg.id={message}
                  AND msg.seq>=ms.history_from_seq)))",
        project_seat::STANDING_SQL
    )
}

pub(super) fn reads_run_sql(viewer: &str) -> String {
    reads_message_sql(viewer, "r.channel_id", "r.trigger_message_id")
}

pub(super) fn reads_approval_sql(viewer: &str) -> String {
    reads_message_sql(viewer, "a.channel_id", "a.request_message_id")
}
