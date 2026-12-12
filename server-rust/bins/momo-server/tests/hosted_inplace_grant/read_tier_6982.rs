//! #6982 — ADR-0229 D3 읽는 단계 · R25 ~ R27 · R31: an external connection's conversation read
//! follows the agent's stored channel read tier. One channel holds eight messages whose
//! creation time and thread are fixed, so each tier's page is an exact set of ids:
//!
//! | tier | ids |
//! |---|---|
//! | ③ `history` | all eight |
//! | ② `since_approved` | the pre-approval call and its reply (①, R26), the message exactly at the approval time, and everything after |
//! | ① `mention_thread` | the two calls (one seeded, one sent through the real REST send) and the seeded call's reply |
//!
//! Negative controls beside positives: a cursor range holding only refused rows reads exactly
//! like an approved channel with no messages; a seat with no stored tier reads the whole channel
//! while the access layer is off and nothing outside its calls once it is on; the conversation a
//! claimed job carries is held to the same floor.
use super::*;

use chrono::{DateTime, Duration, Utc};

async fn start_server_6982(pool: PgPool, access_layer_enabled: bool) -> String {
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
    .with_channel_access_layer_enabled(access_layer_enabled);
    serve_state_with_connect_info(state).await
}

/// One message in `channel` at `created_at`, under `root`, naming `mention` the way the
/// mention pass stores it (uppercase id in `props.mention_member_ids`).
async fn seed_message_6982(
    su: &PgPool,
    f: &Fixture,
    channel: Uuid,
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
    .bind(f.workspace)
    .bind(channel)
    .bind(f.owner.id)
    .bind(created_at)
    .bind(root)
    .bind(props)
    .fetch_one(su)
    .await
    .expect("seed message")
}

/// The structured page `oort_conversation_read` returns for `args`.
async fn read_6982(client: &reqwest::Client, base: &str, bearer: &str, args: Value) -> Value {
    let value = tool(client, base, bearer, "oort_conversation_read", args).await;
    let page = value["result"]["structuredContent"].clone();
    assert!(page["messages"].is_array(), "{value}");
    page
}

fn ids_6982(page: &Value) -> std::collections::BTreeSet<Uuid> {
    page["messages"]
        .as_array()
        .expect("messages")
        .iter()
        .map(|message| Uuid::parse_str(message["id"].as_str().unwrap()).unwrap())
        .collect()
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6982)"]
async fn agent_port_conversation_read_follows_the_stored_read_tier_6982() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let layer_off = start_server_6982(momo_app_pool().await, false).await;
    let layer_on = start_server_6982(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();
    let channel = f.home;

    // The approval time, and seven messages around it.
    let approved_at: DateTime<Utc> = sqlx::query_scalar("SELECT now() - interval '30 minutes'")
        .fetch_one(&su)
        .await
        .unwrap();
    let at = |seconds: i64| approved_at + Duration::seconds(seconds);
    let before_plain = seed_message_6982(&su, &f, channel, at(-300), None, None).await;
    let before_call = seed_message_6982(&su, &f, channel, at(-240), None, Some(f.agent)).await;
    // #6996: a call opens ①'s thread only if it made a run of this agent.
    sqlx::query(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id, \
            status) VALUES ($1, $2, $3, $4, 'succeeded')",
    )
    .bind(f.workspace)
    .bind(f.agent)
    .bind(channel)
    .bind(before_call)
    .execute(&su)
    .await
    .expect("the seeded call's run");
    let before_call_reply =
        seed_message_6982(&su, &f, channel, at(-180), Some(before_call), None).await;
    let before_root = seed_message_6982(&su, &f, channel, at(-120), None, None).await;
    let at_approval = seed_message_6982(&su, &f, channel, at(0), None, None).await;
    let after_plain = seed_message_6982(&su, &f, channel, at(60), None, None).await;
    let after_reply = seed_message_6982(&su, &f, channel, at(120), Some(before_root), None).await;
    sqlx::query(
        "UPDATE channel_seq SET last_seq = GREATEST(last_seq, \
            (SELECT COALESCE(max(seq), 0) FROM message m WHERE m.channel_id = channel_seq.channel_id)) \
          WHERE workspace_id = $1",
    )
    .bind(f.workspace)
    .execute(&su)
    .await
    .expect("bring the channel counter up to the seeded rows");
    // The eighth: a real call through the REST send (its mention token is the writer's own).
    let sent = send(
        &client,
        &layer_off,
        &f,
        &f.owner.jwt,
        channel,
        &format!("@{} 요약해 줘요", f.agent_handle),
    )
    .await;
    let live_call = Uuid::parse_str(sent["id"].as_str().unwrap()).unwrap();

    let all = std::collections::BTreeSet::from([
        before_plain,
        before_call,
        before_call_reply,
        before_root,
        at_approval,
        after_plain,
        after_reply,
        live_call,
    ]);
    let since = std::collections::BTreeSet::from([
        before_call,
        before_call_reply,
        at_approval,
        after_plain,
        after_reply,
        live_call,
    ]);
    let calls = std::collections::BTreeSet::from([before_call, before_call_reply, live_call]);
    let whole = json!({"channelId": channel, "limit": 100});

    // Positive baseline: with no stored tier and the access layer off, the seat reads what it
    // always did — the whole channel.
    let page = read_6982(&client, &layer_off, &f.bearer, whole.clone()).await;
    assert_eq!(
        ids_6982(&page),
        all,
        "untiered seat, layer off: the whole channel"
    );

    // ③ — stored rows are enforced whatever the switch says.
    sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, \
            approved_by_member_id, approved_at) \
         VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4, $5)",
    )
    .bind(f.workspace)
    .bind(channel)
    .bind(f.agent)
    .bind(f.owner.id)
    .bind(approved_at)
    .execute(&su)
    .await
    .expect("store tier ③");
    let page = read_6982(&client, &layer_off, &f.bearer, whole.clone()).await;
    assert_eq!(ids_6982(&page).len(), 8);
    assert_eq!(ids_6982(&page), all, "③ reads past messages");
    // The positive control for the refused range below: one row older than the seeded call.
    let older = json!({"channelId": channel, "limit": 100, "before": page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["id"] == json!(before_call))
        .unwrap()["seq"]});
    let page = read_6982(&client, &layer_off, &f.bearer, older.clone()).await;
    assert_eq!(
        ids_6982(&page),
        std::collections::BTreeSet::from([before_plain])
    );

    // ② — from the approval time on (the message exactly at it included), plus ①'s threads.
    let narrow = |tier: &'static str| {
        let su = su.clone();
        let (workspace, agent) = (f.workspace, f.agent);
        async move {
            sqlx::query(
                "UPDATE agent_channel_read_grant SET tier = $4 \
                  WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
                    AND revoked_at IS NULL",
            )
            .bind(workspace)
            .bind(channel)
            .bind(agent)
            .bind(tier)
            .execute(&su)
            .await
            .expect("narrow the stored tier");
        }
    };
    narrow("since_approved").await;
    for base in [&layer_off, &layer_on] {
        let page = read_6982(&client, base, &f.bearer, whole.clone()).await;
        assert_eq!(ids_6982(&page).len(), 6);
        assert_eq!(ids_6982(&page), since, "② reads from the approval time on");
    }

    // The agent cannot open an older thread by calling itself in it: under ② it sees the
    // `rootId` of a post-approval reply, answers there naming itself, and the pre-approval root
    // still stays out (only someone else's call opens a thread).
    let posted = tool(
        &client,
        &layer_off,
        &f.bearer,
        "oort_message_post",
        json!({
            "channelId": channel,
            "clientMsgId": Uuid::new_v4(),
            "rootId": before_root,
            "body": format!("@{} 이어서 볼게요", f.agent_handle),
        }),
    )
    .await;
    assert!(posted["error"].is_null(), "{posted}");
    let self_call = Uuid::parse_str(
        posted["result"]["structuredContent"]["messageId"]
            .as_str()
            .unwrap_or_else(|| panic!("posted id: {posted}")),
    )
    .unwrap();
    let mut since_with_self = since.clone();
    since_with_self.insert(self_call);
    let page = read_6982(&client, &layer_off, &f.bearer, whole.clone()).await;
    assert!(!ids_6982(&page).contains(&before_root), "{page}");
    assert_eq!(ids_6982(&page), since_with_self);
    let mut all_with_self = all.clone();
    all_with_self.insert(self_call);

    // ① — the calls and their threads only.
    narrow("mention_thread").await;
    let page = read_6982(&client, &layer_off, &f.bearer, whole.clone()).await;
    assert_eq!(ids_6982(&page).len(), 3);
    assert_eq!(
        ids_6982(&page),
        calls,
        "① reads the calls and their threads"
    );

    // A refused range is the same answer an approved channel with no messages gives.
    let quiet = seed_channel(&su, f.workspace, "quiet", &[f.owner.id]).await;
    join(&su, f.workspace, quiet, f.agent).await;
    sqlx::query(
        "UPDATE hosted_agent_connection SET approved_channel_ids = approved_channel_ids || $3 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(f.workspace)
    .bind(f.connection)
    .bind(vec![quiet])
    .execute(&su)
    .await
    .expect("approve the quiet channel");
    let empty = read_6982(
        &client,
        &layer_off,
        &f.bearer,
        json!({"channelId": quiet, "limit": 100}),
    )
    .await;
    assert_eq!(empty, json!({"messages": [], "nextBefore": null}));
    let refused = read_6982(&client, &layer_off, &f.bearer, older).await;
    assert_eq!(
        refused, empty,
        "a refused range reads like an empty channel"
    );

    // The conversation a claimed job carries is held to the same floor.
    let claimed = tool(&client, &layer_off, &f.bearer, "oort_jobs_claim", json!({})).await;
    let jobs = claimed["result"]["structuredContent"]["jobs"]
        .as_array()
        .expect("jobs")
        .clone();
    let carried: Vec<&Value> = jobs
        .iter()
        .filter_map(|job| job.get("conversation"))
        .collect();
    assert!(!carried.is_empty(), "{claimed}");
    for conversation in &carried {
        assert_eq!(
            ids_6982(conversation),
            calls,
            "the job's conversation is ① too"
        );
    }
    // #6996: and so is the snapshot the claimed job carries (`work.recentMessages`).
    for job in &jobs {
        let snapshot: std::collections::BTreeSet<Uuid> = job["work"]["recentMessages"]
            .as_array()
            .unwrap_or_else(|| panic!("recentMessages: {job}"))
            .iter()
            .map(|entry| Uuid::parse_str(entry["message_id"].as_str().unwrap()).unwrap())
            .collect();
        assert_eq!(snapshot, calls, "the claimed job's snapshot is ① too");
    }

    // A seat with no stored tier: the whole channel while the layer is off, ① once it is on
    // (the helper is not named in this channel, so ① holds nothing).
    let page = read_6982(&client, &layer_off, &f.helper_bearer, whole.clone()).await;
    assert_eq!(ids_6982(&page), all_with_self);
    let page = read_6982(&client, &layer_on, &f.helper_bearer, whole.clone()).await;
    assert_eq!(
        page, empty,
        "untiered seat, layer on: ① and nothing called it"
    );

    // A DM carries no read tier: with the access layer on, the agent's untiered DM seat still
    // reads its DM in full (the positive control for the public · private scoping).
    let dm = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, dm_key, created_by) \
         VALUES ($1, $2, 'dm', NULL, NULL, $3, $4)",
    )
    .bind(dm)
    .bind(f.workspace)
    .bind(dm.to_string())
    .bind(f.owner.id)
    .execute(&su)
    .await
    .expect("seed dm");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(dm)
        .bind(f.workspace)
        .execute(&su)
        .await
        .expect("seed dm seq");
    join(&su, f.workspace, dm, f.owner.id).await;
    join(&su, f.workspace, dm, f.agent).await;
    sqlx::query(
        "UPDATE hosted_agent_connection SET approved_channel_ids = approved_channel_ids || $3 \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(f.workspace)
    .bind(f.connection)
    .bind(vec![dm])
    .execute(&su)
    .await
    .expect("approve the dm");
    let dm_message = seed_message_6982(&su, &f, dm, at(-300), None, None).await;
    let page = read_6982(
        &client,
        &layer_on,
        &f.bearer,
        json!({"channelId": dm, "limit": 100}),
    )
    .await;
    assert_eq!(
        ids_6982(&page),
        std::collections::BTreeSet::from([dm_message])
    );
}
