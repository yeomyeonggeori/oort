//! #6996 — ADR-0229 D3 읽는 단계 ②: the queued conversation snapshot a job carries
//! (`work.recentMessages`) is held to the same stored read floor as the conversation read, and
//! ①'s thread opens only for a valid call (a human's mention that made a run of this agent).
//!
//! One channel, eight messages whose time and thread are fixed (the eighth is a real call through
//! the REST send, whose job snapshot holds all eight):
//!
//! | message | time | valid call? |
//! |---|---|---|
//! | `old_plain` | before approval | — |
//! | `old_call` + `old_call_reply` | before approval | yes (human, run of this agent) |
//! | `quote_call` + `quote_reply` | before approval | no: names the agent, no run (a quote, a refused call) |
//! | `agent_call` | before approval | no: another agent's call, even with a run |
//! | `after_plain` | after approval | — |
//! | `live_call` | now | yes |
//!
//! | tier | snapshot / page ids |
//! |---|---|
//! | ③ | all eight |
//! | ② | `old_call` · `old_call_reply` · `after_plain` · `live_call` |
//! | ① | `old_call` · `old_call_reply` · `live_call` |
//!
//! Also: the agent's own top-level post is not ①; a seat whose only row is revoked reads ① even
//! with the access layer off; an `after` cursor under ② stays inside the floor; the inbox carries
//! no message content at all (ids, seq and origin only), and none for a message outside the floor
//! (#7085).
use super::*;

use chrono::{DateTime, Duration, Utc};
use std::collections::BTreeSet;

async fn start_server_6996(pool: PgPool) -> String {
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
    .with_channel_access_layer_enabled(false);
    serve_state_with_connect_info(state).await
}

/// One message by `author` at `created_at` under `root`, naming `mention` the way the mention
/// pass stores it (uppercase id in `props.mention_member_ids`).
pub(super) async fn seed_message_6996(
    su: &PgPool,
    workspace: Uuid,
    channel: Uuid,
    author: Uuid,
    created_at: DateTime<Utc>,
    root: Option<Uuid>,
    mention: Option<Uuid>,
) -> Uuid {
    let props = match mention {
        Some(member) => json!({"mention_member_ids": [member.to_string().to_uppercase()]}),
        None => json!({}),
    };
    sqlx::query_scalar(
        "INSERT INTO message (workspace_id, channel_id, author_member_id, seq, body, \
            client_msg_id, hlc_ts, hlc_count, created_at, root_id, props) \
         SELECT $1, $2, $3, COALESCE(max(seq), 0) + 1, 'seeded', gen_random_uuid(), 1, 0, \
                $4, $5, $6 \
           FROM message WHERE channel_id = $2 RETURNING id",
    )
    .bind(workspace)
    .bind(channel)
    .bind(author)
    .bind(created_at)
    .bind(root)
    .bind(props)
    .fetch_one(su)
    .await
    .expect("seed message")
}

/// A settled run of `agent` triggered by `message` — what the mention pass leaves behind.
pub(super) async fn seed_call_run_6996(
    su: &PgPool,
    workspace: Uuid,
    channel: Uuid,
    agent: Uuid,
    message: Uuid,
) {
    sqlx::query(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id, \
            status) VALUES ($1, $2, $3, $4, 'succeeded')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(channel)
    .bind(message)
    .execute(su)
    .await
    .expect("seed call run");
}

fn page_ids_6996(page: &Value) -> BTreeSet<Uuid> {
    page["messages"]
        .as_array()
        .unwrap_or_else(|| panic!("messages: {page}"))
        .iter()
        .map(|message| Uuid::parse_str(message["id"].as_str().unwrap()).unwrap())
        .collect()
}

fn snapshot_ids_6996(work: &Value) -> BTreeSet<Uuid> {
    work["recentMessages"]
        .as_array()
        .unwrap_or_else(|| panic!("recentMessages: {work}"))
        .iter()
        .map(|entry| Uuid::parse_str(entry["message_id"].as_str().unwrap()).unwrap())
        .collect()
}

async fn read_6996(client: &reqwest::Client, base: &str, bearer: &str, args: Value) -> Value {
    let value = tool(client, base, bearer, "oort_conversation_read", args).await;
    let page = value["result"]["structuredContent"].clone();
    assert!(page["messages"].is_array(), "{value}");
    page
}

/// `oort_job_start` re-entered with the held lease: the job's `work` and its conversation.
async fn restart_6996(
    client: &reqwest::Client,
    base: &str,
    bearer: &str,
    handle: &str,
) -> (Value, Value) {
    let value = tool(
        client,
        base,
        bearer,
        "oort_job_start",
        json!({"leaseHandle": handle}),
    )
    .await;
    let answer = value["result"]["structuredContent"].clone();
    assert!(answer["job"]["work"].is_object(), "{value}");
    (
        answer["job"]["work"].clone(),
        answer["conversation"].clone(),
    )
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6996)"]
async fn the_job_snapshot_and_the_call_threads_follow_the_stored_read_tier_6996() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_server_6996(momo_app_pool().await).await;
    let client = reqwest::Client::new();
    let channel = f.home;
    let helper: Uuid = sqlx::query_scalar(
        "SELECT id FROM member WHERE workspace_id = $1 AND kind = 'agent' AND id <> $2",
    )
    .bind(f.workspace)
    .bind(f.agent)
    .fetch_one(&su)
    .await
    .expect("the helper agent");

    let approved_at: DateTime<Utc> = sqlx::query_scalar("SELECT now() - interval '30 minutes'")
        .fetch_one(&su)
        .await
        .unwrap();
    let at = |seconds: i64| approved_at + Duration::seconds(seconds);
    let (ws, owner, agent) = (f.workspace, f.owner.id, f.agent);
    let old_plain = seed_message_6996(&su, ws, channel, owner, at(-300), None, None).await;
    let old_call = seed_message_6996(&su, ws, channel, owner, at(-240), None, Some(agent)).await;
    seed_call_run_6996(&su, ws, channel, agent, old_call).await;
    let old_call_reply =
        seed_message_6996(&su, ws, channel, owner, at(-180), Some(old_call), None).await;
    let quote_call = seed_message_6996(&su, ws, channel, owner, at(-150), None, Some(agent)).await;
    let quote_reply =
        seed_message_6996(&su, ws, channel, owner, at(-140), Some(quote_call), None).await;
    let agent_call = seed_message_6996(&su, ws, channel, helper, at(-130), None, Some(agent)).await;
    seed_call_run_6996(&su, ws, channel, agent, agent_call).await;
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
    sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, \
            approved_by_member_id, approved_at) \
         VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4, $5)",
    )
    .bind(ws)
    .bind(channel)
    .bind(agent)
    .bind(owner)
    .bind(approved_at)
    .execute(&su)
    .await
    .expect("store tier ③");
    let sent = send(
        &client,
        &base,
        &f,
        &f.owner.jwt,
        channel,
        &format!("@{} 정리해 줘요", f.agent_handle),
    )
    .await;
    let live_call = Uuid::parse_str(sent["id"].as_str().unwrap()).unwrap();

    let all = BTreeSet::from([
        old_plain,
        old_call,
        old_call_reply,
        quote_call,
        quote_reply,
        agent_call,
        after_plain,
        live_call,
    ]);
    let since = BTreeSet::from([old_call, old_call_reply, after_plain, live_call]);
    let calls = BTreeSet::from([old_call, old_call_reply, live_call]);
    let whole = json!({"channelId": channel, "limit": 100});

    // ③ — the claim hands the job out with its whole snapshot (the positive control: the
    // snapshot really holds all eight, so the narrower sets below are the floor's doing).
    let claimed = tool(&client, &base, &f.bearer, "oort_jobs_claim", json!({})).await;
    let jobs = claimed["result"]["structuredContent"]["jobs"]
        .as_array()
        .unwrap_or_else(|| panic!("jobs: {claimed}"))
        .clone();
    assert_eq!(jobs.len(), 1, "{claimed}");
    assert_eq!(snapshot_ids_6996(&jobs[0]["work"]), all, "③ snapshot");
    let handle = jobs[0]["leaseHandle"].as_str().unwrap().to_string();
    assert_eq!(
        page_ids_6996(&read_6996(&client, &base, &f.bearer, whole.clone()).await),
        all
    );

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
            .bind(agent)
            .bind(tier)
            .execute(&su)
            .await
            .expect("narrow the stored tier");
        }
    };

    // ② — the snapshot of the same job, re-entered after the tier narrowed, and the page.
    narrow("since_approved").await;
    let (work, conversation) = restart_6996(&client, &base, &f.bearer, &handle).await;
    assert_eq!(snapshot_ids_6996(&work).len(), 4, "{work}");
    assert_eq!(snapshot_ids_6996(&work), since, "② snapshot");
    assert_eq!(page_ids_6996(&conversation), since, "② job conversation");
    let page = read_6996(&client, &base, &f.bearer, whole.clone()).await;
    assert_eq!(
        page_ids_6996(&page),
        since,
        "② page: no quote or agent-call thread"
    );
    // An `after` cursor stays inside the floor.
    let reply_seq = page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["id"] == json!(old_call_reply))
        .unwrap()["seq"]
        .clone();
    let page = read_6996(
        &client,
        &base,
        &f.bearer,
        json!({"channelId": channel, "limit": 100, "after": reply_seq}),
    )
    .await;
    assert_eq!(
        page_ids_6996(&page),
        BTreeSet::from([after_plain, live_call])
    );

    // ① — only valid calls open a thread.
    narrow("mention_thread").await;
    let (work, conversation) = restart_6996(&client, &base, &f.bearer, &handle).await;
    assert_eq!(snapshot_ids_6996(&work).len(), 3, "{work}");
    assert_eq!(snapshot_ids_6996(&work), calls, "① snapshot");
    assert_eq!(page_ids_6996(&conversation), calls, "① job conversation");
    assert_eq!(
        page_ids_6996(&read_6996(&client, &base, &f.bearer, whole.clone()).await),
        calls,
        "① page"
    );

    // The agent's own top-level post is not a call: it stays out of ①.
    let posted = tool(
        &client,
        &base,
        &f.bearer,
        "oort_message_post",
        json!({"channelId": channel, "clientMsgId": Uuid::new_v4(), "body": "공지 하나 남겨요"}),
    )
    .await;
    let own_post = Uuid::parse_str(
        posted["result"]["structuredContent"]["messageId"]
            .as_str()
            .unwrap_or_else(|| panic!("posted id: {posted}")),
    )
    .unwrap();
    // A plain message through the REST send: outside ①, and it reaches the inbox.
    let plain = send(&client, &base, &f, &f.owner.jwt, channel, "점심 메뉴요").await;
    let plain = Uuid::parse_str(plain["id"].as_str().unwrap()).unwrap();
    let page = read_6996(&client, &base, &f.bearer, whole.clone()).await;
    assert!(!page_ids_6996(&page).contains(&own_post), "{page}");
    assert_eq!(page_ids_6996(&page), calls);

    // M-2: the inbox carries references only — no body. #7085: a message outside the floor has no
    // reference at all (the same message shows under ③ in `read_tier_7085`).
    let inbox = tool(&client, &base, &f.bearer, "oort_inbox_read", json!({})).await;
    let events = inbox["result"]["structuredContent"]["events"]
        .as_array()
        .unwrap_or_else(|| panic!("events: {inbox}"))
        .clone();
    assert!(!events.is_empty(), "the job references remain: {inbox}");
    assert!(
        events
            .iter()
            .any(|event| event["messageId"] == json!(live_call)),
        "a message inside the floor keeps its reference: {inbox}"
    );
    assert!(
        !events
            .iter()
            .any(|event| event["messageId"] == json!(plain)),
        "the out-of-floor message leaves no reference: {inbox}"
    );
    let allowed = BTreeSet::from(["kind", "channelId", "messageId", "origin", "messageSeq"]);
    for event in &events {
        let keys: BTreeSet<&str> = event
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert!(
            keys.is_subset(&allowed),
            "an inbox event carries content: {event}"
        );
    }

    // A seat whose only row is revoked reads ① even with the access layer off (a seat with no
    // row at all reads the whole channel there, #6982).
    sqlx::query(
        "UPDATE agent_channel_read_grant SET revoked_at = now(), \
                revoked_by_member_id = $4 \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(ws)
    .bind(channel)
    .bind(agent)
    .bind(owner)
    .execute(&su)
    .await
    .expect("revoke the row");
    let (work, _) = restart_6996(&client, &base, &f.bearer, &handle).await;
    assert_eq!(snapshot_ids_6996(&work), calls, "revoked only: ① snapshot");
    assert_eq!(
        page_ids_6996(&read_6996(&client, &base, &f.bearer, whole).await),
        calls,
        "revoked only: ① page"
    );
}
