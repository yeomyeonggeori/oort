//! `momo-webhook-sender` — the outbox → subscriber drain loop (#1222 / T13).
//!
//! Semantic parity with the webhook half of Swift
//! `relay/OutboxRelay/.../RelayService.swift` (`processWebhook` and its three
//! settlements), one iteration being:
//!
//! 1. **claim** — `momo_outbox::claim_webhook_delivery_batch` selects pending
//!    `kind='webhook_delivery'` rows `FOR UPDATE SKIP LOCKED` and flips them to
//!    `processing` in the same statement. Loss-free, and two senders can never
//!    grab the same row.
//! 2. **resolve & double-check** — read the subscription (deleted or disabled ⇒
//!    settled `done` without sending), cross-check workspace & event scope, and
//!    re-verify eligibility in Postgres (`momo_webhook::is_delivery_eligible`,
//!    #6690). If the channel became private/archived or the message
//!    gained a connector marker / was deleted while queued, settle `done` and
//!    send nothing.
//! 3. **send** — SSRF-guarded, address-pinned POST with an HMAC signature
//!    (`delivery.rs`).
//! 4. **audit** — `record_event_subscription_delivery` (#1204), *outside* the
//!    settlement transaction. See below.
//! 5. **settle** — success ⇒ `done` + the subscription's failure ledger reset;
//!    5xx ⇒ count the failure, auto-disable at the threshold, retry or fail;
//!    transient ⇒ backoff retry; permanent ⇒ `failed`.
//!
//! Wakeups are `LISTEN outbox` with a poll ticker fallback, so a missed NOTIFY
//! costs latency, never delivery.
//!
//! ## Why the audit is outside the settlement transaction
//!
//! The settlement says what the *queue* should do next. The audit says what
//! already happened on the *wire* — and by the time either runs, the bytes are
//! gone. If they shared a transaction, a queue-side conflict rolling back would
//! erase the record of an egress that really occurred, which is the exact
//! inversion of the atomicity argument that puts a pre-commit audit inside its
//! action's transaction. A failure to write it is loud and never blocks
//! settlement: the payload has already left, and retrying the *send* to fix an
//! audit gap would be strictly worse than the gap.
//!
//! ## Scope guards this crate keeps
//!
//! * **`webhook_delivery` only.** `broadcast` / `push_candidate` / `agent_job`
//!   rows belong to their own consumers and are never claimed here.
//! * **No SQL of its own.** Outbox statements come from `momo-outbox`,
//!   `event_subscription` statements from `momo-webhook`.
//! * **It is not the relay, and that is the point.** The relay is the
//!   workspace's only Centrifugo writer; giving it the ability to POST an
//!   operator-supplied URL would make invariant #2 unprovable from its
//!   dependency graph.

pub mod agent_events;
pub mod config;
pub mod delivery;
pub mod doorbell;
pub mod format;
pub mod pacer;

use std::future::Future;
use std::time::Duration;

use momo_db::sqlx::postgres::PgListener;
use momo_db::PgPool;
use momo_outbox::{
    backoff_seconds, claim_webhook_delivery_batch, clamp_webhook_lease_seconds,
    defer_for_rate_limit_in_tx, mark_done_in_tx, mark_failed_in_tx,
    reclaim_stuck_webhook_deliveries, requeue_in_tx, ClaimedWebhookDelivery,
    MAX_WEBHOOK_LEASE_SECONDS, NOTIFY_CHANNEL,
};
use momo_webhook::{
    DeliveryEventScope, DeliveryScopeRejection, DeliveryTarget, GoneDisableOutcome,
    RegisteredFailure, SubscriptionFormat,
};
use serde::Deserialize;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use uuid::Uuid;

pub use config::SenderConfig;
pub use delivery::{
    classify_adapter_response, DeliveryResult, DoorbellTransport, RateLimitHint,
    SafeWebhookTransport, WebhookTransport,
};
pub use doorbell::{DoorbellDrainStats, DoorbellWorker};
pub use format::{format_delivery_body, FormatError, FormattedDelivery};
pub use pacer::{PaceDecision, SubscriptionPacer};

/// The `momo.webhook_delivery.v1` envelope migration 033 enqueues.
///
/// `event` is kept as a raw `Value` and re-serialized **verbatim** as the request
/// body: the subscriber's signature is computed over those exact bytes, and a
/// round-trip through a typed struct would silently reorder or drop a field that
/// a future migration adds.
#[derive(Debug, Deserialize)]
struct WebhookDeliveryPayload {
    schema: String,
    subscription_id: Uuid,
    event: serde_json::Value,
}

#[derive(Debug, thiserror::Error)]
pub enum SenderError {
    #[error("database error: {0}")]
    Db(#[from] momo_db::sqlx::Error),
}

/// What one drain iteration did — the unit the conformance tests assert on.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DrainStats {
    pub claimed: usize,
    pub delivered: usize,
    pub requeued: usize,
    pub failed: usize,
    /// Settled `done` without sending: the subscription was gone/off, or the
    /// channel/message is no longer eligible for workspace outbound delivery.
    pub skipped: usize,
}

pub struct WebhookSender<T: WebhookTransport> {
    pool: PgPool,
    transport: T,
    config: SenderConfig,
    pacer: SubscriptionPacer,
}

impl WebhookSender<SafeWebhookTransport> {
    /// Build a sender with its own pool and the real transport. The connection
    /// string must be a BYPASSRLS role: the drain crosses every tenant, which is
    /// exactly why it is a separate credential from the API's `momo_app`.
    pub async fn connect(config: SenderConfig) -> Result<Self, SenderError> {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .max_connections(config.max_connections)
            .connect(&config.database_url)
            .await?;
        let transport =
            SafeWebhookTransport::new(config.allow_development_http, config.request_timeout);
        let pacer =
            SubscriptionPacer::new(config.adapter_min_interval, config.adapter_max_inline_wait);
        Ok(WebhookSender {
            pool,
            transport,
            config,
            pacer,
        })
    }
}

impl<T: WebhookTransport> WebhookSender<T> {
    /// Build from an existing pool + transport (conformance tests).
    pub fn new(pool: PgPool, transport: T, config: SenderConfig) -> Self {
        let pacer =
            SubscriptionPacer::new(config.adapter_min_interval, config.adapter_max_inline_wait);
        WebhookSender {
            pool,
            transport,
            config,
            pacer,
        }
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    fn bounded_lease_seconds(&self) -> i64 {
        let secs = self
            .config
            .processing_timeout
            .as_secs()
            .min(MAX_WEBHOOK_LEASE_SECONDS as u64) as i64;
        clamp_webhook_lease_seconds(secs)
    }

    /// Return `webhook_delivery` rows left `processing` past `processing_timeout`
    /// back to `pending` so they are claimed again (#6691).
    ///
    /// Follows `momo-notifier`'s `PushDrain::reclaim_stuck` pattern, bounded by
    /// the lease expiry so an actively delivering sender's row is never taken
    /// concurrently.
    pub async fn reclaim_stuck(&self) -> u64 {
        let stale_after = self.bounded_lease_seconds();
        match reclaim_stuck_webhook_deliveries(&self.pool, stale_after).await {
            Ok(0) => 0,
            Ok(count) => {
                tracing::info!(
                    count,
                    stale_after_secs = stale_after,
                    "reclaimed stuck webhook deliveries"
                );
                count
            }
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    "webhook delivery reclaim sweep failed; stuck rows wait for the next sweep"
                );
                0
            }
        }
    }

    /// Claim one batch and settle every row in it.
    pub async fn drain_once(&self) -> Result<DrainStats, SenderError> {
        let lease_seconds = self.bounded_lease_seconds();
        let claimed =
            claim_webhook_delivery_batch(&self.pool, self.config.claim_batch_size, lease_seconds)
                .await?;
        let mut stats = DrainStats {
            claimed: claimed.len(),
            ..DrainStats::default()
        };
        for row in claimed {
            match self.process(row).await {
                Settlement::Delivered => stats.delivered += 1,
                Settlement::Requeued => stats.requeued += 1,
                Settlement::Failed => stats.failed += 1,
                Settlement::Skipped => stats.skipped += 1,
            }
        }
        Ok(stats)
    }

    /// Drain until a claim comes back short of a full batch. Errors are logged,
    /// not propagated: the next tick retries.
    pub async fn drain_to_empty(&self) -> DrainStats {
        let mut total = DrainStats::default();
        loop {
            match self.drain_once().await {
                Ok(stats) => {
                    total.claimed += stats.claimed;
                    total.delivered += stats.delivered;
                    total.requeued += stats.requeued;
                    total.failed += stats.failed;
                    total.skipped += stats.skipped;
                    if (stats.claimed as i64) < self.config.claim_batch_size {
                        return total;
                    }
                }
                Err(error) => {
                    tracing::error!(error = %error, "webhook sender drain iteration failed");
                    return total;
                }
            }
        }
    }

    async fn process(&self, row: ClaimedWebhookDelivery) -> Settlement {
        let payload: WebhookDeliveryPayload = match serde_json::from_str(&row.payload) {
            Ok(payload) => payload,
            Err(error) => {
                tracing::error!(outbox_id = row.id, error = %error, "webhook payload decode failed");
                self.settle_alone(
                    row.id,
                    row.lease_owner,
                    Terminal::Failed(format!("webhook payload decode: {error}")),
                )
                .await;
                return Settlement::Failed;
            }
        };
        if payload.schema != "momo.webhook_delivery.v1" {
            self.settle_alone(
                row.id,
                row.lease_owner,
                Terminal::Failed("unsupported webhook schema".to_string()),
            )
            .await;
            return Settlement::Failed;
        }

        let target = match self.load_target(payload.subscription_id).await {
            Ok(Some(target)) => target,
            // Deleted between enqueue and drain. Settled, not sent, not an error.
            Ok(None) => {
                self.settle_alone(
                    row.id,
                    row.lease_owner,
                    Terminal::Done("subscription missing".to_string()),
                )
                .await;
                return Settlement::Skipped;
            }
            Err(error) => {
                tracing::error!(outbox_id = row.id, error = %error, "subscription lookup failed");
                self.settle_alone(
                    row.id,
                    row.lease_owner,
                    Terminal::Requeue("subscription lookup failed".to_string()),
                )
                .await;
                return Settlement::Requeued;
            }
        };
        // Tenant boundary defense-in-depth: an outbox row must belong to the
        // same workspace as the subscription row before anything else (scope
        // checks, opening sealed URLs, sending).
        if target.workspace_id != row.workspace_id {
            tracing::warn!(
                outbox_id = row.id,
                subscription_id = %target.id,
                "webhook delivery rejected: subscription workspace mismatch"
            );
            self.settle_alone(
                row.id,
                row.lease_owner,
                Terminal::Failed("subscription workspace mismatch".to_string()),
            )
            .await;
            return Settlement::Failed;
        }
        // An admin turned it off after this row was enqueued. The decision wins.
        if !target.enabled {
            self.settle_alone(
                row.id,
                row.lease_owner,
                Terminal::Done("subscription disabled".to_string()),
            )
            .await;
            return Settlement::Skipped;
        }
        if target.format.seals_url() && !self.config.adapters_enabled {
            self.settle_alone(
                row.id,
                row.lease_owner,
                Terminal::Done("outbound adapters disabled".to_string()),
            )
            .await;
            return Settlement::Skipped;
        }

        // #6690 send-time double-check (1/2): extract and cross-check event scope
        // coordinates against the outbox row before touching the network.
        let scope =
            match momo_webhook::extract_delivery_event_scope(&payload.event, row.workspace_id) {
                Ok(scope) => scope,
                Err(DeliveryScopeRejection::ConnectorMarkedPayload) => {
                    self.settle_alone(
                        row.id,
                        row.lease_owner,
                        Terminal::Done("event not eligible for workspace subscription".to_string()),
                    )
                    .await;
                    return Settlement::Skipped;
                }
                Err(DeliveryScopeRejection::InvalidScope(reason)) => {
                    tracing::warn!(
                        outbox_id = row.id,
                        subscription_id = %target.id,
                        reason,
                        "webhook delivery rejected: invalid event scope"
                    );
                    self.settle_alone(
                        row.id,
                        row.lease_owner,
                        Terminal::Failed(format!("invalid event scope: {reason}")),
                    )
                    .await;
                    return Settlement::Failed;
                }
            };

        // #6690 send-time double-check (2/2): re-query Postgres through the single
        // canonical predicate so a channel that turned private/archived
        // or a message that became connector-marked/deleted while queued is never sent.
        match self.check_delivery_eligibility(&scope).await {
            Ok(true) => {}
            Ok(false) => {
                self.settle_alone(
                    row.id,
                    row.lease_owner,
                    Terminal::Done("event not eligible for workspace subscription".to_string()),
                )
                .await;
                return Settlement::Skipped;
            }
            Err(error) => {
                tracing::error!(
                    outbox_id = row.id,
                    subscription_id = %target.id,
                    error = %error,
                    "webhook eligibility check failed"
                );
                if row.attempts >= self.config.max_attempts {
                    self.settle_alone(
                        row.id,
                        row.lease_owner,
                        Terminal::Failed("max attempts: eligibility check failed".to_string()),
                    )
                    .await;
                    return Settlement::Failed;
                }
                self.settle_alone(
                    row.id,
                    row.lease_owner,
                    Terminal::Requeue("eligibility check failed".to_string()),
                )
                .await;
                return Settlement::Requeued;
            }
        }

        let event_kind = scope.event_kind.as_str().to_string();
        let event_id = Some(scope.event_id);

        // Resolve the destination URL and validate format + host/path before
        // any formatting or pacing. Plaintext sealed URLs are never logged.
        let url = match target.format {
            SubscriptionFormat::Oort => {
                let Some(raw_url) = target.url.as_deref() else {
                    self.settle_alone(
                        row.id,
                        row.lease_owner,
                        Terminal::Failed("oort subscription missing destination URL".to_string()),
                    )
                    .await;
                    return Settlement::Failed;
                };
                // SHAPE only. The address policy belongs immediately before the
                // socket (`SafeWebhookTransport::checked_address`), because a name
                // that resolved publicly when the admin saved it can resolve to
                // 169.254.169.254 by the time this row drains — a check here would
                // be the wrong one, run at the wrong moment, in a second place.
                // What this parse buys is the host for the audit line and a
                // permanent failure for a stored string that can never be a
                // request at all.
                match momo_webhook::parse_outbound_url(raw_url, self.config.allow_development_http)
                {
                    Ok(url) => url,
                    Err(_) => {
                        self.settle_alone(
                            row.id,
                            row.lease_owner,
                            Terminal::Failed(
                                "stored destination is not a permitted URL".to_string(),
                            ),
                        )
                        .await;
                        return Settlement::Failed;
                    }
                }
            }
            SubscriptionFormat::Slack | SubscriptionFormat::Discord => {
                let Some(sealed) = target.url_sealed.as_deref() else {
                    self.settle_alone(
                        row.id,
                        row.lease_owner,
                        Terminal::Failed("sealed destination missing".to_string()),
                    )
                    .await;
                    return Settlement::Failed;
                };
                let opened = match momo_webhook::open_subscription_url(
                    sealed,
                    &self.config.signing_master_key,
                    row.workspace_id,
                    target.format,
                ) {
                    Ok(opened) => opened,
                    Err(_) => {
                        tracing::error!(
                            outbox_id = row.id,
                            subscription_id = %target.id,
                            format = target.format.as_str(),
                            destination = target.url_masked.as_deref().unwrap_or("masked"),
                            "failed to open sealed webhook destination"
                        );
                        self.settle_alone(
                            row.id,
                            row.lease_owner,
                            Terminal::Failed("sealed destination could not be opened".to_string()),
                        )
                        .await;
                        return Settlement::Failed;
                    }
                };
                // Delivery-time format/host/path re-validation (always strict HTTPS).
                match momo_webhook::validated_url_for_format(&opened, target.format, false) {
                    Ok(url) => url,
                    Err(_) => {
                        tracing::warn!(
                            outbox_id = row.id,
                            subscription_id = %target.id,
                            format = target.format.as_str(),
                            destination = target.url_masked.as_deref().unwrap_or("masked"),
                            "opened sealed destination failed host/path validation"
                        );
                        self.settle_alone(
                            row.id,
                            row.lease_owner,
                            Terminal::Failed(
                                "stored destination is not a permitted URL".to_string(),
                            ),
                        )
                        .await;
                        return Settlement::Failed;
                    }
                }
            }
        };

        let formatted = match format_delivery_body(target.format, &payload.event) {
            Ok(formatted) => formatted,
            Err(error) => {
                self.settle_alone(
                    row.id,
                    row.lease_owner,
                    Terminal::Failed(format!("webhook event encode: {error}")),
                )
                .await;
                return Settlement::Failed;
            }
        };

        // Per-subscription pacing (1 msg/sec baseline for Slack/Discord plus
        // dynamic 429 / Discord X-RateLimit-* cooldowns).
        match self
            .pacer
            .plan(target.id, Instant::now(), target.format.seals_url())
        {
            PaceDecision::Proceed => {}
            PaceDecision::WaitInline(wait) => {
                tokio::time::sleep(wait).await;
            }
            PaceDecision::Defer { delay_seconds } => {
                if self
                    .settle_alone(
                        row.id,
                        row.lease_owner,
                        Terminal::DeferRateLimit {
                            seconds: delay_seconds,
                            reason: format!("rate-limit pacing ({delay_seconds}s)"),
                        },
                    )
                    .await
                {
                    return Settlement::Requeued;
                }
                return Settlement::Skipped;
            }
        }

        let result = match target.format {
            SubscriptionFormat::Oort => {
                let Some(secret_ref) = target.secret_ref.as_deref() else {
                    self.settle_alone(
                        row.id,
                        row.lease_owner,
                        Terminal::Failed("oort subscription missing signing reference".to_string()),
                    )
                    .await;
                    return Settlement::Failed;
                };
                let secret =
                    momo_webhook::outbound_secret(&self.config.signing_master_key, secret_ref);
                let body = &formatted.body;
                self.transport
                    .deliver(&url, &row.id.to_string(), &event_kind, &secret, body)
                    .await
            }
            SubscriptionFormat::Slack | SubscriptionFormat::Discord => {
                self.transport
                    .deliver_adapter(target.format, &url, &formatted.body)
                    .await
            }
        };

        if let Some(delay) = result.rate_limit_delay() {
            self.pacer.observe_delay(target.id, Instant::now(), delay);
        }

        // #1204 — record that the payload left, before deciding what the queue
        // does next. The mention/approval projections carry the message BODY to
        // an external host; without this line that egress leaves no trace in the
        // workspace at all. The ledger takes no body by construction (063).
        if let Some(status) = result.delivered_status() {
            self.record_audit(&row, &target, &url.host, &event_kind, event_id, status)
                .await;
        }

        match result {
            DeliveryResult::Ok(_) | DeliveryResult::OkWithRateLimit { .. } => {
                if self
                    .settle_success(row.id, row.lease_owner, target.id)
                    .await
                {
                    Settlement::Delivered
                } else {
                    Settlement::Skipped
                }
            }
            DeliveryResult::ServerFailure(status) => {
                self.settle_server_failure(&row, &target, status).await
            }
            DeliveryResult::RateLimited {
                retry_after_seconds,
                reason,
                ..
            } => {
                let seconds = retry_after_seconds
                    .unwrap_or_else(|| backoff_seconds(row.attempts))
                    .clamp(1, delivery::MAX_RETRY_AFTER_SECONDS);
                // Always record the 429 cooldown in the pacer (even when
                // Retry-After was absent and we fell back to backoff) so
                // subsequent queued rows for the same subscription wait too.
                self.pacer.observe_delay(
                    target.id,
                    Instant::now(),
                    std::time::Duration::from_secs(seconds as u64),
                );
                if row.attempts >= self.config.max_attempts {
                    if self
                        .settle_alone(
                            row.id,
                            row.lease_owner,
                            Terminal::Failed(format!("max attempts: {reason}")),
                        )
                        .await
                    {
                        return Settlement::Failed;
                    }
                    return Settlement::Skipped;
                }
                tracing::info!(
                    outbox_id = row.id,
                    subscription_id = %target.id,
                    format = target.format.as_str(),
                    destination = target.url_masked.as_deref().unwrap_or(url.host.as_str()),
                    retry_after_seconds = seconds,
                    "webhook delivery rate limited; requeuing without counting failure"
                );
                if self
                    .settle_alone(
                        row.id,
                        row.lease_owner,
                        Terminal::Backoff { seconds, reason },
                    )
                    .await
                {
                    Settlement::Requeued
                } else {
                    Settlement::Skipped
                }
            }
            DeliveryResult::EndpointGone {
                status,
                provider_code,
                reason,
            } => {
                tracing::warn!(
                    outbox_id = row.id,
                    subscription_id = %target.id,
                    format = target.format.as_str(),
                    destination = target.url_masked.as_deref().unwrap_or(url.host.as_str()),
                    http_status = status,
                    provider_code = provider_code.unwrap_or("none"),
                    "webhook endpoint gone; disabling subscription"
                );
                self.settle_endpoint_gone(&row, &target, status, provider_code, &reason)
                    .await
            }
            DeliveryResult::Transient { reason, .. } => {
                if row.attempts >= self.config.max_attempts {
                    if self
                        .settle_alone(
                            row.id,
                            row.lease_owner,
                            Terminal::Failed(format!("max attempts: {reason}")),
                        )
                        .await
                    {
                        Settlement::Failed
                    } else {
                        Settlement::Skipped
                    }
                } else if self
                    .settle_alone(
                        row.id,
                        row.lease_owner,
                        Terminal::Backoff {
                            seconds: backoff_seconds(row.attempts),
                            reason,
                        },
                    )
                    .await
                {
                    Settlement::Requeued
                } else {
                    Settlement::Skipped
                }
            }
            DeliveryResult::Permanent { reason, .. } => {
                if self
                    .settle_alone(row.id, row.lease_owner, Terminal::Failed(reason))
                    .await
                {
                    Settlement::Failed
                } else {
                    Settlement::Skipped
                }
            }
        }
    }

    async fn load_target(
        &self,
        subscription_id: Uuid,
    ) -> Result<Option<DeliveryTarget>, momo_db::DbError> {
        let mut conn = self.pool.acquire().await.map_err(momo_db::DbError::from)?;
        momo_webhook::load_delivery_target(&mut conn, subscription_id).await
    }

    async fn check_delivery_eligibility(
        &self,
        scope: &DeliveryEventScope,
    ) -> Result<bool, momo_db::DbError> {
        let mut conn = self.pool.acquire().await.map_err(momo_db::DbError::from)?;
        momo_webhook::is_delivery_eligible(&mut conn, scope).await
    }

    async fn record_audit(
        &self,
        row: &ClaimedWebhookDelivery,
        target: &DeliveryTarget,
        host: &str,
        event_kind: &str,
        event_id: Option<Uuid>,
        status: u16,
    ) {
        let write = async {
            let mut conn = self.pool.acquire().await.map_err(momo_db::DbError::from)?;
            momo_webhook::record_delivery_audit(
                &mut conn,
                target.workspace_id,
                target.id,
                event_kind,
                event_id,
                host,
                row.id,
                row.attempts,
                i32::from(status),
            )
            .await
        };
        if let Err(error) = write.await {
            // Loud, and never blocking: the payload is already gone.
            tracing::error!(
                outbox_id = row.id,
                subscription_id = %target.id,
                error = %error,
                "webhook delivery audit write failed"
            );
        }
    }

    /// Success: the outbox row and the subscription's failure ledger move
    /// together, so "delivered" and "healthy again" are one fact.
    async fn settle_success(
        &self,
        outbox_id: i64,
        lease_owner: Uuid,
        subscription_id: Uuid,
    ) -> bool {
        let result: Result<bool, momo_db::DbError> = async {
            let mut tx = self.pool.begin().await.map_err(momo_db::DbError::from)?;
            momo_webhook::reset_delivery_failures(&mut tx, subscription_id).await?;
            let settled = mark_done_in_tx(&mut tx, outbox_id, lease_owner, None).await?;
            if !settled {
                let _ = tx.rollback().await;
                tracing::warn!(
                    outbox_id,
                    subscription_id = %subscription_id,
                    "webhook success settlement skipped: lease already reclaimed"
                );
                return Ok(false);
            }
            tx.commit().await.map_err(momo_db::DbError::from)?;
            Ok(true)
        }
        .await;
        match result {
            Ok(settled) => settled,
            Err(error) => {
                // At-least-once: a lost settlement means a re-send, which is the
                // documented delivery contract (the subscriber de-duplicates on
                // `X-Momo-Delivery`).
                tracing::error!(outbox_id, error = %error, "webhook success settlement failed");
                false
            }
        }
    }

    /// A destination-side 5xx. One transaction: count the failure (possibly
    /// disabling the subscription and writing the audit line that says so) and
    /// settle the queue row accordingly.
    async fn settle_server_failure(
        &self,
        row: &ClaimedWebhookDelivery,
        target: &DeliveryTarget,
        status: u16,
    ) -> Settlement {
        let attempts = row.attempts;
        let max_attempts = self.config.max_attempts;
        let disable_after = self.config.disable_after_server_failures;
        let outbox_id = row.id;
        let lease_owner = row.lease_owner;
        let subscription_id = target.id;

        let outcome: Result<Settlement, momo_db::DbError> = async {
            let mut tx = self.pool.begin().await.map_err(momo_db::DbError::from)?;
            let registered = momo_webhook::register_delivery_failure(
                &mut tx,
                subscription_id,
                i32::from(status),
                outbox_id,
                disable_after,
            )
            .await?;
            let (settled, settlement) = match registered {
                RegisteredFailure::Missing => (
                    mark_done_in_tx(
                        &mut tx,
                        outbox_id,
                        lease_owner,
                        Some("subscription missing"),
                    )
                    .await?,
                    Settlement::Skipped,
                ),
                RegisteredFailure::Disabled => (
                    mark_done_in_tx(
                        &mut tx,
                        outbox_id,
                        lease_owner,
                        Some("subscription disabled"),
                    )
                    .await?,
                    Settlement::Skipped,
                ),
                RegisteredFailure::AutoDisabled { .. } => (
                    mark_failed_in_tx(
                        &mut tx,
                        outbox_id,
                        lease_owner,
                        &format!("webhook auto-disabled after HTTP {status}"),
                    )
                    .await?,
                    Settlement::Failed,
                ),
                RegisteredFailure::Counted { .. } => {
                    if attempts >= max_attempts {
                        (
                            mark_failed_in_tx(
                                &mut tx,
                                outbox_id,
                                lease_owner,
                                &format!("max attempts: HTTP {status}"),
                            )
                            .await?,
                            Settlement::Failed,
                        )
                    } else {
                        (
                            requeue_in_tx(
                                &mut tx,
                                outbox_id,
                                lease_owner,
                                backoff_seconds(attempts),
                                &format!("HTTP {status}"),
                            )
                            .await?,
                            Settlement::Requeued,
                        )
                    }
                }
            };
            if !settled {
                let _ = tx.rollback().await;
                tracing::warn!(
                    outbox_id,
                    subscription_id = %subscription_id,
                    "webhook 5xx settlement skipped: lease already reclaimed"
                );
                return Ok(Settlement::Skipped);
            }
            tx.commit().await.map_err(momo_db::DbError::from)?;
            Ok(settlement)
        }
        .await;

        match outcome {
            Ok(settlement) => settlement,
            Err(error) => {
                tracing::error!(outbox_id, error = %error, "webhook 5xx settlement failed");
                Settlement::Requeued
            }
        }
    }

    /// Endpoint gone (Slack `404`/`410`/`no_service` family, Discord `404`).
    /// Atomically disables the subscription with `destination_gone` + audit row
    /// and settles the outbox row as `failed` without retrying.
    async fn settle_endpoint_gone(
        &self,
        row: &ClaimedWebhookDelivery,
        target: &DeliveryTarget,
        status: u16,
        provider_code: Option<&'static str>,
        reason: &str,
    ) -> Settlement {
        let outbox_id = row.id;
        let lease_owner = row.lease_owner;
        let subscription_id = target.id;
        let outcome: Result<Settlement, momo_db::DbError> = async {
            let mut tx = self.pool.begin().await.map_err(momo_db::DbError::from)?;
            let disabled = momo_webhook::disable_subscription_for_gone_endpoint(
                &mut tx,
                subscription_id,
                i32::from(status),
                provider_code,
                outbox_id,
            )
            .await?;
            let (settled, settlement) = match disabled {
                GoneDisableOutcome::Missing => (
                    mark_done_in_tx(
                        &mut tx,
                        outbox_id,
                        lease_owner,
                        Some("subscription missing"),
                    )
                    .await?,
                    Settlement::Skipped,
                ),
                GoneDisableOutcome::AlreadyDisabled => (
                    mark_done_in_tx(
                        &mut tx,
                        outbox_id,
                        lease_owner,
                        Some("subscription disabled"),
                    )
                    .await?,
                    Settlement::Skipped,
                ),
                GoneDisableOutcome::Disabled => (
                    mark_failed_in_tx(&mut tx, outbox_id, lease_owner, reason).await?,
                    Settlement::Failed,
                ),
            };
            if !settled {
                // Another sender reclaimed this row: roll back the disable and
                // its audit line too, so only the lease holder decides.
                let _ = tx.rollback().await;
                tracing::warn!(
                    outbox_id,
                    subscription_id = %subscription_id,
                    "webhook endpoint-gone settlement skipped: lease already reclaimed"
                );
                return Ok(Settlement::Skipped);
            }
            tx.commit().await.map_err(momo_db::DbError::from)?;
            Ok(settlement)
        }
        .await;

        match outcome {
            Ok(settlement) => settlement,
            Err(error) => {
                tracing::error!(outbox_id, error = %error, "webhook endpoint-gone settlement failed");
                Settlement::Requeued
            }
        }
    }

    /// Settle the outbox row alone — used by every path that does not touch the
    /// subscription's ledger. Returns `false` if the lease was already reclaimed
    /// or settlement failed.
    async fn settle_alone(&self, outbox_id: i64, lease_owner: Uuid, terminal: Terminal) -> bool {
        let result: Result<bool, momo_db::DbError> = async {
            let mut conn = self.pool.acquire().await.map_err(momo_db::DbError::from)?;
            let settled = match &terminal {
                Terminal::Done(reason) => {
                    mark_done_in_tx(&mut conn, outbox_id, lease_owner, Some(reason)).await?
                }
                Terminal::Failed(reason) => {
                    mark_failed_in_tx(&mut conn, outbox_id, lease_owner, reason).await?
                }
                Terminal::Backoff { seconds, reason } => {
                    requeue_in_tx(&mut conn, outbox_id, lease_owner, *seconds, reason).await?
                }
                Terminal::DeferRateLimit { seconds, reason } => {
                    defer_for_rate_limit_in_tx(&mut conn, outbox_id, lease_owner, *seconds, reason)
                        .await?
                }
                Terminal::Requeue(reason) => {
                    requeue_in_tx(&mut conn, outbox_id, lease_owner, 1, reason).await?
                }
            };
            Ok(settled)
        }
        .await;
        match result {
            Ok(true) => true,
            Ok(false) => {
                tracing::warn!(
                    outbox_id,
                    "webhook settlement skipped: lease already reclaimed"
                );
                false
            }
            Err(error) => {
                tracing::error!(outbox_id, error = %error, "webhook settlement failed");
                false
            }
        }
    }

    /// Record one heartbeat row for `webhook-sender` in `public.worker_heartbeat` (ADR-0234 D2 · #6713).
    pub async fn beat_heartbeat_once(&self) -> Result<momo_db::WorkerHeartbeatUpdate, SenderError> {
        beat_webhook_sender_heartbeat(&self.pool).await
    }

    /// Run until `shutdown` resolves: boot reclaim, periodic reclaim, and
    /// NOTIFY-driven drains with a poll fallback.
    pub async fn run(&self, shutdown: impl Future<Output = ()>) {
        tracing::info!(
            poll_interval_ms = self.config.poll_interval.as_millis() as u64,
            claim_batch = self.config.claim_batch_size,
            disable_after_5xx = self.config.disable_after_server_failures,
            processing_timeout_secs = self.config.processing_timeout.as_secs(),
            "webhook sender starting"
        );

        // At-least-once recovery before the first claim, matching PushDrain::reclaim_stuck.
        self.reclaim_stuck().await;

        let (wake_tx, mut wake_rx) = mpsc::channel::<()>(1);
        let listener = tokio::spawn(listen_loop(self.config.database_url.clone(), wake_tx));
        let (heartbeat_stop, heartbeat_stopped) = watch::channel(false);
        let heartbeat = tokio::spawn(heartbeat_loop(self.pool.clone(), heartbeat_stopped));

        let mut ticker = tokio::time::interval(self.config.poll_interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut reclaim_ticker =
            tokio::time::interval(reclaim_poll_interval(self.config.processing_timeout));
        reclaim_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // First tick is immediate; consume it since boot reclaim just ran above.
        reclaim_ticker.tick().await;
        tokio::pin!(shutdown);
        loop {
            tokio::select! {
                _ = &mut shutdown => break,
                _ = reclaim_ticker.tick() => {
                    self.reclaim_stuck().await;
                }
                _ = ticker.tick() => {}
                wake = wake_rx.recv() => {
                    if wake.is_none() { /* listener gone; poll keeps us alive */ }
                }
            }
            self.drain_to_empty().await;
        }

        // Stop the heartbeat between beats, never inside one (#6867). A task
        // aborted while `pool.begin()` waits for BEGIN gives its connection back
        // to this shared pool still inside that transaction (sqlx 0.8 does not
        // roll it back), and every later autocommit write on that connection is
        // then never committed. The listener owns its own connection.
        let _ = heartbeat_stop.send(true);
        let _ = heartbeat.await;
        listener.abort();
        tracing::info!("webhook sender stopped");
    }
}

async fn beat_webhook_sender_heartbeat(
    pool: &PgPool,
) -> Result<momo_db::WorkerHeartbeatUpdate, SenderError> {
    let update = match momo_outbox::query_webhook_queue_stats(pool).await {
        Ok(stats) => momo_db::WorkerHeartbeatUpdate::from_queue_stats(
            momo_db::WorkerService::WebhookSender,
            stats.pending,
            stats.oldest_pending_seconds,
            stats.recent_failures,
            momo_db::DEFAULT_LAG_DEGRADED_SECS,
            momo_db::HeartbeatErrorCode::DeliveryFailed,
        ),
        Err(error) => {
            tracing::warn!(error = %error, "webhook sender heartbeat stats query failed");
            momo_db::WorkerHeartbeatUpdate::stats_error(momo_db::WorkerService::WebhookSender)
        }
    };
    momo_db::upsert_worker_heartbeat(pool, &update).await?;
    Ok(update)
}

async fn heartbeat_loop(pool: PgPool, mut stop: watch::Receiver<bool>) {
    let mut ticker = tokio::time::interval(momo_db::default_heartbeat_interval());
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = ticker.tick() => {}
            _ = stop.changed() => return,
        }
        if *stop.borrow() {
            return;
        }
        if let Err(error) = beat_webhook_sender_heartbeat(&pool).await {
            tracing::warn!(error = %error, "webhook sender heartbeat upsert failed");
        }
    }
}

/// How often the running loop sweeps expired `processing` rows so a live
/// replica reclaims a crashed peer's stuck rows without restarting.
pub fn reclaim_poll_interval(processing_timeout: Duration) -> Duration {
    (processing_timeout / 2).clamp(Duration::from_secs(1), Duration::from_secs(30))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Settlement {
    Delivered,
    Requeued,
    Failed,
    Skipped,
}

enum Terminal {
    Done(String),
    Failed(String),
    Backoff { seconds: i64, reason: String },
    DeferRateLimit { seconds: i64, reason: String },
    Requeue(String),
}

/// Hold a dedicated `LISTEN outbox` connection and nudge the drain loop.
///
/// The trigger fires `pg_notify('outbox', kind)` for **every** kind, so this
/// loop is woken by broadcast rows too. That is harmless — the claim filters by
/// kind and an empty drain is one cheap query — and it is why the sender does
/// not need a notification channel of its own.
async fn listen_loop(database_url: String, wake: mpsc::Sender<()>) {
    loop {
        match PgListener::connect(&database_url).await {
            Ok(mut listener) => match listener.listen(NOTIFY_CHANNEL).await {
                Ok(()) => loop {
                    match listener.recv().await {
                        Ok(_notification) => {
                            let _ = wake.try_send(());
                        }
                        Err(error) => {
                            tracing::warn!(error = %error, "LISTEN connection lost; poll fallback");
                            break;
                        }
                    }
                },
                Err(error) => {
                    tracing::warn!(error = %error, "LISTEN registration failed; poll fallback");
                }
            },
            Err(error) => {
                tracing::warn!(error = %error, "LISTEN connect failed; poll fallback");
            }
        }
        if wake.is_closed() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The envelope must decode exactly what migration 033 enqueues, and the
    /// event must survive as raw JSON — the subscriber's signature is over those
    /// bytes.
    #[test]
    fn the_033_envelope_decodes_and_the_event_stays_verbatim() {
        let raw = r#"{
          "schema": "momo.webhook_delivery.v1",
          "subscription_id": "00000000-0000-0000-0000-000000000001",
          "event": {
            "schema": "momo.event.v0",
            "id": "00000000-0000-0000-0000-000000000002",
            "kind": "mention",
            "workspace_id": "00000000-0000-0000-0000-000000000003",
            "occurred_at": "2026-08-10T00:00:00Z",
            "data": {"body": "hi", "unknown_future_field": 1}
          }
        }"#;
        let payload: WebhookDeliveryPayload = serde_json::from_str(raw).expect("decode");
        assert_eq!(payload.schema, "momo.webhook_delivery.v1");
        assert_eq!(payload.subscription_id, Uuid::from_u128(1));
        assert_eq!(payload.event["kind"], "mention");
        assert_eq!(
            payload.event["data"]["unknown_future_field"], 1,
            "a field a future migration adds must reach the subscriber, not be dropped \
             by a typed round-trip that would also break the signature"
        );
    }

    /// A payload from another schema version must be failed, not guessed at.
    #[test]
    fn a_foreign_schema_is_recognisable_before_anything_is_sent() {
        let payload: WebhookDeliveryPayload = serde_json::from_str(
            r#"{"schema":"momo.webhook_delivery.v2","subscription_id":"00000000-0000-0000-0000-000000000001","event":{}}"#,
        )
        .expect("decode");
        assert_ne!(payload.schema, "momo.webhook_delivery.v1");
    }

    #[test]
    fn reclaim_poll_interval_clamps_between_one_and_thirty_seconds() {
        assert_eq!(
            reclaim_poll_interval(Duration::from_secs(1)),
            Duration::from_secs(1)
        );
        assert_eq!(
            reclaim_poll_interval(Duration::from_secs(10)),
            Duration::from_secs(5)
        );
        assert_eq!(
            reclaim_poll_interval(Duration::from_secs(120)),
            Duration::from_secs(30)
        );
    }

    /// #6690: the sender's pre-egress double-check must run before `transport.deliver`
    /// and preserve the `verify_webhook_rust.sh` audit red-proof anchor verbatim.
    #[test]
    fn sender_keeps_pre_egress_eligibility_double_check_and_audit_anchor() {
        let source = include_str!("lib.rs");
        let scope_pos = source
            .find("momo_webhook::extract_delivery_event_scope(")
            .expect("scope extraction must stay in process()");
        let check_pos = source
            .find("self.check_delivery_eligibility(&scope)")
            .expect("DB eligibility double-check must stay in process()");
        let deliver_pos = source
            .find(".deliver(&url,")
            .expect("transport.deliver call must exist");
        assert!(
            scope_pos < check_pos && check_pos < deliver_pos,
            "scope extraction and DB eligibility double-check must precede transport.deliver"
        );
        assert!(
            source.contains("        if let Some(status) = result.delivered_status() {"),
            "verify_webhook_rust.sh red-proof audit anchor must stay intact"
        );
    }
}
