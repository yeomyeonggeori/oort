//! ADR-0162 증보 12 EV-T19 (#8092) — the event door end to end, with the hosts it is built for.
//!
//! The real router, the real drain and a real PostgreSQL. What is played is the far side: a host
//! that calls the Agent Port over HTTP, and the webhook receiver it hands us. Each host is as strict
//! as the client it stands for, so an answer that client could not use fails here.
//!
//! | host | stands for | what it does and insists on |
//! |---|---|---|
//! | `Kind::ChatGpt` | the OpenAI MCP Events page and the requests seen in public reports (2026-12) | reads `capabilities.events`; sends no `Mcp-Name`, and on the legacy era no `Mcp-Method` and no `_meta`; `cursor: null` |
//! | `Kind::Spec` | SEP-3415 and its TypeScript SDK client | reads `capabilities.extensions` and `supportedVersions`; sends `Mcp-Name`, `maxAgeMs`; unsubscribes with the url alone |
//!
//! Both throw a modern answer away unless its `resultType` is `complete` (MCP 2026-07-28), and both
//! use the SDK's receiver rule: a signing secret is found by `X-MCP-Subscription-Id`, or among the
//! secrets of subscribes that have no id yet, and nowhere else.
//!
//! SEP-3415 defines its extension from 2026-07-28 on, so `Kind::Spec` on the legacy era stands for
//! a client of its drafts: the same params, the top-level capability.
//!
//! ```text
//! DATABASE_URL=postgres://momo:change-me-postgres@localhost:23202/momo \
//!   cargo test -p momo-webhook-sender --test agent_events_hosts_e2e_pg -- --ignored --test-threads=1
//! ```
//!
//! Its own binary because the install switch is a process-wide value. The real socket hop
//! (`PinnedEventTransport`) is not measured here: it refuses a loopback receiver by design.

#[path = "../../momo-server/tests/agent_port_events/fixture.rs"]
mod fixture;

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, TimeDelta, Utc};
use fixture::{
    first_answer, rpc_in, seed, start_server, workspace_switch, Era, Hosted, CALLBACK, EVENT_NAME,
    MODERN_VERSION, OUTBOUND_MASTER_KEY, RECEIVER_HOST, SECRET,
};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::routes::agent_port_events::{pin_install_for_tests, EventsInstallConfig};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, momo_relay_pool_with_max, superuser_pool,
};
use momo_webhook::agent_events as events;
use momo_webhook::{HostResolver, OutboundUrl, OutboundUrlError};
use momo_webhook_sender::agent_events::{
    EventSenderConfig, EventSignalWorker, EventTransport, TransportAnswer,
};
use serde_json::{json, Value};
use uuid::Uuid;

const PUBLIC_IP: IpAddr = IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34));
const EXTENSION: &str = "io.modelcontextprotocol/events";

// ---------------------------------------------------------------------------
// The receiver
// ---------------------------------------------------------------------------

struct PublicResolver;

impl HostResolver for PublicResolver {
    async fn resolve(&self, _authority: &str) -> Result<Vec<IpAddr>, OutboundUrlError> {
        Ok(vec![PUBLIC_IP])
    }
}

#[derive(Default)]
struct Mailbox {
    /// Secrets of subscribes whose id is not known yet.
    pending: Vec<String>,
    /// Secrets by subscription id.
    bound: HashMap<String, String>,
    /// The subscription id of every verification that was answered.
    verified: Vec<String>,
    /// Every event that was accepted, with its subscription id.
    events: Vec<(String, Value)>,
    /// While set, every event is answered with this status.
    down: Option<u16>,
}

/// The host's webhook endpoint (`receiver.ts` and `webhookRequest.ts` of the MCP TypeScript SDK).
#[derive(Clone, Default)]
struct Receiver(Arc<Mutex<Mailbox>>);

impl Receiver {
    fn with<T>(&self, read: impl FnOnce(&mut Mailbox) -> T) -> T {
        read(&mut self.0.lock().expect("mailbox"))
    }

    fn answer(&self, headers: &[(&'static str, String)], raw: &[u8]) -> (u16, Value) {
        let header = |name: &str| {
            headers
                .iter()
                .find(|(known, _)| known.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.clone())
        };
        let (Some(id), Some(timestamp), Some(signature), Some(subscription), Some(media)) = (
            header("webhook-id"),
            header("webhook-timestamp"),
            header("webhook-signature"),
            header("X-MCP-Subscription-Id"),
            header("Content-Type"),
        ) else {
            return (400, Value::Null);
        };
        let Ok(timestamp) = timestamp.parse::<i64>() else {
            return (400, Value::Null);
        };
        if (Utc::now().timestamp() - timestamp).abs() > 300 || media != "application/json" {
            return (400, Value::Null);
        }
        let Ok(body) = serde_json::from_slice::<Value>(raw) else {
            return (400, Value::Null);
        };
        let signed_by = |secret: &String| {
            let key = events::parse_signing_secret(secret).expect("the host's own secret");
            events::standard_webhook_signature(&key, &id, timestamp, raw) == signature
        };
        self.with(|mailbox| {
            if body["type"] == "verification" {
                if !mailbox.bound.get(&subscription).is_some_and(signed_by) {
                    let Some(at) = mailbox.pending.iter().position(signed_by) else {
                        return (401, Value::Null);
                    };
                    let secret = mailbox.pending.remove(at);
                    mailbox.bound.insert(subscription.clone(), secret);
                }
                mailbox.verified.push(subscription);
                return (200, json!({"challenge": body["challenge"]}));
            }
            match mailbox.bound.get(&subscription) {
                None => return (503, Value::Null),
                Some(secret) if !signed_by(secret) => return (401, Value::Null),
                Some(_) => {}
            }
            if let Some(status) = mailbox.down {
                return (status, Value::Null);
            }
            assert_eq!(body["eventId"], id.as_str(), "webhook-id is the eventId");
            mailbox.events.push((subscription, body));
            (200, json!({}))
        })
    }
}

impl EventTransport for Receiver {
    async fn post(
        &self,
        url: &OutboundUrl,
        pinned: SocketAddr,
        headers: &[(&'static str, String)],
        body: &[u8],
    ) -> TransportAnswer {
        assert_eq!(url.absolute, CALLBACK);
        assert_eq!(
            pinned,
            SocketAddr::new(PUBLIC_IP, 443),
            "the vetted address"
        );
        let (status, answer) = self.answer(headers, body);
        TransportAnswer {
            status: Some(status),
            body: serde_json::to_vec(&answer).expect("answer"),
            timed_out: false,
        }
    }
}

// ---------------------------------------------------------------------------
// The server's side
// ---------------------------------------------------------------------------

struct World {
    su: PgPool,
    base: String,
    hosted: Hosted,
    receiver: Receiver,
    drains: Arc<AtomicUsize>,
    drain: tokio::task::JoinHandle<()>,
}

impl Drop for World {
    fn drop(&mut self) {
        self.drain.abort();
    }
}

/// A server with both switches on, one OAuth connection, and the sender's drain running.
async fn world() -> World {
    pin_install_for_tests(EventsInstallConfig {
        enabled: true,
        allowed_hosts: vec![RECEIVER_HOST.to_string()],
    });
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    // The drain sees every tenant: start from empty event tables.
    for table in [
        "agent_port_event_subscription",
        "agent_port_event_verification",
        "agent_port_event_attempt",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(&su)
            .await
            .expect("isolate");
    }
    let base = start_server(momo_app_pool_with_max(8).await).await;
    let hosted = seed(&su, true).await;
    workspace_switch(&su, &hosted, true).await;
    let receiver = Receiver::default();
    let worker = EventSignalWorker::with_resolver(
        momo_relay_pool_with_max(4).await,
        receiver.clone(),
        PublicResolver,
        EventSenderConfig {
            enabled: true,
            allowed_hosts: vec![RECEIVER_HOST.to_string()],
            master_key: OUTBOUND_MASTER_KEY.to_string(),
            batch_size: 50,
            // No joining window: every request for work is one signal, so signals can be counted.
            cooldown: Duration::ZERO,
            urgent_gap: Duration::ZERO,
            poll_interval: Duration::from_millis(50),
        },
    );
    let drains = Arc::new(AtomicUsize::new(0));
    let done = drains.clone();
    let drain = tokio::spawn(async move {
        loop {
            worker.drain_once().await.expect("drain");
            done.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });
    World {
        su,
        base,
        hosted,
        receiver,
        drains,
        drain,
    }
}

impl World {
    /// The owner asks the agent for something in the channel they share.
    async fn ask_in_the_channel(&self, words: &str) {
        let response = reqwest::Client::new()
            .post(format!(
                "{}/v1/workspaces/{}/channels/{}/messages",
                self.base, self.hosted.workspace, self.hosted.channel
            ))
            .bearer_auth(&self.hosted.human_jwt)
            .json(&json!({"clientMsgId": Uuid::new_v4(),
                          "body": format!("@{} {words}", self.hosted.handle)}))
            .send()
            .await
            .expect("post a message");
        assert_eq!(response.status().as_u16(), 201, "{words}");
    }

    /// Two whole drains from now: whatever was due has left.
    async fn settle(&self) {
        let until = self.drains.load(Ordering::SeqCst) + 2;
        while self.drains.load(Ordering::SeqCst) < until {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn count(&self, table: &str) -> i64 {
        sqlx::query_scalar(&format!(
            "SELECT count(*)::bigint FROM {table} WHERE connection_id = $1"
        ))
        .bind(self.hosted.connection)
        .fetch_one(&self.su)
        .await
        .expect("count")
    }

    /// Ask, wait for the drain, and hand back the events that arrived since.
    async fn signals_for(&self, words: &str) -> Vec<(String, Value)> {
        let before = self.receiver.with(|mailbox| mailbox.events.len());
        self.ask_in_the_channel(words).await;
        self.settle().await;
        self.receiver
            .with(|mailbox| mailbox.events[before..].to_vec())
    }
}

// ---------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    ChatGpt,
    Spec,
}

struct Host<'w> {
    world: &'w World,
    kind: Kind,
    /// The era of the first look around and of tool calls.
    tools: Era,
    /// The era of `events/subscribe` and `events/unsubscribe`.
    events: Era,
}

/// What a subscribe answered.
#[derive(Debug, Clone)]
struct Lease {
    id: String,
    refresh_before: DateTime<Utc>,
}

impl Host<'_> {
    /// One call; the JSON-RPC `error`, or a `result` this host would keep.
    async fn call(&self, era: Era, method: &str, params: Value) -> Result<Value, Value> {
        let hosted = &self.world.hosted;
        // The modern era mirrors a tool's name. The two event methods that name an event mirror it
        // for SEP-3415 alone.
        let mirrors = match method {
            "tools/call" => era == Era::Modern,
            "events/subscribe" | "events/unsubscribe" => self.kind == Kind::Spec,
            _ => false,
        };
        let name = params["name"].as_str().map(str::to_string);
        let (status, answer) = rpc_in(
            &self.world.base,
            &hosted.bearer,
            era,
            (method, name.as_deref().filter(|_| mirrors)),
            json!(Uuid::new_v4().to_string()),
            params,
        )
        .await;
        let answer: Value = serde_json::from_slice(&answer).expect("a JSON-RPC answer");
        if let Some(error) = answer.get("error") {
            return Err(error.clone());
        }
        assert_eq!(status, 200, "{method}: {answer}");
        let result = answer["result"].clone();
        if era == Era::Modern {
            assert_eq!(
                result["resultType"], "complete",
                "{method}: a value the client does not know makes the answer invalid"
            );
        }
        Ok(result)
    }

    /// The first look around: the capability where this host looks for it, and the one event.
    async fn look_around(&self) {
        let first = first_answer(&self.world.base, &self.world.hosted.bearer, self.tools).await;
        match (self.kind, self.tools) {
            (Kind::Spec, Era::Modern) => {
                assert_eq!(first["resultType"], "complete");
                let versions = first["supportedVersions"].as_array().expect("versions");
                assert!(versions.contains(&json!(MODERN_VERSION)), "{first}");
                assert!(
                    first["capabilities"]["extensions"][EXTENSION].is_object(),
                    "{first}"
                );
            }
            _ => assert!(first["capabilities"]["events"].is_object(), "{first}"),
        }
        let listed = self
            .call(self.tools, "events/list", json!({}))
            .await
            .expect("events/list");
        let listed = listed["events"].as_array().expect("events");
        assert_eq!(listed.len(), 1);
        let event = &listed[0];
        assert_eq!(event["name"], EVENT_NAME);
        assert!(event["description"].is_string());
        assert!(event["delivery"]
            .as_array()
            .expect("delivery modes")
            .contains(&json!("webhook")));
        assert_eq!(event["inputSchema"]["type"], "object");
        assert_eq!(event["payloadSchema"]["type"], "object");
    }

    /// ChatGPT was seen opening every legacy event call with a fresh `initialize`.
    async fn hello(&self) {
        if self.events == Era::Legacy {
            first_answer(&self.world.base, &self.world.hosted.bearer, Era::Legacy).await;
        }
    }

    async fn subscribe(&self, ttl_ms: Value) -> Result<Lease, Value> {
        self.hello().await;
        let mut params = json!({
            "name": EVENT_NAME,
            "arguments": {},
            "delivery": {"mode": "webhook", "url": CALLBACK, "secret": SECRET},
            "cursor": null,
            "ttlMs": ttl_ms
        });
        if self.kind == Kind::Spec {
            params["maxAgeMs"] = json!(300_000);
        }
        let asked_at = Utc::now();
        let result = self.call(self.events, "events/subscribe", params).await?;
        assert_eq!(result["cursor"], Value::Null, "no replay");
        assert_eq!(result["truncated"], false);
        let refresh_before: DateTime<Utc> = result["refreshBefore"]
            .as_str()
            .expect("a finite end")
            .parse()
            .expect("ISO 8601");
        if let Some(ttl) = ttl_ms.as_i64() {
            assert!(
                refresh_before <= asked_at + TimeDelta::milliseconds(ttl) + TimeDelta::seconds(20),
                "not longer than asked"
            );
        }
        Ok(Lease {
            id: result["id"].as_str().expect("id").to_string(),
            refresh_before,
        })
    }

    async fn unsubscribe(&self) {
        self.hello().await;
        let delivery = match self.kind {
            Kind::ChatGpt => json!({"mode": "webhook", "url": CALLBACK}),
            Kind::Spec => json!({"url": CALLBACK}),
        };
        self.call(
            self.events,
            "events/unsubscribe",
            json!({"name": EVENT_NAME, "arguments": {}, "delivery": delivery}),
        )
        .await
        .expect("events/unsubscribe");
    }

    async fn tool(&self, name: &str, arguments: Value) -> Value {
        let result = self
            .call(
                self.tools,
                "tools/call",
                json!({"name": name, "arguments": arguments}),
            )
            .await
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        result["structuredContent"].clone()
    }

    /// Woken by a signal that says nothing, the host reads its inbox, takes the work and ends it.
    async fn do_the_work(&self) {
        let inbox = self.tool("oort_inbox_read", json!({})).await;
        assert!(
            inbox["events"]
                .as_array()
                .expect("inbox")
                .iter()
                .any(|event| event["kind"] == "agent_job"),
            "{inbox}"
        );
        let started = self.tool("oort_job_start", json!({})).await;
        let done = self
            .tool(
                "oort_run_complete",
                json!({"leaseHandle": started["job"]["leaseHandle"], "status": "succeeded",
                       "body": "회의록 정리했어요"}),
            )
            .await;
        assert!(done["messageId"].is_string(), "{done}");
    }
}

/// The whole way: look around, subscribe for an hour, prove the callback, be asked in a channel, get
/// one signed signal that carries nothing, read the inbox, finish the work, renew, and leave.
async fn walk(kind: Kind, tools: Era, events: Era) {
    let world = world().await;
    let host = Host {
        world: &world,
        kind,
        tools,
        events,
    };
    host.look_around().await;

    // Known as a pending secret until the first subscribe is accepted, and never offered again.
    world
        .receiver
        .with(|mailbox| mailbox.pending.push(SECRET.to_string()));
    let lease = host
        .subscribe(json!(3_600_000))
        .await
        .expect("a subscription");
    assert!(lease.refresh_before > Utc::now() + TimeDelta::minutes(59));
    let verified = world.receiver.with(|mailbox| mailbox.verified.clone());
    assert_eq!(verified, [lease.id.as_str()], "checked once, under its id");

    let signals = world.signals_for("이번 주 회의록을 정리해 줄래요?").await;
    assert_eq!(signals.len(), 1, "one request for work, one signal");
    let (subscription, event) = &signals[0];
    assert_eq!(subscription, &lease.id);
    assert_eq!(event["name"], EVENT_NAME);
    assert_eq!(event["data"], json!({}), "content zero (EV2 ③)");
    assert_eq!(event["cursor"], Value::Null);
    assert!(event["timestamp"]
        .as_str()
        .is_some_and(|at| at.parse::<DateTime<Utc>>().is_ok()));
    host.do_the_work().await;

    let renewed = host.subscribe(json!(7_200_000)).await.expect("renewed");
    assert_eq!(renewed.id, lease.id, "a renewal keeps the id");
    assert!(renewed.refresh_before > lease.refresh_before + TimeDelta::minutes(59));
    let verified = world.receiver.with(|mailbox| mailbox.verified.len());
    assert_eq!(verified, 1, "a renewal is not checked again");
    let signals = world.signals_for("다음 주 일정도 모아 줄래요?").await;
    assert_eq!(signals.len(), 1, "and signals still arrive");
    host.do_the_work().await;

    host.unsubscribe().await;
    host.unsubscribe().await; // idempotent
    let signals = world.signals_for("한 번 더 봐 줄래요?").await;
    assert!(signals.is_empty(), "nothing after leaving: {signals:?}");
    assert_eq!(world.count("agent_port_event_subscription").await, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn chatgpt_walks_the_modern_era() {
    walk(Kind::ChatGpt, Era::Modern, Era::Modern).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn chatgpt_walks_the_legacy_era() {
    walk(Kind::ChatGpt, Era::Legacy, Era::Legacy).await;
}

/// What the public reports show today: the look around and the tools on the modern era, the
/// subscription alone on the legacy one.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn chatgpt_walks_with_tools_modern_and_the_subscription_legacy() {
    walk(Kind::ChatGpt, Era::Modern, Era::Legacy).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_specification_client_walks_the_modern_era() {
    walk(Kind::Spec, Era::Modern, Era::Modern).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_client_of_the_specification_drafts_walks_the_legacy_era() {
    walk(Kind::Spec, Era::Legacy, Era::Legacy).await;
}

/// EV-T13 · EV7: a receiver that was down long enough for the subscription to stop itself is woken
/// again by subscribing again with the same secret. The check reaches it under the id it knows; under
/// a new id it could not find the secret, would answer 401, and would never be signalled again.
/// RED: `new_subscription_id()` for every verification in `begin_subscribe_in_tx`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_stopped_subscription_is_taken_up_again_with_the_same_secret() {
    let world = world().await;
    let host = Host {
        world: &world,
        kind: Kind::Spec,
        tools: Era::Modern,
        events: Era::Modern,
    };
    world
        .receiver
        .with(|mailbox| mailbox.pending.push(SECRET.to_string()));
    let lease = host.subscribe(Value::Null).await.expect("a subscription");

    world.receiver.with(|mailbox| mailbox.down = Some(404));
    for round in 1..=events::SUSPEND_AFTER_CONSECUTIVE_FAILURES {
        assert!(world.signals_for(&format!("부탁 {round}")).await.is_empty());
    }
    let stopped: bool = sqlx::query_scalar(
        "SELECT suspended_at IS NOT NULL FROM agent_port_event_subscription WHERE connection_id = $1",
    )
    .bind(world.hosted.connection)
    .fetch_one(&world.su)
    .await
    .expect("subscription row");
    assert!(stopped, "five failures in a row stop the subscription");
    world.receiver.with(|mailbox| mailbox.down = None);
    assert!(
        world.signals_for("받을 수 있나요?").await.is_empty(),
        "a stopped subscription sends nothing"
    );

    let resumed = host.subscribe(Value::Null).await.expect("taken up again");
    assert_eq!(resumed.id, lease.id);
    let verified = world.receiver.with(|mailbox| mailbox.verified.clone());
    assert_eq!(verified, [lease.id.as_str(), lease.id.as_str()]);
    assert!(
        !world.signals_for("이제 받을 수 있나요?").await.is_empty(),
        "signals arrive again"
    );
}

/// EV4: a grant that ran out sends nothing and leaves no row. (A short grant makes this an ordinary
/// end; on the fixed day it hardly ever came.) Control: the same request signals before the end.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_short_grant_that_ran_out_sends_nothing() {
    let world = world().await;
    let host = Host {
        world: &world,
        kind: Kind::ChatGpt,
        tools: Era::Modern,
        events: Era::Legacy,
    };
    world
        .receiver
        .with(|mailbox| mailbox.pending.push(SECRET.to_string()));
    let lease = host
        .subscribe(json!(1_800_000))
        .await
        .expect("half an hour");
    assert!(lease.refresh_before <= Utc::now() + TimeDelta::minutes(30));
    assert_eq!(world.signals_for("끝나기 전").await.len(), 1, "control");
    sqlx::query(
        "UPDATE agent_port_event_subscription SET expires_at = now() - interval '1 second' \
          WHERE connection_id = $1",
    )
    .bind(world.hosted.connection)
    .execute(&world.su)
    .await
    .expect("the end passes");
    assert!(world.signals_for("끝난 뒤").await.is_empty());
    assert_eq!(world.count("agent_port_event_subscription").await, 0);
}
