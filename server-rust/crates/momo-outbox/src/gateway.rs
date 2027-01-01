//! The gateway `agent_job` claim/lease surface (migration 008, MOMO-341).
//!
//! Ports the four outbox statements of Swift `AgentGatewayRoutes` — the claim
//! CTE (:76-118), lease renew (:160-175), lease release (:205-221) and the
//! settle-on-completion update (:1018-1035) — plus the lease authorization read
//! (:1244-1259).
//!
//! It lives in `momo-outbox` for the same reason [`crate::emit`] does: this crate
//! is where `outbox` SQL lives, and a lease is a column set on an `outbox` row.
//! [`crate::relay`] already owns the *broadcast* claim; this is the `agent_job`
//! one, and the two `WHERE` clauses exclude each other by `kind` so neither
//! consumer can drain the other's feed.
//!
//! ## Why the claim is durable rather than advisory
//!
//! A realtime `agent.job` publication is a **wake-up**, not a work item: it can
//! be delivered twice, to two gateway processes, or not at all. Migration 008's
//! header states the consequence — "these columns make that claim durable so
//! overlapping gateway consumers cannot both start provider work, while an
//! expired owner can be taken over after a crash". So the claim is
//! `FOR UPDATE … SKIP LOCKED` (two claimers never see the same row) and the
//! lease has an *expiry* (a crashed claimer's row returns to the pool), and
//! every later callback must present the `lease_owner` it was handed.
//!
//! ## The uuid comparisons are case-folded
//!
//! `outbox.payload` carries ids as **text**, and this server's producers
//! disagree about their case: `momo_agent::mention::mention_job_payload` writes
//! them uppercase (Swift parity for the payload a gateway reads) while the
//! work/resume producers write them lowercase. A raw `=` therefore matched a
//! work job and silently missed every *mention* job — the most common kind —
//! so a lease for one could never be claimed, renewed, released or settled.
//! `lower()` on both sides is the same narrowest fix
//! `retire_pending_agent_jobs_for_run_in_tx` already documents, and a `::uuid`
//! cast is rejected for the same reason it is there: it raises on any row whose
//! payload happens to hold a non-uuid id, turning one malformed job into a
//! failed claim for the whole tenant.
//!
//! ## The lease is the callback's only authority
//!
//! [`gateway_lease_authorized`] is the pure decision behind every gateway
//! callback: an event or a completion is accepted **only** while the presented
//! `lease_id` still owns a pending, unexpired job bound to this run and agent.
//! Without it, anybody who learned a `run_id` could complete someone else's run.

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// Lease duration (Swift `AgentGatewayRoutes.leaseDurationSeconds` :17).
///
/// The **managed** gateway window: fixed, and a renewal only extends a live
/// lease. Hosted (Agent Port) claims use the longer
/// [`HOSTED_LEASE_SECONDS_DEFAULT`] window instead (#3530, AT-8: a vendor VM
/// that wakes every tens of minutes could never renew across the gap), and an
/// expired-but-unclaimed hosted lease still authorizes its own handle
/// ([`gateway_lease_authorized_hosted`]). This constant is unchanged.
pub const GATEWAY_LEASE_SECONDS: i64 = 30;

/// Hosted (Agent Port) lease bounds and default — ADR-0162 증보 3 부록 (#3530,
/// AT-8). A hosted agent wakes every tens of minutes, so its lease is measured
/// in minutes; the managed gateway keeps [`GATEWAY_LEASE_SECONDS`].
pub const HOSTED_LEASE_SECONDS_DEFAULT: i64 = 30 * 60;
pub const HOSTED_LEASE_SECONDS_MIN: i64 = 5 * 60;
pub const HOSTED_LEASE_SECONDS_MAX: i64 = 120 * 60;

/// ADR-0235 D4 (#7742): an expired signal job is re-exposed up to 2 times; the 3rd expiry fails it.
pub const SIGNAL_LEASE_MAX_REQUEUES: i32 = 2;
pub const SIGNAL_LEASE_EXPIRED_LAST_ERROR: &str = "signal lease expired";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalLeaseExpiryAction {
    Requeue,
    Fail,
}

pub fn signal_lease_expiry_action(requeues_so_far: i32) -> SignalLeaseExpiryAction {
    if requeues_so_far < SIGNAL_LEASE_MAX_REQUEUES {
        SignalLeaseExpiryAction::Requeue
    } else {
        SignalLeaseExpiryAction::Fail
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SignalLeaseSweep {
    pub requeued: i64,
    pub failed: i64,
}

/// Clamp an operator-supplied hosted lease into `[5 min, 120 min]`. The claim
/// and renew statements both go through this, so an out-of-range value cannot
/// reach SQL whichever caller built the number.
pub fn clamp_hosted_lease_seconds(seconds: i64) -> i64 {
    seconds.clamp(HOSTED_LEASE_SECONDS_MIN, HOSTED_LEASE_SECONDS_MAX)
}

/// Bounds on `?limit=` for the pending-jobs claim (Swift :64).
pub const CLAIM_LIMIT_DEFAULT: i64 = 20;
pub const CLAIM_LIMIT_MAX: i64 = 100;

/// `min(max(limit ?? 20, 1), 100)` — Swift :64 verbatim.
pub fn clamp_claim_limit(limit: Option<i64>) -> i64 {
    limit
        .unwrap_or(CLAIM_LIMIT_DEFAULT)
        .clamp(1, CLAIM_LIMIT_MAX)
}

/// What a caller must present to act on a claimed job: the `outbox.id` and the
/// opaque `lease_owner` capability the claim minted (Swift
/// `AgentGatewayLeaseBinding`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GatewayLeaseBinding {
    pub job_id: i64,
    pub lease_id: Uuid,
}

/// One claimed `agent_job` row (Swift `AgentGatewayPendingJobDTO`).
#[derive(Debug, Clone)]
pub struct ClaimedGatewayJob {
    pub id: i64,
    pub payload: Value,
    pub created_at: DateTime<Utc>,
    pub lease_id: Uuid,
    pub lease_expires_at: DateTime<Utc>,
}

impl ClaimedGatewayJob {
    /// `payload.run_id`, or `""` when the payload has none — Swift's
    /// `payload.objectValue?["run_id"]?.stringValue ?? ""` (:131).
    pub fn run_id_field(&self) -> &str {
        self.payload
            .get("run_id")
            .and_then(Value::as_str)
            .unwrap_or_default()
    }
}

/// The state of the outbox row a lease claims to own (Swift
/// `GatewayLeaseSnapshot`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GatewayLeaseSnapshot {
    /// `outbox.status` — `pending` while the job is live, `done` once settled.
    pub status: GatewayJobStatus,
    pub owner: Option<Uuid>,
    /// `lease_expires_at > now()`, computed by the database clock.
    pub active: bool,
}

/// The `outbox_status` labels this module distinguishes. Anything that is
/// neither `pending` nor `done` (`failed`, `dead`) can never authorize a
/// callback, so it collapses into [`GatewayJobStatus::Other`] rather than
/// growing a variant that some `match` arm might accidentally accept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GatewayJobStatus {
    Pending,
    Done,
    Other,
}

impl GatewayJobStatus {
    pub fn from_db_label(label: &str) -> Self {
        match label {
            "pending" => GatewayJobStatus::Pending,
            "done" => GatewayJobStatus::Done,
            _ => GatewayJobStatus::Other,
        }
    }
}

/// May the presented lease act on this job? Swift `gatewayLeaseAuthorized`
/// (:1271-1279), extracted so the rule is unit-testable without a database.
///
/// `allow_settled` is the retry window: once a run is terminal its job row has
/// already been marked `done`, and a gateway that never saw the 200 must be able
/// to replay its completion and get the same answer. Ownership is still
/// required — `allow_settled` widens *which status* is acceptable, never *who*.
pub fn gateway_lease_authorized(
    snapshot: Option<GatewayLeaseSnapshot>,
    presented_lease_id: Uuid,
    allow_settled: bool,
) -> bool {
    let Some(snapshot) = snapshot else {
        return false;
    };
    if snapshot.owner != Some(presented_lease_id) {
        return false;
    }
    (snapshot.status == GatewayJobStatus::Pending && snapshot.active)
        || (snapshot.status == GatewayJobStatus::Done && allow_settled)
}

/// The hosted variant of [`gateway_lease_authorized`] (#3530, AT-8).
///
/// A hosted agent that sleeps past its lease and wakes again still holds the
/// only lease the row has ever had: nobody re-claimed it, so `lease_owner` is
/// still the presented id. That is proof enough that the work was never handed
/// to anyone else, so an expired-but-unclaimed lease is treated as implicitly
/// renewed. The moment anybody re-claims, the claim mints a fresh `lease_owner`
/// and the owner comparison refuses the old handle — the 409 the contract keeps.
/// Status must still be `pending` (`done` only with `allow_settled`), and a
/// released lease has no owner, so it never authorizes.
pub fn gateway_lease_authorized_hosted(
    snapshot: Option<GatewayLeaseSnapshot>,
    presented_lease_id: Uuid,
    allow_settled: bool,
) -> bool {
    let Some(snapshot) = snapshot else {
        return false;
    };
    if snapshot.owner != Some(presented_lease_id) {
        return false;
    }
    snapshot.status == GatewayJobStatus::Pending
        || (snapshot.status == GatewayJobStatus::Done && allow_settled)
}

/// Claim up to `limit` pending gateway jobs for one agent, minting a lease on
/// each. Ports the Swift CTE (:76-118) statement-for-statement.
///
/// Three predicates carry weight beyond "find some rows":
///   * `FOR UPDATE OF o SKIP LOCKED` — two concurrent claimers get disjoint sets
///     instead of blocking or double-starting provider work;
///   * `lease_expires_at IS NULL OR <= now()` — a crashed owner's job becomes
///     takeover-eligible on its own, with no reaper;
///   * the `EXISTS` on `member`/`agent` — a deactivated agent's queue stops
///     draining, so revoking an agent stops its work even if a credential leaked.
pub async fn claim_gateway_jobs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    limit: i64,
) -> Result<Vec<ClaimedGatewayJob>, sqlx::Error> {
    claim_gateway_jobs(
        conn,
        workspace_id,
        agent_member_id,
        limit,
        None,
        GATEWAY_LEASE_SECONDS,
    )
    .await
}

/// The **hosted** half of the same claim (ADR-0162 / HAP-E5).
///
/// **The human's exact-channel grant is re-checked here, at claim time.** A
/// hosted connection is confirmed for a named set of channels (HAP-E3), and the
/// job payload names the channel the work came from — so a job from a channel
/// outside `approved_channel_ids` is simply not a candidate. Two properties
/// follow, and both are the reason this lives in the claim rather than only in
/// the producer:
///
/// * an unapproved-channel job is **never leased**. It stays `pending` and
///   invisible instead of being handed over and withheld, so its prompt and
///   recent messages never cross the wire;
/// * the check reads the connection row **live, in the claiming transaction**,
///   so narrowing the approval after a job was created stops the next claim —
///   a producer-side check alone could only ever describe the past.
///
/// The comparison unnests the approved array and folds case rather than casting
/// the payload text to `uuid`, for the same reason the other id comparisons do:
/// a cast raises, and one malformed row must not fail the tenant's whole claim.
///
/// One further predicate the managed branch does not carry: the payload's
/// `run_id` must be uuid-shaped. A hosted caller acts on work through a sealed handle that
/// *contains* the run, so a row without a usable run id could be claimed and
/// leased but never renewed, released or completed — and because a claim mints
/// a fresh lease every cycle, it would be re-leased forever while being
/// silently withheld. Refusing to claim it is what stops that loop; the row
/// stays `pending` and visible to an operator rather than churning. The shape
/// test is a case-insensitive regex rather than a `::uuid` cast for the reason
/// the case-folding note above gives: a cast raises, and one malformed row must
/// not fail the whole tenant's claim.
///
/// A hosted agent reaches its work through the Agent Port, never over the REST
/// callback surface, so [`claim_gateway_jobs_in_tx`] deliberately excludes every
/// agent that has a `hosted_agent_connection` row at all (HAP-E3's fail-closed
/// posture). This is the door that replaces it — and it is the *same statement*,
/// not a second one: `claim_gateway_jobs` builds one CTE and only the hosted
/// eligibility predicate differs, so the lease columns, `SKIP LOCKED`, takeover
/// window and per-agent binding cannot drift between the two callers.
///
/// The extra predicate is the whole hosted authority: the connection named by
/// the caller's credential must be **this** agent's, `active`, proved, and still
/// carry a live `agent:jobs:read` bearer bound to the Agent Port audience. An
/// expired, revoked or downgraded connection therefore claims nothing rather
/// than falling back to the managed feed.
pub async fn claim_hosted_gateway_jobs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    connection_id: Uuid,
    limit: i64,
    lease_seconds: i64,
) -> Result<Vec<ClaimedGatewayJob>, sqlx::Error> {
    claim_gateway_jobs(
        conn,
        workspace_id,
        agent_member_id,
        limit,
        Some(connection_id),
        clamp_hosted_lease_seconds(lease_seconds),
    )
    .await
}

/// #3948 (ADR-0203 증보 K2-3): the claim-time half of 「배달 직전마다 활성 사람 멤버를
/// 다시 센다」. TRUE for the marked agent `ca` when it is pinned to the operator's
/// env link (the co-hosted Hermes) and its workspace does not have exactly one
/// active person right now. A macro, not a `const`, so `concat!` can splice it into
/// the two statements that must agree (the claim predicate and the closing UPDATE).
/// Same definition of 「활성 사람」 as `momo_agent::connector_trial` (`TRIAL_FACTS_SQL`).
macro_rules! trial_members_stop_sql {
    () => {
        "(EXISTS (SELECT 1 FROM agent_provider_pin pin \
                   WHERE pin.workspace_id = ca.workspace_id \
                     AND pin.agent_member_id = ca.member_id \
                     AND pin.kind = 'operator_env') \
          AND (SELECT count(*) FROM member h \
                WHERE h.workspace_id = ca.workspace_id AND h.kind = 'human' \
                  AND h.status = 'active' AND h.deleted_at IS NULL) <> 1)"
    };
}

/// #6760 (ADR-0162 증보 13 PX1 · PX4 · ADR-0193 D19 증보 T5 · T6): the claim-time half of
/// the teammate-call rule. TRUE (= refuse) for the agent `ca` when it is a member's own
/// external connection (`personal_external_owner_id`) and the job is NOT one of:
/// the owner's own call while the owner is an active non-guest person (a job that carries no
/// author, such as the resume job `momo_agent::resume_job_payload` queues after an approval, is
/// the owner's when its run's stored trigger message is the owner's); or a teammate's
/// job (`invoker_relation = 'teammate'`, server-written) whose author is still an active
/// non-guest person **and an active non-guest member of the job's channel** (PX5 ①: a teammate
/// who left the channel gets nothing delivered for them) and whose channel's value still lets it through — 「팀원도」, or
/// 「확인 뒤 전달」 for a job the owner forwarded. So 「주인만」으로 돌리면 기다리던 요청의
/// 전달은 0, and an owner who left stops everything — read live at every claim.
/// #7196 (ADR-0162 증보 13 PX-T3 증보): a channel with no stored value that is a 1:1 the owner
/// approved (B3 — in the active connection's `approved_dm_channel_ids` and still in
/// `hosted_connection_channel_ids`) reads as 「팀원도」, the same reading as the mention loader
/// (`momo_agent::mention` `teammate_call_value`). Taking the approval back refuses it again.
macro_rules! teammate_call_stop_sql {
    () => {
        "(ca.personal_external_owner_id IS NOT NULL AND NOT ( \
           EXISTS (SELECT 1 FROM member ow \
                     JOIN workspace_membership owm \
                       ON owm.workspace_id = ow.workspace_id AND owm.member_id = ow.id \
                    WHERE ow.workspace_id = ca.workspace_id \
                      AND ow.id = ca.personal_external_owner_id \
                      AND ow.kind = 'human' AND ow.status = 'active' \
                      AND ow.deleted_at IS NULL AND owm.role <> 'guest') \
           AND ( \
             lower(COALESCE(o.payload->>'author_member_id', '')) \
               = lower(ca.personal_external_owner_id::text) \
             OR (o.payload->>'author_member_id' IS NULL \
                 AND o.payload->>'invoker_relation' IS NULL \
                 AND EXISTS (SELECT 1 FROM agent_run rr \
                               JOIN message rm \
                                 ON rm.id = rr.trigger_message_id AND rm.channel_id = rr.channel_id \
                              WHERE rr.workspace_id = ca.workspace_id \
                                AND rr.id::text = lower(o.payload->>'run_id') \
                                AND rm.author_member_id = ca.personal_external_owner_id)) \
             OR (o.payload->>'invoker_relation' = 'teammate' \
                 AND EXISTS (SELECT 1 FROM member tm \
                               JOIN workspace_membership tmm \
                                 ON tmm.workspace_id = tm.workspace_id AND tmm.member_id = tm.id \
                              WHERE tm.workspace_id = ca.workspace_id \
                                AND lower(tm.id::text) = lower(o.payload->>'author_member_id') \
                                AND tm.kind = 'human' AND tm.status = 'active' \
                                AND tm.deleted_at IS NULL AND tmm.role <> 'guest') \
                 AND EXISTS (SELECT 1 FROM membership tms \
                              WHERE tms.workspace_id = ca.workspace_id \
                                AND lower(tms.channel_id::text) = lower(o.payload->>'channel_id') \
                                AND lower(tms.member_id::text) = lower(o.payload->>'author_member_id') \
                                AND tms.left_at IS NULL AND tms.role <> 'guest') \
                 AND (EXISTS (SELECT 1 FROM hosted_channel_call_policy p \
                              WHERE p.workspace_id = ca.workspace_id \
                                AND p.agent_member_id = ca.member_id \
                                AND lower(p.channel_id::text) = lower(o.payload->>'channel_id') \
                                AND (p.value = 'teammates' \
                                     OR (p.value = 'confirm_first' \
                                         AND o.payload->>'forwarded_by_owner' = 'true'))) \
                      OR (NOT EXISTS (SELECT 1 FROM hosted_channel_call_policy p0 \
                                       WHERE p0.workspace_id = ca.workspace_id \
                                         AND p0.agent_member_id = ca.member_id \
                                         AND lower(p0.channel_id::text) \
                                             = lower(o.payload->>'channel_id')) \
                          AND EXISTS (SELECT 1 FROM hosted_agent_connection dhc \
                                        CROSS JOIN LATERAL unnest(dhc.approved_dm_channel_ids) AS dch(id) \
                                       WHERE dhc.workspace_id = ca.workspace_id \
                                         AND dhc.agent_member_id = ca.member_id \
                                         AND dhc.status = 'active' \
                                         AND lower(dch.id::text) = lower(o.payload->>'channel_id') \
                                         AND dch.id = ANY(hosted_connection_channel_ids( \
                                               dhc.workspace_id, dhc.id)))))) \
           )))"
    };
}

/// #7075 (ADR-0162 증보 13 「되돌리기」, ADR-0229 R87): TRUE (= hold) for the agent `ca` when it is
/// a member's own external connection and the workspace's member registration switch is not a
/// JSON `true` (the reading `momo_settings::member_personal_hosted_connections_enabled` makes).
/// A job queued before the switch went off — a call, a forward, a resume after an approval — is
/// not handed over while it is off. Only the claim predicate embeds it, never the closing UPDATE
/// ([`close_teammate_call_refused_jobs_in_tx`]): a held job stays `pending`, its run untouched,
/// and is delivered once the switch is back on.
///
/// #7144: the one argument is the SQL that reads the switch (TRUE = on). The claim passes
/// nothing and reads the row itself; the woken verdict ([`lock_woken_job_facts_in_tx`]) runs as
/// `momo_notifier`, which may not read `workspace.settings`, so it passes
/// `notifier_registration_switch_sql!()` — the same hold, one definer-function value.
macro_rules! personal_registration_hold_sql {
    () => {
        personal_registration_hold_sql!(
            "(SELECT ws.settings -> 'member_personal_hosted_connections' = 'true'::jsonb \
                FROM workspace ws WHERE ws.id = ca.workspace_id)"
        )
    };
    ($($switch_on:tt)+) => {
        concat!(
            "(ca.personal_external_owner_id IS NOT NULL AND NOT COALESCE(",
            $($switch_on)+,
            ", false))"
        )
    };
}

/// #7144 (ADR-0200 증보 3 E7 증보): the switch read the notifier's verdict passes to
/// [`personal_registration_hold_sql`]. A SECURITY DEFINER function (`infra/rust/sql/`
/// bootstrap files) that returns that one value; only `momo_notifier` may execute it.
macro_rules! notifier_registration_switch_sql {
    () => {
        "public.notifier_personal_registration_on(ca.workspace_id)"
    };
}

/// ADR-0229 R22 (#6666): TRUE when the job `o` belongs to an archived **public or private**
/// channel — named by its payload, or by its run (`agent_run.channel_id`, so a payload without a
/// usable `channel_id` is judged too). A macro, like [`trial_members_stop_sql`], so the claim
/// predicate and the closing statement share one definition. DM rows also carry `archived_at`
/// with another meaning (`momo_messaging::archive_guard`), so `kind` is part of it. Text
/// comparisons, never a `::uuid` cast: one malformed payload must not fail the tenant's claim.
macro_rules! archived_channel_job_sql {
    () => {
        "(EXISTS (SELECT 1 FROM channel ach \
                   WHERE ach.workspace_id = o.workspace_id \
                     AND ach.kind IN ('public', 'private') \
                     AND ach.archived_at IS NOT NULL \
                     AND (ach.id::text = lower(o.payload->>'channel_id') \
                          OR EXISTS (SELECT 1 FROM agent_run achr \
                                      WHERE achr.workspace_id = o.workspace_id \
                                        AND achr.id::text = lower(o.payload->>'run_id') \
                                        AND achr.channel_id = ach.id))))"
    };
}

/// The ONE definition of "this pending gateway job can be claimed right now" — the
/// claim statement and the queue-position read (`list_claimable_hosted_jobs_in_tx`,
/// ADR-0200 D3) both embed it, so a position can never be given to a run the claim
/// would refuse (security review #3741 M1). Binds: `$1` workspace, `$2` agent,
/// `$3` hosted connection id (NULL selects the managed branch). Alias `o` = outbox.
const CLAIMABLE_JOB_PREDICATE: &str = concat!("\
o.workspace_id = $1 \
              AND o.kind = 'agent_job' \
              AND o.method = 'gateway' \
              AND o.status = 'pending' \
              AND o.available_at <= now() \
              AND o.partition_key = $2 \
              AND lower(o.payload->>'agent_member_id') = lower($2::text) \
              AND (o.lease_expires_at IS NULL OR o.lease_expires_at <= now()) \
              AND NOT ( \
                COALESCE(o.payload->>'wake_reason' = 'signal', false) \
                AND o.lease_owner IS NOT NULL \
                AND o.lease_expires_at <= now() \
                AND o.attempts >= 2 \
              ) \
              AND NOT EXISTS ( \
                SELECT 1 FROM agent_run r \
                 WHERE r.workspace_id = o.workspace_id \
                   AND r.id::text = lower(o.payload->>'run_id') \
                   AND r.status::text IN ('awaiting_approval', 'succeeded', 'failed', \
                                          'cancelled', 'timed_out') \
              ) \
              AND NOT EXISTS ( \
                SELECT 1 FROM team_agent_lifecycle tal \
                 WHERE tal.workspace_id = o.workspace_id \
                   AND tal.agent_member_id = o.partition_key \
                   AND tal.archived_at IS NOT NULL \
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
              AND NOT EXISTS ( \
                SELECT 1 FROM agent ca \
                 WHERE ca.workspace_id = o.workspace_id \
                   AND ca.member_id = o.partition_key \
                   AND ca.connector_owner_human_id IS NOT NULL \
                   AND (lower(COALESCE(o.payload->>'author_member_id', '')) \
                          <> lower(ca.connector_owner_human_id::text) \
                        OR ", trial_members_stop_sql!(), ") \
              ) \
              AND NOT EXISTS ( \
                SELECT 1 FROM agent ca \
                 WHERE ca.workspace_id = o.workspace_id \
                   AND ca.member_id = o.partition_key \
                   AND (", teammate_call_stop_sql!(), " \
                        OR ", personal_registration_hold_sql!(), ") \
              ) \
              AND NOT ", archived_channel_job_sql!(), " \
              AND ( \
                NOT ( \
                  COALESCE(o.payload->>'wake_reason' = 'signal' OR jsonb_typeof(o.payload->'signal') = 'object', false) \
                  OR EXISTS ( \
                    SELECT 1 FROM agent_run srx \
                     WHERE srx.workspace_id = o.workspace_id \
                       AND srx.id::text = lower(o.payload->>'run_id') \
                       AND (srx.input->>'wake_reason' = 'signal' OR jsonb_typeof(srx.input->'signal') = 'object') \
                  ) \
                ) \
                OR EXISTS ( \
                  SELECT 1 \
                    FROM agent_run sr \
                    JOIN webhook_installation swi \
                      ON swi.workspace_id = sr.workspace_id \
                     AND swi.id::text = lower(sr.input->'signal'->>'address_id') \
                     AND swi.channel_id = sr.channel_id \
                     AND swi.assigned_agent_id = $2 \
                     AND swi.ingress_status = 'active' \
                     AND swi.revoked_at IS NULL \
                    JOIN message sm \
                      ON sm.workspace_id = sr.workspace_id \
                     AND sm.id = sr.trigger_message_id \
                     AND sm.channel_id = sr.channel_id \
                     AND sm.deleted_at IS NULL \
                    JOIN membership sms \
                      ON sms.workspace_id = sr.workspace_id \
                     AND sms.channel_id = sr.channel_id \
                     AND sms.member_id = $2 \
                     AND sms.left_at IS NULL \
                   WHERE sr.workspace_id = o.workspace_id \
                     AND sr.id::text = lower(o.payload->>'run_id') \
                     AND sr.agent_member_id = $2 \
                     AND sr.input->>'wake_reason' = 'signal' \
                     AND sr.input->'signal'->>'address_id' IS NOT NULL \
                     AND sr.input->'signal'->>'id' IS NOT NULL \
                ) \
              ) \
              AND EXISTS ( \
                SELECT 1 \
                  FROM member m \
                  JOIN agent a \
                    ON a.member_id = m.id \
                   AND a.workspace_id = m.workspace_id \
                 WHERE m.id = $2 \
                   AND m.workspace_id = $1 \
                   AND m.kind = 'agent' \
                   AND m.status = 'active' \
                   AND m.deleted_at IS NULL \
              ) \
              AND ( \
                $3::uuid IS NULL \
                OR o.payload->>'run_id' ~* \
                   '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' \
              ) \
              AND ( \
                ($3::uuid IS NULL AND NOT EXISTS ( \
                  SELECT 1 FROM hosted_agent_connection hc \
                   WHERE hc.workspace_id = $1 AND hc.agent_member_id = $2 \
                )) \
                OR ($3::uuid IS NOT NULL AND EXISTS ( \
                  SELECT 1 FROM hosted_agent_connection hc \
                    JOIN token t ON t.workspace_id = hc.workspace_id \
                                AND t.id = hc.active_token_id \
                   WHERE hc.workspace_id = $1 AND hc.agent_member_id = $2 \
                     AND hc.id = $3 AND hc.status = 'active' \
                     AND hc.proved_at IS NOT NULL \
                     AND 'agent:jobs:read' = ANY(hc.approved_scopes) \
                     AND t.kind = 'agent_bearer' \
                     AND t.credential_class IN ('hosted_active','hosted_oauth_access') \
                     AND t.revoked_at IS NULL \
                     AND (t.expires_at IS NULL OR t.expires_at > now()) \
                     AND t.hosted_connection_id = hc.id \
                     AND t.actor_member_id = hc.agent_member_id \
                     AND t.audience = '/v1/mcp/agent-port' \
                     AND 'agent:jobs:read' = ANY(t.scopes) \
                     AND EXISTS ( \
                       SELECT 1 FROM unnest(hosted_connection_channel_ids(hc.workspace_id, hc.id)) AS approved(channel_id) \
                        WHERE lower(approved.channel_id::text) \
                              = lower(o.payload->>'channel_id') \
                     ) \
                )) \
              )");

/// Why a delivery job was closed because its run had already settled (#3903): the
/// operator reads this on the row.
pub const RUN_SETTLED_JOB_LAST_ERROR: &str = "run already settled; job closed";

/// Close the pending gateway jobs of one agent whose run is already over (#3903).
///
/// Approval decisions, approval expiry and a server-side run end settle the RUN but not
/// the job that carried it, so a leased job outlived its run, its lease expired, and
/// every claim handed the same dead work to the agent again (measured on prod: one
/// `timed_out` run re-claimed every ~40 minutes for 12 hours). The claim predicate
/// ([`CLAIMABLE_JOB_PREDICATE`]) now refuses such a job; this closes it so it does not
/// sit `pending` forever, with the same `done` shape a cancelled run's job gets.
///
/// Only `succeeded`/`failed`/`cancelled`/`timed_out` runs: an `awaiting_approval` run is
/// parked, not over, and its job is left as it is. Never touches another agent's rows.
/// Returns how many jobs were closed.
pub async fn retire_settled_run_hosted_jobs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<u64, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE outbox o \
            SET status = 'done', \
                processed_at = now(), \
                last_error = $3, \
                lease_owner = NULL, \
                lease_acquired_at = NULL, \
                lease_expires_at = NULL \
          WHERE o.workspace_id = $1 \
            AND o.kind = 'agent_job' \
            AND o.method = 'gateway' \
            AND o.status = 'pending' \
            AND o.partition_key = $2 \
            AND lower(o.payload->>'agent_member_id') = lower($2::text) \
            AND EXISTS ( \
              SELECT 1 FROM agent_run r \
               WHERE r.workspace_id = o.workspace_id \
                 AND r.id::text = lower(o.payload->>'run_id') \
                 AND r.status::text IN ('succeeded', 'failed', 'cancelled', 'timed_out') \
            )",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(RUN_SETTLED_JOB_LAST_ERROR)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected())
}

/// #6760 (ADR-0162 증보 13 PX5): the stored payload of one of this agent's gateway jobs,
/// whatever its status — what a sealed lease handle's `job_id` names. The three teammate-job
/// guards (closed tool list · read intersection · reply place) judge from it; `None` (no such
/// row) is judged closed for a member's own external connection by the caller.
pub async fn hosted_job_payload_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    job_id: i64,
) -> Result<Option<Value>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND id = $3 \
            AND kind = 'agent_job' AND method = 'gateway' \
            AND partition_key = $2 \
            AND lower(payload->>'agent_member_id') = lower($2::text)",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(job_id)
    .fetch_optional(&mut *conn)
    .await
}

/// Why a teammate-call job was closed unclaimed (#6760): the claim predicate's teammate arm
/// refuses it (the seat's value went back to 「주인만」, the caller left the channel or the
/// workspace, the owner is away).
pub const TEAMMATE_CALL_JOB_LAST_ERROR: &str = "teammate call closed; job closed";
/// The audit action of that closure.
pub const TEAMMATE_CALL_JOB_CLOSED_ACTION: &str = "agent.teammate_call.job_closed";

/// #6760: close the pending jobs of a member's own external connection that the claim
/// predicate's teammate arm ([`teammate_call_stop_sql`]) refuses, so they do not sit
/// `pending` for ever. The same shape as [`close_connector_foreign_jobs_in_tx`]: one
/// statement, only a job nobody holds, its `queued`/`paused` run cancelled, one audit row per
/// run. Nothing is delivered by this — the predicate already refused every one of them.
pub async fn close_teammate_call_refused_jobs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(concat!(
        "WITH closed AS ( \
           UPDATE outbox o \
              SET status = 'done', processed_at = now(), last_error = $3, \
                  lease_owner = NULL, lease_acquired_at = NULL, lease_expires_at = NULL \
             FROM agent ca \
            WHERE o.workspace_id = $1 \
              AND o.kind = 'agent_job' \
              AND o.method = 'gateway' \
              AND o.status = 'pending' \
              AND o.partition_key = $2 \
              AND (o.lease_expires_at IS NULL OR o.lease_expires_at <= now()) \
              AND ca.workspace_id = o.workspace_id \
              AND ca.member_id = o.partition_key \
              AND ",
        teammate_call_stop_sql!(),
        " \
           RETURNING o.workspace_id, lower(o.payload->>'run_id') AS run_id \
         ), cancelled AS ( \
           UPDATE agent_run r \
              SET status = 'cancelled'::run_status, \
                  error = jsonb_build_object('code', 'teammate_call_closed', \
                                             'reason', 'the teammate call closed before the job was taken'), \
                  deadline_at = NULL, updated_at = now(), finished_at = now() \
             FROM closed c \
            WHERE r.workspace_id = c.workspace_id AND r.id::text = c.run_id \
              AND r.status IN ('queued','paused') \
           RETURNING r.id, r.workspace_id \
         ), audited AS ( \
           INSERT INTO audit_log (workspace_id, subject_member_id, action, target_type, \
                                  target_id, run_id, detail) \
           SELECT x.workspace_id, $2, $4, 'agent_run', x.id, x.id, \
                  jsonb_build_object('schema', 'momo.agent.teammate_call_job_closed.v1', \
                                     'reason', 'teammate_call_closed') \
             FROM cancelled x \
           RETURNING 1 \
         ) \
         SELECT 1"
    ))
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(TEAMMATE_CALL_JOB_LAST_ERROR)
    .bind(TEAMMATE_CALL_JOB_CLOSED_ACTION)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Why a delivery job was closed unclaimed: the agent runs its owner's connected
/// apps and the job's author is not that owner (ADR-0113 증보 2 E3, #3938).
pub const CONNECTOR_OWNER_ONLY_JOB_LAST_ERROR: &str = "connector owner only; job closed";
/// #3948: the same closure for a 「커넥터 시험」 whose workspace no longer has exactly
/// one active person.
pub const CONNECTOR_TRIAL_MEMBERS_JOB_LAST_ERROR: &str =
    "connector trial: workspace no longer has exactly one person; job closed";
/// `audit_log.action` of that closure, one row per closed run.
pub const CONNECTOR_OWNER_JOB_CLOSED_ACTION: &str = "agent.connector_owner.job_closed";

/// Close the pending gateway jobs of one agent that were written **before** it
/// was marked as running its owner's apps, by someone other than that owner
/// (#3938, 결재: claim 시점 재확인, fail-closed).
///
/// The claim predicate ([`CLAIMABLE_JOB_PREDICATE`]) already refuses such a job,
/// so it is never leased and its prompt never leaves the server; this closes it
/// so it does not sit `pending` forever: the job `done` with a reason, the still
/// queued run `cancelled`, and one audit row per run. A job with no author is
/// foreign too (fail-closed). Runs in the claiming transaction, so a rolled-back
/// claim takes the closure with it, and a concurrent mark change is read live.
pub async fn close_connector_foreign_jobs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<(), sqlx::Error> {
    // One statement, one definition of "refused" (the claim predicate's arm), only
    // for a job nobody holds (a job already handed over is in flight: what is done
    // stays done, and an expired lease is closed by the next claim), and
    // the reason is read per row: a foreign author is `connector_owner_non_owner`,
    // an owner's job in a grown 「커넥터 시험」 is `connector_trial_members`.
    sqlx::query(concat!(
        "WITH closed AS ( \
           UPDATE outbox o \
              SET status = 'done', processed_at = now(), \
                  last_error = CASE WHEN lower(COALESCE(o.payload->>'author_member_id', '')) \
                                         <> lower(ca.connector_owner_human_id::text) \
                                    THEN $3 ELSE $5 END, \
                  lease_owner = NULL, lease_acquired_at = NULL, lease_expires_at = NULL \
             FROM agent ca \
            WHERE o.workspace_id = $1 \
              AND o.kind = 'agent_job' \
              AND o.method = 'gateway' \
              AND o.status = 'pending' \
              AND o.partition_key = $2 \
              AND (o.lease_expires_at IS NULL OR o.lease_expires_at <= now()) \
              AND ca.workspace_id = o.workspace_id \
              AND ca.member_id = o.partition_key \
              AND ca.connector_owner_human_id IS NOT NULL \
              AND (lower(COALESCE(o.payload->>'author_member_id', '')) \
                     <> lower(ca.connector_owner_human_id::text) \
                   OR ",
        trial_members_stop_sql!(),
        ") \
           RETURNING o.workspace_id, lower(o.payload->>'run_id') AS run_id, \
                     (lower(COALESCE(o.payload->>'author_member_id', '')) \
                        <> lower(ca.connector_owner_human_id::text)) AS foreign_author \
         ), cancelled AS ( \
           UPDATE agent_run r \
              SET status = 'cancelled'::run_status, \
                  error = jsonb_build_object('code', \
                                             CASE WHEN c.foreign_author THEN 'connector_owner_only' \
                                                  ELSE 'connector_trial_members' END, \
                                             'reason', 'job queued before the agent was marked or the workspace grew'), \
                  deadline_at = NULL, updated_at = now(), finished_at = now() \
             FROM closed c \
            WHERE r.workspace_id = c.workspace_id AND r.id::text = c.run_id \
              AND r.status IN ('queued','paused') \
           RETURNING r.id, r.workspace_id, c.foreign_author \
         ), audited AS ( \
           INSERT INTO audit_log (workspace_id, subject_member_id, action, target_type, \
                                  target_id, run_id, detail) \
           SELECT x.workspace_id, $2, $4, 'agent_run', x.id, x.id, \
                  jsonb_build_object('schema', 'momo.agent_connector_owner.job_closed.v0', \
                                     'reason', CASE WHEN x.foreign_author \
                                                    THEN 'connector_owner_non_owner' \
                                                    ELSE 'connector_trial_members' END) \
             FROM cancelled x \
           RETURNING 1 \
         ) \
         SELECT 1"
    ))
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(CONNECTOR_OWNER_ONLY_JOB_LAST_ERROR)
    .bind(CONNECTOR_OWNER_JOB_CLOSED_ACTION)
    .bind(CONNECTOR_TRIAL_MEMBERS_JOB_LAST_ERROR)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Why a delivery job was closed unclaimed: its channel was archived after it was
/// queued (ADR-0229 R22, #6666).
pub const CHANNEL_ARCHIVED_JOB_LAST_ERROR: &str = "channel archived; job closed";

/// `agent_run.error.code` of a run closed because its channel was archived — the same
/// code the internal worker writes for the same closure (ADR-0229 R22, #6666).
pub const CHANNEL_ARCHIVED_RUN_CODE: &str = "channel_archived";

/// Close the pending gateway jobs of one agent whose channel is an archived public or
/// private channel (ADR-0229 R22, #6666) — the gateway half of what the internal worker
/// does before it calls a model.
///
/// The claim predicate ([`CLAIMABLE_JOB_PREDICATE`]) already refuses such a job, so it
/// is never leased and its work and conversation never leave the server; this closes it
/// so it does not sit `pending` forever: the job `done` with a reason, and its run
/// `cancelled` with code [`CHANNEL_ARCHIVED_RUN_CODE`] — a recorded failure, not a
/// silent drop. Only a job nobody holds (a live lease is work already handed over; the
/// next claim after it expires closes it), and never a job whose run is parked
/// (`awaiting_approval`: a person decides that one). A run still `running` behind an
/// expired lease is closed too, so it is not left without a job. Runs in the caller's
/// transaction; every caller follows it with the status-eye release sweep.
/// Returns how many runs were closed.
pub async fn close_archived_channel_jobs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(concat!(
        "WITH closed AS ( \
           UPDATE outbox o \
              SET status = 'done', processed_at = now(), last_error = $3, \
                  lease_owner = NULL, lease_acquired_at = NULL, lease_expires_at = NULL \
            WHERE o.workspace_id = $1 \
              AND o.kind = 'agent_job' \
              AND o.method = 'gateway' \
              AND o.status = 'pending' \
              AND o.partition_key = $2 \
              AND lower(o.payload->>'agent_member_id') = lower($2::text) \
              AND (o.lease_expires_at IS NULL OR o.lease_expires_at <= now()) \
              AND NOT EXISTS ( \
                SELECT 1 FROM agent_run pr \
                 WHERE pr.workspace_id = o.workspace_id \
                   AND pr.id::text = lower(o.payload->>'run_id') \
                   AND pr.status = 'awaiting_approval' \
              ) \
              AND ",
        archived_channel_job_sql!(),
        " \
           RETURNING o.workspace_id, lower(o.payload->>'run_id') AS run_id \
         ), cancelled AS ( \
           UPDATE agent_run r \
              SET status = 'cancelled'::run_status, \
                  error = jsonb_build_object('code', $4::text, \
                                             'reason', 'the channel was archived'), \
                  deadline_at = NULL, updated_at = now(), finished_at = now() \
             FROM closed c \
            WHERE r.workspace_id = c.workspace_id AND r.id::text = c.run_id \
              AND r.status IN ('queued', 'running', 'paused') \
           RETURNING r.id \
         ) \
         SELECT count(*) FROM cancelled"
    ))
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(CHANNEL_ARCHIVED_JOB_LAST_ERROR)
    .bind(CHANNEL_ARCHIVED_RUN_CODE)
    .fetch_one(&mut *conn)
    .await
}

/// ADR-0229 R18 (#7658): close pending gateway jobs belonging to an archived team agent.
pub async fn close_archived_agent_jobs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "WITH closed AS ( \
           UPDATE outbox o \
              SET status = 'done', processed_at = now(), last_error = 'team_agent_archived', \
                  lease_owner = NULL, lease_acquired_at = NULL, lease_expires_at = NULL \
            WHERE o.workspace_id = $1 \
              AND o.kind = 'agent_job' \
              AND o.method = 'gateway' \
              AND o.status = 'pending' \
              AND o.partition_key = $2 \
              AND lower(o.payload->>'agent_member_id') = lower($2::text) \
              AND (o.lease_expires_at IS NULL OR o.lease_expires_at <= now()) \
              AND EXISTS ( \
                SELECT 1 FROM team_agent_lifecycle tal \
                 WHERE tal.workspace_id = o.workspace_id \
                   AND tal.agent_member_id = o.partition_key \
                   AND tal.archived_at IS NOT NULL \
              ) \
           RETURNING o.workspace_id, lower(o.payload->>'run_id') AS run_id \
         ), cancelled AS ( \
           UPDATE agent_run r \
              SET status = 'cancelled'::run_status, \
                  error = jsonb_build_object('code', 'team_agent_archived', \
                                             'reason', 'the team agent was archived'), \
                  deadline_at = NULL, updated_at = now(), finished_at = now() \
             FROM closed c \
            WHERE r.workspace_id = c.workspace_id AND r.id::text = c.run_id \
              AND r.status IN ('queued', 'running', 'paused') \
           RETURNING r.id \
         ) \
         SELECT count(*) FROM cancelled",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await
}

/// ADR-0235 D4 (#7742): handle expired leases on signal gateway jobs.
/// Up to [`SIGNAL_LEASE_MAX_REQUEUES`] (2) expiries re-expose the job (`attempts` + 1, lease
/// cleared, `signal_state` back to `received`); the 3rd expiry fails the outbox job and
/// `signal_state`, returning the failed run IDs so the caller closes each `agent_run` and
/// removes its status reaction in the same transaction.
pub async fn reclaim_expired_signal_jobs_with_runs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<(SignalLeaseSweep, Vec<Uuid>), sqlx::Error> {
    let expired_run_ids: Vec<Option<String>> = sqlx::query_scalar(
        "WITH expired AS ( \
           UPDATE outbox o \
              SET status = 'failed', attempts = o.attempts + 1, processed_at = now(), \
                  last_error = $4, lease_owner = NULL, lease_acquired_at = NULL, \
                  lease_expires_at = NULL \
            WHERE o.workspace_id = $1 AND o.kind = 'agent_job' AND o.method = 'gateway' \
              AND o.status = 'pending' AND o.partition_key = $2 \
              AND lower(o.payload->>'agent_member_id') = lower($2::text) \
              AND o.payload->>'wake_reason' = 'signal' \
              AND o.lease_owner IS NOT NULL AND o.lease_expires_at <= now() \
              AND o.attempts >= $3 \
           RETURNING o.workspace_id, lower(o.payload->>'run_id') AS run_id \
         ), failed_signals AS ( \
           UPDATE signal_state s \
              SET status = 'failed', updated_at = now() \
             FROM expired e \
             JOIN agent_run r ON r.workspace_id = e.workspace_id AND r.id::text = e.run_id \
            WHERE s.workspace_id = e.workspace_id AND s.message_id = r.trigger_message_id \
              AND s.status NOT IN ('resolved', 'dismissed', 'handed_off', 'failed') \
           RETURNING 1 \
         ) \
         SELECT e.run_id FROM expired e",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(SIGNAL_LEASE_MAX_REQUEUES)
    .bind(SIGNAL_LEASE_EXPIRED_LAST_ERROR)
    .fetch_all(&mut *conn)
    .await?;

    let failed = expired_run_ids.len() as i64;
    let failed_run_ids: Vec<Uuid> = expired_run_ids
        .into_iter()
        .flatten()
        .filter_map(|raw| Uuid::parse_str(&raw).ok())
        .collect();

    let requeued: i64 = sqlx::query_scalar(
        "WITH requeued AS ( \
           UPDATE outbox o \
              SET attempts = o.attempts + 1, \
                  lease_owner = NULL, lease_acquired_at = NULL, lease_expires_at = NULL \
            WHERE o.workspace_id = $1 AND o.kind = 'agent_job' AND o.method = 'gateway' \
              AND o.status = 'pending' AND o.partition_key = $2 \
              AND lower(o.payload->>'agent_member_id') = lower($2::text) \
              AND o.payload->>'wake_reason' = 'signal' \
              AND o.lease_owner IS NOT NULL AND o.lease_expires_at <= now() \
              AND o.attempts < $3 \
           RETURNING o.workspace_id, lower(o.payload->>'run_id') AS run_id \
         ), reset_signals AS ( \
           UPDATE signal_state s \
              SET status = 'received', updated_at = now() \
             FROM requeued q \
             JOIN agent_run r ON r.workspace_id = q.workspace_id AND r.id::text = q.run_id \
            WHERE s.workspace_id = q.workspace_id AND s.message_id = r.trigger_message_id \
              AND s.status = 'triaging' \
           RETURNING 1 \
         ) \
         SELECT count(*)::bigint FROM requeued",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(SIGNAL_LEASE_MAX_REQUEUES)
    .fetch_one(&mut *conn)
    .await?;

    Ok((SignalLeaseSweep { requeued, failed }, failed_run_ids))
}

/// Outbox/signal-only wrapper around [`reclaim_expired_signal_jobs_with_runs_in_tx`].
pub async fn reclaim_expired_signal_jobs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<SignalLeaseSweep, sqlx::Error> {
    let (sweep, _) =
        reclaim_expired_signal_jobs_with_runs_in_tx(conn, workspace_id, agent_member_id).await?;
    Ok(sweep)
}

async fn claim_gateway_jobs(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    limit: i64,
    hosted_connection_id: Option<Uuid>,
    lease_seconds: i64,
) -> Result<Vec<ClaimedGatewayJob>, sqlx::Error> {
    // E3 (#3938): foreign-author jobs of a connector agent are closed first, in
    // this transaction; the predicate below refuses them regardless.
    close_connector_foreign_jobs_in_tx(&mut *conn, workspace_id, agent_member_id).await?;
    // #6760: the same for a member's own external connection's refused teammate jobs.
    close_teammate_call_refused_jobs_in_tx(&mut *conn, workspace_id, agent_member_id).await?;
    // ADR-0229 R22 (#6666): jobs of an archived channel are closed too; the predicate
    // below refuses them regardless.
    close_archived_channel_jobs_in_tx(&mut *conn, workspace_id, agent_member_id).await?;
    // ADR-0229 R18 (#7658): jobs of an archived team agent are closed too; the predicate
    // below refuses them regardless.
    close_archived_agent_jobs_in_tx(&mut *conn, workspace_id, agent_member_id).await?;
    // ADR-0235 D4 (#7742): expired signal leases re-expose up to 2 times and fail on the 3rd.
    reclaim_expired_signal_jobs_in_tx(&mut *conn, workspace_id, agent_member_id).await?;
    // `$3 IS NULL` selects the managed branch, so both callers execute one
    // prepared statement whose only difference is which hosted predicate is
    // live. Two SQL literals would be two things to keep in step.
    let sql = format!(
        "WITH candidate AS ( \
           SELECT o.id \
             FROM outbox o \
            WHERE {CLAIMABLE_JOB_PREDICATE} \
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
            FOR UPDATE OF o SKIP LOCKED \
            LIMIT $4 \
         ), claimed AS ( \
           UPDATE outbox o \
              SET lease_owner = uuidv7(), \
                  lease_acquired_at = now(), \
                  lease_expires_at = now() + make_interval(secs => $5) \
             FROM candidate c \
            WHERE o.id = c.id \
           RETURNING o.id, o.payload, o.created_at, o.lease_owner, o.lease_expires_at \
         ) \
         SELECT id, payload, created_at, lease_owner, lease_expires_at \
           FROM claimed \
          ORDER BY id ASC"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(agent_member_id)
        .bind(hosted_connection_id)
        .bind(limit)
        .bind(lease_seconds as f64)
        .fetch_all(&mut *conn)
        .await?;

    let claimed: Vec<ClaimedGatewayJob> = rows
        .iter()
        .map(|row| {
            Ok(ClaimedGatewayJob {
                id: row.try_get("id")?,
                payload: row.try_get("payload")?,
                created_at: row.try_get("created_at")?,
                lease_id: row.try_get("lease_owner")?,
                lease_expires_at: row.try_get("lease_expires_at")?,
            })
        })
        .collect::<Result<_, sqlx::Error>>()?;

    // ADR-0235 D5 (#7742): server-owned transition to `triaging` + claiming agent on take.
    let signal_run_ids: Vec<Uuid> = claimed
        .iter()
        .filter(|job| job.payload.get("wake_reason").and_then(Value::as_str) == Some("signal"))
        .filter_map(|job| Uuid::parse_str(job.run_id_field()).ok())
        .collect();
    if !signal_run_ids.is_empty() {
        sqlx::query(
            "UPDATE signal_state s \
                SET status = 'triaging', agent_member_id = $2, updated_at = now() \
               FROM agent_run r \
              WHERE s.workspace_id = $1 AND r.workspace_id = s.workspace_id \
                AND r.id = ANY($3) AND s.message_id = r.trigger_message_id \
                AND s.status = 'received'",
        )
        .bind(workspace_id)
        .bind(agent_member_id)
        .bind(&signal_run_ids)
        .execute(&mut *conn)
        .await?;
    }

    Ok(claimed)
}

/// One claimable job, as the queue-position read needs it: nothing leased, nothing
/// secret — the row id (claim order) and the payload the caller reads two ids from.
#[derive(Debug, Clone)]
pub struct ClaimableGatewayJob {
    pub id: i64,
    pub payload: serde_json::Value,
    /// When the job was queued — how long the work has been waiting.
    pub created_at: DateTime<Utc>,
}

/// The pending hosted jobs of one agent that `oort_jobs_claim` would take, in claim
/// order (`outbox.id ASC`), bounded by `limit`; empty when the agent has no active
/// hosted connection. Same predicate as the claim itself ([`CLAIMABLE_JOB_PREDICATE`]);
/// read-only, no lock, no lease.
pub async fn list_claimable_hosted_jobs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    limit: i64,
) -> Result<Vec<ClaimableGatewayJob>, sqlx::Error> {
    let connection_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND status = 'active' \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(connection_id) = connection_id else {
        return Ok(Vec::new());
    };
    let sql = format!(
        "SELECT o.id, o.payload, o.created_at FROM outbox o WHERE {CLAIMABLE_JOB_PREDICATE} \
          ORDER BY o.id ASC LIMIT $4"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(agent_member_id)
        .bind(Some(connection_id))
        .bind(limit)
        .fetch_all(&mut *conn)
        .await?;
    rows.iter()
        .map(|row| {
            Ok(ClaimableGatewayJob {
                id: row.try_get("id")?,
                payload: row.try_get("payload")?,
                created_at: row.try_get("created_at")?,
            })
        })
        .collect()
}

/// One call a hosted connection could take now, as its wake address weighs it (ADR-0162 증보 22 WK2, #8092).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WaitingHostedCall {
    /// When it last became the connection's to take: queued, put back in line, let go of by a lease that ran out, or handed
    /// back.
    pub since: DateTime<Utc>,
    /// How often this job was taken before (its run's `claimed` rows, ADR-0200 D2).
    pub taken: i64,
}

/// [`CLAIMABLE_JOB_PREDICATE`] for many calls at once, each asked of its own agent (`who.agent_id`) and connection
/// (`who.connection_id`), and without the moment the credential ends: the access token of a sign-in ends every half an hour
/// and is renewed when its agent next comes, so a call waits for an agent that rests. Whether the credential still stands is the
/// caller's question. Drawn from the claim's own text, so that the two cannot part.
static UNTAKEN_CALL_PREDICATE: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    CLAIMABLE_JOB_PREDICATE
        .replace(CREDENTIAL_NOT_ENDED, "")
        .replace("$2", "who.agent_id")
        .replace("$3", "who.connection_id")
});
const CREDENTIAL_NOT_ENDED: &str = "AND (t.expires_at IS NULL OR t.expires_at > now()) ";

/// Of `calls` (`(run, agent, connection)`), the ones that wait for their agent and that nobody has taken: since when each is
/// the connection's to take. The others are not in the answer. One statement for all of them (ADR-0162 증보 27, #8092).
pub async fn untaken_hosted_calls_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    calls: &[(Uuid, Uuid, Uuid)],
) -> Result<std::collections::HashMap<Uuid, DateTime<Utc>>, sqlx::Error> {
    if calls.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    let runs: Vec<Uuid> = calls.iter().map(|(run, _, _)| *run).collect();
    let agents: Vec<Uuid> = calls.iter().map(|(_, agent, _)| *agent).collect();
    let connections: Vec<Uuid> = calls.iter().map(|(_, _, connection)| *connection).collect();
    let sql = format!(
        "SELECT who.run_id, max(GREATEST(o.created_at, o.available_at, o.lease_expires_at)) AS since \
           FROM unnest($2::uuid[], $3::uuid[], $4::uuid[]) AS who(run_id, agent_id, connection_id) \
           JOIN agent_run waits \
             ON waits.workspace_id = $1 AND waits.id = who.run_id AND waits.status = 'queued' \
           JOIN outbox o ON lower(o.payload->>'run_id') = who.run_id::text \
          WHERE o.lease_owner IS NULL AND {} \
          GROUP BY who.run_id",
        *UNTAKEN_CALL_PREDICATE
    );
    let rows: Vec<(Uuid, DateTime<Utc>)> = sqlx::query_as(&sql)
        .bind(workspace_id)
        .bind(&runs)
        .bind(&agents)
        .bind(&connections)
        .fetch_all(&mut *conn)
        .await?;
    Ok(rows.into_iter().collect())
}

/// How many waiting calls [`waiting_hosted_calls_in_tx`] weighs, the newest first: a new call is never among those left out.
const WAITING_HOSTED_CALLS_LIMIT: i64 = 1_000;

/// The calls this very connection's claim would take, by the claim's own condition ([`CLAIMABLE_JOB_PREDICATE`]). Reads only:
/// no lease, no lock, and unlike the claim it closes nothing it finds stale.
pub async fn waiting_hosted_calls_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    connection_id: Uuid,
) -> Result<Vec<WaitingHostedCall>, sqlx::Error> {
    let sql = format!(
        "SELECT o.payload->>'run_id' AS run_text, o.created_at, \
                GREATEST(o.created_at, o.available_at, o.lease_expires_at) AS since \
           FROM outbox o WHERE {CLAIMABLE_JOB_PREDICATE} \
          ORDER BY o.id DESC LIMIT $4"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(agent_member_id)
        .bind(Some(connection_id))
        .bind(WAITING_HOSTED_CALLS_LIMIT)
        .fetch_all(&mut *conn)
        .await?;
    let (mut runs, mut made, mut since) = (Vec::new(), Vec::new(), Vec::new());
    for row in &rows {
        // The condition only lets a well-formed run id through; read here so that no join casts one that is not.
        let Ok(run_id) = Uuid::parse_str(row.try_get("run_text")?) else {
            continue;
        };
        runs.push(run_id);
        made.push(row.try_get::<DateTime<Utc>, _>("created_at")?);
        since.push(row.try_get::<DateTime<Utc>, _>("since")?);
    }
    if runs.is_empty() {
        return Ok(Vec::new());
    }
    let rows = sqlx::query(
        "SELECT GREATEST(j.since, max(e.created_at) FILTER (WHERE e.kind = 'queued')) AS since, \
                count(*) FILTER (WHERE e.kind = 'claimed' AND e.created_at >= j.made) AS taken \
           FROM unnest($2::uuid[], $3::timestamptz[], $4::timestamptz[]) \
                WITH ORDINALITY AS j(run_id, made, since, nth) \
           LEFT JOIN agent_run_event e \
             ON e.workspace_id = $1 AND e.run_id = j.run_id AND e.kind IN ('queued', 'claimed') \
          GROUP BY j.nth, j.since",
    )
    .bind(workspace_id)
    .bind(&runs)
    .bind(&made)
    .bind(&since)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(WaitingHostedCall {
                since: row.try_get("since")?,
                taken: row.try_get("taken")?,
            })
        })
        .collect()
}

/// The delivery job behind one run, as a read model: has an agent leased it, and is
/// that lease still alive. Facts only — nothing here can renew, release or settle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunJobFacts {
    pub run_id: Uuid,
    pub job_id: i64,
    pub leased: bool,
    pub lease_live: bool,
}

/// The newest pending gateway job of each given run (`runs` = `(run_id, agent)`
/// pairs), keyed by run id. A run with no pending job is simply absent.
pub async fn pending_job_facts_for_runs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    runs: &[(Uuid, Uuid)],
) -> Result<Vec<RunJobFacts>, sqlx::Error> {
    if runs.is_empty() {
        return Ok(Vec::new());
    }
    let run_ids: Vec<String> = runs
        .iter()
        .map(|(run, _)| run.to_string().to_lowercase())
        .collect();
    let agents: Vec<Uuid> = runs.iter().map(|(_, agent)| *agent).collect();
    let rows = sqlx::query(
        "SELECT DISTINCT ON (lower(o.payload->>'run_id')) \
                lower(o.payload->>'run_id') AS run_text, o.id AS job_id, \
                (o.lease_owner IS NOT NULL) AS leased, \
                COALESCE(o.lease_expires_at > now(), false) AS lease_live \
           FROM outbox o \
          WHERE o.workspace_id = $1 \
            AND o.kind = 'agent_job' AND o.method = 'gateway' AND o.status = 'pending' \
            AND o.partition_key = ANY($2) \
            AND lower(o.payload->>'run_id') = ANY($3) \
          ORDER BY lower(o.payload->>'run_id'), o.id DESC",
    )
    .bind(workspace_id)
    .bind(&agents)
    .bind(&run_ids)
    .fetch_all(&mut *conn)
    .await?;
    let mut facts = Vec::with_capacity(rows.len());
    for row in &rows {
        let run_text: String = row.try_get("run_text")?;
        let Ok(run_id) = Uuid::parse_str(&run_text) else {
            continue;
        };
        facts.push(RunJobFacts {
            run_id,
            job_id: row.try_get("job_id")?,
            leased: row.try_get("leased")?,
            lease_live: row.try_get("lease_live")?,
        });
    }
    Ok(facts)
}

/// Of `agents`, the ones that hold a live lease on a job right now (ADR-0162 증보 22 WK9, #8092): a call of theirs that nobody
/// has taken may be waiting for that job. The same count as [`WokenJobFacts::other_job_live_lease`], read without a lock: a
/// run nobody has taken holds no lease, so any lease there is belongs to another one.
pub async fn agents_holding_a_job_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agents: &[Uuid],
) -> Result<std::collections::HashSet<Uuid>, sqlx::Error> {
    let holding: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT o.partition_key FROM outbox o \
          WHERE o.workspace_id = $1 AND o.kind = 'agent_job' \
            AND o.partition_key = ANY($2) AND o.status IN ('pending', 'processing') \
            AND o.lease_owner IS NOT NULL AND o.lease_expires_at > now()",
    )
    .bind(workspace_id)
    .bind(agents)
    .fetch_all(&mut *conn)
    .await?;
    Ok(holding.into_iter().collect())
}

/// What a suppressed hosted job's `last_error` says, so an operator reading the
/// row learns why it stopped without opening an audit log.
pub const HOSTED_DISCONNECT_JOB_LAST_ERROR: &str = "hosted connection disconnected";

/// How much open work a hosted disconnect closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct HostedWorkSuppression {
    /// Pending gateway jobs settled `done` — the canonical retire rule.
    pub suppressed_jobs: u64,
    /// Of those, how many still held a live lease when they were settled.
    pub released_leases: u64,
}

/// Close every open gateway job of one hosted agent, in the disconnect's own
/// transaction (ADR-0162 HAP-E6).
///
/// Two things happen to one row, and both are needed:
///
/// * **the job is retired** with the same `status='done', processed_at=now(),
///   last_error=…` shape [`crate::retire_pending_agent_jobs_for_run_in_tx`]
///   uses for a cancelled run. A hosted agent's queue has exactly one consumer,
///   so leaving a row `pending` after its only consumer is gone means it waits
///   forever;
/// * **the lease columns are cleared**, which is what makes the revocation
///   observable rather than implied. A handle minted before the disconnect can
///   no longer renew, release or complete: `renew`/`release` require
///   `status='pending'` and `lease_owner = $4`, and
///   [`settle_gateway_job_in_tx`] requires the owner — all three now miss.
///
/// The predicate is the agent's `partition_key` plus the same case-folded
/// `payload->>'agent_member_id'` every other statement in this module uses, so
/// suppression covers precisely the rows the hosted claim could have handed out
/// and nothing belonging to another agent.
pub async fn suppress_hosted_agent_jobs_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<HostedWorkSuppression, sqlx::Error> {
    let rows = sqlx::query(
        "UPDATE outbox \
            SET status = 'done', \
                processed_at = now(), \
                last_error = $3, \
                lease_owner = NULL, \
                lease_acquired_at = NULL, \
                lease_expires_at = NULL \
          WHERE workspace_id = $1 \
            AND kind = 'agent_job' \
            AND method = 'gateway' \
            AND status = 'pending' \
            AND partition_key = $2 \
            AND lower(payload->>'agent_member_id') = lower($2::text) \
        RETURNING (OLD.lease_owner IS NOT NULL) AS had_lease",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(HOSTED_DISCONNECT_JOB_LAST_ERROR)
    .fetch_all(&mut *conn)
    .await?;
    // A bare `RETURNING lease_owner` would report the value this statement just
    // nulled, so "did it hold a lease" would always answer false. PostgreSQL 18
    // — the only server version this schema targets (`uuidv7()` in migration
    // 069) — can name the pre-image directly, which keeps the count a fact read
    // out of the write rather than a second statement racing it.
    let mut suppression = HostedWorkSuppression {
        suppressed_jobs: rows.len() as u64,
        released_leases: 0,
    };
    for row in &rows {
        if row.try_get::<bool, _>("had_lease")? {
            suppression.released_leases += 1;
        }
    }
    Ok(suppression)
}

/// Extend a live lease, returning the new expiry (Swift :160-175). `None` means
/// the job is gone, settled, or owned by someone else — all of which the route
/// answers with the same 409, so a loser cannot probe which.
pub async fn renew_gateway_lease_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    lease: GatewayLeaseBinding,
) -> Result<Option<DateTime<Utc>>, sqlx::Error> {
    sqlx::query_scalar(
        "UPDATE outbox \
            SET lease_expires_at = now() + make_interval(secs => $5) \
          WHERE id = $3 \
            AND workspace_id = $1 \
            AND kind = 'agent_job' \
            AND method = 'gateway' \
            AND status = 'pending' \
            AND partition_key = $2 \
            AND lower(payload->>'agent_member_id') = lower($2::text) \
            AND lease_owner = $4 \
            AND lease_expires_at > now() \
        RETURNING lease_expires_at",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(lease.job_id)
    .bind(lease.lease_id)
    .bind(GATEWAY_LEASE_SECONDS as f64)
    .fetch_optional(&mut *conn)
    .await
}

/// Hosted renew (#3530, AT-8): extend the lease to `now() + lease_seconds`
/// **even if it already expired**, as long as the row still names this lease id.
/// An unclaimed expired lease is implicitly renewed; a re-claimed row carries a
/// fresh `lease_owner`, so the old handle matches nothing and gets `None` (409).
/// Managed callers keep [`renew_gateway_lease_in_tx`].
pub async fn renew_hosted_gateway_lease_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    lease: GatewayLeaseBinding,
    lease_seconds: i64,
) -> Result<Option<DateTime<Utc>>, sqlx::Error> {
    sqlx::query_scalar(
        "UPDATE outbox \
            SET lease_expires_at = now() + make_interval(secs => $5) \
          WHERE id = $3 \
            AND workspace_id = $1 \
            AND kind = 'agent_job' \
            AND method = 'gateway' \
            AND status = 'pending' \
            AND partition_key = $2 \
            AND lower(payload->>'agent_member_id') = lower($2::text) \
            AND lease_owner = $4 \
            AND (NOT COALESCE(payload->>'wake_reason' = 'signal' OR jsonb_typeof(payload->'signal') = 'object', false) \
                 OR lease_expires_at > now()) \
        RETURNING lease_expires_at",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(lease.job_id)
    .bind(lease.lease_id)
    .bind(clamp_hosted_lease_seconds(lease_seconds) as f64)
    .fetch_optional(&mut *conn)
    .await
}

/// Read the job a hosted lease still names, without touching the lease
/// (`oort_job_start` re-entry, #3831).
///
/// The same binding the hosted renew uses: the row must still be `pending`,
/// belong to this agent, and still carry **this** lease id. An expired lease
/// nobody re-claimed is still readable (the hosted rule of
/// [`renew_hosted_gateway_lease_in_tx`]); a re-claimed row carries a fresh
/// `lease_owner`, so a stale handle matches nothing. Read-only: it never
/// extends, takes or releases anything.
pub async fn read_hosted_leased_job_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    lease: GatewayLeaseBinding,
) -> Result<Option<ClaimedGatewayJob>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT id, payload, created_at, lease_owner, lease_expires_at \
           FROM outbox \
          WHERE id = $3 \
            AND workspace_id = $1 \
            AND kind = 'agent_job' \
            AND method = 'gateway' \
            AND status = 'pending' \
            AND partition_key = $2 \
            AND lower(payload->>'agent_member_id') = lower($2::text) \
            AND lease_owner = $4 \
            AND lease_expires_at IS NOT NULL \
            AND (NOT COALESCE(payload->>'wake_reason' = 'signal' OR jsonb_typeof(payload->'signal') = 'object', false) \
                 OR lease_expires_at > now())",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(lease.job_id)
    .bind(lease.lease_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.map(|row| {
        Ok(ClaimedGatewayJob {
            id: row.try_get("id")?,
            payload: row.try_get("payload")?,
            created_at: row.try_get("created_at")?,
            lease_id: row.try_get("lease_owner")?,
            lease_expires_at: row.try_get("lease_expires_at")?,
        })
    })
    .transpose()
}

/// Hand a claimed job back to the pool (Swift :205-221). Returns whether this
/// call released it; the row stays `pending`, so another consumer picks it up
/// immediately rather than after the lease expires.
///
/// `available_at` says when that was: it is the only place a job let go of early keeps the moment, and
/// [`waiting_hosted_calls_in_tx`] counts from it.
pub async fn release_gateway_lease_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    lease: GatewayLeaseBinding,
) -> Result<bool, sqlx::Error> {
    let released: Option<i64> = sqlx::query_scalar(
        "UPDATE outbox \
            SET lease_owner = NULL, \
                lease_acquired_at = NULL, \
                lease_expires_at = NULL, \
                available_at = now() \
          WHERE id = $3 \
            AND workspace_id = $1 \
            AND kind = 'agent_job' \
            AND method = 'gateway' \
            AND status = 'pending' \
            AND partition_key = $2 \
            AND lower(payload->>'agent_member_id') = lower($2::text) \
            AND lease_owner = $4 \
            AND lease_expires_at > now() \
        RETURNING id",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(lease.job_id)
    .bind(lease.lease_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(released.is_some())
}

/// Lock and read the job row a lease claims, for [`gateway_lease_authorized`]
/// (Swift :1244-1259).
///
/// `FOR UPDATE` is what serializes two callbacks racing on one run: the second
/// waits for the first to commit and then re-reads a row whose status it can
/// judge, instead of both passing the check against the same stale snapshot.
///
/// The `payload->>'run_id'`/`agent_member_id` predicates bind the lease to *this*
/// run: a valid lease for job A can never authorize a callback about run B.
pub async fn lock_gateway_lease_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    lease: GatewayLeaseBinding,
) -> Result<Option<GatewayLeaseSnapshot>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT status::text AS status, lease_owner, \
                COALESCE(lease_expires_at > now(), false) AS active \
           FROM outbox \
          WHERE id = $4 \
            AND workspace_id = $1 \
            AND kind = 'agent_job' \
            AND method = 'gateway' \
            AND partition_key = $3 \
            AND lower(payload->>'agent_member_id') = lower($3::text) \
            AND lower(payload->>'run_id') = lower($2::text) \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(agent_member_id)
    .bind(lease.job_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else { return Ok(None) };
    let status: String = row.try_get("status")?;
    Ok(Some(GatewayLeaseSnapshot {
        status: GatewayJobStatus::from_db_label(&status),
        owner: row.try_get("lease_owner")?,
        active: row.try_get("active")?,
    }))
}

/// Mark a claimed gateway job finished (Swift :1018-1035).
///
/// `last_error` is `NULL` on success and the sanitized failure text otherwise —
/// the same column the relay uses, so an operator reads one place to learn why a
/// job stopped. The `status = 'pending'` predicate is deliberately **absent**
/// here (Swift's completion update omits it too): a replayed completion of an
/// already-`done` job must be a no-op, not an error.
pub async fn settle_gateway_job_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    lease: GatewayLeaseBinding,
    last_error: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let settled = sqlx::query(
        "UPDATE outbox \
            SET status = 'done', \
                processed_at = now(), \
                last_error = $5 \
          WHERE workspace_id = $1 \
            AND id = $3 \
            AND kind = 'agent_job' \
            AND method = 'gateway' \
            AND lease_owner = $4 \
            AND lower(payload->>'run_id') = lower($2::text)",
    )
    .bind(workspace_id)
    .bind(run_id)
    .bind(lease.job_id)
    .bind(lease.lease_id)
    .bind(last_error)
    .execute(&mut *conn)
    .await?;
    Ok(settled.rows_affected() > 0)
}

/// What the outbox says about one queued run's delivery job, for the woken-not-collected
/// verdict (ADR-0200 증보 3 E1-3, E1-6(i)). Facts only: the verdict is
/// `momo_agent::woken_uncollected_verdict`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WokenJobFacts {
    /// A pending/processing `agent_job` row exists for this run.
    pub job_found: bool,
    /// Some such job is claimable by oort's own conditions right now — the claim predicate
    /// ([`CLAIMABLE_JOB_PREDICATE`]) minus the TOKEN conditions and the connection's
    /// `active` status. A dead OAuth token is the agent's fact, not a reason to wait.
    pub claimable_by_oort: bool,
    /// The same agent holds a LIVE lease (`lease_owner` set, `lease_expires_at` in the
    /// future) on a job of ANOTHER run. An expired lease stays on the row (no reaper) and
    /// does not count.
    pub other_job_live_lease: bool,
}

/// Lock this run's pending delivery job row(s) (`FOR UPDATE OF o`, so a claim arriving
/// after waits for the sweep's transaction and finds a finished run) and read the
/// [`WokenJobFacts`]. `$connection_id` is the agent's ACTIVE hosted connection.
///
/// The "claimable by oort" arm is [`CLAIMABLE_JOB_PREDICATE`]'s clauses spelled out once
/// more — same macro for the trial stop (`trial_members_stop_sql!`) and the registration hold
/// (`personal_registration_hold_sql!`, its switch read through the definer function, #7144), same
/// `hosted_connection_channel_ids`, same scope — without the `token` join. The notifier
/// role has no `token` grant (ADR-0200 증보 3 E7), which is the same decision.
pub async fn lock_woken_job_facts_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    run_id: Uuid,
    agent_member_id: Uuid,
    connection_id: Uuid,
) -> Result<WokenJobFacts, sqlx::Error> {
    let sql = concat!(
        "SELECT (o.method = 'gateway' \
                 AND o.status = 'pending' \
                 AND o.available_at <= now() \
                 AND NOT (o.lease_owner IS NOT NULL AND o.lease_expires_at > now()) \
                 AND o.partition_key = $3 \
                 AND lower(o.payload->>'agent_member_id') = lower($3::text) \
                 AND NOT EXISTS ( \
                   SELECT 1 FROM agent_run r \
                    WHERE r.workspace_id = o.workspace_id \
                      AND r.id::text = lower(o.payload->>'run_id') \
                      AND r.status::text IN ('awaiting_approval', 'succeeded', 'failed', \
                                             'cancelled', 'timed_out') \
                 ) \
                 AND NOT EXISTS ( \
                   SELECT 1 FROM agent ca \
                    WHERE ca.workspace_id = o.workspace_id \
                      AND ca.member_id = o.partition_key \
                      AND ca.connector_owner_human_id IS NOT NULL \
                      AND (lower(COALESCE(o.payload->>'author_member_id', '')) \
                             <> lower(ca.connector_owner_human_id::text) \
                           OR ", trial_members_stop_sql!(), ") \
                 ) \
                 AND NOT EXISTS ( \
                   SELECT 1 FROM agent ca \
                    WHERE ca.workspace_id = o.workspace_id \
                      AND ca.member_id = o.partition_key \
                      AND (", teammate_call_stop_sql!(), " \
                           OR ", personal_registration_hold_sql!(notifier_registration_switch_sql!()), ") \
                 ) \
                 AND EXISTS ( \
                   SELECT 1 FROM member m \
                     JOIN agent a ON a.member_id = m.id AND a.workspace_id = m.workspace_id \
                    WHERE m.id = $3 AND m.workspace_id = $1 \
                      AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
                 ) \
                 AND EXISTS ( \
                   SELECT 1 FROM hosted_agent_connection hc \
                    WHERE hc.workspace_id = $1 AND hc.agent_member_id = $3 \
                      AND hc.id = $4 \
                      AND 'agent:jobs:read' = ANY(hc.approved_scopes) \
                      AND EXISTS ( \
                        SELECT 1 FROM unnest(hosted_connection_channel_ids(hc.workspace_id, hc.id)) \
                                 AS approved(channel_id) \
                         WHERE lower(approved.channel_id::text) \
                               = lower(o.payload->>'channel_id') \
                      ) \
                 ) \
                ) AS claimable, \
                EXISTS ( \
                  SELECT 1 FROM outbox o2 \
                   WHERE o2.workspace_id = $1 AND o2.kind = 'agent_job' \
                     AND o2.partition_key = $3 \
                     AND o2.status IN ('pending', 'processing') \
                     AND lower(o2.payload->>'run_id') IS DISTINCT FROM lower($2::text) \
                     AND o2.lease_owner IS NOT NULL AND o2.lease_expires_at > now() \
                ) AS other_live_lease \
           FROM outbox o \
          WHERE o.workspace_id = $1 AND o.kind = 'agent_job' \
            AND o.status IN ('pending', 'processing') \
            AND lower(o.payload->>'run_id') = lower($2::text) \
          ORDER BY o.id \
            FOR UPDATE OF o"
    );
    let rows = sqlx::query(sql)
        .bind(workspace_id)
        .bind(run_id.to_string())
        .bind(agent_member_id)
        .bind(connection_id)
        .fetch_all(&mut *conn)
        .await?;
    let mut facts = WokenJobFacts::default();
    for row in &rows {
        facts.job_found = true;
        facts.claimable_by_oort |= row.try_get::<bool, _>("claimable")?;
        facts.other_job_live_lease |= row.try_get::<bool, _>("other_live_lease")?;
    }
    Ok(facts)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The condition of a call nobody has taken is the claim's own, asked of each call's agent and connection, without the end of
    /// the credential and with nothing else gone. A claim that is worded anew turns this red.
    #[test]
    fn an_untaken_call_is_judged_by_the_claims_own_words() {
        assert_eq!(
            CLAIMABLE_JOB_PREDICATE
                .matches(CREDENTIAL_NOT_ENDED)
                .count(),
            1
        );
        let of_many = UNTAKEN_CALL_PREDICATE.as_str();
        assert!(!of_many.contains("$2") && !of_many.contains("$3") && of_many.contains("$1"));
        let back = of_many
            .replace("who.agent_id", "$2")
            .replace("who.connection_id", "$3");
        let words = CLAIMABLE_JOB_PREDICATE.replace(CREDENTIAL_NOT_ENDED, "");
        assert_eq!(back, words);
        assert!(back.contains("t.revoked_at IS NULL"));
    }

    fn snapshot(
        status: GatewayJobStatus,
        owner: Option<Uuid>,
        active: bool,
    ) -> Option<GatewayLeaseSnapshot> {
        Some(GatewayLeaseSnapshot {
            status,
            owner,
            active,
        })
    }

    #[test]
    fn the_hosted_lease_is_clamped_to_five_to_one_twenty_minutes() {
        assert_eq!(clamp_hosted_lease_seconds(0), 300);
        assert_eq!(clamp_hosted_lease_seconds(-1), 300);
        assert_eq!(clamp_hosted_lease_seconds(1_800), 1_800);
        assert_eq!(clamp_hosted_lease_seconds(99_999), 7_200);
        assert_eq!(HOSTED_LEASE_SECONDS_DEFAULT, 1_800);
        assert_eq!(GATEWAY_LEASE_SECONDS, 30, "the managed window is unchanged");
    }

    /// Hosted: ownership alone decides while pending; expiry does not.
    #[test]
    fn a_hosted_lease_survives_expiry_until_somebody_else_owns_it() {
        let mine = Uuid::from_u128(1);
        let theirs = Uuid::from_u128(2);
        assert!(gateway_lease_authorized_hosted(
            snapshot(GatewayJobStatus::Pending, Some(mine), false),
            mine,
            false
        ));
        assert!(!gateway_lease_authorized(
            snapshot(GatewayJobStatus::Pending, Some(mine), false),
            mine,
            false
        ));
        assert!(!gateway_lease_authorized_hosted(
            snapshot(GatewayJobStatus::Pending, Some(theirs), true),
            mine,
            false
        ));
        assert!(!gateway_lease_authorized_hosted(
            snapshot(GatewayJobStatus::Pending, None, false),
            mine,
            false
        ));
        assert!(!gateway_lease_authorized_hosted(
            snapshot(GatewayJobStatus::Done, Some(mine), false),
            mine,
            false
        ));
        assert!(gateway_lease_authorized_hosted(
            snapshot(GatewayJobStatus::Done, Some(mine), false),
            mine,
            true
        ));
        assert!(!gateway_lease_authorized_hosted(None, mine, true));
    }

    #[test]
    fn the_limit_is_clamped_to_the_swift_bounds() {
        assert_eq!(clamp_claim_limit(None), 20);
        assert_eq!(clamp_claim_limit(Some(0)), 1);
        assert_eq!(clamp_claim_limit(Some(-5)), 1);
        assert_eq!(clamp_claim_limit(Some(7)), 7);
        assert_eq!(clamp_claim_limit(Some(1_000)), 100);
    }

    /// The rule an attacker who learned a `run_id` runs into.
    #[test]
    fn a_callback_needs_the_lease_it_was_handed() {
        let mine = Uuid::from_u128(1);
        let theirs = Uuid::from_u128(2);
        assert!(gateway_lease_authorized(
            snapshot(GatewayJobStatus::Pending, Some(mine), true),
            mine,
            false
        ));
        assert!(
            !gateway_lease_authorized(
                snapshot(GatewayJobStatus::Pending, Some(theirs), true),
                mine,
                false
            ),
            "another consumer's live lease must not authorize this caller"
        );
        assert!(
            !gateway_lease_authorized(snapshot(GatewayJobStatus::Pending, None, true), mine, false),
            "an unclaimed job authorizes nobody"
        );
        assert!(
            !gateway_lease_authorized(None, mine, true),
            "a job that does not exist (or is bound to another run/agent) authorizes nobody"
        );
    }

    /// An expired lease is exactly what a takeover consumed, so the crashed owner
    /// coming back must NOT be able to keep writing.
    #[test]
    fn an_expired_lease_stops_authorizing() {
        let mine = Uuid::from_u128(1);
        assert!(!gateway_lease_authorized(
            snapshot(GatewayJobStatus::Pending, Some(mine), false),
            mine,
            false
        ));
        assert!(
            !gateway_lease_authorized(
                snapshot(GatewayJobStatus::Pending, Some(mine), false),
                mine,
                true
            ),
            "allow_settled widens the accepted status, never the expiry"
        );
    }

    /// The completion-replay window: a settled job still answers its own owner.
    #[test]
    fn a_settled_job_answers_only_a_replay() {
        let mine = Uuid::from_u128(1);
        assert!(gateway_lease_authorized(
            snapshot(GatewayJobStatus::Done, Some(mine), false),
            mine,
            true
        ));
        assert!(
            !gateway_lease_authorized(
                snapshot(GatewayJobStatus::Done, Some(mine), false),
                mine,
                false
            ),
            "a settled job must not accept a fresh (non-replay) write"
        );
        assert!(
            !gateway_lease_authorized(
                snapshot(GatewayJobStatus::Other, Some(mine), true),
                mine,
                true
            ),
            "failed/dead jobs authorize nothing at all"
        );
    }

    #[test]
    fn only_pending_and_done_are_named_statuses() {
        assert_eq!(
            GatewayJobStatus::from_db_label("pending"),
            GatewayJobStatus::Pending
        );
        assert_eq!(
            GatewayJobStatus::from_db_label("done"),
            GatewayJobStatus::Done
        );
        for other in ["failed", "dead", ""] {
            assert_eq!(
                GatewayJobStatus::from_db_label(other),
                GatewayJobStatus::Other
            );
        }
    }

    #[test]
    fn a_payload_without_a_run_id_reads_as_empty_like_swift() {
        let job = ClaimedGatewayJob {
            id: 1,
            payload: serde_json::json!({"agent_member_id": "x"}),
            created_at: Utc::now(),
            lease_id: Uuid::from_u128(1),
            lease_expires_at: Utc::now(),
        };
        assert_eq!(job.run_id_field(), "");
        let with_run = ClaimedGatewayJob {
            payload: serde_json::json!({"run_id": "abc"}),
            ..job
        };
        assert_eq!(with_run.run_id_field(), "abc");
    }

    #[test]
    fn signal_lease_expiry_requeues_twice_and_fails_on_third() {
        assert_eq!(
            signal_lease_expiry_action(0),
            SignalLeaseExpiryAction::Requeue
        );
        assert_eq!(
            signal_lease_expiry_action(1),
            SignalLeaseExpiryAction::Requeue
        );
        assert_eq!(signal_lease_expiry_action(2), SignalLeaseExpiryAction::Fail);
        assert_eq!(signal_lease_expiry_action(3), SignalLeaseExpiryAction::Fail);
    }
}
