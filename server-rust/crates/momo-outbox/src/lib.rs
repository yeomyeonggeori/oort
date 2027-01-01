//! `momo-outbox` — the single write-path egress (invariant #3).
//!
//! **This crate is the only place in the workspace that owns `outbox` table
//! SQL.** [`emit`] holds the outbox-insert statements ([`emit::emit_outbox`] and
//! its batch form [`emit::emit_outbox_batch`], #5667);
//! [`relay`] holds the consumer claim (`FOR UPDATE SKIP LOCKED`). A domain crate
//! cannot append an outbox row except through [`emit`], so the
//! single-write-path invariant moves from "did all 18 call sites obey the
//! convention" (the Swift reality — inline inserts scattered across 18 route
//! files) to "there is exactly one chokepoint, guarded by the compiler and a
//! grep-able lint" (D1 §3, D2 #3).
//!
//! The DB backstop stays intact: `outbox_notify_trg` (`001_init.sql:432`) fires
//! `pg_notify('outbox', kind)` AFTER INSERT, so the relay wakes without any app
//! code emitting the notify.

//! B2.6 adds [`gateway`], the `agent_job` half of the consumer story (migration
//! 008): claim-with-lease, renew, release, the lease authorization read, and the
//! settle-on-completion update. It is here for the same ownership reason as the
//! other two — a lease is columns on an `outbox` row — and its `WHERE` clauses
//! are disjoint from [`relay`]'s by `kind`, so the two consumers cannot drain
//! each other's feed.

//! B5.1 adds [`agent_job`], the **worker** half of that story: the claim
//! `momo-agent-worker` drains over the methods in
//! [`agent_job::WORKER_JOB_METHODS`] — `publish` (a first-turn job) and,
//! since goal SRV-T1, `resume_approval` (the job an approved approval
//! enqueues) — with per-agent serialization (`partition_key`) enforced in the
//! SQL rather than in the caller's loop. Its `WHERE` clause is disjoint from
//! [`relay`]'s by `kind` and from [`gateway`]'s by `method` (`gateway` is never
//! in the worker's list), so all three consumers keep their own feed.

//! P2 adds [`push`], the `push_candidate` half (migration 011): the notifier's
//! claim and its boot-time reclaim of rows a crashed run left `processing`. Its
//! `WHERE` clause is disjoint from all three by `kind`, so the fourth consumer
//! keeps its own feed too. #4341 (ADR-0206 D15, migration 170) adds the
//! `push_system` feed beside it in the same module: the pushes that name no
//! message, claimed by the notifier's second drain under `kind = 'push_system'`.

//! #1222 adds [`webhook`], the `webhook_delivery` half (migration 033): the
//! outbound sender's claim and the transaction-scoped settlement it shares with
//! the subscription's failure ledger. Its `WHERE` clause is disjoint from all
//! four by `kind`, so the fifth consumer keeps its own feed too — and it is a
//! **separate binary** rather than the relay, because the relay's single HTTP
//! destination is what makes invariant #2 checkable.

//! #5393 adds [`release`], the rows that end a leaver's open realtime subscriptions. They are on
//! [`relay`]'s own feed (`kind='broadcast'`) under their own `method`, claimed separately.

//! #8175 adds [`takedown`]: the frame that announces a message was taken down is an ordinary row of
//! [`relay`]'s feed, but it is leased instead of flipped to `processing`, and other frames look out for it.

//! #8176 adds [`forget`], what a row that is done stops saying after a day, and [`history_clear`], the row that asks for
//! everything the broker keeps of a workspace to be emptied (on [`relay`]'s feed under its own `method`).

pub mod agent_job;
pub mod emit;
pub mod forget;
pub mod gateway;
pub mod history_clear;
pub mod push;
pub mod relay;
pub mod release;
pub mod stalled;
pub mod stats;
pub mod takedown;
pub mod webhook;

pub use agent_job::{
    begin_claimed_job_in_tx, claim_agent_job_batch, claim_agent_job_sparing,
    close_claimed_job_in_tx, closed_by_this_claim, finish_only_is_left, hold_claimed_job_in_tx,
    name_run_of_claimed_job_in_tx, refresh_pending_agent_job_recent_messages_in_tx,
    renew_claimed_jobs, requeue_claimed_job_in_tx, requeue_for_turn_wait,
    retire_pending_agent_jobs_for_run_in_tx, retire_pending_agent_jobs_for_run_with_reason_in_tx,
    settle_claimed_job, AskedJob, ClaimError, ClaimedAgentJob, JobEnd,
    DEFAULT_WORKER_LEASE_SECONDS, RESUME_APPROVAL_JOB_METHOD, RUN_CANCELLED_JOB_LAST_ERROR,
    RUN_STALLED_JOB_LAST_ERROR, WORKER_JOB_METHOD, WORKER_JOB_METHODS,
};
// ADR-0245: a message joins a waiting job (CQ8), and an agent's line is counted (CQ7).
pub use agent_job::{
    fold_message_into_pending_agent_job_in_tx, runs_with_worker_job_in_tx,
    turns_ahead_for_runs_in_tx,
};
pub use emit::{emit_outbox, emit_outbox_batch, OutboxKind};
pub use forget::{
    empty_finished_agent_jobs, finished_rows_are_indexed, forget_finished_frames, Forgotten, Place,
    EMPTY_JOBS_SQL, FINISHED_WORDS_INDEX, FORGET_FRAMES_SQL, KEEP_FINISHED_SECONDS, KEPT_JOB_KEYS,
};
pub use gateway::agents_holding_a_job_in_tx;
pub use gateway::{
    claim_gateway_jobs_in_tx, claim_hosted_gateway_jobs_in_tx, clamp_claim_limit,
    clamp_hosted_lease_seconds, close_archived_agent_jobs_in_tx, close_archived_channel_jobs_in_tx,
    close_connector_foreign_jobs_in_tx, close_teammate_call_refused_jobs_in_tx,
    gateway_lease_authorized, gateway_lease_authorized_hosted, hosted_job_payload_in_tx,
    list_claimable_hosted_jobs_in_tx, lock_gateway_lease_in_tx, lock_woken_job_facts_in_tx,
    pending_job_facts_for_runs_in_tx, read_hosted_leased_job_in_tx,
    reclaim_expired_signal_jobs_in_tx, reclaim_expired_signal_jobs_with_runs_in_tx,
    release_gateway_lease_in_tx, renew_gateway_lease_in_tx, renew_hosted_gateway_lease_in_tx,
    retire_settled_run_hosted_jobs_in_tx, settle_gateway_job_in_tx, signal_lease_expiry_action,
    suppress_hosted_agent_jobs_in_tx, untaken_hosted_calls_in_tx, waiting_hosted_calls_in_tx,
    ClaimableGatewayJob, ClaimedGatewayJob, GatewayJobStatus, GatewayLeaseBinding,
    GatewayLeaseSnapshot, HostedWorkSuppression, RunJobFacts, SignalLeaseExpiryAction,
    SignalLeaseSweep, WaitingHostedCall, WokenJobFacts, CHANNEL_ARCHIVED_JOB_LAST_ERROR,
    CHANNEL_ARCHIVED_RUN_CODE, CLAIM_LIMIT_DEFAULT, CLAIM_LIMIT_MAX,
    CONNECTOR_OWNER_JOB_CLOSED_ACTION, CONNECTOR_OWNER_ONLY_JOB_LAST_ERROR, GATEWAY_LEASE_SECONDS,
    HOSTED_DISCONNECT_JOB_LAST_ERROR, HOSTED_LEASE_SECONDS_DEFAULT, HOSTED_LEASE_SECONDS_MAX,
    HOSTED_LEASE_SECONDS_MIN, SIGNAL_LEASE_EXPIRED_LAST_ERROR, SIGNAL_LEASE_MAX_REQUEUES,
    TEAMMATE_CALL_JOB_CLOSED_ACTION, TEAMMATE_CALL_JOB_LAST_ERROR,
};
pub use history_clear::{
    ask_to_clear_workspace_history_in_tx, claim_history_clear, hold_history_clear,
    ClaimedHistoryClear, HISTORY_CLEAR_LEASE_SECONDS, HISTORY_CLEAR_METHOD, HISTORY_CLEAR_SCHEMA,
};
pub use push::{
    claim_push_candidate_batch, claim_push_system_batch, defer_push_candidate, defer_push_system,
    emit_approval_settled_push_candidate, emit_push_system, emit_stream_closed_push_candidate,
    push_system_payload, reclaim_stuck_push_candidates, reclaim_stuck_push_system,
    stream_closed_candidate_payload, ClaimedPushCandidate, ClaimedPushSystem,
    PushSystemDecodeError, PushSystemPayload, PushSystemReason, PUSH_CANDIDATE_SCHEMA,
    PUSH_CANDIDATE_SOURCE_STREAM_CLOSED, PUSH_SYSTEM_COLLAPSE_ID_MAX_BYTES, PUSH_SYSTEM_SCHEMA,
};
pub use relay::{
    backoff_seconds, claim_batch, claim_broadcast_batch, mark_done, mark_failed, requeue,
    ClaimedRow, NOTIFY_CHANNEL,
};
pub use release::{
    claim_release_batch, emit_room_release_in_tx, emit_workspace_release_in_tx,
    schedule_release_recheck, ClaimedRelease, RealtimeRelease, BEFORE_FRAMES_GRACE_SECONDS,
    RECHECK_DELAY_SECONDS, RELEASE_LEASE_SECONDS, RELEASE_METHOD, RELEASE_RECHECK_METHOD,
    RELEASE_SCHEMA,
};
pub use stalled::{
    agent_holds_live_work_item_lease_in_tx, lock_stalled_hosted_runs_in_tx,
    lock_woken_candidates_in_tx, pending_job_has_live_lease_in_tx,
    woken_expire_seconds_from_minutes, workspaces_with_stalled_hosted_runs,
    workspaces_with_woken_candidates, StallKind, StallPolicy, StalledRun,
    DEFAULT_WOKEN_EXPIRE_MINUTES, MAX_WOKEN_EXPIRE_MINUTES, MIN_WOKEN_EXPIRE_MINUTES,
};
pub use stats::{
    agent_job_stats_methods, query_agent_job_queue_stats, query_broadcast_queue_stats,
    query_push_queue_stats, query_webhook_queue_stats, OutboxQueueStats, AGENT_JOB_QUEUE_STATS_SQL,
    BROADCAST_QUEUE_STATS_SQL, PUSH_QUEUE_STATS_SQL, QUEUE_STATS_QUERIES,
    QUEUE_STATS_STATEMENT_TIMEOUT_MS, WEBHOOK_QUEUE_STATS_SQL,
};
pub use takedown::{overtaken_by_a_takedown, SentFrame, TAKEDOWN_EVENT, TAKEDOWN_LEASE_SECONDS};
pub use webhook::{
    claim_webhook_delivery_batch, clamp_webhook_lease_seconds, count_redeliveries_in_tx,
    defer_for_rate_limit_in_tx, enqueue_approval_resolved_in_tx, enqueue_message_created_in_tx,
    enqueue_single_webhook_delivery_in_tx, enqueue_subscription_disabled_in_tx,
    lifecycle_events_enabled_from_env, lifecycle_events_enabled_from_value,
    load_failed_webhook_delivery_in_tx, mark_done_in_tx, mark_failed_in_tx,
    message_created_enabled_from_env, message_created_enabled_from_value,
    purge_finished_webhook_deliveries, reclaim_stuck_webhook_deliveries, renew_webhook_lease,
    requeue_in_tx, ClaimedWebhookDelivery, FailedWebhookDelivery, RedeliveryLoad,
    DEFAULT_WEBHOOK_LEASE_SECONDS, DEFAULT_WEBHOOK_RETENTION_SECONDS, LIFECYCLE_EVENTS_ENABLED_ENV,
    MAX_WEBHOOK_LEASE_SECONDS, MESSAGE_CREATED_ENABLED_ENV, MIN_WEBHOOK_LEASE_SECONDS,
};
