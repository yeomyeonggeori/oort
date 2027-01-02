//! `momo-notifier` — the durability + notification worker (ADR-0145 B안,
//! batches B2.3 and P2).
//!
//! The Swift `NotifierWorker`'s loops. The first three decide money and session
//! state when a host or a process dies; the last decides who hears about a
//! message:
//!
//! 1. **cloud lifecycle reconciliation** (ADR-0140 D4) — claim a durable intent,
//!    ask the provider, converge. One iteration is
//!    [`Notifier::reconcile_once`].
//! 2. **tier fallback sweep** (ADR-0125 D11 / MOMO-656) — a session whose host
//!    stopped answering settles and stops claiming to be running. One iteration
//!    is [`Notifier::sweep_once`].
//! 3. **instance lease renewal** (#1197 H1) — a managed substrate that expires
//!    instances on a clock of its own is told, repeatedly, which instances momo
//!    still wants. One iteration is [`Notifier::renew_leases_once`]. Its
//!    *silences* matter as much as its calls: it renews exactly the hosts loop 2
//!    is not orphaning, so an instance momo has given up on is reclaimed by the
//!    substrate even if momo never runs again.
//! 4. **push-candidate drain** (ADR-0120, batch P2) — a committed message wakes
//!    the devices that should hear about it, carrying ids only. One iteration is
//!    [`push::PushDrain::drain_once`].
//!
//! 5. **huddle ghost sweep** (#2758, ADR-0122 증보 D-H4) — a huddle participant
//!    whose client died is closed once LiveKit has not had them for two ticks,
//!    and the huddle ends the way a last leave ends it. Runs only when LiveKit
//!    is configured; its writes go through a separate RLS-bound pool, never
//!    this process's BYPASSRLS one. One iteration is [`huddle_sweep::HuddleSweeper::sweep_once`].
//! 6. **avatar Drive reclaim** (#3284, ADR-0161 D5 + 증보 2) — deletes the Drive
//!    object of a replaced, removed, `failed` or abandoned-`pending` member or
//!    workspace avatar, never a current one. Google Drive only, and only with the
//!    RLS-bound connection. One iteration is [`avatar_reclaim::AvatarReclaimer::sweep_once`].
//! 7. **attachment Drive reclaim** (#4443, ADR-0151 증보 2) — deletes the Drive object
//!    (and the row) of a completed attachment that nothing holds (no message, no schedule,
//!    no huddle transcript, no other row naming the object), once it has been idle for 30
//!    days. Same limits as 6: Google Drive only, RLS-bound writes only. **Off until
//!    `MOMO_ATTACHMENT_RECLAIM=1`**: switched off, each tick only counts what it would
//!    delete and writes one dry-run line. One iteration is
//!    [`attachment_reclaim::AttachmentReclaimer::sweep_once`].
//!
//! The drain holds **no APNs key and contains no APNs code**: a self-hosted
//! server cannot have one, so it hands an id-only dispatch to the relay that
//! does the Apple leg ([`push_relay`]).
//!
//! ## What this binary is not allowed to be
//!
//! **It contains no SQL.** Not a settlement statement, not a transition, not an
//! outbox row, not a `work_session` update. Every statement it causes lives in
//! `momo-t3` (`reconcile`, `sweep`, `lifecycle::terminate_in_tx` →
//! `t3_terminate`), which is what stops a worker from becoming a second, quieter
//! copy of the lifecycle rules — the exact drift ADR-0140 D1-B rejects. What is
//! left here is the part that genuinely belongs to a worker: a cadence, a
//! provider call, and the decision of which convergence rule to ask for.
//!
//! **It decides no convergence of its own.** The table is
//! [`momo_t3::convergence`], compiled by this process and by the REST confirm
//! path alike.
//!
//! ## Serialization
//!
//! Two notifier instances are safe by construction and neither of the two
//! mechanisms is this crate's: `t3_claim_lifecycle_operation` (057:188) takes the
//! host advisory and bumps the intent version, so exactly one instance claims a
//! given row per due window; and `t3_terminate` (058:116) is idempotent on
//! `settled_at`, so even a duplicated convergence bills once.

pub mod approval_sweep;
pub mod attachment_reclaim;
pub mod avatar_reclaim;
pub mod backoff;
pub mod bulk;
pub mod config;
pub mod control_window_sweep;
pub mod dev_call_retention_sweep;
pub mod huddle_sweep;
pub mod inbox_retention_sweep;
pub mod live_activity;
pub mod mention_renotify_retention_sweep;
pub mod provider;
pub mod push;
pub mod push_relay;
pub mod run_event_retention_sweep;
pub mod run_stall_sweep;
pub mod share_retention_sweep;
pub mod team_memory_rollout_sweep;
pub mod tool_message_retention_sweep;
pub mod webhook_payload_retention_sweep;
pub mod work_permission_sweep;

use std::future::Future;
use std::sync::Arc;

use momo_db::sqlx::postgres::PgListener;
use momo_db::PgPool;
use momo_outbox::NOTIFY_CHANNEL;
use momo_provider::{CloudInstancePresence, CloudProviderError, CloudProviderOperation};
use momo_t3::convergence::{
    after_deadline, after_provider_call, provider_denies_its_own_absence,
    CloudLifecycleConvergence, CloudLifecyclePhase,
};
use momo_t3::lease::renewable_lease_candidates;
use momo_t3::reconcile::{
    apply_convergence_to_intent, claim_lifecycle_intent, due_lifecycle_candidates,
    ActionableIntent, AppliedConvergence,
};
use momo_t3::sweep::{converge_stale_session, stale_session_candidates};
use momo_t3::T3Error;

pub use config::{NotifierConfig, PushConfig, SigningPosture};
pub use provider::{
    AdapterError, FixedAdapterResolver, ProviderAdapterResolver, RegistryAdapterResolver,
};
pub use push::{DrainStats, PushDrain, BADGE_SYNC_COALESCE_WINDOW_SECS};
pub use push_relay::RelayHttpDispatcher;

#[derive(Debug, thiserror::Error)]
pub enum NotifierError {
    #[error("database error: {0}")]
    Db(#[from] momo_db::sqlx::Error),
    #[error(transparent)]
    T3(#[from] T3Error),
    /// The push drain was asked for but cannot be built — a boot refusal, so a
    /// misconfigured notifier never runs half-deaf.
    #[error("push configuration error: {0}")]
    PushConfig(String),
}

/// What one reconciliation iteration did — the unit the conformance tests assert
/// on. Every field is a *terminal* outcome for one claimed intent, so they sum to
/// `claimed`.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ReconcileStats {
    pub candidates: usize,
    pub claimed: usize,
    pub confirmed: usize,
    pub reverted: usize,
    pub terminated: usize,
    /// Convergence was [`CloudLifecycleConvergence::Retry`], or the phase had no
    /// revert state: the durable intent *is* the retry.
    pub retried: usize,
    /// Revalidation failed — the response belonged to a superseded intent.
    pub discarded: usize,
    /// ADR-0142 D3.1: the provider denied its own missing instance, so the
    /// settlement was refused and the intent left claimable.
    pub denied: usize,
    /// No adapter could be resolved, or a claim/apply failed. Also left
    /// claimable.
    pub deferred: usize,
}

/// What one sweep iteration did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SweepStats {
    pub candidates: usize,
    /// Sessions that left `running`/`idle`.
    pub transitioned: usize,
    /// Ledger rows `t3_terminate` closed and billed.
    pub settled: usize,
    /// Paid instances now under a durable destroy intent (#1197 B2).
    pub destroy_intended: usize,
    pub failed: usize,
}

/// What one lease-renewal iteration did (#1197 H1).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct LeaseStats {
    /// Live instances whose host still deserves to be kept alive.
    pub candidates: usize,
    pub renewed: usize,
    /// The provider has no lease to renew, so nothing was owed. Not a failure —
    /// it is every substrate except CubeSandbox.
    pub no_lease: usize,
    /// The renewal was refused or the adapter could not be resolved. Counted,
    /// logged, and otherwise ignored: the lease is four renewal periods long, so
    /// this was one of four chances.
    pub failed: usize,
    /// The substrate says the instance is already gone. The reconciler owns that
    /// fact; a keepalive does not act on it.
    pub missing: usize,
}

#[derive(Clone)]
pub struct Notifier {
    pool: PgPool,
    config: NotifierConfig,
    resolver: Arc<dyn ProviderAdapterResolver>,
    /// The ADR-0120 push drain. `None` means the drain is switched off — an
    /// explicit state announced at boot, not a loop that quietly finds nothing.
    push: Option<Arc<PushDrain>>,
    activity: Option<Arc<push_relay::live_activity::LiveActivityRelay>>,
}

impl Notifier {
    /// Build a notifier with its own pool. The connection string must be the
    /// BYPASSRLS `momo_notifier` role: both loops scan every tenant, which is
    /// exactly why it is a separate credential from the API's `momo_app`.
    pub async fn connect(config: NotifierConfig) -> Result<Notifier, NotifierError> {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .max_connections(config.max_connections)
            .connect(&config.database_url)
            .await?;
        let dispatcher = build_push_dispatcher(&config.push)?;
        // ADR-0156 D4-④: built once, from the process env, so every managed
        // substrate the operator configured is reachable and every one they did
        // not is refused by name (`provider::RegistryAdapterResolver`).
        let resolver = RegistryAdapterResolver::from_process_env();
        tracing::info!(
            wired_t3_providers = ?resolver.wired_provider_ids(),
            "cloud lifecycle adapter resolver ready"
        );
        let mut notifier = Notifier::new(pool, config, Arc::new(resolver));
        if let Some(dispatcher) = dispatcher {
            notifier.activity =
                push_relay::live_activity::LiveActivityRelay::from_env(&dispatcher).map(Arc::new);
            notifier.push = Some(Arc::new(PushDrain::new(
                notifier.pool.clone(),
                notifier.config.push.clone(),
                Arc::new(dispatcher),
            )));
        }
        Ok(notifier)
    }

    /// Build from an existing pool + resolver (conformance tests).
    pub fn new(
        pool: PgPool,
        config: NotifierConfig,
        resolver: Arc<dyn ProviderAdapterResolver>,
    ) -> Notifier {
        Notifier {
            pool,
            config,
            resolver,
            push: None,
            activity: None,
        }
    }

    /// Attach the push drain.
    ///
    /// A builder rather than a `new` parameter so every existing call site keeps
    /// compiling *and* keeps the fail-closed default: a notifier that was never
    /// given a drain does not push.
    pub fn with_push(mut self, drain: Arc<PushDrain>) -> Notifier {
        self.push = Some(drain);
        self
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub fn config(&self) -> &NotifierConfig {
        &self.config
    }

    // -----------------------------------------------------------------------
    // loop 1 — ADR-0140 D4 cloud lifecycle reconciliation
    // -----------------------------------------------------------------------

    /// Claim every due durable intent once and converge it.
    ///
    /// Per-intent failures are counted and logged, never propagated: a provider
    /// that is down, a row another instance took first, or a response that
    /// arrived for a superseded operation are all ordinary outcomes, and the
    /// durable intent carries its own retry.
    pub async fn reconcile_once(&self) -> Result<ReconcileStats, NotifierError> {
        let candidates = due_lifecycle_candidates(
            &self.pool,
            self.config.lifecycle_claim_delay_seconds,
            self.config.claim_batch_size,
        )
        .await?;
        let mut stats = ReconcileStats {
            candidates: candidates.len(),
            ..ReconcileStats::default()
        };

        for candidate in candidates {
            let claimed = match claim_lifecycle_intent(
                &self.pool,
                candidate,
                self.config.lifecycle_claim_delay_seconds,
            )
            .await
            {
                Ok(Some(claimed)) => claimed,
                // Another instance claimed it, or it left the claimable state.
                Ok(None) => continue,
                Err(error) => {
                    tracing::warn!(
                        cloud_host_id = %candidate.cloud_host_id,
                        error = %error,
                        "cloud lifecycle intent claim failed"
                    );
                    stats.deferred += 1;
                    continue;
                }
            };
            stats.claimed += 1;

            let Some(intent) = claimed.actionable() else {
                // Nothing to ask a provider about (no sandbox handle, no durable
                // operation, or no bound host). The row keeps its intent.
                tracing::warn!(
                    cloud_host_id = %claimed.cloud_host_id,
                    state = %claimed.state,
                    "claimed intent is not actionable"
                );
                stats.deferred += 1;
                continue;
            };

            match self.converge(&intent).await {
                Ok(outcome) => match outcome {
                    IntentOutcome::Applied(AppliedConvergence::Confirmed(state)) => {
                        tracing::info!(
                            cloud_host_id = %intent.cloud_host_id,
                            from = intent.phase.as_db_label(),
                            to = state.as_db_label(),
                            "cloud lifecycle intent confirmed"
                        );
                        stats.confirmed += 1;
                    }
                    IntentOutcome::Applied(AppliedConvergence::Reverted(state)) => {
                        tracing::info!(
                            cloud_host_id = %intent.cloud_host_id,
                            from = intent.phase.as_db_label(),
                            to = state.as_db_label(),
                            "cloud lifecycle intent abandoned"
                        );
                        stats.reverted += 1;
                    }
                    IntentOutcome::Applied(AppliedConvergence::Terminated { settled }) => {
                        tracing::warn!(
                            cloud_host_id = %intent.cloud_host_id,
                            host_id = %intent.host_id,
                            settled,
                            "provider instance is gone; session settled as provider_missing"
                        );
                        stats.terminated += 1;
                    }
                    IntentOutcome::Applied(AppliedConvergence::StaleDiscarded) => {
                        tracing::warn!(
                            cloud_host_id = %intent.cloud_host_id,
                            operation_id = %intent.operation_id,
                            version = intent.version,
                            "discarded stale provider response"
                        );
                        stats.discarded += 1;
                    }
                    IntentOutcome::Applied(AppliedConvergence::Skipped) => {
                        stats.retried += 1;
                    }
                    IntentOutcome::WillRetry => {
                        tracing::info!(
                            cloud_host_id = %intent.cloud_host_id,
                            state = intent.phase.as_db_label(),
                            attempts = intent.attempts,
                            "cloud lifecycle intent will retry"
                        );
                        stats.retried += 1;
                    }
                    IntentOutcome::DishonestProvider => {
                        // Leaving the intent claimable is the only move that can
                        // neither silently bill nor silently strand the session;
                        // the contradiction is the operator's to resolve.
                        tracing::error!(
                            cloud_host_id = %intent.cloud_host_id,
                            provider = %intent.instance.provider_id,
                            "provider denied its own missing instance; refusing to settle"
                        );
                        stats.denied += 1;
                    }
                },
                Err(error) => {
                    tracing::warn!(
                        cloud_host_id = %intent.cloud_host_id,
                        state = intent.phase.as_db_label(),
                        error = %error,
                        "cloud lifecycle reconciliation will retry"
                    );
                    stats.deferred += 1;
                }
            }
        }
        Ok(stats)
    }

    /// One intent: call the provider (outside any transaction, keyed by the
    /// durable operation), ask the ADR-0140 D4 table what that means, and apply.
    async fn converge(&self, intent: &ActionableIntent) -> Result<IntentOutcome, NotifierError> {
        let adapter = match self.resolver.adapter_for(&intent.instance.provider_id) {
            Ok(adapter) => adapter,
            Err(error) => {
                tracing::warn!(
                    cloud_host_id = %intent.cloud_host_id,
                    error = %error,
                    "no provider adapter; leaving the durable intent claimable"
                );
                return Ok(IntentOutcome::WillRetry);
            }
        };
        let idempotency_key = intent.idempotency_key();

        let mut probe = CloudInstancePresence::Unknown;
        let convergence = if intent.deadline_exceeded {
            // Past the bound the question is no longer "did our call work" but
            // "what is actually true", and only the provider can answer that.
            probe = adapter
                .probe(&intent.instance)
                .await
                .unwrap_or(CloudInstancePresence::Unknown);
            let convergence = after_deadline(intent.phase, probe);
            tracing::info!(
                cloud_host_id = %intent.cloud_host_id,
                state = intent.phase.as_db_label(),
                probe = presence_label(probe),
                convergence = convergence.as_label(),
                attempts = intent.attempts,
                "cloud lifecycle deadline exceeded"
            );
            convergence
        } else {
            let error = match intent.phase {
                CloudLifecyclePhase::Pausing => adapter
                    .pause(&intent.instance, &idempotency_key)
                    .await
                    .err(),
                CloudLifecyclePhase::Resuming => adapter
                    .resume(&intent.instance, &idempotency_key)
                    .await
                    .err(),
                CloudLifecyclePhase::DestroyPending => adapter
                    .destroy(&intent.instance, &idempotency_key)
                    .await
                    .err(),
            };
            after_provider_call(intent.phase, error.as_ref())
        };

        if convergence == CloudLifecycleConvergence::Terminate && !intent.deadline_exceeded {
            // ADR-0142 D3.1: before terminally settling a paid session, ask the
            // adapter for the fact.
            probe = adapter
                .probe(&intent.instance)
                .await
                .unwrap_or(CloudInstancePresence::Unknown);
        }
        if provider_denies_its_own_absence(convergence, probe) {
            return Ok(IntentOutcome::DishonestProvider);
        }
        if convergence == CloudLifecycleConvergence::Retry {
            return Ok(IntentOutcome::WillRetry);
        }

        let applied = apply_convergence_to_intent(&self.pool, intent, convergence).await?;
        Ok(IntentOutcome::Applied(applied))
    }

    // -----------------------------------------------------------------------
    // loop 2 — ADR-0125 D11 / MOMO-656 tier fallback sweep
    // -----------------------------------------------------------------------

    /// Settle and transition every session whose host is gone.
    pub async fn sweep_once(&self) -> Result<SweepStats, NotifierError> {
        let candidates = stale_session_candidates(
            &self.pool,
            self.config.host_offline_grace_seconds,
            self.config.claim_batch_size,
        )
        .await?;
        let mut stats = SweepStats {
            candidates: candidates.len(),
            ..SweepStats::default()
        };

        for candidate in candidates {
            match converge_stale_session(
                &self.pool,
                &candidate,
                self.config.host_offline_grace_seconds,
            )
            .await
            {
                Ok(outcome) => {
                    if outcome.transitioned {
                        stats.transitioned += 1;
                        tracing::info!(
                            session_id = %candidate.session_id,
                            host_id = %candidate.host_id,
                            terminal = candidate.is_terminal(),
                            settled = outcome.settled,
                            destroy_intended = outcome.destroy_intended,
                            noticed = outcome.noticed,
                            orphan_source = candidate.orphan_source(),
                            grace_seconds = self.config.host_offline_grace_seconds,
                            "orphaned a stale work session"
                        );
                    }
                    if outcome.settled {
                        stats.settled += 1;
                    }
                    if outcome.destroy_intended {
                        // #1197 B2: the instance will actually be reclaimed. On a
                        // substrate that reports a crashed VM as `running`
                        // forever, this — not `settled` — is the number that says
                        // the host stops costing money.
                        stats.destroy_intended += 1;
                    }
                }
                Err(error) => {
                    tracing::error!(
                        session_id = %candidate.session_id,
                        error = %error,
                        "tier fallback session failed"
                    );
                    stats.failed += 1;
                }
            }
        }
        Ok(stats)
    }

    // -----------------------------------------------------------------------
    // loop 3 — #1197 H1 instance lease renewal
    // -----------------------------------------------------------------------

    /// Renew the lease on every instance momo still intends to keep alive.
    ///
    /// The substrate this exists for expires instances at an absolute TTL from
    /// creation that no ordinary traffic resets (D4-② measured five stimuli
    /// moving it zero milliseconds), so a healthy paid session is deleted on the
    /// substrate's clock unless something says otherwise every lease period.
    ///
    /// **Which hosts are skipped is the interesting half.**
    /// [`renewable_lease_candidates`] withholds renewal from exactly the hosts
    /// the tier sweep is orphaning, so a host momo has given up on stops being
    /// paid for. That is the only reclaim path that survives momo itself dying —
    /// and on this substrate it is not a nicety, because a SIGKILLed VM answers
    /// `200 running` forever and never produces the 404 the reconciler's
    /// `provider_missing` verdict waits on.
    ///
    /// Nothing here writes to the database. A renewal is not a lifecycle
    /// transition, and every failure is simply counted: the lease is four
    /// renewal periods long, so any single tick is one of four chances.
    pub async fn renew_leases_once(&self) -> Result<LeaseStats, NotifierError> {
        let batch = self.config.claim_batch_size.max(1);
        let mut stats = LeaseStats::default();
        let mut cursor: Option<uuid::Uuid> = None;

        // **Every candidate, every tick — the batch size paginates, it does not
        // cap.** A renewal writes nothing, so unlike the reconciler's claim or
        // the sweep's transition it cannot advance a queue: acting on a host
        // leaves it exactly where it was in the ordering. Stopping at one batch
        // would mean hosts past it were never renewed at all and were deleted by
        // the substrate one lease later, healthy and mid-session.
        loop {
            let page = renewable_lease_candidates(
                &self.pool,
                self.config.host_offline_grace_seconds,
                batch,
                cursor,
            )
            .await?;
            if page.is_empty() {
                break;
            }
            let short_page = (page.len() as i64) < batch;
            cursor = page.last().map(|candidate| candidate.cloud_host_id);
            stats.candidates += page.len();
            self.renew_page(page, &mut stats).await;
            if short_page {
                break;
            }
        }
        Ok(stats)
    }

    /// One page of [`Self::renew_leases_once`].
    async fn renew_page(&self, page: Vec<momo_t3::LeaseRenewalCandidate>, stats: &mut LeaseStats) {
        for candidate in page {
            let adapter = match self.resolver.adapter_for(&candidate.instance.provider_id) {
                Ok(adapter) => adapter,
                Err(error) => {
                    tracing::warn!(
                        cloud_host_id = %candidate.cloud_host_id,
                        error = %error,
                        "no provider adapter; cannot renew this instance's lease"
                    );
                    stats.failed += 1;
                    continue;
                }
            };
            // ADR-0142 D2: the loop asks whether a lease exists, never whose.
            if !adapter
                .capabilities()
                .supports(CloudProviderOperation::RenewLease)
            {
                stats.no_lease += 1;
                continue;
            }
            match adapter.renew_lease(&candidate.instance).await {
                Ok(()) => stats.renewed += 1,
                Err(CloudProviderError::InstanceMissing) => {
                    // Whatever this lease belonged to is gone. That is a fact for
                    // the reconciler, reached through its own durable intent —
                    // a keepalive does not get to settle a paid session.
                    tracing::info!(
                        cloud_host_id = %candidate.cloud_host_id,
                        state = %candidate.state,
                        "lease renewal found the instance already gone"
                    );
                    stats.missing += 1;
                }
                Err(error) => {
                    tracing::warn!(
                        cloud_host_id = %candidate.cloud_host_id,
                        state = %candidate.state,
                        error = %error,
                        "lease renewal refused; the instance has fewer attempts left before the \
                         substrate reclaims it"
                    );
                    stats.failed += 1;
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // supervision
    // -----------------------------------------------------------------------

    /// Run both loops as independent tokio tasks until `shutdown` resolves.
    ///
    /// Independent on purpose: a provider that is timing out must not stop the
    /// sweep from settling a host that died, and the two have different natural
    /// cadences even when the default gives them the same one.
    pub async fn run(&self, shutdown: impl Future<Output = ()>) {
        tracing::info!(
            reconcile_interval_ms = self.config.reconcile_interval.as_millis() as u64,
            sweep_interval_ms = self.config.sweep_interval.as_millis() as u64,
            lease_renewal_interval_ms = self.config.lease_renewal_interval.as_millis() as u64,
            claim_batch = self.config.claim_batch_size,
            host_offline_grace_seconds = self.config.host_offline_grace_seconds,
            t3_enabled = self.config.t3_enabled,
            "momo notifier starting"
        );

        let reconciler = self.clone();
        let reconcile_task = tokio::spawn(async move {
            if !reconciler.config.t3_enabled {
                // T3 is unreleased and default-off. Do not even enter the
                // reconciler — an empty claim poll every 300 ms is still a poll.
                tracing::info!("t3 disabled; cloud lifecycle reconciler idle");
                return;
            }
            backoff::supervise(
                "cloud lifecycle reconciliation",
                reconciler.config.reconcile_interval,
                || reconciler.reconcile_once(),
            )
            .await;
        });

        let sweeper = self.clone();
        let sweep_task = tokio::spawn(async move {
            backoff::supervise("tier fallback sweep", sweeper.config.sweep_interval, || {
                sweeper.sweep_once()
            })
            .await;
        });

        // ---- loop 3: #1197 H1 instance lease renewal -----------------------
        //
        // Its own task, and T3-only like the reconciler: leases exist only on
        // managed substrates. It must not share the reconciler's task, because a
        // provider call that is timing out inside a *convergence* would then
        // stop every other instance's lease from being renewed — and on this
        // substrate an unrenewed lease is a deleted sandbox, not a delayed one.
        let renewer = self.clone();
        let lease_task = tokio::spawn(async move {
            if !renewer.config.t3_enabled {
                tracing::info!("t3 disabled; instance lease renewal idle");
                return;
            }
            backoff::supervise(
                "instance lease renewal",
                renewer.config.lease_renewal_interval,
                || renewer.renew_leases_once(),
            )
            .await;
        });

        // ---- loop 2b: the approval expiry sweep (goal SRV-T1) --------------
        //
        // Its own task, and NOT folded into the tier sweep above, for the
        // reason that split exists: a T3 provider timing out must not stop an
        // approval deadline from releasing an agent's only concurrency slot.
        // It runs regardless of `t3_enabled` — approvals are not a T3 feature.
        let approvals = self.clone();
        let approval_sweep_task = tokio::spawn(async move {
            backoff::supervise(
                "approval expiry sweep",
                approvals.config.sweep_interval,
                || {
                    approval_sweep::sweep_expired_approvals(
                        &approvals.pool,
                        approvals.config.claim_batch_size,
                    )
                },
            )
            .await;
        });

        // ---- loop 2b': the work-permission expiry sweep (#5594) ---------------
        //
        // Its own task for the reason 2b is: a T3 provider timing out must not stop a
        // permission request's deadline. Runs regardless of `t3_enabled` — a member Mac's
        // permission bridge is not a T3 feature. Two pools (#5614 M2, ADR-0122 D-H4): the
        // cross-tenant read of which workspaces have a lapsed request runs on this notifier
        // pool; every close and every line on an RLS-bound `momo_app` pool. Without that URL
        // the loop is not spawned (the decision route still refuses a lapsed request).
        let work_permission_sweep_task =
            match self.config.work_permission_sweep_database_url.as_deref() {
                None => {
                    tracing::warn!(
                        "work permission expiry sweep disabled: \
                         MOMO_WORK_PERMISSION_SWEEP_DATABASE_URL (or \
                         MOMO_SHARE_RETENTION_DATABASE_URL / MOMO_HUDDLE_SWEEP_DATABASE_URL), the \
                         RLS-bound momo_app connection, is not set; lapsed permission requests \
                         will not be announced"
                    );
                    None
                }
                Some(url) => match momo_db::sqlx::postgres::PgPoolOptions::new()
                    .max_connections(2)
                    .connect_lazy(url)
                {
                    Err(error) => {
                        tracing::error!(
                            error = %error,
                            "work permission expiry sweep disabled: the RLS-bound database URL \
                             does not parse"
                        );
                        None
                    }
                    Ok(write_pool) => {
                        let permissions = self.clone();
                        Some(tokio::spawn(async move {
                            backoff::supervise(
                                "work permission expiry sweep",
                                permissions.config.sweep_interval,
                                || {
                                    work_permission_sweep::sweep_lapsed_work_permissions(
                                        &permissions.pool,
                                        &write_pool,
                                        permissions.config.claim_batch_size,
                                    )
                                },
                            )
                            .await;
                        }))
                    }
                },
            };

        // ---- loop 2c: the control-window lease sweep (#1425) ---------------
        //
        // Its own task for the same reason 2b is: this one settles a *human*
        // boundary (ADR-0004 증보 3), and a T3 provider that is timing out must
        // not leave an agent parked on a window whose holder shut their laptop.
        //
        // It runs regardless of `t3_enabled`, unlike the two T3 loops above, and
        // the asymmetry is deliberate: a control window is only ever opened by a
        // request this server served, so a window in the ledger is evidence that
        // control happened whatever the flag says now — and a flag flipped off
        // between the grant and the lapse must not strand the run the grant
        // parked. With no windows the cross-tenant read matches nothing and the
        // loop costs one indexed poll.
        let windows = self.clone();
        let control_window_sweep_task = tokio::spawn(async move {
            backoff::supervise(
                "control window sweep",
                windows.config.sweep_interval,
                || {
                    control_window_sweep::sweep_lapsed_control_windows(
                        &windows.pool,
                        windows.config.claim_batch_size,
                    )
                },
            )
            .await;
        });

        // ---- loop 2c'': the hosted-run stall sweep (ADR-0200 D1-4, #3744) ---------
        //
        // Its own task for the reason 2b and 2c are: a T3 provider timing out must not
        // leave a hosted agent's ghost run holding its only concurrency slot. Runs
        // regardless of `t3_enabled` — hosted runs are not a T3 feature. With no hosted
        // runs the cross-tenant read matches nothing and the loop costs one poll.
        let stalls = self.clone();
        let run_stall_sweep_task = tokio::spawn(async move {
            backoff::supervise(
                "run stall sweep",
                stalls
                    .config
                    .sweep_interval
                    .max(std::time::Duration::from_secs(30)),
                || {
                    run_stall_sweep::sweep_stalled_runs(
                        &stalls.pool,
                        stalls.config.run_stall,
                        stalls.config.claim_batch_size,
                    )
                },
            )
            .await;
        });

        // ---- loop 2c': shared-session payload retention (#2862, #3377) ---------
        //
        // ADR-0190 D4-b: the S1 extension is deleted 30 days after the session
        // ended. Two pools, like the huddle sweep: the cross-tenant candidate read
        // runs on the notifier pool (SELECT only — the notifier role has no
        // DELETE), every delete on an RLS-bound `momo_app` pool. Without that URL
        // the loop is not spawned: it would fail on every tick (v0.1.16 incident).
        let share_retention_task = match self.config.share_retention_database_url.as_deref() {
            None => {
                tracing::warn!(
                    "share retention disabled: MOMO_SHARE_RETENTION_DATABASE_URL (or \
                     MOMO_HUDDLE_SWEEP_DATABASE_URL), the RLS-bound momo_app connection, is \
                     not set; expired shared-session payloads will not be deleted"
                );
                None
            }
            Some(url) => {
                match momo_db::sqlx::postgres::PgPoolOptions::new()
                    .max_connections(2)
                    .connect_lazy(url)
                {
                    Err(error) => {
                        tracing::error!(
                            error = %error,
                            "share retention disabled: the RLS-bound database URL does not parse"
                        );
                        None
                    }
                    Ok(write_pool) => {
                        let shares = self.clone();
                        if shares.config.tool_message_retention_days == 0 {
                            tracing::info!(
                                "tool message retention sweep disabled (MOMO_TOOL_MESSAGE_RETENTION_DAYS=0)"
                            );
                        }
                        // ADR-0218 §23.4 (#8090): this build's blocked sticker pictures and the operator's.
                        let sticker_blocks = momo_expressions::stickers::Stickers::built_in()
                            .with_blocks(&momo_db::stickers::StickerBlocks::from_env())
                            .blocks()
                            .clone();
                        Some(tokio::spawn(async move {
                            backoff::supervise(
                                "share retention sweep",
                                shares.config.share_retention_interval,
                                || async {
                                    // Two independent retentions on one tick and one
                                    // RLS-bound pool. The inbox sweep (#3681,
                                    // ADR-0199 D4) runs even when the share sweep
                                    // fails, and its failure is reported too.
                                    let shared = share_retention_sweep::sweep_expired_shares(
                                        &shares.pool,
                                        &write_pool,
                                        shares.config.claim_batch_size,
                                    )
                                    .await;
                                    let inbox = inbox_retention_sweep::sweep_read_inbox_items(
                                        &shares.pool,
                                        &write_pool,
                                        shares.config.claim_batch_size,
                                    )
                                    .await;
                                    // #7508 (ADR-0199 증보 3 R5): expired mention renotify
                                    // requests (`retain_until < now()`). Two-pool: column-SELECT
                                    // discovery on notifier pool, RLS-bound DELETE on momo_app.
                                    let mention_renotify = mention_renotify_retention_sweep::sweep_expired_mention_renotify_requests(
                                        &shares.pool,
                                        &write_pool,
                                        shares.config.claim_batch_size,
                                    )
                                    .await;
                                    if let Err(error) = &mention_renotify {
                                        tracing::error!(
                                            error = %error,
                                            "mention renotify retention sweep failed"
                                        );
                                    }
                                    let dev_calls = dev_call_retention_sweep::sweep_expired_calls(
                                        &shares.pool,
                                        &write_pool,
                                        shares.config.claim_batch_size,
                                    )
                                    .await;
                                    if let Err(error) = &dev_calls {
                                        tracing::error!(%error, "developer call retention sweep failed");
                                    }
                                    // ADR-0218 D2: restart-safe draft byte TTL sweep,
                                    // using this tick's existing NOBYPASSRLS pool.
                                    if let Err(error) = momo_expressions::sweep_expired(&shares.pool, &write_pool).await {
                                        tracing::error!(%error, "expression draft reclamation failed");
                                    }
                                    // ADR-0218 §23.4: tell the open apps once when the block list
                                    // changed. The first tick is at start-up, which is also when
                                    // this process reads a changed list.
                                    match momo_expressions::sticker_packs::sync_blocks(
                                        &shares.pool,
                                        &write_pool,
                                        &sticker_blocks,
                                    )
                                    .await
                                    {
                                        Ok(synced) => {
                                            for (workspace, error) in synced.failed {
                                                tracing::error!(%workspace, %error, "sticker block list not applied here; the next tick tries again");
                                            }
                                        }
                                        Err(error) => {
                                            tracing::error!(%error, "sticker block list sweep failed");
                                        }
                                    }
                                    // ADR-0200 D2 (#3744): the run event ledger, 30 days after
                                    // the run finished. Same tick, same RLS-bound pool, and it
                                    // also runs when the others fail.
                                    let ledger = run_event_retention_sweep::sweep_expired_run_events(
                                        &shares.pool,
                                        &write_pool,
                                        shares.config.claim_batch_size,
                                    )
                                    .await;
                                    if let Err(error) = &ledger {
                                        tracing::error!(error = %error, "run event retention sweep failed");
                                    }
                                    // #6711: expired redacted raw JSON webhook payloads. Same
                                    // two-pool shape (column-SELECT discovery on notifier pool,
                                    // RLS-bound DELETE on momo_app write pool). The tick reads the
                                    // stats: any per-workspace failure is an error line with the
                                    // counts, and a tick where every workspace failed is an Err.
                                    let raw_payloads = webhook_payload_retention_sweep::run_webhook_payload_retention_tick(
                                        &shares.pool,
                                        &write_pool,
                                        shares.config.claim_batch_size,
                                    )
                                    .await;
                                    if let Err(error) = &raw_payloads {
                                        tracing::error!(error = %error, "webhook raw payload retention sweep failed");
                                    }
                                    // #7381 (ADR-0196 증보 「배포 날의 자동 싣기」): one-time
                                    // rollout-day admin notice per workspace with agents. Two-pool:
                                    // column-SELECT discovery on notifier pool, RLS-bound writes on
                                    // momo_app write pool (zero BYPASSRLS writes).
                                    let team_memory_rollout =
                                        team_memory_rollout_sweep::sweep_team_memory_rollout_notices(
                                            &shares.pool,
                                            &write_pool,
                                            shares.config.claim_batch_size,
                                        )
                                        .await;
                                    if let Err(error) = &team_memory_rollout {
                                        tracing::error!(
                                            error = %error,
                                            "team memory rollout notification sweep failed"
                                        );
                                    }
                                    // #7414 (ADR-0196 증보 2026-12-14 D29 · ADR-0200): built-in
                                    // agent tool_call / tool_result payload retention (default 30
                                    // days; 0 disables). Two-pool: SELECT discovery on notifier
                                    // pool, RLS-bound UPDATE on momo_app write pool.
                                    let tool_messages = tool_message_retention_sweep::run_tool_message_retention_tick(
                                        &shares.pool,
                                        &write_pool,
                                        shares.config.tool_message_retention_days,
                                        shares.config.tool_message_retention_batch,
                                    )
                                    .await;
                                    if let Err(error) = &tool_messages {
                                        tracing::error!(
                                            error = %error,
                                            "tool message retention sweep failed"
                                        );
                                    }
                                    match (shared, inbox) {
                                        (Err(error), Err(inbox_error)) => {
                                            tracing::error!(error = %inbox_error, "inbox retention sweep failed");
                                            Err(error)
                                        }
                                        (Err(error), Ok(_)) => Err(error),
                                        (Ok(_), Err(error)) => Err(error),
                                        (Ok(_), Ok(_)) => ledger
                                            .and(raw_payloads)
                                            .and(tool_messages)
                                            .and(mention_renotify)
                                            .and(dev_calls)
                                            .map(|_| ()),
                                    }
                                },
                            )
                            .await;
                        }))
                    }
                }
            }
        };

        // ---- loop 2d: the huddle ghost sweep (#2758, ADR-0122 증보 D-H4) ------
        //
        // Its own task: each tick makes one LiveKit call per active huddle, and
        // a LiveKit that is timing out must not delay approvals or windows.
        // Without LiveKit configured there are no huddles to reconcile (the API
        // answers 503 to every huddle route), so the loop is not spawned at all.
        let huddle_sweep_task = match (
            self.config.huddle_sweep.clone(),
            self.config.huddle_sweep_database_url.as_deref(),
        ) {
            (None, _) => {
                tracing::info!("huddle sweep disabled (LiveKit not configured)");
                None
            }
            (Some(_), None) => {
                // Say so loudly: huddles work, but a crashed participant will
                // hold its huddle open until someone sets this.
                tracing::warn!(
                    "huddle sweep disabled: LiveKit is configured but \
                     MOMO_HUDDLE_SWEEP_DATABASE_URL (the RLS-bound momo_app \
                     connection) is not set; ghost participants will not be cleared"
                );
                None
            }
            (Some(config), Some(url)) => {
                match momo_db::sqlx::postgres::PgPoolOptions::new()
                    .max_connections(2)
                    .connect_lazy(url)
                {
                    Err(error) => {
                        tracing::error!(
                            error = %error,
                            "huddle sweep disabled: MOMO_HUDDLE_SWEEP_DATABASE_URL does not parse"
                        );
                        None
                    }
                    Ok(write_pool) => {
                        let read_pool = self.pool.clone();
                        Some(tokio::spawn(async move {
                            let interval = config.interval;
                            let sweeper =
                                tokio::sync::Mutex::new(huddle_sweep::HuddleSweeper::new(config));
                            backoff::supervise("huddle sweep", interval, || async {
                                sweeper
                                    .lock()
                                    .await
                                    .sweep_once(&read_pool, &write_pool)
                                    .await
                            })
                            .await;
                        }))
                    }
                }
            }
        };

        // ---- loop 2e: the avatar Drive reclaim (#3284, ADR-0161 D5) ----------
        //
        // Its own task: each row is a Drive call. Without a Google Drive
        // configuration (and the RLS-bound connection) it is not spawned at all.
        let avatar_reclaim_task = match (
            self.config.avatar_reclaim.clone(),
            self.config.avatar_reclaim_database_url.as_deref(),
        ) {
            (None, _) => {
                tracing::info!(
                    "avatar reclaim disabled (no Google Drive configured for the notifier; \
                     local/stub archives are not reachable from this process)"
                );
                None
            }
            (Some(_), None) => {
                tracing::warn!(
                    "avatar reclaim disabled: MOMO_AVATAR_RECLAIM_DATABASE_URL (or \
                     MOMO_HUDDLE_SWEEP_DATABASE_URL), the RLS-bound momo_app connection, is \
                     not set; replaced and abandoned avatar files will not be reclaimed"
                );
                None
            }
            (Some(config), Some(url)) => {
                match momo_db::sqlx::postgres::PgPoolOptions::new()
                    .max_connections(2)
                    .connect_lazy(url)
                {
                    Err(error) => {
                        tracing::error!(
                            error = %error,
                            "avatar reclaim disabled: the RLS-bound database URL does not parse"
                        );
                        None
                    }
                    Ok(write_pool) => match avatar_reclaim::AvatarReclaimer::from_config(&config) {
                        None => {
                            tracing::error!(
                                "avatar reclaim disabled: the Drive service account is unusable"
                            );
                            None
                        }
                        Some(reclaimer) => {
                            let read_pool = self.pool.clone();
                            let interval = config.interval;
                            Some(tokio::spawn(async move {
                                backoff::supervise("avatar reclaim", interval, || {
                                    reclaimer.sweep_once(&read_pool, &write_pool)
                                })
                                .await;
                            }))
                        }
                    },
                }
            }
        };

        // ---- loop 2f: the attachment Drive reclaim (#4443, ADR-0151 증보 2) ----
        //
        // Its own task: each row is a Drive call. Configured by the same Drive values as
        // the avatar reclaim — a Google Drive and the RLS-bound connection — or it is not
        // spawned at all (on the default `local` backend the bytes belong to the api
        // process's volume, which runs its own sweep). **It ships off**: unless
        // MOMO_ATTACHMENT_RECLAIM is exactly `1` every tick only counts what it would
        // delete and writes one dry-run line; it builds no Drive client and calls no Drive.
        let attachment_reclaim_task = match (
            self.config.attachment_reclaim.clone(),
            self.config.attachment_reclaim_database_url.as_deref(),
        ) {
            (None, _) => {
                tracing::info!(
                    "attachment reclaim not configured here (no Google Drive configured for the \
                     notifier: local/stub archives are not reachable from this process; on the \
                     local backend the api process runs it)"
                );
                None
            }
            (Some(_), None) => {
                tracing::warn!(
                    "attachment reclaim not running: MOMO_ATTACHMENT_RECLAIM_DATABASE_URL (or \
                     MOMO_AVATAR_RECLAIM_DATABASE_URL / MOMO_HUDDLE_SWEEP_DATABASE_URL), the \
                     RLS-bound momo_app connection, is not set; it carries the dry-run count and \
                     every delete, so unbound attachments are neither counted nor reclaimed"
                );
                None
            }
            (Some(config), Some(url)) => {
                match momo_db::sqlx::postgres::PgPoolOptions::new()
                    .max_connections(2)
                    .connect_lazy(url)
                {
                    Err(error) => {
                        tracing::error!(
                            error = %error,
                            "attachment reclaim not running: the RLS-bound database URL does not parse"
                        );
                        None
                    }
                    Ok(write_pool) => {
                        let reclaimer =
                            attachment_reclaim::AttachmentReclaimer::from_config(&config);
                        if reclaimer.deletes() {
                            tracing::info!(
                                batch = config.batch,
                                "attachment reclaim: MOMO_ATTACHMENT_RECLAIM=1, deleting completed \
                                 attachments nothing holds after 30 idle days"
                            );
                        } else {
                            tracing::info!(
                                "attachment reclaim: dry run (MOMO_ATTACHMENT_RECLAIM is not 1); \
                                 nothing is deleted, each tick logs how many files and bytes it would"
                            );
                        }
                        let read_pool = self.pool.clone();
                        let interval = config.interval;
                        Some(tokio::spawn(async move {
                            backoff::supervise("attachment reclaim", interval, || {
                                reclaimer.sweep_once(&read_pool, &write_pool)
                            })
                            .await;
                        }))
                    }
                }
            }
        };

        // ---- loop 4: ADR-0120 push-candidate drain -------------------------
        let (push_task, push_listener) = match self.push.clone() {
            None => {
                // Say so out loud. A disabled drain that logged nothing would be
                // indistinguishable from a drain that is running and delivering.
                tracing::info!(
                    "push drain disabled (set MOMO_PUSH_NOTIFIER_ENABLED=1 to enable);                      push candidates will accumulate unclaimed"
                );
                (None, None)
            }
            Some(drain) => {
                let batch = self.config.claim_batch_size;
                let interval = self.config.push.drain_interval;
                let (wake_tx, mut wake_rx) = tokio::sync::mpsc::channel::<()>(1);
                let listener =
                    tokio::spawn(push_listen_loop(self.config.database_url.clone(), wake_tx));
                let task = tokio::spawn(async move {
                    // At-least-once recovery before the first claim — both push feeds.
                    drain.reclaim_stuck().await;
                    drain.reclaim_stuck_system().await;
                    let mut ticker = tokio::time::interval(interval);
                    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                    let mut backoff = backoff::Backoff::new(interval, backoff::MAX_BACKOFF);
                    loop {
                        tokio::select! {
                            _ = ticker.tick() => {}
                            wake = wake_rx.recv() => {
                                // A closed channel means the listener died; the
                                // ticker alone still drains, just less promptly.
                                if wake.is_none() {
                                    tracing::debug!("push wake channel closed; poll only");
                                }
                            }
                        }
                        // #3377: a drain that fails (revoked grant, database down)
                        // must not be retried every `interval` forever. The second feed
                        // (`push_system`, ADR-0206 D15: the test push) drains on the same
                        // tick and shares the same backoff.
                        let (_, error) = drain.drain_until_error(batch).await;
                        let (_, system_error) = drain.drain_system_until_error(batch).await;
                        match error.or(system_error) {
                            None => backoff.succeeded(),
                            Some(error) => {
                                let delay = backoff.failed();
                                tracing::error!(
                                    error = %error,
                                    consecutive_failures = backoff.consecutive_failures(),
                                    next_attempt_in_ms = delay.as_millis() as u64,
                                    "push drain iteration failed"
                                );
                                tokio::time::sleep(delay.saturating_sub(interval)).await;
                                ticker.reset();
                            }
                        }
                    }
                });
                (Some(task), Some(listener))
            }
        };

        let activity_task =
            live_activity::spawn(self.pool.clone(), &self.config, self.activity.clone());
        let heartbeat_pool = self.pool.clone();
        let heartbeat_push_enabled = self.push.is_some();
        let heartbeat_task = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(momo_db::default_heartbeat_interval());
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                if let Err(error) =
                    beat_notifier_heartbeat(&heartbeat_pool, heartbeat_push_enabled).await
                {
                    tracing::warn!(error = %error, "notifier heartbeat upsert failed");
                }
            }
        });

        shutdown.await;
        heartbeat_task.abort();
        if let Some(task) = activity_task {
            task.abort();
        }
        reconcile_task.abort();
        sweep_task.abort();
        lease_task.abort();
        approval_sweep_task.abort();
        if let Some(task) = work_permission_sweep_task {
            task.abort();
        }
        run_stall_sweep_task.abort();
        control_window_sweep_task.abort();
        if let Some(task) = share_retention_task {
            task.abort();
        }
        if let Some(task) = huddle_sweep_task {
            task.abort();
        }
        if let Some(task) = avatar_reclaim_task {
            task.abort();
        }
        if let Some(task) = attachment_reclaim_task {
            task.abort();
        }
        if let Some(task) = push_task {
            task.abort();
        }
        if let Some(listener) = push_listener {
            listener.abort();
        }
        tracing::info!("momo notifier stopped");
    }

    /// Record one heartbeat row for `notifier` in `public.worker_heartbeat` (ADR-0234 D2 · #6713).
    pub async fn beat_heartbeat_once(
        &self,
    ) -> Result<momo_db::WorkerHeartbeatUpdate, NotifierError> {
        beat_notifier_heartbeat(&self.pool, self.push.is_some()).await
    }
}

async fn beat_notifier_heartbeat(
    pool: &PgPool,
    push_enabled: bool,
) -> Result<momo_db::WorkerHeartbeatUpdate, NotifierError> {
    let update = if push_enabled {
        match momo_outbox::query_push_queue_stats(pool).await {
            Ok(stats) => momo_db::WorkerHeartbeatUpdate::from_queue_stats(
                momo_db::WorkerService::Notifier,
                stats.pending,
                stats.oldest_pending_seconds,
                stats.recent_failures,
                momo_db::DEFAULT_LAG_DEGRADED_SECS,
                momo_db::HeartbeatErrorCode::PushFailed,
            ),
            Err(error) => {
                tracing::warn!(error = %error, "notifier heartbeat stats query failed");
                momo_db::WorkerHeartbeatUpdate::stats_error(momo_db::WorkerService::Notifier)
            }
        }
    } else {
        momo_db::WorkerHeartbeatUpdate {
            service: momo_db::WorkerService::Notifier,
            status: momo_db::HeartbeatStatus::Ok,
            pending_count: 0,
            oldest_pending_seconds: 0,
            recent_failure_count: 0,
            last_error_code: None,
            drain_progress_age_seconds: None,
        }
    };
    momo_db::upsert_worker_heartbeat(pool, &update).await?;
    Ok(update)
}

/// Build the shared relay dispatcher for this configuration, or `None` when it is off.
///
/// The signing posture is resolved here, once, at boot — a missing credential
/// is a startup failure rather than a per-notification surprise.
fn build_push_dispatcher(
    config: &PushConfig,
) -> Result<Option<RelayHttpDispatcher>, NotifierError> {
    let posture = config::resolve_signing_posture(
        config.enabled,
        config.signing_key_path.as_deref(),
        config.allow_unsigned,
    )
    .map_err(|error| NotifierError::PushConfig(error.to_string()))?;

    let seed = match posture {
        SigningPosture::Disabled => return Ok(None),
        SigningPosture::Signed(path) => {
            Some(push_relay::load_signing_seed(&path).map_err(|error| {
                // The path may be operator-supplied; the *key bytes* never
                // appear in this message.
                NotifierError::PushConfig(error.to_string())
            })?)
        }
        SigningPosture::UnsignedByOptIn => {
            tracing::warn!(
                "push dispatches will be sent UNSIGNED by explicit opt-in                  (MOMO_PUSH_RELAY_ALLOW_UNSIGNED=1); only a local mock relay accepts these"
            );
            None
        }
    };

    let dispatcher = RelayHttpDispatcher::new(&config.relay_url, &config.server_id, seed)
        .map_err(|error| NotifierError::PushConfig(error.to_string()))?;
    Ok(Some(dispatcher))
}

/// Does an `outbox` NOTIFY payload (the new row's kind) concern the push drains? Both feeds do:
/// `push_candidate` (a message push) and `push_system` (ADR-0206 D15: the test push — without this
/// it would wait for the poll tick instead of arriving in the second the person pressed the button).
fn wakes_push_drain(kind: &str) -> bool {
    matches!(kind, "push_candidate" | "push_system")
}

/// Hold a dedicated `LISTEN outbox` connection and nudge the push drain.
///
/// A dropped connection degrades to poll-only (Swift parity): latency suffers,
/// delivery does not.
async fn push_listen_loop(database_url: String, wake: tokio::sync::mpsc::Sender<()>) {
    loop {
        match PgListener::connect(&database_url).await {
            Ok(mut listener) => match listener.listen(NOTIFY_CHANNEL).await {
                Ok(()) => loop {
                    match listener.recv().await {
                        Ok(notification) => {
                            // The outbox trigger publishes the row's kind; only the
                            // two push feeds concern this loop.
                            if wakes_push_drain(notification.payload()) {
                                let _ = wake.try_send(());
                            }
                        }
                        Err(error) => {
                            tracing::warn!(error = %error, "push LISTEN connection lost; poll fallback");
                            break;
                        }
                    }
                },
                Err(error) => {
                    tracing::warn!(error = %error, "push LISTEN registration failed; poll fallback");
                }
            },
            Err(error) => {
                tracing::warn!(error = %error, "push LISTEN connect failed; poll fallback");
            }
        }
        if wake.is_closed() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }
}

/// What happened to one claimed intent before/at the apply step.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IntentOutcome {
    Applied(AppliedConvergence),
    /// Nothing was written; the claim already scheduled the next attempt.
    WillRetry,
    /// ADR-0142 D3.1 refusal.
    DishonestProvider,
}

fn presence_label(presence: CloudInstancePresence) -> &'static str {
    match presence {
        CloudInstancePresence::Present => "present",
        CloudInstancePresence::Absent => "absent",
        CloudInstancePresence::Unknown => "unknown",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ADR-0206 D15: the LISTEN wake covers both push feeds and no other kind. A `push_system`
    /// that did not wake the drain would sit until the poll tick; waking on every kind would make
    /// each broadcast and agent job wake a drain that has nothing to claim.
    #[test]
    fn the_listen_wake_covers_both_push_feeds_and_nothing_else() {
        assert!(wakes_push_drain("push_candidate"));
        assert!(wakes_push_drain("push_system"));
        for other in [
            "broadcast",
            "agent_job",
            "webhook_delivery",
            "",
            "push_candidates",
        ] {
            assert!(
                !wakes_push_drain(other),
                "{other:?} must not wake the push drain"
            );
        }
    }

    #[test]
    fn presence_labels_are_the_three_values() {
        assert_eq!(presence_label(CloudInstancePresence::Present), "present");
        assert_eq!(presence_label(CloudInstancePresence::Absent), "absent");
        assert_eq!(presence_label(CloudInstancePresence::Unknown), "unknown");
    }
}
