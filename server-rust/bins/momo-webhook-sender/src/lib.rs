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
pub mod alert_gate;
pub mod alert_monitor;
pub mod alert_probe;
pub mod alert_sender;
pub mod alert_status;
pub mod config;
pub mod deadman;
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
    purge_finished_webhook_deliveries, reclaim_stuck_webhook_deliveries, renew_webhook_lease,
    requeue_in_tx, ClaimedWebhookDelivery, MAX_WEBHOOK_LEASE_SECONDS, NOTIFY_CHANNEL,
};
use momo_webhook::{
    DeliveryAttempt, DeliveryEventScope, DeliveryOutcome, DeliveryScopeRejection, DeliveryTarget,
    DisableRule, FailureClass, FailureDecision, RegisteredFailure, SubscriptionFormat,
    PING_EVENT_KIND,
};
use serde::Deserialize;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use uuid::Uuid;

pub use alert_monitor::AlertMonitor;
pub use alert_sender::{send_installation_alert, ALERT_MAX_RETRIES};
pub use config::SenderConfig;
pub use deadman::{DeadmanGate, EmptyPulse, PulseOutcome};
pub use delivery::{
    classify_adapter_response, DeliveryResult, DoorbellTransport, OutboundRequest, RateLimitHint,
    SafeWebhookTransport, WebhookTransport,
};

/// #6746: how often finished deliveries past retention are purged.
const PURGE_INTERVAL: Duration = Duration::from_secs(600);
/// Rows deleted per purge statement, and statements per sweep.
const PURGE_BATCH: i64 = 500;
const PURGE_MAX_BATCHES: usize = 20;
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
    occurrence_id: Option<Uuid>,
    /// #6746: set when an admin re-queued a failed delivery — the original
    /// delivery id. The receiver sees `X-Momo-Redelivery: true`.
    #[serde(default)]
    redelivery_of: Option<i64>,
    /// #6746: a test `ping` addressed to exactly this subscription.
    #[serde(default)]
    test: bool,
}

/// #6746: what the delivery log line of one claimed row is keyed by.
struct LogKey {
    outbox_id: i64,
    workspace_id: Uuid,
    subscription_id: Uuid,
    event_id: Option<Uuid>,
    redelivery_of: Option<i64>,
    is_test: bool,
    attempts: i32,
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
                Settlement::Skipped | Settlement::LeaseLost => stats.skipped += 1,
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

        let (target, context) = match self.load_target(&payload).await {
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

        let event_kind = payload
            .event
            .get("kind")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        let event_id = payload
            .event
            .get("id")
            .and_then(serde_json::Value::as_str)
            .and_then(|raw| Uuid::parse_str(raw).ok());
        // #6746: a test delivery is a ping and nothing else. It names its one
        // subscription in the envelope and carries no conversation, so an admin
        // may test a subscription that is switched off (to check a fix before
        // switching it back on). Any other kind flagged as a test is refused.
        let is_test = payload.test;
        if is_test && event_kind != PING_EVENT_KIND {
            self.settle_alone(
                row.id,
                row.lease_owner,
                Terminal::Failed("a test delivery must be a ping".to_string()),
            )
            .await;
            return Settlement::Failed;
        }
        let occurrence_id = payload.occurrence_id.or(event_id);
        let log = LogKey {
            outbox_id: row.id,
            workspace_id: target.workspace_id,
            subscription_id: target.id,
            event_id: occurrence_id,
            redelivery_of: payload.redelivery_of,
            is_test,
            attempts: row.attempts,
        };

        // An admin turned it off after this row was enqueued. The decision wins.
        if !target.enabled && !is_test {
            let settled = self
                .settle_alone(
                    row.id,
                    row.lease_owner,
                    Terminal::Done("subscription disabled".to_string()),
                )
                .await;
            if settled {
                self.record_log(&log, &event_kind, Settlement::Skipped, None, None, None)
                    .await;
            }
            return Settlement::Skipped;
        }
        if target.channel_scoped && !self.config.channel_subscriptions_enabled {
            return self
                .settle_without_send(
                    &row,
                    &log,
                    &event_kind,
                    Terminal::Done("channel subscriptions disabled".to_string()),
                    Settlement::Skipped,
                )
                .await;
        }
        if target.format.seals_url() && !self.config.adapters_enabled {
            return self
                .settle_without_send(
                    &row,
                    &log,
                    &event_kind,
                    Terminal::Done("outbound adapters disabled".to_string()),
                    Settlement::Skipped,
                )
                .await;
        }
        if event_kind == momo_webhook::MESSAGE_CREATED_EVENT_KIND
            && !self.config.message_created_enabled
        {
            return self
                .settle_without_send(
                    &row,
                    &log,
                    &event_kind,
                    Terminal::Done("message.created disabled".to_string()),
                    Settlement::Skipped,
                )
                .await;
        }
        if matches!(
            event_kind.as_str(),
            momo_webhook::APPROVAL_RESOLVED_EVENT_KIND
                | momo_webhook::SUBSCRIPTION_DISABLED_EVENT_KIND
        ) && !self.config.lifecycle_events_enabled
        {
            return self
                .settle_without_send(
                    &row,
                    &log,
                    &event_kind,
                    Terminal::Done(format!("{event_kind} disabled")),
                    Settlement::Skipped,
                )
                .await;
        }

        // #6690 send-time double-check, for every row that carries an event from a
        // conversation. A test delivery is exempt and only it: the check above
        // already forced it to be a `ping`, whose data is empty — it names no
        // channel or message, so there is no scope to re-check (#6746).
        if !is_test {
            // (1/2): extract and cross-check event scope coordinates against the
            // outbox row before touching the network.
            let scope = match momo_webhook::extract_delivery_event_scope(
                &payload.event,
                row.workspace_id,
            ) {
                Ok(scope) => scope,
                Err(DeliveryScopeRejection::ConnectorMarkedPayload) => {
                    return self
                        .settle_without_send(
                            &row,
                            &log,
                            &event_kind,
                            Terminal::Done(
                                "event not eligible for workspace subscription".to_string(),
                            ),
                            Settlement::Skipped,
                        )
                        .await;
                }
                Err(DeliveryScopeRejection::InvalidScope(reason)) => {
                    tracing::warn!(
                        outbox_id = row.id,
                        subscription_id = %target.id,
                        reason,
                        "webhook delivery rejected: invalid event scope"
                    );
                    return self
                        .settle_without_send(
                            &row,
                            &log,
                            &event_kind,
                            Terminal::Failed(format!("invalid event scope: {reason}")),
                            Settlement::Failed,
                        )
                        .await;
                }
            };

            // (2/2): re-query Postgres through the single canonical predicate so a
            // channel that turned private/archived or a message that became
            // connector-marked/deleted while queued is never sent.
            match self.check_delivery_eligibility(&scope, target.id).await {
                Ok(true) => {}
                Ok(false) => {
                    return self
                        .settle_without_send(
                            &row,
                            &log,
                            &event_kind,
                            Terminal::Done(
                                "event not eligible for workspace subscription".to_string(),
                            ),
                            Settlement::Skipped,
                        )
                        .await;
                }
                Err(error) => {
                    tracing::error!(
                        outbox_id = row.id,
                        subscription_id = %target.id,
                        error = %error,
                        "webhook eligibility check failed"
                    );
                    if row.attempts >= self.config.max_attempts {
                        return self
                            .settle_without_send(
                                &row,
                                &log,
                                &event_kind,
                                Terminal::Failed(
                                    "max attempts: eligibility check failed".to_string(),
                                ),
                                Settlement::Failed,
                            )
                            .await;
                    }
                    return self
                        .settle_without_send(
                            &row,
                            &log,
                            &event_kind,
                            Terminal::Requeue("eligibility check failed".to_string()),
                            Settlement::Requeued,
                        )
                        .await;
                }
            }
        }

        // Resolve the destination URL and validate format + host/path before
        // any formatting or pacing. Plaintext sealed URLs are never logged.
        let url = match target.format {
            SubscriptionFormat::Oort => {
                let Some(raw_url) = target.url.as_deref() else {
                    return self
                        .settle_without_send(
                            &row,
                            &log,
                            &event_kind,
                            Terminal::Failed(
                                "oort subscription missing destination URL".to_string(),
                            ),
                            Settlement::Failed,
                        )
                        .await;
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
                        return self
                            .settle_without_send(
                                &row,
                                &log,
                                &event_kind,
                                Terminal::Failed(
                                    "stored destination is not a permitted URL".to_string(),
                                ),
                                Settlement::Failed,
                            )
                            .await;
                    }
                }
            }
            SubscriptionFormat::Slack | SubscriptionFormat::Discord => {
                let Some(sealed) = target.url_sealed.as_deref() else {
                    return self
                        .settle_without_send(
                            &row,
                            &log,
                            &event_kind,
                            Terminal::Failed("sealed destination missing".to_string()),
                            Settlement::Failed,
                        )
                        .await;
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
                        return self
                            .settle_without_send(
                                &row,
                                &log,
                                &event_kind,
                                Terminal::Failed(
                                    "sealed destination could not be opened".to_string(),
                                ),
                                Settlement::Failed,
                            )
                            .await;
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
                        return self
                            .settle_without_send(
                                &row,
                                &log,
                                &event_kind,
                                Terminal::Failed(
                                    "stored destination is not a permitted URL".to_string(),
                                ),
                                Settlement::Failed,
                            )
                            .await;
                    }
                }
            }
        };

        // Keep the original entity id for both eligibility checks and legacy adapters.
        let mut event = payload.event;
        let mut wire_kind = event_kind.as_str();
        let mut audit_id = event_id;
        if let Some(context) = context {
            audit_id = occurrence_id;
            wire_kind = match wire_kind {
                "mention" => "mention.created",
                "approval_request" => "approval.requested",
                "work.status_changed" => "work.session.status_changed",
                other => other,
            };
            event = build_v1_envelope(
                target.workspace_id,
                wire_kind,
                occurrence_id,
                &event,
                &context,
            );
        }
        // Whatever key a copy of a message rides in, no invite leaves the server with it (#4965, #8079).
        momo_wire::invite_link::mask_links_in(&mut event);
        let formatted = match format_delivery_body(target.format, &event) {
            Ok(formatted) => formatted,
            Err(error) => {
                return self
                    .settle_without_send(
                        &row,
                        &log,
                        &event_kind,
                        Terminal::Failed(format!("webhook event encode: {error}")),
                        Settlement::Failed,
                    )
                    .await;
            }
        };

        // #6746: an oort subscription signs with its current secret and, while a
        // rotated secret's overlap is open, the previous one too, so a receiver
        // still holding it keeps verifying. Slack and Discord carry no secret.
        let signing = match target.format {
            SubscriptionFormat::Oort => {
                let Some(secret_ref) = target.secret_ref.as_deref() else {
                    return self
                        .settle_without_send(
                            &row,
                            &log,
                            &event_kind,
                            Terminal::Failed(
                                "oort subscription missing signing reference".to_string(),
                            ),
                            Settlement::Failed,
                        )
                        .await;
                };
                let secret =
                    momo_webhook::outbound_secret(&self.config.signing_master_key, secret_ref);
                let previous = match self.load_previous_secret_ref(target.id).await {
                    Ok(previous) => previous.map(|reference| {
                        momo_webhook::outbound_secret(&self.config.signing_master_key, &reference)
                    }),
                    Err(error) => {
                        tracing::error!(outbox_id = row.id, error = %error, "previous secret lookup failed");
                        self.settle_alone(
                            row.id,
                            row.lease_owner,
                            Terminal::Requeue("previous secret lookup failed".to_string()),
                        )
                        .await;
                        return Settlement::Requeued;
                    }
                };
                Some((secret, previous))
            }
            SubscriptionFormat::Slack | SubscriptionFormat::Discord => None,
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
                return Settlement::LeaseLost;
            }
        }

        // #6746: never send on a lease that might run out mid-send. The renewal
        // is fenced on this process's lease and fails once the lease has
        // expired (the row may already be another sender's); the send below is
        // bounded by the same budget the renewal covers. It runs after the
        // pacer's inline wait, so that wait cannot eat the renewed lease.
        let send_budget = self.send_budget();
        if !self
            .renew_lease(&row, send_budget + config::LEASE_MARGIN)
            .await
        {
            tracing::warn!(
                outbox_id = row.id,
                "webhook send skipped: lease expired before the send"
            );
            return Settlement::LeaseLost;
        }

        let delivery_id = row.id.to_string();
        let started = std::time::Instant::now();
        let send = async {
            match &signing {
                Some((secret, previous)) => {
                    let mut secrets: Vec<&str> = vec![secret.as_str()];
                    if let Some(previous) = previous.as_deref() {
                        secrets.push(previous);
                    }
                    let request = OutboundRequest {
                        delivery_id: &delivery_id,
                        event_kind: wire_kind,
                        event_id: occurrence_id,
                        attempt: row.attempts,
                        secrets: &secrets,
                        body: &formatted.body,
                        redelivery: payload.redelivery_of.is_some(),
                    };
                    self.transport.deliver_with(&url, &request).await
                }
                None => {
                    self.transport
                        .deliver_adapter(target.format, &url, &formatted.body)
                        .await
                }
            }
        };
        let result = match tokio::time::timeout(send_budget, send).await {
            Ok(result) => result,
            Err(_elapsed) => DeliveryResult::Transient {
                reason: delivery::TIMEOUT_REASON.to_string(),
                status: None,
            },
        };
        let duration_ms = i32::try_from(started.elapsed().as_millis()).unwrap_or(i32::MAX);

        if let Some(delay) = result.rate_limit_delay() {
            self.pacer.observe_delay(target.id, Instant::now(), delay);
        }

        // #1204 — record that the payload left, before deciding what the queue
        // does next. The mention/approval projections carry the message BODY to
        // an external host; without this line that egress leaves no trace in the
        // workspace at all. The ledger takes no body by construction (063).
        if let Some(status) = result.delivered_status() {
            self.record_audit(&row, &target, &url.host, &event_kind, audit_id, status)
                .await;
        }

        let class = delivery::failure_class_for(target.format, &result);
        let settlement = if is_test {
            self.settle_test(&row, &result).await
        } else {
            self.settle_result(&row, &target, &url.host, &result, class)
                .await
        };
        if settlement != Settlement::LeaseLost {
            self.record_log(
                &log,
                &event_kind,
                settlement,
                result.delivered_status().map(i32::from),
                Some(duration_ms),
                class,
            )
            .await;
        }
        settlement
    }

    /// #6746: one bounded send — the client's timeout plus the time DNS and the
    /// address check may take before its timer starts.
    fn send_budget(&self) -> Duration {
        self.config.request_timeout + config::RESOLVE_BUDGET
    }

    async fn renew_lease(&self, row: &ClaimedWebhookDelivery, cover: Duration) -> bool {
        let seconds = i64::try_from(cover.as_secs().saturating_add(1)).unwrap_or(i64::MAX);
        match renew_webhook_lease(&self.pool, row.id, row.lease_owner, seconds).await {
            Ok(renewed) => renewed,
            Err(error) => {
                tracing::error!(outbox_id = row.id, error = %error, "webhook lease renewal failed");
                false
            }
        }
    }

    async fn load_previous_secret_ref(
        &self,
        subscription_id: Uuid,
    ) -> Result<Option<String>, momo_db::DbError> {
        let mut conn = self.pool.acquire().await.map_err(momo_db::DbError::from)?;
        momo_webhook::load_previous_secret_ref(&mut conn, subscription_id).await
    }

    /// A test ping: one attempt, no retry, and the subscription's failure
    /// ledger is not touched either way — a test says nothing about the events
    /// the subscription is actually sending.
    async fn settle_test(
        &self,
        row: &ClaimedWebhookDelivery,
        result: &DeliveryResult,
    ) -> Settlement {
        let (terminal, settlement) = match result {
            DeliveryResult::Ok(_) | DeliveryResult::OkWithRateLimit { .. } => {
                (Terminal::Done("test".to_string()), Settlement::Delivered)
            }
            DeliveryResult::ServerFailure(status) => (
                Terminal::Failed(format!("test: HTTP {status}")),
                Settlement::Failed,
            ),
            // A test never touches the ledger: a gone endpoint or a 429 answered
            // to a ping fails the ping and leaves the subscription as it is.
            DeliveryResult::Transient { reason, .. }
            | DeliveryResult::Permanent { reason, .. }
            | DeliveryResult::RateLimited { reason, .. }
            | DeliveryResult::EndpointGone { reason, .. } => (
                Terminal::Failed(format!("test: {reason}")),
                Settlement::Failed,
            ),
        };
        if self.settle_alone(row.id, row.lease_owner, terminal).await {
            settlement
        } else {
            Settlement::LeaseLost
        }
    }

    /// Settle an answered (or unanswered) send of a real event.
    async fn settle_result(
        &self,
        row: &ClaimedWebhookDelivery,
        target: &DeliveryTarget,
        host: &str,
        result: &DeliveryResult,
        class: Option<FailureClass>,
    ) -> Settlement {
        let Some(class) = class else {
            return if self
                .settle_success(row.id, row.lease_owner, target.id)
                .await
            {
                Settlement::Delivered
            } else {
                Settlement::LeaseLost
            };
        };
        let rule = self.config.disable_rule;
        let decision = momo_webhook::failure_decision(rule, class);
        if decision != FailureDecision::Ignore {
            if let DeliveryResult::EndpointGone {
                status,
                provider_code,
                ..
            } = result
            {
                tracing::warn!(
                    outbox_id = row.id,
                    subscription_id = %target.id,
                    format = target.format.as_str(),
                    destination = target.url_masked.as_deref().unwrap_or(host),
                    http_status = status,
                    provider_code = provider_code.unwrap_or("none"),
                    "webhook endpoint gone; disabling subscription"
                );
            }
            return self
                .settle_counted_failure(row, target, result, class)
                .await;
        }
        // Not counted against the subscription: the queue row alone moves.
        let terminal = match result {
            DeliveryResult::Ok(_) | DeliveryResult::OkWithRateLimit { .. } => {
                Terminal::Done("delivered".to_string())
            }
            DeliveryResult::Permanent { reason, .. }
            | DeliveryResult::EndpointGone { reason, .. } => Terminal::Failed(reason.clone()),
            // A 429 (ADR-0233 D9 / #6714): wait what the destination asked, and
            // never count it against the subscription.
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
                    Terminal::Failed(format!("max attempts: {reason}"))
                } else {
                    tracing::info!(
                        outbox_id = row.id,
                        subscription_id = %target.id,
                        format = target.format.as_str(),
                        destination = target.url_masked.as_deref().unwrap_or(host),
                        retry_after_seconds = seconds,
                        "webhook delivery rate limited; requeuing without counting failure"
                    );
                    Terminal::Backoff {
                        seconds,
                        reason: reason.clone(),
                    }
                }
            }
            DeliveryResult::Transient { reason, .. }
                if row.attempts >= self.config.max_attempts =>
            {
                Terminal::Failed(format!("max attempts: {reason}"))
            }
            DeliveryResult::Transient { reason, .. } => Terminal::Backoff {
                seconds: backoff_seconds(row.attempts),
                reason: reason.clone(),
            },
            DeliveryResult::ServerFailure(status) if row.attempts >= self.config.max_attempts => {
                Terminal::Failed(format!("max attempts: HTTP {status}"))
            }
            DeliveryResult::ServerFailure(status) => Terminal::Backoff {
                seconds: backoff_seconds(row.attempts),
                reason: format!("HTTP {status}"),
            },
        };
        let settlement = match &terminal {
            Terminal::Failed(_) => Settlement::Failed,
            Terminal::Backoff { .. } | Terminal::DeferRateLimit { .. } | Terminal::Requeue(_) => {
                Settlement::Requeued
            }
            Terminal::Done(_) => Settlement::Delivered,
        };
        if self.settle_alone(row.id, row.lease_owner, terminal).await {
            settlement
        } else {
            Settlement::LeaseLost
        }
    }

    async fn load_target(
        &self,
        payload: &WebhookDeliveryPayload,
    ) -> Result<Option<(DeliveryTarget, Option<serde_json::Value>)>, momo_db::DbError> {
        let mut conn = self.pool.acquire().await.map_err(momo_db::DbError::from)?;
        momo_webhook::load_delivery_target(&mut conn, payload.subscription_id, &payload.event).await
    }

    /// #6746 × #6690: settle a row the send-time double-check refused, and close its
    /// delivery-log line the way the disabled path does — a re-delivery into a
    /// channel that turned private must not leave a `pending` line that never
    /// finishes, never purges and holds a re-delivery slot. #6951: every path
    /// that fails a row before the send (no usable destination, a sealed URL
    /// that does not open or re-validate, no signing reference, an encode
    /// error) closes the line the same way, as `failed`.
    async fn settle_without_send(
        &self,
        row: &ClaimedWebhookDelivery,
        log: &LogKey,
        event_kind: &str,
        terminal: Terminal,
        settlement: Settlement,
    ) -> Settlement {
        if self.settle_alone(row.id, row.lease_owner, terminal).await {
            self.record_log(log, event_kind, settlement, None, None, None)
                .await;
        }
        settlement
    }

    async fn check_delivery_eligibility(
        &self,
        scope: &DeliveryEventScope,
        subscription_id: Uuid,
    ) -> Result<bool, momo_db::DbError> {
        let mut conn = self.pool.acquire().await.map_err(momo_db::DbError::from)?;
        momo_webhook::is_delivery_eligible(&mut conn, scope, subscription_id).await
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

    /// A failure the disable rule counts (#6746 generalises the 5xx-only
    /// ledger). One transaction: count the failure (possibly switching the
    /// subscription off and writing the audit line that says why) and settle
    /// the queue row accordingly.
    async fn settle_counted_failure(
        &self,
        row: &ClaimedWebhookDelivery,
        target: &DeliveryTarget,
        result: &DeliveryResult,
        class: FailureClass,
    ) -> Settlement {
        let attempts = row.attempts;
        let max_attempts = self.config.max_attempts;
        let rule = self.config.disable_rule;
        let disable_after = match rule {
            DisableRule::LegacyServer5xx => self.config.disable_after_server_failures,
            DisableRule::ConsecutiveFailures => self.config.disable_after_failures,
        };
        let outbox_id = row.id;
        let lease_owner = row.lease_owner;
        let subscription_id = target.id;
        let status = result.delivered_status();
        let (retryable, reason) = match result {
            DeliveryResult::ServerFailure(status) => (true, format!("HTTP {status}")),
            DeliveryResult::Transient { reason, .. }
            | DeliveryResult::RateLimited { reason, .. } => (true, reason.clone()),
            DeliveryResult::Permanent { reason, .. }
            | DeliveryResult::EndpointGone { reason, .. } => (false, reason.clone()),
            DeliveryResult::Ok(status) | DeliveryResult::OkWithRateLimit { status, .. } => {
                (false, format!("HTTP {status}"))
            }
        };
        // Slack's or Discord's own word for a gone endpoint (#6751), carried
        // into the one audit line that says the subscription was switched off.
        let provider_code = match result {
            DeliveryResult::EndpointGone { provider_code, .. } => *provider_code,
            _ => None,
        };

        let outcome: Result<Settlement, momo_db::DbError> = async {
            let mut tx = self.pool.begin().await.map_err(momo_db::DbError::from)?;
            let registered = momo_webhook::register_failure(
                &mut tx,
                subscription_id,
                class,
                status.map(i32::from),
                provider_code,
                outbox_id,
                rule,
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
                RegisteredFailure::AutoDisabled {
                    reason: disabled_reason,
                    ..
                } => {
                    momo_outbox::enqueue_subscription_disabled_in_tx(
                        &mut tx,
                        target.workspace_id,
                        subscription_id,
                        disabled_reason,
                        chrono::Utc::now(),
                        self.config.lifecycle_events_enabled,
                    )
                    .await
                    .map_err(momo_db::DbError::from)?;
                    (
                        mark_failed_in_tx(
                            &mut tx,
                            outbox_id,
                            lease_owner,
                            &format!("webhook auto-disabled after {reason}"),
                        )
                        .await?,
                        Settlement::Failed,
                    )
                }
                RegisteredFailure::Counted { .. } => {
                    if !retryable {
                        (
                            mark_failed_in_tx(&mut tx, outbox_id, lease_owner, &reason).await?,
                            Settlement::Failed,
                        )
                    } else if attempts >= max_attempts {
                        (
                            mark_failed_in_tx(
                                &mut tx,
                                outbox_id,
                                lease_owner,
                                &format!("max attempts: {reason}"),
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
                                &reason,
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
                    "webhook failure settlement skipped: lease already reclaimed"
                );
                return Ok(Settlement::LeaseLost);
            }
            tx.commit().await.map_err(momo_db::DbError::from)?;
            Ok(settlement)
        }
        .await;

        match outcome {
            Ok(settlement) => settlement,
            Err(error) => {
                tracing::error!(outbox_id, error = %error, "webhook failure settlement failed");
                Settlement::Requeued
            }
        }
    }

    /// #6746: write (or advance) this delivery's log line. Best effort and
    /// outside the settlement: the line describes what happened, and a failure
    /// to write it must not change what the queue does.
    async fn record_log(
        &self,
        key: &LogKey,
        event_kind: &str,
        settlement: Settlement,
        http_status: Option<i32>,
        duration_ms: Option<i32>,
        class: Option<FailureClass>,
    ) {
        let outcome = match settlement {
            Settlement::Delivered => DeliveryOutcome::Delivered,
            Settlement::Requeued => DeliveryOutcome::Retrying,
            Settlement::Failed => DeliveryOutcome::Failed,
            Settlement::Skipped | Settlement::LeaseLost => DeliveryOutcome::Skipped,
        };
        let attempt = DeliveryAttempt {
            outbox_id: key.outbox_id,
            workspace_id: key.workspace_id,
            subscription_id: key.subscription_id,
            event_kind,
            event_id: key.event_id,
            redelivery_of: key.redelivery_of,
            is_test: key.is_test,
            outcome,
            attempts: key.attempts,
            http_status,
            duration_ms,
            failure_class: class,
        };
        let write = async {
            let mut conn = self.pool.acquire().await.map_err(momo_db::DbError::from)?;
            momo_webhook::record_delivery_attempt(&mut conn, &attempt).await
        };
        if let Err(error) = write.await {
            tracing::error!(
                outbox_id = key.outbox_id,
                subscription_id = %key.subscription_id,
                error = %error,
                "webhook delivery log write failed"
            );
        }
    }

    /// #6746: delete finished delivery rows and log lines past the retention
    /// window. Pending and in-flight rows are never named. Returns
    /// `(outbox rows, log lines)` removed.
    pub async fn purge_expired(&self) -> (u64, u64) {
        let retention = i64::try_from(self.config.retention.as_secs()).unwrap_or(i64::MAX);
        let mut rows = 0;
        for _ in 0..PURGE_MAX_BATCHES {
            match purge_finished_webhook_deliveries(&self.pool, retention, PURGE_BATCH).await {
                Ok(count) => {
                    rows += count;
                    if count < PURGE_BATCH as u64 {
                        break;
                    }
                }
                Err(error) => {
                    tracing::warn!(error = %error, "webhook delivery purge failed");
                    break;
                }
            }
        }
        let mut lines = 0;
        for _ in 0..PURGE_MAX_BATCHES {
            let purge = async {
                let mut conn = self.pool.acquire().await.map_err(momo_db::DbError::from)?;
                momo_webhook::purge_delivery_log(&mut conn, retention, PURGE_BATCH).await
            };
            match purge.await {
                Ok(count) => {
                    lines += count;
                    if count < PURGE_BATCH as u64 {
                        break;
                    }
                }
                Err(error) => {
                    tracing::warn!(error = %error, "webhook delivery log purge failed");
                    break;
                }
            }
        }
        if rows > 0 || lines > 0 {
            tracing::info!(
                rows,
                lines,
                "purged finished webhook deliveries past retention"
            );
        }
        (rows, lines)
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
            request_timeout_ms = self.config.request_timeout.as_millis() as u64,
            disable_rule = self.config.disable_rule.as_str(),
            "webhook sender starting"
        );
        // #6746: the one boot line that says a setting was corrected so a send
        // still in flight can never be reclaimed and sent twice.
        if let Some(correction) = &self.config.lease_correction {
            tracing::warn!(correction = %correction, "webhook sender lease corrected");
        }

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
        // #6746: the first purge tick is immediate, so a restart also purges.
        let mut purge_ticker = tokio::time::interval(PURGE_INTERVAL);
        purge_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tokio::pin!(shutdown);
        loop {
            tokio::select! {
                _ = &mut shutdown => break,
                _ = reclaim_ticker.tick() => {
                    self.reclaim_stuck().await;
                }
                _ = purge_ticker.tick() => {
                    self.purge_expired().await;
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

fn build_v1_envelope(
    workspace_id: Uuid,
    wire_kind: &str,
    occurrence_id: Option<Uuid>,
    event: &serde_json::Value,
    context: &serde_json::Value,
) -> serde_json::Value {
    let raw = &event["data"];
    let data = if wire_kind == momo_webhook::MESSAGE_CREATED_EVENT_KIND {
        let mut obj = serde_json::Map::new();
        for key in ["message_id", "channel_id", "seq"] {
            if let Some(value) = raw.get(key) {
                obj.insert(key.to_string(), value.clone());
            }
        }
        if let Some(body) = context
            .get("message_body")
            .filter(|value| value.is_string())
        {
            obj.insert("body".to_string(), body.clone());
        }
        serde_json::Value::Object(obj)
    } else if wire_kind == momo_webhook::APPROVAL_RESOLVED_EVENT_KIND {
        let mut obj = serde_json::Map::new();
        for key in ["approval_id", "channel_id", "result"] {
            if let Some(value) = raw.get(key) {
                obj.insert(key.to_string(), value.clone());
            }
        }
        serde_json::Value::Object(obj)
    } else if wire_kind == momo_webhook::SUBSCRIPTION_DISABLED_EVENT_KIND {
        let mut obj = serde_json::Map::new();
        for key in ["subscription_id", "reason"] {
            if let Some(value) = raw.get(key) {
                obj.insert(key.to_string(), value.clone());
            }
        }
        serde_json::Value::Object(obj)
    } else {
        raw.clone()
    };
    let channel_kind = context["channel_kind"].as_str().unwrap_or("public");
    let channel = if wire_kind == momo_webhook::SUBSCRIPTION_DISABLED_EVENT_KIND {
        None
    } else {
        raw.get("channel_id")
            .map(|id| serde_json::json!({"id":id,"kind":channel_kind}))
    };
    serde_json::json!({
        "schema": "oort.event.v1", "id": occurrence_id, "type": wire_kind,
        "workspace_id": workspace_id, "occurred_at": event["occurred_at"],
        "channel": channel,
        "actor": context["actor"], "origin": context["origin"], "seq": raw["seq"], "data": data,
    })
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
    /// The lease was gone before the row could be settled (or sent): another
    /// sender owns it now. Counted as skipped; no log line is written for it.
    LeaseLost,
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
            .find("self.check_delivery_eligibility(&scope, target.id)")
            .expect("DB eligibility double-check must stay in process()");
        let deliver_pos = source
            .find(".deliver_with(&url,")
            .expect("transport.deliver_with call must exist");
        let adapter_pos = source
            .find(".deliver_adapter(target.format, &url,")
            .expect("transport.deliver_adapter call must exist");
        assert!(
            scope_pos < check_pos && check_pos < deliver_pos && check_pos < adapter_pos,
            "scope extraction and DB eligibility double-check must precede transport.deliver"
        );
        assert!(
            source.contains("        if let Some(status) = result.delivered_status() {"),
            "verify_webhook_rust.sh red-proof audit anchor must stay intact"
        );
    }

    #[test]
    fn v1_message_created_omits_body_unless_context_supplies_it() {
        let ws = Uuid::from_u128(1);
        let occ = Uuid::from_u128(2);
        let msg = Uuid::from_u128(3);
        let ch = Uuid::from_u128(4);
        let raw_event = serde_json::json!({
            "occurred_at": "2026-12-20T00:00:00Z",
            "data": {
                "message_id": msg, "channel_id": ch, "seq": 9,
                "body": "FORGED_BODY_MARKER_7720"
            }
        });
        let off = build_v1_envelope(
            ws,
            momo_webhook::MESSAGE_CREATED_EVENT_KIND,
            Some(occ),
            &raw_event,
            &serde_json::json!({
                "actor": {"member_id": Uuid::from_u128(5), "kind": "human"},
                "origin": null,
                "message_body": null
            }),
        );
        assert!(
            !off.to_string().contains("FORGED_BODY_MARKER_7720"),
            "{off}"
        );
        assert_eq!(
            off["data"],
            serde_json::json!({"message_id": msg, "channel_id": ch, "seq": 9})
        );
        let on = build_v1_envelope(
            ws,
            momo_webhook::MESSAGE_CREATED_EVENT_KIND,
            Some(occ),
            &raw_event,
            &serde_json::json!({
                "actor": {"member_id": Uuid::from_u128(5), "kind": "human"},
                "origin": null,
                "message_body": "OPTED_IN_BODY_7720"
            }),
        );
        assert_eq!(on["data"]["body"], "OPTED_IN_BODY_7720");
    }

    #[test]
    fn v1_envelope_uses_context_channel_kind_and_defaults_to_public() {
        let (ws, occ, msg, ch) = (
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            Uuid::from_u128(3),
            Uuid::from_u128(4),
        );
        let raw_event = serde_json::json!({
            "occurred_at": "2026-12-20T00:00:00Z",
            "data": { "message_id": msg, "channel_id": ch, "seq": 1 }
        });
        let priv_env = build_v1_envelope(
            ws,
            "mention.created",
            Some(occ),
            &raw_event,
            &serde_json::json!({"actor": null, "origin": null, "channel_kind": "private"}),
        );
        assert_eq!(
            priv_env["channel"],
            serde_json::json!({"id": ch, "kind": "private"})
        );
        let default_env = build_v1_envelope(
            ws,
            "mention.created",
            Some(occ),
            &raw_event,
            &serde_json::json!({"actor": null, "origin": null}),
        );
        assert_eq!(
            default_env["channel"],
            serde_json::json!({"id": ch, "kind": "public"})
        );
    }

    #[test]
    fn v1_approval_resolved_and_subscription_disabled_keep_strict_allowlists() {
        let ws = Uuid::from_u128(1);
        let occ = Uuid::from_u128(2);
        let id = Uuid::from_u128(3);
        let ch = Uuid::from_u128(4);
        let ctx = serde_json::json!({"actor": null, "origin": null});
        let approval_env = build_v1_envelope(
            ws,
            momo_webhook::APPROVAL_RESOLVED_EVENT_KIND,
            Some(occ),
            &serde_json::json!({
                "occurred_at": "2026-12-20T00:00:00Z",
                "data": {
                    "approval_id": id, "channel_id": ch, "result": "approved",
                    "body": "FORGED_APPROVAL_BODY_7734", "decision_reason": "FORGED_FREE_TEXT_7734"
                }
            }),
            &ctx,
        );
        assert_eq!(
            approval_env["data"],
            serde_json::json!({"approval_id": id, "channel_id": ch, "result": "approved"})
        );
        assert!(!approval_env
            .to_string()
            .contains("FORGED_APPROVAL_BODY_7734"));
        assert!(!approval_env.to_string().contains("FORGED_FREE_TEXT_7734"));

        let disabled_env = build_v1_envelope(
            ws,
            momo_webhook::SUBSCRIPTION_DISABLED_EVENT_KIND,
            Some(occ),
            &serde_json::json!({
                "occurred_at": "2026-12-20T00:00:00Z",
                "data": {
                    "subscription_id": id, "reason": "destination_gone",
                    "channel_id": ch, "url": "https://forged.example/path",
                    "signing_val": "FORGED_SIGNING_VAL_7734"
                }
            }),
            &ctx,
        );
        assert_eq!(
            disabled_env["data"],
            serde_json::json!({"subscription_id": id, "reason": "destination_gone"})
        );
        assert!(disabled_env["channel"].is_null());
        assert!(!disabled_env.to_string().contains("forged.example"));
        assert!(!disabled_env.to_string().contains("FORGED_SIGNING_VAL_7734"));
    }
}
