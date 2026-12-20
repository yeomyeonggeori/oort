//! Direct operator installation alert delivery (ADR-0234 D4 · H7 · #7778).

use crate::config::SenderConfig;
use crate::delivery::{self as dl, DeliveryResult as D};
use momo_db::InstallationAlertEvent as E;
use momo_db::{record_installation_alert as rec, AlertSendResult as R, PgPool};
use momo_webhook::{self as wh, HostResolver, OutboundUrl, SubscriptionFormat as F};
use std::{future::Future, net::SocketAddr, time::Duration};

pub const ALERT_MAX_RETRIES: u32 = 2;
pub type Vetted = (OutboundUrl, SocketAddr);
pub async fn vet_alert(raw: &str, f: F, r: &impl HostResolver) -> Option<Vetted> {
    let u = wh::validated_url_for_format(raw, f, false).ok()?;
    let ip = *wh::validated_resolved_addresses(&u, r)
        .await
        .ok()?
        .first()?;
    Some((u.clone(), SocketAddr::new(ip, u.port.unwrap_or(443))))
}

/// Pinned, redirect-refusing, proxy-free POST reused by prod and HTTP mock tests.
pub async fn post_alert(to: Duration, f: F, u: &OutboundUrl, p: SocketAddr, b: &[u8]) -> D {
    let err = D::Transient {
        reason: "req".into(),
        status: None,
    };
    let cli = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(to)
        .resolve_to_addrs(&u.host, &[p])
        .build();
    let Ok(cli) = cli else { return err };
    let (dst, ua, ct) = dl::adapter_request_parts(f, u);
    let r = cli
        .post(&dst)
        .header("Content-Type", ct)
        .header("User-Agent", ua);
    let Ok(r) = r.body(b.to_vec()).send().await else {
        return err;
    };
    let (st, h) = (r.status().as_u16(), r.headers().clone());
    let bytes = dl::read_bounded_body(r, dl::MAX_ADAPTER_RESPONSE_BODY_BYTES).await;
    dl::classify_adapter_response(f, st, &h, &bytes)
}

pub async fn send_installation_alert(c: &SenderConfig, pool: &PgPool, ev: E) -> Option<R> {
    let to = c.request_timeout;
    let post = |f, u: OutboundUrl, p, b: Vec<u8>| async move { post_alert(to, f, &u, p, &b).await };
    let (res, d) = (&wh::SystemHostResolver, Duration::from_secs(1));
    send_alert(c, ev.as_str(), Some(pool), res, d, post).await
}

pub async fn send_alert<P, Fut>(
    c: &SenderConfig,
    name: &str,
    pool: Option<&PgPool>,
    res: &impl HostResolver,
    d: Duration,
    mut post: P,
) -> Option<R>
where
    P: FnMut(F, OutboundUrl, SocketAddr, Vec<u8>) -> Fut,
    Fut: Future<Output = D>,
{
    let ev = E::ALL.iter().copied().find(|e| e.as_str() == name)?;
    let raw = c
        .alert_url
        .as_deref()
        .map(str::trim)
        .filter(|u| c.alert_enabled && !u.is_empty())?;
    let st = ["firing", "recovered"][usize::from(name.ends_with(".recovered"))];
    let v = serde_json::json!({ "kind": name, "status": st });
    let Ok(f) = crate::format::format_delivery_body(c.alert_format, &v) else {
        return Some(R::Failed);
    };
    let mut out = R::Failed;
    for i in 0..=ALERT_MAX_RETRIES {
        let Some((u, pin)) = vet_alert(raw, c.alert_format, res).await else {
            break;
        };
        match post(c.alert_format, u, pin, f.body.clone()).await {
            D::Ok(_) | D::OkWithRateLimit { .. } => {
                out = R::Sent;
                break;
            }
            D::ServerFailure(_) | D::RateLimited { .. } | D::Transient { .. }
                if i < ALERT_MAX_RETRIES =>
            {
                tokio::time::sleep(d).await;
            }
            _ => break,
        }
    }
    if let Some(p) = pool {
        if rec(p, ev, out).await.is_err() {
            tracing::warn!(event = name, "audit failed");
        }
    }
    let fmt = c.alert_format.as_str();
    tracing::info!(event = name, format = fmt, result = out.as_str(), "alert");
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{extract::State, response::Response, routing::any, Router};
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::{Arc, Mutex};
    use tracing_subscriber::fmt::MakeWriter;
    use F::{Discord, Oort, Slack};

    type Seen = Arc<Mutex<Vec<String>>>;
    type Out = (Option<R>, Vec<String>);
    const PUB: IpAddr = IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34));
    const PRIV: IpAddr = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5));
    const EV: &str = "system.relay.lagging";
    const O_URL: &str = "https://alerts.example.invalid/oort-7778";
    const S_URL: &str = "https://hooks.slack.com/services/T00000001/B00000001/alert7778";
    const D_URL: &str = "https://discord.com/api/webhooks/123456789012345678/alert7778";
    struct Dns(IpAddr);
    impl HostResolver for Dns {
        async fn resolve(&self, _: &str) -> Result<Vec<IpAddr>, momo_webhook::OutboundUrlError> {
            Ok(vec![self.0])
        }
    }
    fn cfg(on: bool, url: Option<&str>, f: F) -> SenderConfig {
        let mut c = SenderConfig::for_target("postgres://u:pw@db/m", "master-7778");
        (c.alert_enabled, c.alert_url, c.alert_format) = (on, url.map(str::to_string), f);
        c
    }
    async fn run(c: &SenderConfig, ev: &str, ip: IpAddr, mut rep: Vec<D>) -> Out {
        let mut sent = Vec::new();
        let post = |_, _, _, b: Vec<u8>| {
            sent.push(String::from_utf8_lossy(&b).into());
            let d = rep.pop().unwrap_or(D::Ok(200));
            async move { d }
        };
        let r = send_alert(c, ev, None, &Dns(ip), Duration::ZERO, post).await;
        (r, sent)
    }

    #[tokio::test]
    async fn guards_retries_redaction_switch_and_paused() {
        let bad = "workspace_id channel_id alert7778 oort-7778 err-7778 master-7778";
        let clean = |s: &str| bad.split(' ').all(|w| !s.contains(w));
        let logs: &'static Mutex<Vec<u8>> = Box::leak(Box::default());
        let sub = tracing_subscriber::fmt().with_writer(move || logs.make_writer());
        let _g = tracing::subscriber::set_default(sub.with_ansi(false).finish());
        let c = cfg(true, Some(O_URL), Oort);
        let e = D::Transient {
            reason: "err-7778".into(),
            status: None,
        };
        let fails = vec![D::ServerFailure(502), e, D::ServerFailure(503)];
        let (r, s) = run(&c, "system.relay.recovered", PUB, fails).await;
        assert_eq!((r, s.len()), (Some(R::Failed), 3));
        let ok1 = run(&c, EV, PUB, vec![D::Ok(200), D::Ok(200)]).await;
        let ok2 = run(&c, EV, PUB, vec![D::Ok(200), D::ServerFailure(500)]).await;
        assert_eq!((ok1.0, ok1.1.len()), (Some(R::Sent), 1));
        assert_eq!((ok2.0, ok2.1.len()), (Some(R::Sent), 2));
        let txt = String::from_utf8(logs.lock().unwrap().clone()).unwrap();
        assert!(clean(&txt) && clean(&format!("{c:?}")) && clean(&s[0]));
        let slk = "https://alerts.example.invalid/services/T1/B1/alert7778";
        let dsc = "https://discordapp.com/api/webhooks/123456789012345678/alert7778";
        for (f, bu, ip) in [
            (Oort, "https://127.0.0.1/h", PUB),
            (Oort, "https://10.0.0.1/h", PUB),
            (Oort, "https://rebind.example.invalid/h", PRIV),
            (Oort, "http://alerts.example.invalid/h", PUB),
            (Slack, slk, PUB),
            (Discord, dsc, PUB),
        ] {
            let (r, s) = run(&cfg(true, Some(bu), f), EV, ip, vec![]).await;
            assert_eq!((r, s.len()), (Some(R::Failed), 0), "{bu}");
        }
        assert!(run(&c, "system.signal.paused", PUB, vec![]).await == (None, vec![]));
        assert!(!SenderConfig::for_target("db", "k").alert_enabled);
        for (on, ou) in [(false, Some(O_URL)), (true, Some(" ")), (true, None)] {
            assert!(run(&cfg(on, ou, Oort), EV, PUB, vec![]).await == (None, vec![]));
        }
        let prod = include_str!("alert_sender.rs").split_once("#[cfg(test)]");
        assert!(!prod.unwrap().0.contains("webhook_delivery"));
        assert!(!prod.unwrap().0.contains("momo_outbox"));
    }

    #[tokio::test]
    async fn three_mock_receivers_and_redirect_block() {
        async fn mock(st: u16, loc: &str) -> (SocketAddr, Seen) {
            let (seen, loc): (Seen, String) = (Default::default(), loc.into());
            let h = move |State(s): State<Seen>, b: String| {
                let loc = loc.clone();
                async move {
                    s.lock().unwrap().push(b);
                    let mut r = Response::builder().status(st);
                    if !loc.is_empty() {
                        r = r.header("location", loc);
                    }
                    r.body(axum::body::Body::empty()).unwrap()
                }
            };
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let a = l.local_addr().unwrap();
            let app = Router::new().route("/h", any(h)).with_state(seen.clone());
            tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
            (a, seen)
        }
        async fn via(c: &SenderConfig, a: SocketAddr) -> Option<R> {
            let post = move |f, mut u: OutboundUrl, _, b: Vec<u8>| async move {
                u.absolute = format!("http://{}:{}/h", u.host, a.port());
                post_alert(Duration::from_secs(2), f, &u, a, &b).await
            };
            send_alert(c, EV, None, &Dns(PUB), Duration::ZERO, post).await
        }
        for (f, u) in [(Oort, O_URL), (Slack, S_URL), (Discord, D_URL)] {
            let (a, seen) = mock(200, "").await;
            let r = via(&cfg(true, Some(u), f), a).await;
            let g = seen.lock().unwrap();
            assert_eq!((r, g.len()), (Some(R::Sent), 1), "{f}");
            assert!(g[0].contains(EV) && g[0].contains("firing") && !g[0].contains("alert7778"));
        }
        let rc = cfg(true, Some("https://alerts.example.invalid/r"), Oort);
        for st in [302, 307] {
            let (trap, trap_s) = mock(200, "").await;
            let (redir, redir_s) = mock(st, &format!("http://{trap}/h")).await;
            let r = via(&rc, redir).await;
            let counts = (redir_s.lock().unwrap().len(), trap_s.lock().unwrap().len());
            assert_eq!((r, counts), (Some(R::Failed), (1, 0)), "{st}");
        }
    }
}
