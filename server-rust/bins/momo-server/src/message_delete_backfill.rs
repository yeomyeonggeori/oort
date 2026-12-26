//! What a delete takes along (`routes::message_delete`, ADR-0241 D7 ④), done once more for the messages that were deleted
//! before that rule was there (#8175).
//!
//! **It ships off**, and it runs only for the workspaces that `MOMO_MESSAGE_DELETE_BACKFILL_WORKSPACES` names. This process
//! connects as `momo_app` and cannot ask which workspaces there are ([`crate::attachment_reclaim`]), so whoever runs the
//! server names them.
//!
//! * **It is the delete's own function**, one message and one transaction at a time. So what still goes on because of such a
//!   message ends as well, as it does when a message is deleted now. Nobody is told once more that the message is gone, and
//!   no record is added.
//! * **One pass, and it is over.** It goes through the deleted messages of a workspace in the order of their ids. What did
//!   not work is tried again an hour later. A server that starts with the switch still on goes through them again, finds
//!   nothing left and writes nothing.
//! * **It gives way.** It reads [`PAGE`] messages at a time, rests between two pages and waits for no lock longer than
//!   [`LOCK_TIMEOUT`].
//! * **One server at a time**, by one advisory lock ([`TURN`]).
//! * **The log has numbers only.**

use std::collections::HashSet;
use std::time::Duration;

use momo_agent::RunStatus;
use momo_db::sqlx::{self, Row as _};
use momo_db::{with_tenant_tx, DbError, PgConnection, PgPool, PoolConfig};
use momo_messaging::avatar_reclaim::ensure_write_pool_rls_bound;
use momo_messaging::kept_props::kept_props;
use serde_json::Value;
use tokio::sync::watch;
use uuid::Uuid;

use crate::moderation_purge::within;
use crate::routes::message_delete::finish_deleted_in_tx;

/// How many deleted messages are looked at together.
pub const PAGE: i64 = 200;
const REST: Duration = Duration::from_millis(200);
const LOCK_TIMEOUT: &str = "3s";
/// After a pass that left something behind, and when another server had the turn.
const RETRY: Duration = Duration::from_secs(3600);
/// The one lock, held by a transaction that does nothing else, so that it is let go however the pass ends.
const TURN: &str = "momo.message_delete.backfill";

/// What one pass did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Backfill {
    /// Deleted messages it looked at.
    pub deleted: u64,
    /// Those of them that something was left of. Nothing is any more.
    pub finished: u64,
    /// Messages, and pages of them, that the database did not get through.
    pub failed: u64,
}

/// One pass over these workspaces. `None`: another server is at it.
pub async fn backfill_once(
    pool: &PgPool,
    workspaces: &[Uuid],
    message_refs_enabled: bool,
) -> Result<Option<Backfill>, DbError> {
    let turn = within(async {
        let mut turn = pool.begin().await?;
        let mine: bool =
            sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))")
                .bind(TURN)
                .fetch_one(&mut *turn)
                .await?;
        Ok(mine.then_some(turn))
    });
    let Some(turn) = turn.await? else {
        return Ok(None);
    };
    let mut done = Backfill::default();
    for workspace_id in workspaces {
        let mut after = None;
        loop {
            let Ok(page) = within(next_page(pool, *workspace_id, after)).await else {
                done.failed += 1;
                break;
            };
            let Some((last, _)) = page.last() else {
                break;
            };
            after = Some(*last);
            done.deleted += page.len() as u64;
            for (message_id, _) in page.into_iter().filter(|(_, left)| *left) {
                let finished = finish(pool, *workspace_id, message_id, message_refs_enabled);
                match within(finished).await {
                    Ok(()) => done.finished += 1,
                    Err(_) => done.failed += 1,
                }
            }
            tokio::time::sleep(REST).await;
        }
    }
    within(async { Ok(turn.rollback().await?) }).await?;
    Ok(Some(done))
}

/// The next deleted messages, and whether something of each is left.
async fn next_page(
    pool: &PgPool,
    workspace_id: Uuid,
    after: Option<Uuid>,
) -> Result<Vec<(Uuid, bool)>, DbError> {
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move { next_page_in_tx(conn, workspace_id, after).await })
    })
    .await
}

async fn next_page_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    after: Option<Uuid>,
) -> Result<Vec<(Uuid, bool)>, DbError> {
    let live = RunStatus::LIVE.map(RunStatus::as_db_label);
    let rows = sqlx::query(
        "SELECT m.id, m.props, \
                (EXISTS (SELECT 1 FROM agent_run r \
                          WHERE r.workspace_id = $1 AND r.trigger_message_id = m.id \
                            AND (r.status::text = ANY($4) \
                                 OR jsonb_exists(r.input, 'prompt') \
                                 OR r.input #> '{source,excerpt}' IS NOT NULL \
                                 OR EXISTS (SELECT 1 FROM message q \
                                             WHERE q.workspace_id = $1 AND q.run_id = r.id \
                                               AND q.props #> '{source_attribution,excerpt}' IS NOT NULL))) \
                 OR EXISTS (SELECT 1 FROM agent_run r \
                             WHERE r.workspace_id = $1 AND r.id IN (m.run_id, m.client_msg_id) \
                               AND lower(r.output ->> 'message_id') = m.id::text \
                               AND (jsonb_exists(r.output, 'body') \
                                    OR r.error <> jsonb_strip_nulls(jsonb_build_object('code', r.error -> 'code')))) \
                 OR EXISTS (SELECT 1 FROM approval a \
                             WHERE a.workspace_id = $1 AND a.request_message_id = m.id AND a.status = 'pending') \
                 OR EXISTS (SELECT 1 FROM message_unfurl u WHERE u.workspace_id = $1 AND u.message_id = m.id) \
                 OR EXISTS (SELECT 1 FROM work_item w WHERE w.workspace_id = $1 AND w.title_message_id = m.id) \
                 OR EXISTS (SELECT 1 FROM webhook_raw_payload p WHERE p.workspace_id = $1 AND p.message_id = m.id) \
                ) AS copied \
           FROM message m \
          WHERE m.workspace_id = $1 AND m.deleted_at IS NOT NULL AND ($2::uuid IS NULL OR m.id > $2) \
          ORDER BY m.id LIMIT $3",
    )
    .bind(workspace_id)
    .bind(after)
    .bind(PAGE)
    .bind(live.as_slice())
    .fetch_all(&mut *conn)
    .await?;
    let ids: Vec<Uuid> = rows
        .iter()
        .map(|row| row.try_get("id"))
        .collect::<Result<_, sqlx::Error>>()?;
    let mut asked_for: HashSet<Uuid> =
        momo_t3::work_control::messages_with_words_in_tx(conn, workspace_id, &ids)
            .await?
            .into_iter()
            .collect();
    asked_for
        .extend(momo_t3::session_name::messages_with_names_in_tx(conn, workspace_id, &ids).await?);
    rows.iter()
        .zip(ids)
        .map(|(row, id)| {
            // A card has its words in its `props` too, so the approval behind it needs no look of its own.
            let props: Value = row.try_get("props")?;
            let left =
                row.try_get("copied")? || asked_for.contains(&id) || kept_props(&props) != props;
            Ok((id, left))
        })
        .collect::<Result<_, sqlx::Error>>()
        .map_err(DbError::from)
}

async fn finish(
    pool: &PgPool,
    workspace_id: Uuid,
    message_id: Uuid,
    message_refs_enabled: bool,
) -> Result<(), DbError> {
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            sqlx::query(&format!("SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'"))
                .execute(&mut *conn)
                .await?;
            finish_deleted_in_tx(conn, workspace_id, message_id, message_refs_enabled).await
        })
    })
    .await
}

/// Go through these workspaces in the background until nothing is left, or until `stop` changes. `None`: none is named,
/// and nothing runs.
pub fn start(
    db: PoolConfig,
    workspaces: Vec<Uuid>,
    message_refs_enabled: bool,
    stop: watch::Receiver<bool>,
) -> Option<tokio::task::JoinHandle<()>> {
    (!workspaces.is_empty()).then(|| {
        tokio::spawn(backfill_until_done(
            db,
            workspaces,
            message_refs_enabled,
            stop,
        ))
    })
}

async fn backfill_until_done(
    db: PoolConfig,
    workspaces: Vec<Uuid>,
    message_refs_enabled: bool,
    mut stop: watch::Receiver<bool>,
) {
    loop {
        // What is cut off here rolls back.
        let over = tokio::select! {
            _ = stop.changed() => return,
            done = pass(&db, &workspaces, message_refs_enabled) => is_over(done),
        };
        if over {
            return;
        }
        tokio::select! {
            _ = stop.changed() => return,
            () = tokio::time::sleep(RETRY) => {}
        }
    }
}

/// One pass on two connections of its own, so that no request waits behind it.
async fn pass(
    db: &PoolConfig,
    workspaces: &[Uuid],
    message_refs_enabled: bool,
) -> Result<Option<Backfill>, DbError> {
    let pool = within(momo_db::connect(&PoolConfig {
        max_connections: 2,
        ..db.clone()
    }))
    .await?;
    within(ensure_write_pool_rls_bound(&pool)).await?;
    let done = backfill_once(&pool, workspaces, message_refs_enabled).await;
    let _ = within(async {
        pool.close().await;
        Ok(())
    })
    .await;
    done
}

fn is_over(done: Result<Option<Backfill>, DbError>) -> bool {
    match done {
        Ok(Some(Backfill {
            deleted,
            finished,
            failed: 0,
        })) => {
            tracing::info!(
                deleted,
                finished,
                "messages deleted earlier are finished; MOMO_MESSAGE_DELETE_BACKFILL_WORKSPACES can be taken out"
            );
            return true;
        }
        Ok(Some(Backfill {
            deleted,
            finished,
            failed,
        })) => tracing::warn!(
            deleted,
            finished,
            failed,
            "not every message deleted earlier could be finished; trying again in an hour"
        ),
        Ok(None) => tracing::info!("another server is finishing the messages deleted earlier"),
        // Fixed words: the text of a database error may quote a row.
        Err(_) => {
            tracing::warn!("messages deleted earlier were not finished; trying again in an hour")
        }
    }
    false
}
