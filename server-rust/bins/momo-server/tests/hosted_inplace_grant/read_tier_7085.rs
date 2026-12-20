//! #7085 — ADR-0229 D3 읽는 단계 ③: what the teammate-call reads say as `readTier` is the floor the
//! Agent Port reads enforce (same judgment, same access-layer switch); the inbox leaves out the
//! references of messages outside the floor; a call whose run is still held for an in-place grant
//! (rejected) opens no thread; a job's trigger (`work.prompt`) rides whatever the floor while the
//! snapshot and the conversation follow it; an archived channel shows no message reference at any
//! tier.
//!
//! | message | time | ① thread? |
//! |---|---|---|
//! | `old_plain` | before approval | — |
//! | `old_call` | before approval | yes (human, settled run) |
//! | `stopped_call` | before approval | yes (human, run a person stopped — still a call that reached the agent) |
//! | `held_call` + `held_reply` | before approval | no: the run is still held for the in-place grant (rejected) |
//! | `after_plain` | after approval | — |
//!
//! | seat | `readTier` (both reads) | page ids |
//! |---|---|---|
//! | no row, access layer off | `history` | all six |
//! | no row, access layer on | `mention_thread` | `old_call` · `stopped_call` |
//! | ③ | `history` | all six |
//! | ② | `since_approved` | `old_call` · `stopped_call` · `after_plain` |
//! | ① | `mention_thread` | `old_call` · `stopped_call` |
//! | revoked only, layer off | `mention_thread` | `old_call` · `stopped_call` |
use super::read_tier_6996::{seed_call_run_6996, seed_message_6996};
use super::*;

use chrono::{DateTime, Duration, Utc};
use std::collections::BTreeSet;

pub(super) async fn start_server_7085(pool: PgPool, access_layer_enabled: bool) -> String {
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

async fn get_7085(client: &reqwest::Client, base: &str, jwt: &str, path: &str) -> Value {
    let response = client
        .get(format!("{base}{path}"))
        .bearer_auth(jwt)
        .send()
        .await
        .expect("get responds");
    let status = response.status().as_u16();
    let value: Value = response.json().await.expect("get body");
    assert_eq!(status, 200, "{path}: {value}");
    value
}

/// `readTier` from the channel read and from the owner's connection read, for `home`.
async fn said_tiers_7085(client: &reqwest::Client, base: &str, f: &Fixture) -> (String, String) {
    let ws = f.workspace;
    let channel = get_7085(
        client,
        base,
        &f.owner.jwt,
        &format!("/v1/workspaces/{ws}/channels/{}/teammate-calls", f.home),
    )
    .await;
    let entry = channel["agents"]
        .as_array()
        .unwrap_or_else(|| panic!("agents: {channel}"))
        .iter()
        .find(|entry| entry["agentMemberId"] == json!(f.agent))
        .unwrap_or_else(|| panic!("the personal connection is listed: {channel}"))
        .clone();
    let own = get_7085(
        client,
        base,
        &f.owner.jwt,
        &format!(
            "/v1/workspaces/{ws}/hosted-agent-connections/{}/teammate-calls",
            f.connection
        ),
    )
    .await;
    let seat = own["channels"]
        .as_array()
        .unwrap_or_else(|| panic!("channels: {own}"))
        .iter()
        .find(|entry| entry["channelId"] == json!(f.home))
        .unwrap_or_else(|| panic!("home is seated: {own}"))
        .clone();
    (
        entry["readTier"].as_str().unwrap_or_default().to_string(),
        seat["readTier"].as_str().unwrap_or_default().to_string(),
    )
}

pub(super) async fn page_7085(client: &reqwest::Client, base: &str, f: &Fixture) -> BTreeSet<Uuid> {
    let value = tool(
        client,
        base,
        &f.bearer,
        "oort_conversation_read",
        json!({"channelId": f.home, "limit": 100}),
    )
    .await;
    value["result"]["structuredContent"]["messages"]
        .as_array()
        .unwrap_or_else(|| panic!("messages: {value}"))
        .iter()
        .map(|message| Uuid::parse_str(message["id"].as_str().unwrap()).unwrap())
        .collect()
}

/// The message ids the inbox (read from its start) references with a `message` event.
pub(super) async fn inbox_messages_7085(
    client: &reqwest::Client,
    base: &str,
    f: &Fixture,
) -> BTreeSet<Uuid> {
    let value = tool(
        client,
        base,
        &f.bearer,
        "oort_inbox_read",
        json!({"limit": 100}),
    )
    .await;
    value["result"]["structuredContent"]["events"]
        .as_array()
        .unwrap_or_else(|| panic!("events: {value}"))
        .iter()
        .filter(|event| event["kind"] == "message")
        .filter_map(|event| event["messageId"].as_str())
        .map(|id| Uuid::parse_str(id).unwrap())
        .collect()
}

pub(super) async fn set_tier_7085(
    su: &PgPool,
    f: &Fixture,
    tier: &str,
    approved_at: DateTime<Utc>,
) {
    sqlx::query(
        "DELETE FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(f.workspace)
    .bind(f.home)
    .bind(f.agent)
    .execute(su)
    .await
    .expect("clear the seat's rows");
    sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, \
            approved_by_member_id, approved_at) \
         VALUES ($1, $2, $3, $4, 'direct_channel_add', $5, $6)",
    )
    .bind(f.workspace)
    .bind(f.home)
    .bind(f.agent)
    .bind(tier)
    .bind(f.owner.id)
    .bind(approved_at)
    .execute(su)
    .await
    .expect("store the tier");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7085)"]
async fn the_read_tier_said_is_the_floor_enforced_and_the_inbox_follows_it_7085() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let (ws, owner, agent, channel) = (f.workspace, f.owner.id, f.agent, f.home);
    // The agent becomes its owner's personal external connection — the only kind the two
    // teammate-call reads list.
    sqlx::query(
        "UPDATE agent SET classification = 'personal', classification_status = 'classified', \
                classification_source = 'self_registration', classified_at = now(), \
                classification_pending_reason = NULL, invocation_scope = 'workspace', \
                personal_external_owner_id = owner_human_id \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .execute(&su)
    .await
    .expect("make the agent a personal external connection");
    // The workspace allows members' own connections (R87), so the owner's reply can wake it.
    sqlx::query(
        "UPDATE workspace SET settings = jsonb_set(settings, \
           '{member_personal_hosted_connections}', 'true'::jsonb) WHERE id = $1",
    )
    .bind(ws)
    .execute(&su)
    .await
    .expect("allow personal connections");
    let off = start_server_7085(momo_app_pool().await, false).await;
    let on = start_server_7085(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();

    let approved_at: DateTime<Utc> = sqlx::query_scalar("SELECT now() - interval '30 minutes'")
        .fetch_one(&su)
        .await
        .unwrap();
    let at = |seconds: i64| approved_at + Duration::seconds(seconds);
    let old_plain = seed_message_6996(&su, ws, channel, owner, at(-300), None, None).await;
    let old_call = seed_message_6996(&su, ws, channel, owner, at(-240), None, Some(agent)).await;
    seed_call_run_6996(&su, ws, channel, agent, old_call).await;
    let stopped_call =
        seed_message_6996(&su, ws, channel, owner, at(-200), None, Some(agent)).await;
    sqlx::query(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id, \
            status, error) VALUES ($1, $2, $3, $4, 'cancelled', '{\"code\":\"cancelled_by_user\"}')",
    )
    .bind(ws)
    .bind(agent)
    .bind(channel)
    .bind(stopped_call)
    .execute(&su)
    .await
    .expect("seed a stopped run");
    let held_call = seed_message_6996(&su, ws, channel, owner, at(-150), None, Some(agent)).await;
    // What a rejected in-place card leaves (`reject_run`): the run cancelled with the grant code,
    // its hold marker never cleared.
    sqlx::query(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id, \
            status, input, error) \
         VALUES ($1, $2, $3, $4, 'cancelled', '{\"hold\":\"channel_grant\"}', \
                 '{\"code\":\"channel_grant_rejected\"}')",
    )
    .bind(ws)
    .bind(agent)
    .bind(channel)
    .bind(held_call)
    .execute(&su)
    .await
    .expect("seed a rejected held run");
    let held_reply =
        seed_message_6996(&su, ws, channel, owner, at(-140), Some(held_call), None).await;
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

    let all = BTreeSet::from([
        old_plain,
        old_call,
        stopped_call,
        held_call,
        held_reply,
        after_plain,
    ]);
    let since = BTreeSet::from([old_call, stopped_call, after_plain]);
    let calls = BTreeSet::from([old_call, stopped_call]);
    let tiers = |word: &str| (word.to_string(), word.to_string());

    // No row at all: the access layer decides, and the word follows what is read.
    assert_eq!(said_tiers_7085(&client, &off, &f).await, tiers("history"));
    assert_eq!(page_7085(&client, &off, &f).await, all, "no row, layer off");
    assert_eq!(
        said_tiers_7085(&client, &on, &f).await,
        tiers("mention_thread")
    );
    assert_eq!(page_7085(&client, &on, &f).await, calls, "no row, layer on");

    // Stored rows: the same word whatever the switch, and the same range.
    for (tier, want_word, want_page) in [
        ("history", "history", &all),
        ("since_approved", "since_approved", &since),
        ("mention_thread", "mention_thread", &calls),
    ] {
        set_tier_7085(&su, &f, tier, approved_at).await;
        for base in [&off, &on] {
            assert_eq!(
                said_tiers_7085(&client, base, &f).await,
                tiers(want_word),
                "{tier}"
            );
            assert_eq!(&page_7085(&client, base, &f).await, want_page, "{tier}");
        }
    }

    // Inbox: a plain message outside ① leaves no reference; under ③ the same reference is there.
    set_tier_7085(&su, &f, "history", approved_at).await;
    let wide = send(&client, &off, &f, &f.owner.jwt, channel, "점심 메뉴요").await;
    let wide = Uuid::parse_str(wide["id"].as_str().unwrap()).unwrap();
    assert!(
        inbox_messages_7085(&client, &off, &f).await.contains(&wide),
        "③: the plain message is referenced (positive control)"
    );
    set_tier_7085(&su, &f, "mention_thread", approved_at).await;
    let narrow = send(&client, &off, &f, &f.owner.jwt, channel, "회의는 세 시예요").await;
    let narrow = Uuid::parse_str(narrow["id"].as_str().unwrap()).unwrap();
    let seen = inbox_messages_7085(&client, &off, &f).await;
    assert!(
        !seen.contains(&wide) && !seen.contains(&narrow),
        "①: no id, seq or origin of a message outside the floor: {seen:?}"
    );

    // B: a job whose trigger is not a valid call — a person's reply in the agent's own thread wakes
    // it. The trigger rides; the snapshot and the conversation follow ① (the thread is not a call).
    let posted = tool(
        &client,
        &off,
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
    let response = client
        .post(format!("{off}/v1/workspaces/{ws}/channels/{channel}/messages"))
        .bearer_auth(&f.owner.jwt)
        .json(&json!({"clientMsgId": Uuid::new_v4(), "body": "이건 언제까지예요", "rootId": own_post}))
        .send()
        .await
        .expect("reply responds");
    let reply: Value = response.json().await.expect("reply body");
    let reply = Uuid::parse_str(reply["id"].as_str().unwrap_or_else(|| panic!("{reply}"))).unwrap();
    assert!(
        inbox_messages_7085(&client, &off, &f)
            .await
            .contains(&reply)
            || jobs_for_agent(&su, &f).await > 0,
        "the reply reached the agent"
    );
    let claimed = tool(&client, &off, &f.bearer, "oort_jobs_claim", json!({})).await;
    let jobs = claimed["result"]["structuredContent"]["jobs"]
        .as_array()
        .unwrap_or_else(|| panic!("jobs: {claimed}"))
        .clone();
    let woken = jobs
        .iter()
        .find(|job| job["work"]["prompt"].as_str() == Some("이건 언제까지예요"))
        .unwrap_or_else(|| panic!("the wake job carries its trigger as the prompt: {claimed}"));
    assert!(woken["work"]["recentMessages"].is_array(), "{woken}");
    let snapshot: BTreeSet<Uuid> = woken["work"]["recentMessages"]
        .as_array()
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| entry["message_id"].as_str())
                .map(|id| Uuid::parse_str(id).unwrap())
                .collect()
        })
        .unwrap_or_default();
    assert!(
        !snapshot.contains(&own_post) && !snapshot.contains(&reply),
        "① snapshot: the woken thread is not a call: {snapshot:?}"
    );
    assert!(snapshot.is_subset(&calls), "① snapshot: {snapshot:?}");
    // Positive control: the same lease re-entered under ③ carries the woken thread, so the ①
    // snapshot above was narrowed by the floor, not empty from the start.
    set_tier_7085(&su, &f, "history", approved_at).await;
    let restarted = tool(
        &client,
        &off,
        &f.bearer,
        "oort_job_start",
        json!({"leaseHandle": woken["leaseHandle"].clone()}),
    )
    .await;
    let wide_snapshot: BTreeSet<Uuid> = restarted["result"]["structuredContent"]["job"]["work"]
        ["recentMessages"]
        .as_array()
        .unwrap_or_else(|| panic!("③ snapshot: {restarted}"))
        .iter()
        .filter_map(|entry| entry["message_id"].as_str())
        .map(|id| Uuid::parse_str(id).unwrap())
        .collect();
    assert!(
        wide_snapshot.contains(&reply) || wide_snapshot.contains(&own_post),
        "③ snapshot carries the woken thread: {wide_snapshot:?}"
    );
    set_tier_7085(&su, &f, "mention_thread", approved_at).await;
    assert_eq!(page_7085(&client, &off, &f).await, calls, "① page");

    // A2A today: another agent naming this one makes no run and no job (the mention pass skips an
    // agent-authored send), so there is no agent-called job whose thread ① would have to open.
    let jobs_before = jobs_for_agent(&su, &f).await;
    let runs_before = count(
        &su,
        "SELECT count(*) FROM agent_run WHERE workspace_id = $1",
        ws,
    )
    .await;
    let a2a = tool(
        &client,
        &off,
        &f.helper_bearer,
        "oort_message_post",
        json!({
            "channelId": channel,
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{} 같이 봐 줘", f.agent_handle),
        }),
    )
    .await;
    assert!(a2a["error"].is_null(), "{a2a}");
    assert_eq!(
        count(
            &su,
            "SELECT count(*) FROM agent_run WHERE workspace_id = $1",
            ws
        )
        .await,
        runs_before,
        "an agent's call makes no run"
    );
    assert_eq!(
        jobs_for_agent(&su, &f).await,
        jobs_before,
        "an agent's call makes no job"
    );

    // Revoked only, layer off: ① and said so.
    sqlx::query(
        "UPDATE agent_channel_read_grant SET revoked_at = now(), revoked_by_member_id = $4 \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(ws)
    .bind(channel)
    .bind(agent)
    .bind(owner)
    .execute(&su)
    .await
    .expect("revoke the row");
    assert_eq!(
        said_tiers_7085(&client, &off, &f).await,
        tiers("mention_thread")
    );
    assert_eq!(page_7085(&client, &off, &f).await, calls, "revoked only");

    // Archived channel × tier: no message reference from it at ③ or at ①.
    set_tier_7085(&su, &f, "history", approved_at).await;
    assert!(
        inbox_messages_7085(&client, &off, &f).await.contains(&wide),
        "③ before the archive (positive control)"
    );
    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(channel)
        .execute(&su)
        .await
        .expect("archive the channel");
    for tier in ["history", "mention_thread"] {
        set_tier_7085(&su, &f, tier, approved_at).await;
        assert!(
            inbox_messages_7085(&client, &off, &f).await.is_empty(),
            "archived, {tier}: no message reference"
        );
    }
}
