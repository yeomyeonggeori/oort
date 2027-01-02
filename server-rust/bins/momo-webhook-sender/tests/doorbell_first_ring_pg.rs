//! ADR-0171 증보 (#8092) — an outside agent that a doorbell wakes, from the registration to its answer: the real router, the
//! sender's own loop and a real PostgreSQL. What is played is the far side, a routine that runs when its webhook is called with the
//! right key (`Routine`). The server sends nothing itself: every ring here is the sender's.
//!
//! ```text
//! DATABASE_URL=postgres://momo:change-me-postgres@localhost:23202/momo \
//!   cargo test -p momo-webhook-sender --test momo_webhook_sender_integration doorbell_first_ring -- --ignored --test-threads=1
//! ```

#[path = "../../momo-server/tests/agent_port_events/fixture.rs"]
mod fixture;

use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use fixture::{
    rpc_in, seed, start_server_with, Era, Hosted, OUTBOUND_MASTER_KEY, SCOPES as GRANTED,
};
use momo_db::{sqlx, with_tenant_tx, PgPool};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool_with_max, momo_relay_pool_with_max,
    superuser_pool,
};
use momo_webhook::OutboundUrl;
use momo_webhook_sender::delivery::DeliveryResult;
use momo_webhook_sender::{DoorbellTransport, DoorbellWorker, SenderConfig};
use serde_json::{json, Value};
use uuid::Uuid;

/// The key the routine gave, and one it did not: made when the tests run.
static KEY: LazyLock<String> = LazyLock::new(a_key);

fn a_key() -> String {
    format!("{}-{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// What is shown of a key.
fn masked(key: &str) -> String {
    format!("••••{}", &key[key.len() - 4..])
}

/// The routine's webhook.
#[derive(Clone)]
struct Routine {
    /// The keys it was called with, and when.
    rung: Arc<Mutex<Vec<(String, Instant)>>>,
    takes: Duration,
    /// Somebody registers another key while the first ring is under way.
    meanwhile: Option<(PgPool, Uuid, Uuid, Uuid)>,
}

impl DoorbellTransport for Routine {
    async fn ring(&self, url: &OutboundUrl, secret: &str, body: &[u8]) -> DeliveryResult {
        assert_eq!(url.absolute, "https://example.com/routines/hook");
        assert_eq!(body, br#"{"kind":"oort.doorbell.v1"}"#);
        let nth = {
            let mut rung = self.rung.lock().unwrap();
            rung.push((secret.to_string(), Instant::now()));
            rung.len()
        };
        tokio::time::sleep(self.takes).await;
        if let (1, Some((pool, workspace, connection, human))) = (nth, self.meanwhile.clone()) {
            with_tenant_tx(&pool, workspace, move |conn| {
                Box::pin(async move {
                    momo_webhook::register_doorbell_in_tx(
                        conn,
                        workspace,
                        connection,
                        human,
                        "https://example.com/routines/hook",
                        &KEY,
                        OUTBOUND_MASTER_KEY,
                    )
                    .await
                })
            })
            .await
            .expect("another registration")
            .expect("it stands");
        }
        if secret == *KEY {
            DeliveryResult::Ok(200)
        } else {
            DeliveryResult::Permanent {
                reason: "unauthorized".to_string(),
                status: Some(401),
            }
        }
    }
}

struct World {
    su: PgPool,
    base: String,
    hosted: Hosted,
    routine: Routine,
    sender: tokio::task::JoinHandle<()>,
}

impl Drop for World {
    fn drop(&mut self) {
        self.sender.abort();
    }
}

async fn world(wait: Duration, takes: Duration, meanwhile: bool) -> World {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    // The sender sees every workspace: nothing of another test's is left to ring.
    sqlx::query("DELETE FROM hosted_agent_doorbell")
        .execute(&su)
        .await
        .expect("isolate");
    let app = momo_app_pool_with_max(8).await;
    let base = start_server_with(app.clone(), |state| {
        state.with_doorbell_first_ring_wait(wait)
    })
    .await;
    let hosted = seed(&su, false).await;
    let routine = Routine {
        rung: Arc::default(),
        takes,
        meanwhile: meanwhile.then_some((app, hosted.workspace, hosted.connection, hosted.human)),
    };
    // As it ships, its pace too.
    let config =
        SenderConfig::for_target(database_url(), OUTBOUND_MASTER_KEY).with_doorbell_enabled(true);
    let worker = DoorbellWorker::new(momo_relay_pool_with_max(4).await, routine.clone(), config);
    let sender = tokio::spawn(async move { worker.run(std::future::pending()).await });
    World {
        su,
        base,
        hosted,
        routine,
        sender,
    }
}

impl World {
    async fn register(&self, key: &str) -> (Value, Duration) {
        let began = Instant::now();
        let response = reqwest::Client::new()
            .put(format!(
                "{}/v1/workspaces/{}/hosted-agent-connections/{}/doorbell",
                self.base, self.hosted.workspace, self.hosted.connection
            ))
            .bearer_auth(&self.hosted.human_jwt)
            .json(&json!({"url": "https://example.com/routines/hook", "secret": key}))
            .send()
            .await
            .expect("register");
        assert_eq!(response.status().as_u16(), 200);
        let body: Value = response.json().await.expect("body");
        assert!(!body.to_string().contains(key), "the key is said nowhere");
        (body, began.elapsed())
    }

    fn rung(&self) -> Vec<String> {
        let rung = self.routine.rung.lock().unwrap();
        rung.iter().map(|(key, _)| key.clone()).collect()
    }

    async fn a_minute_later(&self) {
        for sql in [
            "UPDATE hosted_agent_doorbell_ring SET requested_at = requested_at - interval '61 seconds' WHERE connection_id = $1",
            "UPDATE hosted_agent_doorbell SET window_started_at = window_started_at - interval '61 seconds' WHERE connection_id = $1",
        ] {
            sqlx::query(sql)
                .bind(self.hosted.connection)
                .execute(&self.su)
                .await
                .expect("turn the clock");
        }
    }

    /// Somebody calls the agent: how long until the routine is rung.
    async fn call_rings(&self) -> Duration {
        let before = self.rung().len();
        let said = reqwest::Client::new()
            .post(format!(
                "{}/v1/workspaces/{}/channels/{}/messages",
                self.base, self.hosted.workspace, self.hosted.channel
            ))
            .bearer_auth(&self.hosted.human_jwt)
            .json(&json!({"clientMsgId": Uuid::new_v4(),
                          "body": format!("@{} 회의록 정리해 줘요", self.hosted.handle)}))
            .send()
            .await
            .expect("a call");
        assert_eq!(said.status().as_u16(), 201);
        let called = Instant::now();
        while self.rung().len() == before {
            assert!(called.elapsed() < Duration::from_secs(20), "nobody rings");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        called.elapsed()
    }

    async fn tool(&self, name: &str, arguments: Value) -> Value {
        let (status, body) = rpc_in(
            &self.base,
            &self.hosted.bearer,
            Era::Modern,
            ("tools/call", Some(name)),
            json!(1),
            json!({"name": name, "arguments": arguments}),
        )
        .await;
        let body: Value = serde_json::from_slice(&body).expect("JSON");
        assert_eq!(status, 200, "{name}: {body}");
        body["result"]["structuredContent"].clone()
    }
}

/// From the address and the key a person pastes to an answer in the room. A wrong key is told at once, and the registration stands
/// all the same; the right one is delivered; then a call rings the routine, which takes the work and answers.
///
/// RED: `ask_first_ring_in_tx` left out of the registration (`pending`, and nothing rung).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_routine_is_registered_tried_called_and_answers() {
    let world = world(Duration::from_secs(12), Duration::from_millis(20), false).await;
    let (wrong, _) = world.register(&a_key()).await;
    assert_eq!(
        wrong["ring"],
        json!({"result": "failed", "status": "http_401"}),
        "{wrong}"
    );
    assert_eq!(wrong["lastStatus"], "http_401");

    world.a_minute_later().await;
    let (right, took) = world.register(&KEY).await;
    assert_eq!(
        right["ring"],
        json!({"result": "delivered", "status": "ok_200"}),
        "{right}"
    );
    assert_eq!(right["secretMasked"], masked(&KEY));
    assert!(right["lastFiredAtMs"].as_i64() >= right["registeredAtMs"].as_i64());
    println!("a registration answered with its first ring after {took:?}");
    assert!(took < Duration::from_secs(3), "{took:?}");
    assert_eq!(world.rung().len(), 2, "one ring for a registration");

    world.a_minute_later().await;
    println!("a call rang after {:?}", world.call_rings().await);
    assert!(GRANTED.contains(&"agent:runs:callback"));
    let started = world.tool("oort_job_start", json!({})).await;
    let done = world
        .tool(
            "oort_run_complete",
            json!({"leaseHandle": started["job"]["leaseHandle"], "status": "succeeded",
                   "body": "정리했어요"}),
        )
        .await;
    assert!(done["messageId"].is_string(), "{done}");
}

/// A receiver that is slow is registered too: the answer does not wait for it longer than it is meant to.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_slow_routine_is_registered_and_its_ring_is_told_later() {
    let world = world(Duration::from_secs(1), Duration::from_secs(3), false).await;
    let (slow, took) = world.register(&KEY).await;
    assert_eq!(slow["ring"], json!({"result": "pending"}), "{slow}");
    assert!(took < Duration::from_secs(3), "{took:?}");
    for tries in 0.. {
        let status: Option<String> = sqlx::query_scalar(
            "SELECT last_status FROM hosted_agent_doorbell WHERE connection_id = $1",
        )
        .bind(world.hosted.connection)
        .fetch_one(&world.su)
        .await
        .expect("the doorbell");
        if status.as_deref() == Some("ok_200") {
            break;
        }
        assert!(tries < 100, "{status:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// How a ring went is said of the address and key that were rung, and of no others. RED: `AND secret_sealed = $4` taken out of
/// `record_doorbell_fire_in_tx` (the new key is said to be refused, and was never tried).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_ring_says_nothing_of_a_key_registered_while_it_was_under_way() {
    let world = world(Duration::from_secs(2), Duration::from_millis(200), true).await;
    let replaced = a_key();
    let (first, _) = world.register(&replaced).await;
    assert_eq!(first["ring"], json!({"result": "pending"}), "{first}");
    tokio::time::sleep(Duration::from_millis(600)).await;
    let (shown, status): (String, Option<String>) = sqlx::query_as(
        "SELECT secret_masked, last_status FROM hosted_agent_doorbell WHERE connection_id = $1",
    )
    .bind(world.hosted.connection)
    .fetch_one(&world.su)
    .await
    .expect("the doorbell");
    assert_eq!((shown, status), (masked(&KEY), None));
    assert_eq!(world.rung(), [replaced]);
}

/// A call made right after the registration rings when the ten seconds between two rings are over: the first ring is a ring like
/// any other, and no call is lost to it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_call_right_after_the_registration_rings_within_the_gap_between_two() {
    let world = world(Duration::from_secs(12), Duration::from_millis(20), false).await;
    let (right, _) = world.register(&KEY).await;
    assert_eq!(right["ring"]["result"], "delivered", "{right}");
    let waited = world.call_rings().await;
    println!("a call right after a registration rang after {waited:?}");
    assert!((5..=11).contains(&waited.as_secs()), "{waited:?}");
    assert_eq!(world.rung().len(), 2);
}
