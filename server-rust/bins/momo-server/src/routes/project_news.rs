//! ADR-0236 §1 (#8080). Publish a fixed system line. Only a fresh, authorized
//! lookup may resolve its references into a title and a short result.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::{Extension, Json};
use momo_auth::{project_seat, Principal};
use momo_db::sqlx::{self, Connection as _, Row};
use momo_db::{DbError, PgConnection};
use momo_messaging::{
    emit_message_edited_batch_in_tx, send_message_in_tx, EditedFrameRefs, MessageType, NewMessage,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use unicode_segmentation::UnicodeSegmentation;
use uuid::Uuid;

use super::shared::{agent_tenant_tx, path_uuid, workspace_scope};
use super::work_item_handoffs::{ensure_handoff_system_author_in_tx, settle_work_item_db};
use super::work_items::person_session;
use crate::{auth::FullPersonSession, error::ApiError, AppState};

pub(super) const ELIGIBLE_CHANNEL: &str = "c.kind IN ('public','private') AND c.archived_at IS NULL \
    AND NOT EXISTS (SELECT 1 FROM channel_file_policy fp \
                     WHERE fp.workspace_id = c.workspace_id AND fp.channel_id = c.id AND fp.is_confidential)";

/// The current link is `pc`, $1 is its workspace. A viewer's access to the
/// channel is independent of the original linker's eligibility to post.
pub(super) fn linker_eligible_sql() -> String {
    format!(
        "EXISTS (SELECT 1 FROM membership ms \
                  WHERE ms.workspace_id = pc.workspace_id AND ms.channel_id = pc.channel_id \
                    AND ms.member_id = pc.linked_by_member_id AND ms.left_at IS NULL) \
         AND EXISTS (SELECT 1 {} AND p.id = pc.project_id AND p.state = 'active' AND pm.role = 'lead')",
        project_seat::visible_project_sql("pc.linked_by_member_id")
    )
}

/// Shared by approval (including the post-send recheck) and lead settings.
pub(super) fn can_publish_sql() -> String {
    format!(
        "pc.unlinked_at IS NULL AND EXISTS (SELECT 1 FROM channel c \
          WHERE c.workspace_id = pc.workspace_id AND c.id = pc.channel_id AND {ELIGIBLE_CHANNEL}) \
         AND {}",
        linker_eligible_sql()
    )
}

const TITLE_REVISION: &str = "COALESCE((SELECT max(e.seq) FROM work_item_event e \
    WHERE e.workspace_id = w.workspace_id AND e.work_item_id = w.id \
      AND e.code = 'work_item_title_changed'), 0)";

fn title_hash(title: &str, revision: i64) -> String {
    momo_wire::signing::sha256_hex(json!([title, revision]).to_string().as_bytes())
}

/// The approval has already succeeded. Even a database lock error in the send
/// must take back just the counter, message, outbox and card.
pub(super) async fn post_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    step: Uuid,
    done: bool,
) -> Result<(), DbError> {
    let mut sp = conn.begin().await?;
    match publish_in_tx(&mut sp, ws, step, done).await {
        Ok(()) => sp.commit().await?,
        Err(error) => {
            sp.rollback().await?;
            let code = match &error {
                DbError::Sqlx(sqlx::Error::Database(db)) => db.code(),
                _ => None,
            };
            tracing::warn!(
                code = code.as_deref().unwrap_or("unknown"),
                "project news skipped"
            );
        }
    }
    Ok(())
}

async fn publish_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    step: Uuid,
    done: bool,
) -> Result<(), DbError> {
    // The approval holds the project and item. Read channel and membership
    // without taking locks in the opposite order to archive or departure.
    // Pick the previous row first. A missing result is never a reason to go further back.
    let sql = format!(
        "SELECT pc.channel_id, pc.linked_at, w.project_id, w.id, w.title, {TITLE_REVISION} AS revision, \
                s.seq, CASE WHEN prev.outcome = 'handed_on' AND prev.ended_via IN ('connection','run') \
                            THEN prev.seq END AS note_seq \
           FROM work_item_step s \
           JOIN work_item w ON w.workspace_id = s.workspace_id AND w.id = s.work_item_id \
           JOIN project_channel pc ON pc.workspace_id = w.workspace_id AND pc.project_id = w.project_id \
           LEFT JOIN LATERAL (SELECT seq, outcome, ended_via FROM work_item_step earlier \
                               WHERE earlier.workspace_id = s.workspace_id AND earlier.work_item_id = s.work_item_id \
                                 AND earlier.seq < s.seq AND earlier.ended_at IS NOT NULL \
                                 AND earlier.reason_code IS DISTINCT FROM 'reviewer_changed' \
                               ORDER BY earlier.seq DESC LIMIT 1) prev ON true \
          WHERE s.workspace_id = $1 AND s.id = $2 AND s.ended_via = 'app' AND s.outcome = 'handed_on' \
            AND {}",
        can_publish_sql()
    );
    let Some(row) = sqlx::query(&sql)
        .bind(ws)
        .bind(step)
        .fetch_optional(&mut *conn)
        .await?
    else {
        return Ok(());
    };
    // A slow optional send cannot hold the approval indefinitely. Retain
    // any explicit timeout supplied by the operator, and restore it on success
    // (rollback restores it automatically on error).
    let timeout: String = sqlx::query_scalar("SHOW lock_timeout")
        .fetch_one(&mut *conn)
        .await?;
    if timeout == "0" {
        sqlx::query("SET LOCAL lock_timeout = '1s'")
            .execute(&mut *conn)
            .await?;
    }
    let channel_id: Uuid = row.try_get("channel_id")?;
    let client_msg_id = Uuid::new_v5(&ws, format!("project-news:{channel_id}:{step}").as_bytes());
    let author = ensure_handoff_system_author_in_tx(conn, ws).await?;
    let sent = send_message_in_tx(
        conn,
        ws,
        NewMessage {
            channel_id,
            author_member_id: author,
            message_type: MessageType::System,
            body: Some("업무 소식이 있어요".into()),
            props: json!({"kind":"project_news","source":"server.project_news.v1","announce":true}),
            client_msg_id: Some(client_msg_id),
            root_id: None,
            reply_to_id: None,
            run_id: None,
            hlc_ts: None,
            hlc_count: None,
        },
    )
    .await?;
    // An archive or departure may have committed while the send waited
    // for the message FK or channel counter. Discard the whole send then.
    if sent.deduped
        || sqlx::query(&sql)
            .bind(ws)
            .bind(step)
            .fetch_optional(&mut *conn)
            .await?
            .is_none()
    {
        return Err(sqlx::Error::RowNotFound.into());
    }
    let hash = title_hash(row.try_get("title")?, row.try_get("revision")?);
    sqlx::query(
        "INSERT INTO project_news (workspace_id, channel_id, message_id, message_seq, project_id, \
                                   linked_at, work_item_id, title_hash, confirm_seq, note_seq, done) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    )
    .bind(ws).bind(channel_id).bind(sent.message.id).bind(sent.message.seq)
    .bind(row.try_get::<Uuid,_>("project_id")?)
    .bind(row.try_get::<chrono::DateTime<chrono::Utc>,_>("linked_at")?)
    .bind(row.try_get::<Uuid,_>("id")?).bind(hash)
    .bind(row.try_get::<i32,_>("seq")?).bind(row.try_get::<Option<i32>,_>("note_seq")?).bind(done)
    .execute(&mut *conn).await?;
    if timeout == "0" {
        sqlx::query("SET LOCAL lock_timeout = '0'")
            .execute(conn)
            .await?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LookupRequest {
    message_ids: Vec<Uuid>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Card {
    message_id: Uuid,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<String>,
    done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    stage_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    number: Option<i64>,
}

#[derive(Serialize)]
pub struct LookupResponse {
    cards: Vec<Card>,
}

fn excerpt(raw: &str) -> Option<String> {
    let mut line = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() {
        return None;
    }
    let mut clusters = line.grapheme_indices(true);
    if let Some((at, _)) = clusters.nth(79) {
        if clusters.next().is_some() {
            line.truncate(at);
            line.push('…');
        }
    }
    Some(line)
}

pub async fn lookup(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel)): Path<(String, String)>,
    request: Result<Json<LookupRequest>, JsonRejection>,
) -> Result<Json<LookupResponse>, ApiError> {
    person_session(&principal, full)?;
    if !state.projects_enabled {
        return Err(ApiError::not_found("not found"));
    }
    let ws = workspace_scope(&workspace, &principal)?;
    let channel = path_uuid(&channel, "invalid channel id")?;
    let bad = || ApiError::bad_request("messageIds must contain 1 to 50 UUIDs");
    let Json(request) = request.map_err(|_| bad())?;
    if !(1..=50).contains(&request.message_ids.len()) {
        return Err(bad());
    }
    settle_work_item_db(
        "project_news.lookup",
        agent_tenant_tx(&state.pool, ws, move |conn| {
            Box::pin(async move {
                let cards =
                    cards_in_tx(conn, ws, principal.member_id, channel, &request.message_ids)
                        .await?;
                if cards.is_empty() {
                    return Ok(Err(ApiError::not_found("not found")));
                }
                Ok(Ok(Json(LookupResponse { cards })))
            })
        })
        .await,
    )
}

async fn cards_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    viewer: Uuid,
    channel: Uuid,
    ids: &[Uuid],
) -> Result<Vec<Card>, DbError> {
    // Use the same predicate as sees_project_in_tx in this snapshot for all
    // cards, including mixed-project batches. It gates only the deep link.
    let sql = format!(
        "SELECT n.message_id, n.project_id, n.done, n.title_hash, w.title, w.number, \
                {TITLE_REVISION} AS revision, s.stage_name, \
                CASE WHEN note.redacted_at IS NULL THEN note.note_results END AS result, \
                EXISTS (SELECT 1 {} AND p.id = n.project_id) AS sees_project \
           FROM project_news n \
           JOIN channel c ON c.workspace_id = n.workspace_id AND c.id = n.channel_id \
           JOIN membership ms ON ms.workspace_id = c.workspace_id AND ms.channel_id = c.id \
                             AND ms.member_id = $2 AND ms.left_at IS NULL AND ms.role <> 'guest' \
           JOIN member m ON m.workspace_id = ms.workspace_id AND m.id = ms.member_id \
           JOIN workspace_membership wm ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
           JOIN message msg ON msg.workspace_id = n.workspace_id AND msg.id = n.message_id \
                           AND msg.channel_id = n.channel_id AND msg.seq = n.message_seq \
           JOIN project_channel pc ON pc.workspace_id = n.workspace_id AND pc.project_id = n.project_id \
                                  AND pc.channel_id = n.channel_id AND pc.linked_at = n.linked_at \
           JOIN project p ON p.workspace_id = n.workspace_id AND p.id = n.project_id \
           JOIN work_item w ON w.workspace_id = n.workspace_id AND w.project_id = p.id AND w.id = n.work_item_id \
           JOIN work_item_step s ON s.workspace_id = w.workspace_id AND s.work_item_id = w.id AND s.seq = n.confirm_seq \
           LEFT JOIN work_item_step note ON note.workspace_id = w.workspace_id AND note.work_item_id = w.id \
                                        AND note.seq = n.note_seq AND note.outcome = 'handed_on' \
                                        AND note.ended_via IN ('connection','run') \
          WHERE n.workspace_id = $1 AND n.channel_id = $3 AND n.message_id = ANY($4) \
            AND m.kind = 'human' AND {} AND {ELIGIBLE_CHANNEL} \
            AND (ms.history_from_seq IS NULL OR n.message_seq >= ms.history_from_seq) \
            AND msg.deleted_at IS NULL AND msg.state IN ('sent','edited') AND msg.type = 'system' \
            AND msg.props->>'source' = 'server.project_news.v1' \
            AND pc.unlinked_at IS NULL AND p.state = 'active' \
            AND s.ended_via = 'app' AND s.outcome = 'handed_on' \
            AND (n.note_seq IS NULL OR note.seq IS NOT NULL) \
          ORDER BY array_position($4, n.message_id)",
        project_seat::visible_project_sql("$2"), project_seat::STANDING_SQL
    );
    let rows = sqlx::query(&sql)
        .bind(ws)
        .bind(viewer)
        .bind(channel)
        .bind(ids)
        .fetch_all(conn)
        .await?;
    let mut cards = Vec::with_capacity(rows.len());
    for row in rows {
        let title: String = row.try_get("title")?;
        if title_hash(&title, row.try_get("revision")?) != row.try_get::<&str, _>("title_hash")? {
            continue;
        }
        let sees: bool = row.try_get("sees_project")?;
        let done: bool = row.try_get("done")?;
        cards.push(Card {
            message_id: row.try_get("message_id")?,
            title,
            result: row.try_get::<Option<&str>, _>("result")?.and_then(excerpt),
            done,
            stage_name: if done {
                None
            } else {
                Some(row.try_get("stage_name")?)
            },
            project_id: sees.then_some(row.try_get("project_id")?),
            number: sees.then_some(row.try_get("number")?),
        });
    }
    Ok(cards)
}

/// Re-emit the fixed lines in the changing transaction. No card data enters a frame.
async fn invalidate_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    predicate: &str,
    id: Uuid,
) -> Result<(), DbError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(&format!(
        "SELECT n.message_id FROM project_news n \
           JOIN project_channel pc ON pc.workspace_id = n.workspace_id AND pc.project_id = n.project_id \
                                  AND pc.channel_id = n.channel_id AND pc.linked_at = n.linked_at \
          WHERE n.workspace_id = $1 AND pc.unlinked_at IS NULL AND {predicate} ORDER BY n.message_id"
    )).bind(ws).bind(id).fetch_all(&mut *conn).await?;
    emit_message_edited_batch_in_tx(conn, ws, &ids, EditedFrameRefs::IncludeIfEnabled(false)).await
}

pub(super) async fn invalidate_link_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    project: Uuid,
) -> Result<(), DbError> {
    invalidate_in_tx(conn, ws, "n.project_id = $2", project).await
}

pub(super) async fn invalidate_title_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    item: Uuid,
) -> Result<(), DbError> {
    invalidate_in_tx(conn, ws, "n.work_item_id = $2", item).await
}

pub(super) async fn invalidate_note_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    step: Uuid,
) -> Result<(), DbError> {
    invalidate_in_tx(conn, ws,
        "EXISTS (SELECT 1 FROM work_item_step note WHERE note.workspace_id = n.workspace_id \
                  AND note.id = $2 AND note.work_item_id = n.work_item_id AND note.seq = n.note_seq)", step).await
}
