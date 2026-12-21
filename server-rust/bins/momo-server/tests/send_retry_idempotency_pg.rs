//! #6719 — Same `client_msg_id` retry leaves channel seq, unread counts, outbox,
//! mentions, attachments, and thread rollups untouched (isolated PG conformance).
//!
//! Exercises the real Axum router (`POST /v1/workspaces/{ws}/channels/{ch}/messages`,
//! `GET /v1/workspaces/{ws}/read-state`) on a `momo_app` (NOBYPASSRLS) pool.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `sequential_retries_leave_seq_unread_outbox_mentions_and_attachments_unchanged` | 1 send + 3 sequential retries with the same `clientMsgId` return 201 + the original message; 1 message row with original seq, `channel_seq.last_seq == MAX(seq) == 1`, teammate `unread_count == 1` & `mention_count == 1`, 1 channel broadcast + 1 push_candidate + 1 `inbox_item.created` outbox row, 1 mention inbox item, 1 attachment link audit row; next distinct message gets gapless `seq == 2` | `channel_seq.last_seq` bumps on conflict, dedup skips/duplicates broadcast/mention/attachment, or retry returns non-201/different body |
//! | `concurrent_retries_with_same_key_produce_a_single_send_effect` | 2 simultaneous REST sends with the same `clientMsgId` (synchronized via `tokio::sync::Barrier`) both answer 201 + the same message; 1 message row, `channel_seq.last_seq == 1`, teammate `unread_count == 1`, 1 broadcast, 1 mention, 1 attachment link; next distinct message gets gapless `seq == 2` | `channel_seq` row lock is dropped/reordered or conflict still bumps `last_seq` under concurrency |
//! | `thread_reply_retries_sequential_and_concurrent_keep_rollup_seq_and_unread_exact` | thread reply sent once + 3 sequential retries, followed by 2 concurrent retries of a second reply: all answer 201 + original reply, `channel_seq.last_seq == MAX(seq)`, teammate `unread_count` matches actual message count, `thread.reply_count` & `last_reply_seq` increment once per unique reply, and `message.new` / `thread.updated` / `followed_unread.updated` outbox rows emit once per unique reply | thread rollup, follower signal, outbox, or `channel_seq.last_seq` moves on a retried reply |
//!
//! Isolated database only:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/postgres \
//!   cargo test -p momo-server --test send_retry_idempotency_pg -- --ignored --test-threads=1
//! ```

mod common;

use std::sync::Arc;

use momo_db::sqlx::{self, Row};
use momo_db::PgPool;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool};
use serde_json::{json, Value};
use tokio::sync::Barrier;
use tokio::task::JoinSet;
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "send-retry-idempotency-pg-conformance-signing-secret";

async fn momo_app_pool() -> PgPool {
    momo_app_pool_with_max(16).await
}

async fn start_server(pool: PgPool) -> String {
    common::serve_state_with_connect_info(AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        common::DEFAULT_REALTIME_URL.to_string(),
    ))
    .await
}

// ---------------------------------------------------------------------------
// fixture (superuser → RLS bypassed)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Person {
    id: Uuid,
    handle: String,
    jwt: String,
}

struct Fixture {
    workspace: Uuid,
    channel: Uuid,
    sender: Person,
    teammate: Person,
}

async fn seed_human(su: &PgPool, workspace: Uuid, role: &str, handle: &str) -> Person {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1, $2, 'human'::member_kind, $3, $3)",
    )
    .bind(id)
    .bind(workspace)
    .bind(handle)
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) \
         VALUES($1, $2, $3, true)",
    )
    .bind(id)
    .bind(workspace)
    .bind(format!("{id}@send-retry.test"))
    .execute(su)
    .await
    .expect("seed human");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace membership");
    let jwt = momo_auth::sign_access(id, workspace, &[], TEST_JWT_SECRET)
        .expect("sign access jwt")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1, 'session', $2, digest($3::text, 'sha256'), ARRAY[]::text[], 'send-retry')",
    )
    .bind(workspace)
    .bind(id)
    .bind(&jwt)
    .execute(su)
    .await
    .expect("seed session token");
    Person {
        id,
        handle: handle.to_string(),
        jwt,
    }
}

async fn seed(su: &PgPool) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1, $2, $2)")
        .bind(workspace)
        .bind(format!("send-retry-{}", workspace.simple()))
        .execute(su)
        .await
        .expect("seed workspace");

    let sender = seed_human(
        su,
        workspace,
        "owner",
        &format!("sender_{}", &Uuid::new_v4().simple().to_string()[..8]),
    )
    .await;
    let teammate = seed_human(
        su,
        workspace,
        "member",
        &format!("teammate_{}", &Uuid::new_v4().simple().to_string()[..8]),
    )
    .await;

    let channel = Uuid::new_v4();
    sqlx::query("INSERT INTO channel(id, workspace_id, kind, name) VALUES($1, $2, 'public', $3)")
        .bind(channel)
        .bind(workspace)
        .bind(format!("retry-{}", channel.simple()))
        .execute(su)
        .await
        .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");

    for member_id in [sender.id, teammate.id] {
        sqlx::query(
            "INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1, $2, $3)",
        )
        .bind(workspace)
        .bind(channel)
        .bind(member_id)
        .execute(su)
        .await
        .expect("seed membership");
    }

    Fixture {
        workspace,
        channel,
        sender,
        teammate,
    }
}

async fn seed_completed_attachment(
    su: &PgPool,
    workspace: Uuid,
    channel: Uuid,
    uploader: Uuid,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO attachment \
           (id, workspace_id, channel_id, uploader_member_id, drive_file_id, \
            name, mime, size_bytes, status) \
         VALUES ($1, $2, $3, $4, $5, 'report.txt', 'text/plain', 24, 'complete')",
    )
    .bind(id)
    .bind(workspace)
    .bind(channel)
    .bind(uploader)
    .bind(format!("drive-{id}"))
    .execute(su)
    .await
    .expect("seed completed attachment");
    id
}

struct World {
    su: PgPool,
    f: Fixture,
    base: String,
    http: reqwest::Client,
}

async fn setup() -> World {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let app = momo_app_pool().await;
    let base = start_server(app).await;
    World {
        su,
        f,
        base,
        http: reqwest::Client::new(),
    }
}

impl World {
    fn messages_url(&self) -> String {
        format!(
            "{}/v1/workspaces/{}/channels/{}/messages",
            self.base, self.f.workspace, self.f.channel
        )
    }

    fn read_state_url(&self) -> String {
        format!(
            "{}/v1/workspaces/{}/read-state",
            self.base, self.f.workspace
        )
    }

    async fn send(&self, person: &Person, body: Value) -> (u16, Value) {
        send_raw(&self.http, &self.messages_url(), &person.jwt, body).await
    }

    async fn read_state_for_channel(&self, person: &Person) -> Value {
        let response = self
            .http
            .get(self.read_state_url())
            .bearer_auth(&person.jwt)
            .send()
            .await
            .expect("GET read-state");
        assert_eq!(
            response.status().as_u16(),
            200,
            "GET read-state must be 200"
        );
        let payload: Value = response.json().await.expect("read-state json");
        let channel_id = self.f.channel.to_string();
        payload["read_states"]
            .as_array()
            .expect("read_states array")
            .iter()
            .find(|row| row["channel_id"].as_str() == Some(channel_id.as_str()))
            .cloned()
            .expect("channel present in read-state")
    }

    async fn message_count_and_max_seq(&self) -> (i64, i64) {
        let row = sqlx::query(
            "SELECT count(*)::bigint AS cnt, COALESCE(max(seq), 0)::bigint AS max_seq \
               FROM message WHERE channel_id = $1",
        )
        .bind(self.f.channel)
        .fetch_one(&self.su)
        .await
        .expect("message count and max seq");
        (row.get("cnt"), row.get("max_seq"))
    }

    async fn channel_seq_counters(&self) -> (i64, i64) {
        let row = sqlx::query(
            "SELECT last_seq, last_readable_seq FROM channel_seq WHERE channel_id = $1",
        )
        .bind(self.f.channel)
        .fetch_one(&self.su)
        .await
        .expect("channel_seq row");
        (row.get("last_seq"), row.get("last_readable_seq"))
    }

    async fn outbox_count_by_kind(&self, kind: &str) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*)::bigint FROM outbox \
              WHERE workspace_id = $1 AND partition_key = $2 AND kind::text = $3",
        )
        .bind(self.f.workspace)
        .bind(self.f.channel)
        .bind(kind)
        .fetch_one(&self.su)
        .await
        .expect("outbox count by kind")
    }

    async fn broadcast_count_by_event_type(&self, partition_key: Uuid, event_type: &str) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*)::bigint FROM outbox \
              WHERE workspace_id = $1 AND partition_key = $2 \
                AND kind = 'broadcast' AND payload->'data'->>'type' = $3",
        )
        .bind(self.f.workspace)
        .bind(partition_key)
        .bind(event_type)
        .fetch_one(&self.su)
        .await
        .expect("outbox count by event type")
    }

    async fn total_workspace_outbox(&self) -> i64 {
        sqlx::query_scalar("SELECT count(*)::bigint FROM outbox WHERE workspace_id = $1")
            .bind(self.f.workspace)
            .fetch_one(&self.su)
            .await
            .expect("total workspace outbox")
    }

    async fn attachment_link_audit_count(&self, attachment_id: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*)::bigint FROM audit_log \
              WHERE workspace_id = $1 \
                AND action = 'attachment.message_linked' \
                AND target_id = $2",
        )
        .bind(self.f.workspace)
        .bind(attachment_id)
        .fetch_one(&self.su)
        .await
        .expect("attachment link audit count")
    }

    async fn attachment_bound_message(&self, attachment_id: Uuid) -> (Option<Uuid>, Option<i64>) {
        let row = sqlx::query("SELECT message_id, message_seq FROM attachment WHERE id = $1")
            .bind(attachment_id)
            .fetch_one(&self.su)
            .await
            .expect("attachment row");
        (row.get("message_id"), row.get("message_seq"))
    }

    async fn inbox_item_count(&self, member_id: Uuid, message_id: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*)::bigint FROM inbox_item \
              WHERE workspace_id = $1 AND member_id = $2 AND message_id = $3",
        )
        .bind(self.f.workspace)
        .bind(member_id)
        .bind(message_id)
        .fetch_one(&self.su)
        .await
        .expect("inbox_item count")
    }

    async fn thread_rollup(&self, root_id: Uuid) -> (i32, Option<i64>, Vec<Uuid>) {
        let row = sqlx::query(
            "SELECT reply_count, last_reply_seq, participant_ids FROM thread WHERE root_id = $1",
        )
        .bind(root_id)
        .fetch_one(&self.su)
        .await
        .expect("thread rollup row");
        (
            row.get("reply_count"),
            row.get("last_reply_seq"),
            row.get("participant_ids"),
        )
    }
}

async fn send_raw(http: &reqwest::Client, url: &str, jwt: &str, body: Value) -> (u16, Value) {
    let response = http
        .post(url)
        .bearer_auth(jwt)
        .json(&body)
        .send()
        .await
        .expect("POST messages");
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    (
        status,
        serde_json::from_str(&text).unwrap_or(json!({ "raw": text })),
    )
}

// ---------------------------------------------------------------------------
// 1 — 1 send + 3 sequential retries with the same clientMsgId
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn sequential_retries_leave_seq_unread_outbox_mentions_and_attachments_unchanged() {
    let w = setup().await;
    let attachment_id =
        seed_completed_attachment(&w.su, w.f.workspace, w.f.channel, w.f.sender.id).await;
    let client_msg_id = Uuid::new_v4();
    let payload = json!({
        "clientMsgId": client_msg_id,
        "type": "text",
        "body": format!("@{} 확인 부탁해요", w.f.teammate.handle),
        "attachmentIds": [attachment_id],
    });

    let (status, first) = w.send(&w.f.sender, payload.clone()).await;
    assert_eq!(status, 201, "first send must answer 201: {first}");
    assert_eq!(first["seq"], json!(1), "first message gets seq 1: {first}");
    let first_id = Uuid::parse_str(first["id"].as_str().expect("id")).expect("uuid");

    // Three sequential retries with the exact same clientMsgId.
    for attempt in 1..=3 {
        let (retry_status, retry_body) = w.send(&w.f.sender, payload.clone()).await;
        assert_eq!(
            retry_status, 201,
            "retry #{attempt} must still answer 201: {retry_body}"
        );
        assert_eq!(
            retry_body, first,
            "retry #{attempt} must echo the original message verbatim"
        );
    }

    // Channel message count & seq.
    let (msg_count, max_seq) = w.message_count_and_max_seq().await;
    assert_eq!(msg_count, 1, "channel must hold exactly 1 message");
    assert_eq!(max_seq, 1, "original message seq must remain 1");

    // Channel seq counter moved once and equals MAX(message.seq).
    let (last_seq, last_readable_seq) = w.channel_seq_counters().await;
    assert_eq!(
        last_seq, max_seq,
        "channel_seq.last_seq must match MAX(message.seq) == 1 after 3 retries"
    );
    assert_eq!(
        last_readable_seq, 1,
        "channel_seq.last_readable_seq must stay 1"
    );

    // Other member's unread & mention counts via the real read-state API.
    let teammate_rs = w.read_state_for_channel(&w.f.teammate).await;
    assert_eq!(
        teammate_rs["unread_count"],
        json!(1),
        "other member unread_count must be 1, not inflated by retries: {teammate_rs}"
    );
    assert_eq!(
        teammate_rs["latest_seq"],
        json!(1),
        "latest_seq must stay 1: {teammate_rs}"
    );
    assert_eq!(
        teammate_rs["mention_count"],
        json!(1),
        "mention_count must stay 1: {teammate_rs}"
    );

    // Broadcast & push_candidate outbox rows emitted once.
    assert_eq!(
        w.outbox_count_by_kind("broadcast").await,
        1,
        "exactly 1 broadcast outbox row for the channel"
    );
    assert_eq!(
        w.broadcast_count_by_event_type(w.f.channel, "message.new")
            .await,
        1,
        "exactly 1 message.new broadcast"
    );
    assert_eq!(
        w.outbox_count_by_kind("push_candidate").await,
        1,
        "exactly 1 push_candidate outbox row"
    );
    assert_eq!(
        w.broadcast_count_by_event_type(w.f.teammate.id, "inbox_item.created")
            .await,
        1,
        "exactly 1 inbox_item.created broadcast for the mentioned teammate"
    );
    assert_eq!(
        w.total_workspace_outbox().await,
        3,
        "no stray outbox rows emitted on retries (message.new + push_candidate + inbox_item.created)"
    );

    // Mention record & inbox item recorded once.
    let mention_ids = first["props"]["mention_member_ids"]
        .as_array()
        .expect("mention_member_ids array");
    assert_eq!(mention_ids.len(), 1, "one mentioned member recorded");
    assert_eq!(
        w.inbox_item_count(w.f.teammate.id, first_id).await,
        1,
        "teammate receives exactly 1 mention inbox item"
    );

    // Attachment bound once to the original message and echoed on retries.
    assert_eq!(
        w.attachment_bound_message(attachment_id).await,
        (Some(first_id), Some(1)),
        "attachment must be linked to original message at seq 1"
    );
    assert_eq!(
        w.attachment_link_audit_count(attachment_id).await,
        1,
        "attachment binding must run once"
    );
    assert_eq!(
        first["attachments"].as_array().map(Vec::len),
        Some(1),
        "send response echoes the bound attachment"
    );

    // Positive control: a subsequent distinct message gets gapless seq 2.
    let (next_status, next_msg) = w
        .send(
            &w.f.sender,
            json!({
                "clientMsgId": Uuid::new_v4(),
                "type": "text",
                "body": "다음 글",
            }),
        )
        .await;
    assert_eq!(next_status, 201, "{next_msg}");
    assert_eq!(
        next_msg["seq"],
        json!(2),
        "next distinct message after retries must be gapless seq 2: {next_msg}"
    );
    assert_eq!(w.channel_seq_counters().await, (2, 2));
    assert_eq!(
        w.read_state_for_channel(&w.f.teammate).await["unread_count"],
        json!(2)
    );
}

// ---------------------------------------------------------------------------
// 2 — Concurrent requests with the same clientMsgId
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn concurrent_retries_with_same_key_produce_a_single_send_effect() {
    let w = setup().await;
    let attachment_id =
        seed_completed_attachment(&w.su, w.f.workspace, w.f.channel, w.f.sender.id).await;
    let client_msg_id = Uuid::new_v4();
    let payload = json!({
        "clientMsgId": client_msg_id,
        "type": "text",
        "body": format!("@{} 동시 재전송", w.f.teammate.handle),
        "attachmentIds": [attachment_id],
    });

    const CONCURRENCY: usize = 2;
    let barrier = Arc::new(Barrier::new(CONCURRENCY));
    let mut tasks = JoinSet::new();
    for _ in 0..CONCURRENCY {
        let http = w.http.clone();
        let url = w.messages_url();
        let jwt = w.f.sender.jwt.clone();
        let body = payload.clone();
        let barrier = Arc::clone(&barrier);
        tasks.spawn(async move {
            barrier.wait().await;
            send_raw(&http, &url, &jwt, body).await
        });
    }

    let mut responses = Vec::with_capacity(CONCURRENCY);
    while let Some(joined) = tasks.join_next().await {
        responses.push(joined.expect("concurrent send task join"));
    }

    let (first_status, first_body) = &responses[0];
    assert_eq!(*first_status, 201, "first concurrent reply must be 201");
    assert_eq!(first_body["seq"], json!(1), "{first_body}");
    let msg_id = Uuid::parse_str(first_body["id"].as_str().expect("id")).expect("uuid");

    for (idx, (status, body)) in responses.iter().enumerate() {
        assert_eq!(
            *status, 201,
            "concurrent response #{idx} must answer 201: {body}"
        );
        assert_eq!(
            body, first_body,
            "concurrent response #{idx} must match the stored message"
        );
    }

    // Exactly 1 message, seq 1, channel_seq.last_seq == 1.
    let (msg_count, max_seq) = w.message_count_and_max_seq().await;
    assert_eq!(msg_count, 1, "concurrent duplicate sends insert 1 message");
    assert_eq!(max_seq, 1);
    assert_eq!(
        w.channel_seq_counters().await,
        (1, 1),
        "concurrent duplicate sends advance channel_seq once"
    );

    // Unread count, mention count, outbox, inbox, attachment binding all once.
    let teammate_rs = w.read_state_for_channel(&w.f.teammate).await;
    assert_eq!(teammate_rs["unread_count"], json!(1), "{teammate_rs}");
    assert_eq!(teammate_rs["latest_seq"], json!(1), "{teammate_rs}");
    assert_eq!(teammate_rs["mention_count"], json!(1), "{teammate_rs}");
    assert_eq!(w.outbox_count_by_kind("broadcast").await, 1);
    assert_eq!(w.outbox_count_by_kind("push_candidate").await, 1);
    assert_eq!(
        w.broadcast_count_by_event_type(w.f.teammate.id, "inbox_item.created")
            .await,
        1
    );
    assert_eq!(w.total_workspace_outbox().await, 3);
    assert_eq!(w.inbox_item_count(w.f.teammate.id, msg_id).await, 1);
    assert_eq!(
        w.attachment_bound_message(attachment_id).await,
        (Some(msg_id), Some(1))
    );
    assert_eq!(w.attachment_link_audit_count(attachment_id).await, 1);

    // Follow-up distinct message gets gapless seq 2.
    let (next_status, next_msg) = w
        .send(
            &w.f.sender,
            json!({
                "clientMsgId": Uuid::new_v4(),
                "type": "text",
                "body": "동시 재전송 뒤 글",
            }),
        )
        .await;
    assert_eq!(next_status, 201, "{next_msg}");
    assert_eq!(next_msg["seq"], json!(2));
    assert_eq!(w.channel_seq_counters().await, (2, 2));
}

// ---------------------------------------------------------------------------
// 3 — Thread reply retries (sequential + concurrent)
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn thread_reply_retries_sequential_and_concurrent_keep_rollup_seq_and_unread_exact() {
    let w = setup().await;

    // Seed root message (seq 1).
    let (root_status, root) = w
        .send(
            &w.f.sender,
            json!({
                "clientMsgId": Uuid::new_v4(),
                "type": "text",
                "body": "스레드 첫 글",
            }),
        )
        .await;
    assert_eq!(root_status, 201, "{root}");
    assert_eq!(root["seq"], json!(1));
    let root_id = Uuid::parse_str(root["id"].as_str().expect("root id")).expect("uuid");

    // First thread reply with mention + attachment, sent once + 3 sequential retries.
    let reply1_attachment =
        seed_completed_attachment(&w.su, w.f.workspace, w.f.channel, w.f.sender.id).await;
    let reply1_key = Uuid::new_v4();
    let reply1_payload = json!({
        "clientMsgId": reply1_key,
        "rootId": root_id,
        "type": "text",
        "body": format!("@{} 스레드 답글 1", w.f.teammate.handle),
        "attachmentIds": [reply1_attachment],
    });

    let (status, first_reply) = w.send(&w.f.sender, reply1_payload.clone()).await;
    assert_eq!(status, 201, "{first_reply}");
    assert_eq!(first_reply["seq"], json!(2));
    assert_eq!(first_reply["rootId"], json!(root_id.to_string()));
    let reply1_id = Uuid::parse_str(first_reply["id"].as_str().expect("reply id")).expect("uuid");

    for attempt in 1..=3 {
        let (retry_status, retry_body) = w.send(&w.f.sender, reply1_payload.clone()).await;
        assert_eq!(
            retry_status, 201,
            "reply retry #{attempt} must answer 201: {retry_body}"
        );
        assert_eq!(
            retry_body, first_reply,
            "reply retry #{attempt} must return original reply"
        );
    }

    assert_eq!(w.message_count_and_max_seq().await, (2, 2));
    assert_eq!(
        w.channel_seq_counters().await,
        (2, 2),
        "channel_seq.last_seq must stay 2 after 3 reply retries"
    );
    let teammate_rs = w.read_state_for_channel(&w.f.teammate).await;
    assert_eq!(teammate_rs["unread_count"], json!(2), "{teammate_rs}");
    assert_eq!(teammate_rs["latest_seq"], json!(2), "{teammate_rs}");
    assert_eq!(teammate_rs["mention_count"], json!(1), "{teammate_rs}");
    assert_eq!(
        teammate_rs["followed_unread_reply_count"],
        json!(1),
        "{teammate_rs}"
    );

    // Thread rollup incremented once.
    let (reply_count, last_reply_seq, participants) = w.thread_rollup(root_id).await;
    assert_eq!(reply_count, 1, "thread reply_count must stay 1");
    assert_eq!(last_reply_seq, Some(2), "thread last_reply_seq must stay 2");
    assert_eq!(participants, vec![w.f.sender.id]);

    // Outbox counts: root (message.new + push_candidate = 2)
    // + reply1 (message.new + thread.updated + push_candidate + followed_unread.updated + inbox_item.created = 5).
    assert_eq!(
        w.broadcast_count_by_event_type(w.f.channel, "message.new")
            .await,
        2
    );
    assert_eq!(
        w.broadcast_count_by_event_type(w.f.channel, "thread.updated")
            .await,
        1
    );
    assert_eq!(
        w.broadcast_count_by_event_type(w.f.teammate.id, "followed_unread.updated")
            .await,
        1
    );
    assert_eq!(
        w.broadcast_count_by_event_type(w.f.teammate.id, "inbox_item.created")
            .await,
        1
    );
    assert_eq!(w.outbox_count_by_kind("push_candidate").await, 2);
    assert_eq!(w.total_workspace_outbox().await, 7);
    assert_eq!(
        w.attachment_bound_message(reply1_attachment).await,
        (Some(reply1_id), Some(2))
    );
    assert_eq!(w.attachment_link_audit_count(reply1_attachment).await, 1);
    assert_eq!(w.inbox_item_count(w.f.teammate.id, reply1_id).await, 1);

    // Second thread reply sent concurrently by 2 requests with the same clientMsgId.
    let reply2_attachment =
        seed_completed_attachment(&w.su, w.f.workspace, w.f.channel, w.f.sender.id).await;
    let reply2_key = Uuid::new_v4();
    let reply2_payload = json!({
        "clientMsgId": reply2_key,
        "rootId": root_id,
        "type": "text",
        "body": format!("@{} 스레드 동시 답글 2", w.f.teammate.handle),
        "attachmentIds": [reply2_attachment],
    });

    let barrier = Arc::new(Barrier::new(2));
    let mut tasks = JoinSet::new();
    for _ in 0..2 {
        let http = w.http.clone();
        let url = w.messages_url();
        let jwt = w.f.sender.jwt.clone();
        let body = reply2_payload.clone();
        let barrier = Arc::clone(&barrier);
        tasks.spawn(async move {
            barrier.wait().await;
            send_raw(&http, &url, &jwt, body).await
        });
    }
    let mut concurrent_replies = Vec::with_capacity(2);
    while let Some(joined) = tasks.join_next().await {
        concurrent_replies.push(joined.expect("concurrent reply task join"));
    }

    let (r2_status, r2_first) = &concurrent_replies[0];
    assert_eq!(*r2_status, 201, "{r2_first}");
    assert_eq!(r2_first["seq"], json!(3), "{r2_first}");
    assert_eq!(concurrent_replies[1].0, 201);
    assert_eq!(&concurrent_replies[1].1, r2_first);
    let reply2_id = Uuid::parse_str(r2_first["id"].as_str().expect("reply2 id")).expect("uuid");

    assert_eq!(w.message_count_and_max_seq().await, (3, 3));
    assert_eq!(w.channel_seq_counters().await, (3, 3));

    let teammate_rs2 = w.read_state_for_channel(&w.f.teammate).await;
    assert_eq!(teammate_rs2["unread_count"], json!(3), "{teammate_rs2}");
    assert_eq!(teammate_rs2["latest_seq"], json!(3), "{teammate_rs2}");
    assert_eq!(teammate_rs2["mention_count"], json!(2), "{teammate_rs2}");
    assert_eq!(
        teammate_rs2["followed_unread_reply_count"],
        json!(2),
        "{teammate_rs2}"
    );

    let (reply_count2, last_reply_seq2, _) = w.thread_rollup(root_id).await;
    assert_eq!(reply_count2, 2);
    assert_eq!(last_reply_seq2, Some(3));
    assert_eq!(
        w.broadcast_count_by_event_type(w.f.channel, "message.new")
            .await,
        3
    );
    assert_eq!(
        w.broadcast_count_by_event_type(w.f.channel, "thread.updated")
            .await,
        2
    );
    assert_eq!(
        w.broadcast_count_by_event_type(w.f.teammate.id, "followed_unread.updated")
            .await,
        2
    );
    assert_eq!(
        w.broadcast_count_by_event_type(w.f.teammate.id, "inbox_item.created")
            .await,
        2
    );
    assert_eq!(w.outbox_count_by_kind("push_candidate").await, 3);
    assert_eq!(w.total_workspace_outbox().await, 12);
    assert_eq!(
        w.attachment_bound_message(reply2_attachment).await,
        (Some(reply2_id), Some(3))
    );
    assert_eq!(w.attachment_link_audit_count(reply2_attachment).await, 1);
    assert_eq!(w.inbox_item_count(w.f.teammate.id, reply2_id).await, 1);
}
