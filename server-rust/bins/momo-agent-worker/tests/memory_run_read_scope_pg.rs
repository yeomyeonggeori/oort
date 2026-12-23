//! #7380 / ADR-0196 증보 불변식 3 · ADR-0229 D2 · D3 — per-run read scope (`mem_run_read_scope`):
//! records every reference a run actually read (conversation window messages, auto-served digests /
//! items and their evidence messages, plus tool-read entries via the helper function) using ids and
//! closed vocabularies only — never bodies or search queries — before the material enters the model
//! request.
//!
//! Real worker (`AgentWorker::drain_once`) and real Postgres roles against an isolated
//! `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test memory_run_read_scope_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `schema_holds_only_ids_and_closed_vocab_with_no_body_or_query_columns` | add any body/query/text column, loosen `kind`/`source` CHECK, drop RLS ENABLE/FORCE or `ws_isolation` |
//! | `known_sample_records_exact_window_digest_item_and_evidence_counts_and_tool_helper` | drop window recording, drop `mem_record_auto_serve_reads` from `mem_record_serving`, skip digest or item evidence expansion, break `mem_record_run_tool_reads`, or drift reply/receipt |
//! | `recording_happens_before_model_request_and_injected_failure_leaks_zero_tokens` | let a failed window record proceed to the provider, or let a failed auto-serve record still emit the memory block |
//! | `role_boundaries_lock_table_and_functions_from_api_and_direct_worker_access` | grant any direct table privilege on `mem_run_read_scope` to runtime roles/`momo_memory`/`PUBLIC`, grant EXECUTE on recording/purge functions to `momo_app`/`momo_worker`/`PUBLIC`, or drop `current_user = 'mem_definer'` from `ws_isolation` |
//! | `retries_deduplicate_run_delete_cascades_and_retention_matches_run_event_days` | drop `ON CONFLICT DO NOTHING`, drop `ON DELETE CASCADE` on `agent_run`, or break `finished_at` / 30-day retention filter in `mem_purge_expired_run_read_scope` |
//! | `sabotage_dropping_recording_or_guards_turns_checks_red` | (in-tx sabotage proof) removing auto-serve hook, removing cross-tenant message validation, removing `finished_at IS NOT NULL` retention guard, or widening `momo_app` EXECUTE |

use std::collections::BTreeSet;
use std::sync::Arc;

use momo_agent::memory::{self as mem, RunReadKind};
use momo_agent::memory_items::{self as mem_items, ItemOutcome, NewItem};
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger, RUN_EVENT_RETENTION_DAYS};
use momo_agent_worker::provider::{ChatProvider, MockChatProvider, ProviderError};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
};
use serde_json::{json, Value};
use sqlx::Row;
use uuid::Uuid;

#[path = "memory_run_read_scope_pg/checks.rs"]
mod checks;

/// Functions introduced or updated by this slice.
const OWNED_FUNCTIONS: [&str; 5] = [
    "mem_record_auto_serve_reads(",
    "mem_record_serving(",
    "mem_record_run_window_reads(",
    "mem_record_run_tool_reads(",
    "mem_purge_expired_run_read_scope(",
];

/// Opt-in only (`MOMO_TEST_REAPPLY_MIGRATION=1`): re-apply this change's migration (it is
/// idempotent) so `# SAB:` mutations on the SQL file are tested directly against an already-migrated
/// database. Found by suffix `_mem_run_read_scope.sql` regardless of landing number.
async fn reapply_this_migration(su: &PgPool) {
    if std::env::var("MOMO_TEST_REAPPLY_MIGRATION").as_deref() != Ok("1") {
        return;
    }
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../server/Migrations");
    let path = std::fs::read_dir(&dir)
        .expect("migrations dir")
        .map(|e| e.expect("entry").path())
        .find(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.ends_with("_mem_run_read_scope.sql"))
        })
        .expect("the #7380 migration (*_mem_run_read_scope.sql)");
    let number = |p: &std::path::Path| -> u32 {
        p.file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.split('_').next())
            .and_then(|n| n.parse().ok())
            .unwrap_or(0)
    };
    let mine = number(&path);
    for entry in std::fs::read_dir(&dir).expect("migrations dir") {
        let later = entry.expect("entry").path();
        if number(&later) <= mine {
            continue;
        }
        let text = std::fs::read_to_string(&later).unwrap_or_default();
        for f in OWNED_FUNCTIONS {
            assert!(
                !text.contains(&format!("FUNCTION {f}"))
                    && !text.contains(&format!("FUNCTION public.{f}")),
                "{} redefines {f}: re-applying the #7380 migration would downgrade it — drop the re-apply",
                later.display()
            );
        }
    }
    let sql = std::fs::read_to_string(&path).expect("read #7380 migration");
    sqlx::raw_sql(&sql)
        .execute(su)
        .await
        .expect("re-apply the #7380 migration");
}

// --- harness -------------------------------------------------------------------

async fn settle_residual_worker_jobs(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND method = ANY($1) AND status IN ('pending', 'processing')",
    )
    .bind(momo_outbox::WORKER_JOB_METHODS.map(str::to_string).to_vec())
    .execute(su)
    .await
    .expect("sweep residual worker agent_jobs");
}

struct Fx {
    ws: Uuid,
    alice: Uuid,
    agent: Uuid,
    dm: Uuid,
    hr: Uuid,
}

async fn new_workspace(su: &PgPool, prefix: &str) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("{prefix}-{ws}"))
        .execute(su)
        .await
        .expect("workspace");
    ws
}

async fn new_member(su: &PgPool, ws: Uuid, kind: &str, name: &str, ws_role: &str) -> Uuid {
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
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(ws_role)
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
    .bind((kind != "dm").then(|| format!("c7380-{}", &id.simple().to_string()[..8])))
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
    let ws = new_workspace(su, "w7380").await;
    let alice = new_member(su, ws, "human", "앨리스", "owner").await;
    let agent = new_member(su, ws, "agent", "hermes", "member").await;
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50, $3)",
    )
    .bind(agent)
    .bind(ws)
    .bind(alice)
    .execute(su)
    .await
    .expect("agent");
    // #7353: grant team memory to the agent so auto-serving rides.
    momo_test_support::grant_agent_team_memory(su, ws, agent).await;
    let dm = new_channel(su, ws, "dm", &[alice, agent]).await;
    let hr = new_channel(su, ws, "private", &[alice]).await;
    Fx {
        ws,
        alice,
        agent,
        dm,
        hr,
    }
}

async fn post_in(wp: &PgPool, ws: Uuid, channel: Uuid, author: Uuid, body: &str) -> (Uuid, i64) {
    let body = body.to_string();
    with_tenant_tx(wp, ws, move |conn| {
        Box::pin(async move {
            let sent =
                send_message_in_tx(conn, ws, NewMessage::text(channel, author, body)).await?;
            Ok((sent.message.id, sent.message.seq))
        })
    })
    .await
    .expect("send message")
}

/// Write a window digest over `evidence` messages (same path as the summary worker).
async fn write_digest_over(
    wp: &PgPool,
    ws: Uuid,
    channel: Uuid,
    evidence: &[(Uuid, i64)],
    body: &str,
) -> Uuid {
    let refs: Vec<mem::EvidenceRef> = evidence
        .iter()
        .map(|(id, seq)| mem::EvidenceRef {
            message_id: *id,
            seq: *seq,
            edited_at: None,
        })
        .collect();
    let from = evidence.iter().map(|(_, s)| *s).min().unwrap();
    let to = evidence.iter().map(|(_, s)| *s).max().unwrap();
    let body = body.to_string();
    let read_at = with_tenant_tx(wp, ws, |conn| {
        Box::pin(async move { mem::read_clock(conn).await })
    })
    .await
    .expect("clock");
    mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move {
            mem::apply_digest(
                conn,
                &mem::NewDigest {
                    channel_id: channel,
                    thread_root_id: None,
                    level: "window",
                    from_seq: from,
                    to_seq: to,
                    body: &body,
                    source_digest_ids: &[],
                    model: "test-model",
                    model_source: "instance_default",
                    evidence: &refs,
                    read_at,
                },
            )
            .await
        })
    })
    .await
    .expect("apply digest")
}

/// Write one memory item resting on `evidence_ids` under `digest_id` (must be subset of digest's
/// evidence per `mem_add_item`).
async fn add_item_over(
    wp: &PgPool,
    ws: Uuid,
    digest_id: Uuid,
    evidence_ids: Vec<Uuid>,
    body: &str,
) -> Uuid {
    let item = NewItem {
        kind: "decision",
        body: body.to_string(),
        subject_key: None,
        evidence: evidence_ids,
        confidence: 0.9,
        ephemeral: false,
    };
    let outcome = mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move { mem_items::add_item(conn, digest_id, &item, "test-model").await })
    })
    .await
    .expect("add item");
    match outcome {
        ItemOutcome::Added(id) => id,
        other => panic!("expected ItemOutcome::Added, got {other:?}"),
    }
}

/// Enqueue a mention turn whose `recent_messages` holds `window` (the last entry is the trigger).
async fn enqueue_turn_with_window(
    wp: &PgPool,
    ws: Uuid,
    agent: Uuid,
    channel: Uuid,
    author: Uuid,
    window: &[(Uuid, i64, String)],
) -> Uuid {
    let (trigger_id, trigger_seq, trigger_body) = window.last().expect("non-empty window").clone();
    let recent: Vec<Value> = window
        .iter()
        .map(|(id, seq, body)| {
            json!({
                "message_id": id,
                "channel_id": channel,
                "seq": seq,
                "author_member_id": author,
                "author_kind": "human",
                "author_display": "앨리스",
                "type": "text",
                "body": body,
            })
        })
        .collect();
    with_tenant_tx(wp, ws, move |conn| {
        Box::pin(async move {
            let created = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: channel,
                    trigger: RunTrigger::Mention {
                        message_id: trigger_id,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({
                        "schema": "momo.agent_run.input.v0",
                        "surface": "mention",
                        "prompt": trigger_body,
                    }),
                },
            )
            .await?;
            assert!(
                created.created,
                "enqueue_turn_with_window expects a fresh trigger message per run"
            );
            let payload = json!({
                "run_id": created.id,
                "workspace_id": ws,
                "channel_id": channel,
                "agent_member_id": agent,
                "author_member_id": author,
                "trigger_message_id": trigger_id,
                "trigger_message_seq": trigger_seq,
                "model": "hermes-agent",
                "prompt": trigger_body,
                "recent_messages": recent,
                "max_output_tokens": 512,
                "delivery": "worker",
                "created_from": "server.message_send.agent_mention.v0",
            });
            emit_outbox(
                &mut *conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &payload,
                Some(agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(created.id)
        })
    })
    .await
    .expect("enqueue turn")
}

fn config() -> WorkerConfig {
    let mut cfg =
        WorkerConfig::for_target(database_url()).with_env_bearer("sk-conformance-7380-scope");
    cfg.claim_batch_size = 10;
    cfg.utc_offset_minutes = 0;
    cfg
}

/// Every `(kind, ref_id, channel_id, source)` recorded for `run_id` (superuser read for assertions).
async fn scope_rows(su: &PgPool, run_id: Uuid) -> BTreeSet<(String, Uuid, Uuid, String)> {
    let rows = sqlx::query(
        "SELECT kind, ref_id, channel_id, source FROM mem_run_read_scope WHERE run_id = $1",
    )
    .bind(run_id)
    .fetch_all(su)
    .await
    .expect("read mem_run_read_scope");
    rows.into_iter()
        .map(|r| {
            (
                r.get::<String, _>("kind"),
                r.get::<Uuid, _>("ref_id"),
                r.get::<Uuid, _>("channel_id"),
                r.get::<String, _>("source"),
            )
        })
        .collect()
}

fn sqlstate(err: &sqlx::Error) -> String {
    err.as_database_error()
        .and_then(|d| d.code())
        .map(|c| c.into_owned())
        .unwrap_or_else(|| format!("{err}"))
}

// ===========================================================================
// 1. Schema assertion: only ids + closed vocabulary, no body/query columns
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn schema_holds_only_ids_and_closed_vocab_with_no_body_or_query_columns() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;

    let columns: Vec<(String, String)> = sqlx::query_as(
        "SELECT a.attname::text, format_type(a.atttypid, a.atttypmod) \
           FROM pg_attribute a \
           JOIN pg_class c ON c.oid = a.attrelid \
           JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' AND c.relname = 'mem_run_read_scope' \
            AND a.attnum > 0 AND NOT a.attisdropped \
          ORDER BY a.attnum",
    )
    .fetch_all(&su)
    .await
    .expect("columns");

    let expected: Vec<(String, String)> = vec![
        ("workspace_id".into(), "uuid".into()),
        ("run_id".into(), "uuid".into()),
        ("kind".into(), "text".into()),
        ("ref_id".into(), "uuid".into()),
        ("channel_id".into(), "uuid".into()),
        ("source".into(), "text".into()),
        ("recorded_at".into(), "timestamp with time zone".into()),
    ];
    assert_eq!(
        columns, expected,
        "mem_run_read_scope must hold only run/kind/ref_id/channel_id/source/recorded_at — never body or search query"
    );

    // RLS ENABLE + FORCE and single `ws_isolation` policy.
    let (rls_on, rls_forced): (bool, bool) = sqlx::query_as(
        "SELECT c.relrowsecurity, c.relforcerowsecurity \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' AND c.relname = 'mem_run_read_scope'",
    )
    .fetch_one(&su)
    .await
    .expect("rls flags");
    assert!(rls_on && rls_forced, "RLS must be enabled and FORCEd");

    let policies: Vec<String> = sqlx::query_scalar(
        "SELECT p.polname::text FROM pg_policy p \
           JOIN pg_class c ON c.oid = p.polrelid \
           JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' AND c.relname = 'mem_run_read_scope' \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("policies");
    assert_eq!(policies, vec!["ws_isolation".to_string()]);

    // Negative controls on CHECK constraints (bad kind, bad source).
    let fx = seed(&su).await;
    let wp = momo_worker_pool().await;
    let (m1, _) = post_in(&wp, fx.ws, fx.dm, fx.alice, "스키마 체크용 글").await;
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(run_id)
    .bind(fx.ws)
    .bind(fx.agent)
    .bind(fx.dm)
    .bind(m1)
    .execute(&su)
    .await
    .expect("agent_run");

    let bad_kind = sqlx::query(
        "INSERT INTO mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source) \
         VALUES ($1, $2, 'query_text', $3, $4, 'window')",
    )
    .bind(fx.ws)
    .bind(run_id)
    .bind(m1)
    .bind(fx.dm)
    .execute(&su)
    .await
    .expect_err("invalid kind must fail CHECK");
    assert_eq!(sqlstate(&bad_kind), "23514");

    let bad_source = sqlx::query(
        "INSERT INTO mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source) \
         VALUES ($1, $2, 'message', $3, $4, 'manual')",
    )
    .bind(fx.ws)
    .bind(run_id)
    .bind(m1)
    .bind(fx.dm)
    .execute(&su)
    .await
    .expect_err("invalid source must fail CHECK");
    assert_eq!(sqlstate(&bad_source), "23514");
}

// ===========================================================================
// 2. Known sample: 5 window + 1 digest (3 evidence) + 2 items (4 evidence)
//    + tool recording helper + reply & receipt unchanged
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn known_sample_records_exact_window_digest_item_and_evidence_counts_and_tool_helper() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    settle_residual_worker_jobs(&su).await;
    let fx = seed(&su).await;
    let wp = momo_worker_pool().await;

    // Seed 1 digest (3 distinct evidence msgs) in `hr`, and 2 items (2 + 2 = 4 distinct evidence
    // msgs) from an earlier digest whose own summary will NOT be served because we restrict
    // `serve_max_digests = 1` (newest digest wins) — giving the exact sample:
    //   window messages = 5
    //   served digest   = 1 (evidence = 3)
    //   served items    = 2 (evidence = 4, disjoint from digest's 3)
    // Total expected rows = 5 + 1 + 3 + 2 + 4 = 15.
    let mut item_ev_msgs = Vec::new();
    for idx in 0..4 {
        item_ev_msgs.push(
            post_in(
                &wp,
                fx.ws,
                fx.hr,
                fx.alice,
                &format!("항목 근거 원문 {idx} 캘린더 일정"),
            )
            .await,
        );
    }
    let item_host_digest = write_digest_over(
        &wp,
        fx.ws,
        fx.hr,
        &item_ev_msgs,
        "예전 구간 요약 (서빙 컷으로 제외됨)",
    )
    .await;
    let item1 = add_item_over(
        &wp,
        fx.ws,
        item_host_digest,
        vec![item_ev_msgs[0].0, item_ev_msgs[1].0],
        "배포 일정 캘린더는 매주 금요일 오후로 정했다",
    )
    .await;
    let item2 = add_item_over(
        &wp,
        fx.ws,
        item_host_digest,
        vec![item_ev_msgs[2].0, item_ev_msgs[3].0],
        "배포 일정 캘린더 담당은 앨리스가 맡기로 했다",
    )
    .await;

    let mut digest_ev_msgs = Vec::new();
    for idx in 0..3 {
        digest_ev_msgs.push(
            post_in(
                &wp,
                fx.ws,
                fx.hr,
                fx.alice,
                &format!("요약 근거 원문 {idx} 배포 일정"),
            )
            .await,
        );
    }
    let served_digest = write_digest_over(
        &wp,
        fx.ws,
        fx.hr,
        &digest_ev_msgs,
        "최신 요약 CANARY-DIGEST-7380: 배포 일정은 금요일",
    )
    .await;

    // 5 window messages in the 1:1 DM (last one triggers the run and matches both items).
    let mut window = Vec::new();
    for idx in 1..=4 {
        let text = format!("창 대화 글 {idx} CANARY-WIN-{idx}");
        let (mid, seq) = post_in(&wp, fx.ws, fx.dm, fx.alice, &text).await;
        window.push((mid, seq, text));
    }
    let trigger_text = "@hermes 배포 일정 캘린더 정리해줘 CANARY-WIN-5".to_string();
    let (trigger_id, trigger_seq) = post_in(&wp, fx.ws, fx.dm, fx.alice, &trigger_text).await;
    window.push((trigger_id, trigger_seq, trigger_text));

    let provider = Arc::new(MockChatProvider::echo());
    let mut cfg = config();
    cfg.memory.serve_max_digests = 1;
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        cfg,
    );

    let run_id = enqueue_turn_with_window(&wp, fx.ws, fx.agent, fx.dm, fx.alice, &window).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "turn answered: {stats:?}");

    // Reply and receipt unchanged (Acceptance 6).
    let (served_digests, served_items): (Vec<Uuid>, Vec<Uuid>) =
        sqlx::query_as("SELECT digest_ids, item_ids FROM mem_serving WHERE run_id = $1")
            .bind(run_id)
            .fetch_one(&su)
            .await
            .expect("mem_serving receipt");
    assert_eq!(served_digests, vec![served_digest]);
    let mut got_items = served_items.clone();
    got_items.sort();
    let mut want_items = vec![item1, item2];
    want_items.sort();
    assert_eq!(got_items, want_items);

    let reply_body: String = sqlx::query_scalar(
        "SELECT body FROM message WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3 ORDER BY seq DESC LIMIT 1",
    )
    .bind(fx.ws)
    .bind(fx.dm)
    .bind(fx.agent)
    .fetch_one(&su)
    .await
    .expect("reply message");
    assert!(
        reply_body.contains("배포 일정 캘린더 정리해줘"),
        "reply body must stay identical: {reply_body}"
    );

    // Exact 15 rows in mem_run_read_scope (Acceptance 2).
    let rows = scope_rows(&su, run_id).await;
    let mut expected: BTreeSet<(String, Uuid, Uuid, String)> = BTreeSet::new();
    for (mid, _, _) in &window {
        expected.insert(("message".into(), *mid, fx.dm, "window".into()));
    }
    expected.insert(("digest".into(), served_digest, fx.hr, "auto_serve".into()));
    for (mid, _) in &digest_ev_msgs {
        expected.insert(("message".into(), *mid, fx.hr, "auto_serve".into()));
    }
    expected.insert(("item".into(), item1, fx.hr, "auto_serve".into()));
    expected.insert(("item".into(), item2, fx.hr, "auto_serve".into()));
    for (mid, _) in &item_ev_msgs {
        expected.insert(("message".into(), *mid, fx.hr, "auto_serve".into()));
    }
    assert_eq!(expected.len(), 15, "known sample = 5 + 1 + 3 + 2 + 4 = 15");
    assert_eq!(rows.len(), 15, "got rows: {rows:#?}");
    assert_eq!(rows, expected);

    // Tool recording helper (`mem_record_run_tool_reads`) for all 4 kinds + negative controls.
    let topic_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_topic (id, workspace_id, channel_id, depth, label, label_key, created_by_item_id) \
         VALUES ($1, $2, $3, 0, '배포 일정', $4, $5)",
    )
    .bind(topic_id)
    .bind(fx.ws)
    .bind(fx.hr)
    .bind(format!("deploy-{}", &topic_id.simple().to_string()[..6]))
    .bind(item1)
    .execute(&su)
    .await
    .expect("mem_topic");

    let (tool_msg, _) = post_in(&wp, fx.ws, fx.hr, fx.alice, "도구로 읽은 원문").await;

    let added_msg = mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move {
            mem::record_run_tool_reads(conn, run_id, RunReadKind::Message, &[tool_msg]).await
        })
    })
    .await
    .expect("tool message");
    assert_eq!(added_msg, 1);

    let added_digest = mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move {
            mem::record_run_tool_reads(conn, run_id, RunReadKind::Digest, &[served_digest]).await
        })
    })
    .await
    .expect("tool digest");
    assert_eq!(added_digest, 1 + 3, "1 digest + 3 evidence messages");

    let added_item = mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move {
            mem::record_run_tool_reads(conn, run_id, RunReadKind::Item, &[item1]).await
        })
    })
    .await
    .expect("tool item");
    assert_eq!(added_item, 1 + 2, "1 item + 2 evidence messages");

    let added_topic = mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move {
            mem::record_run_tool_reads(conn, run_id, RunReadKind::Topic, &[topic_id]).await
        })
    })
    .await
    .expect("tool topic");
    assert_eq!(added_topic, 1);

    // Repeating the exact same tool calls inserts 0 duplicates.
    let dup = mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move {
            let a = mem::record_run_tool_reads(conn, run_id, RunReadKind::Item, &[item1]).await?;
            let b =
                mem::record_run_tool_reads(conn, run_id, RunReadKind::Topic, &[topic_id]).await?;
            Ok(a + b)
        })
    })
    .await
    .expect("repeat tool calls");
    assert_eq!(dup, 0);

    let after_tools = scope_rows(&su, run_id).await;
    assert_eq!(after_tools.len(), 15 + 1 + 4 + 3 + 1);
    assert!(after_tools.contains(&("topic".into(), topic_id, fx.hr, "tool".into())));
    assert!(after_tools.contains(&("message".into(), tool_msg, fx.hr, "tool".into())));

    // Negative controls on tool recording: unknown ref_id (23503) and unknown kind (22023).
    let missing = Uuid::new_v4();
    let err_missing = mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move {
            mem::record_run_tool_reads(conn, run_id, RunReadKind::Message, &[missing]).await
        })
    })
    .await
    .expect_err("unknown ref_id must fail");
    assert_eq!(mem::sqlstate(&err_missing).as_deref(), Some("23503"));

    let err_kind = mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar::<_, i32>("SELECT mem_record_run_tool_reads($1, 'search_query', $2)")
                .bind(run_id)
                .bind(vec![tool_msg])
                .fetch_one(&mut *conn)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect_err("unknown kind must fail");
    assert_eq!(mem::sqlstate(&err_kind).as_deref(), Some("22023"));
}

// ===========================================================================
// 3. Record-before-send: injected recording failure leaks 0 tokens to provider
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn recording_happens_before_model_request_and_injected_failure_leaks_zero_tokens() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    settle_residual_worker_jobs(&su).await;
    let fx = seed(&su).await;
    let wp = momo_worker_pool().await;

    const DIGEST_CANARY: &str = "CANARY-AUTO-SERVE-DIGEST-7380";
    const ITEM_CANARY: &str = "CANARY-AUTO-SERVE-ITEM-7380";
    const WINDOW_CANARY: &str = "CANARY-WINDOW-MSG-7380";

    let mut ev = Vec::new();
    for i in 0..3 {
        ev.push(post_in(&wp, fx.ws, fx.hr, fx.alice, &format!("원문 {i} 비밀코드")).await);
    }
    let digest = write_digest_over(
        &wp,
        fx.ws,
        fx.hr,
        &ev,
        &format!("요약 내용 {DIGEST_CANARY} 비밀코드"),
    )
    .await;
    let _item = add_item_over(
        &wp,
        fx.ws,
        digest,
        vec![ev[0].0, ev[1].0],
        &format!("비밀코드 항목 {ITEM_CANARY}"),
    )
    .await;

    let (m1, s1) = post_in(
        &wp,
        fx.ws,
        fx.dm,
        fx.alice,
        &format!("앞 대화 {WINDOW_CANARY}"),
    )
    .await;
    let (m2_a, s2_a) = post_in(&wp, fx.ws, fx.dm, fx.alice, "@hermes 비밀코드 알려줘").await;
    let window_a = vec![
        (m1, s1, format!("앞 대화 {WINDOW_CANARY}")),
        (m2_a, s2_a, "@hermes 비밀코드 알려줘".to_string()),
    ];

    // (a) Auto-serve read-scope failure injection: replace `mem_record_auto_serve_reads` with a
    // failing body while leaving `mem_record_serving` intact. The worker must drop the memory
    // block so neither DIGEST_CANARY nor ITEM_CANARY appears in the model request.
    let orig_auto_fn: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_record_auto_serve_reads(uuid, uuid[], uuid[])'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("orig auto fn");

    sqlx::raw_sql(
        "CREATE OR REPLACE FUNCTION public.mem_record_auto_serve_reads( \
           p_run_id uuid, p_digest_ids uuid[], p_item_ids uuid[] \
         ) RETURNS integer LANGUAGE plpgsql SECURITY INVOKER \
         SET search_path = pg_catalog, public, pg_temp AS $$ \
         BEGIN \
           RAISE EXCEPTION 'injected auto_serve scope failure (#7380)' USING ERRCODE = '55000'; \
         END $$",
    )
    .execute(&su)
    .await
    .expect("inject auto_serve failure");

    let provider_a = Arc::new(MockChatProvider::echo());
    let worker_a = AgentWorker::new(
        momo_worker_pool().await,
        provider_a.clone() as Arc<dyn ChatProvider>,
        config(),
    );
    let run_a = enqueue_turn_with_window(&wp, fx.ws, fx.agent, fx.dm, fx.alice, &window_a).await;
    let stats_a = worker_a.drain_once().await;
    // Restore immediately even if assertions fail below.
    sqlx::raw_sql(&orig_auto_fn)
        .execute(&su)
        .await
        .expect("restore auto fn");

    assert_eq!(stats_a.expect("drain a").answered, 1);
    let body_a: String = provider_a
        .calls()
        .iter()
        .flat_map(|c| c.messages.iter().map(|m| m.content.as_str()))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        !body_a.contains(DIGEST_CANARY),
        "failed auto-serve scope write must keep digest canary out of model request: {body_a}"
    );
    assert!(
        !body_a.contains(ITEM_CANARY),
        "failed auto-serve scope write must keep item canary out of model request: {body_a}"
    );
    let receipt_a: i64 = sqlx::query_scalar("SELECT count(*) FROM mem_serving WHERE run_id = $1")
        .bind(run_a)
        .fetch_one(&su)
        .await
        .expect("receipt count");
    assert_eq!(receipt_a, 0, "rolled-back serving leaves 0 receipt rows");
    let auto_rows_a: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM mem_run_read_scope WHERE run_id = $1 AND source = 'auto_serve'",
    )
    .bind(run_a)
    .fetch_one(&su)
    .await
    .expect("auto rows");
    assert_eq!(auto_rows_a, 0);

    // (b) Window read-scope failure injection: fail `mem_record_run_window_reads`. The worker must
    // stop BEFORE calling the provider so 0 calls happen and WINDOW_CANARY appears 0 times.
    let orig_win_fn: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_record_run_window_reads(uuid, uuid[])'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("orig win fn");

    sqlx::raw_sql(
        "CREATE OR REPLACE FUNCTION public.mem_record_run_window_reads( \
           p_run_id uuid, p_message_ids uuid[] \
         ) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER \
         SET search_path = pg_catalog, public, pg_temp AS $$ \
         BEGIN \
           RAISE EXCEPTION 'injected window scope failure (#7380)' USING ERRCODE = '55000'; \
         END $$",
    )
    .execute(&su)
    .await
    .expect("inject window failure");

    let provider_b = Arc::new(MockChatProvider::echo());
    let worker_b = AgentWorker::new(
        momo_worker_pool().await,
        provider_b.clone() as Arc<dyn ChatProvider>,
        config(),
    );
    let (m2_b, s2_b) = post_in(&wp, fx.ws, fx.dm, fx.alice, "@hermes 비밀코드 알려줘").await;
    let window_b = vec![
        (m1, s1, format!("앞 대화 {WINDOW_CANARY}")),
        (m2_b, s2_b, "@hermes 비밀코드 알려줘".to_string()),
    ];
    let _run_b = enqueue_turn_with_window(&wp, fx.ws, fx.agent, fx.dm, fx.alice, &window_b).await;
    let stats_b = worker_b.drain_once().await;
    sqlx::raw_sql(&orig_win_fn)
        .execute(&su)
        .await
        .expect("restore win fn");

    let stats_b = stats_b.expect("drain b");
    assert_eq!(stats_b.answered, 0, "must not answer without window record");
    assert_eq!(stats_b.requeued, 1, "transient failure requeues the job");
    assert!(
        provider_b.calls().is_empty(),
        "provider must not be called when window scope recording fails"
    );
    let body_b: String = provider_b
        .calls()
        .iter()
        .flat_map(|c| c.messages.iter().map(|m| m.content.as_str()))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(!body_b.contains(WINDOW_CANARY));

    // (c) Positive control: once restored, the same fixture delivers all three canaries and records
    // both window and auto_serve rows.
    settle_residual_worker_jobs(&su).await;
    let provider_ok = Arc::new(MockChatProvider::echo());
    let worker_ok = AgentWorker::new(
        momo_worker_pool().await,
        provider_ok.clone() as Arc<dyn ChatProvider>,
        config(),
    );
    let (m2_ok, s2_ok) = post_in(&wp, fx.ws, fx.dm, fx.alice, "@hermes 비밀코드 알려줘").await;
    let window_ok = vec![
        (m1, s1, format!("앞 대화 {WINDOW_CANARY}")),
        (m2_ok, s2_ok, "@hermes 비밀코드 알려줘".to_string()),
    ];
    let run_ok = enqueue_turn_with_window(&wp, fx.ws, fx.agent, fx.dm, fx.alice, &window_ok).await;
    assert_eq!(worker_ok.drain_once().await.expect("drain ok").answered, 1);
    let body_ok: String = provider_ok
        .calls()
        .iter()
        .flat_map(|c| c.messages.iter().map(|m| m.content.as_str()))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(body_ok.contains(WINDOW_CANARY), "positive control: window");
    assert!(body_ok.contains(DIGEST_CANARY), "positive control: digest");
    assert!(body_ok.contains(ITEM_CANARY), "positive control: item");
    assert!(
        !scope_rows(&su, run_ok).await.is_empty(),
        "positive control: rows recorded"
    );
}

// ===========================================================================
// 4. Role boundaries: worker uses functions only; API/humans get zero access
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn role_boundaries_lock_table_and_functions_from_api_and_direct_worker_access() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    let fx = seed(&su).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;

    let (m1, _) = post_in(&wp, fx.ws, fx.dm, fx.alice, "권한 경계 시험 글").await;
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(run_id)
    .bind(fx.ws)
    .bind(fx.agent)
    .bind(fx.dm)
    .bind(m1)
    .execute(&su)
    .await
    .expect("agent_run");

    // Seed one row as `momo_memory` via the worker function (positive control).
    let inserted = mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move { mem::record_run_window_reads(conn, run_id, &[m1]).await })
    })
    .await
    .expect("momo_memory may run mem_record_run_window_reads");
    assert_eq!(inserted, 1);

    // Table privilege matrix: PUBLIC, all runtime roles, and momo_memory hold ZERO table privileges.
    for role in [
        "public",
        "momo_app",
        "momo_relay",
        "momo_worker",
        "momo_notifier",
        "momo_platform_admin",
        "momo_memory",
    ] {
        let exists: bool = if role == "public" {
            true
        } else {
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                .bind(role)
                .fetch_one(&su)
                .await
                .expect("role exists")
        };
        if !exists {
            continue;
        }
        for priv_name in [
            "SELECT",
            "INSERT",
            "UPDATE",
            "DELETE",
            "TRUNCATE",
            "REFERENCES",
            "TRIGGER",
        ] {
            let has: bool = sqlx::query_scalar(
                "SELECT has_table_privilege($1, 'public.mem_run_read_scope', $2)",
            )
            .bind(role)
            .bind(priv_name)
            .fetch_one(&su)
            .await
            .expect("has_table_privilege");
            assert!(
                !has,
                "{role} must hold ZERO {priv_name} on public.mem_run_read_scope"
            );
        }
    }

    // Function privilege matrix:
    //   worker-only definer functions -> EXECUTE for momo_memory ONLY (never momo_app/momo_worker/PUBLIC)
    //   internal helper `mem_record_auto_serve_reads` -> EXECUTE for mem_definer ONLY (even momo_memory denied)
    let worker_fns = [
        "public.mem_record_run_window_reads(uuid, uuid[])",
        "public.mem_record_run_tool_reads(uuid, text, uuid[])",
        "public.mem_purge_expired_run_read_scope(integer, integer)",
    ];
    for sig in worker_fns {
        for denied in [
            "public",
            "momo_app",
            "momo_relay",
            "momo_worker",
            "momo_notifier",
            "momo_platform_admin",
        ] {
            let exists: bool = if denied == "public" {
                true
            } else {
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                    .bind(denied)
                    .fetch_one(&su)
                    .await
                    .expect("role")
            };
            if !exists {
                continue;
            }
            let has: bool = sqlx::query_scalar(
                "SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')",
            )
            .bind(denied)
            .bind(sig)
            .fetch_one(&su)
            .await
            .expect("has_function_privilege");
            assert!(!has, "{denied} must not EXECUTE {sig}");
        }
        let mem_can: bool = sqlx::query_scalar(
            "SELECT has_function_privilege('momo_memory', $1::regprocedure, 'EXECUTE')",
        )
        .bind(sig)
        .fetch_one(&su)
        .await
        .expect("momo_memory execute");
        assert!(mem_can, "momo_memory must EXECUTE {sig}");
    }

    let internal_sig = "public.mem_record_auto_serve_reads(uuid, uuid[], uuid[])";
    for denied in ["public", "momo_app", "momo_worker", "momo_memory"] {
        let has: bool =
            sqlx::query_scalar("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')")
                .bind(denied)
                .bind(internal_sig)
                .fetch_one(&su)
                .await
                .expect("internal privilege");
        assert!(!has, "{denied} must not EXECUTE {internal_sig}");
    }
    let definer_can: bool = sqlx::query_scalar(
        "SELECT has_function_privilege('mem_definer', $1::regprocedure, 'EXECUTE')",
    )
    .bind(internal_sig)
    .fetch_one(&su)
    .await
    .expect("definer execute");
    assert!(definer_can, "mem_definer must EXECUTE {internal_sig}");

    // Live SQL execution checks:
    // (1) momo_app (API / human session): table SELECT/INSERT/DELETE and function calls all 42501.
    for stmt in [
        "SELECT count(*) FROM mem_run_read_scope".to_string(),
        format!(
            "INSERT INTO mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source) \
             VALUES ('{}', '{}', 'message', '{}', '{}', 'window')",
            fx.ws, run_id, m1, fx.dm
        ),
        format!("DELETE FROM mem_run_read_scope WHERE run_id = '{run_id}'"),
        format!("SELECT mem_record_run_window_reads('{run_id}', ARRAY['{m1}']::uuid[])"),
        format!("SELECT mem_record_run_tool_reads('{run_id}', 'message', ARRAY['{m1}']::uuid[])"),
        "SELECT mem_purge_expired_run_read_scope(30, 100)".to_string(),
        format!(
            "SELECT mem_record_auto_serve_reads('{run_id}', '{{}}'::uuid[], '{{}}'::uuid[])"
        ),
    ] {
        let mut tx = app.begin().await.expect("app tx");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true), set_config('app.member_id', $2, true)")
            .bind(fx.ws.to_string())
            .bind(fx.alice.to_string())
            .execute(&mut *tx)
            .await
            .expect("guc");
        let err = sqlx::raw_sql(&stmt)
            .execute(&mut *tx)
            .await
            .expect_err("momo_app must be refused");
        assert_eq!(sqlstate(&err), "42501", "momo_app stmt: {stmt}");
        tx.rollback().await.expect("rollback");
    }

    // (2) plain momo_worker (BYPASSRLS, no SET ROLE momo_memory): table and functions all 42501.
    for stmt in [
        "SELECT count(*) FROM mem_run_read_scope".to_string(),
        format!("SELECT mem_record_run_window_reads('{run_id}', ARRAY['{m1}']::uuid[])"),
        format!("SELECT mem_record_run_tool_reads('{run_id}', 'message', ARRAY['{m1}']::uuid[])"),
        "SELECT mem_purge_expired_run_read_scope(30, 100)".to_string(),
    ] {
        let mut tx = wp.begin().await.expect("worker tx");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(fx.ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("guc");
        let err = sqlx::raw_sql(&stmt)
            .execute(&mut *tx)
            .await
            .expect_err("plain momo_worker must be refused");
        assert_eq!(sqlstate(&err), "42501", "plain worker stmt: {stmt}");
        tx.rollback().await.expect("rollback");
    }

    // (3) momo_memory: direct table SELECT/INSERT/DELETE refused (42501), and internal helper
    // refused (42501).
    for stmt in [
        "SELECT count(*) FROM mem_run_read_scope".to_string(),
        format!(
            "INSERT INTO mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source) \
             VALUES ('{}', '{}', 'message', '{}', '{}', 'window')",
            fx.ws, run_id, m1, fx.dm
        ),
        format!("DELETE FROM mem_run_read_scope WHERE run_id = '{run_id}'"),
        format!(
            "SELECT mem_record_auto_serve_reads('{run_id}', '{{}}'::uuid[], '{{}}'::uuid[])"
        ),
    ] {
        let mut tx = wp.begin().await.expect("mem tx");
        sqlx::query("SET LOCAL ROLE momo_memory")
            .execute(&mut *tx)
            .await
            .expect("set role");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(fx.ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("guc");
        let err = sqlx::raw_sql(&stmt)
            .execute(&mut *tx)
            .await
            .expect_err("momo_memory direct access must be refused");
        assert_eq!(sqlstate(&err), "42501", "momo_memory stmt: {stmt}");
        tx.rollback().await.expect("rollback");
    }

    // (4) Defense in depth: even if someone temporarily grants SELECT on the table to momo_app,
    // RLS (`current_user = 'mem_definer'`) hides every row (rolled back inside one transaction).
    // A real row must exist first, otherwise a zero count proves nothing.
    mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move { mem::record_run_window_reads(conn, run_id, &[m1]).await })
    })
    .await
    .expect("seed one row for the RLS defense-in-depth check");
    let seeded: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM public.mem_run_read_scope WHERE workspace_id = $1 AND run_id = $2",
    )
    .bind(fx.ws)
    .bind(run_id)
    .fetch_one(&su)
    .await
    .expect("superuser count");
    assert!(
        seeded >= 1,
        "precondition: the table must hold a row for this run"
    );
    let mut tx = su.begin().await.expect("su tx");
    sqlx::query("GRANT SELECT ON public.mem_run_read_scope TO momo_app")
        .execute(&mut *tx)
        .await
        .expect("temp grant");
    sqlx::query("SET LOCAL ROLE momo_app")
        .execute(&mut *tx)
        .await
        .expect("set momo_app");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(fx.ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("guc");
    let visible: i64 = sqlx::query_scalar("SELECT count(*) FROM public.mem_run_read_scope")
        .fetch_one(&mut *tx)
        .await
        .expect("select under rls");
    assert_eq!(visible, 0, "RLS must keep every row hidden from momo_app");
    tx.rollback().await.expect("rollback");

    // (5) Cross-tenant isolation: another workspace GUC cannot record against fx's run.
    let other_ws = new_workspace(&su, "w7380-other").await;
    let cross_err = mem::with_memory_tx(&wp, other_ws, move |conn| {
        Box::pin(async move { mem::record_run_window_reads(conn, run_id, &[m1]).await })
    })
    .await
    .expect_err("cross-tenant record must fail");
    assert_eq!(mem::sqlstate(&cross_err).as_deref(), Some("23503"));
}

// ===========================================================================
// 5. Retries deduplicate, run deletion cascades, retention matches 30 days
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn retries_deduplicate_run_delete_cascades_and_retention_matches_run_event_days() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    settle_residual_worker_jobs(&su).await;
    let fx = seed(&su).await;
    let wp = momo_worker_pool().await;

    let mut ev = Vec::new();
    for i in 0..2 {
        ev.push(post_in(&wp, fx.ws, fx.hr, fx.alice, &format!("재시도 근거 {i}")).await);
    }
    let _digest = write_digest_over(&wp, fx.ws, fx.hr, &ev, "재시도 요약 내용").await;

    let (m1, s1) = post_in(&wp, fx.ws, fx.dm, fx.alice, "재시도 창 1").await;
    let (m2, s2) = post_in(&wp, fx.ws, fx.dm, fx.alice, "@hermes 재시도 창 2").await;
    let window = vec![
        (m1, s1, "재시도 창 1".to_string()),
        (m2, s2, "@hermes 재시도 창 2".to_string()),
    ];

    // (a) Retry: attempt 1 records window + auto_serve, then provider fails transiently -> requeued.
    let failing_provider = Arc::new(MockChatProvider::failing(ProviderError::Unreachable(
        "transient".into(),
    )));
    let worker_fail = AgentWorker::new(
        momo_worker_pool().await,
        failing_provider as Arc<dyn ChatProvider>,
        config(),
    );
    let run_retry = enqueue_turn_with_window(&wp, fx.ws, fx.agent, fx.dm, fx.alice, &window).await;
    let first = worker_fail.drain_once().await.expect("first attempt");
    assert_eq!(first.requeued, 1);
    let after_first = scope_rows(&su, run_retry).await;
    assert_eq!(
        after_first.len(),
        2 + 1 + 2,
        "2 window + 1 digest + 2 evidence = 5"
    );

    // Make the requeued outbox job immediately claimable and run attempt 2 to success.
    sqlx::query(
        "UPDATE outbox SET available_at = now() - interval '1 second' \
          WHERE workspace_id = $1 AND kind = 'agent_job' AND status = 'pending'",
    )
    .bind(fx.ws)
    .execute(&su)
    .await
    .expect("advance retry clock");

    let ok_provider = Arc::new(MockChatProvider::echo());
    let worker_ok = AgentWorker::new(
        momo_worker_pool().await,
        ok_provider as Arc<dyn ChatProvider>,
        config(),
    );
    let second = worker_ok.drain_once().await.expect("second attempt");
    assert_eq!(second.answered, 1);
    let after_second = scope_rows(&su, run_retry).await;
    assert_eq!(
        after_second, after_first,
        "retry must not duplicate or alter read-scope rows"
    );
    let raw_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mem_run_read_scope WHERE run_id = $1")
            .bind(run_retry)
            .fetch_one(&su)
            .await
            .expect("raw count");
    assert_eq!(raw_count, 5);

    // (b) ON DELETE CASCADE when the agent_run row is deleted.
    let run_cascade = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(run_cascade)
    .bind(fx.ws)
    .bind(fx.agent)
    .bind(fx.dm)
    .bind(m2)
    .execute(&su)
    .await
    .expect("run_cascade");
    mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move { mem::record_run_window_reads(conn, run_cascade, &[m1, m2]).await })
    })
    .await
    .expect("record cascade");
    assert_eq!(scope_rows(&su, run_cascade).await.len(), 2);

    sqlx::query("DELETE FROM agent_run WHERE id = $1")
        .bind(run_cascade)
        .execute(&su)
        .await
        .expect("delete agent_run");
    assert_eq!(
        scope_rows(&su, run_cascade).await.len(),
        0,
        "deleting agent_run must cascade-delete its mem_run_read_scope rows"
    );
    assert_eq!(
        scope_rows(&su, run_retry).await.len(),
        5,
        "other runs stay untouched"
    );

    // (c) Retention matches RUN_EVENT_RETENTION_DAYS (30 days):
    //   - expired_run: finished 31 days ago -> purged
    //   - recent_run:  finished 29 days ago -> kept
    //   - active_run:  finished_at IS NULL  -> kept
    let make_run = |status: &'static str, finished_days_ago: Option<i32>| {
        let su = su.clone();
        let wp = wp.clone();
        let ws = fx.ws;
        let agent = fx.agent;
        let dm = fx.dm;
        async move {
            let id = Uuid::new_v4();
            sqlx::query(
                "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id, status, finished_at) \
                 VALUES ($1, $2, $3, $4, $5, $6::run_status, \
                         CASE WHEN $7::int IS NULL THEN NULL ELSE clock_timestamp() - make_interval(days => $7) END)",
            )
            .bind(id)
            .bind(ws)
            .bind(agent)
            .bind(dm)
            .bind(m2)
            .bind(status)
            .bind(finished_days_ago)
            .execute(&su)
            .await
            .expect("seed retention run");
            mem::with_memory_tx(&wp, ws, move |conn| {
                Box::pin(async move { mem::record_run_window_reads(conn, id, &[m1]).await })
            })
            .await
            .expect("seed retention scope");
            id
        }
    };

    let expired_run = make_run("succeeded", Some(RUN_EVENT_RETENTION_DAYS + 1)).await;
    let recent_run = make_run("succeeded", Some((RUN_EVENT_RETENTION_DAYS - 1).max(1))).await;
    let active_run = make_run("running", None).await;

    let purged = worker_ok.purge_expired_run_read_scopes_once().await;
    assert!(purged >= 1, "expired run's rows must be purged");
    assert_eq!(
        scope_rows(&su, expired_run).await.len(),
        0,
        "run finished > {RUN_EVENT_RETENTION_DAYS} days ago must be purged"
    );
    assert_eq!(
        scope_rows(&su, recent_run).await.len(),
        1,
        "run finished < {RUN_EVENT_RETENTION_DAYS} days ago must stay"
    );
    assert_eq!(
        scope_rows(&su, active_run).await.len(),
        1,
        "in-progress run (finished_at IS NULL) must stay"
    );
}

// ===========================================================================
// 6. In-tx sabotage proofs (negative sample -> dropping the guard fails)
// ===========================================================================

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn sabotage_dropping_recording_or_guards_turns_checks_red() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    let fx = seed(&su).await;
    let wp = momo_worker_pool().await;

    let (m1, s1) = post_in(&wp, fx.ws, fx.hr, fx.alice, "사보타주 원문 1").await;
    let (m2, s2) = post_in(&wp, fx.ws, fx.hr, fx.alice, "사보타주 원문 2").await;
    let ev = vec![(m1, s1), (m2, s2)];
    let digest = write_digest_over(&wp, fx.ws, fx.hr, &ev, "사보타주 요약").await;
    let (trigger_m, _) = post_in(&wp, fx.ws, fx.dm, fx.alice, "@hermes 사보타주").await;

    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(run_id)
    .bind(fx.ws)
    .bind(fx.agent)
    .bind(fx.dm)
    .bind(trigger_m)
    .execute(&su)
    .await
    .expect("run");

    // (1) Sabotage: strip `mem_record_auto_serve_reads` call from `mem_record_serving` ->
    //     mem_serving succeeds, but mem_run_read_scope records 0 rows (RED).
    let orig_record: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_record_serving(uuid, uuid, uuid[], uuid[], integer, integer, integer, boolean)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("record def");
    assert!(
        orig_record.contains("mem_record_auto_serve_reads"),
        "real mem_record_serving must call mem_record_auto_serve_reads"
    );
    let stripped = orig_record.replace(
        "PERFORM public.mem_record_auto_serve_reads(p_run_id, v_digests, v_items);",
        "-- sabotaged",
    );
    assert_ne!(stripped, orig_record);

    let mut tx = su.begin().await.expect("tx");
    sqlx::raw_sql(&stripped)
        .execute(&mut *tx)
        .await
        .expect("apply sabotaged mem_record_serving");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(fx.ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("guc");
    sqlx::query("SET LOCAL ROLE momo_memory")
        .execute(&mut *tx)
        .await
        .expect("role");
    let _: Uuid =
        sqlx::query_scalar("SELECT mem_record_serving($1, $2, $3, '{}'::uuid[], 0, 1000, 50)")
            .bind(run_id)
            .bind(fx.alice)
            .bind(vec![digest])
            .fetch_one(&mut *tx)
            .await
            .expect("sabotaged record_serving");
    sqlx::query("RESET ROLE")
        .execute(&mut *tx)
        .await
        .expect("reset");
    let sabotaged_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mem_run_read_scope WHERE run_id = $1")
            .bind(run_id)
            .fetch_one(&mut *tx)
            .await
            .expect("count");
    tx.rollback().await.expect("rollback");
    assert_eq!(
        sabotaged_count, 0,
        "SABOTAGE PROOF 1: without mem_record_auto_serve_reads, scope count drops to 0"
    );

    // (2) Sabotage: remove `current_user = 'mem_definer'` from `ws_isolation` and grant SELECT to
    //     momo_app -> momo_app leaks the row (RED).
    let inserted = mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move { mem::record_run_window_reads(conn, run_id, &[m1]).await })
    })
    .await
    .expect("seed row");
    assert_eq!(inserted, 1);

    let mut tx = su.begin().await.expect("tx");
    sqlx::raw_sql(
        "DROP POLICY ws_isolation ON public.mem_run_read_scope; \
         CREATE POLICY ws_isolation ON public.mem_run_read_scope \
           USING (workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid) \
           WITH CHECK (workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid); \
         GRANT SELECT ON public.mem_run_read_scope TO momo_app;",
    )
    .execute(&mut *tx)
    .await
    .expect("sabotage policy");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(fx.ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("guc");
    sqlx::query("SET LOCAL ROLE momo_app")
        .execute(&mut *tx)
        .await
        .expect("role");
    let leaked: i64 = sqlx::query_scalar("SELECT count(*) FROM public.mem_run_read_scope")
        .fetch_one(&mut *tx)
        .await
        .expect("leaked");
    tx.rollback().await.expect("rollback");
    assert_eq!(
        leaked, 1,
        "SABOTAGE PROOF 2: without current_user = 'mem_definer' + REVOKE, momo_app reads the row"
    );
}
