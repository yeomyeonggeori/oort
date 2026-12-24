//! How often the app was used and how often it went down (ADR-0238, #8174): what this process keeps in memory about
//! who sent how much today, the call that adds a batch, and the daily purge.
//!
//! * **Who sent it stays here.** The member and the workspace are keys of maps in this process and nothing else. They
//!   are not given to the database, not logged and not audited; the add function is told only what is *left* of the
//!   sender's share. A restart starts the counts again (ADR-0238 6절).
//! * **A day is the UTC day the server received the batch.** The maps are emptied when it changes.
//! * **One batch at a time, in a task of its own** ([`AppRunIntake::add`]). What is left is read, the batch is added and
//!   the share is charged under one lock, and a client that hangs up half way does not get out of the charge. Nothing
//!   is set aside in advance: a share held for a request that then does not need it would push somebody else's real
//!   version into 『그 밖의 판』, and one such row voids the week for the store gate (D5).
//! * **Nobody waits longer than a limit for a database that does not answer** ([`SEND_WITHIN`], [`PURGE_WITHIN`]). The
//!   lock is one for the whole server, so without it one dead connection would hold up every sender.
//! * **The purge does not know the switch** ([`start_purge`]): turning `MOMO_APP_RUNS` off stops new rows, and the ones
//!   already there still leave on time (D6).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Days, NaiveDate, NaiveTime, Utc};
use momo_db::sqlx::{
    self, postgres::PgArguments, postgres::PgRow, query::QueryAs, FromRow, Postgres,
};
use momo_db::PgPool;
use serde_json::Value;
use tokio::sync::{watch, Mutex};
use tokio::time::{timeout_at, Instant};
use uuid::Uuid;

use crate::error::ApiError;
use crate::rate_limit::SlidingWindowRateLimiter;
use crate::AppState;

/// D3's limits, each **[추정]** in the ADR.
pub const SENDS_PER_HOUR: u32 = 12;
pub const SESSIONS_PER_PERSON: u32 = 200;
pub const NEW_VERSIONS_PER_PERSON: u32 = 3;
pub const NEW_VERSIONS_PER_WORKSPACE: u32 = 40;
pub const NEW_VERSIONS_PER_INSTALLATION: u32 = 200;

const HOUR: Duration = Duration::from_secs(3600);
/// One send, from its turn behind the others to the database's answer. Longer than the `lock_timeout` of the function.
const SEND_WITHIN: Duration = Duration::from_secs(10);
/// One purge. It writes both tables anew.
const PURGE_WITHIN: Duration = Duration::from_secs(60);
/// D6: once a day. The first one runs when the server starts.
const PURGE_EVERY: Duration = Duration::from_secs(24 * 3600);
/// After a purge that failed or got no answer.
const PURGE_RETRY: Duration = Duration::from_secs(3600);

#[derive(Default)]
struct PersonToday {
    sessions: u32,
    new_versions: u32,
}

/// Today's shares. Deliberately without `Debug`: the keys are people.
#[derive(Default)]
struct Today {
    day: Option<NaiveDate>,
    people: HashMap<Uuid, PersonToday>,
    workspaces: HashMap<Uuid, u32>,
    installation: u32,
}

/// What one sender may still add today.
#[derive(Debug, PartialEq, Eq)]
struct Left {
    sessions: u32,
    new_versions: u32,
}

impl Today {
    fn left(&mut self, day: NaiveDate, member: Uuid, workspace: Uuid) -> Left {
        if self.day != Some(day) {
            *self = Today {
                day: Some(day),
                ..Today::default()
            };
        }
        let (sessions, person) = self
            .people
            .get(&member)
            .map_or((0, 0), |spent| (spent.sessions, spent.new_versions));
        let workspace = self.workspaces.get(&workspace).copied().unwrap_or(0);
        Left {
            sessions: SESSIONS_PER_PERSON.saturating_sub(sessions),
            new_versions: NEW_VERSIONS_PER_PERSON
                .saturating_sub(person)
                .min(NEW_VERSIONS_PER_WORKSPACE.saturating_sub(workspace))
                .min(NEW_VERSIONS_PER_INSTALLATION.saturating_sub(self.installation)),
        }
    }

    fn charge(&mut self, member: Uuid, workspace: Uuid, sessions: u32, new_versions: u32) {
        let person = self.people.entry(member).or_default();
        person.sessions = person.sessions.saturating_add(sessions);
        person.new_versions = person.new_versions.saturating_add(new_versions);
        if new_versions > 0 {
            let workspace = self.workspaces.entry(workspace).or_default();
            *workspace = workspace.saturating_add(new_versions);
            self.installation = self.installation.saturating_add(new_versions);
        }
    }
}

/// One checked batch: `lines` is the JSON array the add function reads, `sessions` the sum over it.
pub struct Batch {
    pub id: Uuid,
    pub lines: Value,
    pub sessions: u32,
}

/// What the sender is told.
#[derive(Debug, PartialEq, Eq)]
pub enum Added {
    /// Counted now, or counted before. The two are not told apart (D6).
    Counted,
    /// Over today's sessions; nothing was kept. The same batch is welcome after this many seconds.
    OverSessions { retry_after: u64 },
}

/// The process's own record of who sent how much. One per server, shared by every request.
#[derive(Default)]
pub struct AppRunIntake {
    /// A map of its own: the limiter sweeps with the window of the call that triggers the sweep.
    sends: SlidingWindowRateLimiter,
    today: Mutex<Today>,
}

impl AppRunIntake {
    /// Count one request of `member`, whatever comes of it. `Err` is the `Retry-After` of the thirteenth in an hour.
    pub fn count_send(&self, member: Uuid) -> Result<(), u64> {
        let verdict = self.sends.check(&member.to_string(), SENDS_PER_HOUR, HOUR);
        if verdict.allowed {
            Ok(())
        } else {
            Err(verdict.retry_after_seconds)
        }
    }

    /// Add `batch` within what `member` has left today, and charge what it took. 503 when the database does not answer
    /// in time: nothing is charged then, and the same batch is welcome again whether or not it was kept.
    pub async fn add(
        self: &Arc<Self>,
        pool: &PgPool,
        workspace: Uuid,
        member: Uuid,
        batch: Batch,
    ) -> Result<Added, ApiError> {
        self.add_within(SEND_WITHIN, pool, workspace, member, batch)
            .await
    }

    async fn add_within(
        self: &Arc<Self>,
        within: Duration,
        pool: &PgPool,
        workspace: Uuid,
        member: Uuid,
        batch: Batch,
    ) -> Result<Added, ApiError> {
        let deadline = Instant::now() + within;
        let intake = Arc::clone(self);
        let pool = pool.clone();
        tokio::spawn(async move {
            let Ok(mut today) = timeout_at(deadline, intake.today.lock()).await else {
                return Err(no_answer());
            };
            let now = Utc::now();
            let left = today.left(now.date_naive(), member, workspace);
            let add = sqlx::query_as::<_, (String, i32)>(
                "SELECT outcome, new_versions \
                   FROM momo_app_runs_private.add_app_runs($1, $2, $3, $4)",
            )
            .bind(batch.id)
            .bind(&batch.lines)
            .bind(i32::try_from(left.sessions).unwrap_or(0))
            .bind(i32::try_from(left.new_versions).unwrap_or(0));
            let Some((outcome, new_versions)) = answer_by(deadline, &pool, add)
                .await
                .map_err(|error| refused("app_runs.add", error))?
            else {
                return Err(no_answer());
            };
            Ok(match outcome.as_str() {
                "added" => {
                    let new_versions = u32::try_from(new_versions).unwrap_or(0);
                    today.charge(member, workspace, batch.sessions, new_versions);
                    Added::Counted
                }
                "already_received" => Added::Counted,
                _ => Added::OverSessions {
                    retry_after: seconds_to_next_day(now),
                },
            })
        })
        .await
        .map_err(|error| ApiError::internal("app_runs.add", error))?
    }
}

/// The one row of `query`, or `None` when it has not come by `deadline`. Waiting for a free connection counts.
async fn answer_by<T>(
    deadline: Instant,
    pool: &PgPool,
    query: QueryAs<'_, Postgres, T, PgArguments>,
) -> Result<Option<T>, sqlx::Error>
where
    T: for<'r> FromRow<'r, PgRow> + Send + Unpin,
{
    let Ok(conn) = timeout_at(deadline, pool.acquire()).await else {
        return Ok(None);
    };
    let mut conn = conn?;
    match timeout_at(deadline, query.fetch_one(&mut *conn)).await {
        Ok(row) => row.map(Some),
        Err(_) => {
            // Closed, not given back: a connection that owes an answer would keep its place in the pool for as long
            // as the answer takes, and the pool is everybody's.
            drop(conn.detach());
            Ok(None)
        }
    }
}

/// A send that got no answer. The line in the log says that it happened and nothing about whose it was. Unlike the
/// other uses of [`ApiError::busy`] the batch may have been kept: its id is what makes the retry safe.
fn no_answer() -> ApiError {
    tracing::warn!("an app runs send got no answer from the database in time");
    ApiError::busy(5)
}

/// The functions check the rules again and say so with 22023. That is the caller's 400: the api checked first, so only
/// a clock that disagrees about today gets here. A lock that did not come in time is a 503 that may be tried again.
pub(crate) fn refused(context: &'static str, error: sqlx::Error) -> ApiError {
    let code = error
        .as_database_error()
        .and_then(|error| error.code().map(|code| code.into_owned()));
    match code.as_deref() {
        Some("22023") => ApiError::bad_request("the days are outside what this server takes"),
        Some("55P03") => ApiError::busy(5),
        _ => ApiError::internal(context, error),
    }
}

fn seconds_to_next_day(now: DateTime<Utc>) -> u64 {
    let next = now
        .date_naive()
        .checked_add_days(Days::new(1))
        .map(|day| day.and_time(NaiveTime::MIN).and_utc());
    next.and_then(|next| u64::try_from((next - now).num_seconds()).ok())
        .map_or(1, |seconds| seconds + 1)
}

/// Purge now and then once a day until `stop` changes. It takes the whole state and does **not** ask it whether the
/// switch is on.
pub fn start_purge(state: &AppState, stop: watch::Receiver<bool>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(purge_loop(state.pool.clone(), stop, PURGE_PACE))
}

/// How long one purge may take, and how long to wait after one that worked and one that did not.
#[derive(Clone, Copy)]
struct PurgePace {
    within: Duration,
    every: Duration,
    retry: Duration,
}

const PURGE_PACE: PurgePace = PurgePace {
    within: PURGE_WITHIN,
    every: PURGE_EVERY,
    retry: PURGE_RETRY,
};

async fn purge_loop(pool: PgPool, mut stop: watch::Receiver<bool>, pace: PurgePace) {
    loop {
        let purge = sqlx::query_as::<_, (i64, i64)>(
            "SELECT daily_rows, batches FROM momo_app_runs_private.purge_app_runs()",
        );
        let wait = match answer_by(Instant::now() + pace.within, &pool, purge).await {
            Ok(Some((daily_rows, batches))) => {
                tracing::info!(daily_rows, batches, "app runs purged");
                pace.every
            }
            Ok(None) => {
                tracing::warn!("app runs were not purged: no answer from the database in time; trying again in an hour");
                pace.retry
            }
            Err(error) => {
                tracing::warn!(error = %error, "app runs were not purged; trying again in an hour");
                pace.retry
            }
        };
        tokio::select! {
            _ = stop.changed() => return,
            () = tokio::time::sleep(wait) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, Write};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tracing_subscriber::fmt::MakeWriter;

    #[derive(Clone, Default)]
    struct Capture(Arc<std::sync::Mutex<Vec<u8>>>);

    impl Write for Capture {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl<'a> MakeWriter<'a> for Capture {
        type Writer = Capture;
        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }

    /// A database that takes every connection and never says a word, and how many it took.
    async fn silent_database() -> (PgPool, Arc<AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let taken = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&taken);
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((stream, _)) = listener.accept().await {
                count.fetch_add(1, Ordering::SeqCst);
                held.push(stream);
            }
        });
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy(&format!("postgres://unused:unused@127.0.0.1:{port}/unused"))
            .unwrap();
        (pool, taken)
    }

    fn one_session(id: Uuid) -> Batch {
        Batch {
            id,
            lines: serde_json::json!([]),
            sessions: 1,
        }
    }

    #[tokio::test]
    async fn a_database_that_never_answers_is_a_503_for_everyone_after_the_same_wait() {
        let (pool, _) = silent_database().await;
        let logs = Capture::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(logs.clone())
            .with_max_level(tracing::Level::TRACE)
            .finish();
        let _logging = tracing::subscriber::set_default(subscriber);
        let intake = Arc::new(AppRunIntake::default());
        let started = Instant::now();
        let mut names = Vec::new();
        let mut sends = Vec::new();
        for _ in 0..6 {
            let (workspace, member, id) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
            names.extend([workspace, member, id].map(|id| id.to_string()));
            let (intake, pool) = (Arc::clone(&intake), pool.clone());
            sends.push(tokio::spawn(async move {
                let within = Duration::from_secs(1);
                intake
                    .add_within(within, &pool, workspace, member, one_session(id))
                    .await
            }));
        }
        for send in sends {
            let refused = send.await.unwrap().expect_err("nobody answered");
            assert_eq!(refused.status, axum::http::StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(refused.retry_after_seconds, Some(5));
        }
        // One after the other would be six seconds.
        let took = started.elapsed();
        assert!(
            (Duration::from_secs(1)..Duration::from_secs(4)).contains(&took),
            "{took:?}"
        );
        assert!(
            intake.today.lock().await.people.is_empty(),
            "nobody is charged"
        );
        let logs = String::from_utf8_lossy(&logs.0.lock().unwrap()).into_owned();
        assert_eq!(
            logs.matches("an app runs send got no answer").count(),
            6,
            "{logs}"
        );
        for name in names {
            assert!(!logs.contains(&name), "the log names {name}: {logs}");
        }
    }

    /// The turns are first come, first served, so the one in front lets go in time. This is for when it does not.
    #[tokio::test]
    async fn a_turn_that_never_comes_is_a_503_too() {
        let (pool, _) = silent_database().await;
        let intake = Arc::new(AppRunIntake::default());
        let _held = intake.today.lock().await;
        let (within, batch) = (Duration::from_millis(200), one_session(Uuid::new_v4()));
        let send = intake.add_within(within, &pool, Uuid::new_v4(), Uuid::new_v4(), batch);
        let refused = tokio::time::timeout(Duration::from_secs(5), send)
            .await
            .expect("it still waits for its turn")
            .expect_err("nobody answered");
        assert_eq!(refused.status, axum::http::StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn a_purge_without_an_answer_is_said_once_and_tried_again() {
        assert_eq!(PURGE_PACE.within, Duration::from_secs(60));
        assert_eq!(PURGE_PACE.retry, Duration::from_secs(3600));
        assert_eq!(PURGE_PACE.every, Duration::from_secs(24 * 3600));
        let (pool, taken) = silent_database().await;
        let logs = Capture::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(logs.clone())
            .with_max_level(tracing::Level::INFO)
            .finish();
        let _logging = tracing::subscriber::set_default(subscriber);
        let (stop, stopped) = watch::channel(false);
        let pace = PurgePace {
            within: Duration::from_millis(100),
            every: Duration::from_secs(24 * 3600),
            retry: Duration::from_millis(100),
        };
        let task = tokio::spawn(purge_loop(pool, stopped, pace));
        let started = Instant::now();
        while taken.load(Ordering::SeqCst) < 3 {
            assert!(
                started.elapsed() < Duration::from_secs(20),
                "it was not tried again"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        stop.send(true).unwrap();
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("it stops")
            .unwrap();
        let logs = String::from_utf8_lossy(&logs.0.lock().unwrap()).into_owned();
        let said = logs.matches("app runs were not purged: no answer").count();
        assert!((2..=4).contains(&said), "a line for each try: {logs}");
    }

    fn day(n: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 12, n).unwrap()
    }

    #[test]
    fn a_share_is_the_smallest_of_the_three_and_comes_back_the_next_day() {
        let mut today = Today::default();
        let (home, other) = (Uuid::new_v4(), Uuid::new_v4());
        let me = Uuid::new_v4();
        let left = |today: &mut Today, n, who, place| {
            let left = today.left(day(n), who, place);
            (left.sessions, left.new_versions)
        };
        assert_eq!(left(&mut today, 1, me, home), (200, 3));
        today.charge(me, home, 150, 3);
        assert_eq!(left(&mut today, 1, me, home), (50, 0), "the person's own");
        assert_eq!(left(&mut today, 1, Uuid::new_v4(), home), (200, 3));

        for _ in 0..12 {
            today.charge(Uuid::new_v4(), home, 0, 3);
        }
        assert_eq!(left(&mut today, 1, Uuid::new_v4(), home).1, 1, "39 of 40");
        today.charge(Uuid::new_v4(), home, 0, 1);
        assert_eq!(left(&mut today, 1, Uuid::new_v4(), home).1, 0, "40 of 40");
        assert_eq!(left(&mut today, 1, Uuid::new_v4(), other).1, 3);

        for _ in 0..53 {
            today.charge(Uuid::new_v4(), Uuid::new_v4(), 0, 3);
        }
        assert_eq!(
            left(&mut today, 1, Uuid::new_v4(), other).1,
            1,
            "199 of 200"
        );
        today.charge(Uuid::new_v4(), Uuid::new_v4(), 0, 1);
        assert_eq!(
            left(&mut today, 1, Uuid::new_v4(), other).1,
            0,
            "200 of 200"
        );
        assert_eq!(left(&mut today, 1, me, home).0, 50);

        assert_eq!(left(&mut today, 2, me, home), (200, 3), "a new UTC day");
        assert!(today.people.is_empty() && today.workspaces.is_empty());
    }

    #[test]
    fn the_thirteenth_send_in_an_hour_waits_and_somebody_else_does_not() {
        let intake = AppRunIntake::default();
        let me = Uuid::new_v4();
        for _ in 0..SENDS_PER_HOUR {
            assert_eq!(intake.count_send(me), Ok(()));
        }
        let wait = intake.count_send(me).unwrap_err();
        assert!((3500..=3600).contains(&wait), "{wait}");
        assert_eq!(intake.count_send(Uuid::new_v4()), Ok(()));
    }

    #[test]
    fn the_wait_ends_on_the_next_utc_day() {
        let now = day(24).and_hms_opt(23, 59, 30).unwrap().and_utc();
        assert_eq!(seconds_to_next_day(now), 31);
        let now = day(24).and_time(NaiveTime::MIN).and_utc();
        assert_eq!(seconds_to_next_day(now), 24 * 3600 + 1);
    }
}
