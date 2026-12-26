//! The worker-side `agent_job` claim — the third consumer feed (B5.1).
//!
//! [`crate::relay`] owns the `broadcast` claim and [`crate::gateway`] owns the
//! *leased* `agent_job` claim an external gateway polls over HTTP. This module
//! owns the remaining one: the in-process **worker** claim that Swift
//! `workers/AgentWorker/.../WorkerService.claimOne()` (:159-186) performs, i.e.
//! the jobs the server enqueues with `method='publish'`
//! (`MessageRoutes.swift:2090-2100`, `jobMethod = agentGateway.enabled ?
//! "gateway" : "publish"`).
//!
//! It lives here for the same reason the other two do: `momo-outbox` is the one
//! crate allowed to contain `outbox` SQL (invariant #3), so the arrival of a
//! third consumer must not scatter a third claim statement across the workspace.
//!
//! ## The three claims cannot drain each other
//!
//! | claim | `kind` | `method` |
//! |---|---|---|
//! | [`crate::relay::claim_broadcast_batch`] | `broadcast` | any |
//! | [`crate::gateway::claim_gateway_jobs_in_tx`] | `agent_job` | `= 'gateway'` |
//! | [`claim_agent_job_batch`] | `agent_job` | `= ANY(['publish','resume_approval'])` |
//!
//! The worker predicate is an explicit **allow-list** ([`WORKER_JOB_METHODS`]),
//! not Swift's `method <> 'gateway'`. B5.1 set it to `= 'publish'` alone and
//! wrote down why: the approval-resume path did not exist, so an equality
//! predicate left `method='resume_approval'` rows untouched for their future
//! consumer instead of claiming work this binary would have to fail.
//!
//! **goal SRV-T1 is that consumer**, so the allow-list now admits the second
//! method. The shape stays an allow-list rather than becoming Swift's `<>`
//! because the two are not equivalent under growth: `<>` claims every method
//! anyone ever adds, including one written for a consumer that does not exist
//! yet, and the failure mode is silent — the row is claimed, found
//! un-runnable, and retried until its attempt budget is spent. An allow-list
//! leaves an unknown method alone, which is the same courtesy B5.1 extended to
//! this batch.
//!
//! ## The two payload shapes this claim carries, and what they share
//!
//! The claim itself is payload-blind — it reads `kind`, `method`,
//! `partition_key`, `status` and the lease columns, and hands `payload` back as
//! opaque text. That is deliberate, and it is also why the contract below has to
//! be written down somewhere: **nothing in this statement would notice if a
//! producer emitted a shape the consumer cannot decode.** The row would be
//! claimed, fail to decode, and be retired as poison — and because the claim
//! serializes per agent, a poison row is not one lost turn, it is that agent
//! blocked until someone reads the logs.
//!
//! | key | `publish` | `resume_approval` | required by the consumer |
//! |---|---|---|---|
//! | `agent_member_id` | ✅ | ✅ | **yes** — no agent, no turn |
//! | `channel_id` | ✅ | ✅ | **yes** — nowhere to answer |
//! | `run_id` | ✅ | ✅ | in practice (a job without one is retired) |
//! | `model`, `prompt` | ✅ | ✅ | no (defaults) |
//! | `recent_messages`, `system_prompt`, `enabled_tools`, `tools`, `tool_grants` | ✅ | ❌ | no |
//! | `resume_from_approval_id` | ❌ | ✅ | no — its **presence is the discriminator** |
//! | `approved_tool_call`, `approved_by` | ❌ | ✅ | no, but a resume without them runs nothing |
//! | `step_count`, `max_steps`, `depth` | ❌ | ✅ | no — carries the G3 budget across the pause |
//!
//! The two shapes agree on exactly the fields the consumer requires, which is
//! what lets one claim, one decoder and one per-agent lease serve both. A
//! `resume_approval` row is deliberately *smaller*: rather than freezing a
//! stale copy across an approval wait, `momo-agent-worker/src/lib.rs`
//! (`AgentWorker::hydrate_resume_context`) re-reads the live channel window
//! (`momo_messaging::agent_context_window_for_member_in_tx`), the agent's
//! current effective system prompt and profile `enabled_tools`
//! (`momo_agent::load_agent_resume_context_in_tx`), and applies the current
//! channel read tier (`momo-agent-worker/src/read_floor.rs`
//! `hold_recent_messages_to_read_floor`) right before running the approved tool.
//! `AgentWorker::process` then re-evaluates team memory (`serving::serve`),
//! assembles the chat array under `max_context_chars` (`context::assemble`),
//! and appends the tool result as the final user turn.
//!
//! `partition_key` is `agent_member_id` for **both**, and that is not a detail:
//! it is what stops a first-turn job and a resume job for the same agent from
//! running at once and interleaving two answers into one conversation.
//!
//! ## This claim runs as a BYPASSRLS role
//!
//! There is **no workspace predicate here and no tenant GUC is set** — a worker
//! drains every tenant. So the caller must connect as the BYPASSRLS `momo_worker`
//! role (`infra/rust/sql/bootstrap_roles.sql:32`). Under a NOBYPASSRLS role the
//! `outbox` policy evaluates `current_setting('app.workspace_id', true)::uuid`
//! against an unset GUC and Postgres answers
//! `22P02 invalid input syntax for type uuid: ""` — a posture failure that reads
//! like a payload failure. Same rule as `crate::relay`'s broadcast claim.
//!
//! ## Why per-agent serialization is in the SQL, not in the loop
//!
//! L4 §3.5 makes `partition_key = agent_member_id` the per-agent serialization
//! key. Swift approximates it with `LIMIT 1` inside a single-threaded drain
//! loop, which holds only while exactly one worker process exists — two workers
//! (or one worker with a batch) would run two turns for the same agent at once
//! and interleave two answers into one conversation.
//!
//! [`claim_agent_job_batch`] makes the guarantee structural instead, with two
//! predicates that together admit **at most one in-flight job per
//! `partition_key`**:
//!
//! * `NOT EXISTS (… status = 'processing' AND partition_key IS NOT DISTINCT
//!   FROM o.partition_key)` — an agent that already has a claimed job is not
//!   eligible at all, across processes;
//! * `row_number() OVER (PARTITION BY o.partition_key ORDER BY o.id) = 1` —
//!   within one batch only the *oldest* pending job of each agent is a
//!   candidate, so a batch cannot do what a second process is forbidden to do.
//!
//! Two claimers racing on the same agent resolve through `FOR UPDATE … SKIP
//! LOCKED`: the loser skips the row-locked rank-1 job, and rank 2 was never in
//! its candidate set, so it claims nothing for that agent rather than the
//! *next* job. `IS NOT DISTINCT FROM` (not `=`) is what makes a NULL
//! `partition_key` group with the other NULLs instead of matching nothing —
//! a job with no partition key is serialized conservatively rather than
//! unbounded.
//!
//! ## Why the claim also takes a lease
//!
//! Serialization has a cost the broadcast claim does not pay: if a worker dies
//! between the claim and the settle, its row stays `processing` forever, and the
//! `NOT EXISTS` above would then block **every future job for that agent**, not
//! just lose one. A crash would silence an agent permanently.
//!
//! Migration 008 already put the answer on the `outbox` row — its header states
//! it exactly: "these columns make that claim durable so overlapping consumers
//! cannot both start provider work, while an expired owner can be taken over
//! after a crash". So this claim writes `lease_owner`/`lease_acquired_at`/
//! `lease_expires_at` like the gateway one, and:
//!
//! * only a **live** lease blocks its partition, so a dead worker's grip expires
//!   on its own with no reaper;
//! * an **expired-lease `processing`** row is itself claimable again, so the
//!   turn is retried rather than lost (`attempts` still increments, so
//!   `max_attempts` continues to bound it).
//!
//! A `processing` row with **no** lease at all keeps blocking — that is another
//! consumer's in-flight job (a Swift AgentWorker sets no lease), and refusing to
//! run beside it is the whole point of per-agent serialization.
//!
//! The lease must outlast a turn (provider timeout plus commit), so it is a
//! caller parameter with a deliberately generous default,
//! [`DEFAULT_WORKER_LEASE_SECONDS`], and it is counted from the turn's own start
//! ([`begin_claimed_job_in_tx`]), not from the claim: the last job of a batch may
//! wait minutes for the ones before it.
//!
//! ## Who may end a claimed job, and when (ADR-0245 CQ2 · CQ3)
//!
//! The claim mints a `lease_owner`. **It is the capability to end the job**: every
//! statement below names it, beside `status = 'processing'`, and a statement that
//! finds no such row changes nothing.
//!
//! | function | called | no such row |
//! |---|---|---|
//! | [`begin_claimed_job_in_tx`] | last in the transaction that starts a turn; the lease runs from now | `false`: undo the start |
//! | [`hold_claimed_job_in_tx`] | last in a transaction that writes something of a turn that goes on | [`ClaimError::NotMine`]: undo it |
//! | [`name_run_of_claimed_job_in_tx`] | last in the transaction that makes the run of a job that came without one | the same |
//! | [`close_claimed_job_in_tx`] | last in the transaction that writes the turn's **result** | the same |
//! | [`requeue_claimed_job_in_tx`] | last in the transaction that gives the attempt up | the same |
//! | [`settle_claimed_job`] | after such a transaction, for a road that wrote no result | 0, and that is normal |
//! | [`closed_by_this_claim`] | after such a transaction, by a claim that brought the count of an earlier one along | `false`: the job goes on, and the count with it |
//! | [`renew_claimed_jobs`] | while turns run, for all of them at once | says which jobs somebody else now holds |
//!
//! So a job has at most one result, whoever else thought it was theirs, and the end
//! of the job and the result are one commit: there is no instant at which an answer
//! is in the room and its job can still be taken and run again. An owner whose lease
//! has run out but whose job nobody took is still the owner — the fence asks *whose*
//! the job is, not how late it is.
//!
//! The job is always the **last** row such a transaction locks (run → channel
//! counter → message → job), which is why these are the last statement and not the
//! first. `mark_done` / `mark_failed` / `requeue` in [`crate::relay`] address a row
//! by `id` alone. They belong to the feeds that have one consumer each, and this
//! module does not use them.

use chrono::{DateTime, Utc};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

/// `outbox.last_error` a human stop writes onto the jobs it retires
/// (`AgentRunRoutes.swift:509`).
///
/// It is a *reason*, not a failure: the row is settled `done`, and this string
/// is what tells an operator reading the outbox why a job was never run.
pub const RUN_CANCELLED_JOB_LAST_ERROR: &str = "human cancelled agent run";

/// `outbox.method` for a first-turn job (Swift `MessageRoutes.swift:2091`).
pub const WORKER_JOB_METHOD: &str = "publish";

/// `outbox.method` for the job an approved approval decision enqueues (Swift
/// `ApprovalDecisionRoutes.enqueueResume` :721).
///
/// Reserved out of the claim predicate by B5.1 and **consumed for the first time
/// by goal SRV-T1**. Until then the decision route did not exist, so no row
/// could carry this method; now that it does, a row left unclaimed would be a
/// person who tapped 승인 and watched nothing happen — with no error anywhere,
/// because an unclaimed row is not a failed row.
pub const RESUME_APPROVAL_JOB_METHOD: &str = "resume_approval";

/// Every `method` this worker claims.
///
/// Kept as one array bound with `= ANY($2)` rather than as two claim functions:
/// the per-agent serialization guarantee below is a property of the **whole**
/// claim (`NOT EXISTS … IS NOT DISTINCT FROM o.partition_key` plus
/// `row_number() … = 1`), and two separate claims would each hold it for their
/// own method while breaking it across the pair — a first-turn job and a resume
/// job for the same agent could then run at once and interleave two answers into
/// one conversation, which is the exact failure this module was built to make
/// impossible.
pub const WORKER_JOB_METHODS: [&str; 2] = [WORKER_JOB_METHOD, RESUME_APPROVAL_JOB_METHOD];

/// How long a claimed turn holds its agent's partition before another worker may
/// take it over. Comfortably longer than the Swift transport's 120 s request
/// ceiling (`HermesTransport.requestTimeout`) plus the commit, so a slow-but-live
/// turn is never taken over in practice.
pub const DEFAULT_WORKER_LEASE_SECONDS: i64 = 300;

/// A claimed `agent_job` row, flipped to `processing` and ready to run.
///
/// Carries more than [`crate::relay::ClaimedRow`] because an agent turn needs
/// its tenant (`workspace_id`, for the RLS GUC) and its serialization key
/// (`partition_key = agent_member_id`) before the payload is even parsed.
#[derive(Debug, Clone)]
pub struct ClaimedAgentJob {
    pub id: i64,
    pub workspace_id: Uuid,
    /// Already incremented by the claim, so a retry count is deterministic.
    pub attempts: i32,
    pub method: String,
    /// The raw `payload` JSON text; the consumer owns its shape.
    pub payload: String,
    /// `agent_member_id` (L4 §3.5). `None` only for a malformed enqueue.
    pub partition_key: Option<Uuid>,
    /// The lease this claim minted: the capability to end the job (module docs).
    pub lease_id: Uuid,
    pub lease_expires_at: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
    /// The job was taken over from an owner whose lease had run out — a worker that died with it, or one
    /// that took too long — rather than claimed from the line (ADR-0245 CQ3-5).
    pub taken_over: bool,
}

/// Claim up to `batch_size` runnable worker `agent_job` rows — at most one per
/// agent — flip them to `processing`, and mint a `lease_seconds` lease on each,
/// in one statement.
///
/// "Runnable" is `pending` **or** a `processing` row whose lease has expired
/// (a crashed claimer's turn, taken over rather than lost). It is asked twice: once
/// to choose, and once more of the row as it stands when it is locked — another claim
/// may have taken it and committed in between, and `SKIP LOCKED` only skips a row that
/// is locked *now*.
///
/// Returned in `id` order (oldest first), which is also mention order.
pub async fn claim_agent_job_batch(
    pool: &PgPool,
    batch_size: i64,
    lease_seconds: i64,
) -> Result<Vec<ClaimedAgentJob>, sqlx::Error> {
    #[allow(clippy::type_complexity)]
    let rows: Vec<(
        i64,
        Uuid,
        i32,
        String,
        String,
        Option<Uuid>,
        Uuid,
        DateTime<Utc>,
        DateTime<Utc>,
        bool,
    )> = sqlx::query_as(
        "WITH eligible AS ( \
             SELECT o.id, \
                    ( \
                      SELECT max(prev.started_at) \
                        FROM team_subscription_turn cur \
                        JOIN team_subscription_turn prev \
                          ON prev.workspace_id = cur.workspace_id \
                         AND prev.login_key = cur.login_key \
                         AND prev.requester_member_id = cur.requester_member_id \
                         AND prev.started_at IS NOT NULL \
                       WHERE cur.workspace_id = o.workspace_id \
                         AND lower(cur.run_id::text) = lower(COALESCE(o.payload->>'run_id', '')) \
                    ) AS requester_last_started_at, \
                    row_number() OVER ( \
                      PARTITION BY o.partition_key \
                      ORDER BY ( \
                        SELECT max(prev.started_at) \
                          FROM team_subscription_turn cur \
                          JOIN team_subscription_turn prev \
                            ON prev.workspace_id = cur.workspace_id \
                           AND prev.login_key = cur.login_key \
                           AND prev.requester_member_id = cur.requester_member_id \
                           AND prev.started_at IS NOT NULL \
                         WHERE cur.workspace_id = o.workspace_id \
                           AND lower(cur.run_id::text) = lower(COALESCE(o.payload->>'run_id', '')) \
                      ) ASC NULLS FIRST, o.id ASC \
                    ) AS rank_in_partition \
               FROM outbox o \
              WHERE o.kind = 'agent_job' \
                AND o.method = ANY($2) \
                AND o.available_at <= now() \
                AND ( \
                      o.status = 'pending' \
                      OR ( \
                        o.status = 'processing' \
                        AND o.lease_expires_at IS NOT NULL \
                        AND o.lease_expires_at <= now() \
                      ) \
                    ) \
                AND NOT EXISTS ( \
                      SELECT 1 FROM hosted_agent_connection hc \
                       WHERE hc.workspace_id = o.workspace_id \
                         AND hc.agent_member_id = o.partition_key \
                    ) \
                AND NOT EXISTS ( \
                      SELECT 1 \
                        FROM outbox inflight \
                       WHERE inflight.kind = 'agent_job' \
                         AND inflight.status = 'processing' \
                         AND inflight.partition_key \
                             IS NOT DISTINCT FROM o.partition_key \
                         AND ( \
                               inflight.lease_expires_at IS NULL \
                               OR inflight.lease_expires_at > now() \
                             ) \
                    ) \
                AND NOT EXISTS ( \
                      SELECT 1 \
                        FROM team_subscription_turn tst \
                       WHERE tst.workspace_id = o.workspace_id \
                         AND lower(tst.run_id::text) = lower(COALESCE(o.payload->>'run_id', '')) \
                         AND tst.status = 'waiting' \
                         AND ( \
                           SELECT count(*) \
                             FROM team_subscription_turn active_tst \
                             JOIN agent_run active_r \
                               ON active_r.workspace_id = active_tst.workspace_id \
                              AND active_r.id = active_tst.run_id \
                            WHERE active_tst.workspace_id = tst.workspace_id \
                              AND active_tst.login_key = tst.login_key \
                              AND active_tst.requester_member_id = tst.requester_member_id \
                              AND active_tst.status = 'running' \
                              AND active_r.status IN ('queued', 'running', 'awaiting_approval') \
                              AND NOT (active_r.status = 'awaiting_approval' \
                                       AND (COALESCE(active_r.input->>'hold', '') = 'expression_card' \
                                            OR COALESCE(active_r.deadline_at <= now(), false))) \
                         ) >= GREATEST(1, COALESCE( \
                           (SELECT p.max_concurrent_per_requester \
                              FROM team_subscription_turn_policy p \
                             WHERE p.workspace_id = tst.workspace_id), \
                           1 \
                         )) \
                    ) \
         ), candidate AS ( \
             SELECT o.id, o.status = 'processing' AS taken_over \
               FROM outbox o \
               JOIN eligible e ON e.id = o.id AND e.rank_in_partition = 1 \
              WHERE o.available_at <= now() \
                AND (o.status = 'pending' \
                     OR (o.status = 'processing' AND o.lease_expires_at <= now())) \
              ORDER BY e.requester_last_started_at ASC NULLS FIRST, o.id ASC \
              FOR UPDATE OF o SKIP LOCKED \
              LIMIT $1 \
         ) \
         UPDATE outbox o \
            SET status = 'processing', \
                attempts = o.attempts + 1, \
                lease_owner = uuidv7(), \
                lease_acquired_at = now(), \
                lease_expires_at = now() + make_interval(secs => $3) \
           FROM candidate c \
          WHERE o.id = c.id \
         RETURNING o.id, o.workspace_id, o.attempts, o.method, \
                   o.payload::text, o.partition_key, o.lease_owner, \
                   o.lease_expires_at, o.created_at, c.taken_over",
    )
    .bind(batch_size)
    .bind(WORKER_JOB_METHODS.map(str::to_string).to_vec())
    .bind(lease_seconds as f64)
    .fetch_all(pool)
    .await?;

    Ok(rows
        .into_iter()
        .map(
            |(
                id,
                workspace_id,
                attempts,
                method,
                payload,
                partition_key,
                lease_id,
                lease_expires_at,
                created_at,
                taken_over,
            )| ClaimedAgentJob {
                id,
                workspace_id,
                attempts,
                method,
                payload,
                partition_key,
                lease_id,
                lease_expires_at,
                created_at,
                taken_over,
            },
        )
        .collect())
}

/// How a claimed job ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobEnd {
    /// The turn is over: it answered, or there was nothing (left) to do.
    Done,
    /// The turn is over and it failed; the row is kept for whoever looks into it.
    Failed,
}

impl JobEnd {
    fn as_str(self) -> &'static str {
        match self {
            JobEnd::Done => "done",
            JobEnd::Failed => "failed",
        }
    }
}

/// Why a statement about a claimed job did not do what it says.
#[derive(Debug, thiserror::Error)]
pub enum ClaimError {
    /// The job is not this claim's: it was closed, handed back, or another claim has taken it. Whatever the
    /// caller's transaction wrote is somebody else's to write (or already written) — undo it.
    #[error("the job is no longer held by this claim")]
    NotMine,
    #[error(transparent)]
    Database(#[from] sqlx::Error),
}

/// The job is this claim's, or it is [`ClaimError::NotMine`].
fn held(rows: u64) -> Result<(), ClaimError> {
    if rows == 0 {
        Err(ClaimError::NotMine)
    } else {
        Ok(())
    }
}

/// The last statement of the transaction that **starts** a turn: the lease runs `lease_seconds` from this
/// moment. `false` when the job is not this claim's any more — the caller undoes the start and runs nothing.
pub async fn begin_claimed_job_in_tx(
    conn: &mut PgConnection,
    job: &ClaimedAgentJob,
    lease_seconds: i64,
) -> Result<bool, sqlx::Error> {
    // the clock, not `now()`: the transaction may have waited for the locks it took before this
    let begun = sqlx::query(
        "UPDATE outbox \
            SET lease_expires_at = clock_timestamp() + make_interval(secs => $3) \
          WHERE id = $1 AND lease_owner = $2 AND status = 'processing'",
    )
    .bind(job.id)
    .bind(job.lease_id)
    .bind(lease_seconds.max(1) as f64)
    .execute(&mut *conn)
    .await?;
    Ok(begun.rows_affected() > 0)
}

/// The last statement of a transaction that writes something of a turn that **goes on**: a tool that ran, a
/// slice of a streamed answer. It takes nothing but the row's lock. `ran_now` is the call id of a tool that
/// ran without a card; it stays on the job, so whoever takes the job over can find what that tool returned
/// instead of running it again.
pub async fn hold_claimed_job_in_tx(
    conn: &mut PgConnection,
    job: &ClaimedAgentJob,
    ran_now: Option<&str>,
) -> Result<(), ClaimError> {
    let rows = match ran_now {
        None => sqlx::query(
            "SELECT 1 FROM outbox \
              WHERE id = $1 AND lease_owner = $2 AND status = 'processing' \
                FOR NO KEY UPDATE",
        )
        .bind(job.id)
        .bind(job.lease_id)
        .execute(&mut *conn)
        .await?
        .rows_affected(),
        Some(call_id) => sqlx::query(
            "UPDATE outbox \
                SET payload = jsonb_set(payload, '{ran_now}', to_jsonb($3::text), true) \
              WHERE id = $1 AND lease_owner = $2 AND status = 'processing'",
        )
        .bind(job.id)
        .bind(job.lease_id)
        .bind(call_id)
        .execute(&mut *conn)
        .await?
        .rows_affected(),
    };
    held(rows)
}

/// The last statement of the transaction that makes a run for a job that came without one (a greeting: the server asks
/// for it, the worker makes its run): from here on the job says which run it is for, like every other. Returns the
/// payload as it now stands.
pub async fn name_run_of_claimed_job_in_tx(
    conn: &mut PgConnection,
    job: &ClaimedAgentJob,
    run_id: Uuid,
) -> Result<String, ClaimError> {
    let named: Option<String> = sqlx::query_scalar(
        "UPDATE outbox SET payload = jsonb_set(payload, '{run_id}', to_jsonb($3::text), true) \
          WHERE id = $1 AND lease_owner = $2 AND status = 'processing' \
      RETURNING payload::text",
    )
    .bind(job.id)
    .bind(job.lease_id)
    .bind(run_id.to_string())
    .fetch_optional(&mut *conn)
    .await?;
    named.ok_or(ClaimError::NotMine)
}

const CLOSE_CLAIMED_JOB_SQL: &str =
    "UPDATE outbox SET status = $3::outbox_status, processed_at = now(), last_error = $4 \
      WHERE id = $1 AND lease_owner = $2 AND status = 'processing'";

/// The last statement of the transaction that writes the turn's **result**: an answer, the sentence of a
/// failure, a card, the next job of a longer piece of work. A road that still has something to write in
/// another transaction does not call this — that transaction does.
pub async fn close_claimed_job_in_tx(
    conn: &mut PgConnection,
    job: &ClaimedAgentJob,
    end: JobEnd,
    reason: Option<&str>,
) -> Result<(), ClaimError> {
    let closed = sqlx::query(CLOSE_CLAIMED_JOB_SQL)
        .bind(job.id)
        .bind(job.lease_id)
        .bind(end.as_str())
        .bind(reason)
        .execute(&mut *conn)
        .await?;
    held(closed.rows_affected())
}

/// The last statement of a transaction that gives this attempt up: the job stands in line again and may be
/// taken `delay_seconds` from now. `spend = false` is a wait, not an attempt — the count the claim added is
/// taken off again. `finish_only` is left on the job for the next owner: there is nothing to run any more,
/// only that sentence to write.
pub async fn requeue_claimed_job_in_tx(
    conn: &mut PgConnection,
    job: &ClaimedAgentJob,
    delay_seconds: i64,
    reason: &str,
    spend: bool,
    finish_only: Option<&serde_json::Value>,
) -> Result<(), ClaimError> {
    // the three lease columns are emptied together: `outbox_gateway_lease_shape_ck` (migration 008)
    let back = sqlx::query(
        "UPDATE outbox \
            SET status = 'pending', \
                attempts = CASE WHEN $5 THEN attempts ELSE GREATEST(attempts - 1, 0) END, \
                available_at = now() + make_interval(secs => $3), \
                last_error = $4, \
                lease_owner = NULL, \
                lease_acquired_at = NULL, \
                lease_expires_at = NULL, \
                payload = CASE WHEN $6::jsonb IS NULL THEN payload \
                               ELSE jsonb_set(payload, '{finish_only}', $6::jsonb, true) END \
          WHERE id = $1 AND lease_owner = $2 AND status = 'processing'",
    )
    .bind(job.id)
    .bind(job.lease_id)
    .bind(delay_seconds.max(0) as f64)
    .bind(reason)
    .bind(spend)
    .bind(finish_only)
    .execute(&mut *conn)
    .await?;
    held(back.rows_affected())
}

/// Close a claimed job outside any transaction: for a road that had no result to write (a run already
/// stopped, a payload that cannot be read), and as a net under the others. Returns how many rows it closed;
/// 0 is what it finds when the result's own transaction has closed the job, or when the job is not this
/// claim's any more.
pub async fn settle_claimed_job(
    pool: &PgPool,
    job: &ClaimedAgentJob,
    end: JobEnd,
    reason: Option<&str>,
) -> Result<u64, sqlx::Error> {
    let closed = sqlx::query(CLOSE_CLAIMED_JOB_SQL)
        .bind(job.id)
        .bind(job.lease_id)
        .bind(end.as_str())
        .bind(reason)
        .execute(pool)
        .await?;
    Ok(closed.rows_affected())
}

/// Has this claim ended the job? A job that is over keeps the lease that ended it, so the row can say — also when the
/// reply to the COMMIT that did it was lost.
pub async fn closed_by_this_claim(
    pool: &PgPool,
    job: &ClaimedAgentJob,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM outbox \
              WHERE id = $1 AND lease_owner = $2 AND status IN ('done', 'failed') \
         )",
    )
    .bind(job.id)
    .bind(job.lease_id)
    .fetch_one(pool)
    .await
}

/// Has this claim given the job back with `finish_only` on it? For the transaction of
/// [`requeue_claimed_job_in_tx`], whose reply may be lost like any other's. A job that somebody else has taken
/// since, or ended, still says what was left on it.
pub async fn finish_only_is_left(
    pool: &PgPool,
    job: &ClaimedAgentJob,
    finish_only: &serde_json::Value,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM outbox \
              WHERE id = $1 AND lease_owner IS DISTINCT FROM $2 AND payload->'finish_only' = $3 \
         )",
    )
    .bind(job.id)
    .bind(job.lease_id)
    .bind(finish_only)
    .fetch_one(pool)
    .await
}

/// Lengthen the leases of the jobs being run — `held` is (job, the lease that holds it) — and say which of
/// them **somebody else holds now**. A row another transaction has locked is left for the next time: whoever
/// has it locked is writing its end, or asking the same. A job that is closed or handed back is not lost; it
/// is over.
pub async fn renew_claimed_jobs(
    pool: &PgPool,
    held: &[(i64, Uuid)],
    lease_seconds: i64,
) -> Result<Vec<i64>, sqlx::Error> {
    if held.is_empty() {
        return Ok(Vec::new());
    }
    let (jobs, leases): (Vec<i64>, Vec<Uuid>) = held.iter().copied().unzip();
    sqlx::query_scalar(
        "WITH held AS ( \
             SELECT * FROM unnest($1::bigint[], $2::uuid[]) AS h(id, lease_owner) \
         ), mine AS ( \
             SELECT o.id \
               FROM outbox o \
               JOIN held h ON h.id = o.id AND h.lease_owner = o.lease_owner \
              WHERE o.status = 'processing' \
                FOR NO KEY UPDATE OF o SKIP LOCKED \
         ), renewed AS ( \
             UPDATE outbox o \
                SET lease_expires_at = now() + make_interval(secs => $3) \
               FROM mine \
              WHERE o.id = mine.id \
             RETURNING o.id \
         ) \
         SELECT o.id \
           FROM outbox o \
           JOIN held h ON h.id = o.id \
          WHERE o.lease_owner <> h.lease_owner \
          ORDER BY o.id",
    )
    .bind(jobs)
    .bind(leases)
    .bind(lease_seconds.max(1) as f64)
    .fetch_all(pool)
    .await
}

/// Hand a claimed worker job back to `pending` while waiting for a team subscription
/// concurrency slot (#7757). Preserves attempt count so turn waiting never exhausts retries.
/// A job this claim no longer holds is left as it is.
pub async fn requeue_for_turn_wait(
    pool: &PgPool,
    job: &ClaimedAgentJob,
    delay_seconds: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE outbox \
            SET status = 'pending', \
                attempts = GREATEST(attempts - 1, 0), \
                lease_owner = NULL, \
                lease_acquired_at = NULL, \
                lease_expires_at = NULL, \
                available_at = now() + make_interval(secs => $2) \
          WHERE id = $1 AND lease_owner = $3 AND status = 'processing'",
    )
    .bind(job.id)
    .bind(delay_seconds.max(0) as f64)
    .bind(job.lease_id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Retire every **unclaimed** `agent_job` belonging to a run a human just
/// stopped — Swift's cancel `UPDATE outbox` (`AgentRunRoutes.swift:504-511`).
///
/// This is the half of a cancel that actually stops work: the `agent_run` row
/// says `cancelled`, but a queued job is an instruction that a worker would
/// otherwise claim and run to completion, answering in the channel minutes after
/// a person asked it to stop. Retiring it as `done` is what makes 중지 mean
/// stopped rather than merely marked.
///
/// It lives here because `momo-outbox` owns every `outbox` statement in the
/// workspace (invariant #3) — the route composes it inside the cancel's
/// transaction, so a rolled-back cancel takes the retirement with it.
///
/// **Only `pending` rows**, exactly as Swift: a `processing` row is a turn that
/// is already running inside a worker holding a lease, and flipping its status
/// under it would race the worker's own settle rather than stop it. That turn is
/// stopped by the run status instead — the gateway/worker paths re-read the run
/// and refuse a terminal one — and `agent_gateway`'s cancellation
/// acknowledgement is the event it may still report.
///
/// The predicate is `payload->>'run_id'`, not a column: `outbox` has no
/// `run_id`, the job payload carries it as a string, and every producer
/// (`work_job_payload`, `mention_job_payload`, `resume_job_payload`) writes it.
///
/// ## Why the comparison is case-folded, where Swift's is not
///
/// Swift compares the raw text (`payload->>'run_id' = \(runID.uuidString)`) and
/// is safe doing so, because *every* Swift producer writes `uuidString` — one
/// casing, workspace-wide. **This server's producers disagree**: measured,
/// `momo_agent::mention::mention_job_payload` writes the id UPPERCASE (Swift
/// parity for the payload a gateway reads) while `work_job_payload` and
/// `resume_job_payload` write it lowercase. A literal port of Swift's predicate
/// would therefore retire a work run's job and silently miss a **mention** run's
/// — the most common kind — leaving the exact instruction a person asked to stop
/// sitting `pending` for the next worker to claim.
///
/// `lower(...)` on both sides is the narrowest fix that cannot be wrong for
/// either producer. A `::uuid` cast would also work and is rejected: it raises
/// on any row whose payload happens to hold a non-uuid `run_id`, which would
/// turn one malformed job anywhere in the tenant into a failed cancel.
///
/// ## The one that stays (ADR-0245 CQ2-8 · 9)
///
/// A job with `finish_only` on it is no instruction to run anything: its turn is over, and it waits for its end to
/// be written. When it also carries what that turn spent (`finish_only.spent`), no ledger row says so yet, and a job
/// that is retired here never says it. It is left for the next claim, which finds the run stopped, posts nothing,
/// writes the count and closes it.
///
/// Returns how many rows were retired.
pub async fn retire_pending_agent_jobs_for_run_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
) -> Result<u64, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE outbox \
            SET status = 'done', processed_at = now(), last_error = $3 \
          WHERE workspace_id = $1 \
            AND kind = 'agent_job' \
            AND status = 'pending' \
            AND lower(payload->>'run_id') = $2 \
            AND payload #> '{finish_only,spent}' IS NULL",
    )
    .bind(workspace_id)
    .bind(run_id.to_string().to_lowercase())
    .bind(RUN_CANCELLED_JOB_LAST_ERROR)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected())
}

/// Why a delivery job was retired because its run was ended by the stall sweep
/// (ADR-0200 D1-4): a late agent that finds the job gone gets a settled run, not a
/// resurrected one.
pub const RUN_STALLED_JOB_LAST_ERROR: &str = "run ended by the stall sweep";

/// [`retire_pending_agent_jobs_for_run_in_tx`] with the reason the operator reads on the
/// row. Same statement and rule (→ done), only the `last_error` differs — and it also
/// retires a `processing` job: the stall sweep ends the run for good, so no consumer may
/// keep a claim on it. **For the stall sweep only** (it ends the run in the same
/// transaction); anything else retiring a `processing` job would overwrite a live claim.
pub async fn retire_pending_agent_jobs_for_run_with_reason_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    reason: &str,
) -> Result<u64, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE outbox \
            SET status = 'done', processed_at = now(), last_error = $3 \
          WHERE workspace_id = $1 \
            AND kind = 'agent_job' \
            AND status IN ('pending', 'processing') \
            AND lower(payload->>'run_id') = $2",
    )
    .bind(workspace_id)
    .bind(run_id.to_string().to_lowercase())
    .bind(reason)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected())
}

/// Replace a still-unclaimed `agent_job`'s `recent_messages` snapshot
/// (ADR-0162 증보 5 W2 합치기, #3855 review).
///
/// A job carries the conversation it was queued with, and both the managed
/// worker (`assemble(&payload.recent_messages, …)`) and the gateway claim
/// (`payload` as stored) answer from that snapshot alone. When a later thread
/// reply is folded into this job instead of getting a run of its own, the
/// snapshot must be re-read or that reply reaches no turn at all.
///
/// Only `recent_messages` moves: `run_id`, `trigger_message_id`, `prompt` and
/// the routing keys stay what the run was created with, so the answer is still
/// bound to the message that started the turn and the new reply is simply a
/// later line of the conversation it reads.
///
/// Guarded by the same 「nobody has it」 predicate the caller locked the row
/// under (`pending`, no lease owner), so a row a claimer took is never
/// rewritten. Returns whether the row was updated.
pub async fn refresh_pending_agent_job_recent_messages_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    job_outbox_id: i64,
    recent_messages: &serde_json::Value,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE outbox \
            SET payload = jsonb_set(payload, '{recent_messages}', $3, true) \
          WHERE workspace_id = $1 \
            AND id = $2 \
            AND kind = 'agent_job' \
            AND status = 'pending' \
            AND lease_owner IS NULL",
    )
    .bind(workspace_id)
    .bind(job_outbox_id)
    .bind(recent_messages)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The worker feed and the gateway feed are separated by this literal. If it
    /// ever drifts from `MessageRoutes.swift:2091`'s non-gateway branch, the
    /// worker claims nothing and every mention silently stalls — so the string
    /// is pinned rather than inlined at the call site.
    #[test]
    fn the_worker_method_is_the_servers_non_gateway_branch() {
        assert_eq!(WORKER_JOB_METHOD, "publish");
        assert_ne!(WORKER_JOB_METHOD, "gateway");
    }

    /// The lease has to outlast a whole turn, or a live worker gets its own job
    /// taken over mid-provider-call. Swift's transport ceiling is 120 s
    /// (`HermesTransport.requestTimeout`), so that is the floor this default has
    /// to clear.
    #[test]
    fn the_default_lease_outlasts_a_full_provider_timeout() {
        let swift_request_timeout_seconds = 120i64;
        assert!(
            DEFAULT_WORKER_LEASE_SECONDS > swift_request_timeout_seconds,
            "a lease shorter than the provider request timeout takes over live turns"
        );
    }
}
