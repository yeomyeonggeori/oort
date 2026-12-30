//! How a transaction of this worker ends the job it belongs to (ADR-0245 CQ2, #8097).
//!
//! The statements are `momo_outbox::agent_job`'s; this module is the shape the worker calls them in. A
//! transaction that writes what a turn has to say — an answer, the sentence of a failure, a card, the next
//! job of a longer piece of work — ends the turn's job as its **last** statement. If the job is not ours any
//! more (its lease ran out and another worker took it, or it is over) the whole transaction is undone and
//! its caller is told so: [`JobTxError::NotMine`]. There is then nothing left to do. The answer belongs to
//! somebody else, and the job must not be touched.
//!
//! The database may undo it for reasons of its own — a deadlock, a connection that broke. Such a transaction is
//! written again a moment later, up to three times, without asking the model again ([`with_result_tx`]). One that
//! is refused every time leaves its caller with [`JobTxError::Db`], and the job goes back in line ([`Left`]) — with
//! nothing on it when the turn may begin again, with what is still to be written when it may not.
//!
//! Every function that writes a result returns `Result<_, JobTxError>`, so a call that forgets to say what
//! happens in either case does not pass the lints. Which functions those are, that each of them ends the job, and
//! that none closes a job whose result was refused, is held by `tests/result_tx_ends_the_job.rs`.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use momo_db::{with_tenant_tx_prelude, DbError, PgConnection, PgPool};
use momo_outbox::{
    close_claimed_job_in_tx, hold_claimed_job_in_tx, requeue_claimed_job_in_tx, ClaimError,
    ClaimedAgentJob, JobEnd,
};
use momo_t3::{with_t3_lifecycle_tx_prelude, T3Error, T3LockLadder};
use serde_json::Value;
use uuid::Uuid;

/// Why a transaction about a claimed job was undone.
#[derive(Debug, thiserror::Error)]
pub(crate) enum JobTxError {
    /// The job is somebody else's, or already over.
    #[error("the job is no longer held by this claim")]
    NotMine,
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<momo_db::sqlx::Error> for JobTxError {
    fn from(error: momo_db::sqlx::Error) -> JobTxError {
        JobTxError::Db(DbError::from(error))
    }
}

impl From<ClaimError> for JobTxError {
    fn from(error: ClaimError) -> JobTxError {
        match error {
            ClaimError::NotMine => JobTxError::NotMine,
            ClaimError::Database(error) => JobTxError::from(error),
        }
    }
}

impl From<T3Error> for JobTxError {
    fn from(error: T3Error) -> JobTxError {
        JobTxError::Db(crate::t3_as_db(error))
    }
}

/// What the body of such a transaction comes to.
type Written<'c, T> = Pin<Box<dyn Future<Output = Result<T, JobTxError>> + Send + 'c>>;

/// A closure of that shape, to be kept in a variable. By itself it would be taken for one of a single lifetime.
fn body_of<T, F>(body: F) -> F
where
    F: for<'c> FnOnce(&'c mut PgConnection) -> Written<'c, T>,
{
    body
}

/// [`momo_db::with_tenant_tx`] for a body that may find out that the job is not ours: that is not a
/// database error, and the caller must be able to tell the two apart.
pub(crate) async fn with_job_tx<T, F>(
    pool: &PgPool,
    workspace_id: Uuid,
    body: F,
) -> Result<T, JobTxError>
where
    T: Send,
    F: for<'c> FnOnce(&'c mut PgConnection) -> Written<'c, T> + Send,
{
    with_tenant_tx_prelude(
        pool,
        workspace_id,
        |_| Box::pin(async { Ok(()) }),
        |_| Box::pin(async { Ok(()) }),
        body,
    )
    .await
}

/// How long to wait before each further try of a result's transaction (ADR-0245 CQ2-8): a deadlock is over by the
/// first of them, a database that was started again usually by the last.
const TRY_AGAIN_AFTER: [Duration; 3] = [
    Duration::from_millis(200),
    Duration::from_secs(1),
    Duration::from_secs(3),
];

/// Would the same transaction be refused the same way a moment later? The row it needs is not there, and the database is
/// well: a person has stopped the run, archived the channel, or shut the conversation (ADR-0241 D6). Trying that again only
/// keeps everybody else waiting.
fn is_for_good(error: &DbError) -> bool {
    matches!(error, DbError::Sqlx(momo_db::sqlx::Error::RowNotFound))
}

/// Is `xact`, whose COMMIT came back as an error, committed? `None` while the server is still at it: the worker heard
/// of the broken connection first, and the COMMIT may be on its way.
async fn went_through(pool: &PgPool, xact: &str) -> Result<Option<bool>, momo_db::sqlx::Error> {
    let status: Option<String> =
        momo_db::sqlx::query_scalar("SELECT pg_xact_status($1::text::xid8)")
            .bind(xact)
            .fetch_one(pool)
            .await?;
    Ok(match status.as_deref() {
        Some("committed") => Some(true),
        Some("aborted") => Some(false),
        _ => None,
    })
}

/// A transaction whose body was through when its COMMIT came back as an error.
struct Unsure<T> {
    xact: String,
    /// What it came to, if it is committed.
    outcome: T,
    error: DbError,
}

/// [`with_job_tx`] for a transaction whose last statement ends `job`, written again — up to three times — when the
/// database undoes it ([`is_for_good`] is the exception). `body` writes and does nothing else: no model and no tool is
/// asked inside it, so running it again costs a moment.
///
/// An error may still mean that it is committed: the COMMIT went through and its reply was lost on the way, or it
/// comes through a moment after the connection broke. So when the body was through and it was the COMMIT that came back
/// as an error, nothing is written again before the database has said what became of that very transaction, and one
/// that did go through is reported as what it is. (The job cannot say it. A card that is refused leaves it open, and
/// so does a tool that runs without one.)
///
/// The database may be out of reach for longer than this goes on asking. The caller then hears of the error, and what
/// it does next must stand up to the transaction being committed after all: the job's fence does, and so does the
/// ledger row, by its id ([`crate::spend::Spent::row`]).
pub(crate) async fn with_result_tx<T, F>(
    pool: &PgPool,
    job: &ClaimedAgentJob,
    body: F,
) -> Result<T, JobTxError>
where
    T: Clone + Send + 'static,
    F: for<'c> Fn(&'c mut PgConnection) -> Written<'c, T> + Send + Sync,
{
    with_tool_tx(pool, job.workspace_id, Some(job), None, body).await
}

/// [`with_result_tx`] for what a tool does and the line that says so (ADR-0245 CQ6-1), under the locks of a paid machine
/// when it touches one. There is no `job` when a test runs the tool by itself.
pub(crate) async fn with_tool_tx<T, F>(
    pool: &PgPool,
    workspace_id: Uuid,
    job: Option<&ClaimedAgentJob>,
    machine: Option<&T3LockLadder>,
    body: F,
) -> Result<T, JobTxError>
where
    T: Clone + Send + 'static,
    F: for<'c> Fn(&'c mut PgConnection) -> Written<'c, T> + Send + Sync,
{
    let outbox_id = job.map(|job| job.id);
    let mut pauses = TRY_AGAIN_AFTER.into_iter();
    let mut unsure: Option<Unsure<T>> = None;
    loop {
        let error = if let Some(asked) = unsure.take() {
            match went_through(pool, &asked.xact).await {
                Ok(Some(true)) => {
                    tracing::warn!(
                        outbox_id,
                        error = %asked.error,
                        "the reply to a commit was lost; the database says that it went through"
                    );
                    return Ok(asked.outcome);
                }
                Ok(Some(false)) => asked.error,
                Ok(None) => {
                    unsure = Some(asked);
                    DbError::from(momo_db::sqlx::Error::Protocol(
                        "the transaction is neither committed nor undone yet".to_string(),
                    ))
                }
                Err(unanswered) => {
                    unsure = Some(asked);
                    DbError::from(unanswered)
                }
            }
        } else {
            // its number, and what its body came to
            let trace: Arc<Mutex<(Option<String>, Option<T>)>> = Arc::default();
            let number = Arc::clone(&trace);
            let begin = body_of(move |conn| {
                Box::pin(async move {
                    let xact = momo_db::sqlx::query_scalar("SELECT pg_current_xact_id()::text")
                        .fetch_one(&mut *conn)
                        .await?;
                    number.lock().unwrap_or_else(PoisonError::into_inner).0 = Some(xact);
                    Ok(())
                })
            });
            let write = body_of(|conn| {
                let trace = Arc::clone(&trace);
                let written = body(conn);
                Box::pin(async move {
                    let outcome = written.await?;
                    trace.lock().unwrap_or_else(PoisonError::into_inner).1 = Some(outcome.clone());
                    Ok(outcome)
                })
            });
            let result = match machine {
                None => {
                    let nothing = body_of(|_| Box::pin(async { Ok(()) }));
                    with_tenant_tx_prelude(pool, workspace_id, nothing, begin, write).await
                }
                Some(locks) => {
                    with_t3_lifecycle_tx_prelude(pool, workspace_id, locks.clone(), begin, write)
                        .await
                }
            };
            let Err(JobTxError::Db(error)) = result else {
                return result;
            };
            if is_for_good(&error) {
                return Err(JobTxError::Db(error));
            }
            let traced = std::mem::take(&mut *trace.lock().unwrap_or_else(PoisonError::into_inner));
            if let (Some(xact), Some(outcome)) = traced {
                unsure = Some(Unsure {
                    xact,
                    outcome,
                    error,
                });
                continue;
            }
            error
        };
        let Some(pause) = pauses.next() else {
            return Err(JobTxError::Db(error));
        };
        tracing::warn!(
            outbox_id,
            error = %error,
            again_in_ms = u64::try_from(pause.as_millis()).unwrap_or(u64::MAX),
            "a result is not in the database; it is tried again"
        );
        tokio::time::sleep(pause).await;
    }
}

/// What the job of a turn says once the turn is over.
#[derive(Debug, Clone)]
pub(crate) enum TurnEnd {
    /// `done`, with a word for whoever reads the row, if there is one. A turn that was held back leaves why.
    Done(Option<&'static str>),
    /// `failed`, for this reason.
    Failed(String),
}

impl TurnEnd {
    /// End `job`. `held_back` is why the turn said nothing, when it did not.
    pub(crate) async fn close_in_tx(
        &self,
        conn: &mut PgConnection,
        job: &ClaimedAgentJob,
        held_back: Option<&str>,
    ) -> Result<(), JobTxError> {
        match self {
            TurnEnd::Done(note) => {
                close_claimed_job_in_tx(conn, job, JobEnd::Done, held_back.or(*note)).await?;
            }
            TurnEnd::Failed(reason) => {
                close_claimed_job_in_tx(conn, job, JobEnd::Failed, Some(reason)).await?;
            }
        }
        Ok(())
    }
}

/// What a job that goes back in line says to whoever takes it next (ADR-0245 CQ2-8). Nothing is a turn that begins
/// again; either of these is one that must not.
#[derive(Debug, Clone)]
pub(crate) enum Left {
    /// The turn is over but for its end: the mark of [`crate::finish_only::FinishOnly`].
    End(Value),
    /// A tool ran without a card, or was refused without one. What it returned stands in the room under this call's
    /// id, and is the turn's answer.
    Result(String),
}

/// The last statement of a transaction that gives this attempt up. `spend = false` is a wait, not an attempt.
pub(crate) async fn give_back_in_tx(
    conn: &mut PgConnection,
    job: &ClaimedAgentJob,
    delay: i64,
    reason: &str,
    spend: bool,
    left: Option<&Left>,
) -> Result<(), JobTxError> {
    let finish_only = match left {
        Some(Left::Result(call_id)) => {
            hold_claimed_job_in_tx(conn, job, Some(call_id)).await?;
            None
        }
        Some(Left::End(mark)) => Some(mark),
        None => None,
    };
    requeue_claimed_job_in_tx(conn, job, delay, reason, spend, finish_only).await?;
    Ok(())
}

/// What follows a run that is marked `failed` — and so what becomes of its job, in the same transaction.
///
/// The three are not interchangeable. A job that is closed here while its sentence is still to be written
/// leaves the person without a word: the sentence's own transaction finds nothing to close and is undone.
#[derive(Debug, Clone)]
pub(crate) enum AfterFailure {
    /// Another attempt, `delay` seconds from now. The job stands in line again, with what is `left` of this one.
    Retry {
        delay: i64,
        reason: String,
        left: Option<Left>,
    },
    /// The room is told, in the transaction that follows, and that one ends the job. Here it is only made
    /// sure that the job is still ours to do so.
    KeepOpen,
    /// Nothing. The job is over, for this reason.
    Close(String),
}

/// How marking a run `failed` came out, once it is committed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Marked {
    /// What [`AfterFailure`] says has happened to the job.
    AsAsked,
    /// The run was over before it could fail — a person stopped it, its time ran out, its answer is there.
    /// Nothing follows, whatever was asked for, and the job is closed.
    OverBefore,
}
