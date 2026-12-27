//! What the relay clears away beside sending (ADR-0242 D8, #8176): the outbox rows that have been done for a day
//! ([`momo_outbox::forget`]) and the link cache's rows that are past their time.
//!
//! It is a task of its own ([`run`]), because the frames must not wait for it. It goes in small batches, each one statement
//! and so one transaction, and rests after every one for longer than it took: a backlog of a million rows is worked off in
//! minutes and leaves the database most of its time. Two relays share the work (`SKIP LOCKED`). One that dies loses at most
//! the batch it had in hand, and the next one finds the rest where it was.

use std::time::Duration;

use momo_db::sqlx::{self, PgPool};
use momo_outbox::{
    empty_finished_agent_jobs, finished_rows_are_indexed, forget_finished_frames, Forgotten,
};
use tokio::time::Instant;

/// How often the relay looks for rows whose day is over.
const LOOK_EVERY: Duration = Duration::from_secs(60);
const FRAMES_PER_BATCH: i64 = 500;
/// A job carries a conversation, so fewer of them make a batch.
const JOBS_PER_BATCH: i64 = 100;
/// A batch is followed by a rest this many times as long as it took, and never shorter than [`SHORTEST_REST`].
const REST_TIMES: u32 = 3;
const SHORTEST_REST: Duration = Duration::from_millis(50);

/// The link cache is cleared when the relay starts and once a day from then on.
const LINKS_EVERY: Duration = Duration::from_secs(24 * 3600);
const LINKS_PER_BATCH: i64 = 1000;

/// What one sweep did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Swept {
    /// Frames that are gone.
    pub frames: i64,
    /// Agents' jobs that no longer say anything.
    pub jobs: i64,
}

/// Forget every outbox row whose day is over. `None` when the index is not there yet, and then nothing was read.
pub async fn sweep_outbox(pool: &PgPool) -> Result<Option<Swept>, sqlx::Error> {
    if !finished_rows_are_indexed(pool).await? {
        return Ok(None);
    }
    let mut swept = Swept::default();
    let mut after = None;
    loop {
        let begun = Instant::now();
        let batch = forget_finished_frames(pool, after, FRAMES_PER_BATCH).await?;
        swept.frames += batch.rows;
        after = batch.last;
        if is_the_last(batch, FRAMES_PER_BATCH) {
            break;
        }
        rest_after(begun).await;
    }
    after = None;
    loop {
        let begun = Instant::now();
        let batch = empty_finished_agent_jobs(pool, after, JOBS_PER_BATCH).await?;
        swept.jobs += batch.rows;
        after = batch.last;
        if is_the_last(batch, JOBS_PER_BATCH) {
            break;
        }
        rest_after(begun).await;
    }
    Ok(Some(swept))
}

/// A batch that is not full has reached the end of what is due. A row that somebody else has locked is left for the next
/// sweep.
fn is_the_last(batch: Forgotten, limit: i64) -> bool {
    batch.rows < limit || batch.last.is_none()
}

async fn rest_after(begun: Instant) {
    tokio::time::sleep((begun.elapsed() * REST_TIMES).max(SHORTEST_REST)).await;
}

/// Walks the primary key once, a page at a time. The delete asks for the time again: a row that was fetched anew while the
/// page was read stays.
const FORGET_LINKS_SQL: &str = "WITH page AS ( \
         SELECT workspace_id, url_key FROM unfurl_url_cache \
          WHERE (workspace_id, url_key) \
                > (COALESCE($1, '00000000-0000-0000-0000-000000000000'::uuid), COALESCE($2, '')) \
          ORDER BY workspace_id, url_key \
          LIMIT $3 \
     ), gone AS ( \
         DELETE FROM unfurl_url_cache c USING page \
          WHERE c.workspace_id = page.workspace_id AND c.url_key = page.url_key \
            AND c.expires_at <= now() \
      RETURNING 1 \
     ) \
     SELECT (SELECT count(*) FROM page), (SELECT count(*) FROM gone), last.workspace_id, last.url_key \
       FROM (SELECT 1) one \
       LEFT JOIN (SELECT workspace_id, url_key FROM page \
                   ORDER BY workspace_id DESC, url_key DESC LIMIT 1) last ON true";

/// Delete every row of `unfurl_url_cache` that is past its time. Nothing reads such a row (`momo_unfurl::store::cache_lookup`
/// asks for the time as well), and a message's own card is another table.
pub async fn forget_old_links(pool: &PgPool) -> Result<i64, sqlx::Error> {
    let mut gone = 0;
    let mut after: (Option<uuid::Uuid>, Option<String>) = (None, None);
    loop {
        let begun = Instant::now();
        let (read, deleted, workspace, key): (i64, i64, Option<uuid::Uuid>, Option<String>) =
            sqlx::query_as(FORGET_LINKS_SQL)
                .bind(after.0)
                .bind(&after.1)
                .bind(LINKS_PER_BATCH)
                .fetch_one(pool)
                .await?;
        gone += deleted;
        if read < LINKS_PER_BATCH {
            return Ok(gone);
        }
        after = (workspace, key);
        rest_after(begun).await;
    }
}

/// Clear away for as long as the relay runs. What fails is tried again at the next look.
pub async fn run(pool: PgPool) {
    let mut ticker = tokio::time::interval(LOOK_EVERY);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut links_due = Instant::now();
    let mut told_to_wait = false;
    loop {
        ticker.tick().await;
        match sweep_outbox(&pool).await {
            Ok(Some(swept)) => {
                told_to_wait = false;
                if swept != Swept::default() {
                    tracing::info!(
                        frames = swept.frames,
                        jobs = swept.jobs,
                        "finished outbox rows were cleared away"
                    );
                }
            }
            Ok(None) if !told_to_wait => {
                told_to_wait = true;
                tracing::warn!(
                    index = momo_outbox::FINISHED_WORDS_INDEX,
                    "finished outbox rows stay until the migration has built the index"
                );
            }
            Ok(None) => {}
            Err(error) => tracing::warn!(error = %error, "clearing the outbox failed"),
        }
        if Instant::now() >= links_due {
            match forget_old_links(&pool).await {
                Ok(gone) => {
                    links_due = Instant::now() + LINKS_EVERY;
                    tracing::info!(rows = gone, "old link previews were cleared away");
                }
                Err(error) => tracing::warn!(error = %error, "clearing old link previews failed"),
            }
        }
    }
}
