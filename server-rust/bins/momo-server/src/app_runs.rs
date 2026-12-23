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
//! * **The purge does not know the switch** ([`start_purge`]): turning `MOMO_APP_RUNS` off stops new rows, and the ones
//!   already there still leave on time (D6).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Days, NaiveDate, NaiveTime, Utc};
use momo_db::sqlx;
use momo_db::PgPool;
use serde_json::Value;
use tokio::sync::{watch, Mutex};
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
/// D6: once a day. The first one runs when the server starts.
const PURGE_EVERY: Duration = Duration::from_secs(24 * 3600);
/// After a purge that failed.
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

    /// Add `batch` within what `member` has left today, and charge what it took.
    pub async fn add(
        self: &Arc<Self>,
        pool: &PgPool,
        workspace: Uuid,
        member: Uuid,
        batch: Batch,
    ) -> Result<Added, ApiError> {
        let intake = Arc::clone(self);
        let pool = pool.clone();
        tokio::spawn(async move {
            let mut today = intake.today.lock().await;
            let now = Utc::now();
            let left = today.left(now.date_naive(), member, workspace);
            let (outcome, new_versions): (String, i32) = sqlx::query_as(
                "SELECT outcome, new_versions \
                   FROM momo_app_runs_private.add_app_runs($1, $2, $3, $4)",
            )
            .bind(batch.id)
            .bind(&batch.lines)
            .bind(i32::try_from(left.sessions).unwrap_or(0))
            .bind(i32::try_from(left.new_versions).unwrap_or(0))
            .fetch_one(&pool)
            .await
            .map_err(|error| refused("app_runs.add", error))?;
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
    tokio::spawn(purge_loop(state.pool.clone(), stop))
}

async fn purge_loop(pool: PgPool, mut stop: watch::Receiver<bool>) {
    loop {
        let purged: Result<(i64, i64), sqlx::Error> = sqlx::query_as(
            "SELECT daily_rows, batches FROM momo_app_runs_private.purge_app_runs()",
        )
        .fetch_one(&pool)
        .await;
        let wait = match purged {
            Ok((daily_rows, batches)) => {
                tracing::info!(daily_rows, batches, "app runs purged");
                PURGE_EVERY
            }
            Err(error) => {
                tracing::warn!(error = %error, "app runs were not purged; trying again in an hour");
                PURGE_RETRY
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
