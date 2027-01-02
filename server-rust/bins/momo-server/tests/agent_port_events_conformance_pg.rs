//! ADR-0162 증보 12 · ADR-0171 #6744 증보 (#6767) — the Agent Port event door over HTTP, with
//! the install switch **on**: the real router against a `momo_app` pool.
//!
//! Needs the `<NNN>_agent_port_event_subscription` migration in `server/Migrations`.
//!
//! ```text
//! DATABASE_URL=postgres://momo:change-me-postgres@localhost:23202/momo \
//!   cargo test -p momo-server --test agent_port_events_conformance_pg -- --ignored --test-threads=1
//! ```
//!
//! The install switch is a process-wide value (`OnceLock`), so the switch-off case lives in its
//! own binary, `agent_port_events_install_off_pg`. Both protocol eras go through every rule here
//! (#8092): a legacy subscription is the same subscription.

#[path = "agent_port_events/fixture.rs"]
mod fixture;

use std::time::Duration;

use chrono::{DateTime, TimeDelta, Utc};
use fixture::{
    assert_the_door_is_closed, consent_decision, consent_preview, exchange, first_answer, person,
    put_switch, refresh_token_of, rpc, rpc_in, seed, seed_in, sign_in_request, spent_code_of,
    start_server, subscribe_params, switch_lines, switch_row, unsubscribe_params,
    waiting_connection, workspace_switch, Era, Hosted, CALLBACK, CLIENT_ID, ERAS, EVENT_NAME,
    ISSUER, PATH, RECEIVER_HOST, REDIRECT_URI, SCOPES, SECRET,
};
use fixture::{jwt_secret, sign_in_request_from, start_server_with, CHATGPT};
use momo_auth::agent_wake::{make_wake_address_in_tx, AgentWakeKeys, WakeAddressVia};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::routes::agent_port_events::{install, pin_install_for_tests, EventsInstallConfig};
use momo_server::routes::agent_wake::{WakeDoor, WAKE_DOOR_CONNECTIONS};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool};
use momo_webhook::agent_events::{VERIFY_ATTEMPTS_PER_HOUR, VERIFY_FAILURES_BEFORE_BLOCK};
use serde_json::{json, Value};

async fn setup() -> (PgPool, String) {
    pin_install_for_tests(EventsInstallConfig {
        enabled: true,
        allowed_hosts: vec![RECEIVER_HOST.to_string()],
    });
    assert!(
        install().enabled,
        "this binary runs with the install switch on"
    );
    ensure_schema_and_roles();
    let su = superuser_pool().await;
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
    // The wake door (ADR-0162 증보 22, #8092) is open and remembers no answer.
    let wake = WakeDoor::new(
        momo_app_pool_with_max(WAKE_DOOR_CONNECTIONS).await,
        wake_keys(),
    )
    .with_same_answer_for(Duration::ZERO);
    let base = start_server_with(momo_app_pool_with_max(8).await, |mut state| {
        state.agent_wake = Some(std::sync::Arc::new(wake));
        state
    })
    .await;
    (su, base)
}

fn json_of(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).expect("JSON-RPC body")
}

/// One call of `hosted` in `era`: the HTTP status and the JSON-RPC body.
async fn ask(base: &str, hosted: &Hosted, era: Era, method: &str, params: Value) -> (u16, Value) {
    let (status, answer) =
        rpc_in(base, &hosted.bearer, era, (method, None), json!(5), params).await;
    (status, json_of(&answer))
}

/// A modern result says it is complete; a legacy one has no such field.
fn assert_result_type(era: Era, answer: &Value) {
    assert_eq!(
        answer["result"].get("resultType"),
        (era == Era::Modern).then_some(&json!("complete")),
        "{era:?}: {answer}"
    );
}

async fn rows(su: &PgPool, table: &str, connection: uuid::Uuid) -> i64 {
    sqlx::query_scalar(&format!(
        "SELECT count(*)::bigint FROM {table} WHERE connection_id = $1"
    ))
    .bind(connection)
    .fetch_one(su)
    .await
    .expect("count")
}

async fn audit_actions(su: &PgPool, workspace: uuid::Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT action FROM audit_log WHERE workspace_id = $1 AND action LIKE 'agent_port.events.%' \
          ORDER BY created_at, action",
    )
    .bind(workspace)
    .fetch_all(su)
    .await
    .expect("audit actions")
}

/// Stands in for `momo-webhook-sender` (measured in its own suite): claim the pending
/// verification and record `verdict`. Returns once one row was answered.
async fn answer_verification(su: PgPool, verdict: Option<&'static str>) {
    for _ in 0..200 {
        let mut conn = su.acquire().await.expect("conn");
        let claims = momo_webhook::agent_events::claim_verifications(&mut conn, 10)
            .await
            .expect("claim");
        if let Some(claim) = claims.first() {
            momo_webhook::agent_events::record_verification_result(
                &mut conn,
                claim.id,
                verdict.is_none(),
                verdict,
            )
            .await
            .expect("record");
            return;
        }
        drop(conn);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no verification was queued");
}

/// EV-T6 · EV8: install on but the workspace switch off (no row, then an explicit false) — the
/// door is closed byte for byte. Turning it on opens it (control). RED: dropping the switch join
/// in `door_open_in_tx`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t6_a_workspace_switch_that_is_off_closes_the_door_byte_for_byte() {
    let (su, base) = setup().await;
    let hosted = seed(&su, true).await;
    assert_the_door_is_closed(&su, &base, &hosted, "no switch row").await;
    workspace_switch(&su, &hosted, false).await;
    assert_the_door_is_closed(&su, &base, &hosted, "switch false").await;

    workspace_switch(&su, &hosted, true).await;
    for era in ERAS {
        let (status, listed) = ask(&base, &hosted, era, "events/list", json!({})).await;
        assert_eq!(status, 200, "control: the door opens in {era:?}");
        assert_eq!(listed["result"]["events"][0]["name"], EVENT_NAME);
        assert_eq!(
            listed["result"]["events"].as_array().map(Vec::len),
            Some(1),
            "one event"
        );
        assert_result_type(era, &listed);
        let first = first_answer(&base, &hosted.bearer, era).await;
        assert_eq!(first["capabilities"]["events"], json!({}), "{era:?}");
        assert_eq!(
            first["capabilities"]["extensions"].get("io.modelcontextprotocol/events"),
            (era == Era::Modern).then_some(&json!({})),
            "{era:?}: the extension exists on the modern era alone"
        );
    }
}

/// EV-T1 ①: a static-bearer connection never sees the door, even with both switches on.
/// RED: dropping `auth_mode = 'oauth'` / the access-credential class from `door_open_in_tx`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t1_a_static_connection_never_sees_the_event_door() {
    let (su, base) = setup().await;
    let hosted = seed(&su, false).await;
    workspace_switch(&su, &hosted, true).await;
    // Control: the static bearer does reach the Agent Port.
    let (status, _) = rpc(&base, &hosted.bearer, "tools/list", json!(9), json!({})).await;
    assert_eq!(
        status, 200,
        "control: the static credential is a live caller"
    );
    assert_the_door_is_closed(&su, &base, &hosted, "static connection").await;
}

/// EV-T12 · EV-T10 · EV10: refused addresses and chooser arguments are answered closed, queue
/// no verification, and leave a content-free audit line; the attempt is still counted (EV3).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t12_refused_subscribe_calls_queue_nothing() {
    let (su, base) = setup().await;
    for era in ERAS {
        refused_calls_queue_nothing(&su, &base, era).await;
    }
}

async fn refused_calls_queue_nothing(su: &PgPool, base: &str, era: Era) {
    let hosted = seed(su, true).await;
    workspace_switch(su, &hosted, true).await;
    let mut counted = 0;
    for url in [
        "https://receiver.example.com:8443/x",
        "https://user@receiver.example.com/x",
        "https://93.184.216.34/x",
        "https://[2606:2800:220:1::]/x",
        "https://2130706433/x",
        "https://elsewhere.example.org/x",
    ] {
        let (status, answer) = ask(
            base,
            &hosted,
            era,
            "events/subscribe",
            subscribe_params(url),
        )
        .await;
        assert_eq!(status, 400, "{era:?} {url}");
        assert_eq!(answer["error"]["code"], -32602, "{era:?} {url}: {answer}");
        counted += 1;
        assert_eq!(
            rows(su, "agent_port_event_attempt", hosted.connection).await,
            counted
        );
    }
    for extra in [
        json!({"name": EVENT_NAME, "arguments": {"channel": "general"},
               "delivery": {"mode": "webhook", "url": CALLBACK, "secret": SECRET.as_str()}}),
        json!({"name": "oort.something_else", "arguments": {},
               "delivery": {"mode": "webhook", "url": CALLBACK, "secret": SECRET.as_str()}}),
        json!({"name": EVENT_NAME, "arguments": {}, "extra": 1,
               "delivery": {"mode": "webhook", "url": CALLBACK, "secret": SECRET.as_str()}}),
        json!({"name": EVENT_NAME, "arguments": {}, "ttlMs": "3600000",
               "delivery": {"mode": "webhook", "url": CALLBACK, "secret": SECRET.as_str()}}),
        json!({"name": EVENT_NAME, "arguments": {},
               "delivery": {"mode": "webhook", "url": CALLBACK, "secret": "x".repeat(200)}}),
    ] {
        let (status, answer) = ask(base, &hosted, era, "events/subscribe", extra).await;
        assert_eq!(status, 400);
        assert_eq!(answer["error"]["code"], -32602);
    }
    assert_eq!(
        rows(su, "agent_port_event_verification", hosted.connection).await,
        0
    );
    assert_eq!(
        rows(su, "agent_port_event_subscription", hosted.connection).await,
        0
    );
    let refused = audit_actions(su, hosted.workspace).await;
    assert_eq!(
        refused
            .iter()
            .filter(|a| *a == "agent_port.events.refused")
            .count(),
        6,
        "{refused:?}"
    );
    let leaked: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log a WHERE a.workspace_id = $1 \
            AND (a::text LIKE '%whsec_%' OR a::text LIKE '%/x%')",
    )
    .bind(hosted.workspace)
    .fetch_one(su)
    .await
    .expect("audit scan");
    assert_eq!(leaked, 0, "no address path and no secret in an audit line");
}

/// EV-T14 · EV3 · EV5: one attempt ledger for both eras. Five refused calls from each fill the
/// hour, and the eleventh — a good one, from the legacy era — is answered `-32015` with nothing
/// queued. RED: a legacy path that subscribes without `count_subscribe_attempt_in_tx`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t14_both_eras_spend_one_attempt_ledger() {
    let (su, base) = setup().await;
    let hosted = seed(&su, true).await;
    workspace_switch(&su, &hosted, true).await;
    for era in ERAS {
        for _ in 0..5 {
            let elsewhere = subscribe_params("https://elsewhere.example.org/x");
            let (_, answer) = ask(&base, &hosted, era, "events/subscribe", elsewhere).await;
            assert_eq!(answer["error"]["code"], -32602, "{era:?}: {answer}");
        }
    }
    let (status, capped) = ask(
        &base,
        &hosted,
        Era::Legacy,
        "events/subscribe",
        subscribe_params(CALLBACK),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(capped["error"]["code"], -32015, "{capped}");
    assert_eq!(capped["error"]["data"]["reason"], "rate_limited");
    assert_eq!(
        rows(&su, "agent_port_event_verification", hosted.connection).await,
        0
    );
}

/// The host's own registration path of a doorbell: the HTTP status.
async fn register_doorbell(base: &str, hosted: &Hosted) -> u16 {
    reqwest::Client::new()
        .put(format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections/{}/doorbell",
            hosted.workspace, hosted.connection
        ))
        .bearer_auth(&hosted.human_jwt)
        .json(&json!({
            "url": "https://example.com/automations/webhook/test",
            "secret": "doorbell-bearer-for-the-exclusion-check",
        }))
        .send()
        .await
        .expect("doorbell register")
        .status()
        .as_u16()
}

/// EV-T14 · EV3 · EV9 · EV10: past the address check and the attempt ledger, both eras meet the
/// same gates: a secret of the wrong shape, a doorbell on the connection, a full verification cap,
/// the block after failed verifications. Each refuses closed, queues nothing and leaves its own
/// reason in the audit. RED: a legacy path that leaves out `parse_signing_secret` or a check of
/// `begin_subscribe_in_tx`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t14_both_eras_meet_every_gate_before_the_verification() {
    let (su, base) = setup().await;
    for era in ERAS {
        for (reason, code) in [
            ("secret_shape", -32602),
            ("doorbell_present", -32602),
            ("verify_cap", -32015),
            ("verify_blocked", -32015),
        ] {
            let hosted = seed(&su, true).await;
            workspace_switch(&su, &hosted, true).await;
            let mut params = subscribe_params(CALLBACK);
            let past_verifications = match reason {
                "secret_shape" => {
                    params["delivery"]["secret"] = json!("whsec_c2hvcnQ=");
                    None
                }
                "doorbell_present" => {
                    assert_eq!(register_doorbell(&base, &hosted).await, 200);
                    None
                }
                "verify_cap" => Some((VERIFY_ATTEMPTS_PER_HOUR, true)),
                _ => Some((VERIFY_FAILURES_BEFORE_BLOCK, false)),
            };
            if let Some((count, ok)) = past_verifications {
                sqlx::query(
                    "INSERT INTO agent_port_event_attempt (workspace_id, connection_id, kind, ok) \
                     SELECT $1, $2, 'verify', $4 FROM generate_series(1, $3::bigint)",
                )
                .bind(hosted.workspace)
                .bind(hosted.connection)
                .bind(count)
                .bind(ok)
                .execute(&su)
                .await
                .expect("past verifications");
            }
            let (status, answer) = ask(&base, &hosted, era, "events/subscribe", params).await;
            assert_eq!(status, 400, "{era:?} {reason}: {answer}");
            assert_eq!(answer["error"]["code"], code, "{era:?} {reason}: {answer}");
            for table in [
                "agent_port_event_verification",
                "agent_port_event_subscription",
            ] {
                assert_eq!(
                    rows(&su, table, hosted.connection).await,
                    0,
                    "{era:?} {reason}"
                );
            }
            let refused: Vec<String> = sqlx::query_scalar(
                "SELECT detail->>'reason' FROM audit_log \
                  WHERE workspace_id = $1 AND action = 'agent_port.events.refused'",
            )
            .bind(hosted.workspace)
            .fetch_all(&su)
            .await
            .expect("audit reasons");
            assert_eq!(refused, [reason], "{era:?}");
        }
    }
}

/// EV-T15 · EV4: `refreshBefore` is the lifetime the host asked for, cut to this server's two
/// bounds, on the first subscribe (through the verification) and on every refresh, in both eras.
/// RED: passing the fixed lifetime to `begin_subscribe_in_tx` again.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t15_the_answer_grants_the_requested_lifetime_within_the_bounds() {
    let (su, base) = setup().await;
    let (floor, hour, day) = (30 * 60, 60 * 60, 24 * 60 * 60);
    for era in ERAS {
        let hosted = seed(&su, true).await;
        workspace_switch(&su, &hosted, true).await;
        for (call, (asked, granted)) in [
            (Some(json!(3_600_000)), hour), // the first subscribe
            (None, day),
            (Some(json!(60_000)), floor),
            (Some(json!(2_592_000_000_u64)), day),
            (Some(json!(7_200_000)), 2 * hour),
            (Some(Value::Null), day),
        ]
        .into_iter()
        .enumerate()
        {
            let mut params = subscribe_params(CALLBACK);
            if let Some(asked) = &asked {
                params["ttlMs"] = asked.clone();
            }
            let sender = (call == 0).then(|| tokio::spawn(answer_verification(su.clone(), None)));
            let before = Utc::now();
            let (status, answer) = ask(&base, &hosted, era, "events/subscribe", params).await;
            if let Some(sender) = sender {
                sender.await.expect("sender stand-in");
            }
            assert_eq!(status, 200, "{era:?} {asked:?}: {answer}");
            assert_result_type(era, &answer);
            let refresh_before: DateTime<Utc> = answer["result"]["refreshBefore"]
                .as_str()
                .expect("refreshBefore")
                .parse()
                .expect("RFC 3339");
            let lifetime = refresh_before - before;
            assert!(
                lifetime >= TimeDelta::seconds(granted - 1)
                    && lifetime <= TimeDelta::seconds(granted + 20),
                "{era:?} asked {asked:?}: got {lifetime}, want about {granted}s"
            );
            let stored: bool = sqlx::query_scalar(
                "SELECT date_trunc('second', expires_at) = $2 \
                   FROM agent_port_event_subscription WHERE connection_id = $1",
            )
            .bind(hosted.connection)
            .bind(refresh_before)
            .fetch_one(&su)
            .await
            .expect("stored end");
            assert!(stored, "{era:?} {asked:?}: the answer is the stored end");
        }
    }
}

/// EV1 · EV3 · EV4: subscribe waits for the sender's verdict and answers the MCP shape; the same
/// call again refreshes without a new verification; unsubscribe is idempotent; a failed verdict is
/// `-32015` with a closed reason. RED: answering before the verdict, or a refresh that re-verifies.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t4_subscribe_waits_for_the_verdict_and_refresh_unsubscribe_follow_the_mcp_shape() {
    let (su, base) = setup().await;
    for era in ERAS {
        subscribe_refresh_unsubscribe(&su, &base, era).await;
    }
}

async fn subscribe_refresh_unsubscribe(su: &PgPool, base: &str, era: Era) {
    let hosted = seed(su, true).await;
    workspace_switch(su, &hosted, true).await;

    let sender = tokio::spawn(answer_verification(su.clone(), None));
    let (status, first) = ask(
        base,
        &hosted,
        era,
        "events/subscribe",
        subscribe_params(CALLBACK),
    )
    .await;
    sender.await.expect("sender stand-in");
    assert_eq!(status, 200, "{era:?}: {first}");
    assert_result_type(era, &first);
    let id = first["result"]["id"]
        .as_str()
        .expect("subscription id")
        .to_string();
    assert!(id.starts_with("sub_"));
    assert!(first["result"]["refreshBefore"].is_string());
    assert_eq!(first["result"]["cursor"], Value::Null);
    assert_eq!(first["result"]["truncated"], false);
    assert_eq!(
        rows(su, "agent_port_event_subscription", hosted.connection).await,
        1
    );
    // EV5: what is stored is sealed.
    let plain: bool = sqlx::query_scalar(
        "SELECT position('whsec_'::bytea IN secret_sealed) > 0 \
           FROM agent_port_event_subscription WHERE connection_id = $1",
    )
    .bind(hosted.connection)
    .fetch_one(su)
    .await
    .expect("sealed secret");
    assert!(!plain, "{era:?}: the stored secret is sealed");

    let (status, again) = ask(
        base,
        &hosted,
        era,
        "events/subscribe",
        subscribe_params(CALLBACK),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(again["result"]["id"], id.as_str(), "a refresh keeps the id");
    let verifies: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM agent_port_event_attempt WHERE connection_id = $1 AND kind = 'verify'",
    )
    .bind(hosted.connection)
    .fetch_one(su)
    .await
    .expect("verify attempts");
    assert_eq!(verifies, 1, "the refresh did not verify again");

    // The first call spells the scheme differently; it must still match the stored
    // (normalized) address. The second is the idempotent repeat.
    for url in ["HTTPS://receiver.example.com/oort/events", CALLBACK] {
        let (status, gone) = ask(
            base,
            &hosted,
            era,
            "events/unsubscribe",
            unsubscribe_params(url),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            gone["result"],
            match era {
                Era::Modern => json!({"resultType": "complete"}),
                Era::Legacy => json!({}),
            }
        );
        assert_eq!(
            rows(su, "agent_port_event_subscription", hosted.connection).await,
            0,
            "{url}"
        );
    }

    let sender = tokio::spawn(answer_verification(su.clone(), Some("challenge_failed")));
    let (status, failed) = ask(
        base,
        &hosted,
        era,
        "events/subscribe",
        subscribe_params(CALLBACK),
    )
    .await;
    sender.await.expect("sender stand-in");
    assert_eq!(status, 400);
    assert_eq!(failed["error"]["code"], -32015, "{failed}");
    assert_eq!(failed["error"]["data"]["reason"], "challenge_failed");
    assert_eq!(
        rows(su, "agent_port_event_subscription", hosted.connection).await,
        0
    );

    let actions = audit_actions(su, hosted.workspace).await;
    for action in [
        "agent_port.events.subscribed",
        "agent_port.events.unsubscribed",
        "agent_port.events.verification_failed",
    ] {
        assert!(
            actions.iter().any(|a| a == action),
            "{action} in {actions:?}"
        );
    }
}

/// What the server's operator reads, collected while a guard is held (the test runtime has one
/// thread, so the server's tasks write here too).
#[derive(Clone, Default)]
struct OperatingLog(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for OperatingLog {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("log").extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl OperatingLog {
    fn lines(&self) -> Vec<String> {
        String::from_utf8(self.0.lock().expect("log").clone())
            .expect("utf-8")
            .lines()
            .map(str::to_string)
            .collect()
    }
}

/// EV2 ② · EV10 (ADR-0162 증보 21 DP8): a receiving host that is not on the operator's list is named in
/// the operating log, so that the operator can put it there, and nowhere else: the host that asked is
/// told what any refused address is told, and the name stands alone, without the path or the secret.
/// Control: an address refused for its shape names nothing. RED: dropping the `warn!` in
/// `subscribe`, or logging the whole address.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t12_an_unlisted_receiving_host_is_named_to_the_operator_alone() {
    let (su, base) = setup().await;
    let log = OperatingLog::default();
    let writer = log.clone();
    let _reading = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_writer(move || writer.clone())
            .with_ansi(false)
            .finish(),
    );
    let hosted = seed(&su, true).await;
    workspace_switch(&su, &hosted, true).await;
    for (url, named) in [
        ("https://user@elsewhere.example.org/hidden/path", 0),
        ("https://elsewhere.example.org:8443/hidden/path", 0),
        ("https://elsewhere.example.org/hidden/path", 1),
    ] {
        let (status, answer) = ask(
            &base,
            &hosted,
            Era::Modern,
            "events/subscribe",
            subscribe_params(url),
        )
        .await;
        assert_eq!(status, 400, "{url}");
        assert_eq!(
            answer["error"],
            json!({"code": -32602, "message": "invalid events params"}),
            "{url}: one answer for every refused address"
        );
        let lines = log.lines();
        let naming: Vec<&String> = lines
            .iter()
            .filter(|line| line.contains("elsewhere.example.org"))
            .collect();
        assert_eq!(naming.len(), named, "{url}: {lines:?}");
        assert!(naming.iter().all(|line| line.contains("WARN")));
    }
    for secret in ["/hidden", "whsec_", hosted.bearer.as_str()] {
        assert!(!log.lines().iter().any(|line| line.contains(secret)));
    }
}

/// Subscribe as the host does, with the sender's verdict stood in for.
async fn subscribed(su: &PgPool, base: &str) -> Hosted {
    let hosted = seed(su, true).await;
    workspace_switch(su, &hosted, true).await;
    let sender = tokio::spawn(answer_verification(su.clone(), None));
    let (status, answer) = ask(
        base,
        &hosted,
        Era::Modern,
        "events/subscribe",
        subscribe_params(CALLBACK),
    )
    .await;
    sender.await.expect("sender stand-in");
    assert_eq!(status, 200, "{answer}");
    hosted
}

/// EV6 · EV10 (ADR-0162 증보 21 DP8): a subscription that ends by somebody else's act leaves exactly
/// one line that names the host, says why, and whose act it was. A host that unsubscribes has a line
/// of its own instead. RED: taking `end_event_subscription_in_tx` out of one of the roads below, or
/// calling it after the change (the trigger has taken the row by then).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t5_a_subscription_that_ends_leaves_one_line_that_says_why() {
    let (su, base) = setup().await;
    let client = reqwest::Client::new();
    let resource = format!("{ISSUER}{PATH}");
    for (road, reason, by_a_person) in [
        ("the workspace switch", Some("switch_off"), true),
        ("disconnect", Some("disconnected"), true),
        ("a refresh token used twice", Some("grant_revoked"), false),
        ("a code used twice", Some("grant_revoked"), false),
        ("the host revokes", Some("grant_revoked"), false),
        ("a call on a dead credential", Some("grant_revoked"), false),
        ("the host unsubscribes", None, false),
    ] {
        let hosted = subscribed(&su, &base).await;
        let workspace = format!("{base}/v1/workspaces/{}", hosted.workspace);
        let refresh = refresh_token_of(&hosted);
        let form = |fields: &[(&str, &str)]| {
            let mut fields = fields.to_vec();
            fields.push(("client_id", CLIENT_ID));
            fields
                .into_iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .collect::<Vec<_>>()
        };
        let requests = match road {
            "the workspace switch" => vec![client
                .put(format!("{workspace}/agent-port-events"))
                .bearer_auth(&hosted.human_jwt)
                .json(&json!({"enabled": false}))],
            "disconnect" => vec![client
                .post(format!(
                    "{workspace}/hosted-agent-connections/{}/disconnect",
                    hosted.connection
                ))
                .bearer_auth(&hosted.human_jwt)
                .json(&json!({}))],
            "a refresh token used twice" => (0..2)
                .map(|_| {
                    client.post(format!("{base}/v1/oauth/token")).form(&form(&[
                        ("grant_type", "refresh_token"),
                        ("refresh_token", &refresh),
                        ("resource", &resource),
                    ]))
                })
                .collect(),
            "a code used twice" => {
                let code = spent_code_of(&su, &hosted).await;
                vec![client.post(format!("{base}/v1/oauth/token")).form(&form(&[
                    ("grant_type", "authorization_code"),
                    ("code", &code),
                    ("code_verifier", &"v".repeat(43)),
                    ("redirect_uri", REDIRECT_URI),
                    ("resource", &resource),
                ]))]
            }
            "the host revokes" => vec![client
                .post(format!("{base}/v1/oauth/revoke"))
                .form(&form(&[("token", &refresh)]))],
            "a call on a dead credential" => {
                take_back_access(&su, &hosted).await;
                assert_eq!(
                    rows(&su, "agent_port_event_subscription", hosted.connection).await,
                    1,
                    "control: taking it back alone ends nothing"
                );
                assert_eq!(call(&base, &hosted.bearer).await, 401);
                Vec::new()
            }
            _ => {
                let (status, _) = ask(
                    &base,
                    &hosted,
                    Era::Modern,
                    "events/unsubscribe",
                    unsubscribe_params(CALLBACK),
                )
                .await;
                assert_eq!(status, 200);
                Vec::new()
            }
        };
        for (nth, request) in requests.into_iter().enumerate() {
            let status = request.send().await.expect(road).status().as_u16();
            let refused = nth > 0 || road == "a code used twice";
            assert_eq!(status, if refused { 400 } else { 200 }, "{road}");
            if nth == 0 && road == "a refresh token used twice" {
                assert_eq!(
                    rows(&su, "agent_port_event_subscription", hosted.connection).await,
                    1,
                    "control: a renewal ends nothing"
                );
            }
        }
        assert_eq!(
            rows(&su, "agent_port_event_subscription", hosted.connection).await,
            0,
            "{road}"
        );
        let lines: Vec<(Option<uuid::Uuid>, Option<uuid::Uuid>, Value)> = sqlx::query_as(
            "SELECT actor_member_id, target_id, detail FROM audit_log \
              WHERE workspace_id = $1 AND action = 'agent_port.events.ended'",
        )
        .bind(hosted.workspace)
        .fetch_all(&su)
        .await
        .expect("end lines");
        let expected: Vec<_> = reason
            .map(|reason| {
                (
                    by_a_person.then_some(hosted.human),
                    Some(hosted.connection),
                    json!({"schema": "momo.agent_port.events.ended.v1",
                           "host": RECEIVER_HOST, "reason": reason}),
                )
            })
            .into_iter()
            .collect();
        assert_eq!(lines, expected, "{road}");
    }
}

/// Someone takes the access token back by hand. The refresh token stays good.
async fn take_back_access(su: &PgPool, hosted: &Hosted) {
    let taken = sqlx::query(
        "UPDATE token SET revoked_at = now() \
          WHERE hosted_connection_id = $1 AND credential_class = 'hosted_oauth_access'",
    )
    .bind(hosted.connection)
    .execute(su)
    .await
    .expect("take the access token back");
    assert_eq!(taken.rows_affected(), 1);
}

/// One ordinary Agent Port call: its status.
async fn call(base: &str, bearer: &str) -> u16 {
    rpc(base, bearer, "tools/list", json!(3), json!({})).await.0
}

/// What the connection of `hosted` reads as, and every line its end wrote.
async fn left_behind(su: &PgPool, hosted: &Hosted) -> Value {
    sqlx::query_scalar(
        "SELECT jsonb_build_object( \
           'status', hc.status::text, \
           'paused', (SELECT ap.paused FROM agent_profile ap \
                       WHERE ap.agent_member_id = hc.agent_member_id), \
           'live_credentials', (SELECT count(*) FROM token t \
              WHERE t.hosted_connection_id = hc.id AND t.revoked_at IS NULL), \
           'evidence', (SELECT jsonb_agg(ar.evidence) FROM hosted_agent_connection_artifact ar \
              WHERE ar.connection_id = hc.id AND ar.evidence IS NOT NULL), \
           'lines', (SELECT jsonb_agg(line ORDER BY line) FROM ( \
              SELECT a.action || ' ' || COALESCE(a.detail->>'reason', a.detail->>'trigger', \
                                                 a.detail->>'revoked_credential_count') AS line \
                FROM audit_log a \
               WHERE a.workspace_id = hc.workspace_id AND a.target_id = hc.id \
                 AND a.action IN ('agent_port.events.ended', 'hosted_agent.oauth.token_revoked', \
                                  'hosted_agent.connection.disconnect_started')) l)) \
           FROM hosted_agent_connection hc WHERE hc.id = $1",
    )
    .bind(hosted.connection)
    .fetch_one(su)
    .await
    .expect("what is left")
}

/// EV6 (ADR-0162 증보 21 DP2, HAP-E6): a host that signs out has ended the connection, and it reads so
/// at once. Nothing waits for a next call, which a host that left does not make. Either half of the
/// pair ends all of it, a second time adds nothing, and the lines count what was really taken back.
/// RED: `revoke` that takes back the credentials alone (the connection stays `active`).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t5_a_host_that_signs_out_leaves_an_ended_connection() {
    let (su, base) = setup().await;
    for half in ["refresh", "access"] {
        let hosted = subscribed(&su, &base).await;
        assert_eq!(left_behind(&su, &hosted).await["status"], "active");
        let token = match half {
            "refresh" => refresh_token_of(&hosted),
            _ => hosted.bearer.clone(),
        };
        for _ in 0..2 {
            let revoked = reqwest::Client::new()
                .post(format!("{base}/v1/oauth/revoke"))
                .form(&[("client_id", CLIENT_ID), ("token", token.as_str())])
                .send()
                .await
                .expect("revoke");
            assert_eq!(revoked.status().as_u16(), 200);
            assert_eq!(
                left_behind(&su, &hosted).await,
                json!({
                    "status": "cleanup_pending",
                    "paused": true,
                    "live_credentials": 0,
                    "evidence": ["oort revoked 2 hosted credential(s) on this connection"],
                    "lines": [
                        "agent_port.events.ended grant_revoked",
                        "hosted_agent.connection.disconnect_started host_revoked",
                        "hosted_agent.oauth.token_revoked 2",
                    ],
                }),
                "{half}"
            );
        }
        assert_eq!(call(&base, &hosted.bearer).await, 401);
        assert_eq!(
            left_behind(&su, &hosted).await["lines"]
                .as_array()
                .map(Vec::len),
            Some(3),
            "{half}: the refused call finds nothing more to end"
        );
    }
}

/// Wait until one backend stands behind another for a hosted connection's row.
async fn someone_waits_for_the_connection(su: &PgPool) {
    for _ in 0..200 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
              WHERE datname = current_database() AND wait_event_type = 'Lock' \
                AND query LIKE '%hosted_agent_connection%'",
        )
        .fetch_one(su)
        .await
        .expect("who waits");
        if waiting > 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("nobody waits for the connection");
}

/// EV6 · EV10 · HAP-E6, both places where a call finds its own credential dead: before the call is
/// admitted, and after it was, when the credential goes while the call waits for the connection. Each
/// ends the connection once and says so in one line that names the host. RED: ending the subscription
/// after the change of state in `end_fallen_connection_in_tx` (the trigger has taken the row by then).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t5_a_call_that_finds_its_credential_dead_ends_the_connection_with_its_line() {
    let (su, base) = setup().await;
    for road in ["before the call", "while the call waits"] {
        let hosted = subscribed(&su, &base).await;
        if road == "before the call" {
            take_back_access(&su, &hosted).await;
            assert_eq!(call(&base, &hosted.bearer).await, 401);
        } else {
            let mut other = su.begin().await.expect("another transaction");
            sqlx::query("SELECT 1 FROM hosted_agent_connection WHERE id = $1 FOR UPDATE")
                .bind(hosted.connection)
                .execute(&mut *other)
                .await
                .expect("it holds the connection");
            let (to, bearer) = (base.clone(), hosted.bearer.clone());
            let waiting = tokio::spawn(async move { call(&to, &bearer).await });
            someone_waits_for_the_connection(&su).await;
            sqlx::query(
                "UPDATE token SET revoked_at = now() \
                  WHERE hosted_connection_id = $1 AND credential_class = 'hosted_oauth_access'",
            )
            .bind(hosted.connection)
            .execute(&mut *other)
            .await
            .expect("and takes the access token back");
            other.commit().await.expect("commit");
            assert_eq!(waiting.await.expect("the call"), 401);
        }
        assert_eq!(
            left_behind(&su, &hosted).await,
            json!({
                "status": "cleanup_pending",
                "paused": true,
                "live_credentials": 0,
                "evidence": ["oort revoked 1 hosted credential(s) on this connection"],
                "lines": [
                    "agent_port.events.ended grant_revoked",
                    "hosted_agent.connection.disconnect_started credential_invalidated",
                ],
            }),
            "{road}"
        );
    }
}

/// HAP-E6 (ADR-0162 증보 21 DP3): a call on a credential that was taken back, and a renewal that
/// replaces that credential, at the same moment. The renewal came first, so the call ends nothing.
/// RED: dropping `FOR UPDATE OF hc` from `lock_connection_of_dead_credential_in_tx`: the call judges
/// the connection as it was before the renewal, and ends the renewed one.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t5_a_renewal_that_came_first_is_not_ended_by_the_credential_it_replaced() {
    let (su, base) = setup().await;
    let hosted = subscribed(&su, &base).await;
    take_back_access(&su, &hosted).await;
    let mut renewal = su.begin().await.expect("the renewal's transaction");
    sqlx::query("SELECT 1 FROM hosted_agent_connection WHERE id = $1 FOR UPDATE")
        .bind(hosted.connection)
        .execute(&mut *renewal)
        .await
        .expect("it holds the connection");
    let (to, bearer) = (base.clone(), hosted.bearer.clone());
    let late = tokio::spawn(async move { call(&to, &bearer).await });
    someone_waits_for_the_connection(&su).await;
    sqlx::query(
        "WITH next AS ( \
           INSERT INTO token (workspace_id, actor_member_id, kind, token_hash, scopes, label, \
                              credential_class, hosted_connection_id, audience, expires_at, \
                              oauth_client_id, oauth_request_id) \
           SELECT workspace_id, actor_member_id, kind, digest(id::text, 'sha256'), scopes, label, \
                  credential_class, hosted_connection_id, audience, now() + interval '30 minutes', \
                  oauth_client_id, oauth_request_id \
             FROM token WHERE hosted_connection_id = $1 AND credential_class = 'hosted_oauth_access' \
           RETURNING id) \
         UPDATE hosted_agent_connection SET active_token_id = (SELECT id FROM next) WHERE id = $1",
    )
    .bind(hosted.connection)
    .execute(&mut *renewal)
    .await
    .expect("the next access token");
    renewal.commit().await.expect("commit");
    assert_eq!(late.await.expect("the late call"), 401);
    assert_eq!(
        left_behind(&su, &hosted).await,
        json!({"status": "active", "paused": false, "live_credentials": 2,
               "evidence": null, "lines": null})
    );
    assert_eq!(
        rows(&su, "agent_port_event_subscription", hosted.connection).await,
        1
    );
}

// ---------------------------------------------------------------------------
// ADR-0162 증보 23: an admin who approves a sign-in turns the workspace's signals on
// ---------------------------------------------------------------------------

/// AS-T1: one approval is all it takes. The screen says so first and reading it moves nothing; then the
/// switch is open by the approver's hand, one line says through which connection, and the host, which
/// nobody told anything, subscribes. The next approval finds it open and adds no line. RED: leaving out
/// `open_switch_with_approval_in_tx` in `decide`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn as_t1_an_admins_approval_opens_the_switch_and_the_host_subscribes() {
    let (su, base) = setup().await;
    let hosted = seed(&su, true).await;
    let mut before = None;
    for nth in 0..2 {
        let connection = waiting_connection(&base, &hosted).await;
        let request = sign_in_request(&base).await;
        let (status, shown) =
            consent_preview(&base, hosted.workspace, &hosted.human_jwt, &request).await;
        assert_eq!(status, 200, "{shown}");
        assert_eq!(shown["turnsOnSignals"], true, "{nth}: {shown}");
        assert_eq!(shown["signalsNeedAdmin"], false, "{nth}: {shown}");
        assert_eq!(switch_row(&su, hosted.workspace).await, before, "{nth}");
        let (status, decision) = consent_decision(
            &base,
            hosted.workspace,
            &hosted.human_jwt,
            "approve",
            &request,
            connection,
            &SCOPES,
        )
        .await;
        assert_eq!(status, 200, "{decision}");
        let row = switch_row(&su, hosted.workspace).await.expect("a row");
        if nth == 0 {
            assert_eq!((row.0, row.1), (true, hosted.human));
            assert_eq!(
                switch_lines(&su, hosted.workspace).await,
                [(
                    Some(hosted.human),
                    json!({"schema": "momo.agent_port.events.switch_changed.v1",
                           "enabled": true, "subscriptions_ended": 0,
                           "via": "oauth_consent", "connection_id": connection}),
                )]
            );
            let newcomer = Hosted {
                connection,
                bearer: exchange(&base, &decision).await,
                ..hosted.clone()
            };
            let sender = tokio::spawn(answer_verification(su.clone(), None));
            let (status, answer) = ask(
                &base,
                &newcomer,
                Era::Legacy,
                "events/subscribe",
                subscribe_params(CALLBACK),
            )
            .await;
            sender.await.expect("sender stand-in");
            assert_eq!(status, 200, "{answer}");
            assert_eq!(
                rows(&su, "agent_port_event_subscription", connection).await,
                1
            );
        } else {
            assert_eq!(Some(&row), before.as_ref(), "the second approval");
            assert_eq!(switch_lines(&su, hosted.workspace).await.len(), 1);
        }
        before = Some(row);
    }
}

/// AS-T2 · AS3: a switch an admin has set is that admin's word, off or on. The screen reads it out, and
/// the approval of another admin leaves the row (who, when) and the lines as they were. RED: `DO UPDATE
/// SET enabled = true` in `open_unset_workspace_switch_in_tx`, or a preview that reads "no row" and
/// "off" as one.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn as_t2_a_switch_an_admin_has_set_stays_as_it_is() {
    let (su, base) = setup().await;
    for chosen in [false, true] {
        let hosted = seed(&su, true).await;
        let (_, other_jwt) = person(&su, &hosted, "admin").await;
        for enabled in [!chosen, chosen] {
            put_switch(&base, hosted.workspace, &other_jwt, enabled).await;
        }
        let row = switch_row(&su, hosted.workspace).await;
        assert_eq!(row.as_ref().map(|row| row.0), Some(chosen));
        let lines = switch_lines(&su, hosted.workspace).await;

        let connection = waiting_connection(&base, &hosted).await;
        let request = sign_in_request(&base).await;
        let (_, shown) =
            consent_preview(&base, hosted.workspace, &hosted.human_jwt, &request).await;
        assert_eq!(shown["turnsOnSignals"], chosen, "{shown}");
        assert_eq!(shown["signalsNeedAdmin"], false, "it is an admin: {shown}");
        assert_eq!(shown["signalsReachOthers"], i64::from(chosen), "{shown}");
        let (status, decision) = consent_decision(
            &base,
            hosted.workspace,
            &hosted.human_jwt,
            "approve",
            &request,
            connection,
            &SCOPES,
        )
        .await;
        assert_eq!(status, 200, "{decision}");
        assert_eq!(switch_row(&su, hosted.workspace).await, row, "{chosen}");
        assert_eq!(switch_lines(&su, hosted.workspace).await, lines, "{chosen}");
    }
}

/// AS3 · EV8: in a workspace where nobody has set the switch, "off" is off already, and an admin who says
/// it all the same has decided something: an approval no longer opens the switch. So it leaves its line,
/// once. RED: `set_workspace_switch_in_tx` that reads "no row" as "off".
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn as_t2_the_first_off_of_a_workspace_leaves_its_line() {
    let (su, base) = setup().await;
    let hosted = seed(&su, true).await;
    let line = [(
        Some(hosted.human),
        json!({"schema": "momo.agent_port.events.switch_changed.v1",
               "enabled": false, "subscriptions_ended": 0}),
    )];
    for nth in ["first", "again"] {
        put_switch(&base, hosted.workspace, &hosted.human_jwt, false).await;
        assert_eq!(switch_lines(&su, hosted.workspace).await, line, "{nth}");
    }
    let connection = waiting_connection(&base, &hosted).await;
    let request = sign_in_request(&base).await;
    let (_, shown) = consent_preview(&base, hosted.workspace, &hosted.human_jwt, &request).await;
    assert_eq!(shown["turnsOnSignals"], false, "{shown}");
    let (status, decision) = consent_decision(
        &base,
        hosted.workspace,
        &hosted.human_jwt,
        "approve",
        &request,
        connection,
        &SCOPES,
    )
    .await;
    assert_eq!(status, 200, "{decision}");
    let row = switch_row(&su, hosted.workspace).await.expect("a row");
    assert!(!row.0, "the approval leaves it off");
    assert_eq!(switch_lines(&su, hosted.workspace).await, line);
}

/// AS-T5 · AS1: the switch is the whole workspace's, so the screen says how many other sign-ins it
/// reaches: the ones attached now, a host resting past its access token among them. Not one that has
/// nothing left to renew with, a connection with a fixed key, one in another workspace, or the one that
/// waits. And open is not sent: another host gets nothing until it subscribes by itself. RED:
/// `count_attached_sign_ins_in_tx` without `auth_mode` (3), or with the access token's own end (1).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn as_t5_the_screen_counts_the_other_sign_ins_and_each_subscribes_by_itself() {
    let (su, base) = setup().await;
    let other = seed(&su, true).await;
    let resting = seed_in(&su, other.workspace, true).await;
    let gone = seed_in(&su, other.workspace, true).await;
    for (connection, class) in [
        (resting.connection, "hosted_oauth_access"),
        (gone.connection, "hosted_oauth_access"),
        (gone.connection, "hosted_oauth_refresh"),
    ] {
        let passed = sqlx::query(
            "UPDATE token SET expires_at = now() - interval '1 minute' \
              WHERE hosted_connection_id = $1 AND credential_class = $2",
        )
        .bind(connection)
        .bind(class)
        .execute(&su)
        .await
        .expect("turn the clock");
        assert_eq!(passed.rows_affected(), 1, "{class}");
    }
    seed_in(&su, other.workspace, false).await;
    seed(&su, true).await;

    let connection = waiting_connection(&base, &other).await;
    let request = sign_in_request(&base).await;
    let (status, shown) = consent_preview(&base, other.workspace, &other.human_jwt, &request).await;
    assert_eq!(status, 200, "{shown}");
    assert_eq!(
        (&shown["turnsOnSignals"], &shown["signalsReachOthers"]),
        (&json!(true), &json!(2)),
        "{shown}"
    );
    let (status, decision) = consent_decision(
        &base,
        other.workspace,
        &other.human_jwt,
        "approve",
        &request,
        connection,
        &SCOPES,
    )
    .await;
    assert_eq!(status, 200, "{decision}");
    let row = switch_row(&su, other.workspace).await.expect("a row");
    assert!(row.0, "the approval opened it");
    for table in [
        "agent_port_event_subscription",
        "agent_port_event_verification",
    ] {
        assert_eq!(rows(&su, table, other.connection).await, 0, "{table}");
    }
    let sender = tokio::spawn(answer_verification(su.clone(), None));
    let (status, answer) = ask(
        &base,
        &other,
        Era::Modern,
        "events/subscribe",
        subscribe_params(CALLBACK),
    )
    .await;
    sender.await.expect("sender stand-in");
    assert_eq!(status, 200, "{answer}");
    assert_eq!(
        rows(&su, "agent_port_event_subscription", other.connection).await,
        1
    );
}

/// AS-T4 · AS2: only an approval that stands moves the switch. Refusals are committed too (their lines
/// stay), so each of these would open it if it were opened anywhere but where the approval stands. RED:
/// calling `open_switch_with_approval_in_tx` before the ledger has answered.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn as_t4_a_decision_that_does_not_stand_moves_nothing() {
    let (su, base) = setup().await;
    for road in ["denied", "a scope nobody asked for", "too late", "twice"] {
        let hosted = seed(&su, true).await;
        let connection = waiting_connection(&base, &hosted).await;
        let request = sign_in_request(&base).await;
        let decide = |verb: &'static str, scopes: Vec<&'static str>| {
            let (base, request, hosted) = (&base, &request, &hosted);
            async move {
                consent_decision(
                    base,
                    hosted.workspace,
                    &hosted.human_jwt,
                    verb,
                    request,
                    connection,
                    &scopes,
                )
                .await
                .0
            }
        };
        let (status, expected) = match road {
            "denied" => (decide("deny", Vec::new()).await, 200),
            "a scope nobody asked for" => {
                let wider = SCOPES.into_iter().chain(["workspace:initiate"]).collect();
                (decide("approve", wider).await, 400)
            }
            "too late" => {
                sqlx::query(
                    "UPDATE hosted_agent_connection \
                        SET pairing_expires_at = now() - interval '1 second' WHERE id = $1",
                )
                .bind(connection)
                .execute(&su)
                .await
                .expect("the deadline passes");
                (decide("approve", SCOPES.to_vec()).await, 409)
            }
            _ => {
                assert_eq!(decide("approve", SCOPES.to_vec()).await, 200, "control");
                sqlx::query("DELETE FROM agent_port_event_switch WHERE workspace_id = $1")
                    .bind(hosted.workspace)
                    .execute(&su)
                    .await
                    .expect("as if nobody had set it");
                (decide("approve", SCOPES.to_vec()).await, 409)
            }
        };
        assert_eq!(status, expected, "{road}");
        assert_eq!(switch_row(&su, hosted.workspace).await, None, "{road}");
        let lines = switch_lines(&su, hosted.workspace).await.len();
        assert_eq!(lines, usize::from(road == "twice"), "{road}");
    }
}

/// AS2 · ADR-0229 R93: the switch is the admins' alone. A member who approves the sign-in of an agent
/// of their own does not move it, and the screen says nothing will be sent. Control: the same member's
/// screen says it will, once an admin has turned it on, and does not count the connections of others
/// (R04). 증보 29: where it will not, both answers say that an admin has to turn it on. RED: dropping
/// `approver_is_admin` from either half, from the count, or from `need_admin`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn as_t1_an_approval_by_somebody_who_is_no_admin_moves_nothing() {
    let (su, base) = setup().await;
    let hosted = seed(&su, true).await;
    let (member, member_jwt) = person(&su, &hosted, "member").await;
    let connection = waiting_connection(&base, &hosted).await;
    sqlx::query(
        "UPDATE agent SET classification = 'personal', classification_status = 'classified', \
                classification_source = 'self_registration', classified_at = now(), \
                owner_human_id = $2, personal_external_owner_id = $2, \
                co_managing_owner_id = NULL \
          WHERE member_id = (SELECT agent_member_id FROM hosted_agent_connection WHERE id = $1)",
    )
    .bind(connection)
    .bind(member)
    .execute(&su)
    .await
    .expect("the member's own agent");
    let request = sign_in_request(&base).await;
    let shown = |on: bool| {
        let (base, request, member_jwt) = (&base, &request, &member_jwt);
        async move {
            let (status, shown) =
                consent_preview(base, hosted.workspace, member_jwt, request).await;
            assert_eq!(status, 200, "{shown}");
            assert_eq!(shown["turnsOnSignals"], on, "{shown}");
            assert_eq!(shown["signalsReachOthers"], 0, "{shown}");
            assert_eq!(shown["signalsNeedAdmin"], !on, "{shown}");
        }
    };
    workspace_switch(&su, &hosted, true).await;
    shown(true).await;
    sqlx::query("DELETE FROM agent_port_event_switch WHERE workspace_id = $1")
        .bind(hosted.workspace)
        .execute(&su)
        .await
        .expect("nobody has set it");
    shown(false).await;
    let (status, decision) = consent_decision(
        &base,
        hosted.workspace,
        &member_jwt,
        "approve",
        &request,
        connection,
        &SCOPES,
    )
    .await;
    assert_eq!(status, 200, "{decision}");
    assert_eq!(decision["signalsNeedAdmin"], true, "{decision}");
    assert_eq!(switch_row(&su, hosted.workspace).await, None);
    assert_eq!(switch_lines(&su, hosted.workspace).await, []);
}

/// EV-T8 · EV9 from the doorbell side over HTTP: a connection whose host holds an event
/// subscription takes no doorbell (409, nothing stored); a connection without one registers
/// (200, control). RED: removing the `has_event_subscription_in_tx` check in
/// `hosted_agent_doorbell::register`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t8_a_connection_with_a_subscription_takes_no_doorbell() {
    let (su, base) = setup().await;
    let subscribed = seed(&su, true).await;
    workspace_switch(&su, &subscribed, true).await;
    let sender = tokio::spawn(answer_verification(su.clone(), None));
    let (status, _) = rpc(
        &base,
        &subscribed.bearer,
        "events/subscribe",
        json!(11),
        subscribe_params(CALLBACK),
    )
    .await;
    sender.await.expect("sender stand-in");
    assert_eq!(status, 200, "subscribed first");

    let control = seed(&su, true).await;
    for (hosted, want) in [(&control, 200u16), (&subscribed, 409u16)] {
        let status = register_doorbell(&base, hosted).await;
        assert_eq!(status, want, "{}", hosted.connection);
        let stored: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint FROM hosted_agent_doorbell WHERE connection_id = $1",
        )
        .bind(hosted.connection)
        .fetch_one(&su)
        .await
        .expect("doorbell rows");
        assert_eq!(stored, i64::from(want == 200), "{}", hosted.connection);
    }
}

// ---------------------------------------------------------------------------
// ADR-0162 증보 22 WK5 · WK7 (#8092) — one way to be woken per connection, and the pushing one wins
// ---------------------------------------------------------------------------

fn wake_keys() -> AgentWakeKeys {
    AgentWakeKeys::new(jwt_secret().as_bytes(), None)
}

/// A wake address made by hand: no signed-in connection is given one yet (WK5), and what ends an address does not ask how it
/// was made.
async fn wake_address(su: &PgPool, hosted: &Hosted) -> String {
    let address = wake_keys().mint(hosted.workspace).expect("entropy");
    let mut conn = su.acquire().await.expect("conn");
    let (workspace, connection) = (hosted.workspace, hosted.connection);
    make_wake_address_in_tx(
        &mut conn,
        workspace,
        connection,
        WakeAddressVia::Tool,
        &address,
    )
    .await
    .expect("an address");
    address.path()
}

/// What the address answers. A `503` is no answer: the script looks again.
async fn look(base: &str, path: &str) -> (u16, Value) {
    for _ in 0..5 {
        let answer = reqwest::get(format!("{base}{path}")).await.expect("a look");
        let status = answer.status().as_u16();
        if status != 503 {
            return (status, answer.json().await.unwrap_or(Value::Null));
        }
    }
    panic!("the wake door has no seat");
}

/// The connection is there, and this address of it is over.
fn only_the_address_ended() -> (u16, Value) {
    (410, json!({"connectionEnded": false}))
}

async fn wake_tool(base: &str, hosted: &Hosted) -> (u16, Value) {
    let call = ("tools/call", Some("oort_wake_setup"));
    let params = json!({"name": "oort_wake_setup", "arguments": {}});
    let (status, answer) = rpc_in(base, &hosted.bearer, Era::Modern, call, json!(21), params).await;
    (status, json_of(&answer))
}

async fn lists_the_wake_tool(base: &str, hosted: &Hosted) -> bool {
    let (status, listed) = ask(base, hosted, Era::Modern, "tools/list", json!({})).await;
    assert_eq!(status, 200, "{listed}");
    let tools = listed["result"]["tools"].as_array().expect("tools").clone();
    assert!(tools.iter().any(|tool| tool["name"] == "oort_job_start"));
    tools.iter().any(|tool| tool["name"] == "oort_wake_setup")
}

async fn live_addresses(su: &PgPool, hosted: &Hosted) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM hosted_agent_wake_address WHERE connection_id = $1 AND ended_at IS NULL",
    )
    .bind(hosted.connection)
    .fetch_one(su)
    .await
    .expect("count")
}

/// Until `count` backends wait for a row lock inside a statement that contains `fragment`.
async fn until_waiting(su: &PgPool, fragment: &str, count: i64) {
    for _ in 0..400 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' \
                AND pid <> pg_backend_pid() AND query LIKE '%' || $1 || '%'",
        )
        .bind(fragment)
        .fetch_one(su)
        .await
        .expect("activity");
        if waiting >= count {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("nobody came to wait in {fragment}");
}

/// WK4: a subscription that was confirmed ends the address in the transaction that stores it, and one that was not leaves it
/// alone. RED: dropping `end_for_push_path_in_tx` from the last step of `subscribe`, or calling it for a failed one.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_confirmed_subscription_ends_the_wake_address_and_a_failed_one_does_not() {
    let (su, base) = setup().await;
    for era in ERAS {
        let hosted = seed(&su, true).await;
        workspace_switch(&su, &hosted, true).await;
        // A signed-in connection is not given one, though nothing pushes to it yet (WK5).
        assert!(!lists_the_wake_tool(&base, &hosted).await);
        let refused = wake_tool(&base, &hosted).await;
        assert_eq!(refused.1["error"]["message"], "unknown tool");
        let path = wake_address(&su, &hosted).await;
        assert_eq!(look(&base, &path).await.0, 200);
        for (verdict, status) in [(Some("challenge_failed"), 400), (None, 200)] {
            let sender = tokio::spawn(answer_verification(su.clone(), verdict));
            let subscribe = subscribe_params(CALLBACK);
            let answer = ask(&base, &hosted, era, "events/subscribe", subscribe).await;
            sender.await.expect("sender stand-in");
            assert_eq!(answer.0, status, "{era:?}: {}", answer.1);
            match verdict {
                Some(_) => assert_eq!(look(&base, &path).await.0, 200, "{era:?}"),
                None => assert_eq!(look(&base, &path).await, only_the_address_ended()),
            }
        }
        let told: Vec<Value> = sqlx::query_scalar(
            "SELECT detail FROM audit_log WHERE action = 'hosted_agent.wake_address.ended' AND target_id = $1",
        )
        .bind(hosted.connection)
        .fetch_all(&su)
        .await
        .expect("audit");
        assert_eq!(told.len(), 1);
        assert_eq!(told[0]["reason"], "push");
    }
}

/// The same at the same moment: an address made while the subscription is being stored is not missed by it. RED: the last step
/// of `subscribe` without `hold_connection_for_waking_in_tx`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn an_address_made_while_a_subscription_is_confirmed_ends_too() {
    let (su, base) = setup().await;
    let hosted = seed(&su, true).await;
    workspace_switch(&su, &hosted, true).await;
    let params = subscribe_params(CALLBACK);
    let subscribing = ask(&base, &hosted, Era::Modern, "events/subscribe", params);
    let meanwhile = async {
        while rows(&su, "agent_port_event_verification", hosted.connection).await == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let mut making = su.begin().await.expect("tx");
        let (workspace, connection) = (hosted.workspace, hosted.connection);
        assert!(momo_auth::agent_wake::hold_connection_for_waking_in_tx(
            &mut making,
            workspace,
            connection
        )
        .await
        .expect("held"));
        let address = wake_keys().mint(workspace).expect("entropy");
        let via = WakeAddressVia::Tool;
        make_wake_address_in_tx(&mut making, workspace, connection, via, &address)
            .await
            .expect("an address");
        answer_verification(su.clone(), None).await;
        until_waiting(&su, "hosted_agent_connection", 1).await;
        making.commit().await.expect("made");
        address.path()
    };
    let ((status, answer), path) = tokio::join!(subscribing, meanwhile);
    assert_eq!(status, 200, "{answer}");
    assert_eq!(look(&base, &path).await, only_the_address_ended());
    assert_eq!(live_addresses(&su, &hosted).await, 0);
}

/// WK7 from the doorbell's side, for a connection with a fixed credential: the address ends in the transaction that registers
/// the doorbell, the tool is gone while it stands, and back once it is not. At the same moment, whichever comes second sees
/// the other. RED: dropping `end_for_push_path_in_tx` from `register`, or `push_path_stands_in_tx` from the tool.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_doorbell_ends_the_wake_address_and_takes_its_place() {
    let (su, base) = setup().await;
    let hosted = seed(&su, false).await;
    let unregister = || async {
        reqwest::Client::new()
            .delete(format!(
                "{base}/v1/workspaces/{}/hosted-agent-connections/{}/doorbell",
                hosted.workspace, hosted.connection
            ))
            .bearer_auth(&hosted.human_jwt)
            .send()
            .await
            .expect("doorbell unregister")
            .status()
            .as_u16()
    };
    let path_of = |answer: &Value| {
        let path = answer["result"]["structuredContent"]["wakePath"].as_str();
        path.map(str::to_string)
    };
    assert!(lists_the_wake_tool(&base, &hosted).await);
    let (status, made) = wake_tool(&base, &hosted).await;
    assert_eq!(status, 200, "{made}");
    let path = path_of(&made).expect("wakePath");
    assert_eq!(look(&base, &path).await.0, 200);

    assert_eq!(register_doorbell(&base, &hosted).await, 200);
    assert_eq!(look(&base, &path).await, only_the_address_ended());
    assert!(!lists_the_wake_tool(&base, &hosted).await);
    let refused = wake_tool(&base, &hosted).await;
    assert_eq!(refused.1["error"]["message"], "unknown tool");
    assert_eq!(live_addresses(&su, &hosted).await, 0);

    assert_eq!(unregister().await, 200);
    assert!(lists_the_wake_tool(&base, &hosted).await);

    // At the same moment. The tool is first at the connection: the doorbell ends what it made.
    let (tool, making) = stopped_before_it_makes_an_address(&su, &base, &hosted).await;
    let registering = tokio::spawn({
        let (base, hosted) = (base.clone(), hosted.clone());
        async move { register_doorbell(&base, &hosted).await }
    });
    until_waiting(&su, "hosted_agent_connection", 2).await;
    making.rollback().await.expect("let go");
    let made = tool.await.expect("the tool");
    assert_eq!(registering.await.expect("the doorbell"), 200);
    let path = path_of(&made.1).unwrap_or_else(|| panic!("{}", made.1));
    assert_eq!(look(&base, &path).await, only_the_address_ended());
    assert_eq!(live_addresses(&su, &hosted).await, 0);
    assert_eq!(unregister().await, 200);

    // The doorbell is first: the tool, which was still there when it was called, makes nothing.
    let (tool, mut making) = stopped_before_it_makes_an_address(&su, &base, &hosted).await;
    momo_webhook::register_doorbell_in_tx(
        &mut making,
        hosted.workspace,
        hosted.connection,
        hosted.human,
        "https://example.com/automations/webhook/test",
        "doorbell-bearer-for-the-exclusion-check",
        fixture::OUTBOUND_MASTER_KEY,
    )
    .await
    .expect("registered")
    .expect("a doorbell");
    making.commit().await.expect("it stands");
    let refused = tool.await.expect("the tool");
    assert_eq!(refused.1["error"]["code"], -32005, "{}", refused.1);
    assert_eq!(live_addresses(&su, &hosted).await, 0);
}

/// WK7 does not ask the switch: a doorbell that is registered while it is off ends the address too, so that nothing is woken
/// two ways once it is on again. RED: `register` that ends an address only where the door is open.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn a_doorbell_ends_the_wake_address_with_the_switch_off_too() {
    let (su, base) = setup().await;
    let hosted = seed(&su, false).await;
    let made = wake_tool(&base, &hosted).await.1;
    let path = made["result"]["structuredContent"]["wakePath"].as_str();
    let path = path.unwrap_or_else(|| panic!("{made}")).to_string();
    assert_eq!(look(&base, &path).await.0, 200);
    let shut = start_server(momo_app_pool_with_max(4).await).await;
    assert!(!lists_the_wake_tool(&shut, &hosted).await);
    assert_eq!(register_doorbell(&shut, &hosted).await, 200);
    assert_eq!(look(&base, &path).await, only_the_address_ended());
    assert_eq!(live_addresses(&su, &hosted).await, 0);
}

/// A call of `oort_wake_setup` that has found its tool there and waits for the connection, which the returned transaction holds.
/// A call is proved with the connection to itself before it looks for its tool, so it is stopped at that look first.
async fn stopped_before_it_makes_an_address(
    su: &PgPool,
    base: &str,
    hosted: &Hosted,
) -> (
    tokio::task::JoinHandle<(u16, Value)>,
    sqlx::Transaction<'static, sqlx::Postgres>,
) {
    let mut looking = su.begin().await.expect("tx");
    sqlx::query("LOCK TABLE hosted_agent_doorbell IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *looking)
        .await
        .expect("the look waits");
    let tool = tokio::spawn({
        let (base, hosted) = (base.to_string(), hosted.clone());
        async move { wake_tool(&base, &hosted).await }
    });
    until_waiting(su, "hosted_agent_doorbell", 1).await;
    let mut making = su.begin().await.expect("tx");
    sqlx::query("SELECT 1 FROM hosted_agent_connection WHERE id = $1 FOR UPDATE")
        .bind(hosted.connection)
        .execute(&mut *making)
        .await
        .expect("held");
    looking.rollback().await.expect("it is there");
    until_waiting(su, "FOR NO KEY UPDATE", 1).await;
    (tool, making)
}

/// ADR-0162 증보 28: what an agent is, is a person's word. A sign-in that came from a vendor's own address does not say it: every
/// app of that vendor comes from there. And an approval leaves what a person chose before it. RED: writing `product` by the
/// client's id or address in `decide`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn an_approval_never_says_what_an_agent_is() {
    let (su, base) = setup().await;
    let hosted = seed(&su, true).await;
    for chosen in [None, Some("grokbot")] {
        let connection = waiting_connection(&base, &hosted).await;
        if let Some(product) = chosen {
            let agent: uuid::Uuid = sqlx::query_scalar(
                "SELECT agent_member_id FROM hosted_agent_connection WHERE id = $1",
            )
            .bind(connection)
            .fetch_one(&su)
            .await
            .expect("its agent");
            let put = reqwest::Client::new()
                .put(format!(
                    "{base}/v1/workspaces/{}/agents/{agent}/product",
                    hosted.workspace
                ))
                .bearer_auth(&hosted.human_jwt)
                .json(&json!({ "product": product }))
                .send()
                .await
                .expect("choose");
            assert_eq!(put.status().as_u16(), 200);
        }
        let request = sign_in_request_from(&base, CHATGPT).await;
        let (status, decision) = consent_decision(
            &base,
            hosted.workspace,
            &hosted.human_jwt,
            "approve",
            &request,
            connection,
            &SCOPES,
        )
        .await;
        assert_eq!(status, 200, "{decision}");
        let back = decision["redirectTo"].as_str().expect("redirectTo");
        assert!(back.starts_with(CHATGPT.1), "{back}");
        let product: Option<String> =
            sqlx::query_scalar("SELECT product FROM hosted_agent_connection WHERE id = $1")
                .bind(connection)
                .fetch_one(&su)
                .await
                .expect("the connection");
        assert_eq!(product.as_deref(), chosen);
    }
}
