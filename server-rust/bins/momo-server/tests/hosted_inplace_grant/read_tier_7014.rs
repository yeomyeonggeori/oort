//! #7014 — ADR-0229 D3 읽는 단계: the REST gateway's job snapshot (`payload.recent_messages`) is
//! held to the agent's stored read floor at hand-out, with the job's own trigger always in it, and
//! the Agent Port's queued snapshot (`work.recentMessages`) leaves only with `messages:read`
//! (#7030, ADR-0162 증보 16).
//!
//! One channel, five messages (the fifth is a real call through the REST send):
//!
//! | message | time | valid call of the gateway agent? |
//! |---|---|---|
//! | `old_plain` | before approval | — |
//! | `old_call` + `old_call_reply` | before approval | yes (human, run of this agent) |
//! | `after_plain` | after approval | — |
//! | `live_call` | now | yes (the job's trigger) |
//!
//! | seat | gateway snapshot ids |
//! |---|---|
//! | no row, access layer off | all five, and the whole payload equals the queued one |
//! | ③ | all five |
//! | ② | `old_call` · `old_call_reply` · `after_plain` · `live_call` |
//! | ① | `old_call` · `old_call_reply` · `live_call` |
//! | ①, trigger moved to `old_plain` | ① plus `old_plain` (the trigger always stays) |
//! | ①, the agent is the workspace's team AI | all five (D3 helper exception) |
//! | no row, access layer **on** (second test, #7023) | `old_call` · `live_call` (the seat starts at ①) |
use super::*;

use chrono::{DateTime, Duration, Utc};
use std::collections::BTreeSet;

use super::read_tier_6996::{seed_call_run_6996, seed_message_6996};

const GATEWAY_SECRET_7014: &str = "w7014-gateway-shared-4c1e9a2f7b3d";

async fn start_gateway_server_7014(pool: PgPool, access_layer_enabled: bool) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        ..AgentPortConfig::default()
    })
    .with_agent_gateway(momo_server::config::AgentGatewaySettings {
        mode: momo_server::config::AgentGatewayMode::Gateway,
        secret: GATEWAY_SECRET_7014.to_string(),
        allow_legacy_secret: true,
    })
    .with_channel_access_layer_enabled(access_layer_enabled);
    serve_state_with_connect_info(state).await
}

/// A plain (not hosted) agent in `channel`: its jobs go out through the REST gateway claim.
async fn seed_gateway_agent_7014(su: &PgPool, f: &Fixture, channel: Uuid) -> (Uuid, String) {
    let agent = Uuid::new_v4();
    let handle = format!("gw7014-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'agent',$3,$3)",
    )
    .bind(agent)
    .bind(f.workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed gateway agent member");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, max_concurrent_runs, \
                           max_run_steps, owner_human_id) \
         VALUES($1,$2,'gateway-agent','https://gateway.invalid/v1',4,50,$3)",
    )
    .bind(agent)
    .bind(f.workspace)
    .bind(f.owner.id)
    .execute(su)
    .await
    .expect("seed gateway agent row");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
    )
    .bind(f.workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed gateway agent membership");
    join(su, f.workspace, channel, agent).await;
    (agent, handle)
}

/// The one job the REST gateway hands out to `agent` (legacy shared secret, as an adapter does).
async fn gateway_claim_7014(
    client: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    agent: Uuid,
) -> Value {
    let pending: Value = client
        .get(format!(
            "{base}/v1/workspaces/{workspace}/agents/{agent}/gateway/jobs/pending"
        ))
        .header(
            momo_server::auth::GATEWAY_SECRET_HEADER,
            GATEWAY_SECRET_7014,
        )
        .send()
        .await
        .expect("claim")
        .json()
        .await
        .expect("pending body");
    let jobs = pending["jobs"]
        .as_array()
        .unwrap_or_else(|| panic!("jobs: {pending}"));
    assert_eq!(jobs.len(), 1, "one call, one claimable job: {pending}");
    jobs[0].clone()
}

/// Hand the lease back so the next claim takes the same job again.
async fn gateway_release_7014(
    client: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    agent: Uuid,
    job: &Value,
) {
    let response = client
        .post(format!(
            "{base}/v1/workspaces/{workspace}/agents/{agent}/gateway/jobs/{}/lease/release",
            job["id"]
        ))
        .header(
            momo_server::auth::GATEWAY_SECRET_HEADER,
            GATEWAY_SECRET_7014,
        )
        .json(&json!({"job_id": job["id"], "lease_id": job["leaseId"]}))
        .send()
        .await
        .expect("release");
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    assert_eq!(status, 200, "release: {body}");
}

fn snapshot_ids_7014(payload: &Value) -> BTreeSet<Uuid> {
    payload["recent_messages"]
        .as_array()
        .unwrap_or_else(|| panic!("recent_messages: {payload}"))
        .iter()
        .map(|entry| Uuid::parse_str(entry["message_id"].as_str().unwrap()).unwrap())
        .collect()
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7014)"]
async fn the_gateway_job_snapshot_follows_the_stored_read_tier_7014() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let channel = f.home;
    let (gw, handle) = seed_gateway_agent_7014(&su, &f, channel).await;
    let base = start_gateway_server_7014(momo_app_pool().await, false).await;
    let client = reqwest::Client::new();
    let (ws, owner) = (f.workspace, f.owner.id);

    let approved_at: DateTime<Utc> = sqlx::query_scalar("SELECT now() - interval '30 minutes'")
        .fetch_one(&su)
        .await
        .unwrap();
    let at = |seconds: i64| approved_at + Duration::seconds(seconds);
    let old_plain = seed_message_6996(&su, ws, channel, owner, at(-300), None, None).await;
    let old_call = seed_message_6996(&su, ws, channel, owner, at(-240), None, Some(gw)).await;
    seed_call_run_6996(&su, ws, channel, gw, old_call).await;
    let old_call_reply =
        seed_message_6996(&su, ws, channel, owner, at(-180), Some(old_call), None).await;
    let after_plain = seed_message_6996(&su, ws, channel, owner, at(60), None, None).await;
    sqlx::query(
        "UPDATE channel_seq SET last_seq = GREATEST(last_seq, \
            (SELECT COALESCE(max(seq), 0) FROM message m WHERE m.channel_id = channel_seq.channel_id)) \
          WHERE workspace_id = $1",
    )
    .bind(ws)
    .execute(&su)
    .await
    .expect("bring the channel counter up to the seeded rows");
    let sent = send(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        channel,
        &format!("@{handle} 정리해 줘요"),
    )
    .await;
    let live_call = Uuid::parse_str(sent["id"].as_str().unwrap()).unwrap();

    let all = BTreeSet::from([old_plain, old_call, old_call_reply, after_plain, live_call]);
    let since = BTreeSet::from([old_call, old_call_reply, after_plain, live_call]);
    let calls = BTreeSet::from([old_call, old_call_reply, live_call]);

    // No stored tier and the access layer off: the job goes out exactly as it was queued.
    let job = gateway_claim_7014(&client, &base, ws, gw).await;
    let queued: Value = sqlx::query_scalar("SELECT payload FROM outbox WHERE id = $1")
        .bind(job["id"].as_i64().expect("job id"))
        .fetch_one(&su)
        .await
        .expect("the queued payload");
    assert_eq!(job["payload"], queued, "no floor: the payload is untouched");
    assert_eq!(
        snapshot_ids_7014(&job["payload"]),
        all,
        "no floor: all five"
    );
    gateway_release_7014(&client, &base, ws, gw, &job).await;

    sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, \
            approved_by_member_id, approved_at) \
         VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4, $5)",
    )
    .bind(ws)
    .bind(channel)
    .bind(gw)
    .bind(owner)
    .bind(approved_at)
    .execute(&su)
    .await
    .expect("store tier ③");
    let narrow = |tier: &'static str| {
        let su = su.clone();
        async move {
            sqlx::query(
                "UPDATE agent_channel_read_grant SET tier = $4 \
                  WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
                    AND revoked_at IS NULL",
            )
            .bind(ws)
            .bind(channel)
            .bind(gw)
            .bind(tier)
            .execute(&su)
            .await
            .expect("narrow the stored tier");
        }
    };

    // ③ — the whole snapshot (the positive control for the narrower sets below).
    let job = gateway_claim_7014(&client, &base, ws, gw).await;
    assert_eq!(snapshot_ids_7014(&job["payload"]), all, "③ snapshot");
    gateway_release_7014(&client, &base, ws, gw, &job).await;

    // ② — the same queued job, handed out again after the tier narrowed.
    narrow("since_approved").await;
    let job = gateway_claim_7014(&client, &base, ws, gw).await;
    assert_eq!(snapshot_ids_7014(&job["payload"]), since, "② snapshot");
    gateway_release_7014(&client, &base, ws, gw, &job).await;

    // ① — only the call threads.
    narrow("mention_thread").await;
    let job = gateway_claim_7014(&client, &base, ws, gw).await;
    assert_eq!(snapshot_ids_7014(&job["payload"]), calls, "① snapshot");
    assert!(
        job["payload"]["prompt"]
            .as_str()
            .unwrap_or_default()
            .contains("정리해 줘요"),
        "the trigger text rides the job: {job}"
    );
    gateway_release_7014(&client, &base, ws, gw, &job).await;

    // ① — a trigger outside the floor (a wake on a plain message) still stays in the snapshot.
    sqlx::query(
        "UPDATE outbox SET payload = jsonb_set(payload, '{trigger_message_id}', to_jsonb($2::text)) \
          WHERE id = $1",
    )
    .bind(job["id"].as_i64().unwrap())
    .bind(old_plain.to_string().to_uppercase())
    .execute(&su)
    .await
    .expect("point the job at a plain message");
    let job = gateway_claim_7014(&client, &base, ws, gw).await;
    let mut with_trigger = calls.clone();
    with_trigger.insert(old_plain);
    assert_eq!(
        snapshot_ids_7014(&job["payload"]),
        with_trigger,
        "① snapshot keeps the job's own trigger"
    );
    gateway_release_7014(&client, &base, ws, gw, &job).await;

    // D3's helper exception: the same seat at ①, but the agent is the workspace's team AI — the
    // room it answers in stays whole.
    sqlx::query(
        "UPDATE workspace SET settings = COALESCE(settings, '{}'::jsonb) \
            || jsonb_build_object('team_ai_agent_member_id', $2::text) WHERE id = $1",
    )
    .bind(ws)
    .bind(gw.to_string())
    .execute(&su)
    .await
    .expect("mark the agent as the team AI");
    let job = gateway_claim_7014(&client, &base, ws, gw).await;
    assert_eq!(
        snapshot_ids_7014(&job["payload"]),
        all,
        "the team helper keeps its answer room at ①"
    );
}

/// #7023 (#7014 보안 검수 A) — with the access layer switched on, a seat with no stored tier starts
/// at ①: the gateway snapshot holds the call threads only. Goes red if the server's switch is not
/// wired into the gateway claim (pinned off, the whole snapshot goes out).
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7023)"]
async fn the_gateway_snapshot_starts_at_tier_one_when_the_access_layer_is_on_7023() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let channel = f.home;
    let (gw, handle) = seed_gateway_agent_7014(&su, &f, channel).await;
    let base = start_gateway_server_7014(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();
    let (ws, owner) = (f.workspace, f.owner.id);

    let at: DateTime<Utc> = sqlx::query_scalar("SELECT now() - interval '10 minutes'")
        .fetch_one(&su)
        .await
        .unwrap();
    let old_plain = seed_message_6996(&su, ws, channel, owner, at, None, None).await;
    let old_call = seed_message_6996(
        &su,
        ws,
        channel,
        owner,
        at + Duration::seconds(60),
        None,
        Some(gw),
    )
    .await;
    seed_call_run_6996(&su, ws, channel, gw, old_call).await;
    sqlx::query(
        "UPDATE channel_seq SET last_seq = GREATEST(last_seq, \
            (SELECT COALESCE(max(seq), 0) FROM message m WHERE m.channel_id = channel_seq.channel_id)) \
          WHERE workspace_id = $1",
    )
    .bind(ws)
    .execute(&su)
    .await
    .expect("bring the channel counter up to the seeded rows");
    let sent = send(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        channel,
        &format!("@{handle} 정리해 줘요"),
    )
    .await;
    let live_call = Uuid::parse_str(sent["id"].as_str().unwrap()).unwrap();
    let stored: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(ws)
    .bind(channel)
    .bind(gw)
    .fetch_one(&su)
    .await
    .expect("count stored tiers");
    assert_eq!(stored, 0, "the seat has no stored tier row");

    let job = gateway_claim_7014(&client, &base, ws, gw).await;
    let queued: Value = sqlx::query_scalar("SELECT payload FROM outbox WHERE id = $1")
        .bind(job["id"].as_i64().expect("job id"))
        .fetch_one(&su)
        .await
        .expect("the queued payload");
    assert!(
        snapshot_ids_7014(&queued).contains(&old_plain),
        "the queued snapshot holds the plain message (the control): {queued}"
    );
    assert_eq!(
        snapshot_ids_7014(&job["payload"]),
        BTreeSet::from([old_call, live_call]),
        "switch on + no stored tier = ①"
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7030)"]
async fn the_agent_port_snapshot_needs_messages_read_7030() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_gateway_server_7014(momo_app_pool().await, false).await;
    let client = reqwest::Client::new();
    let scope = |op: &'static str| {
        let su = su.clone();
        let (ws, connection) = (f.workspace, f.connection);
        async move {
            sqlx::query(&format!(
                "UPDATE token SET scopes = {op} \
                  WHERE workspace_id = $1 AND hosted_connection_id = $2"
            ))
            .bind(ws)
            .bind(connection)
            .execute(&su)
            .await
            .expect("change the bearer's scopes");
        }
    };
    scope("array_remove(scopes, 'messages:read')").await;
    let sent = send(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        f.home,
        &format!("@{} 요약해 줘요", f.agent_handle),
    )
    .await;
    let live_call = Uuid::parse_str(sent["id"].as_str().unwrap()).unwrap();

    let claimed = tool(&client, &base, &f.bearer, "oort_jobs_claim", json!({})).await;
    let jobs = claimed["result"]["structuredContent"]["jobs"]
        .as_array()
        .unwrap_or_else(|| panic!("jobs: {claimed}"))
        .clone();
    assert_eq!(jobs.len(), 1, "{claimed}");
    let work = &jobs[0]["work"];
    assert!(
        work.get("recentMessages").is_none(),
        "claim without messages:read: {work}"
    );
    assert!(jobs[0].get("conversation").is_none(), "{claimed}");
    assert!(
        work["prompt"]
            .as_str()
            .unwrap_or_default()
            .contains("요약해 줘요"),
        "the trigger still rides the job: {work}"
    );
    let handle = jobs[0]["leaseHandle"].as_str().unwrap().to_string();
    let start = |handle: String| {
        let (client, base, bearer) = (client.clone(), base.clone(), f.bearer.clone());
        async move {
            let value = tool(
                &client,
                &base,
                &bearer,
                "oort_job_start",
                json!({"leaseHandle": handle}),
            )
            .await;
            let work = value["result"]["structuredContent"]["job"]["work"].clone();
            assert!(work.is_object(), "{value}");
            work
        }
    };
    let work = start(handle.clone()).await;
    assert!(
        work.get("recentMessages").is_none(),
        "start without messages:read: {work}"
    );

    // The same lease with the scope back: the snapshot is there again (positive control).
    scope("array_append(scopes, 'messages:read')").await;
    let work = start(handle).await;
    let ids: BTreeSet<Uuid> = work["recentMessages"]
        .as_array()
        .unwrap_or_else(|| panic!("recentMessages: {work}"))
        .iter()
        .map(|entry| Uuid::parse_str(entry["message_id"].as_str().unwrap()).unwrap())
        .collect();
    assert!(ids.contains(&live_call), "{work}");
}
