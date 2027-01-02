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
    first_answer, refresh_token_of, rpc_in, seed, start_server, workspace_switch, Era, Hosted,
    CALLBACK, CLIENT_ID, EVENT_NAME, ISSUER, MODERN_VERSION, OUTBOUND_MASTER_KEY, PATH,
    RECEIVER_HOST, SECRET,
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
            "delivery": {"mode": "webhook", "url": CALLBACK, "secret": SECRET.as_str()},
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
/// RED: a random id for every verification in `begin_subscribe_in_tx`.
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

/// EV-T13 · EV4 (증보 21 DP6): however a subscription ended, the host takes it up again with the
/// secret it has. This receiver was offered the secret as a new one once and knows it by its
/// subscription id since, so a check under any other id is a 401 and leaves the host without signals.
/// RED: a random id in `begin_subscribe_in_tx`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_strict_host_checks_out_with_the_same_secret_after_every_end() {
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
    let lease = host.subscribe(Value::Null).await.expect("a subscription");
    let ends = [
        "it ran out",
        "the receiver said 410",
        "the workspace switched it off",
        "the host left",
    ];
    for end in ends {
        match end {
            "it ran out" => {
                sqlx::query(
                    "UPDATE agent_port_event_subscription \
                        SET expires_at = now() - interval '1 second' WHERE connection_id = $1",
                )
                .bind(world.hosted.connection)
                .execute(&world.su)
                .await
                .expect("the end passes");
                world.settle().await;
            }
            "the receiver said 410" => {
                world.receiver.with(|mailbox| mailbox.down = Some(410));
                assert!(world.signals_for("받을 수 있나요?").await.is_empty());
                world.receiver.with(|mailbox| mailbox.down = None);
            }
            "the workspace switched it off" => {
                for enabled in [false, true] {
                    let switched = reqwest::Client::new()
                        .put(format!(
                            "{}/v1/workspaces/{}/agent-port-events",
                            world.base, world.hosted.workspace
                        ))
                        .bearer_auth(&world.hosted.human_jwt)
                        .json(&json!({"enabled": enabled}))
                        .send()
                        .await
                        .expect("the switch");
                    assert_eq!(switched.status().as_u16(), 200);
                }
            }
            _ => host.unsubscribe().await,
        }
        assert_eq!(
            world.count("agent_port_event_subscription").await,
            0,
            "{end}"
        );
        let again = host
            .subscribe(Value::Null)
            .await
            .unwrap_or_else(|error| panic!("{end}: {error}"));
        assert_eq!(again.id, lease.id, "{end}");
        let signals = world.signals_for("다시 받을 수 있나요?").await;
        assert_eq!(signals.len(), 1, "{end}: signals arrive again");
        assert_eq!(signals[0].0, lease.id, "{end}");
    }
    let verified = world.receiver.with(|mailbox| mailbox.verified.clone());
    assert_eq!(verified, vec![lease.id; 1 + ends.len()]);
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

// ---------------------------------------------------------------------------
// ADR-0162 증보 21: a host that sleeps longer than its access token lives
// ---------------------------------------------------------------------------

impl World {
    /// The credentials of `classes` are a minute past their end, as if the clock had been turned.
    async fn pass_the_end(&self, classes: &[&str]) {
        for class in classes {
            let moved = sqlx::query(
                "UPDATE token SET expires_at = now() - interval '1 minute' \
                  WHERE hosted_connection_id = $1 AND credential_class = $2",
            )
            .bind(self.hosted.connection)
            .bind(class)
            .execute(&self.su)
            .await
            .expect("turn the clock")
            .rows_affected();
            assert_eq!(moved, 1, "{class}");
        }
    }

    /// Spend a refresh token at the token endpoint, as the host does after a 401.
    async fn renew(&self, refresh: &str) -> (u16, Value) {
        let resource = format!("{ISSUER}{PATH}");
        let response = reqwest::Client::new()
            .post(format!("{}/v1/oauth/token", self.base))
            .form(&[
                ("grant_type", "refresh_token"),
                ("client_id", CLIENT_ID),
                ("refresh_token", refresh),
                ("resource", resource.as_str()),
            ])
            .send()
            .await
            .expect("token endpoint");
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn status(&self) -> String {
        sqlx::query_scalar("SELECT status::text FROM hosted_agent_connection WHERE id = $1")
            .bind(self.hosted.connection)
            .fetch_one(&self.su)
            .await
            .expect("connection")
    }

    /// (answers the agent wrote, lines that say it is not connected, open or finished jobs) in the
    /// channel.
    async fn aftermath(&self) -> (i64, i64, i64) {
        sqlx::query_as(
            "SELECT (SELECT count(*) FROM message m \
                      WHERE m.channel_id = $2 AND m.author_member_id = hc.agent_member_id \
                        AND m.type = 'text'), \
                    (SELECT count(*) FROM message m \
                      WHERE m.channel_id = $2 AND m.body LIKE '%연결이 끊겨 있어서%'), \
                    (SELECT count(*) FROM outbox o \
                      WHERE o.workspace_id = hc.workspace_id AND o.kind = 'agent_job' \
                        AND o.partition_key = hc.agent_member_id) \
               FROM hosted_agent_connection hc WHERE hc.id = $1",
        )
        .bind(self.hosted.connection)
        .bind(self.hosted.channel)
        .fetch_one(&self.su)
        .await
        .expect("aftermath")
    }
}

fn chatgpt(world: &World) -> Host<'_> {
    Host {
        world,
        kind: Kind::ChatGpt,
        tools: Era::Modern,
        events: Era::Legacy,
    }
}

/// DP2 · DP3: asked 31 minutes after it last spoke, the host is rung once, learns from one 401 that
/// it is time to renew, renews, and answers once. Nobody is told it is gone. RED: the access
/// token's own end alone in `hosted_attached_sql` (0 signals, 0 jobs and the line), or in
/// `lock_connection_of_dead_credential_in_tx` (the 401 ends the connection, the renewal is refused).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_host_that_slept_past_its_access_token_is_rung_renews_and_answers() {
    let mut world = world().await;
    world
        .receiver
        .with(|mailbox| mailbox.pending.push(SECRET.to_string()));
    let lease = chatgpt(&world)
        .subscribe(Value::Null)
        .await
        .expect("a subscription");

    world.pass_the_end(&["hosted_oauth_access"]).await;
    let signals = world.signals_for("자는 동안 부탁해요").await;
    assert_eq!(signals.len(), 1, "one request for work, one signal");
    assert_eq!(signals[0].0, lease.id);
    assert_eq!(world.aftermath().await, (0, 0, 1), "queued, and no line");

    let (status, _) = rpc_in(
        &world.base,
        &world.hosted.bearer,
        Era::Modern,
        ("tools/list", None),
        json!(1),
        json!({}),
    )
    .await;
    assert_eq!(status, 401, "the old access token opens nothing");
    assert_eq!(world.status().await, "active");
    let (status, renewed) = world.renew(&refresh_token_of(&world.hosted)).await;
    assert_eq!(status, 200, "{renewed}");
    world.hosted.bearer = renewed["access_token"]
        .as_str()
        .expect("a new access token")
        .to_string();

    chatgpt(&world).do_the_work().await;
    world.settle().await;
    assert_eq!(world.aftermath().await, (1, 0, 1), "one answer");
    assert_eq!(world.receiver.with(|mailbox| mailbox.events.len()), 1);
    assert_eq!(world.signals_for("하나 더 부탁해요").await.len(), 1);
}

/// DP2, the other side: a connection that cannot renew is not attached. The person is told so at
/// once, nothing is queued and nobody is rung. While the host slept both credentials passed their
/// end, or its refresh token alone was taken back, or that token was spent twice (EV10 · 불변식 6:
/// that ends everything), or the host itself signed out. RED: dropping `rt.expires_at > now()` or
/// `rt.revoked_at IS NULL` from `hosted_credential_stands_sql` turns the first or the second.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_host_that_can_no_longer_renew_is_said_to_be_gone_and_is_not_rung() {
    for end in ["both ran out", "taken back", "spent twice", "signed out"] {
        let world = world().await;
        world
            .receiver
            .with(|mailbox| mailbox.pending.push(SECRET.to_string()));
        chatgpt(&world)
            .subscribe(Value::Null)
            .await
            .expect("a subscription");
        let refresh = refresh_token_of(&world.hosted);
        match end {
            "both ran out" => {
                world
                    .pass_the_end(&["hosted_oauth_access", "hosted_oauth_refresh"])
                    .await;
            }
            "taken back" => {
                world.pass_the_end(&["hosted_oauth_access"]).await;
                sqlx::query(
                    "UPDATE token SET revoked_at = now() \
                      WHERE hosted_connection_id = $1 AND credential_class = 'hosted_oauth_refresh'",
                )
                .bind(world.hosted.connection)
                .execute(&world.su)
                .await
                .expect("taken back");
            }
            "spent twice" => {
                assert_eq!(world.renew(&refresh).await.0, 200, "the first use");
                let (status, again) = world.renew(&refresh).await;
                assert_eq!((status, &again["error"]), (400, &json!("invalid_grant")));
            }
            _ => {
                let left = reqwest::Client::new()
                    .post(format!("{}/v1/oauth/revoke", world.base))
                    .form(&[("client_id", CLIENT_ID), ("token", refresh.as_str())])
                    .send()
                    .await
                    .expect("revoke");
                assert_eq!(left.status().as_u16(), 200);
                assert_eq!(world.status().await, "cleanup_pending");
            }
        }
        assert!(world.signals_for("아직 있나요?").await.is_empty());
        assert_eq!(world.aftermath().await, (0, 1, 0), "{end}");
    }
}

// ---------------------------------------------------------------------------
// #8092: a night's rest, and what one call costs on this side
// ---------------------------------------------------------------------------

impl World {
    /// The clock is turned on by that many hours for everything that runs out or was noted on this connection.
    async fn hours_pass(&self, hours: i32) {
        for sql in [
            "UPDATE token SET expires_at = expires_at - make_interval(hours => $2) WHERE hosted_connection_id = $1",
            "UPDATE agent_port_event_subscription \
                SET expires_at = expires_at - make_interval(hours => $2), \
                    window_started_at = window_started_at - make_interval(hours => $2), \
                    recent_sent_at = ARRAY(SELECT at - make_interval(hours => $2) FROM unnest(recent_sent_at) at) \
              WHERE connection_id = $1",
            "UPDATE hosted_agent_connection SET proved_at = proved_at - make_interval(hours => $2) WHERE id = $1",
            "UPDATE hosted_agent_liveness \
                SET last_inbox_read_at = last_inbox_read_at - make_interval(hours => $2), \
                    last_claim_at = last_claim_at - make_interval(hours => $2), \
                    last_run_event_at = last_run_event_at - make_interval(hours => $2), \
                    last_ping_at = last_ping_at - make_interval(hours => $2), \
                    last_tool_call_at = last_tool_call_at - make_interval(hours => $2), \
                    last_tool_error_at = last_tool_error_at - make_interval(hours => $2) \
              WHERE connection_id = $1",
        ] {
            sqlx::query(sql)
                .bind(self.hosted.connection)
                .bind(hours)
                .execute(&self.su)
                .await
                .expect("turn the clock");
        }
    }

    /// The host calls with what it has, is told to renew, and does.
    async fn renew_after_a_401(&mut self, refresh: &str) -> String {
        let (status, _) = rpc_in(
            &self.base,
            &self.hosted.bearer,
            Era::Modern,
            ("tools/list", None),
            json!(1),
            json!({}),
        )
        .await;
        assert_eq!(status, 401, "the old access token opens nothing");
        let (status, renewed) = self.renew(refresh).await;
        assert_eq!(status, 200, "{renewed}");
        let word = |key: &str| renewed[key].as_str().expect(key).to_string();
        self.hosted.bearer = word("access_token");
        word("refresh_token")
    }

    /// Whether the owner is told that the agent sleeps, of a call made two minutes ago.
    async fn said_to_sleep(&self, words: &str) -> bool {
        let run: Uuid = sqlx::query_scalar(
            "SELECT r.id FROM agent_run r JOIN message m ON m.id = r.trigger_message_id \
              WHERE r.workspace_id = $1 AND m.body LIKE '%' || $2",
        )
        .bind(self.hosted.workspace)
        .bind(words)
        .fetch_one(&self.su)
        .await
        .expect("the run");
        sqlx::query(
            "UPDATE outbox SET created_at = now() - interval '2 minutes', available_at = now() - interval '2 minutes' \
              WHERE workspace_id = $1 AND kind = 'agent_job' AND lower(payload->>'run_id') = $2::text",
        )
        .bind(self.hosted.workspace)
        .bind(run.to_string())
        .execute(&self.su)
        .await
        .expect("two minutes ago");
        let page: Value = reqwest::Client::new()
            .get(format!(
                "{}/v1/workspaces/{}/channels/{}/agent-runs/progress",
                self.base, self.hosted.workspace, self.hosted.channel
            ))
            .bearer_auth(&self.hosted.human_jwt)
            .send()
            .await
            .expect("progress")
            .json()
            .await
            .expect("a page");
        let mut runs = page["runs"].as_array().expect("runs").iter();
        let row = runs
            .find(|row| row["id"] == json!(run))
            .unwrap_or_else(|| panic!("no {run} in {page}"));
        row["asleep"] == json!(true)
    }
}

/// The first call of the morning. Ten hours after the host last spoke its access token is long over, its subscription has fourteen
/// hours left and its refresh token thirty days less a night: it is rung once, renews after one 401 and answers, and nobody is told
/// that it sleeps. A day and a half without a word is another thing: the subscription ran out, nothing rings, the call waits, and
/// now it is said to sleep. When it comes by itself it renews, subscribes again and does the work that waited.
///
/// RED: the access token's own end alone in `hosted_attached_sql` (no signal in the morning); `SignalPath::Subscription => false` in
/// `agent_asleep` (said to sleep in the morning).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_host_answers_the_first_call_of_the_morning() {
    let mut world = world().await;
    let secret = || SECRET.to_string();
    world
        .receiver
        .with(|mailbox| mailbox.pending.push(secret()));
    chatgpt(&world)
        .subscribe(Value::Null)
        .await
        .expect("a subscription");
    let refresh = refresh_token_of(&world.hosted);

    world.hours_pass(10).await;
    assert_eq!(world.signals_for("좋은 아침이에요").await.len(), 1);
    assert!(!world.said_to_sleep("좋은 아침이에요").await);
    let refresh = world.renew_after_a_401(&refresh).await;
    chatgpt(&world).do_the_work().await;
    world.settle().await;
    assert_eq!(world.aftermath().await, (1, 0, 1), "one answer, no line");
    assert_eq!(world.receiver.with(|mailbox| mailbox.events.len()), 1);

    world.hours_pass(36).await;
    assert!(world.signals_for("주말 잘 쉬었어요?").await.is_empty());
    assert_eq!(world.aftermath().await, (1, 0, 2), "it waits, and no line");
    assert_eq!(world.count("agent_port_event_subscription").await, 0);
    assert!(world.said_to_sleep("주말 잘 쉬었어요?").await);

    world.renew_after_a_401(&refresh).await;
    world
        .receiver
        .with(|mailbox| mailbox.pending.push(secret()));
    chatgpt(&world)
        .subscribe(Value::Null)
        .await
        .expect("a subscription again");
    chatgpt(&world).do_the_work().await;
    world.settle().await;
    assert_eq!(world.aftermath().await, (2, 0, 2), "both are answered");
}

/// What one call costs on this side, with the sender's own loop at the pace it ships with: from the answer that the message is
/// stored to the signal at the host, and from the host's answer to the answer's message in the room. The relay to the open apps
/// is not in it. Neither is ever a second for a call that comes alone. One that comes right after a signal waits for the ten
/// seconds between two signals (`urgent_gap`), which is meant: a host just told looks for all that waits.
///
/// RED: the `poll_interval` of a second that `EventSenderConfig::from_env` had.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn this_side_takes_less_than_a_second_of_a_call() {
    let world = world().await;
    world.drain.abort();
    let pace = EventSenderConfig::from_env(OUTBOUND_MASTER_KEY);
    let looks_every = pace.poll_interval;
    let worker = EventSignalWorker::with_resolver(
        momo_relay_pool_with_max(4).await,
        world.receiver.clone(),
        PublicResolver,
        EventSenderConfig {
            enabled: true,
            allowed_hosts: vec![RECEIVER_HOST.to_string()],
            ..pace
        },
    );
    let drain = tokio::spawn(async move { worker.run(std::future::pending()).await });
    world
        .receiver
        .with(|mailbox| mailbox.pending.push(SECRET.to_string()));
    let host = chatgpt(&world);
    host.subscribe(Value::Null).await.expect("a subscription");

    let (mut out, mut back) = (Vec::new(), Vec::new());
    for nth in 0..12u64 {
        // At every moment of the sender's clock, which the signal before has just told, and past the window of the call before.
        tokio::time::sleep(Duration::from_millis(1_854 * nth % 3_000)).await;
        sqlx::query(
            "UPDATE agent_port_event_subscription SET window_started_at = now() - interval '2 minutes' \
              WHERE connection_id = $1",
        )
        .bind(world.hosted.connection)
        .execute(&world.su)
        .await
        .expect("the window of the call before is over");
        let before = world.receiver.with(|mailbox| mailbox.events.len());
        world.ask_in_the_channel(&format!("부탁 {nth}번")).await;
        let stored = std::time::Instant::now();
        while world.receiver.with(|mailbox| mailbox.events.len()) == before {
            assert!(stored.elapsed() < Duration::from_secs(20), "no signal");
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        out.push(stored.elapsed());
        let started = host.tool("oort_job_start", json!({})).await;
        let answered = std::time::Instant::now();
        let done = host
            .tool(
                "oort_run_complete",
                json!({"leaseHandle": started["job"]["leaseHandle"], "status": "succeeded", "body": "했어요"}),
            )
            .await;
        assert!(done["messageId"].is_string(), "{done}");
        back.push(answered.elapsed());
    }
    let before = world.receiver.with(|mailbox| mailbox.events.len());
    world.ask_in_the_channel("바로 이어서 하나 더").await;
    let stored = std::time::Instant::now();
    while world.receiver.with(|mailbox| mailbox.events.len()) == before {
        assert!(stored.elapsed() < Duration::from_secs(20), "no signal");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let next = stored.elapsed();
    println!("right after a signal: {next:?}");
    assert!((5..=11).contains(&next.as_secs()), "{next:?}");
    drain.abort();
    for (what, mut times) in [("stored -> signal", out), ("answer -> room", back)] {
        times.sort_unstable();
        let (middle, worst) = (times[times.len() / 2], times[times.len() - 1]);
        println!(
            "{what}: middle {middle:?}, worst {worst:?} of {}",
            times.len()
        );
        assert!(worst < Duration::from_secs(1), "{what}: {times:?}");
    }
    assert!(looks_every <= Duration::from_millis(500), "{looks_every:?}");
}
