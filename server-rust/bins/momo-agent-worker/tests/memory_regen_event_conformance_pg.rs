//! #7369 / ADR-0196 D6-5 · D10 — event-driven digest regeneration on message delete/edit.
//!
//! `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test memory_regen_event_conformance_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `delete_and_edit_events_regenerate_without_waiting_for_poll_interval` | drop `notify_memory_digest_regen_in_tx` in `interaction.rs` or listener/drain in `run_summary_loop` |
//! | `burst_of_twenty_deletes_collapses_into_at_most_one_call_per_digest` | bypass `regen_min_interval_seconds` or burst coalescing on the event path |
//! | `daily_token_cap_leaves_reservation_with_zero_calls_and_one_audit_row` | skip `reserve_tokens` or `record_cap_reached` on the event path |
//! | `forgotten_messages_and_pre_reset_messages_stay_excluded_on_event_regen` | drop `reset_floor_seq` or `suppressed_messages` filtering when regenerating from an event |
//! | `failed_event_regen_keeps_digest_hidden_and_next_sweep_retries` | clear `stale` on failure or apply `memo_failed` backoff that blocks the next sweep |
//! | `an_event_regen_without_a_word_lets_the_channel_rest` | no `memo_failed` after a silent answer, or no `memo_allows` before an event |
//! | `disabled_paused_and_excluded_channels_schedule_zero_regens` | drop `mem_channel_eligible` gate before scheduling an event regen |
//! | `turning_off_regen_event_switch_restores_poll_only_behavior` | ignore `MEMORY_REGEN_EVENT_ENABLED=false` in `run_summary_loop` / `regenerate_channel_stale` |

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use momo_agent::memory as mem;
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, ProviderEndpoint, ProviderError,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{
    bind_mem_reader_guc, delete_message_in_tx, edit_message_in_tx, list_digests_in_tx,
    send_message_in_tx, DigestListFilter, EditedFrameRefs, MemDigest, NewMessage,
};
use momo_settings::{
    redacted_endpoint_label, seal_bearer, upsert_default_ai, upsert_link, DefaultAiRole,
};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
};
use tokio::sync::watch;
use uuid::Uuid;

const MASTER_KEY: &str = "conformance-7369-master";
const HEAD_URL: &str = "https://team-gw-7369.example/v1";
const HEAD_BEARER: &str = "sk-head-7369-a1b2c3";
const SUMMARY_MODEL: &str = "sum-model-7369";

async fn reset_instance(su: &PgPool) {
    sqlx::query("UPDATE channel SET archived_at = now() WHERE archived_at IS NULL")
        .execute(su)
        .await
        .expect("archive foreign channels");
    for table in [
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("empty instance table");
    }
}

struct Fx {
    ws: Uuid,
    human: Uuid,
    human_b: Uuid,
    channel: Uuid,
}

async fn new_member(su: &PgPool, ws: Uuid, kind: &str, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, $3::member_kind, 'active', $4, $5)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(name)
    .bind(id.to_string())
    .execute(su)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("workspace_membership");
    id
}

async fn new_channel(su: &PgPool, ws: Uuid, kind: &str, members: &[Uuid]) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key) \
         VALUES ($1, $2, $3::channel_kind, $4, $5)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind((kind != "dm").then(|| format!("c7369-{}", &id.simple().to_string()[..8])))
    .bind((kind == "dm").then(|| id.to_string()))
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    for member in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws)
        .bind(id)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
    }
    id
}

async fn seed(su: &PgPool) -> Fx {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(ws.to_string())
        .execute(su)
        .await
        .expect("workspace");
    let human = new_member(su, ws, "human", "작성자").await;
    let human_b = new_member(su, ws, "human", "독자").await;
    let channel = new_channel(su, ws, "public", &[human, human_b]).await;
    Fx {
        ws,
        human,
        human_b,
        channel,
    }
}

async fn configure_summary_row(su: &PgPool, owner: Uuid) {
    let mut conn = su.acquire().await.unwrap();
    let head = seal_bearer(HEAD_BEARER, MASTER_KEY).unwrap();
    upsert_link(&mut conn, HEAD_URL, &head, "external-hermes", owner)
        .await
        .expect("head link");
    upsert_default_ai(
        &mut conn,
        DefaultAiRole::Summary,
        0,
        &redacted_endpoint_label(HEAD_URL),
        Some(SUMMARY_MODEL),
        owner,
    )
    .await
    .expect("summary row");
}

async fn post_in(pool: &PgPool, ws: Uuid, channel: Uuid, author: Uuid, body: &str) -> (Uuid, i64) {
    let body = body.to_string();
    with_tenant_tx(pool, ws, move |conn| {
        Box::pin(async move {
            let sent =
                send_message_in_tx(conn, ws, NewMessage::text(channel, author, body)).await?;
            Ok((sent.message.id, sent.message.seq))
        })
    })
    .await
    .expect("send")
}

async fn delete_as_app(app: &PgPool, ws: Uuid, message_id: Uuid, author: Uuid) {
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            delete_message_in_tx(conn, ws, message_id, author)
                .await?
                .expect("delete accepted");
            Ok(())
        })
    })
    .await
    .expect("delete tx");
}

async fn edit_as_app(app: &PgPool, ws: Uuid, message_id: Uuid, author: Uuid, body: &str) {
    let body = body.to_string();
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            edit_message_in_tx(
                conn,
                ws,
                message_id,
                author,
                &body,
                EditedFrameRefs::IncludeIfEnabled(true),
            )
            .await?
            .expect("edit accepted");
            Ok(())
        })
    })
    .await
    .expect("edit tx");
}

async fn visible_digests(app: &PgPool, ws: Uuid, channel: Uuid, viewer: Uuid) -> Vec<MemDigest> {
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            bind_mem_reader_guc(conn, viewer).await?;
            list_digests_in_tx(
                conn,
                &DigestListFilter {
                    channel_id: channel,
                    thread_root_id: None,
                    level: None,
                    after_seq: 0,
                    before: None,
                    limit: 20,
                },
            )
            .await
        })
    })
    .await
    .expect("list digests")
}

async fn evidence_of(su: &PgPool, digest: Uuid) -> Vec<Uuid> {
    let mut ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT message_id FROM mem_evidence WHERE digest_id = $1")
            .bind(digest)
            .fetch_all(su)
            .await
            .expect("evidence");
    ids.sort();
    ids
}

async fn digest_stale(su: &PgPool, digest: Uuid) -> bool {
    sqlx::query_scalar("SELECT stale FROM mem_digest WHERE id = $1")
        .bind(digest)
        .fetch_one(su)
        .await
        .expect("stale")
}

async fn tokens_used_today(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT COALESCE(sum(tokens), 0)::bigint FROM mem_usage \
          WHERE workspace_id = $1 AND day = (now() AT TIME ZONE 'UTC')::date",
    )
    .bind(ws)
    .fetch_one(su)
    .await
    .expect("usage")
}

async fn audit_count(su: &PgPool, ws: Uuid, action: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2")
        .bind(ws)
        .bind(action)
        .fetch_one(su)
        .await
        .expect("audit")
}

fn long_poll_config() -> WorkerConfig {
    let mut config = WorkerConfig::for_target(database_url());
    config.provider_link_master_key = Some(MASTER_KEY.to_string());
    config.utc_offset_minutes = 0;
    // Deliberately long poll interval: tests must pass without waiting for a periodic sweep.
    config.memory.poll_interval = Duration::from_secs(3_600);
    config.memory.window_min_messages = 3;
    config.memory.window_idle_min_messages = 1_000;
    config.memory.thread_min_replies = 3;
    config.memory.thread_idle_min_replies = 1_000;
    config.memory.regen_min_interval_seconds = 0;
    config.memory.regen_event_enabled = true;
    config.memory.regen_event_debounce = Duration::from_millis(60);
    config.memory.regen_event_max_wait = Duration::from_millis(250);
    config
}

struct Recorder {
    calls: Mutex<Vec<(String, String)>>,
    fail: AtomicBool,
    /// It answers, and says nothing.
    mute: AtomicBool,
}

impl Recorder {
    fn new() -> Arc<Recorder> {
        Arc::new(Recorder {
            calls: Mutex::new(Vec::new()),
            fail: AtomicBool::new(false),
            mute: AtomicBool::new(false),
        })
    }
    fn count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
    fn prompt(&self, index: usize) -> String {
        self.calls.lock().unwrap()[index].1.clone()
    }
}

#[async_trait]
impl ChatProvider for Recorder {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let user = request
            .messages
            .iter()
            .filter(|m| m.role == "user")
            .map(|m| m.content.clone())
            .collect::<Vec<_>>()
            .join("\n");
        let n = {
            let mut calls = self.calls.lock().unwrap();
            calls.push((request.model.clone(), user));
            calls.len()
        };
        if self.fail.load(Ordering::SeqCst) {
            return Err(ProviderError::Unreachable("mock outage".into()));
        }
        let text = match self.mute.load(Ordering::SeqCst) {
            true => String::new(),
            false => format!("- 재생성 요약 #{n}"),
        };
        Ok(ChatCompletion {
            text,
            usage: Some(ChatUsage {
                prompt_tokens: 100,
                completion_tokens: 50,
                cached_tokens: 0,
                reasoning_tokens: 0,
            }),
            ..Default::default()
        })
    }
}

async fn worker_with(provider: &Arc<Recorder>, config: WorkerConfig) -> Arc<AgentWorker> {
    Arc::new(AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        config,
    ))
}

async fn start_loop_and_settle_initial_sweep(
    worker: &Arc<AgentWorker>,
    expect_listener: bool,
) -> (watch::Sender<bool>, tokio::task::JoinHandle<()>) {
    let (stop_tx, stop_rx) = watch::channel(false);
    let w = Arc::clone(worker);
    let handle = tokio::spawn(async move {
        w.run_summary_loop(stop_rx).await;
    });
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_sweeps_at_least(1),
    )
    .await
    .expect("initial sweep completes");
    if expect_listener {
        tokio::time::timeout(
            Duration::from_secs(5),
            worker.summary_state().wait_regen_listener_ready(),
        )
        .await
        .expect("regen listener registers");
    }
    (stop_tx, handle)
}

async fn stop_loop(stop_tx: watch::Sender<bool>, handle: tokio::task::JoinHandle<()>) {
    let _ = stop_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(5), handle).await;
}

fn sorted(mut ids: Vec<Uuid>) -> Vec<Uuid> {
    ids.sort();
    ids
}

// ---------------------------------------------------------------------------
// Acceptance 1: delete & edit trigger immediate regeneration without poll wait
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn delete_and_edit_events_regenerate_without_waiting_for_poll_interval() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let fx = seed(&su).await;
    configure_summary_row(&su, fx.human).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;

    let mut ids = Vec::new();
    for body in ["원문 하나", "원문 둘", "원문 셋", "원문 넷"] {
        ids.push(post_in(&wp, fx.ws, fx.channel, fx.human, body).await);
    }

    let provider = Recorder::new();
    let worker = worker_with(&provider, long_poll_config()).await;
    assert_eq!(worker.summary_sweep().await.windows, 1);
    let initial = visible_digests(&app, fx.ws, fx.channel, fx.human_b).await;
    assert_eq!(initial.len(), 1);
    let digest_id = initial[0].id;
    let initial_body = initial[0].body.clone();

    // Start the real summary loop with a 1-hour poll interval.
    let (stop_tx, handle) = start_loop_and_settle_initial_sweep(&worker, true).await;
    assert_eq!(worker.summary_state().sweeps_completed(), 1);

    // 1) Delete event -> immediate regeneration without waiting for the 1h poll tick.
    let calls_before_del = provider.count();
    delete_as_app(&app, fx.ws, ids[1].0, fx.human).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(1),
    )
    .await
    .expect("delete event drained immediately");
    assert_eq!(
        worker.summary_state().sweeps_completed(),
        1,
        "must not have waited for another periodic sweep"
    );
    assert!(!digest_stale(&su, digest_id).await);
    let after_del = visible_digests(&app, fx.ws, fx.channel, fx.human_b).await;
    assert_eq!(after_del.len(), 1);
    assert_eq!(after_del[0].id, digest_id);
    assert_ne!(after_del[0].body, initial_body);
    assert_eq!(after_del[0].source_count, 3);
    let del_prompt = provider.prompt(calls_before_del);
    assert!(!del_prompt.contains("원문 둘"), "{del_prompt}");
    assert!(del_prompt.contains("원문 하나") && del_prompt.contains("원문 셋"));
    assert_eq!(
        evidence_of(&su, digest_id).await,
        sorted(vec![ids[0].0, ids[2].0, ids[3].0])
    );

    // 2) Edit event -> immediate regeneration without waiting for the 1h poll tick.
    let calls_before_edit = provider.count();
    let body_after_del = after_del[0].body.clone();
    edit_as_app(&app, fx.ws, ids[2].0, fx.human, "원문 셋 고침").await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(2),
    )
    .await
    .expect("edit event drained immediately");
    assert_eq!(worker.summary_state().sweeps_completed(), 1);
    assert!(!digest_stale(&su, digest_id).await);
    let after_edit = visible_digests(&app, fx.ws, fx.channel, fx.human_b).await;
    assert_eq!(after_edit.len(), 1);
    assert_ne!(after_edit[0].body, body_after_del);
    let edit_prompt = provider.prompt(calls_before_edit);
    assert!(edit_prompt.contains("원문 셋 고침"), "{edit_prompt}");
    assert!(
        !edit_prompt.contains("원문 셋\n") && !edit_prompt.contains("원문 셋</대화>"),
        "old text must not survive: {edit_prompt}"
    );

    stop_loop(stop_tx, handle).await;
    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// Acceptance 2: burst of 20 deletes collapses to <= digest count calls
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn burst_of_twenty_deletes_collapses_into_at_most_one_call_per_digest() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let fx = seed(&su).await;
    configure_summary_row(&su, fx.human).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;

    let mut ids = Vec::new();
    for i in 0..24 {
        ids.push(
            post_in(
                &wp,
                fx.ws,
                fx.channel,
                fx.human,
                &format!("버스트 글 #{i:02}"),
            )
            .await,
        );
    }

    let mut config = long_poll_config();
    config.memory.window_max_messages = 40;
    config.memory.regen_min_interval_seconds = 3_600;
    config.memory.regen_event_debounce = Duration::from_millis(200);
    config.memory.regen_event_max_wait = Duration::from_secs(2);

    let provider = Recorder::new();
    let worker = worker_with(&provider, config).await;
    assert_eq!(worker.summary_sweep().await.windows, 1);
    let digest_id: Uuid = sqlx::query_scalar("SELECT id FROM mem_digest WHERE channel_id = $1")
        .bind(fx.channel)
        .fetch_one(&su)
        .await
        .unwrap();
    // Age the initial digest past `regen_min_interval_seconds` so the first regen is eligible now.
    sqlx::query("UPDATE mem_digest SET created_at = now() - interval '2 hours' WHERE id = $1")
        .bind(digest_id)
        .execute(&su)
        .await
        .unwrap();

    let (stop_tx, handle) = start_loop_and_settle_initial_sweep(&worker, true).await;
    let calls_before = provider.count();

    // Delete 20 messages back-to-back in the same digest.
    for (msg_id, _) in &ids[..20] {
        delete_as_app(&app, fx.ws, *msg_id, fx.human).await;
    }
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(1),
    )
    .await
    .expect("burst drained");
    // Give any late notifications a brief moment to settle, then assert <= 1 call total.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        provider.count() - calls_before <= 1,
        "20 deletes on 1 digest must trigger at most 1 model call, got {}",
        provider.count() - calls_before
    );
    assert_eq!(provider.count() - calls_before, 1);
    assert!(!digest_stale(&su, digest_id).await);
    let surviving = evidence_of(&su, digest_id).await;
    assert_eq!(
        surviving,
        sorted(ids[20..].iter().map(|(id, _)| *id).collect()),
        "all 20 deleted messages are absent from the regenerated evidence"
    );

    // A 21st delete right away falls inside `regen_min_interval_seconds`: 0 additional calls.
    let drained_before = worker.summary_state().events_drained();
    delete_as_app(&app, fx.ws, ids[20].0, fx.human).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker
            .summary_state()
            .wait_events_drained_at_least(drained_before + 1),
    )
    .await
    .expect("21st delete event processed");
    assert_eq!(
        provider.count() - calls_before,
        1,
        "within regen_min_interval_seconds, further deletes spend 0 extra model calls"
    );
    assert!(digest_stale(&su, digest_id).await);
    assert_eq!(worker.summary_state().sweeps_completed(), 1);

    stop_loop(stop_tx, handle).await;
    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// Acceptance 3: daily token cap leaves reservation, 0 calls, 1 audit row
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn daily_token_cap_leaves_reservation_with_zero_calls_and_one_audit_row() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let fx = seed(&su).await;
    configure_summary_row(&su, fx.human).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;

    let mut ids = Vec::new();
    for body in ["상한 하나", "상한 둘", "상한 셋", "상한 넷"] {
        ids.push(post_in(&wp, fx.ws, fx.channel, fx.human, body).await);
    }

    let provider = Recorder::new();
    let worker = worker_with(&provider, long_poll_config()).await;
    assert_eq!(worker.summary_sweep().await.windows, 1);
    let digest_id: Uuid = sqlx::query_scalar("SELECT id FROM mem_digest WHERE channel_id = $1")
        .bind(fx.channel)
        .fetch_one(&su)
        .await
        .unwrap();

    // Set a workspace cap below one summary call's estimate.
    sqlx::query(
        "INSERT INTO mem_settings (workspace_id, scope, daily_token_cap) VALUES ($1, 'workspace', 10)",
    )
    .bind(fx.ws)
    .execute(&su)
    .await
    .unwrap();

    let (stop_tx, handle) = start_loop_and_settle_initial_sweep(&worker, true).await;
    let calls_before = provider.count();
    let tokens_before = tokens_used_today(&su, fx.ws).await;

    delete_as_app(&app, fx.ws, ids[1].0, fx.human).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(1),
    )
    .await
    .expect("cap-blocked event processed");

    let last = worker.summary_state().last_event_stats();
    assert_eq!(last.scheduled, 1, "regen reservation recorded: {last:?}");
    assert_eq!(last.cap_reached, 1, "{last:?}");
    assert_eq!(last.llm_calls, 0, "{last:?}");
    assert_eq!(provider.count(), calls_before, "0 model calls past cap");
    assert_eq!(tokens_used_today(&su, fx.ws).await, tokens_before);
    assert_eq!(
        audit_count(&su, fx.ws, mem::AUDIT_SUMMARY_TOKEN_CAP).await,
        1,
        "exactly one token-cap audit row"
    );
    assert!(
        digest_stale(&su, digest_id).await,
        "digest remains queued (stale = true) for when budget opens"
    );
    assert_eq!(worker.summary_state().sweeps_completed(), 1);

    stop_loop(stop_tx, handle).await;
    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// Acceptance 4: forgotten messages & pre-reset messages stay excluded (control)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn forgotten_messages_and_pre_reset_messages_stay_excluded_on_event_regen() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let fx = seed(&su).await;
    configure_summary_row(&su, fx.human).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;

    // Part A: forgotten message (in mem_suppress_msg) excluded from input & evidence on event regen.
    let mut ids_a = Vec::new();
    for body in [
        "잊을비밀Alpha",
        "지울글Beta",
        "남길사실Gamma",
        "남길사실Delta",
    ] {
        ids_a.push(post_in(&wp, fx.ws, fx.channel, fx.human, body).await);
    }

    // Part B: pre-reset messages (seq <= reset_floor_seq) excluded on event regen.
    let ch_reset = new_channel(&su, fx.ws, "public", &[fx.human, fx.human_b]).await;
    let mut ids_b = Vec::new();
    for body in [
        "초기화전하나",
        "초기화전둘",
        "초기화후셋",
        "초기화후넷삭제대상",
        "초기화후다섯",
    ] {
        ids_b.push(post_in(&wp, fx.ws, ch_reset, fx.human, body).await);
    }

    let provider = Recorder::new();
    let worker = worker_with(&provider, long_poll_config()).await;
    assert_eq!(worker.summary_sweep().await.windows, 2);

    let digest_a: Uuid = sqlx::query_scalar("SELECT id FROM mem_digest WHERE channel_id = $1")
        .bind(fx.channel)
        .fetch_one(&su)
        .await
        .unwrap();
    let digest_b: Uuid = sqlx::query_scalar("SELECT id FROM mem_digest WHERE channel_id = $1")
        .bind(ch_reset)
        .fetch_one(&su)
        .await
        .unwrap();

    // Mark Alpha as forgotten evidence (`mem_suppress_msg`) and set reset floor at seq of `ids_b[1]`.
    sqlx::query(
        "INSERT INTO mem_suppress_msg (workspace_id, channel_id, message_id) VALUES ($1, $2, $3)",
    )
    .bind(fx.ws)
    .bind(fx.channel)
    .bind(ids_a[0].0)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("UPDATE mem_cursor SET reset_floor_seq = $2 WHERE channel_id = $1")
        .bind(ch_reset)
        .bind(ids_b[1].1)
        .execute(&su)
        .await
        .unwrap();

    let (stop_tx, handle) = start_loop_and_settle_initial_sweep(&worker, true).await;

    // Trigger event regen on channel A by deleting Beta.
    let call_a = provider.count();
    delete_as_app(&app, fx.ws, ids_a[1].0, fx.human).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(1),
    )
    .await
    .expect("channel A event regen");
    assert!(!digest_stale(&su, digest_a).await);
    let prompt_a = provider.prompt(call_a);
    assert!(
        !prompt_a.contains("잊을비밀Alpha"),
        "forgotten message must stay out of prompt: {prompt_a}"
    );
    assert!(
        !prompt_a.contains("지울글Beta"),
        "deleted message must stay out of prompt: {prompt_a}"
    );
    assert!(
        prompt_a.contains("남길사실Gamma") && prompt_a.contains("남길사실Delta"),
        "positive control: surviving messages remain in prompt: {prompt_a}"
    );
    assert_eq!(
        evidence_of(&su, digest_a).await,
        sorted(vec![ids_a[2].0, ids_a[3].0])
    );

    // Trigger event regen on channel B by deleting `ids_b[3]`.
    let call_b = provider.count();
    delete_as_app(&app, fx.ws, ids_b[3].0, fx.human).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(2),
    )
    .await
    .expect("channel B event regen");
    assert!(!digest_stale(&su, digest_b).await);
    let prompt_b = provider.prompt(call_b);
    assert!(
        !prompt_b.contains("초기화전하나") && !prompt_b.contains("초기화전둘"),
        "pre-reset messages must stay out of prompt: {prompt_b}"
    );
    assert!(
        prompt_b.contains("초기화후셋") && prompt_b.contains("초기화후다섯"),
        "positive control: post-reset surviving messages remain in prompt: {prompt_b}"
    );
    assert_eq!(
        evidence_of(&su, digest_b).await,
        sorted(vec![ids_b[2].0, ids_b[4].0])
    );
    assert_eq!(worker.summary_state().sweeps_completed(), 1);

    stop_loop(stop_tx, handle).await;
    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// Acceptance 5: failed regen stays hidden and next sweep retries
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn failed_event_regen_keeps_digest_hidden_and_next_sweep_retries() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let fx = seed(&su).await;
    configure_summary_row(&su, fx.human).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;

    let mut ids = Vec::new();
    for body in ["장애 하나", "장애 둘", "장애 셋", "장애 넷"] {
        ids.push(post_in(&wp, fx.ws, fx.channel, fx.human, body).await);
    }

    let provider = Recorder::new();
    let worker = worker_with(&provider, long_poll_config()).await;
    assert_eq!(worker.summary_sweep().await.windows, 1);
    let digest_id: Uuid = sqlx::query_scalar("SELECT id FROM mem_digest WHERE channel_id = $1")
        .bind(fx.channel)
        .fetch_one(&su)
        .await
        .unwrap();

    let (stop_tx, handle) = start_loop_and_settle_initial_sweep(&worker, true).await;
    let tokens_before_fail = tokens_used_today(&su, fx.ws).await;
    provider.fail.store(true, Ordering::SeqCst);

    delete_as_app(&app, fx.ws, ids[1].0, fx.human).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(1),
    )
    .await
    .expect("failing regen event completed");

    let last = worker.summary_state().last_event_stats();
    assert_eq!(last.regenerated, 0, "{last:?}");
    assert!(last.failures >= 1, "{last:?}");
    assert!(
        digest_stale(&su, digest_id).await,
        "failed regen must leave digest stale"
    );
    assert!(
        visible_digests(&app, fx.ws, fx.channel, fx.human_b)
            .await
            .is_empty(),
        "failed regen must keep digest hidden from readers"
    );
    assert_eq!(
        tokens_used_today(&su, fx.ws).await,
        tokens_before_fail,
        "failed call refunds its token reservation"
    );

    stop_loop(stop_tx, handle).await;

    // Model recovers: the very next sweep retries *without* calling `forget_channels()`.
    provider.fail.store(false, Ordering::SeqCst);
    let sweep = worker.summary_sweep().await;
    assert_eq!(
        sweep.regenerated, 1,
        "next sweep must retry the stale digest without being blocked by event backoff: {sweep:?}"
    );
    assert!(!digest_stale(&su, digest_id).await);
    let visible = visible_digests(&app, fx.ws, fx.channel, fx.human_b).await;
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0].source_count, 3);

    reset_instance(&su).await;
}

/// #8097: a model that would not go on, or thought up to its limit, was paid for that. The channel rests for hours, as it
/// does after a sweep, whatever is deleted meanwhile; the old digest stays hidden.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_event_regen_without_a_word_lets_the_channel_rest() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let fx = seed(&su).await;
    configure_summary_row(&su, fx.human).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;

    let mut ids = Vec::new();
    for body in ["장애 하나", "장애 둘", "장애 셋", "장애 넷", "장애 다섯"] {
        ids.push(post_in(&wp, fx.ws, fx.channel, fx.human, body).await);
    }
    let provider = Recorder::new();
    let worker = worker_with(&provider, long_poll_config()).await;
    assert_eq!(worker.summary_sweep().await.windows, 1);
    let digest_id: Uuid = sqlx::query_scalar("SELECT id FROM mem_digest WHERE channel_id = $1")
        .bind(fx.channel)
        .fetch_one(&su)
        .await
        .unwrap();
    let asked = provider.count();

    provider.mute.store(true, Ordering::SeqCst);
    for (deleted, calls) in [(1, 1), (2, 0)] {
        delete_as_app(&app, fx.ws, ids[deleted].0, fx.human).await;
        let event = worker.regenerate_channel_stale(fx.ws, fx.channel).await;
        assert_eq!(
            (event.llm_calls, event.regenerated),
            (calls, 0),
            "{event:?}"
        );
    }
    worker.summary_sweep().await;
    assert_eq!(provider.count(), asked + 1, "asked once in all");
    let rests = worker.summary_state().rests_until(fx.channel);
    let rests = rests.expect("it rests").duration_since(Instant::now());
    assert!(rests.as_secs() > 5 * 3600, "{rests:?}");
    assert!(digest_stale(&su, digest_id).await);
    assert!(
        visible_digests(&app, fx.ws, fx.channel, fx.human_b)
            .await
            .is_empty(),
        "what was deleted is not read in the old one"
    );
    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// Acceptance 6: disabled / paused / excluded channels schedule 0 regens
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn disabled_paused_and_excluded_channels_schedule_zero_regens() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let fx = seed(&su).await;
    configure_summary_row(&su, fx.human).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;

    let mut ids = Vec::new();
    for i in 0..8 {
        ids.push(
            post_in(
                &wp,
                fx.ws,
                fx.channel,
                fx.human,
                &format!("스위치 테스트 {i}"),
            )
            .await,
        );
    }

    let provider = Recorder::new();
    let worker = worker_with(&provider, long_poll_config()).await;
    assert_eq!(worker.summary_sweep().await.windows, 1);
    let digest_id: Uuid = sqlx::query_scalar("SELECT id FROM mem_digest WHERE channel_id = $1")
        .bind(fx.channel)
        .fetch_one(&su)
        .await
        .unwrap();

    let (stop_tx, handle) = start_loop_and_settle_initial_sweep(&worker, true).await;
    let calls_baseline = provider.count();

    // 1) Channel excluded.
    sqlx::query(
        "INSERT INTO mem_settings (workspace_id, scope, channel_id, excluded) VALUES ($1, 'channel', $2, true)",
    )
    .bind(fx.ws)
    .bind(fx.channel)
    .execute(&su)
    .await
    .unwrap();
    delete_as_app(&app, fx.ws, ids[0].0, fx.human).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(1),
    )
    .await
    .expect("excluded channel event processed");
    let st = worker.summary_state().last_event_stats();
    assert_eq!(
        (st.scheduled, st.ineligible, st.llm_calls),
        (0, 1, 0),
        "{st:?}"
    );
    assert!(
        digest_stale(&su, digest_id).await,
        "deleted message still hides digest"
    );

    // 2) Channel paused.
    sqlx::query("UPDATE mem_settings SET excluded = false, paused = true WHERE channel_id = $1")
        .bind(fx.channel)
        .execute(&su)
        .await
        .unwrap();
    delete_as_app(&app, fx.ws, ids[1].0, fx.human).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(2),
    )
    .await
    .expect("paused channel event processed");
    let st = worker.summary_state().last_event_stats();
    assert_eq!(
        (st.scheduled, st.ineligible, st.llm_calls),
        (0, 1, 0),
        "{st:?}"
    );

    // 3) Workspace paused.
    sqlx::query("DELETE FROM mem_settings WHERE channel_id = $1")
        .bind(fx.channel)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO mem_settings (workspace_id, scope, paused) VALUES ($1, 'workspace', true)",
    )
    .bind(fx.ws)
    .execute(&su)
    .await
    .unwrap();
    delete_as_app(&app, fx.ws, ids[2].0, fx.human).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(3),
    )
    .await
    .expect("paused workspace event processed");
    let st = worker.summary_state().last_event_stats();
    assert_eq!(
        (st.scheduled, st.ineligible, st.llm_calls),
        (0, 1, 0),
        "{st:?}"
    );

    // 4) Workspace memory disabled.
    sqlx::query("UPDATE mem_settings SET paused = false, enabled = false WHERE workspace_id = $1 AND scope = 'workspace'")
        .bind(fx.ws)
        .execute(&su)
        .await
        .unwrap();
    delete_as_app(&app, fx.ws, ids[3].0, fx.human).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(4),
    )
    .await
    .expect("disabled workspace event processed");
    let st = worker.summary_state().last_event_stats();
    assert_eq!(
        (st.scheduled, st.ineligible, st.llm_calls),
        (0, 1, 0),
        "{st:?}"
    );
    assert_eq!(
        provider.count(),
        calls_baseline,
        "zero model calls across all 4 gated states"
    );

    // Positive control: re-enable memory -> next delete schedules and regenerates immediately.
    sqlx::query("DELETE FROM mem_settings WHERE workspace_id = $1")
        .bind(fx.ws)
        .execute(&su)
        .await
        .unwrap();
    delete_as_app(&app, fx.ws, ids[4].0, fx.human).await;
    tokio::time::timeout(
        Duration::from_secs(5),
        worker.summary_state().wait_events_drained_at_least(5),
    )
    .await
    .expect("re-enabled event regen");
    let st = worker.summary_state().last_event_stats();
    assert_eq!(
        (st.scheduled, st.regenerated, st.ineligible),
        (1, 1, 0),
        "{st:?}"
    );
    assert!(!digest_stale(&su, digest_id).await);
    assert_eq!(provider.count(), calls_baseline + 1);

    stop_loop(stop_tx, handle).await;
    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// Acceptance 7: kill switch restores poll-only behavior
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn turning_off_regen_event_switch_restores_poll_only_behavior() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let fx = seed(&su).await;
    configure_summary_row(&su, fx.human).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;

    let mut ids = Vec::new();
    for body in ["스위치끔 하나", "스위치끔 둘", "스위치끔 셋", "스위치끔 넷"]
    {
        ids.push(post_in(&wp, fx.ws, fx.channel, fx.human, body).await);
    }

    let mut config = long_poll_config();
    config.memory.regen_event_enabled = false;
    let provider = Recorder::new();
    let worker = worker_with(&provider, config).await;
    assert_eq!(worker.summary_sweep().await.windows, 1);
    let digest_id: Uuid = sqlx::query_scalar("SELECT id FROM mem_digest WHERE channel_id = $1")
        .bind(fx.channel)
        .fetch_one(&su)
        .await
        .unwrap();

    let (stop_tx, handle) = start_loop_and_settle_initial_sweep(&worker, false).await;
    assert!(
        !worker.summary_state().is_regen_listener_ready(),
        "listener must not start when MEMORY_REGEN_EVENT_ENABLED is off"
    );
    let calls_before = provider.count();

    delete_as_app(&app, fx.ws, ids[1].0, fx.human).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        provider.count(),
        calls_before,
        "no event-driven model call when off"
    );
    assert_eq!(worker.summary_state().events_drained(), 0);
    assert!(
        digest_stale(&su, digest_id).await,
        "digest stays stale until a periodic sweep runs"
    );

    // Direct call also respects the kill switch.
    let direct = worker.regenerate_channel_stale(fx.ws, fx.channel).await;
    assert_eq!(
        (direct.events, direct.scheduled, direct.llm_calls),
        (0, 0, 0)
    );

    stop_loop(stop_tx, handle).await;

    // Periodic sweep still regenerates it exactly as before.
    let sweep = worker.summary_sweep().await;
    assert_eq!(sweep.regenerated, 1, "{sweep:?}");
    assert!(!digest_stale(&su, digest_id).await);
    assert_eq!(
        visible_digests(&app, fx.ws, fx.channel, fx.human_b)
            .await
            .len(),
        1
    );

    reset_instance(&su).await;
}
