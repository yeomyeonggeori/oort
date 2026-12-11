//! Per-subscription outbound pacing (ADR-0233 D9/D10 / #6714).
//!
//! * Slack Incoming Webhooks allow ~1 message/second per channel (short bursts
//!   allowed) and return `429` + `Retry-After`.
//! * Discord Webhooks publish no fixed global number and instruct callers to
//!   pace dynamically using `X-RateLimit-Remaining`, `X-RateLimit-Reset-After`,
//!   and `429` `Retry-After` / `retry_after`.
//!
//! [`SubscriptionPacer`] keeps an independent `next_allowed_at` slot per
//! subscription so a throttled or rate-limited destination never stalls another
//! subscription. Short waits (≤ `max_inline_wait`) sleep inline to smooth small
//! bursts; longer cooldowns (e.g. a 30s `Retry-After`) defer the outbox row
//! without burning an attempt or blocking the drain loop.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use tokio::time::Instant;
use uuid::Uuid;

/// Hard cap on tracked entries to keep memory bounded across deleted
/// subscriptions. Expired entries are pruned once the map grows past this mark.
const PRUNE_THRESHOLD: usize = 4_096;

/// What the sender should do before firing one HTTP request for a subscription.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaceDecision {
    /// Proceed immediately; the slot for `min_interval` is already reserved.
    Proceed,
    /// Sleep `wait` inline before sending; the slot is already reserved from
    /// the post-sleep wake instant.
    WaitInline(Duration),
    /// Cooldown exceeds `max_inline_wait`; defer the outbox row by
    /// `delay_seconds` instead of stalling the worker loop.
    Defer { delay_seconds: i64 },
}

/// Thread-safe per-subscription pacing state.
pub struct SubscriptionPacer {
    next_allowed: Mutex<HashMap<Uuid, Instant>>,
    min_interval: Duration,
    max_inline_wait: Duration,
}

impl SubscriptionPacer {
    pub fn new(min_interval: Duration, max_inline_wait: Duration) -> Self {
        Self {
            next_allowed: Mutex::new(HashMap::new()),
            min_interval,
            max_inline_wait,
        }
    }

    /// Decide whether a delivery for `subscription_id` can proceed now, wait
    /// briefly inline, or defer back to `outbox`.
    ///
    /// * `apply_base_interval`: `true` for `slack`/`discord` (enforces
    ///   `min_interval` between consecutive deliveries to the same destination);
    ///   `false` for `oort` (preserves legacy cadence while still honoring any
    ///   recorded `429` cooldown).
    pub fn plan(
        &self,
        subscription_id: Uuid,
        now: Instant,
        apply_base_interval: bool,
    ) -> PaceDecision {
        let mut map = self
            .next_allowed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map.len() > PRUNE_THRESHOLD {
            map.retain(|_, deadline| *deadline > now);
        }

        let interval = if apply_base_interval {
            self.min_interval
        } else {
            Duration::ZERO
        };

        let existing = map.get(&subscription_id).copied();
        match existing {
            Some(deadline) if deadline > now => {
                let wait = deadline.saturating_duration_since(now);
                if wait <= self.max_inline_wait {
                    // Reserve the next slot starting from when this request will
                    // actually fire so back-to-back callers space evenly.
                    if !interval.is_zero() {
                        map.insert(subscription_id, deadline + interval);
                    }
                    PaceDecision::WaitInline(wait)
                } else {
                    let delay_seconds = ceil_seconds(wait).clamp(1, 3_600);
                    PaceDecision::Defer { delay_seconds }
                }
            }
            _ => {
                if !interval.is_zero() {
                    map.insert(subscription_id, now + interval);
                } else {
                    map.remove(&subscription_id);
                }
                PaceDecision::Proceed
            }
        }
    }

    /// Push `subscription_id`'s next allowed send time forward by `delay`
    /// (called after a `429 Retry-After` or Discord `X-RateLimit-Remaining: 0`
    /// + `X-RateLimit-Reset-After`). Never shortens an existing longer wait.
    pub fn observe_delay(&self, subscription_id: Uuid, now: Instant, delay: Duration) {
        if delay.is_zero() {
            return;
        }
        let mut map = self
            .next_allowed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map.len() > PRUNE_THRESHOLD {
            map.retain(|_, deadline| *deadline > now);
        }
        let target = now + delay;
        map.entry(subscription_id)
            .and_modify(|existing| {
                if target > *existing {
                    *existing = target;
                }
            })
            .or_insert(target);
    }
}

fn ceil_seconds(duration: Duration) -> i64 {
    let secs = duration.as_secs();
    let bumped = if duration.subsec_nanos() > 0 {
        secs.saturating_add(1)
    } else {
        secs
    };
    i64::try_from(bumped).unwrap_or(3_600)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paces_consecutive_sends_per_subscription_without_affecting_other_subscriptions() {
        let pacer = SubscriptionPacer::new(Duration::from_secs(1), Duration::from_secs(2));
        let sub_a = Uuid::from_u128(1);
        let sub_b = Uuid::from_u128(2);
        let t0 = Instant::now();

        // First delivery for sub_a proceeds immediately and reserves [t0, t0+1s].
        assert_eq!(pacer.plan(sub_a, t0, true), PaceDecision::Proceed);
        // Second delivery for sub_a at t0+200ms waits 800ms inline and advances deadline to t0+2s.
        assert_eq!(
            pacer.plan(sub_a, t0 + Duration::from_millis(200), true),
            PaceDecision::WaitInline(Duration::from_millis(800))
        );
        // Meanwhile sub_b is completely independent and proceeds immediately.
        assert_eq!(
            pacer.plan(sub_b, t0 + Duration::from_millis(200), true),
            PaceDecision::Proceed
        );
    }

    #[test]
    fn long_rate_limit_cooldown_defers_instead_of_stalling_inline() {
        let pacer = SubscriptionPacer::new(Duration::from_secs(1), Duration::from_secs(2));
        let sub_a = Uuid::from_u128(10);
        let sub_b = Uuid::from_u128(20);
        let t0 = Instant::now();

        pacer.observe_delay(sub_a, t0, Duration::from_millis(7_200));
        assert_eq!(
            pacer.plan(sub_a, t0, true),
            PaceDecision::Defer { delay_seconds: 8 }
        );
        // Other subscriptions remain unblocked.
        assert_eq!(pacer.plan(sub_b, t0, true), PaceDecision::Proceed);
        // Once the cooldown expires, sub_a proceeds again.
        assert_eq!(
            pacer.plan(sub_a, t0 + Duration::from_secs(8), true),
            PaceDecision::Proceed
        );
    }

    #[test]
    fn oort_format_skips_base_interval_unless_rate_limited() {
        let pacer = SubscriptionPacer::new(Duration::from_secs(1), Duration::from_secs(2));
        let sub = Uuid::from_u128(30);
        let t0 = Instant::now();

        assert_eq!(pacer.plan(sub, t0, false), PaceDecision::Proceed);
        assert_eq!(
            pacer.plan(sub, t0 + Duration::from_millis(1), false),
            PaceDecision::Proceed
        );
        // After a 429 cooldown, even oort honors the delay.
        pacer.observe_delay(sub, t0, Duration::from_secs(10));
        assert_eq!(
            pacer.plan(sub, t0, false),
            PaceDecision::Defer { delay_seconds: 10 }
        );
    }

    #[test]
    fn zero_inline_wait_defers_same_subscription_burst_without_blocking_other_tenants() {
        let pacer = SubscriptionPacer::new(Duration::from_secs(1), Duration::ZERO);
        let sub_a = Uuid::from_u128(40);
        let sub_b = Uuid::from_u128(41);
        let t0 = Instant::now();

        assert_eq!(pacer.plan(sub_a, t0, true), PaceDecision::Proceed);
        // Back-to-back row for sub_a defers instead of sleeping inline.
        assert_eq!(
            pacer.plan(sub_a, t0 + Duration::from_millis(5), true),
            PaceDecision::Defer { delay_seconds: 1 }
        );
        // Unrelated tenant sub_b proceeds with zero delay.
        assert_eq!(
            pacer.plan(sub_b, t0 + Duration::from_millis(5), true),
            PaceDecision::Proceed
        );
    }
}
