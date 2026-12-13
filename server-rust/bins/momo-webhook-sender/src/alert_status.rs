//! Status-endpoint probe for the system-alert loop (ADR-0234 D4 · #7068).
//!
//! `system.scheduler.overdue` and `system.storage.failing` (and their
//! `.recovered` pairs) come from the api's
//! own aggregate, `GET /v1/status`, read over the private network with the
//! existing read-only operator status token, so the scheduled-message lockdown
//! stays and this process gets no storage credential. Only
//! `components.scheduler` and `components.storage` are used. Redirects are
//! never followed. `200` and `503` (overall `down`) carry the detailed body;
//! any other status, a timeout, or a body without both components is
//! [`Observation::Unknown`] for both kinds. Failure reasons are a closed enum:
//! the token and the body never reach a log line or a `Debug` string.

use std::time::Duration;

use reqwest::header::HeaderValue;

use crate::alert_gate::Observation;
use crate::delivery::read_bounded_body;

/// Same header the api reads (`momo_server::routes::status::STATUS_TOKEN_HEADER`).
const STATUS_TOKEN_HEADER: &str = "x-oort-status-token";
const MAX_STATUS_BODY_BYTES: usize = 64 * 1024;

/// The two alert kinds only the api can see.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum StatusKind {
    SchedulerOverdue,
    StorageFailing,
}

impl StatusKind {
    /// Alert event name from the ADR-0234 D4 table, sent on [`AlertDecision::Fire`].
    ///
    /// [`AlertDecision::Fire`]: crate::alert_gate::AlertDecision::Fire
    pub const fn event(self) -> &'static str {
        match self {
            StatusKind::SchedulerOverdue => "system.scheduler.overdue",
            StatusKind::StorageFailing => "system.storage.failing",
        }
    }

    /// Recovery event name from the same table (component + `.recovered`), sent once
    /// on [`AlertDecision::Recovered`] so every installation alert opens and closes.
    ///
    /// [`AlertDecision::Recovered`]: crate::alert_gate::AlertDecision::Recovered
    pub const fn recovered_event(self) -> &'static str {
        match self {
            StatusKind::SchedulerOverdue => "system.scheduler.recovered",
            StatusKind::StorageFailing => "system.storage.recovered",
        }
    }
}

/// Why a read failed. Closed values only: no text from the response.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeFailure {
    Request,
    Timeout,
    HttpStatus(u16),
    Body,
}

/// Reads `GET /v1/status` with the operator status token. No `Debug` derive:
/// the token must not be printable.
pub struct StatusProbe {
    client: reqwest::Client,
    url: String,
    token: String,
}

impl std::fmt::Debug for StatusProbe {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StatusProbe").finish_non_exhaustive()
    }
}

impl StatusProbe {
    pub fn new(
        url: impl Into<String>,
        token: impl Into<String>,
        timeout: Duration,
    ) -> reqwest::Result<Self> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout)
            .build()?;
        Ok(Self {
            client,
            url: url.into(),
            token: token.into(),
        })
    }

    /// One pass. A failed read is `Unknown` for both kinds.
    pub async fn observe(&self) -> [(StatusKind, Observation); 2] {
        let (scheduler, storage) = match self.read().await {
            Ok(pair) => pair,
            Err(failure) => {
                tracing::warn!(?failure, "status probe failed; alerts hold");
                (Observation::Unknown, Observation::Unknown)
            }
        };
        [
            (StatusKind::SchedulerOverdue, scheduler),
            (StatusKind::StorageFailing, storage),
        ]
    }

    async fn read(&self) -> Result<(Observation, Observation), ProbeFailure> {
        let mut token = HeaderValue::from_str(&self.token).map_err(|_| ProbeFailure::Request)?;
        token.set_sensitive(true);
        let response = self
            .client
            .get(&self.url)
            .header(STATUS_TOKEN_HEADER, token)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    ProbeFailure::Timeout
                } else {
                    ProbeFailure::Request
                }
            })?;
        let status = response.status().as_u16();
        if status != 200 && status != 503 {
            return Err(ProbeFailure::HttpStatus(status));
        }
        let body = read_bounded_body(response, MAX_STATUS_BODY_BYTES).await;
        let body: serde_json::Value =
            serde_json::from_slice(&body).map_err(|_| ProbeFailure::Body)?;
        let word = |name: &str| {
            body.pointer(&format!("/components/{name}/status"))?
                .as_str()
        };
        match (word("scheduler"), word("storage")) {
            (Some(scheduler), Some(storage)) => Ok((judge(scheduler), judge(storage))),
            _ => Err(ProbeFailure::Body),
        }
    }
}

/// Component word → observation. `inactive` is not a failure (ADR-0234 D1).
fn judge(status: &str) -> Observation {
    match status {
        "degraded" | "down" => Observation::Abnormal,
        "ok" | "inactive" => Observation::Normal,
        _ => Observation::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::alert_gate::{AlertDecision, AlertGate, SUSTAIN};
    use axum::{body::Body, http::HeaderMap, response::Response, routing::get, Router};
    use momo_server::routes::status::DetailedStatusResponse;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::{Arc, Mutex};
    use tracing_subscriber::fmt::MakeWriter;
    use Observation::{Abnormal, Normal, Unknown};
    use StatusKind::{SchedulerOverdue, StorageFailing};

    const TOKEN: &str = "status-token-marker-7068-abcdefghijklmnopqrstuvwxyz";
    const MARKER: &str = "raw-body-marker-7068";

    /// A full detailed answer whose every other component is `down`, so reading
    /// anything but scheduler/storage would show up as a candidate.
    fn detailed(scheduler: &str, storage: &str) -> String {
        let w = |s: &str| serde_json::json!({"status": s, "pending": 0, "oldest_pending_seconds": 0, "recent_failures": 0});
        let v = serde_json::json!({"status": "down", "version": "0.0.0", "checked_at": MARKER, "components": {
            "database": {"status": "down"}, "relay": w("down"), "webhook-sender": w("down"),
            "notifier": w("down"), "agent-worker": w("down"), "scheduler": w(scheduler),
            "storage": {"status": storage, "backend": "drive"}}});
        // Anchors the fixture to the api's real response type.
        serde_json::from_value::<DetailedStatusResponse>(v.clone()).expect("fixture matches api");
        v.to_string()
    }

    /// `hits`: `/v1/status` with the token. `stray`: any other request.
    struct Mock {
        url: String,
        hits: Arc<AtomicUsize>,
        stray: Arc<AtomicUsize>,
    }

    async fn mock(status: u16, body: String, delay_ms: u64, location: Option<String>) -> Mock {
        let (hits, stray) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (h, s1, s2) = (hits.clone(), stray.clone(), stray.clone());
        let handler = move |headers: HeaderMap| async move {
            let ok = headers.get(STATUS_TOKEN_HEADER).is_some_and(|v| v == TOKEN);
            (if ok { h } else { s1 }).fetch_add(1, SeqCst);
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            let r = Response::builder().status(status);
            let r = match location {
                Some(to) => r.header("location", to),
                None => r.header("content-type", "application/json"),
            };
            r.body(Body::from(body)).unwrap()
        };
        let stray_route = move || async move { s2.fetch_add(1, SeqCst).to_string() };
        let app = Router::new()
            .route("/v1/status", get(handler))
            .fallback(stray_route);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1/status", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Mock { url, hits, stray }
    }

    fn n(m: &Mock) -> (usize, usize) {
        (m.hits.load(SeqCst), m.stray.load(SeqCst))
    }

    fn probe(url: &str) -> StatusProbe {
        StatusProbe::new(url, TOKEN, Duration::from_millis(300)).unwrap()
    }

    #[tokio::test]
    async fn four_samples_yield_0_1_1_2_candidates_from_scheduler_and_storage_only() {
        let samples = [
            (503, "ok", "ok", ([Normal, Normal], 0)),
            (200, "ok", "inactive", ([Normal, Normal], 0)),
            (200, "degraded", "ok", ([Abnormal, Normal], 1)),
            (200, "ok", "down", ([Normal, Abnormal], 1)),
            (503, "down", "down", ([Abnormal, Abnormal], 2)),
        ];
        for (http, scheduler, storage, want) in samples {
            let m = mock(http, detailed(scheduler, storage), 0, None).await;
            let got = probe(&m.url).observe().await;
            let events = got.map(|(k, _)| k.event());
            assert_eq!(
                events,
                ["system.scheduler.overdue", "system.storage.failing"]
            );
            let candidates = got.iter().filter(|(_, o)| *o == Abnormal).count();
            assert_eq!((got.map(|(_, o)| o), candidates), want, "{storage}");
            assert_eq!(n(&m), (1, 0));
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    enum K {
        Status(StatusKind),
        Worker,
    }

    #[tokio::test]
    async fn failed_reads_hold_alerts_leak_nothing_and_send_no_token_on_redirect() {
        let logs: &'static Mutex<Vec<u8>> = Box::leak(Box::default());
        let subscriber = tracing_subscriber::fmt().with_writer(move || logs.make_writer());
        let _guard = tracing::subscriber::set_default(subscriber.with_ansi(false).finish());
        let sick = mock(200, detailed("degraded", "ok"), 0, None).await;
        let target = mock(200, detailed("down", "down"), 0, None).await;
        let summary = format!(r#"{{"status":"ok","checked_at":"{MARKER}"}}"#);
        let failing = [
            mock(401, format!(r#"{{"error":"{MARKER}"}}"#), 0, None).await,
            mock(200, detailed("ok", "ok"), 2_000, None).await,
            mock(200, summary, 0, None).await,
            mock(302, String::new(), 0, Some(target.url.clone())).await,
        ];
        let (mut gate, t0, mut fired) =
            (AlertGate::new(SUSTAIN), tokio::time::Instant::now(), vec![]);
        let healthy = [(0, Normal), (30, Abnormal), (120, Abnormal)].map(|(s, w)| (s, &sick, w));
        let broken = failing
            .iter()
            .zip([130, 140, 150, 160])
            .map(|(m, s)| (s, m, Abnormal));
        for (s, m, worker) in healthy.into_iter().chain(broken) {
            let obs = probe(&m.url).observe().await;
            if s >= 130 {
                assert!(obs.iter().all(|(_, o)| *o == Unknown), "{s}");
            }
            let all = obs
                .map(|(k, o)| (K::Status(k), o))
                .into_iter()
                .chain([(K::Worker, worker)]);
            let at = t0 + Duration::from_secs(s);
            fired.extend(gate.observe_all(all, at).into_iter().map(|d| (s, d)));
        }
        let want = [(120, K::Status(SchedulerOverdue)), (150, K::Worker)];
        assert_eq!(fired, want.map(|(s, k)| (s, AlertDecision::Fire(k))));
        assert_eq!((n(&failing[3]), n(&target)), ((1, 0), (0, 0)));

        let text = String::from_utf8(logs.lock().unwrap().clone()).unwrap();
        assert_eq!(text.matches("status probe failed").count(), 4, "{text}");
        for reason in ["HttpStatus(401)", "Timeout", "Body", "HttpStatus(302)"] {
            assert!(text.contains(reason), "{reason}: {text}");
        }
        for haystack in [text, format!("{:?}", probe(&sick.url))] {
            assert!(!haystack.contains(TOKEN) && !haystack.contains(MARKER));
        }
    }

    /// #7146: each kind opens once past 120 s, a failed read closes nothing, and the
    /// first normal read sends its own `.recovered` exactly once. A failed read is fed
    /// as the probe's `Unknown` pair (covered above) so this test logs nothing and
    /// cannot race the log capture of the test above.
    #[tokio::test]
    async fn each_kind_opens_then_recovers_once_and_failed_reads_never_recover() {
        let sched = mock(200, detailed("degraded", "ok"), 0, None).await;
        let both = mock(503, detailed("down", "down"), 0, None).await;
        let store = mock(200, detailed("ok", "down"), 0, None).await;
        let fine = mock(200, detailed("ok", "ok"), 0, None).await;
        let steps = [
            (0, Some(&sched)),
            (60, Some(&both)),
            (121, Some(&both)),
            (150, None),
            (170, Some(&store)),
            (179, None),
            (181, Some(&store)),
            (200, None),
            (210, Some(&fine)),
            (220, Some(&fine)),
            (230, None),
        ];
        let (mut gate, t0, mut sent) =
            (AlertGate::new(SUSTAIN), tokio::time::Instant::now(), vec![]);
        for (s, m) in steps {
            let obs = match m {
                Some(m) => probe(&m.url).observe().await,
                None => [(SchedulerOverdue, Unknown), (StorageFailing, Unknown)],
            };
            for d in gate.observe_all(obs, t0 + Duration::from_secs(s)) {
                let name = match d {
                    AlertDecision::Fire(k) => k.event(),
                    AlertDecision::Recovered(k) => k.recovered_event(),
                };
                sent.push((s, name));
            }
        }
        assert_eq!(
            sent,
            [
                (121, "system.scheduler.overdue"),
                (170, "system.scheduler.recovered"),
                (181, "system.storage.failing"),
                (210, "system.storage.recovered"),
            ]
        );
        assert_eq!(
            [SchedulerOverdue, StorageFailing].map(|k| k.recovered_event()),
            ["system.scheduler.recovered", "system.storage.recovered"]
        );
    }

    #[test]
    fn holds_no_pool_and_no_storage_client() {
        let (source, _) = include_str!("alert_status.rs")
            .split_once("#[cfg(test)]")
            .unwrap();
        let banned = ["sqlx", "PgPool", "scheduled_message", "momo_drive"];
        assert!(banned.iter().all(|w| !source.contains(w)), "{banned:?}");
        assert!(!include_str!("../Cargo.toml").contains("momo-drive"));
    }
}
