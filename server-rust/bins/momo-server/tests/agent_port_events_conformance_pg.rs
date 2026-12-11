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
//! own binary, `agent_port_events_install_off_pg`.

#[path = "agent_port_events/fixture.rs"]
mod fixture;

use std::time::Duration;

use fixture::{
    assert_the_door_is_closed, rpc, seed, start_server, subscribe_params, unsubscribe_params,
    workspace_switch, CALLBACK, EVENT_NAME, RECEIVER_HOST,
};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::routes::agent_port_events::{install, pin_install_for_tests, EventsInstallConfig};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool};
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
    let base = start_server(momo_app_pool_with_max(8).await).await;
    (su, base)
}

fn json_of(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).expect("JSON-RPC body")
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
    let (status, listed) = rpc(&base, &hosted.bearer, "events/list", json!(2), json!({})).await;
    assert_eq!(status, 200, "control: the door opens");
    let listed = json_of(&listed);
    assert_eq!(listed["result"]["events"][0]["name"], EVENT_NAME);
    assert_eq!(
        listed["result"]["events"].as_array().map(Vec::len),
        Some(1),
        "one event"
    );
    let (_, discover) = rpc(
        &base,
        &hosted.bearer,
        "server/discover",
        json!(3),
        json!({}),
    )
    .await;
    assert!(json_of(&discover)["result"]["capabilities"]
        .get("events")
        .is_some());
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
    let hosted = seed(&su, true).await;
    workspace_switch(&su, &hosted, true).await;
    let mut counted = 0;
    for url in [
        "https://receiver.example.com:8443/x",
        "https://user@receiver.example.com/x",
        "https://93.184.216.34/x",
        "https://[2606:2800:220:1::]/x",
        "https://2130706433/x",
        "https://elsewhere.example.org/x",
    ] {
        let (status, answer) = rpc(
            &base,
            &hosted.bearer,
            "events/subscribe",
            json!(5),
            subscribe_params(url),
        )
        .await;
        let answer = json_of(&answer);
        assert_eq!(status, 400, "{url}");
        assert_eq!(answer["error"]["code"], -32602, "{url}: {answer}");
        counted += 1;
        assert_eq!(
            rows(&su, "agent_port_event_attempt", hosted.connection).await,
            counted
        );
    }
    for extra in [
        json!({"name": EVENT_NAME, "arguments": {"channel": "general"},
               "delivery": {"mode": "webhook", "url": CALLBACK, "secret": fixture::SECRET}}),
        json!({"name": "oort.something_else", "arguments": {},
               "delivery": {"mode": "webhook", "url": CALLBACK, "secret": fixture::SECRET}}),
        json!({"name": EVENT_NAME, "arguments": {}, "extra": 1,
               "delivery": {"mode": "webhook", "url": CALLBACK, "secret": fixture::SECRET}}),
        json!({"name": EVENT_NAME, "arguments": {},
               "delivery": {"mode": "webhook", "url": CALLBACK, "secret": "x".repeat(200)}}),
    ] {
        let (status, answer) =
            rpc(&base, &hosted.bearer, "events/subscribe", json!(6), extra).await;
        assert_eq!(status, 400);
        assert_eq!(json_of(&answer)["error"]["code"], -32602);
    }
    assert_eq!(
        rows(&su, "agent_port_event_verification", hosted.connection).await,
        0
    );
    assert_eq!(
        rows(&su, "agent_port_event_subscription", hosted.connection).await,
        0
    );
    let refused = audit_actions(&su, hosted.workspace).await;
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
    .fetch_one(&su)
    .await
    .expect("audit scan");
    assert_eq!(leaked, 0, "no address path and no secret in an audit line");
}

/// EV1 · EV3 · EV4: subscribe waits for the sender's verdict and answers the MCP shape; the same
/// call again refreshes without a new verification; unsubscribe is idempotent; a failed verdict is
/// `-32015` with a closed reason. RED: answering before the verdict, or a refresh that re-verifies.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn ev_t4_subscribe_waits_for_the_verdict_and_refresh_unsubscribe_follow_the_mcp_shape() {
    let (su, base) = setup().await;
    let hosted = seed(&su, true).await;
    workspace_switch(&su, &hosted, true).await;

    let sender = tokio::spawn(answer_verification(su.clone(), None));
    let (status, first) = rpc(
        &base,
        &hosted.bearer,
        "events/subscribe",
        json!(7),
        subscribe_params(CALLBACK),
    )
    .await;
    sender.await.expect("sender stand-in");
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&first));
    let first = json_of(&first);
    let id = first["result"]["id"]
        .as_str()
        .expect("subscription id")
        .to_string();
    assert!(id.starts_with("sub_"));
    assert!(first["result"]["refreshBefore"].is_string());
    assert_eq!(first["result"]["cursor"], Value::Null);
    assert_eq!(first["result"]["truncated"], false);
    assert_eq!(
        rows(&su, "agent_port_event_subscription", hosted.connection).await,
        1
    );

    let (status, again) = rpc(
        &base,
        &hosted.bearer,
        "events/subscribe",
        json!(8),
        subscribe_params(CALLBACK),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        json_of(&again)["result"]["id"],
        id.as_str(),
        "a refresh keeps the id"
    );
    let verifies: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM agent_port_event_attempt WHERE connection_id = $1 AND kind = 'verify'",
    )
    .bind(hosted.connection)
    .fetch_one(&su)
    .await
    .expect("verify attempts");
    assert_eq!(verifies, 1, "the refresh did not verify again");

    // The first call spells the scheme differently; it must still match the stored
    // (normalized) address. The second is the idempotent repeat.
    for url in ["HTTPS://receiver.example.com/oort/events", CALLBACK] {
        let (status, gone) = rpc(
            &base,
            &hosted.bearer,
            "events/unsubscribe",
            json!(9),
            unsubscribe_params(url),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(json_of(&gone)["result"], json!({}));
        assert_eq!(
            rows(&su, "agent_port_event_subscription", hosted.connection).await,
            0,
            "{url}"
        );
    }

    let sender = tokio::spawn(answer_verification(su.clone(), Some("challenge_failed")));
    let (status, failed) = rpc(
        &base,
        &hosted.bearer,
        "events/subscribe",
        json!(10),
        subscribe_params(CALLBACK),
    )
    .await;
    sender.await.expect("sender stand-in");
    let failed = json_of(&failed);
    assert_eq!(status, 400);
    assert_eq!(failed["error"]["code"], -32015, "{failed}");
    assert_eq!(failed["error"]["data"]["reason"], "challenge_failed");
    assert_eq!(
        rows(&su, "agent_port_event_subscription", hosted.connection).await,
        0
    );

    let actions = audit_actions(&su, hosted.workspace).await;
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
    let http = reqwest::Client::new();
    for (hosted, want) in [(&control, 200u16), (&subscribed, 409u16)] {
        let response = http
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
            .expect("doorbell register");
        assert_eq!(response.status().as_u16(), want, "{}", hosted.connection);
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
