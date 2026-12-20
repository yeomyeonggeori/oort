//! Content-free dead-man's switch schedule and duplicate-send gate
//! (ADR-0234 D4 · P4 · #7835).
//!
//! Separate from `AlertMonitor`: owns no URL, token, workspace metadata,
//! network client, or database handle. Defaults to off; callers inject any
//! positive interval so env names and interval defaults stay out of scope.

use std::{future::Future, time::Duration};
use tokio::{sync::watch, time::Instant};

use crate::alert_sender::is_stopped;

/// Content-free liveness pulse: zero body bytes, URL, token, or workspace info.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EmptyPulse;

impl EmptyPulse {
    pub const fn body(&self) -> &'static [u8] {
        b""
    }
}

/// Outcome of one virtual-clock dead-man's switch tick.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PulseOutcome {
    Skipped,
    Sent,
    Failed,
}

/// Independent time and deduplication gate for the dead-man's switch.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct DeadmanGate {
    enabled: bool,
    interval: Option<Duration>,
    last_attempt: Option<Instant>,
}

impl DeadmanGate {
    pub const fn disabled() -> Self {
        Self {
            enabled: false,
            interval: None,
            last_attempt: None,
        }
    }

    pub fn new(enabled: bool, interval: Option<Duration>) -> Self {
        let interval = interval.filter(|d| !d.is_zero());
        Self {
            enabled: enabled && interval.is_some(),
            interval,
            last_attempt: None,
        }
    }

    pub fn is_active(&self) -> bool {
        self.enabled && self.interval.is_some_and(|d| !d.is_zero())
    }

    pub fn disable(&mut self) {
        self.enabled = false;
    }

    pub fn is_due(&self, now: Instant) -> bool {
        let Some(interval) = self.interval.filter(|d| self.enabled && !d.is_zero()) else {
            return false;
        };
        match self.last_attempt {
            None => true,
            Some(last) => now.saturating_duration_since(last) >= interval,
        }
    }

    pub fn should_send(&self, now: Instant, stop: &watch::Receiver<bool>) -> bool {
        !is_stopped(stop) && self.is_due(now)
    }

    pub async fn step_until<F, Fut>(
        &mut self,
        now: Instant,
        stop: &watch::Receiver<bool>,
        mut send: F,
    ) -> PulseOutcome
    where
        F: FnMut(EmptyPulse) -> Fut,
        Fut: Future<Output = bool>,
    {
        if !self.should_send(now, stop) {
            return PulseOutcome::Skipped;
        }
        self.last_attempt = Some(now);
        let ok = send(EmptyPulse).await;
        tracing::info!(result = if ok { "sent" } else { "failed" }, "deadman_pulse");
        if ok {
            PulseOutcome::Sent
        } else {
            PulseOutcome::Failed
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{PulseOutcome::*, *};
    use crate::alert_gate::{AlertGate, Observation::Normal as Nm, SUSTAIN};
    use crate::alert_monitor::{observe_and_send_until, MonitorKind};
    use crate::alert_probe::{AlertKind, Probe};
    use crate::alert_status::StatusKind as Sk;
    use crate::config::SenderConfig;
    use crate::delivery::{DeliveryResult as Dr, WebhookTransport};
    use momo_db::InstallationAlertEvent as E;
    use momo_webhook::{validated_url_for_format as vet, OutboundUrl, SubscriptionFormat::Oort};
    use std::sync::Mutex;
    use tracing_subscriber::fmt::MakeWriter;

    type Rx = watch::Receiver<bool>;
    const OK_ST: [(Sk, crate::alert_gate::Observation); 2] =
        [(Sk::SchedulerOverdue, Nm), (Sk::StorageFailing, Nm)];

    fn alert_cfg(on: bool) -> SenderConfig {
        let mut c = SenderConfig::for_target("postgres://u:pw@db/m", "mk-7835");
        c.alert_enabled = on;
        c.alert_url = Some("https://alerts.example.invalid/ep-7835".into());
        c.alert_status_url = Some("http://status.internal.invalid/st-7835".into());
        c.alert_status_token = Some("st-hdr-7835".into());
        c
    }

    async fn tick(g: &mut DeadmanGate, at: Instant, rx: &Rx, n: &mut usize) -> PulseOutcome {
        let send = |_| {
            *n += 1;
            async { true }
        };
        g.step_until(at, rx, send).await
    }

    async fn alert_step(
        g: &mut AlertGate<MonitorKind>,
        c: &SenderConfig,
        ab: bool,
        at: Instant,
        stop: &mut Rx,
    ) -> Vec<E> {
        let p = [Probe {
            kind: AlertKind::RelayLagging,
            reading: Ok(ab),
        }];
        observe_and_send_until(g, c, &p, OK_ST, at, stop, |_, _| async { true }).await
    }

    struct MockTransport(Mutex<usize>);
    impl WebhookTransport for MockTransport {
        async fn deliver(&self, _: &OutboundUrl, _: &str, _: &str, _: &str, _: &[u8]) -> Dr {
            *self.0.lock().unwrap() += 1;
            Dr::Ok(200)
        }
    }

    #[tokio::test]
    async fn default_off_and_four_alert_deadman_combinations_stay_independent() {
        let (_tx, mut stop) = watch::channel(false);
        let (t0, iv) = (Instant::now(), Duration::from_secs(60));
        let at = |s| t0 + Duration::from_secs(s);
        let off = [
            DeadmanGate::default(),
            DeadmanGate::new(false, Some(iv)),
            DeadmanGate::new(true, Some(Duration::ZERO)),
            DeadmanGate::new(true, None),
        ];
        for mut g in off {
            assert!(!g.is_active());
            let mut n = 0;
            for s in [0, 60, 120, 600] {
                assert_eq!(tick(&mut g, at(s), &stop, &mut n).await, Skipped);
            }
            assert_eq!(n, 0);
        }
        let mut matrix = Vec::new();
        for (a_on, d_on) in [(false, false), (false, true), (true, false), (true, true)] {
            let (c, mut ag, mut dg) = (
                alert_cfg(a_on),
                AlertGate::new(SUSTAIN),
                DeadmanGate::new(d_on, Some(iv)),
            );
            assert_eq!(dg.is_active(), d_on);
            let (mut ac, mut dc) = (0usize, 0usize);
            for s in [0, 60, 120] {
                ac += alert_step(&mut ag, &c, true, at(s), &mut stop).await.len();
                let _ = tick(&mut dg, at(s), &stop, &mut dc).await;
            }
            matrix.push((a_on, d_on, ac, dc));
        }
        assert_eq!(
            matrix,
            [
                (false, false, 0, 0),
                (false, true, 0, 3),
                (true, false, 1, 0),
                (true, true, 1, 3)
            ]
        );
    }

    #[tokio::test]
    async fn two_periods_dedup_same_instant_and_zero_after_stop_or_shutdown() {
        let (t0, iv) = (Instant::now(), Duration::from_secs(60));
        let at = |s| t0 + Duration::from_secs(s);
        let (tx, rx) = watch::channel(false);
        let (mut g, mut n) = (DeadmanGate::new(true, Some(iv)), 0);
        for (s, w) in [
            (0, Sent),
            (0, Skipped),
            (59, Skipped),
            (60, Sent),
            (60, Skipped),
            (30, Skipped),
            (119, Skipped),
        ] {
            assert_eq!(tick(&mut g, at(s), &rx, &mut n).await, w, "at {s}s");
        }
        assert_eq!(n, 2);
        let _ = tx.send(true);
        for s in [120, 180, 360] {
            assert_eq!(tick(&mut g, at(s), &rx, &mut n).await, Skipped);
        }
        let (tx2, rx2) = watch::channel(false);
        let (mut g2, mut n2) = (DeadmanGate::new(true, Some(iv)), 0);
        assert_eq!(tick(&mut g2, at(0), &rx2, &mut n2).await, Sent);
        drop(tx2);
        assert_eq!(tick(&mut g2, at(120), &rx2, &mut n2).await, Skipped);
        let ((_t3, rx3), (_t4, rx4)) = (watch::channel(false), watch::channel(true));
        let (mut g3, mut g4, mut n3, mut n4) = (
            DeadmanGate::new(true, Some(iv)),
            DeadmanGate::new(true, Some(iv)),
            0,
            0,
        );
        g3.disable();
        assert!(!g3.is_active() && tick(&mut g3, at(0), &rx3, &mut n3).await == Skipped);
        assert_eq!(tick(&mut g4, at(0), &rx4, &mut n4).await, Skipped);
        assert_eq!((n, n2, n3, n4), (2, 1, 0, 0));
    }

    #[tokio::test]
    async fn content_free_zero_leaks_failure_isolation_and_zero_network() {
        let logs: &'static Mutex<Vec<u8>> = Box::leak(Box::default());
        let sub = tracing_subscriber::fmt().with_writer(move || logs.make_writer());
        let _g = tracing::subscriber::set_default(sub.with_ansi(false).finish());
        let (c, t0) = (alert_cfg(true), Instant::now());
        let at = |s| t0 + Duration::from_secs(s);
        let (_tx, mut stop) = watch::channel(false);
        let mut dm = DeadmanGate::new(true, Some(Duration::from_secs(60)));
        let (mut ag, normal) = (AlertGate::new(SUSTAIN), MockTransport(Mutex::new(0)));
        let dst = vet("https://hooks.example.invalid/ws-7835", Oort, false).unwrap();
        let (mut bodies, mut fired) = (Vec::new(), Vec::new());
        let steps = [
            (0, true, Failed),
            (0, true, Skipped),
            (60, true, Failed),
            (120, true, Failed),
            (180, false, Failed),
        ];
        for (s, ab, want) in steps {
            let out = dm
                .step_until(at(s), &stop, |p| {
                    bodies.push(p.body().to_vec());
                    async { false }
                })
                .await;
            assert_eq!(out, want);
            let dr = normal
                .deliver(&dst, "d-1", "message.created", "ws-7835", b"{}")
                .await;
            assert_eq!(dr, Dr::Ok(200));
            fired.extend(alert_step(&mut ag, &c, ab, at(s), &mut stop).await);
        }
        assert!(bodies.len() == 4 && bodies.iter().all(|b| b.is_empty()));
        assert_eq!(
            (*normal.0.lock().unwrap(), fired),
            (5, vec![E::RelayLagging, E::RelayRecovered])
        );
        let txt = String::from_utf8(logs.lock().unwrap().clone()).unwrap();
        let dbg = format!("{dm:?} {:?}", EmptyPulse);
        let leaks = "ep-7835 st-7835 st-hdr-7835 mk-7835 ws-7835 alerts.example.invalid workspace_id channel_id";
        assert!(leaks
            .split(' ')
            .all(|w| !txt.contains(w) && !dbg.contains(w)));
        let (prod, _) = include_str!("deadman.rs")
            .split_once("#[cfg(test)]")
            .unwrap();
        let net = "reqwest TcpStream UdpSocket SystemHostResolver post_alert SafeWebhookTransport webhook_delivery momo_outbox PgPool";
        assert!(net.split(' ').all(|w| !prod.contains(w)));
    }
}
