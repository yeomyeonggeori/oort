//! What the outbox forgets once its work is done (ADR-0242 D8 「보낼 편지함」, #8176). `momo_relay::upkeep` calls it.
//!
//! A row carries a copy of what somebody wrote: a frame its message, an agent's job the conversation it was queued with.
//! [`KEEP_FINISHED_SECONDS`] after the row is done, given up included, the copy goes:
//!
//! - **a frame** (`kind='broadcast'`) is deleted. Nothing points at one: the inbox ledger's foreign key names jobs only
//!   (migration 071);
//! - **an agent's job** (`kind='agent_job'`) stays, because that ledger holds on to it and there is code that reads a job
//!   by its number after it is over. Of its payload only [`KEPT_JOB_KEYS`] are left, and `last_error` is emptied.
//!
//! Webhook deliveries have their own seven days ([`crate::purge_finished_webhook_deliveries`]), and a push row holds ids
//! only: neither is touched here.
//!
//! **A row that is not done is never touched**, however old it is. Each call is one statement over at most `limit` rows
//! that it locks with `SKIP LOCKED`, so two relays share the work and one that dies leaves nothing half done.

use chrono::{DateTime, Utc};
use sqlx::PgPool;

/// How long a row that is done keeps what it says. Longer than anything reads it again: a retry of the same request, a
/// lease handle that outlived its job, an operator who revives the releases an old relay gave up (docs/RELEASING.md §8).
pub const KEEP_FINISHED_SECONDS: i64 = 24 * 3600;

/// The partial index both statements walk (migration `outbox_finished_words_idx`).
pub const FINISHED_WORDS_INDEX: &str = "outbox_finished_words_idx";

/// What a job that is over still says, as the text of a `text[]`: ids, times, and words from a closed list. **A key that is
/// not here is dropped**, so a new one is forgotten until somebody decides otherwise. The index names the same list, and a
/// test compares the two: to change it, build the index again in a new migration.
///
/// Read again after a job is over: `run_id` · `agent_member_id` (a completion that is sent twice, the lease check, the
/// inbox ledger's trigger), `author_member_id` · `channel_id` · `invoker_relation` · `wake_reason` (what the job's handle may
/// still do: without them the answer would change), and the memory gate reads four of these.
macro_rules! kept_job_keys {
    () => {
        "{run_id,workspace_id,channel_id,agent_member_id,author_member_id,trigger_message_id,\
trigger_message_seq,folded_message_ids,resume_from_approval_id,invoker_relation,wake_reason,\
created_from,delivery,created_at_ms}"
    };
}
pub const KEPT_JOB_KEYS: &str = kept_job_keys!();

/// The index's own condition for a job, word for word: the planner has to recognise it.
macro_rules! job_has_words {
    () => {
        concat!(
            "(last_error IS NOT NULL \
              OR CASE WHEN jsonb_typeof(payload) = 'object' \
                      THEN payload - '",
            kept_job_keys!(),
            "'::text[] <> '{}'::jsonb \
                      ELSE true END)"
        )
    };
}

/// Where a sweep has got to. The next batch starts behind it, so a backlog is walked once: what was deleted before it is
/// still in the index until vacuum has been there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Place {
    pub processed_at: DateTime<Utc>,
    pub id: i64,
}

/// What one batch did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Forgotten {
    pub rows: i64,
    /// The last row of the batch, `None` when there was none.
    pub last: Option<Place>,
}

/// A test asks PostgreSQL that both statements walk the index.
pub const FORGET_FRAMES_SQL: &str = "WITH due AS ( \
         SELECT id, processed_at FROM outbox \
          WHERE kind = 'broadcast' \
            AND status IN ('done', 'failed') \
            AND processed_at < now() - make_interval(secs => $1) \
            AND (processed_at, id) > (COALESCE($2, '-infinity'::timestamptz), COALESCE($3, 0)) \
          ORDER BY processed_at, id \
          LIMIT $4 \
            FOR UPDATE SKIP LOCKED \
     ), gone AS ( \
         DELETE FROM outbox o USING due WHERE o.id = due.id \
     ) \
     SELECT (SELECT count(*) FROM due), last.processed_at, last.id \
       FROM (SELECT 1) one \
       LEFT JOIN (SELECT processed_at, id FROM due ORDER BY processed_at DESC, id DESC LIMIT 1) last ON true";

pub const EMPTY_JOBS_SQL: &str = concat!(
    "WITH due AS ( \
         SELECT id, processed_at FROM outbox \
          WHERE kind = 'agent_job' \
            AND status IN ('done', 'failed') \
            AND ",
    job_has_words!(),
    " AND processed_at < now() - make_interval(secs => $1) \
            AND (processed_at, id) > (COALESCE($2, '-infinity'::timestamptz), COALESCE($3, 0)) \
          ORDER BY processed_at, id \
          LIMIT $4 \
            FOR NO KEY UPDATE SKIP LOCKED \
     ), emptied AS ( \
         UPDATE outbox o \
            SET last_error = NULL, \
                payload = CASE WHEN jsonb_typeof(o.payload) = 'object' \
                               THEN (SELECT COALESCE(jsonb_object_agg(said.key, said.value), '{}'::jsonb) \
                                       FROM jsonb_each(o.payload) said \
                                      WHERE said.key = ANY('",
    kept_job_keys!(),
    "'::text[])) \
                               ELSE '{}'::jsonb END \
           FROM due \
          WHERE o.id = due.id \
     ) \
     SELECT (SELECT count(*) FROM due), last.processed_at, last.id \
       FROM (SELECT 1) one \
       LEFT JOIN (SELECT processed_at, id FROM due ORDER BY processed_at DESC, id DESC LIMIT 1) last ON true"
);

/// Whether the index is there and usable. Without it a batch would read the whole table, and the relay is started before
/// the migrations are (docs/RELEASING.md §8): then the sweep waits.
pub async fn finished_rows_are_indexed(pool: &PgPool) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM pg_index \
            WHERE indexrelid = to_regclass('public.' || $1) AND indisvalid AND indisready)",
    )
    .bind(FINISHED_WORDS_INDEX)
    .fetch_one(pool)
    .await
}

/// Delete up to `limit` frames that have been done for [`KEEP_FINISHED_SECONDS`], oldest first, from behind `after` on.
pub async fn forget_finished_frames(
    pool: &PgPool,
    after: Option<Place>,
    limit: i64,
) -> Result<Forgotten, sqlx::Error> {
    batch(FORGET_FRAMES_SQL, pool, after, limit).await
}

/// Empty up to `limit` agents' jobs that have been done for [`KEEP_FINISHED_SECONDS`] and still say something. The rows and
/// their numbers stay.
pub async fn empty_finished_agent_jobs(
    pool: &PgPool,
    after: Option<Place>,
    limit: i64,
) -> Result<Forgotten, sqlx::Error> {
    batch(EMPTY_JOBS_SQL, pool, after, limit).await
}

async fn batch(
    sql: &'static str,
    pool: &PgPool,
    after: Option<Place>,
    limit: i64,
) -> Result<Forgotten, sqlx::Error> {
    let (rows, processed_at, id): (i64, Option<DateTime<Utc>>, Option<i64>) = sqlx::query_as(sql)
        .bind(KEEP_FINISHED_SECONDS as f64)
        .bind(after.map(|place| place.processed_at))
        .bind(after.map(|place| place.id))
        .bind(limit.max(1))
        .fetch_one(pool)
        .await?;
    Ok(Forgotten {
        rows,
        last: processed_at
            .zip(id)
            .map(|(processed_at, id)| Place { processed_at, id }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn squeezed(sql: &str) -> String {
        sql.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    /// A key that only one of the two knows would leave rows in the index for good, emptied over and over, or leave words
    /// where nobody looks for them.
    #[test]
    fn the_index_and_the_sweep_mean_the_same_words() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../server/Migrations");
        let migrations: Vec<String> = std::fs::read_dir(dir)
            .expect("read migrations")
            .map(|entry| entry.expect("entry").path())
            .filter(|path| {
                path.to_string_lossy()
                    .ends_with("_outbox_finished_words_idx.sql")
            })
            .map(|path| std::fs::read_to_string(path).expect("read migration"))
            .collect();
        assert_eq!(migrations.len(), 1, "one migration builds the index");
        let migration = squeezed(&migrations[0]);
        assert!(migration.contains(&format!("INDEX IF NOT EXISTS {FINISHED_WORDS_INDEX} ")));
        let condition = squeezed(job_has_words!());
        assert!(migration.contains(&condition), "{condition}");
        assert_eq!(migration.matches(KEPT_JOB_KEYS).count(), 1);
    }

    /// The statements name the statuses of a row that is done and no other.
    #[test]
    fn only_rows_that_are_done_are_named() {
        for sql in [FORGET_FRAMES_SQL, EMPTY_JOBS_SQL] {
            assert!(sql.contains("status IN ('done', 'failed')"), "{sql}");
            assert!(!sql.contains("'pending'") && !sql.contains("'processing'"));
        }
    }
}
