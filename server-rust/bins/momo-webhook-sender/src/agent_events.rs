//! ADR-0162 증보 12 (#6767) — the event-subscription drain: the first verification
//! and every `oort.work_waiting` delivery.
//!
//! Every outbound request is preceded, **each time**, by [`vet_and_pin`]: the
//! address rules, a fresh resolution that refuses any non-public answer, and a
//! connection pinned to the one checked address (`resolve_to_addrs`, no
//! redirects, no proxy). Before each delivery the subscription's connection is
//! re-read under every EV2 ① condition. Nothing here claims or produces an
//! outbox row, and nothing reaches the realtime server.

use std::net::SocketAddr;
use std::time::Duration;

use chrono::Utc;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{DbError, PgPool};
use momo_webhook::agent_events::{
    self as events, classify_event_status, decide_event_send, event_backoff, event_body,
    open_signing_secret, standard_webhook_signature, verification_body, verification_echo_matches,
    vet_and_pin, DeliveryEffect, EventAttempt, EventClaim, SendDecision, SendInput,
    SUBSCRIPTION_ID_HEADER,
};
use momo_webhook::{HostResolver, OutboundUrl, SystemHostResolver};
use serde_json::json;

/// The install switch and allowlist, read from the same variables as the api.
#[derive(Debug, Clone, Default)]
pub struct EventSenderConfig {
    pub enabled: bool,
    pub allowed_hosts: Vec<String>,
    pub master_key: String,
    pub batch_size: i64,
    pub cooldown: Duration,
    pub urgent_gap: Duration,
    pub poll_interval: Duration,
}

impl EventSenderConfig {
    pub fn from_env(master_key: &str) -> EventSenderConfig {
        let read = |key: &str| std::env::var(key).ok();
        EventSenderConfig {
            enabled: read("MOMO_AGENT_PORT_EVENTS_ENABLED")
                .as_deref()
                .map(str::trim)
                == Some("true"),
            allowed_hosts: events::parse_allowed_hosts(
                &read("MOMO_AGENT_PORT_EVENTS_ALLOWED_HOSTS").unwrap_or_default(),
            ),
            master_key: master_key.to_string(),
            batch_size: 50,
            cooldown: Duration::from_secs(60),
            urgent_gap: Duration::from_secs(10),
            // As often as the doorbells are looked at. It is most of what this side adds to a call: a look a second cost a call
            // half a second on average, and up to a whole one (#8092).
            poll_interval: Duration::from_millis(300),
        }
    }
}

/// What the far side answered. `status: None` = nothing measurable came back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransportAnswer {
    pub status: Option<u16>,
    pub body: Vec<u8>,
    pub timed_out: bool,
}

/// The seam a test replaces. It receives an address that was already vetted and
/// the finished headers and bytes — never the secret.
#[allow(async_fn_in_trait)]
pub trait EventTransport: Send + Sync {
    async fn post(
        &self,
        url: &OutboundUrl,
        pinned: SocketAddr,
        headers: &[(&'static str, String)],
        body: &[u8],
    ) -> TransportAnswer;
}

/// Bytes read back from a receiver: enough for a verification echo, no more.
const MAX_ANSWER_BYTES: usize = 4 * 1024;

/// The real hop: pinned, redirect-refusing, proxy-free.
pub struct PinnedEventTransport {
    pub timeout: Duration,
}

impl EventTransport for PinnedEventTransport {
    async fn post(
        &self,
        url: &OutboundUrl,
        pinned: SocketAddr,
        headers: &[(&'static str, String)],
        body: &[u8],
    ) -> TransportAnswer {
        let client = match reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(self.timeout)
            .resolve_to_addrs(&url.host, &[pinned])
            .build()
        {
            Ok(client) => client,
            Err(_) => {
                return TransportAnswer {
                    status: None,
                    body: Vec::new(),
                    timed_out: false,
                }
            }
        };
        let mut request = client.post(&url.absolute).body(body.to_vec());
        for (name, value) in headers {
            request = request.header(*name, value);
        }
        match request.send().await {
            Ok(mut response) => {
                let status = response.status().as_u16();
                let mut answer = Vec::new();
                while let Ok(Some(chunk)) = response.chunk().await {
                    let room = MAX_ANSWER_BYTES.saturating_sub(answer.len());
                    answer.extend_from_slice(&chunk[..chunk.len().min(room)]);
                    if answer.len() >= MAX_ANSWER_BYTES {
                        break;
                    }
                }
                TransportAnswer {
                    status: Some(status),
                    body: answer,
                    timed_out: false,
                }
            }
            Err(error) => TransportAnswer {
                status: None,
                body: Vec::new(),
                timed_out: error.is_timeout(),
            },
        }
    }
}

/// Signed headers for one request (Standard Webhooks + the subscription id).
pub fn signed_headers(
    key: &[u8],
    webhook_id: &str,
    subscription_id: &str,
    body: &[u8],
) -> Vec<(&'static str, String)> {
    let timestamp = Utc::now().timestamp();
    vec![
        ("Content-Type", "application/json".to_string()),
        ("User-Agent", "oort-agent-events/1".to_string()),
        ("webhook-id", webhook_id.to_string()),
        ("webhook-timestamp", timestamp.to_string()),
        (
            "webhook-signature",
            standard_webhook_signature(key, webhook_id, timestamp, body),
        ),
        (SUBSCRIPTION_ID_HEADER, subscription_id.to_string()),
    ]
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct EventDrainStats {
    pub verified: usize,
    pub verify_failed: usize,
    pub claimed: usize,
    pub sent: usize,
    pub failed: usize,
    pub capped: usize,
    pub advanced: usize,
}

pub struct EventSignalWorker<T: EventTransport, R: HostResolver> {
    pool: PgPool,
    transport: T,
    resolver: R,
    config: EventSenderConfig,
}

impl<T: EventTransport> EventSignalWorker<T, SystemHostResolver> {
    pub fn new(pool: PgPool, transport: T, config: EventSenderConfig) -> Self {
        EventSignalWorker {
            pool,
            transport,
            resolver: SystemHostResolver,
            config,
        }
    }
}

impl<T: EventTransport, R: HostResolver> EventSignalWorker<T, R> {
    /// Test seam: a resolver that answers differently on each call (EV-T10).
    pub fn with_resolver(
        pool: PgPool,
        transport: T,
        resolver: R,
        config: EventSenderConfig,
    ) -> Self {
        EventSignalWorker {
            pool,
            transport,
            resolver,
            config,
        }
    }

    /// One pass. With the install switch off nothing is read or sent — not even
    /// through an existing subscription (EV8).
    pub async fn drain_once(&self) -> Result<EventDrainStats, DbError> {
        let mut stats = EventDrainStats::default();
        if !self.config.enabled {
            return Ok(stats);
        }
        self.verify_pending(&mut stats).await?;
        {
            let mut tx = self.pool.begin().await.map_err(DbError::from)?;
            events::delete_expired_subscriptions(&mut tx).await?;
            tx.commit().await.map_err(DbError::from)?;
        }
        let mut tx = self.pool.begin().await.map_err(DbError::from)?;
        let claims = events::claim_event_batch(
            &mut tx,
            self.config.batch_size,
            self.config.cooldown.as_millis() as i64,
        )
        .await?;
        stats.claimed = claims.len();
        let now = Utc::now();
        let mut to_send = Vec::new();
        for claim in claims {
            let open = |gap: Duration| {
                claim
                    .window_started_at
                    .and_then(|started| {
                        chrono::TimeDelta::from_std(gap)
                            .ok()
                            .map(|w| now < started + w)
                    })
                    .unwrap_or(false)
            };
            let decision = decide_event_send(SendInput {
                new_events: claim.inbox_last_seq > claim.last_seen_inbox_seq,
                new_wake_event: claim.has_new_wake,
                new_job_event: claim.has_new_job,
                pending_trailing: claim.pending_trailing,
                window_open: open(self.config.cooldown),
                urgent_gap_open: open(self.config.urgent_gap.min(self.config.cooldown)),
                sent_last_hour: claim.sent_last_hour,
                sent_last_day: claim.sent_last_day,
            });
            match decision {
                SendDecision::Send => {
                    events::consume_for_send_in_tx(&mut tx, &claim).await?;
                    to_send.push(claim);
                }
                SendDecision::Capped => {
                    events::settle_without_send_in_tx(&mut tx, &claim, decision).await?;
                    stats.capped += 1;
                    self.audit_in(&mut tx, &claim, "agent_port.events.cap_reached", json!({}))
                        .await?;
                }
                SendDecision::MarkTrailing | SendDecision::AdvanceOnly => {
                    events::settle_without_send_in_tx(&mut tx, &claim, decision).await?;
                    stats.advanced += 1;
                }
                SendDecision::Defer | SendDecision::Idle => {}
            }
        }
        tx.commit().await.map_err(DbError::from)?;
        for claim in to_send {
            if self.deliver(&claim).await {
                stats.sent += 1;
            } else {
                stats.failed += 1;
            }
        }
        Ok(stats)
    }

    pub async fn run(&self, shutdown: impl std::future::Future<Output = ()>) {
        if !self.config.enabled {
            tracing::info!("agent port event drain idle (MOMO_AGENT_PORT_EVENTS_ENABLED!=true)");
            shutdown.await;
            return;
        }
        let mut ticker = tokio::time::interval(self.config.poll_interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tokio::pin!(shutdown);
        loop {
            tokio::select! {
                _ = &mut shutdown => break,
                _ = ticker.tick() => {}
            }
            if let Err(error) = self.drain_once().await {
                tracing::error!(error = %error, "agent port event drain failed");
            }
        }
    }

    async fn verify_pending(&self, stats: &mut EventDrainStats) -> Result<(), DbError> {
        let claims = {
            let mut conn = self.pool.acquire().await.map_err(DbError::from)?;
            events::claim_verifications(&mut conn, self.config.batch_size).await?
        };
        for claim in claims {
            let outcome = self.verify_one(&claim).await;
            let mut conn = self.pool.acquire().await.map_err(DbError::from)?;
            match outcome {
                Ok(()) => {
                    stats.verified += 1;
                    events::record_verification_result(&mut conn, claim.id, true, None).await?;
                }
                Err(reason) => {
                    stats.verify_failed += 1;
                    events::record_verification_result(&mut conn, claim.id, false, Some(reason))
                        .await?;
                }
            }
        }
        Ok(())
    }

    /// EV3: a signed, one-shot challenge; success is a 2xx whose JSON echoes it.
    async fn verify_one(&self, claim: &events::VerificationClaim) -> Result<(), &'static str> {
        let key = open_signing_secret(&claim.secret_sealed, &self.config.master_key)
            .map_err(|_| "challenge_failed")?;
        let (url, pinned) = vet_and_pin(
            &claim.callback_url,
            &self.config.allowed_hosts,
            &self.resolver,
        )
        .await
        .map_err(|_| "address_refused")?;
        let body = verification_body(&claim.challenge);
        let headers = signed_headers(
            &key,
            &events::new_message_id(),
            &claim.subscription_id,
            &body,
        );
        let answer = self.transport.post(&url, pinned, &headers, &body).await;
        match answer.status {
            None if answer.timed_out => Err("timeout"),
            None => Err("challenge_failed"),
            Some(300..=399) => Err("redirect"),
            Some(200..=299) if verification_echo_matches(&answer.body, &claim.challenge) => Ok(()),
            Some(200..=299) => Err("challenge_failed"),
            Some(_) => Err("http_status"),
        }
    }

    /// One delivery with bounded retries. Same `eventId` (== `webhook-id`) on
    /// every attempt; a fresh timestamp and signature each time (EV2 ⑤).
    async fn deliver(&self, claim: &EventClaim) -> bool {
        let Ok(key) = open_signing_secret(&claim.secret_sealed, &self.config.master_key) else {
            self.finish(claim, "sealed_box_invalid", DeliveryEffect::Failed)
                .await;
            return false;
        };
        let event_id = events::new_event_id();
        let body = event_body(&event_id, Utc::now());
        let mut last = "abandoned".to_string();
        for attempt in 0..=events::SEND_RETRIES {
            // EV6: the connection must still be live right before every request, and
            // the secret still the one that signs (EV4).
            let live = async {
                let mut conn = self.pool.acquire().await.map_err(DbError::from)?;
                events::subscription_still_live(
                    &mut conn,
                    claim.workspace_id,
                    claim.connection_id,
                    &claim.subscription_id,
                    &claim.secret_sealed,
                )
                .await
            };
            if !matches!(live.await, Ok(true)) {
                return false;
            }
            let (url, pinned) = match vet_and_pin(
                &claim.callback_url,
                &self.config.allowed_hosts,
                &self.resolver,
            )
            .await
            {
                Ok(vetted) => vetted,
                Err(refusal) => {
                    self.audit(
                        claim,
                        "agent_port.events.address_refused",
                        json!({"reason": refusal.code()}),
                    )
                    .await;
                    self.finish(claim, "address_refused", DeliveryEffect::Failed)
                        .await;
                    return false;
                }
            };
            let headers = signed_headers(&key, &event_id, &claim.subscription_id, &body);
            let answer = self.transport.post(&url, pinned, &headers, &body).await;
            let verdict = match answer.status {
                Some(status) => classify_event_status(status),
                None if answer.timed_out => EventAttempt::Retry("timeout".into()),
                None => EventAttempt::Retry("transport".into()),
            };
            match verdict {
                EventAttempt::Delivered(status) => {
                    self.finish(claim, &format!("ok_{status}"), DeliveryEffect::Delivered)
                        .await;
                    return true;
                }
                EventAttempt::Gone => {
                    self.audit(claim, "agent_port.events.gone", json!({})).await;
                    self.finish(claim, "gone_410", DeliveryEffect::Gone).await;
                    return false;
                }
                EventAttempt::TooLarge => {
                    last = "http_413".into();
                    break;
                }
                EventAttempt::GiveUp(label) => {
                    last = label;
                    break;
                }
                EventAttempt::Retry(label) => {
                    last = label;
                    if attempt < events::SEND_RETRIES {
                        tokio::time::sleep(event_backoff(attempt)).await;
                    }
                }
            }
        }
        self.audit(
            claim,
            "agent_port.events.delivery_failed",
            json!({"result": last}),
        )
        .await;
        self.finish(claim, &last, DeliveryEffect::Failed).await;
        false
    }

    async fn finish(&self, claim: &EventClaim, result: &str, effect: DeliveryEffect) {
        let write = async {
            let mut conn = self.pool.acquire().await.map_err(DbError::from)?;
            events::record_event_delivery(&mut conn, claim, result, effect).await
        };
        match write.await {
            Ok(true) => {
                self.audit(claim, "agent_port.events.suspended", json!({}))
                    .await
            }
            Ok(false) => {}
            Err(error) => {
                tracing::error!(error = %error, "agent port event delivery record failed")
            }
        }
    }

    async fn audit(&self, claim: &EventClaim, action: &str, detail: serde_json::Value) {
        let write = async {
            let mut conn = self.pool.acquire().await.map_err(DbError::from)?;
            self.audit_in(&mut conn, claim, action, detail).await
        };
        if let Err(error) = write.await {
            tracing::error!(error = %error, "agent port event audit write failed");
        }
    }

    /// Audit lines name the host only — never the path, the secret or a body.
    async fn audit_in(
        &self,
        conn: &mut momo_db::PgConnection,
        claim: &EventClaim,
        action: &str,
        mut detail: serde_json::Value,
    ) -> Result<(), DbError> {
        detail["host"] = json!(events::callback_host(&claim.callback_url));
        write_audit(
            conn,
            &AuditEntry::new(claim.workspace_id, action)
                .target("hosted_agent_connection", claim.connection_id)
                .with_schema(&format!("momo.{action}.v1"), detail),
        )
        .await
        .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// EV2 ⑤ · EV-T1 ⑤: every request carries the three Standard Webhooks headers
    /// and the subscription id, and the signature verifies over id.timestamp.body.
    #[test]
    fn every_request_is_signed_with_the_standard_headers() {
        let key = vec![5u8; 32];
        let body = event_body("evt_x", Utc::now());
        let headers = signed_headers(&key, "evt_x", "sub_y", &body);
        let get = |name: &str| {
            headers
                .iter()
                .find(|(n, _)| *n == name)
                .map(|(_, v)| v.clone())
        };
        assert_eq!(get("webhook-id").as_deref(), Some("evt_x"));
        assert_eq!(get(SUBSCRIPTION_ID_HEADER).as_deref(), Some("sub_y"));
        let timestamp: i64 = get("webhook-timestamp").unwrap().parse().unwrap();
        let signature = get("webhook-signature").unwrap();
        assert_eq!(
            signature,
            standard_webhook_signature(&key, "evt_x", timestamp, &body)
        );
        assert!(signature.starts_with("v1,"));
        // No header carries a secret envelope.
        assert!(headers
            .iter()
            .all(|(_, v)| !v.contains(events::SECRET_PREFIX)));
    }

    /// EV8: with the install switch unset the config is closed.
    #[test]
    fn the_sender_switch_defaults_off() {
        let config = EventSenderConfig::default();
        assert!(!config.enabled);
        assert!(config.allowed_hosts.is_empty());
    }
}
