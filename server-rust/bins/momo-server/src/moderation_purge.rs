//! Emptying the cases of the reports desk when their time has come (ADR-0241 D3, #8175).
//!
//! A case keeps a copy of what was reported until 30 days after it was ended, and never longer than 180 days after it was
//! opened. That is a promise, so **there is no switch**: it runs when the server starts, once a day after that, and an hour
//! later when something did not work.
//!
//! * **The database decides** what is due and empties it (`due_cases`, `due_files`, `purge_due`). No period is named here.
//! * **The files of a message that was deleted from the desk leave with its last copy.** Their rows and objects go one by
//!   one ([`delete_file_of_deleted_message_in_tx`]), here and not in the notifier, because only this process can open the
//!   local volume. Neither the backend nor `MOMO_ATTACHMENT_RECLAIM` has a say. When the archive does not answer, the
//!   copies are emptied all the same, and the database keeps naming the case until its files are gone.
//! * **A file that never goes holds up no other.** What is due for the first time comes first, then what earlier passes
//!   left, whatever waited longest in front. A pass that gives up on the archive leaves the rest where it stood.
//! * **One server at a time**, by one advisory lock ([`TURN`]). Two at once would only do the same work twice.
//! * **Nothing is waited for without a limit** ([`STEP_WITHIN`]), and every pass opens connections of its own: a dead one
//!   costs a pass, not the loop.
//! * **The log has numbers only.** Which case it was, and in which workspace, is for whoever may see the case.

use std::collections::HashSet;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use momo_db::moderation::{due_cases, due_files, purge_due_in_tx, CaseRef, Purged};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, DbError, PgPool, PoolConfig};
use momo_drive::DriveArchive;
use momo_messaging::attachment_reclaim::{
    delete_file_of_deleted_message_in_tx, AttachmentReclaimOutcome, MAX_CONSECUTIVE_DRIVE_FAILURES,
};
use momo_messaging::avatar_reclaim::ensure_write_pool_rls_bound;
use tokio::sync::watch;
use uuid::Uuid;

use crate::attachment_reclaim::{delete_outcome, DELETE_TIMEOUT};

const PURGE_EVERY: Duration = Duration::from_secs(24 * 3600);
/// After a pass that failed or left something behind, and when another server had the turn.
const PURGE_RETRY: Duration = Duration::from_secs(3600);
/// One case, or one file: the database's answers and the archive's.
const STEP_WITHIN: Duration = Duration::from_secs(DELETE_TIMEOUT.as_secs() + 30);
/// How many cases are asked for at a time, and how many of those with files left a pass looks at. The database names at most
/// 25 new ones of one workspace.
const BATCH: i32 = 200;
/// The one lock, held by a transaction that does nothing else, so that it is let go however the pass ends.
const TURN: &str = "momo.moderation.purge";

/// What one pass did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Purge {
    pub emptied: u32,
    pub files_deleted: u32,
    /// Files that stay for now: the archive did not answer or refused, or something else holds them. A case that was not
    /// looked at, because the archive had stopped answering, counts as one.
    pub files_left: u32,
    /// Cases or files the database did not get through.
    pub failed: u32,
}

/// One pass over everything that is due, in all workspaces. `None`: another server is at it.
pub async fn purge_once(
    pool: &PgPool,
    drive: &Arc<dyn DriveArchive>,
) -> Result<Option<Purge>, DbError> {
    let turn = within(async {
        let mut turn = pool.begin().await?;
        let mine: bool =
            sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))")
                .bind(TURN)
                .fetch_one(&mut *turn)
                .await?;
        Ok(mine.then_some(turn))
    });
    let Some(mut turn) = turn.await? else {
        return Ok(None);
    };
    let mut purge = Purge::default();
    let mut archive = Archive {
        drive,
        gone: Arc::default(),
        failed_in_a_row: 0,
    };
    // A case that did not work is named again, so each is taken once in a pass.
    let mut seen = HashSet::new();
    loop {
        let due = within(due_cases(&mut turn, BATCH)).await?;
        let due: Vec<CaseRef> = due.into_iter().filter(|case| seen.insert(*case)).collect();
        if due.is_empty() {
            break;
        }
        for case in due {
            empty(pool, case, &mut archive, &mut purge).await;
        }
    }
    for case in within(due_files(&mut turn, BATCH)).await? {
        // Named already in this pass.
        if seen.contains(&case) {
            continue;
        }
        if archive.is_down() {
            purge.files_left += 1;
            continue;
        }
        empty(pool, case, &mut archive, &mut purge).await;
    }
    within(async { Ok(turn.rollback().await?) }).await?;
    Ok(Some(purge))
}

async fn empty(pool: &PgPool, case: CaseRef, archive: &mut Archive<'_>, purge: &mut Purge) {
    let Some(emptied) = step(purge_case(pool, case), purge).await else {
        return;
    };
    purge.emptied += u32::from(emptied.purged);
    let mut deleted = 0;
    // Decided once for all files of a message. They have an order of their own, so to stop between them would leave the last
    // ones behind the same few every time.
    let down = archive.is_down();
    for file in emptied.message_files {
        if down {
            purge.files_left += 1;
            continue;
        }
        let Some(outcome) = step(archive.delete(pool, case.workspace_id, file), purge).await else {
            continue;
        };
        archive.failed_in_a_row = match outcome {
            AttachmentReclaimOutcome::DriveFailed => archive.failed_in_a_row + 1,
            _ => 0,
        };
        if outcome == AttachmentReclaimOutcome::Reclaimed {
            deleted += 1;
        } else {
            purge.files_left += 1;
        }
    }
    purge.files_deleted += deleted;
    if deleted > 0 {
        // Asked once more: with no file left the database does not name the case again.
        step(purge_case(pool, case), purge).await;
    }
}

async fn purge_case(pool: &PgPool, case: CaseRef) -> Result<Purged, DbError> {
    let CaseRef {
        workspace_id,
        case_id,
    } = case;
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move { purge_due_in_tx(conn, workspace_id, case_id).await })
    })
    .await
}

/// The archive, and what a pass has learned about it.
struct Archive<'a> {
    drive: &'a Arc<dyn DriveArchive>,
    /// It is not configured at all.
    gone: Arc<AtomicBool>,
    failed_in_a_row: u32,
}

impl Archive<'_> {
    /// The rest of the pass empties copies and asks for no file.
    fn is_down(&self) -> bool {
        self.gone.load(Ordering::Relaxed) || self.failed_in_a_row >= MAX_CONSECUTIVE_DRIVE_FAILURES
    }

    async fn delete(
        &self,
        pool: &PgPool,
        workspace_id: Uuid,
        file: Uuid,
    ) -> Result<AttachmentReclaimOutcome, DbError> {
        let (drive, gone) = (Arc::clone(self.drive), Arc::clone(&self.gone));
        with_tenant_tx(pool, workspace_id, move |conn| {
            Box::pin(async move {
                delete_file_of_deleted_message_in_tx(conn, workspace_id, file, move |id| {
                    Box::pin(async move { delete_outcome(&*drive, id, &gone).await })
                })
                .await
            })
        })
        .await
    }
}

/// `work`, or an error when it has not answered in time.
pub(crate) async fn within<T>(
    work: impl Future<Output = Result<T, DbError>>,
) -> Result<T, DbError> {
    match tokio::time::timeout(STEP_WITHIN, work).await {
        Ok(done) => done,
        Err(_) => Err(sqlx::Error::PoolTimedOut.into()),
    }
}

/// [`within`], counted. One case that does not work does not stop the others.
async fn step<T>(work: impl Future<Output = Result<T, DbError>>, purge: &mut Purge) -> Option<T> {
    match within(work).await {
        Ok(done) => Some(done),
        Err(_) => {
            purge.failed += 1;
            None
        }
    }
}

/// Purge now and then once a day until `stop` changes. The caller does not ask whether anything is switched on.
pub fn start(
    db: PoolConfig,
    drive: Arc<dyn DriveArchive>,
    stop: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(purge_loop(db, drive, stop))
}

async fn purge_loop(db: PoolConfig, drive: Arc<dyn DriveArchive>, mut stop: watch::Receiver<bool>) {
    loop {
        // What is cut off here rolls back. A file whose object is already gone keeps its row until the next pass, and to
        // delete an object that is not there is a success.
        let wait = tokio::select! {
            _ = stop.changed() => return,
            done = pass(&db, &drive) => pause_after(done),
        };
        tokio::select! {
            _ = stop.changed() => return,
            () = tokio::time::sleep(wait) => {}
        }
    }
}

/// One pass on two connections of its own: a file is deleted under the lock of its row, and no request waits behind that.
async fn pass(db: &PoolConfig, drive: &Arc<dyn DriveArchive>) -> Result<Option<Purge>, DbError> {
    let pool = within(momo_db::connect(&PoolConfig {
        max_connections: 2,
        ..db.clone()
    }))
    .await?;
    within(ensure_write_pool_rls_bound(&pool)).await?;
    let done = purge_once(&pool, drive).await;
    let _ = within(async {
        pool.close().await;
        Ok(())
    })
    .await;
    done
}

fn pause_after(done: Result<Option<Purge>, DbError>) -> Duration {
    match done {
        Ok(Some(purge)) => {
            let Purge {
                emptied,
                files_deleted,
                files_left,
                failed,
            } = purge;
            if files_left == 0 && failed == 0 {
                tracing::info!(
                    emptied,
                    files_deleted,
                    "reports whose time had come were emptied"
                );
                return PURGE_EVERY;
            }
            tracing::warn!(
                emptied,
                files_deleted,
                files_left,
                failed,
                "not everything that was reported could be emptied; trying again in an hour"
            );
        }
        Ok(None) => tracing::info!("another server is emptying the reports whose time has come"),
        // Fixed words: the text of a database error may quote a row.
        Err(_) => {
            tracing::warn!("reports whose time had come were not emptied; trying again in an hour")
        }
    }
    PURGE_RETRY
}
