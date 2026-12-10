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
//! 2. **resolve** — read the subscription. Deleted or disabled ⇒ the row is
//!    settled `done` and **nothing is sent**; a queued delivery must not
//!    outlive the admin decision that stopped it.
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

pub mod config;
pub mod delivery;
pub mod doorbell;
pub mod format;
pub mod pacer;

use std::future::Future;

use momo_db::sqlx::postgres::PgListener;
use momo_db::PgPool;
use momo_outbox::{
    backoff_seconds, claim_webhook_delivery_batch, defer_for_rate_limit_in_tx, mark_done_in_tx,
    mark_failed_in_tx, requeue_in_tx, ClaimedRow, NOTIFY_CHANNEL,
};
use momo_webhook::{DeliveryTarget, GoneDisableOutcome, RegisteredFailure, SubscriptionFormat};
use serde::Deserialize;
use tokio::sync::mpsc;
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
    /// Settled `done` without sending: the subscription was gone or off.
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

    /// Claim one batch and settle every row in it.
    pub async fn drain_once(&self) -> Result<DrainStats, SenderError> {
        let claimed =
            claim_webhook_delivery_batch(&self.pool, self.config.claim_batch_size).await?;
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

    async fn process(&self, row: ClaimedRow) -> Settlement {
        let payload: WebhookDeliveryPayload = match serde_json::from_str(&row.payload) {
            Ok(payload) => payload,
            Err(error) => {
                tracing::error!(outbox_id = row.id, error = %error, "webhook payload decode failed");
                self.settle_alone(
                    row.id,
                    Terminal::Failed(format!("webhook payload decode: {error}")),
                )
                .await;
                return Settlement::Failed;
            }
        };
        if payload.schema != "momo.webhook_delivery.v1" {
            self.settle_alone(
                row.id,
                Terminal::Failed("unsupported webhook schema".to_string()),
            )
            .await;
            return Settlement::Failed;
        }

        let target = match self.load_target(payload.subscription_id).await {
            Ok(Some(target)) => target,
            // Deleted between enqueue and drain. Settled, not sent, not an error.
            Ok(None) => {
                self.settle_alone(row.id, Terminal::Done("subscription missing".to_string()))
                    .await;
                return Settlement::Skipped;
            }
            Err(error) => {
                tracing::error!(outbox_id = row.id, error = %error, "subscription lookup failed");
                self.settle_alone(
                    row.id,
                    Terminal::Requeue("subscription lookup failed".to_string()),
                )
                .await;
                return Settlement::Requeued;
            }
        };
        // Tenant boundary defense-in-depth: an outbox row must belong to the
        // same workspace as the subscription row before opening sealed URLs.
        if target.workspace_id != row.workspace_id {
            tracing::error!(
                outbox_id = row.id,
                subscription_id = %target.id,
                "webhook delivery outbox workspace does not match subscription workspace"
            );
            self.settle_alone(
                row.id,
                Terminal::Failed("subscription workspace mismatch".to_string()),
            )
            .await;
            return Settlement::Failed;
        }
        // An admin turned it off after this row was enqueued. The decision wins.
        if !target.enabled {
            self.settle_alone(row.id, Terminal::Done("subscription disabled".to_string()))
                .await;
            return Settlement::Skipped;
        }
        if target.format.seals_url() && !self.config.adapters_enabled {
            self.settle_alone(
                row.id,
                Terminal::Done("outbound adapters disabled".to_string()),
            )
            .await;
            return Settlement::Skipped;
        }

        let event_kind = payload
            .event
            .get("kind")
            .or_else(|| payload.event.get("type"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        let event_id = payload
            .event
            .get("id")
            .and_then(serde_json::Value::as_str)
            .and_then(|raw| Uuid::parse_str(raw).ok());

        // Resolve the destination URL and validate format + host/path before
        // any formatting or pacing. Plaintext sealed URLs are never logged.
        let url = match target.format {
            SubscriptionFormat::Oort => {
                let Some(raw_url) = target.url.as_deref() else {
                    self.settle_alone(
                        row.id,
                        Terminal::Failed("oort subscription missing destination URL".to_string()),
                    )
                    .await;
                    return Settlement::Failed;
                };
                // SHAPE only for oort (address policy lives immediately before
                // the socket in `SafeWebhookTransport::checked_address`).
                match momo_webhook::parse_outbound_url(raw_url, self.config.allow_development_http)
                {
                    Ok(url) => url,
                    Err(_) => {
                        self.settle_alone(
                            row.id,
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
                self.settle_alone(
                    row.id,
                    Terminal::DeferRateLimit {
                        seconds: delay_seconds,
                        reason: format!("rate-limit pacing ({delay_seconds}s)"),
                    },
                )
                .await;
                return Settlement::Requeued;
            }
        }

        let result = match target.format {
            SubscriptionFormat::Oort => {
                let Some(secret_ref) = target.secret_ref.as_deref() else {
                    self.settle_alone(
                        row.id,
                        Terminal::Failed("oort subscription missing signing reference".to_string()),
                    )
                    .await;
                    return Settlement::Failed;
                };
                let secret =
                    momo_webhook::outbound_secret(&self.config.signing_master_key, secret_ref);
                self.transport
                    .deliver(
                        &url,
                        &row.id.to_string(),
                        &event_kind,
                        &secret,
                        &formatted.body,
                    )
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
                self.settle_success(row.id, target.id).await;
                Settlement::Delivered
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
                    self.settle_alone(row.id, Terminal::Failed(format!("max attempts: {reason}")))
                        .await;
                    return Settlement::Failed;
                }
                tracing::info!(
                    outbox_id = row.id,
                    subscription_id = %target.id,
                    format = target.format.as_str(),
                    destination = target.url_masked.as_deref().unwrap_or(url.host.as_str()),
                    retry_after_seconds = seconds,
                    "webhook delivery rate limited; requeuing without counting failure"
                );
                self.settle_alone(row.id, Terminal::Backoff { seconds, reason })
                    .await;
                Settlement::Requeued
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
                    self.settle_alone(row.id, Terminal::Failed(format!("max attempts: {reason}")))
                        .await;
                    return Settlement::Failed;
                }
                self.settle_alone(
                    row.id,
                    Terminal::Backoff {
                        seconds: backoff_seconds(row.attempts),
                        reason,
                    },
                )
                .await;
                Settlement::Requeued
            }
            DeliveryResult::Permanent { reason, .. } => {
                self.settle_alone(row.id, Terminal::Failed(reason)).await;
                Settlement::Failed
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

    async fn record_audit(
        &self,
        row: &ClaimedRow,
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
    async fn settle_success(&self, outbox_id: i64, subscription_id: Uuid) {
        let result: Result<(), momo_db::DbError> = async {
            let mut tx = self.pool.begin().await.map_err(momo_db::DbError::from)?;
            momo_webhook::reset_delivery_failures(&mut tx, subscription_id).await?;
            mark_done_in_tx(&mut tx, outbox_id, None).await?;
            tx.commit().await.map_err(momo_db::DbError::from)
        }
        .await;
        if let Err(error) = result {
            // At-least-once: a lost settlement means a re-send, which is the
            // documented delivery contract (the subscriber de-duplicates on
            // `X-Momo-Delivery`).
            tracing::error!(outbox_id, error = %error, "webhook success settlement failed");
        }
    }

    /// A destination-side 5xx. One transaction: count the failure (possibly
    /// disabling the subscription and writing the audit line that says so) and
    /// settle the queue row accordingly.
    async fn settle_server_failure(
        &self,
        row: &ClaimedRow,
        target: &DeliveryTarget,
        status: u16,
    ) -> Settlement {
        let attempts = row.attempts;
        let max_attempts = self.config.max_attempts;
        let disable_after = self.config.disable_after_server_failures;
        let outbox_id = row.id;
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
            let settlement = match registered {
                RegisteredFailure::Missing => {
                    mark_done_in_tx(&mut tx, outbox_id, Some("subscription missing")).await?;
                    Settlement::Skipped
                }
                RegisteredFailure::Disabled => {
                    mark_done_in_tx(&mut tx, outbox_id, Some("subscription disabled")).await?;
                    Settlement::Skipped
                }
                RegisteredFailure::AutoDisabled { .. } => {
                    mark_failed_in_tx(
                        &mut tx,
                        outbox_id,
                        &format!("webhook auto-disabled after HTTP {status}"),
                    )
                    .await?;
                    Settlement::Failed
                }
                RegisteredFailure::Counted { .. } => {
                    if attempts >= max_attempts {
                        mark_failed_in_tx(
                            &mut tx,
                            outbox_id,
                            &format!("max attempts: HTTP {status}"),
                        )
                        .await?;
                        Settlement::Failed
                    } else {
                        requeue_in_tx(
                            &mut tx,
                            outbox_id,
                            backoff_seconds(attempts),
                            &format!("HTTP {status}"),
                        )
                        .await?;
                        Settlement::Requeued
                    }
                }
            };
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
        row: &ClaimedRow,
        target: &DeliveryTarget,
        status: u16,
        provider_code: Option<&'static str>,
        reason: &str,
    ) -> Settlement {
        let outbox_id = row.id;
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
            let settlement = match disabled {
                GoneDisableOutcome::Missing => {
                    mark_done_in_tx(&mut tx, outbox_id, Some("subscription missing")).await?;
                    Settlement::Skipped
                }
                GoneDisableOutcome::AlreadyDisabled => {
                    mark_done_in_tx(&mut tx, outbox_id, Some("subscription disabled")).await?;
                    Settlement::Skipped
                }
                GoneDisableOutcome::Disabled => {
                    mark_failed_in_tx(&mut tx, outbox_id, reason).await?;
                    Settlement::Failed
                }
            };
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
    /// subscription's ledger.
    async fn settle_alone(&self, outbox_id: i64, terminal: Terminal) {
        let result: Result<(), momo_db::DbError> = async {
            let mut conn = self.pool.acquire().await.map_err(momo_db::DbError::from)?;
            match &terminal {
                Terminal::Done(reason) => {
                    mark_done_in_tx(&mut conn, outbox_id, Some(reason)).await?
                }
                Terminal::Failed(reason) => mark_failed_in_tx(&mut conn, outbox_id, reason).await?,
                Terminal::Backoff { seconds, reason } => {
                    requeue_in_tx(&mut conn, outbox_id, *seconds, reason).await?
                }
                Terminal::DeferRateLimit { seconds, reason } => {
                    defer_for_rate_limit_in_tx(&mut conn, outbox_id, *seconds, reason).await?
                }
                Terminal::Requeue(reason) => requeue_in_tx(&mut conn, outbox_id, 1, reason).await?,
            }
            Ok(())
        }
        .await;
        if let Err(error) = result {
            tracing::error!(outbox_id, error = %error, "webhook settlement failed");
        }
    }

    /// Run until `shutdown` resolves: NOTIFY-driven drains with a poll fallback.
    pub async fn run(&self, shutdown: impl Future<Output = ()>) {
        tracing::info!(
            poll_interval_ms = self.config.poll_interval.as_millis() as u64,
            claim_batch = self.config.claim_batch_size,
            disable_after_5xx = self.config.disable_after_server_failures,
            "webhook sender starting"
        );

        let (wake_tx, mut wake_rx) = mpsc::channel::<()>(1);
        let listener = tokio::spawn(listen_loop(self.config.database_url.clone(), wake_tx));

        let mut ticker = tokio::time::interval(self.config.poll_interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tokio::pin!(shutdown);
        loop {
            tokio::select! {
                _ = &mut shutdown => break,
                _ = ticker.tick() => {}
                wake = wake_rx.recv() => {
                    if wake.is_none() { /* listener gone; poll keeps us alive */ }
                }
            }
            self.drain_to_empty().await;
        }

        listener.abort();
        tracing::info!("webhook sender stopped");
    }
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
}
