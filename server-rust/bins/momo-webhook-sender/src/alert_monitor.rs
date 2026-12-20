//! Independent installation alert monitor loop (ADR-0234 D4 · H7 · #7789).

use crate::alert_gate::{AlertDecision as Dec, AlertGate, Observation as Obs, SUSTAIN};
use crate::alert_probe::{count_migration_files, observe_with_disabled, AlertKind as Ak};
use crate::alert_probe::{Probe, ProbeFailure};
use crate::alert_sender::{is_stopped, send_installation_alert_until, wait_stop};
use crate::alert_status::{StatusKind as Sk, StatusProbe};
use crate::config::SenderConfig;
use momo_db::{InstallationAlertEvent as E, PgPool, WorkerService};
use std::{collections::BTreeSet, future::Future, sync::Arc};
use tokio::sync::watch;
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
    let (_tx, mut stop) = watch::channel(false);
    observe_and_send_until(g, c, probes, st, now, &mut stop, move |ev, _| {
        let fut = send(ev);
        async move {
            fut.await;
            true
        }
    })
    .await
}

pub async fn observe_and_send_until<F, Fut>(
    g: &mut AlertGate<MonitorKind>,
    c: &SenderConfig,
    probes: &[Probe],
    st: [(Sk, Obs); 2],
    now: Instant,
    stop: &mut watch::Receiver<bool>,
    mut send: F,
) -> Vec<E>
where
    F: FnMut(E, watch::Receiver<bool>) -> Fut,
    Fut: Future<Output = bool>,
{
    if !is_active(c) || is_stopped(stop) {
        return Vec::new();
    }
    let po = probes
        .iter()
        .map(|p| (MonitorKind::Probe(p.kind), p.observation()));
    let so = st.into_iter().map(|(k, o)| (MonitorKind::Status(k), o));
    let mut out = Vec::new();
    for d in g.observe_all(po.chain(so), now) {
        if is_stopped(stop) {
            break;
        }
        let ev = decision_event(d);
        if send(ev, stop.clone()).await {
            out.push(ev);
        }
    }
    out
}

pub struct AlertMonitor {
    pool: PgPool,
    cfg: SenderConfig,
    status: Option<Arc<StatusProbe>>,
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

async fn read_live_observations(
    status: Option<Arc<StatusProbe>>,
    pool: PgPool,
    expected: Result<i64, ProbeFailure>,
    disabled: BTreeSet<WorkerService>,
) -> (Vec<Probe>, [(Sk, Obs); 2]) {
    let st = match status {
        Some(pr) => pr.observe().await,
        None => [
            (Sk::SchedulerOverdue, Obs::Unknown),
            (Sk::StorageFailing, Obs::Unknown),
        ],
    };
    let probes = observe_with_disabled(&pool, expected, &disabled).await;
    (probes, st)
}

impl AlertMonitor {
    pub fn new(pool: PgPool, cfg: SenderConfig) -> Self {
        let u = cfg.alert_status_url.as_deref().filter(|v| !v.is_empty());
        let t = cfg.alert_status_token.as_deref().filter(|v| !v.is_empty());
        let status = match (is_active(&cfg), u, t) {
            (true, Some(u), Some(t)) => StatusProbe::new(u, t, cfg.alert_status_timeout)
                .ok()
                .map(Arc::new),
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

    pub(crate) async fn tick_with_stop<ObsF, ObsFut, SendF, SendFut>(
        &mut self,
        now: Instant,
        stop: &mut watch::Receiver<bool>,
        mut read_obs: ObsF,
        send: SendF,
    ) -> Vec<E>
    where
        ObsF: FnMut() -> ObsFut,
        ObsFut: Future<Output = (Vec<Probe>, [(Sk, Obs); 2])>,
        SendF: FnMut(E, watch::Receiver<bool>) -> SendFut,
        SendFut: Future<Output = bool>,
    {
        if !is_active(&self.cfg) || is_stopped(stop) {
            return Vec::new();
        }
        let (probes, st) = tokio::select! {
            biased;
            _ = wait_stop(stop) => return Vec::new(),
            obs = read_obs() => obs,
        };
        if is_stopped(stop) {
            return Vec::new();
        }
        observe_and_send_until(&mut self.gate, &self.cfg, &probes, st, now, stop, send).await
    }

    pub(crate) async fn run_with<ObsF, ObsFut, SendF, SendFut>(
        &mut self,
        mut stop: watch::Receiver<bool>,
        mut read_obs: ObsF,
        mut send: SendF,
    ) where
        ObsF: FnMut() -> ObsFut,
        ObsFut: Future<Output = (Vec<Probe>, [(Sk, Obs); 2])>,
        SendF: FnMut(E, watch::Receiver<bool>) -> SendFut,
        SendFut: Future<Output = bool>,
    {
        if !is_active(&self.cfg) {
            wait_stop(&mut stop).await;
            return;
        }
        let mut t = tokio::time::interval(self.cfg.alert_poll_interval);
        t.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                _ = wait_stop(&mut stop) => break,
                _ = t.tick() => {}
            }
            if is_stopped(&stop) {
                break;
            }
            self.tick_with_stop(Instant::now(), &mut stop, &mut read_obs, &mut send)
                .await;
            if is_stopped(&stop) {
                break;
            }
        }
    }

    pub async fn tick_once_until(
        &mut self,
        now: Instant,
        stop: &mut watch::Receiver<bool>,
    ) -> Vec<E> {
        let (status, pool, expected, cfg) = (
            self.status.clone(),
            self.pool.clone(),
            self.expected,
            self.cfg.clone(),
        );
        self.tick_with_stop(
            now,
            stop,
            || {
                read_live_observations(
                    status.clone(),
                    pool.clone(),
                    expected,
                    cfg.alert_disabled_workers.clone(),
                )
            },
            |ev, mut stop| {
                let (cfg, pool) = (cfg.clone(), pool.clone());
                async move {
                    send_installation_alert_until(&cfg, &pool, ev, &mut stop)
                        .await
                        .is_some()
                }
            },
        )
        .await
    }

    pub async fn tick_once(&mut self, now: Instant) -> Vec<E> {
        let (_tx, mut stop) = watch::channel(false);
        self.tick_once_until(now, &mut stop).await
    }

    pub async fn run(&mut self, stop: watch::Receiver<bool>) {
        let (status, pool, expected, cfg) = (
            self.status.clone(),
            self.pool.clone(),
            self.expected,
            self.cfg.clone(),
        );
        self.run_with(
            stop,
            || {
                read_live_observations(
                    status.clone(),
                    pool.clone(),
                    expected,
                    cfg.alert_disabled_workers.clone(),
                )
            },
            |ev, mut stop| {
                let (cfg, pool) = (cfg.clone(), pool.clone());
                async move {
                    send_installation_alert_until(&cfg, &pool, ev, &mut stop)
                        .await
                        .is_some()
                }
            },
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::alert_probe::{judge_with_disabled as jd, WORKER_KINDS};
    use crate::alert_sender::{send_alert, send_alert_with_record};
    use crate::config::{parse_disabled_workers as pdw, ConfigError::InvalidDisabledWorker};
    use crate::delivery::DeliveryResult as D;
    use momo_db::{
        AlertSendResult as R, HeartbeatStatus::Ok as HOk, WorkerHeartbeatRow as Row,
        WorkerService as Ws,
    };
    use momo_webhook::{HostResolver, OutboundUrlError};
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::{
        collections::BTreeSet,
        sync::{Arc, Mutex},
        time::Duration,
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

    fn lazy_monitor(mut c: SenderConfig, sustain: Duration) -> AlertMonitor {
        c.alert_poll_interval = Duration::from_millis(5);
        let pool = PgPool::connect_lazy("postgres://u:pw@127.0.0.1:1/m").unwrap();
        let mut mon = AlertMonitor::new(pool, c);
        mon.gate = AlertGate::new(sustain);
        mon
    }

    fn healthy_probes(off: &BTreeSet<Ws>) -> Vec<Probe> {
        let rows: Vec<Row> = WORKER_KINDS
            .into_iter()
            .filter(|&(_, s)| !off.contains(&s))
            .map(|(_, s)| mk(s, 10))
            .collect();
        jd(Ok(&rows), Ok(7), Ok(7), off)
    }

    fn relay_failing_probes(off: &BTreeSet<Ws>) -> Vec<Probe> {
        let mut rows: Vec<Row> = WORKER_KINDS
            .into_iter()
            .filter(|&(_, s)| !off.contains(&s))
            .map(|(_, s)| mk(s, 10))
            .collect();
        rows[0].last_seen_seconds = 91;
        jd(Ok(&rows), Ok(7), Ok(7), off)
    }

    #[tokio::test]
    async fn alert_monitor_run_stops_during_live_status_probe() {
        use axum::{body::Body, response::Response, routing::get, Router};

        let hits = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let (h1, e1, r1) = (hits.clone(), entered.clone(), release.clone());
        let app = Router::new().route(
            "/v1/status",
            get(move || {
                let (h2, e2, r2) = (h1.clone(), e1.clone(), r1.clone());
                async move {
                    h2.fetch_add(1, SeqCst);
                    e2.notify_one();
                    r2.notified().await;
                    Response::builder()
                        .status(200)
                        .header("content-type", "application/json")
                        .body(Body::from("{}"))
                        .unwrap()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1/status", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let mut c = cfg(true, BTreeSet::new());
        c.alert_status_url = Some(url);
        c.alert_status_timeout = Duration::from_secs(5);
        c.alert_poll_interval = Duration::from_millis(20);
        let pool = PgPool::connect_lazy("postgres://u:pw@127.0.0.1:1/m").unwrap();
        let mut mon = AlertMonitor::new(pool, c);
        let (stop_tx, stop_rx) = watch::channel(false);
        let task = tokio::spawn(async move { mon.run(stop_rx).await });

        tokio::time::timeout(Duration::from_secs(2), entered.notified())
            .await
            .expect("AlertMonitor::run must issue a live status probe request");
        let at_signal = hits.load(SeqCst);
        assert_eq!(at_signal, 1);
        let _ = stop_tx.send(true);
        tokio::time::timeout(Duration::from_millis(500), task)
            .await
            .expect("AlertMonitor::run must cancel an in-flight status probe on shutdown")
            .unwrap();
        release.notify_waiters();
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(hits.load(SeqCst), at_signal);
    }

    #[tokio::test]
    async fn shutdown_during_query_blocks_new_requests_with_positive_control() {
        async fn run_case(
            signal_during_query: bool,
            signal_as_query_returns: bool,
        ) -> (usize, usize, usize, Vec<(E, R)>) {
            let c = cfg(true, BTreeSet::from([Ws::Notifier]));
            let mut mon = lazy_monitor(c.clone(), Duration::ZERO);
            let ticks = Arc::new(AtomicUsize::new(0));
            let posts = Arc::new(AtomicUsize::new(0));
            let recorded = Arc::new(Mutex::new(Vec::<(E, R)>::new()));
            let in_query = Arc::new(Notify::new());
            let release_query = Arc::new(Notify::new());
            let batch_done = Arc::new(Notify::new());
            let (stop_tx, stop_rx) = watch::channel(false);

            let (t1, iq1, rq1, off1, stx_obs) = (
                ticks.clone(),
                in_query.clone(),
                release_query.clone(),
                c.alert_disabled_workers.clone(),
                stop_tx.clone(),
            );
            let (c1, p1, rec1, bd1) = (
                c.clone(),
                posts.clone(),
                recorded.clone(),
                batch_done.clone(),
            );
            let h = tokio::spawn(async move {
                mon.run_with(
                    stop_rx,
                    move || {
                        let n = t1.fetch_add(1, SeqCst) + 1;
                        let (iq2, rq2, off2, stx2) =
                            (iq1.clone(), rq1.clone(), off1.clone(), stx_obs.clone());
                        async move {
                            if n == 1 {
                                let ok = [(Sk::SchedulerOverdue, Nm), (Sk::StorageFailing, Nm)];
                                return (healthy_probes(&off2), ok);
                            }
                            if n == 2 {
                                iq2.notify_one();
                                rq2.notified().await;
                                if signal_as_query_returns {
                                    let _ = stx2.send(true);
                                }
                            }
                            let sch = [(Sk::SchedulerOverdue, Ab), (Sk::StorageFailing, Nm)];
                            (relay_failing_probes(&off2), sch)
                        }
                    },
                    move |ev, mut stop| {
                        let (c2, p2, rec2, bd2) =
                            (c1.clone(), p1.clone(), rec1.clone(), bd1.clone());
                        async move {
                            let res = send_alert_with_record(
                                &c2,
                                ev.as_str(),
                                &Pub,
                                Duration::ZERO,
                                &mut stop,
                                move |_, _, _, _| {
                                    p2.fetch_add(1, SeqCst);
                                    async { D::Ok(200) }
                                },
                                move |e, r| {
                                    let mut g = rec2.lock().unwrap();
                                    g.push((e, r));
                                    if g.len() == 2 {
                                        bd2.notify_one();
                                    }
                                    async {}
                                },
                            )
                            .await;
                            res.is_some()
                        }
                    },
                )
                .await;
            });

            in_query.notified().await;
            let at_signal;
            if signal_during_query {
                at_signal = posts.load(SeqCst);
                let _ = stop_tx.send(true);
                release_query.notify_one();
            } else if signal_as_query_returns {
                at_signal = posts.load(SeqCst);
                release_query.notify_one();
            } else {
                release_query.notify_one();
                batch_done.notified().await;
                at_signal = posts.load(SeqCst);
                let _ = stop_tx.send(true);
            }
            h.await.unwrap();
            let rec = recorded.lock().unwrap().clone();
            (ticks.load(SeqCst), at_signal, posts.load(SeqCst), rec)
        }

        // Positive control: identical condition without signal sends both alerts.
        let (ticks, _, posts, rec) = run_case(false, false).await;
        assert!(ticks >= 2);
        assert_eq!(posts, 2);
        assert_eq!(
            rec,
            vec![(E::RelayLagging, R::Sent), (E::SchedulerOverdue, R::Sent)]
        );

        // Shutdown while blocked in observation query: 0 new requests from signal onward.
        let (ticks, at_signal, posts, rec) = run_case(true, false).await;
        assert!(ticks >= 2);
        assert_eq!((at_signal, posts), (0, 0));
        assert!(rec.is_empty());

        // Shutdown arriving right as observation query finishes: 0 new requests.
        let (ticks, at_signal, posts, rec) = run_case(false, true).await;
        assert!(ticks >= 2);
        assert_eq!((at_signal, posts), (0, 0));
        assert!(rec.is_empty());
    }

    #[tokio::test]
    async fn shutdown_mid_batch_stops_second_alert_and_finishes_first_recording() {
        async fn run_batch(signal_during_first: bool) -> (usize, usize, Vec<(E, R)>) {
            let c = cfg(true, BTreeSet::from([Ws::Notifier]));
            let mut mon = lazy_monitor(c.clone(), Duration::ZERO);
            let posts = Arc::new(AtomicUsize::new(0));
            let recorded = Arc::new(Mutex::new(Vec::<(E, R)>::new()));
            let first_in_flight = Arc::new(Notify::new());
            let release_first = Arc::new(Notify::new());
            let batch_done = Arc::new(Notify::new());
            let (stop_tx, stop_rx) = watch::channel(false);

            let off = c.alert_disabled_workers.clone();
            let (c1, p1, rec1, fif1, rf1, bd1) = (
                c.clone(),
                posts.clone(),
                recorded.clone(),
                first_in_flight.clone(),
                release_first.clone(),
                batch_done.clone(),
            );
            let h = tokio::spawn(async move {
                mon.run_with(
                    stop_rx,
                    move || {
                        let off2 = off.clone();
                        async move {
                            let sch = [(Sk::SchedulerOverdue, Ab), (Sk::StorageFailing, Nm)];
                            (relay_failing_probes(&off2), sch)
                        }
                    },
                    move |ev, mut stop| {
                        let (c2, p2, rec2, fif2, rf2, bd2) = (
                            c1.clone(),
                            p1.clone(),
                            rec1.clone(),
                            fif1.clone(),
                            rf1.clone(),
                            bd1.clone(),
                        );
                        async move {
                            let res = send_alert_with_record(
                                &c2,
                                ev.as_str(),
                                &Pub,
                                Duration::ZERO,
                                &mut stop,
                                move |_, _, _, _| {
                                    let seq = p2.fetch_add(1, SeqCst) + 1;
                                    let (fif3, rf3) = (fif2.clone(), rf2.clone());
                                    async move {
                                        if seq == 1 {
                                            fif3.notify_one();
                                            rf3.notified().await;
                                        }
                                        D::Ok(200)
                                    }
                                },
                                move |e, r| {
                                    let (rec3, bd3) = (rec2.clone(), bd2.clone());
                                    async move {
                                        tokio::time::sleep(Duration::from_millis(15)).await;
                                        let mut g = rec3.lock().unwrap();
                                        g.push((e, r));
                                        if g.len() == 2 {
                                            bd3.notify_one();
                                        }
                                    }
                                },
                            )
                            .await;
                            res.is_some()
                        }
                    },
                )
                .await;
            });

            first_in_flight.notified().await;
            let at_signal = if signal_during_first {
                let n = posts.load(SeqCst);
                let _ = stop_tx.send(true);
                release_first.notify_one();
                n
            } else {
                release_first.notify_one();
                batch_done.notified().await;
                let n = posts.load(SeqCst);
                let _ = stop_tx.send(true);
                n
            };
            h.await.unwrap();
            let rec = recorded.lock().unwrap().clone();
            (at_signal, posts.load(SeqCst), rec)
        }

        // Positive control: without shutdown during 1st alert, both alerts send and record.
        let (_, posts, rec) = run_batch(false).await;
        assert_eq!(posts, 2);
        assert_eq!(
            rec,
            vec![(E::RelayLagging, R::Sent), (E::SchedulerOverdue, R::Sent)]
        );

        // Shutdown while 1st alert is in flight: 0 new requests after signal (2nd alert skipped),
        // and the already-sent 1st alert finishes its async result recording before exit.
        let (at_signal, posts, rec) = run_batch(true).await;
        assert_eq!((at_signal, posts), (1, 1));
        assert_eq!(rec, vec![(E::RelayLagging, R::Sent)]);
    }

    #[tokio::test]
    async fn shutdown_during_retry_wait_or_failing_flight_blocks_retries_and_records_result() {
        #[derive(Clone, Copy)]
        enum Mode {
            Control,
            SignalDuringRetryWait,
            SignalDuringFailingFlight,
        }

        async fn run_retry_case(mode: Mode, retry_delay: Duration) -> (usize, usize, Vec<(E, R)>) {
            let c = cfg(true, BTreeSet::from([Ws::Notifier]));
            let mut mon = lazy_monitor(c.clone(), Duration::ZERO);
            let posts = Arc::new(AtomicUsize::new(0));
            let recorded = Arc::new(Mutex::new(Vec::<(E, R)>::new()));
            let first_hit = Arc::new(Notify::new());
            let release_first = Arc::new(Notify::new());
            let rec_done = Arc::new(Notify::new());
            let (stop_tx, stop_rx) = watch::channel(false);

            let off = c.alert_disabled_workers.clone();
            let (c1, p1, rec1, fh1, rf1, rd1) = (
                c.clone(),
                posts.clone(),
                recorded.clone(),
                first_hit.clone(),
                release_first.clone(),
                rec_done.clone(),
            );
            let h = tokio::spawn(async move {
                mon.run_with(
                    stop_rx,
                    move || {
                        let off2 = off.clone();
                        async move {
                            let ok = [(Sk::SchedulerOverdue, Nm), (Sk::StorageFailing, Nm)];
                            (relay_failing_probes(&off2), ok)
                        }
                    },
                    move |ev, mut stop| {
                        let (c2, p2, rec2, fh2, rf2, rd2) = (
                            c1.clone(),
                            p1.clone(),
                            rec1.clone(),
                            fh1.clone(),
                            rf1.clone(),
                            rd1.clone(),
                        );
                        async move {
                            let res = send_alert_with_record(
                                &c2,
                                ev.as_str(),
                                &Pub,
                                retry_delay,
                                &mut stop,
                                move |_, _, _, _| {
                                    let seq = p2.fetch_add(1, SeqCst) + 1;
                                    let (fh3, rf3) = (fh2.clone(), rf2.clone());
                                    async move {
                                        if seq == 1 {
                                            fh3.notify_one();
                                            if matches!(mode, Mode::SignalDuringFailingFlight) {
                                                rf3.notified().await;
                                            }
                                        }
                                        D::ServerFailure(503)
                                    }
                                },
                                move |e, r| {
                                    let (rec3, rd3) = (rec2.clone(), rd2.clone());
                                    async move {
                                        tokio::time::sleep(Duration::from_millis(10)).await;
                                        rec3.lock().unwrap().push((e, r));
                                        rd3.notify_one();
                                    }
                                },
                            )
                            .await;
                            res.is_some()
                        }
                    },
                )
                .await;
            });

            first_hit.notified().await;
            let at_signal = match mode {
                Mode::Control => {
                    rec_done.notified().await;
                    let n = posts.load(SeqCst);
                    let _ = stop_tx.send(true);
                    n
                }
                Mode::SignalDuringRetryWait => {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    let n = posts.load(SeqCst);
                    let _ = stop_tx.send(true);
                    n
                }
                Mode::SignalDuringFailingFlight => {
                    let n = posts.load(SeqCst);
                    let _ = stop_tx.send(true);
                    release_first.notify_one();
                    n
                }
            };
            h.await.unwrap();
            let rec = recorded.lock().unwrap().clone();
            (at_signal, posts.load(SeqCst), rec)
        }

        let delay = Duration::from_millis(150);

        // Positive control: identical 503 + retry delay without shutdown runs all 3 attempts.
        let (_, posts, rec) = run_retry_case(Mode::Control, delay).await;
        assert_eq!(posts, 3);
        assert_eq!(rec, vec![(E::RelayLagging, R::Failed)]);

        // Shutdown during retry wait: 0 new requests from signal onward, 1st attempt recorded.
        let (at_signal, posts, rec) = run_retry_case(Mode::SignalDuringRetryWait, delay).await;
        assert_eq!((at_signal, posts), (1, 1));
        assert_eq!(rec, vec![(E::RelayLagging, R::Failed)]);

        // Shutdown while failing 1st attempt is in flight (even with 0 retry delay): 0 retries.
        let (at_signal, posts, rec) =
            run_retry_case(Mode::SignalDuringFailingFlight, Duration::ZERO).await;
        assert_eq!((at_signal, posts), (1, 1));
        assert_eq!(rec, vec![(E::RelayLagging, R::Failed)]);
    }
}
