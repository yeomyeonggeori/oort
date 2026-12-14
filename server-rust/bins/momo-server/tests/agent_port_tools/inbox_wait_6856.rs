//! #6856 — ADR-0162 증보 10 D4: the waiting `oort_inbox_read` (`waitSeconds`).
//!
//! Each line of the issue's acceptance that needs a real database is proved here, with the
//! negative (must not happen) beside its positive control (must happen):
//!
//! | test | the product line whose removal turns it red |
//! |---|---|
//! | `a_new_row_answers_a_parked_read_within_a_second_even_from_another_process_6856` | the `pg_notify` in `hosted_inbox.rs` / the listener's `announce` |
//! | `a_parked_read_holds_no_pool_connection_6856` | taking the place outside the transaction's end (a wait inside `with_tenant_tx`) |
//! | `only_this_connections_own_rows_wake_it_6856` | the `(workspace, connection)` key in `InboxWaitHub::announce` |
//! | `one_parked_read_per_connection_and_the_bounds_hold_6856` | the `contains_key` check and the two bounds in `InboxWaitHub::try_enter` |
//! | `after_the_wait_it_proves_the_connection_and_channels_again_6856` | the `recheck` re-read in `agent_port_tools::inbox_read` |
//! | `the_switch_shutdown_bad_values_and_the_call_count_6856` | the switch, `begin_shutdown`, the argument bound |
use super::*;

use momo_server::inbox_wait::{listen, InboxWaitConfig, InboxWaitHub};
use std::time::{Duration, Instant};

fn agent_port_config_6856(per_token_limit: u32) -> AgentPortConfig {
    AgentPortConfig {
        external_origin: None,
        window_seconds: 60,
        per_token_limit,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        oauth: Default::default(),
    }
}

/// A server whose waiting room has a real `LISTEN` on its own one-connection pool, returned once
/// the listener is registered (so no assertion below races its start).
async fn start_waiting_server_6856(
    pool: PgPool,
    config: InboxWaitConfig,
    per_token_limit: u32,
) -> (String, Arc<InboxWaitHub>) {
    let hub = Arc::new(InboxWaitHub::new(config));
    let listen_pool = momo_app_pool_with_max(1).await;
    tokio::spawn(listen(listen_pool, Arc::clone(&hub)));
    let started = Instant::now();
    while !hub.is_listening() {
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "the listener did not register"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_agent_port(agent_port_config_6856(per_token_limit))
    .with_inbox_wait(Arc::clone(&hub));
    (serve_state_with_connect_info(state).await, hub)
}

async fn wait_until_parked_6856(hub: &InboxWaitHub, count: usize) {
    let started = Instant::now();
    while hub.waiting() < count {
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "only {} of {count} reads parked",
            hub.waiting()
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn human_send_6856(
    client: &reqwest::Client,
    base: &str,
    fixture: &Fixture,
    channel: Uuid,
    body: &str,
) -> String {
    let sent: Value = client
        .post(format!(
            "{base}/v1/workspaces/{}/channels/{channel}/messages",
            fixture.workspace
        ))
        .bearer_auth(&fixture.human_jwt)
        .json(&json!({"clientMsgId": Uuid::new_v4(), "body": body}))
        .send()
        .await
        .expect("human send")
        .json()
        .await
        .expect("human send body");
    sent["id"].as_str().expect("message id").to_string()
}

fn message_ids_6856(answer: &Value) -> Vec<String> {
    structured(answer)["events"]
        .as_array()
        .expect("events")
        .iter()
        .filter_map(|event| event["messageId"].as_str().map(str::to_string))
        .collect()
}

/// One more fully live hosted connection (with `agent:inbox:read`) for a new agent of
/// `fixture`'s workspace, approved for — and a member of — `channel` only.
async fn seed_extra_connection_6856(
    su: &PgPool,
    fixture: &Fixture,
    channel: Uuid,
) -> (Uuid, String) {
    let workspace = fixture.workspace;
    let human = fixture.human;
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'agent','Extra',$3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(format!("extra-{}", agent.simple()))
    .execute(su)
    .await
    .expect("seed extra agent member");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config, \
                           classification, classification_status, classification_source, \
                           co_managing_owner_id, classified_at) \
         VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb,'team','classified', \
                'legacy_team_hosted',$3,now())",
    )
    .bind(agent)
    .bind(workspace)
    .bind(human)
    .execute(su)
    .await
    .expect("seed extra agent row");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed extra agent membership");
    sqlx::query(
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1,$2,$3,false)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(human)
    .execute(su)
    .await
    .expect("seed extra agent profile");
    sqlx::query("INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)")
        .bind(workspace)
        .bind(channel)
        .bind(agent)
        .execute(su)
        .await
        .expect("seed extra channel membership");
    let connection = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection( \
           id,workspace_id,agent_member_id,status,pairing_consumed_at,detected_at,detected_by, \
           confirmed_by,confirmed_at,approved_channel_ids,approved_scopes,created_by) \
         VALUES($1,$2,$3,'detected',now(),now(),$4,$4,now(),$5, \
           ARRAY['agent:port:connect','agent:inbox:read','messages:read']::text[],$4)",
    )
    .bind(connection)
    .bind(workspace)
    .bind(agent)
    .bind(human)
    .bind(vec![channel])
    .execute(su)
    .await
    .expect("seed extra connection");
    let bearer = raw_credential(workspace);
    let token = insert_hosted_token(
        su,
        workspace,
        agent,
        connection,
        &bearer,
        &["agent:port:connect", "agent:inbox:read", "messages:read"],
        human,
    )
    .await;
    sqlx::query(
        "UPDATE hosted_agent_connection SET status='active', active_token_id=$3, \
           proved_at=now(), proved_by=$4 WHERE workspace_id=$1 AND id=$2",
    )
    .bind(workspace)
    .bind(connection)
    .bind(token)
    .bind(agent)
    .execute(su)
    .await
    .expect("activate extra connection");
    (connection, bearer)
}

/// The cursor at the end of what the connection can read now (a read with no wait).
async fn cursor_now_6856(client: &reqwest::Client, base: &str, bearer: &str) -> String {
    let (status, answer) = call(
        client,
        base,
        bearer,
        "oort_inbox_read",
        json!({"limit": 100}),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    structured(&answer)["nextCursor"]
        .as_str()
        .expect("cursor")
        .to_string()
}

fn spawn_wait_6856(
    client: &reqwest::Client,
    base: &str,
    bearer: &str,
    arguments: Value,
) -> tokio::task::JoinHandle<(u16, Value, Instant)> {
    let (client, base, bearer) = (client.clone(), base.to_string(), bearer.to_string());
    tokio::spawn(async move {
        let (status, answer) = call(&client, &base, &bearer, "oort_inbox_read", arguments).await;
        (status, answer, Instant::now())
    })
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_new_row_answers_a_parked_read_within_a_second_even_from_another_process_6856() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    // Process A parks the read; process B (its own pool, no waiting room of its own) writes.
    let (base_a, hub) =
        start_waiting_server_6856(momo_app_pool().await, InboxWaitConfig::default(), 0).await;
    let base_b = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();
    let cursor = cursor_now_6856(&client, &base_a, &fixture.hosted_bearer).await;

    // Nothing to read: the wait runs out and answers an empty page; the cursor it was given and
    // the one it answers both still open.
    let started = Instant::now();
    let (status, empty) = call(
        &client,
        &base_a,
        &fixture.hosted_bearer,
        "oort_inbox_read",
        json!({"cursor": cursor, "waitSeconds": 1}),
    )
    .await;
    let waited = started.elapsed();
    assert_eq!(status, 200, "{empty}");
    assert_eq!(structured(&empty)["events"], json!([]));
    assert!(
        waited >= Duration::from_millis(900),
        "answered before the wait ran out: {waited:?}"
    );
    assert!(waited < Duration::from_secs(4), "{waited:?}");
    // The answer's shape is the one it always was — no new hint field.
    let mut keys: Vec<&str> = structured(&empty)
        .as_object()
        .expect("object")
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(keys, vec!["events", "hasMore", "nextCursor"]);
    let empty_cursor = structured(&empty)["nextCursor"]
        .as_str()
        .expect("cursor")
        .to_string();
    for reuse in [&cursor, &empty_cursor] {
        let (status, again) = call(
            &client,
            &base_a,
            &fixture.hosted_bearer,
            "oort_inbox_read",
            json!({"cursor": reuse}),
        )
        .await;
        assert_eq!(status, 200, "{again}");
    }

    // Park, then write through the OTHER process.
    let waiter = spawn_wait_6856(
        &client,
        &base_a,
        &fixture.hosted_bearer,
        json!({"cursor": cursor, "waitSeconds": 20}),
    );
    wait_until_parked_6856(&hub, 1).await;
    let parked_at = Instant::now();
    let message = human_send_6856(&client, &base_b, &fixture, fixture.channel, "wake up").await;
    let written_at = Instant::now();
    let (status, answer, answered_at) = waiter.await.expect("waiter");
    assert_eq!(status, 200, "{answer}");
    assert!(message_ids_6856(&answer).contains(&message), "{answer}");
    let latency = answered_at.saturating_duration_since(written_at);
    eprintln!(
        "#6856 measured: row committed by process B -> parked read on process A answered in {latency:?} \
         (parked {:?} before the write)",
        written_at.saturating_duration_since(parked_at)
    );
    assert!(latency < Duration::from_secs(1), "{latency:?}");
    assert_eq!(hub.wake_count(), 1);

    // A row already there: a waiting read does not wait at all.
    let started = Instant::now();
    let (status, ready) = call(
        &client,
        &base_a,
        &fixture.hosted_bearer,
        "oort_inbox_read",
        json!({"cursor": cursor, "waitSeconds": 20}),
    )
    .await;
    assert_eq!(status, 200, "{ready}");
    assert!(message_ids_6856(&ready).contains(&message));
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "{:?}",
        started.elapsed()
    );
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_parked_read_holds_no_pool_connection_6856() {
    const POOL: u32 = 4;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    let pool = momo_app_pool_with_max(POOL).await;
    let (base, hub) = start_waiting_server_6856(pool.clone(), InboxWaitConfig::default(), 0).await;
    let client = reqwest::Client::new();

    // N + 1 distinct connections (one parked read each).
    let mut bearers = vec![fixture.hosted_bearer.clone()];
    for _ in 0..POOL {
        bearers.push(
            seed_extra_connection_6856(&su, &fixture, fixture.channel)
                .await
                .1,
        );
    }
    let mut waiters = Vec::new();
    for bearer in &bearers {
        let cursor = cursor_now_6856(&client, &base, bearer).await;
        waiters.push(spawn_wait_6856(
            &client,
            &base,
            bearer,
            json!({"cursor": cursor, "waitSeconds": 6}),
        ));
    }
    wait_until_parked_6856(&hub, bearers.len()).await;
    // A place is taken inside the read's transaction, so the last read to park may still be
    // committing (and the call traces of the reads before it writing) for a moment: let those
    // settle, then sample for a whole second — every sample must be 0 while all N + 1 are parked.
    let borrowed = |pool: &PgPool| pool.size() as usize - pool.num_idle();
    let settle = Instant::now();
    while borrowed(&pool) > 0 {
        assert!(
            settle.elapsed() < Duration::from_secs(3),
            "parked reads keep {} pool connections",
            borrowed(&pool)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let mut most = 0;
    for _ in 0..20 {
        most = most.max(borrowed(&pool));
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    eprintln!(
        "#6856 measured: pool size {POOL}, parked reads {}, most connections borrowed over 1 s while parked {most}",
        hub.waiting()
    );
    assert_eq!(hub.waiting(), bearers.len());
    assert_eq!(most, 0, "a parked read holds a pool connection");

    // Other requests answer normally while all of them are parked.
    let started = Instant::now();
    let (status, ping) = call(
        &client,
        &base,
        &fixture.hosted_bearer,
        "oort_ping",
        json!({}),
    )
    .await;
    assert_eq!(status, 200, "{ping}");
    let (status, read) = call(
        &client,
        &base,
        &bearers[1],
        "oort_conversation_read",
        json!({"channelId": fixture.channel}),
    )
    .await;
    assert_eq!(status, 200, "{read}");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(
        hub.waiting(),
        bearers.len(),
        "the parked reads are still parked"
    );

    for waiter in waiters {
        let (status, answer, _) = waiter.await.expect("waiter");
        assert_eq!(status, 200, "{answer}");
        assert_eq!(structured(&answer)["events"], json!([]));
    }
    assert_eq!(hub.waiting(), 0);
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn only_this_connections_own_rows_wake_it_6856() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    let other_workspace = seed(&su).await;
    // Another connection of the same workspace, approved only for the channel the parked
    // connection is NOT approved for — one write there reaches it and not the parked one.
    let (_, other_bearer) =
        seed_extra_connection_6856(&su, &fixture, fixture.private_channel).await;
    let (base, hub) =
        start_waiting_server_6856(momo_app_pool().await, InboxWaitConfig::default(), 0).await;
    let client = reqwest::Client::new();
    let cursor = cursor_now_6856(&client, &base, &fixture.hosted_bearer).await;
    let other_cursor = cursor_now_6856(&client, &base, &other_bearer).await;
    let foreign_cursor = cursor_now_6856(&client, &base, &other_workspace.hosted_bearer).await;

    let started = Instant::now();
    let waiter = spawn_wait_6856(
        &client,
        &base,
        &fixture.hosted_bearer,
        json!({"cursor": cursor, "waitSeconds": 3}),
    );
    wait_until_parked_6856(&hub, 1).await;
    // (1) an unapproved channel of the parked connection = another connection's approved one;
    // (2) another workspace.
    let unapproved = human_send_6856(
        &client,
        &base,
        &fixture,
        fixture.private_channel,
        "elsewhere",
    )
    .await;
    let foreign = human_send_6856(
        &client,
        &base,
        &other_workspace,
        other_workspace.channel,
        "other workspace",
    )
    .await;
    let (status, answer, answered_at) = waiter.await.expect("waiter");
    assert_eq!(status, 200, "{answer}");
    assert_eq!(structured(&answer)["events"], json!([]), "{answer}");
    assert_eq!(
        hub.wake_count(),
        0,
        "a row for someone else woke the parked read"
    );
    let waited = answered_at.saturating_duration_since(started);
    assert!(waited >= Duration::from_millis(2_800), "{waited:?}");

    // Positive controls: both writes really produced a row (and so an announcement) for their own
    // connection …
    let (_, other_page) = call(
        &client,
        &base,
        &other_bearer,
        "oort_inbox_read",
        json!({"cursor": other_cursor}),
    )
    .await;
    assert!(
        message_ids_6856(&other_page).contains(&unapproved),
        "{other_page}"
    );
    let (_, foreign_page) = call(
        &client,
        &base,
        &other_workspace.hosted_bearer,
        "oort_inbox_read",
        json!({"cursor": foreign_cursor}),
    )
    .await;
    assert!(
        message_ids_6856(&foreign_page).contains(&foreign),
        "{foreign_page}"
    );
    // … and the parked connection's own row does wake it.
    let waiter = spawn_wait_6856(
        &client,
        &base,
        &fixture.hosted_bearer,
        json!({"cursor": cursor, "waitSeconds": 10}),
    );
    wait_until_parked_6856(&hub, 1).await;
    let own = human_send_6856(&client, &base, &fixture, fixture.channel, "mine").await;
    let (status, answer, _) = waiter.await.expect("waiter");
    assert_eq!(status, 200, "{answer}");
    assert_eq!(message_ids_6856(&answer), vec![own]);
    assert_eq!(hub.wake_count(), 1);
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn one_parked_read_per_connection_and_the_bounds_hold_6856() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let first = seed(&su).await;
    let second = seed(&su).await;
    let third = seed(&su).await;
    let (_, same_workspace_bearer) = seed_extra_connection_6856(&su, &first, first.channel).await;
    let client = reqwest::Client::new();

    // One parked read per connection — on a room with the default bounds, so no bound can be what
    // answers the second read.
    let (open_base, open_hub) =
        start_waiting_server_6856(momo_app_pool().await, InboxWaitConfig::default(), 0).await;
    let parked = spawn_wait_6856(
        &client,
        &open_base,
        &first.hosted_bearer,
        json!({"waitSeconds": 4}),
    );
    wait_until_parked_6856(&open_hub, 1).await;
    // The same connection again: answers at once, the first stays parked.
    let started = Instant::now();
    let (status, second_read) = call(
        &client,
        &open_base,
        &first.hosted_bearer,
        "oort_inbox_read",
        json!({"waitSeconds": 4}),
    )
    .await;
    assert_eq!(status, 200, "{second_read}");
    assert_eq!(structured(&second_read)["events"], json!([]));
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "second read waited: {:?}",
        started.elapsed()
    );
    assert_eq!(open_hub.waiting(), 1);
    // Positive control: another connection of the same workspace does park beside it.
    let beside = spawn_wait_6856(
        &client,
        &open_base,
        &same_workspace_bearer,
        json!({"waitSeconds": 1}),
    );
    wait_until_parked_6856(&open_hub, 2).await;
    for waiter in [parked, beside] {
        let (status, _, _) = waiter.await.expect("waiter");
        assert_eq!(status, 200);
    }
    assert_eq!(open_hub.waiting(), 0);

    // The bounds: 1 per workspace, 2 per process.
    let (base, hub) = start_waiting_server_6856(
        momo_app_pool().await,
        InboxWaitConfig {
            enabled: true,
            per_workspace: 1,
            total: 2,
        },
        0,
    )
    .await;
    let parked = spawn_wait_6856(
        &client,
        &base,
        &first.hosted_bearer,
        json!({"waitSeconds": 4}),
    );
    wait_until_parked_6856(&hub, 1).await;

    // The workspace bound (1): another connection of the same workspace answers at once.
    let started = Instant::now();
    let (status, _) = call(
        &client,
        &base,
        &same_workspace_bearer,
        "oort_inbox_read",
        json!({"waitSeconds": 4}),
    )
    .await;
    assert_eq!(status, 200);
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "workspace bound: {:?}",
        started.elapsed()
    );

    // Positive control: another workspace still parks (total 2) …
    let parked_second = spawn_wait_6856(
        &client,
        &base,
        &second.hosted_bearer,
        json!({"waitSeconds": 4}),
    );
    wait_until_parked_6856(&hub, 2).await;
    // … and the process bound (2) answers the third workspace at once.
    let started = Instant::now();
    let (status, _) = call(
        &client,
        &base,
        &third.hosted_bearer,
        "oort_inbox_read",
        json!({"waitSeconds": 4}),
    )
    .await;
    assert_eq!(status, 200);
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "process bound: {:?}",
        started.elapsed()
    );

    for waiter in [parked, parked_second] {
        let (status, _, _) = waiter.await.expect("waiter");
        assert_eq!(status, 200);
    }
    assert_eq!(hub.waiting(), 0);
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn after_the_wait_it_proves_the_connection_and_channels_again_6856() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    let (base, hub) =
        start_waiting_server_6856(momo_app_pool().await, InboxWaitConfig::default(), 0).await;
    let client = reqwest::Client::new();
    let cursor = cursor_now_6856(&client, &base, &fixture.hosted_bearer).await;

    // (a) A channel withdrawn after its row was written: in ONE transaction the connection is
    // approved for the private channel, a row for a message there is appended (announced at
    // commit), and the approval is withdrawn again. The parked read is woken and must leave it out.
    let hidden = human_send_6856(
        &client,
        &base,
        &fixture,
        fixture.private_channel,
        "withdrawn",
    )
    .await;
    let hidden_id = Uuid::parse_str(&hidden).expect("uuid");
    let waiter = spawn_wait_6856(
        &client,
        &base,
        &fixture.hosted_bearer,
        json!({"cursor": cursor, "waitSeconds": 2}),
    );
    wait_until_parked_6856(&hub, 1).await;
    let mut tx = su.begin().await.expect("begin");
    sqlx::query("UPDATE hosted_agent_connection SET approved_channel_ids=$3 WHERE workspace_id=$1 AND id=$2")
        .bind(fixture.workspace)
        .bind(fixture.hosted_connection)
        .bind(vec![fixture.channel, fixture.private_channel])
        .execute(&mut *tx)
        .await
        .expect("approve both");
    let appended = momo_messaging::append_message_reference_in_tx(
        &mut tx,
        fixture.workspace,
        fixture.hosted_agent,
        fixture.hosted_connection,
        fixture.private_channel,
        hidden_id,
    )
    .await
    .expect("append");
    assert_eq!(appended.len(), 1, "the row was really written");
    sqlx::query("UPDATE hosted_agent_connection SET approved_channel_ids=$3 WHERE workspace_id=$1 AND id=$2")
        .bind(fixture.workspace)
        .bind(fixture.hosted_connection)
        .bind(vec![fixture.channel])
        .execute(&mut *tx)
        .await
        .expect("withdraw");
    tx.commit().await.expect("commit");
    let (status, answer, _) = waiter.await.expect("waiter");
    assert_eq!(status, 200, "{answer}");
    assert_eq!(
        hub.wake_count(),
        1,
        "the announcement did reach the parked read"
    );
    assert!(!message_ids_6856(&answer).contains(&hidden), "{answer}");
    assert_eq!(structured(&answer)["events"], json!([]));

    // (b) The connection's credential revoked while parked: the answer is the refusal, never an
    // empty success.
    let waiter = spawn_wait_6856(
        &client,
        &base,
        &fixture.hosted_bearer,
        json!({"cursor": cursor, "waitSeconds": 2}),
    );
    wait_until_parked_6856(&hub, 1).await;
    sqlx::query("UPDATE token SET revoked_at=now() WHERE workspace_id=$1 AND id=$2")
        .bind(fixture.workspace)
        .bind(fixture.hosted_token)
        .execute(&su)
        .await
        .expect("revoke");
    let (status, answer, _) = waiter.await.expect("waiter");
    let (fresh_status, fresh) = call_maybe_empty_3530(
        &client,
        &base,
        &fixture.hosted_bearer,
        "oort_inbox_read",
        json!({"cursor": cursor}),
    )
    .await;
    eprintln!(
        "#6856 measured: revoked while parked -> {status} {answer}; a new call after the revoke -> {fresh_status} {fresh:?}"
    );
    assert_ne!(
        status, 200,
        "a revoked connection got a success after waiting: {answer}"
    );
    assert!(answer.get("error").is_some(), "{answer}");
    assert!(structured(&answer).get("events").is_none(), "{answer}");
    assert_ne!(fresh_status, 200);
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_switch_shutdown_bad_values_and_the_call_count_6856() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    let client = reqwest::Client::new();

    // Out of range or not a number: the closed input's refusal, like any other bad argument.
    let (base, hub) =
        start_waiting_server_6856(momo_app_pool().await, InboxWaitConfig::default(), 0).await;
    let (status, reference) = call(
        &client,
        &base,
        &fixture.hosted_bearer,
        "oort_inbox_read",
        json!({"limit": 0}),
    )
    .await;
    assert_eq!(status, 400, "{reference}");
    for bad in [json!(26), json!(-1), json!("5"), json!(1.5), json!(true)] {
        let (status, refused) = call(
            &client,
            &base,
            &fixture.hosted_bearer,
            "oort_inbox_read",
            json!({"waitSeconds": bad}),
        )
        .await;
        assert_eq!(status, 400, "{bad}: {refused}");
        assert_eq!(error_code(&refused), error_code(&reference), "{bad}");
    }
    assert_eq!(hub.waiting(), 0);

    // The call count: a read that waited is ONE call. Budget 2 per window: wait (1), ping (2),
    // ping (refused).
    let (base, _hub) =
        start_waiting_server_6856(momo_app_pool().await, InboxWaitConfig::default(), 2).await;
    let (status, waited) = call(
        &client,
        &base,
        &fixture.hosted_bearer,
        "oort_inbox_read",
        json!({"waitSeconds": 2}),
    )
    .await;
    assert_eq!(status, 200, "{waited}");
    let (status, _) = call(
        &client,
        &base,
        &fixture.hosted_bearer,
        "oort_ping",
        json!({}),
    )
    .await;
    assert_eq!(status, 200, "a 2-second wait used more than one call");
    let (status, _) = call_maybe_empty_3530(
        &client,
        &base,
        &fixture.hosted_bearer,
        "oort_ping",
        json!({}),
    )
    .await;
    assert_eq!(status, 429, "positive control: the budget is real");

    // The switch off: waitSeconds is ignored (the listener runs, so it is the switch).
    let (base, hub) = start_waiting_server_6856(
        momo_app_pool().await,
        InboxWaitConfig {
            enabled: false,
            ..InboxWaitConfig::default()
        },
        0,
    )
    .await;
    let started = Instant::now();
    let (status, answer) = call(
        &client,
        &base,
        &fixture.hosted_bearer,
        "oort_inbox_read",
        json!({"waitSeconds": 5}),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(hub.waiting(), 0);

    // Shutdown: a parked read answers its empty page at once.
    let (base, hub) =
        start_waiting_server_6856(momo_app_pool().await, InboxWaitConfig::default(), 0).await;
    let waiter = spawn_wait_6856(
        &client,
        &base,
        &fixture.hosted_bearer,
        json!({"waitSeconds": 20}),
    );
    wait_until_parked_6856(&hub, 1).await;
    let shutdown_at = Instant::now();
    hub.begin_shutdown();
    let (status, answer, answered_at) = waiter.await.expect("waiter");
    assert_eq!(status, 200, "{answer}");
    assert_eq!(structured(&answer)["events"], json!([]));
    assert!(
        answered_at.saturating_duration_since(shutdown_at) < Duration::from_secs(2),
        "a parked read hung past shutdown"
    );
    assert_eq!(hub.waiting(), 0);
}
