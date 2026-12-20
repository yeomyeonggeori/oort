//! Independent installation alert monitor loop (ADR-0234 D4 · H7 · #7789).

use crate::alert_gate::{AlertDecision as Dec, AlertGate, Observation as Obs, SUSTAIN};
use crate::alert_probe::{count_migration_files, observe_with_disabled, AlertKind as Ak};
use crate::alert_probe::{Probe, ProbeFailure};
use crate::alert_sender::send_installation_alert;
use crate::alert_status::{StatusKind as Sk, StatusProbe};
use crate::config::SenderConfig;
use momo_db::{InstallationAlertEvent as E, PgPool};
use std::{future::Future, time::Duration};
use tokio::time::Instant;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MonitorKind {
    Probe(Ak),
    Status(Sk),
}

pub const fn decision_event(d: Dec<MonitorKind>) -> E {
    use {Ak as A, Dec as D, MonitorKind as M, Sk as S};
    match d {
        D::Fire(M::Probe(A::RelayLagging)) => E::RelayLagging,
        D::Recovered(M::Probe(A::RelayLagging)) => E::RelayRecovered,
        D::Fire(M::Probe(A::WebhookSenderStalled)) => E::WebhookSenderStalled,
        D::Recovered(M::Probe(A::WebhookSenderStalled)) => E::WebhookSenderRecovered,
        D::Fire(M::Probe(A::PushFailing)) => E::PushFailing,
        D::Recovered(M::Probe(A::PushFailing)) => E::PushRecovered,
        D::Fire(M::Probe(A::AgentWorkerStalled)) => E::AgentWorkerStalled,
        D::Recovered(M::Probe(A::AgentWorkerStalled)) => E::AgentWorkerRecovered,
        D::Fire(M::Probe(A::MigrationMismatch)) => E::MigrationMismatch,
        D::Recovered(M::Probe(A::MigrationMismatch)) => E::DatabaseRecovered,
        D::Fire(M::Status(S::SchedulerOverdue)) => E::SchedulerOverdue,
        D::Recovered(M::Status(S::SchedulerOverdue)) => E::SchedulerRecovered,
        D::Fire(M::Status(S::StorageFailing)) => E::StorageFailing,
        D::Recovered(M::Status(S::StorageFailing)) => E::StorageRecovered,
    }
}

pub fn is_active(c: &SenderConfig) -> bool {
    c.alert_enabled && c.alert_url.as_deref().is_some_and(|u| !u.trim().is_empty())
}

pub async fn observe_and_send<F: FnMut(E) -> Fut, Fut: Future<Output = ()>>(
    g: &mut AlertGate<MonitorKind>,
    c: &SenderConfig,
    probes: &[Probe],
    st: [(Sk, Obs); 2],
    now: Instant,
    mut send: F,
) -> Vec<E> {
    if !is_active(c) {
        return Vec::new();
    }
    let po = probes
        .iter()
        .map(|p| (MonitorKind::Probe(p.kind), p.observation()));
    let so = st.into_iter().map(|(k, o)| (MonitorKind::Status(k), o));
    let mut out = Vec::new();
    for d in g.observe_all(po.chain(so), now) {
        let ev = decision_event(d);
        send(ev).await;
        out.push(ev);
    }
    out
}

pub async fn run_loop<F: FnMut(Instant) -> Fut, Fut: Future<Output = ()>>(
    iv: Duration,
    stop: impl Future<Output = ()>,
    mut tick: F,
) {
    let mut t = tokio::time::interval(iv);
    t.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    tokio::pin!(stop);
    loop {
        tokio::select! {
            biased;
            _ = &mut stop => break,
            _ = t.tick() => {}
        }
        tick(Instant::now()).await;
    }
}

pub struct AlertMonitor {
    pool: PgPool,
    cfg: SenderConfig,
    status: Option<StatusProbe>,
    expected: Result<i64, ProbeFailure>,
    gate: AlertGate<MonitorKind>,
}

impl std::fmt::Debug for AlertMonitor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let on = is_active(&self.cfg);
        f.debug_struct("AlertMonitor")
            .field("active", &on)
            .finish_non_exhaustive()
    }
}

impl AlertMonitor {
    pub fn new(pool: PgPool, cfg: SenderConfig) -> Self {
        let u = cfg.alert_status_url.as_deref().filter(|v| !v.is_empty());
        let t = cfg.alert_status_token.as_deref().filter(|v| !v.is_empty());
        let status = match (is_active(&cfg), u, t) {
            (true, Some(u), Some(t)) => StatusProbe::new(u, t, cfg.alert_status_timeout).ok(),
            _ => None,
        };
        let expected = count_migration_files(&cfg.alert_migrations_dir);
        let gate = AlertGate::new(SUSTAIN);
        Self {
            pool,
            cfg,
            status,
            expected,
            gate,
        }
    }

    pub fn set_expected_migrations(&mut self, e: Result<i64, ProbeFailure>) {
        self.expected = e;
    }

    pub async fn step_with<D: FnMut(E) -> Fut, Fut: Future<Output = ()>>(
        &mut self,
        now: Instant,
        st: [(Sk, Obs); 2],
        send: D,
    ) -> Vec<E> {
        if !is_active(&self.cfg) {
            return Vec::new();
        }
        let d = &self.cfg.alert_disabled_workers;
        let p = observe_with_disabled(&self.pool, self.expected, d).await;
        observe_and_send(&mut self.gate, &self.cfg, &p, st, now, send).await
    }

    pub async fn tick_once(&mut self, now: Instant) -> Vec<E> {
        if !is_active(&self.cfg) {
            return Vec::new();
        }
        let st = match &self.status {
            Some(pr) => pr.observe().await,
            None => [
                (Sk::SchedulerOverdue, Obs::Unknown),
                (Sk::StorageFailing, Obs::Unknown),
            ],
        };
        let (cfg, pool) = (self.cfg.clone(), self.pool.clone());
        self.step_with(now, st, move |ev| {
            let (cfg, pool) = (cfg.clone(), pool.clone());
            async move {
                let _ = send_installation_alert(&cfg, &pool, ev).await;
            }
        })
        .await
    }

    pub async fn run(&mut self, shutdown: impl Future<Output = ()>) {
        if !is_active(&self.cfg) {
            return shutdown.await;
        }
        let mut t = tokio::time::interval(self.cfg.alert_poll_interval);
        t.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tokio::pin!(shutdown);
        loop {
            tokio::select! {
                biased;
                _ = &mut shutdown => break,
                _ = t.tick() => {}
            }
            self.tick_once(Instant::now()).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::alert_probe::{judge_with_disabled as jd, WORKER_KINDS};
    use crate::alert_sender::send_alert;
    use crate::config::{parse_disabled_workers as pdw, ConfigError::InvalidDisabledWorker};
    use crate::delivery::DeliveryResult as D;
    use momo_db::{HeartbeatStatus::Ok as HOk, WorkerHeartbeatRow as Row, WorkerService as Ws};
    use momo_webhook::{HostResolver, OutboundUrlError};
    use std::net::{IpAddr, Ipv4Addr};
    use std::{
        collections::BTreeSet,
        sync::{Arc, Mutex},
    };
    use tokio::sync::Notify;
    use tracing_subscriber::fmt::MakeWriter;
    use Obs::{Abnormal as Ab, Normal as Nm, Unknown as Unk};

    type Log = Arc<Mutex<Vec<(E, usize)>>>;
    struct Pub;
    impl HostResolver for Pub {
        async fn resolve(&self, _: &str) -> Result<Vec<IpAddr>, OutboundUrlError> {
            Ok(vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))])
        }
    }
    fn cfg(on: bool, off: BTreeSet<Ws>) -> SenderConfig {
        let mut c = SenderConfig::for_target("postgres://u:pw@db/m", "m-7789");
        (c.alert_enabled, c.alert_disabled_workers) = (on, off);
        c.alert_url = Some("https://alerts.example.invalid/ep-7789".into());
        c.alert_status_url = Some("http://status.internal.invalid/v1/st-url-7789".into());
        c.alert_status_token = Some("st-hdr-7789-value".into());
        c
    }
    fn mk(s: Ws, seen: i64) -> Row {
        Row {
            service: s,
            status: HOk,
            pending_count: 0,
            oldest_pending_seconds: 0,
            recent_failure_count: 0,
            last_error_code: None,
            last_seen_seconds: seen,
            drain_progress_age_seconds: Some(1),
        }
    }
    type St = [(Sk, Obs); 2];
    struct Step<'a>(&'a [Row], i64, St, u64, bool, Vec<E>);
    async fn run_one(
        g: &mut AlertGate<MonitorKind>,
        c: &SenderConfig,
        t0: Instant,
        step: &Step<'_>,
        log: &Log,
    ) -> Vec<E> {
        let pr = jd(Ok(step.0), Ok(7), Ok(step.1), &c.alert_disabled_workers);
        let (at, fail) = (t0 + Duration::from_secs(step.3), step.4);
        observe_and_send(g, c, &pr, step.2, at, |ev| {
            let (c, log) = (c.clone(), log.clone());
            async move {
                let k = Arc::new(Mutex::new(0usize));
                let k2 = k.clone();
                let post = move |_, _, _, _| {
                    *k2.lock().unwrap() += 1;
                    async move {
                        if fail {
                            D::ServerFailure(503)
                        } else {
                            D::Ok(200)
                        }
                    }
                };
                let _ = send_alert(&c, ev.as_str(), None, &Pub, Duration::ZERO, post).await;
                log.lock().unwrap().push((ev, *k.lock().unwrap()));
            }
        })
        .await
    }

    #[tokio::test]
    async fn mock_monitor_twenty_runs_zero_failures_and_guards() {
        let logs: &'static Mutex<Vec<u8>> = Box::leak(Box::default());
        let sub = tracing_subscriber::fmt().with_writer(move || logs.make_writer());
        let _g = tracing::subscriber::set_default(sub.with_ansi(false).finish());
        let ok = [(Sk::SchedulerOverdue, Nm), (Sk::StorageFailing, Nm)];
        let unk = [(Sk::SchedulerOverdue, Unk), (Sk::StorageFailing, Unk)];
        let sch = [(Sk::SchedulerOverdue, Ab), (Sk::StorageFailing, Nm)];
        let no_n: Vec<Row> = WORKER_KINDS
            .into_iter()
            .filter(|&(_, s)| s != Ws::Notifier)
            .map(|(_, s)| mk(s, 10))
            .collect();
        let mut st = no_n.clone();
        st[0].last_seen_seconds = 91;
        for _ in 0..20 {
            let (off, t0) = (cfg(false, BTreeSet::new()), Instant::now());
            let (mut g, log): (_, Log) = (AlertGate::new(SUSTAIN), Default::default());
            for s in [0, 120] {
                let st_off = Step(&[], 6, sch, s, false, vec![]);
                assert!(run_one(&mut g, &off, t0, &st_off, &log).await.is_empty());
            }
            assert!(log.lock().unwrap().is_empty());
            let on = cfg(true, BTreeSet::from([Ws::Notifier]));
            let (mut g, log): (_, Log) = (AlertGate::new(SUSTAIN), Default::default());
            let f3 = vec![E::RelayLagging, E::MigrationMismatch, E::SchedulerOverdue];
            let r2 = vec![E::RelayRecovered, E::DatabaseRecovered];
            let steps = [
                Step(&st, 7, ok, 0, false, vec![]),
                Step(&st, 7, ok, 119, false, vec![]),
                Step(&no_n, 7, ok, 119, false, vec![]),
                Step(&st, 6, sch, 200, false, vec![]),
                Step(&st, 6, sch, 320, true, f3),
                Step(&st, 6, sch, 320, false, vec![]),
                Step(&no_n, 7, unk, 350, false, r2),
                Step(&no_n, 7, ok, 380, false, vec![E::SchedulerRecovered]),
                Step(&no_n, 7, ok, 380, false, vec![]),
            ];
            for step in &steps {
                assert_eq!(run_one(&mut g, &on, t0, step, &log).await, step.5);
            }
            let sent = log.lock().unwrap();
            assert!(
                sent[0] == (E::RelayLagging, 3) && !sent.iter().any(|(e, _)| *e == E::PushFailing)
            );
        }
        let (stop, ticks) = (Arc::new(Notify::new()), Arc::new(Mutex::new(0usize)));
        let (s2, t2) = (stop.clone(), ticks.clone());
        let h = tokio::spawn(async move {
            run_loop(Duration::from_millis(5), s2.notified(), move |_| {
                let t = t2.clone();
                async move {
                    *t.lock().unwrap() += 1;
                }
            })
            .await;
        });
        stop.notify_one();
        h.await.unwrap();
        let after = *ticks.lock().unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(*ticks.lock().unwrap(), after);
        assert!(matches!(pdw(Some("relay")), Err(InvalidDisabledWorker)));
        assert!(matches!(pdw(Some("bad")), Err(InvalidDisabledWorker)));
        let dbg = format!("{:?}", cfg(true, BTreeSet::new()));
        let txt = String::from_utf8(logs.lock().unwrap().clone()).unwrap();
        assert!(["ep-7789", "st-url-7789", "st-hdr-7789-value", "m-7789"]
            .iter()
            .all(|w| !dbg.contains(w) && !txt.contains(w)));
        let prod = include_str!("alert_monitor.rs")
            .split_once("#[cfg(test)]")
            .unwrap()
            .0;
        assert!([
            "webhook_delivery",
            "momo_outbox",
            "momo_messaging",
            "audit_log",
            "scheduled_message",
            "channel_seq"
        ]
        .iter()
        .all(|b| !prod.contains(b)));
    }
}
