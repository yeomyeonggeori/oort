//! #7353 / ADR-0196 증보 불변식 4 · ADR-0229 R55 · R56 · R57 — the worker's team-memory serving
//! (digests, items, topics, topic evidence, the serving receipt) passes one shared per-agent verdict
//! at its entry: an active agent, granted by a workspace admin, not revoked, not turned off by its
//! owner. Anything else serves nothing and records nothing.
//!
//! Real worker (`AgentWorker::drain_once`) and the worker's memory role (`momo_memory`) against an
//! isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test memory_team_memory_grant_serving_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `an_agent_without_a_live_grant_gets_no_team_memory_and_no_receipt` | drop `mem_run_team_memory_ok` from any serving entry (`mem_serve_candidates` · `mem_serve_gate` · `mem_serve_topics` · `mem_serve_topic_evidence` · `mem_record_serving`), or key it on anything but the run's own agent in this workspace |
//! | `a_granted_agent_is_served_as_before` | (control) a verdict that refuses a live grant |
//! | `removing_the_verdict_reopens_every_entry` | (sabotage proof) the verdict made always-true |
//! | `grant_rows_present_before_the_migration_rule_the_first_run` | a migration that rewrites grant rows, or a verdict that ignores revocation / the owner's switch |
//! | `every_entry_opens_the_default_only_when_told_so` | (#8222, MG-A15) an entry that opens step 5 for a caller of the old signature, or drops the new argument on the way to the verdict |
//! | `a_guest_narrows_the_default_exactly_as_a_grant` | (#8222, MG-A13) a default that skips a guest rule |
//! | `the_sql_verdict_matches_the_rust_verdict` | the SQL and Rust verdicts drifting apart |
//! | `the_verdict_and_the_grant_table_stay_locked` | `GRANT EXECUTE` on the verdict to anyone but `mem_definer`, `SECURITY DEFINER`, an unpinned `search_path`, write privileges on the grant table for `mem_definer`, any privilege for a runtime role |

use std::sync::Arc;

use momo_agent::memory as mem;
use momo_agent::memory_items::{self as mem_items, ItemOutcome, NewItem};
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::provider::{ChatProvider, MockChatProvider};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

/// The serving entry points this change gates, and the verdict itself.
const GATED: [&str; 6] = [
    "mem_run_team_memory_ok(",
    "mem_serve_candidates(",
    "mem_serve_gate(",
    "mem_serve_topics(",
    "mem_serve_topic_evidence(",
    "mem_record_serving(",
];

/// Opt-in only (`MOMO_TEST_REAPPLY_MIGRATION=1`): re-apply this change's migration (it is
/// idempotent) so a mutation of the file is what the tests see, even on a database that recorded
/// it as applied earlier. A plain run tests the definitions the database already has. Found by its
/// name, whatever number it lands under; refuses when a later migration redefines a gated function.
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
                .is_some_and(|n| n.ends_with("_mem_team_memory_grant_serving.sql"))
        })
        .expect("the #7353 migration");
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
        for f in GATED {
            assert!(
                !text.contains(&format!("FUNCTION {f}"))
                    && !text.contains(&format!("FUNCTION public.{f}")),
                "{} redefines {f}: re-applying the #7353 migration would downgrade it — drop the re-apply",
                later.display()
            );
        }
    }
    let sql = std::fs::read_to_string(&path).expect("read migration");
    sqlx::raw_sql(&sql)
        .execute(su)
        .await
        .expect("re-apply the #7353 migration");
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
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(ws_role)
    .execute(su)
    .await
    .expect("workspace_membership");
    id
}

async fn new_agent(su: &PgPool, ws: Uuid, name: &str, owner: Uuid) -> Uuid {
    let agent = new_member(su, ws, "agent", name, "member").await;
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50, $3)",
    )
    .bind(agent)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("agent");
    agent
}

async fn new_channel(su: &PgPool, ws: Uuid, members: &[Uuid]) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'private'::channel_kind, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(format!("c7353-{}", &id.simple().to_string()[..8]))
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
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member'::membership_role)",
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

// Grant rows written the way the admin / owner API writes them (the guard trigger checks the
// actors), one statement per transition.
async fn grant(su: &PgPool, ws: Uuid, agent: Uuid, admin: Uuid) {
    sqlx::query(
        "INSERT INTO agent_team_memory_grant (workspace_id, agent_member_id, granted_by_member_id, granted_at) \
         VALUES ($1, $2, $3, clock_timestamp()) \
         ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
           SET granted_by_member_id = EXCLUDED.granted_by_member_id, granted_at = EXCLUDED.granted_at, \
               revoked_by_member_id = NULL, revoked_at = NULL, updated_at = now()",
    )
    .bind(ws)
    .bind(agent)
    .bind(admin)
    .execute(su)
    .await
    .expect("grant team memory");
}

async fn revoke(su: &PgPool, ws: Uuid, agent: Uuid, admin: Uuid) {
    let n = sqlx::query(
        "UPDATE agent_team_memory_grant SET revoked_by_member_id = $3, revoked_at = clock_timestamp(), updated_at = now() \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .bind(admin)
    .execute(su)
    .await
    .expect("revoke team memory")
    .rows_affected();
    assert_eq!(n, 1, "revoke hits the grant row");
}

async fn owner_off(su: &PgPool, ws: Uuid, agent: Uuid, owner: Uuid) {
    let n = sqlx::query(
        "UPDATE agent_team_memory_grant \
            SET owner_opted_out = true, owner_opted_out_by = $3, owner_opted_out_at = clock_timestamp(), updated_at = now() \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .bind(owner)
    .execute(su)
    .await
    .expect("owner turns team memory off")
    .rows_affected();
    assert_eq!(n, 1, "opt-out hits the grant row");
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

/// A window digest written the way the summary worker writes it, over three fresh messages.
async fn write_digest(wp: &PgPool, ws: Uuid, channel: Uuid, author: Uuid, body: &str) -> Uuid {
    let mut evidence: Vec<(Uuid, i64)> = Vec::new();
    for n in 0..3 {
        evidence.push(post_in(wp, ws, channel, author, &format!("배포 일정 근거 {n}")).await);
    }
    let refs: Vec<mem::EvidenceRef> = evidence
        .iter()
        .map(|(id, seq)| mem::EvidenceRef {
            message_id: *id,
            seq: *seq,
            edited_at: None,
        })
        .collect();
    let (from, to) = (evidence.first().unwrap().1, evidence.last().unwrap().1);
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

/// A team-memory item written the way the worker writes it, resting on the digest's evidence.
async fn add_item(su: &PgPool, wp: &PgPool, ws: Uuid, digest: Uuid, body: &str) -> Uuid {
    let evidence: Vec<Uuid> = sqlx::query_scalar(
        "SELECT message_id FROM mem_evidence WHERE digest_id = $1 ORDER BY message_id LIMIT 2",
    )
    .bind(digest)
    .fetch_all(su)
    .await
    .expect("digest evidence");
    let item = NewItem {
        kind: "decision",
        body: body.to_string(),
        subject_key: None,
        evidence,
        confidence: 0.8,
        ephemeral: false,
    };
    let outcome = mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move { mem_items::add_item(conn, digest, &item, "test-model").await })
    })
    .await
    .expect("add item");
    match outcome {
        ItemOutcome::Added(id) => id,
        other => panic!("expected a new item, got {other:?}"),
    }
}

/// A topic holding `item`, with a summary, as the topic pass writes it.
async fn add_topic(su: &PgPool, ws: Uuid, channel: Uuid, item: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_topic (id, workspace_id, channel_id, depth, label, label_key, created_by_item_id) \
         VALUES ($1, $2, $3, 0, '배포 일정', $4, $5)",
    )
    .bind(id)
    .bind(ws)
    .bind(channel)
    .bind(format!("deploy-{}", &id.simple().to_string()[..6]))
    .bind(item)
    .execute(su)
    .await
    .expect("mem_topic");
    sqlx::query("UPDATE mem_item SET topic_id = $1 WHERE id = $2")
        .bind(id)
        .bind(item)
        .execute(su)
        .await
        .expect("assign topic");
    sqlx::query(
        "INSERT INTO mem_topic_summary (topic_id, workspace_id, channel_id, body, item_ids, item_hash, prompt_version) \
         VALUES ($1, $2, $3, '배포는 금요일로 정했다', $4, $5, 'topic-v1')",
    )
    .bind(id)
    .bind(ws)
    .bind(channel)
    .bind(vec![item])
    .bind(format!("sum-{}", id.simple()))
    .execute(su)
    .await
    .expect("mem_topic_summary");
    id
}

/// A run of `agent` that `author` called in `channel` (trigger message, no worker job).
async fn direct_run(
    su: &PgPool,
    wp: &PgPool,
    ws: Uuid,
    agent: Uuid,
    channel: Uuid,
    author: Uuid,
) -> Uuid {
    let (trigger, _) = post_in(wp, ws, channel, author, "@hermes 배포 일정 알려줘").await;
    let run = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(run)
    .bind(ws)
    .bind(agent)
    .bind(channel)
    .bind(trigger)
    .execute(su)
    .await
    .expect("agent_run");
    run
}

/// A mention turn: message, run and outbox job exactly as the send path writes them.
async fn enqueue_turn(wp: &PgPool, ws: Uuid, agent: Uuid, channel: Uuid, author: Uuid) -> Uuid {
    let body = "@hermes 배포 일정 알려줘".to_string();
    with_tenant_tx(wp, ws, move |conn| {
        Box::pin(async move {
            let trigger =
                send_message_in_tx(conn, ws, NewMessage::text(channel, author, body.clone()))
                    .await?;
            let created = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: channel,
                    trigger: RunTrigger::Mention {
                        message_id: trigger.message.id,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({"schema": "momo.agent_run.input.v0", "surface": "mention", "prompt": body}),
                },
            )
            .await?;
            let payload = json!({
                "run_id": created.id,
                "workspace_id": ws,
                "channel_id": channel,
                "agent_member_id": agent,
                "author_member_id": author,
                "trigger_message_id": trigger.message.id,
                "trigger_message_seq": trigger.message.seq,
                "model": "hermes-agent",
                "prompt": body,
                "recent_messages": [{
                    "message_id": trigger.message.id,
                    "channel_id": channel,
                    "seq": trigger.message.seq,
                    "author_member_id": author,
                    "author_kind": "human",
                    "author_display": "사람",
                    "type": "text",
                    "body": body,
                }],
                "max_output_tokens": 512,
                "delivery": "worker",
                "created_from": "server.message_send.agent_mention.v0",
            });
            emit_outbox(&mut *conn, ws, OutboxKind::AgentJob, "publish", &payload, Some(agent))
                .await
                .map_err(momo_db::DbError::from)?;
            Ok(created.id)
        })
    })
    .await
    .expect("enqueue a mention turn")
}

fn config() -> WorkerConfig {
    let mut config =
        WorkerConfig::for_target(database_url()).with_env_bearer("sk-conformance-7353-team");
    config.claim_batch_size = 10;
    config.utc_offset_minutes = 0;
    config
}

/// One turn through the real worker: the first prompt it sent to the model and the run's receipt
/// (digest ids, item ids), if any.
async fn drain_turn(
    su: &PgPool,
    wp: &PgPool,
    ws: Uuid,
    agent: Uuid,
    channel: Uuid,
    author: Uuid,
) -> (String, Option<(Vec<Uuid>, Vec<Uuid>)>) {
    drain_turn_with(config(), su, wp, ws, agent, channel, author).await
}

#[allow(clippy::too_many_arguments)]
async fn drain_turn_with(
    config: WorkerConfig,
    su: &PgPool,
    wp: &PgPool,
    ws: Uuid,
    agent: Uuid,
    channel: Uuid,
    author: Uuid,
) -> (String, Option<(Vec<Uuid>, Vec<Uuid>)>) {
    let provider = Arc::new(MockChatProvider::echo());
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        config,
    );
    let run = enqueue_turn(wp, ws, agent, channel, author).await;
    worker.drain_once().await.expect("drain");
    let prompt = provider
        .calls()
        .first()
        .map(|c| {
            c.messages
                .iter()
                .map(|m| format!("[{}] {}", m.role, m.content))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    assert!(!prompt.is_empty(), "the turn reached the model");
    let receipt = sqlx::query("SELECT digest_ids, item_ids FROM mem_serving WHERE run_id = $1")
        .bind(run)
        .fetch_optional(su)
        .await
        .expect("receipt")
        .map(|r| (r.get("digest_ids"), r.get("item_ids")));
    (prompt, receipt)
}

/// What every gated entry answers for `run`, as the worker's memory role (`momo_memory`) sees it.
#[derive(Debug, Default, PartialEq)]
struct Served {
    /// `mem_serve_candidates` rows (a row with a NULL digest still counts: it would make a receipt).
    candidate_rows: usize,
    digests: Vec<Uuid>,
    withheld: i32,
    items: Vec<Uuid>,
    /// `mem_serve_items_fused` without a vector (the keyword side only).
    fused: Vec<Uuid>,
    query: Option<String>,
    topics: Vec<Uuid>,
    evidence: usize,
    /// SQLSTATE `mem_record_serving` refused with, `None` when it wrote a receipt.
    record_refused: Option<String>,
    receipts: i64,
}

impl Served {
    fn is_nothing(&self) -> bool {
        self.candidate_rows == 0
            && self.digests.is_empty()
            && self.withheld == 0
            && self.items.is_empty()
            && self.fused.is_empty()
            && self.query.is_none()
            && self.topics.is_empty()
            && self.evidence == 0
            && self.record_refused.is_some()
            && self.receipts == 0
    }
}

struct Probe {
    ws: Uuid,
    run: Uuid,
    requester: Uuid,
    digest: Uuid,
    item: Uuid,
    topic: Uuid,
}

async fn savepoint(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, sql: &str) {
    sqlx::query(sql).execute(&mut **tx).await.expect(sql);
}

/// Every gated entry inside `tx` (rolled back by the caller), as `momo_memory`, by the signatures a
/// server that does not know the workspace default calls (#8222).
async fn served_in(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, p: &Probe) -> Served {
    served_in_told(tx, p, None).await
}

/// `told`: `None` calls the old signatures; `Some(_)` the new ones with "may the default count".
async fn served_in_told(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    p: &Probe,
    told: Option<bool>,
) -> Served {
    let last = told.map(|told| format!(", {told}")).unwrap_or_default();
    // The two topic entries have an optional argument before the new one.
    let topic_last = told
        .map(|told| format!(", false, {told}"))
        .unwrap_or_default();
    sqlx::query("SET LOCAL ROLE momo_memory")
        .execute(&mut **tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(p.ws.to_string())
        .execute(&mut **tx)
        .await
        .unwrap();
    let rows = sqlx::query(&format!(
        "SELECT digest_id, withheld_count FROM mem_serve_candidates($1, NULL, 50, 3000{last})",
    ))
    .bind(p.run)
    .fetch_all(&mut **tx)
    .await
    .expect("mem_serve_candidates");
    let mut out = Served {
        candidate_rows: rows.len(),
        digests: rows
            .iter()
            .filter_map(|r| r.get::<Option<Uuid>, _>("digest_id"))
            .collect(),
        withheld: rows.first().map(|r| r.get("withheld_count")).unwrap_or(0),
        ..Served::default()
    };
    out.items = sqlx::query_scalar(&format!(
        "SELECT item_id FROM mem_serve_items($1, 20, 600{last})"
    ))
    .bind(p.run)
    .fetch_all(&mut **tx)
    .await
    .expect("mem_serve_items");
    out.fused = sqlx::query_scalar(&format!(
        "SELECT item_id FROM mem_serve_items_fused($1, 20, 600, NULL, NULL, 0.3, 0.05{last})"
    ))
    .bind(p.run)
    .fetch_all(&mut **tx)
    .await
    .expect("mem_serve_items_fused");
    out.query = sqlx::query_scalar(&format!("SELECT mem_serve_query($1{last})"))
        .bind(p.run)
        .fetch_one(&mut **tx)
        .await
        .expect("mem_serve_query");
    out.topics = sqlx::query_scalar(&format!(
        "SELECT topic_id FROM mem_serve_topics($1, 10{topic_last})"
    ))
    .bind(p.run)
    .fetch_all(&mut **tx)
    .await
    .expect("mem_serve_topics");
    let evidence: Vec<Uuid> = sqlx::query_scalar(&format!(
        "SELECT message_id FROM mem_serve_topic_evidence($1, $2, NULL, NULL{topic_last})"
    ))
    .bind(p.run)
    .bind(p.topic)
    .fetch_all(&mut **tx)
    .await
    .expect("mem_serve_topic_evidence");
    out.evidence = evidence.len();
    // The receipt, behind a savepoint so a refusal does not end the transaction.
    savepoint(tx, "SAVEPOINT rec").await;
    let recorded = sqlx::query_scalar::<_, Uuid>(&format!(
        "SELECT mem_record_serving($1, $2, $3, $4, 0, 1000, 10{last})"
    ))
    .bind(p.run)
    .bind(p.requester)
    .bind(vec![p.digest])
    .bind(vec![p.item])
    .fetch_one(&mut **tx)
    .await;
    out.record_refused = match recorded {
        Ok(_) => {
            savepoint(tx, "RELEASE SAVEPOINT rec").await;
            None
        }
        Err(e) => {
            savepoint(tx, "ROLLBACK TO SAVEPOINT rec").await;
            Some(
                e.as_database_error()
                    .and_then(|d| d.code().map(|c| c.to_string()))
                    .unwrap_or_else(|| format!("{e}")),
            )
        }
    };
    // An empty receipt (nothing served, nothing withheld) is refused too: no receipt at all.
    savepoint(tx, "SAVEPOINT empty").await;
    let empty = sqlx::query_scalar::<_, Uuid>(&format!(
        "SELECT mem_record_serving($1, $2, '{{}}', '{{}}', 1, 1000, 0{last})"
    ))
    .bind(p.run)
    .bind(p.requester)
    .fetch_one(&mut **tx)
    .await;
    match empty {
        Ok(_) => savepoint(tx, "RELEASE SAVEPOINT empty").await,
        Err(_) => savepoint(tx, "ROLLBACK TO SAVEPOINT empty").await,
    }
    sqlx::query("RESET ROLE").execute(&mut **tx).await.unwrap();
    out.receipts = sqlx::query_scalar("SELECT count(*) FROM mem_serving WHERE run_id = $1")
        .bind(p.run)
        .fetch_one(&mut **tx)
        .await
        .expect("receipts");
    out
}

async fn served(su: &PgPool, p: &Probe) -> Served {
    served_told(su, p, None).await
}

async fn served_told(su: &PgPool, p: &Probe, told: Option<bool>) -> Served {
    let mut tx = su.begin().await.unwrap();
    let out = served_in_told(&mut tx, p, told).await;
    tx.rollback().await.unwrap();
    out
}

/// The case under test for one agent.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Grant {
    Live,
    NoRow,
    Revoked,
    OwnerOff,
    /// A live grant in another workspace (and on a sibling agent in this one); none for this agent.
    Elsewhere,
}

const DIGEST: &str = "카나리아-팀기억 요약: 배포는 금요일";

/// One workspace: ada (owner), alice (member, the agent's owner and the caller), the agent, a
/// private room with a digest, an item resting on it and a topic holding the item.
struct Fx {
    ws: Uuid,
    alice: Uuid,
    agent: Uuid,
    room: Uuid,
    digest: Uuid,
    item: Uuid,
    topic: Uuid,
}

async fn seed(su: &PgPool, wp: &PgPool, case: Grant) -> Fx {
    let ws = new_workspace(su, "w7353").await;
    let ada = new_member(su, ws, "human", "에이다", "owner").await;
    let alice = new_member(su, ws, "human", "앨리스", "member").await;
    let agent = new_agent(su, ws, "hermes", alice).await;
    let room = new_channel(su, ws, &[alice, agent]).await;
    let digest = write_digest(wp, ws, room, alice, DIGEST).await;
    let item = add_item(su, wp, ws, digest, "배포 일정은 금요일로 정했다").await;
    let topic = add_topic(su, ws, room, item).await;
    match case {
        Grant::Live => grant(su, ws, agent, ada).await,
        Grant::NoRow => {}
        Grant::Revoked => {
            grant(su, ws, agent, ada).await;
            revoke(su, ws, agent, ada).await;
        }
        Grant::OwnerOff => {
            grant(su, ws, agent, ada).await;
            owner_off(su, ws, agent, alice).await;
        }
        Grant::Elsewhere => {
            let sibling = new_agent(su, ws, "sibling", alice).await;
            grant(su, ws, sibling, ada).await;
            let ws2 = new_workspace(su, "w7353-other").await;
            let ada2 = new_member(su, ws2, "human", "에이다2", "owner").await;
            let bot2 = new_agent(su, ws2, "hermes2", ada2).await;
            grant(su, ws2, bot2, ada2).await;
        }
    }
    Fx {
        ws,
        alice,
        agent,
        room,
        digest,
        item,
        topic,
    }
}

async fn probe(su: &PgPool, wp: &PgPool, fx: &Fx) -> Probe {
    Probe {
        ws: fx.ws,
        run: direct_run(su, wp, fx.ws, fx.agent, fx.room, fx.alice).await,
        requester: fx.alice,
        digest: fx.digest,
        item: fx.item,
        topic: fx.topic,
    }
}

fn assert_served_as_before(got: &Served, fx: &Fx, what: &str) {
    assert_eq!(
        got.digests,
        vec![fx.digest],
        "{what}: the room's digest rides"
    );
    assert!(
        got.items.contains(&fx.item),
        "{what}: the item rides: {got:?}"
    );
    assert!(
        got.fused.contains(&fx.item),
        "{what}: the fused item read rides: {got:?}"
    );
    assert!(got.query.is_some(), "{what}: the item gate is open");
    assert_eq!(got.topics, vec![fx.topic], "{what}: the topic is listed");
    assert!(got.evidence > 0, "{what}: the topic evidence opens");
    assert_eq!(got.record_refused, None, "{what}: the receipt is written");
    assert_eq!(got.receipts, 1, "{what}: exactly one receipt");
}

// --- tests ---------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_agent_without_a_live_grant_gets_no_team_memory_and_no_receipt() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    let wp = momo_worker_pool().await;
    for case in [
        Grant::NoRow,
        Grant::Revoked,
        Grant::OwnerOff,
        Grant::Elsewhere,
    ] {
        settle_residual_worker_jobs(&su).await;
        let fx = seed(&su, &wp, case).await;
        // The real worker: nothing in the prompt, no receipt.
        let (prompt, receipt) = drain_turn(&su, &wp, fx.ws, fx.agent, fx.room, fx.alice).await;
        assert!(
            !prompt.contains("카나리아"),
            "{case:?}: team memory rode the answer:\n{prompt}"
        );
        assert_eq!(receipt, None, "{case:?}: a serving receipt was written");
        // Every gated entry, on the worker's memory role.
        let got = served(&su, &probe(&su, &wp, &fx).await).await;
        eprintln!("{case:?}: {got:?}");
        assert!(got.is_nothing(), "{case:?}: served {got:?}");
        assert_eq!(
            got.record_refused.as_deref(),
            Some("42501"),
            "{case:?}: the receipt is refused by the verdict"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_granted_agent_is_served_as_before() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    settle_residual_worker_jobs(&su).await;
    let wp = momo_worker_pool().await;
    let fx = seed(&su, &wp, Grant::Live).await;
    let (prompt, receipt) = drain_turn(&su, &wp, fx.ws, fx.agent, fx.room, fx.alice).await;
    assert!(
        prompt.contains(DIGEST),
        "the digest rides the answer:\n{prompt}"
    );
    let (digests, _) = receipt.expect("a receipt");
    assert_eq!(digests, vec![fx.digest]);
    let got = served(&su, &probe(&su, &wp, &fx).await).await;
    assert_served_as_before(&got, &fx, "live grant");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn removing_the_verdict_reopens_every_entry() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    settle_residual_worker_jobs(&su).await;
    let wp = momo_worker_pool().await;
    let fx = seed(&su, &wp, Grant::NoRow).await;
    let p = probe(&su, &wp, &fx).await;
    assert!(served(&su, &p).await.is_nothing(), "good state: nothing");

    // Make the one verdict always true inside a transaction: every entry reopens at once, so the
    // verdict is the only wall and every entry stands on it.
    let mut tx = su.begin().await.unwrap();
    let def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_run_team_memory_ok(uuid,boolean)'::regprocedure)",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let needle = "public.mem_agent_memory_verdict(";
    assert_eq!(def.matches(needle).count(), 1, "needle {needle}");
    let opened = def.replace("SELECT COALESCE((", "SELECT true OR COALESCE((");
    assert_ne!(opened, def, "the verdict body has the expected shape");
    sqlx::query(&opened)
        .execute(&mut *tx)
        .await
        .expect("redefine");
    let leaked = served_in(&mut tx, &p).await;
    tx.rollback().await.unwrap();
    eprintln!("RED verdict removed: {leaked:?}");
    assert_served_as_before(&leaked, &fx, "verdict removed");
}

/// Grant rows that were already in the database (live, never granted, revoked, turned off by the
/// owner, revoked and granted again) decide the very first serving after this migration.
/// Two-phase on a database without this migration: `MOMO_TEST_GRANT_UPGRADE=seed` writes the
/// fixture and stops; apply the migration; `MOMO_TEST_GRANT_UPGRADE=check` judges the newest
/// fixture. Unset: seed, (re-apply when asked), check.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn grant_rows_present_before_the_migration_rule_the_first_run() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;
    let phase = std::env::var("MOMO_TEST_GRANT_UPGRADE").unwrap_or_default();
    const NAMES: [(&str, bool); 5] = [
        ("u-live", true),
        ("u-none", false),
        ("u-revoked", false),
        ("u-off", false),
        ("u-regranted", true),
    ];
    if phase != "check" {
        let ws = new_workspace(&su, "u7353").await;
        let ada = new_member(&su, ws, "human", "에이다", "owner").await;
        let alice = new_member(&su, ws, "human", "앨리스", "member").await;
        let mut agents = Vec::new();
        for (name, _) in NAMES {
            agents.push(new_agent(&su, ws, name, alice).await);
        }
        let mut room_members = vec![alice];
        room_members.extend(&agents);
        let room = new_channel(&su, ws, &room_members).await;
        let digest = write_digest(&wp, ws, room, alice, DIGEST).await;
        let item = add_item(&su, &wp, ws, digest, "배포 일정은 금요일로 정했다").await;
        add_topic(&su, ws, room, item).await;
        grant(&su, ws, agents[0], ada).await;
        grant(&su, ws, agents[2], ada).await;
        revoke(&su, ws, agents[2], ada).await;
        grant(&su, ws, agents[3], ada).await;
        owner_off(&su, ws, agents[3], alice).await;
        grant(&su, ws, agents[4], ada).await;
        revoke(&su, ws, agents[4], ada).await;
        grant(&su, ws, agents[4], ada).await;
        for agent in &agents {
            direct_run(&su, &wp, ws, *agent, room, alice).await;
        }
        if phase == "seed" {
            eprintln!("seeded upgrade fixture in workspace {ws}");
            return;
        }
    }
    let ws: Uuid = sqlx::query_scalar(
        "SELECT id FROM workspace WHERE slug LIKE 'u7353-%' ORDER BY created_at DESC LIMIT 1",
    )
    .fetch_one(&su)
    .await
    .expect("the upgrade fixture");
    let rows_before: Vec<String> = sqlx::query_scalar(
        "SELECT row_to_json(g)::text FROM agent_team_memory_grant g WHERE workspace_id = $1 ORDER BY agent_member_id",
    )
    .bind(ws)
    .fetch_all(&su)
    .await
    .unwrap();
    reapply_this_migration(&su).await;
    let rows_after: Vec<String> = sqlx::query_scalar(
        "SELECT row_to_json(g)::text FROM agent_team_memory_grant g WHERE workspace_id = $1 ORDER BY agent_member_id",
    )
    .bind(ws)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        rows_before, rows_after,
        "the migration leaves grant rows as they were"
    );
    assert_eq!(
        rows_after.len(),
        4,
        "four agents have a grant row, one never had one"
    );
    for (name, allowed) in NAMES {
        let row = sqlx::query(
            "SELECT r.id AS run, m.author_member_id AS requester, d.id AS digest, i.id AS item, t.id AS topic \
               FROM agent_run r \
               JOIN member a ON a.id = r.agent_member_id AND a.workspace_id = r.workspace_id \
               JOIN message m ON m.id = r.trigger_message_id \
               JOIN mem_digest d ON d.workspace_id = r.workspace_id AND d.channel_id = r.channel_id \
               JOIN mem_item i ON i.workspace_id = r.workspace_id AND i.channel_id = r.channel_id \
               JOIN mem_topic t ON t.workspace_id = r.workspace_id AND t.channel_id = r.channel_id \
              WHERE r.workspace_id = $1 AND a.display_name = $2",
        )
        .bind(ws)
        .bind(name)
        .fetch_one(&su)
        .await
        .expect("the fixture run");
        let p = Probe {
            ws,
            run: row.get("run"),
            requester: row.get("requester"),
            digest: row.get("digest"),
            item: row.get("item"),
            topic: row.get("topic"),
        };
        let got = served(&su, &p).await;
        eprintln!("{name}: {got:?}");
        if allowed {
            assert_eq!(got.digests, vec![p.digest], "{name}: served");
            assert_eq!(got.topics, vec![p.topic], "{name}: topic listed");
            assert!(got.items.contains(&p.item), "{name}: item served");
            assert_eq!(got.record_refused, None, "{name}: receipt written");
        } else {
            assert!(got.is_nothing(), "{name}: served {got:?}");
        }
    }
}

/// Put `fx`'s agent on the closed list (the same server's Hermes) and turn the workspace default on.
/// Nobody grants the agent.
async fn read_by_default(su: &PgPool, fx: &Fx) {
    sqlx::query(
        "UPDATE agent SET base_url = 'https://cohosted-agent.invalid/v1', classification = 'team', \
                classification_status = 'classified', classification_source = 'team_registration', \
                classification_pending_reason = NULL, classified_at = now() WHERE member_id = $1",
    )
    .bind(fx.agent)
    .execute(su)
    .await
    .expect("the same server's Hermes");
    sqlx::query(
        "INSERT INTO workspace_agent_memory_default (workspace_id, default_on, set_by_member_id, set_place) \
         SELECT workspace_id, true, member_id, 'settings' FROM workspace_membership \
          WHERE workspace_id = $1 AND role = 'owner' LIMIT 1",
    )
    .bind(fx.ws)
    .execute(su)
    .await
    .expect("the workspace default");
}

/// The entries `served_in` does not cover: the check before publishing, the tools gate and a search.
/// `(scope still valid, tools gate code, tool rows)`.
async fn other_entries(
    su: &PgPool,
    p: &Probe,
    agent: Uuid,
    room: Uuid,
    told: Option<bool>,
) -> (bool, String, usize) {
    let last = told.map(|told| format!(", {told}")).unwrap_or_default();
    let mut tx = su.begin().await.unwrap();
    // What the run already read: one digest of the room, as automatic serving records it.
    sqlx::query(
        "INSERT INTO mem_run_read_scope (workspace_id, run_id, kind, ref_id, channel_id, source) \
         VALUES ($1, $2, 'digest', $3, $4, 'auto_serve')",
    )
    .bind(p.ws)
    .bind(p.run)
    .bind(p.digest)
    .bind(room)
    .execute(&mut *tx)
    .await
    .expect("read scope");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(p.ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE momo_memory")
        .execute(&mut *tx)
        .await
        .unwrap();
    let valid = sqlx::query_scalar(&format!("SELECT mem_run_read_scope_valid($1, $2{last})"))
        .bind(p.run)
        .bind(room)
        .fetch_one(&mut *tx)
        .await
        .expect("mem_run_read_scope_valid");
    let code = sqlx::query_scalar(&format!(
        "SELECT code FROM mem_run_read_tools_gate($1, true, false, NULL{last})"
    ))
    .bind(p.run)
    .fetch_one(&mut *tx)
    .await
    .expect("mem_run_read_tools_gate");
    let rows: Vec<Option<serde_json::Value>> = sqlx::query_scalar(&format!(
        "SELECT entry FROM mem_tool_candidates($1, $2, $3, true, 'oort_memory_search', '배포', NULL, NULL, NULL{last})"
    ))
    .bind(p.run)
    .bind(room)
    .bind(agent)
    .fetch_all(&mut *tx)
    .await
    .expect("mem_tool_candidates");
    tx.rollback().await.unwrap();
    (valid, code, rows.into_iter().flatten().count())
}

/// #8222 (ADR-0196 MG9 · MG10, MG-A15): an agent that reads only by the workspace default gets nothing
/// from any entry called the old way or told "no", everything from the same entry told "yes" — and a
/// direct grant is served the same whatever the entry is told. The Agent Port entry is measured by
/// `momo-server` `workspace_agent_memory_default_pg`: the default never reaches an external agent.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn every_entry_opens_the_default_only_when_told_so() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;
    let closed = (false, "team_memory_not_granted".to_string(), 0);
    let open = (true, "allowed".to_string(), 1);

    let fx = seed(&su, &wp, Grant::NoRow).await;
    read_by_default(&su, &fx).await;
    let p = probe(&su, &wp, &fx).await;
    for told in [None, Some(false)] {
        let got = served_told(&su, &p, told).await;
        assert!(got.is_nothing(), "told {told:?}: {got:?}");
        assert_eq!(
            got.record_refused.as_deref(),
            Some("42501"),
            "told {told:?}"
        );
        assert_eq!(
            other_entries(&su, &p, fx.agent, fx.room, told).await,
            closed,
            "told {told:?}"
        );
    }
    let got = served_told(&su, &p, Some(true)).await;
    assert_served_as_before(&got, &fx, "the default, told so");
    assert_eq!(
        other_entries(&su, &p, fx.agent, fx.room, Some(true)).await,
        open
    );

    // The real worker: the operator's switch is what it tells every entry of a turn.
    for enabled in [false, true] {
        let mut config = config();
        config.memory.operator_switches.agent_default_enabled = enabled;
        let (prompt, receipt) =
            drain_turn_with(config, &su, &wp, fx.ws, fx.agent, fx.room, fx.alice).await;
        assert_eq!(
            prompt.contains(DIGEST),
            enabled,
            "switch {enabled}:\n{prompt}"
        );
        assert_eq!(receipt.is_some(), enabled, "switch {enabled}");
    }

    let fx = seed(&su, &wp, Grant::Live).await;
    let p = probe(&su, &wp, &fx).await;
    for told in [None, Some(false), Some(true)] {
        let got = served_told(&su, &p, told).await;
        assert_served_as_before(&got, &fx, &format!("a direct grant, told {told:?}"));
        assert_eq!(
            other_entries(&su, &p, fx.agent, fx.room, told).await,
            open,
            "told {told:?}"
        );
    }
}

/// #8222 (ADR-0196 MG4, MG-A13): what a guest's presence or a guest's call cuts is cut the same whether
/// the agent reads by the workspace default or by a grant.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_guest_narrows_the_default_exactly_as_a_grant() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;
    let fx = seed(&su, &wp, Grant::NoRow).await;
    read_by_default(&su, &fx).await;
    let ada: Uuid = sqlx::query_scalar(
        "SELECT member_id FROM workspace_membership WHERE workspace_id = $1 AND role = 'owner'",
    )
    .bind(fx.ws)
    .fetch_one(&su)
    .await
    .expect("owner");
    // A second room of the caller's, so "outside the answer channel" has something to count.
    let elsewhere = new_channel(&su, fx.ws, &[fx.alice]).await;
    write_digest(&wp, fx.ws, elsewhere, fx.alice, "다른 방의 요약").await;

    // (what the room looks like, who calls) -> a run, measured both ways below.
    let mut runs = vec![("no guest", probe(&su, &wp, &fx).await)];
    let guest = new_member(&su, fx.ws, "human", "손님", "guest").await;
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'guest'::membership_role)",
    )
    .bind(fx.ws)
    .bind(fx.room)
    .bind(guest)
    .execute(&su)
    .await
    .expect("guest joins");
    let floor = |from: Option<i64>| {
        let su = su.clone();
        let room = fx.room;
        async move {
            sqlx::query("UPDATE membership SET history_from_seq = $3 WHERE channel_id = $1 AND member_id = $2")
                .bind(room)
                .bind(guest)
                .bind(from)
                .execute(&su)
                .await
                .expect("history floor");
        }
    };
    let by_guest = Probe {
        run: direct_run(&su, &wp, fx.ws, fx.agent, fx.room, guest).await,
        requester: guest,
        ..probe(&su, &wp, &fx).await
    };
    runs.push(("a guest in the room", probe(&su, &wp, &fx).await));
    runs.push(("a guest calls", by_guest));

    let measure = |told: Option<bool>| {
        let (su, runs, fx) = (&su, &runs, &fx);
        let floor = &floor;
        async move {
            let mut out = Vec::new();
            // The guest sees the room from the start, then only from after the digest's messages.
            for from in [None, Some(1_000)] {
                floor(from).await;
                for (label, p) in runs {
                    let got = served_told(su, p, told).await;
                    let rest = other_entries(su, p, fx.agent, fx.room, told).await;
                    out.push((from, *label, got, rest));
                }
            }
            out
        }
    };
    let by_default = measure(Some(true)).await;
    grant(&su, fx.ws, fx.agent, ada).await;
    // Granted by hand, asked the old way: today's answer.
    let by_grant = measure(None).await;
    assert_eq!(by_default, by_grant);
    // The guest rules did cut something, and not everything.
    let digests: Vec<usize> = by_default
        .iter()
        .map(|(_, _, got, _)| got.digests.len())
        .collect();
    eprintln!("digests per case: {digests:?}");
    assert!(
        digests.contains(&0) && digests.iter().any(|n| *n > 0),
        "{digests:?}"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_sql_verdict_matches_the_rust_verdict() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;
    for (case, want) in [
        (Grant::Live, true),
        (Grant::NoRow, false),
        (Grant::Revoked, false),
        (Grant::OwnerOff, false),
        (Grant::Elsewhere, false),
    ] {
        let fx = seed(&su, &wp, case).await;
        let run = direct_run(&su, &wp, fx.ws, fx.agent, fx.room, fx.alice).await;
        let (ws, agent) = (fx.ws, fx.agent);
        let rust = with_tenant_tx(&app, ws, move |conn| {
            Box::pin(async move {
                momo_agent::team_memory_grant::can_agent_read_team_memory_in_tx(
                    conn, ws, agent, true,
                )
                .await
            })
        })
        .await
        .expect("rust verdict");
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SET LOCAL ROLE mem_definer")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let sql: bool = sqlx::query_scalar("SELECT mem_run_team_memory_ok($1)")
            .bind(run)
            .fetch_one(&mut *tx)
            .await
            .expect("sql verdict");
        tx.rollback().await.unwrap();
        assert_eq!((sql, rust), (want, want), "{case:?}: SQL and Rust verdicts");
    }
    // An inactive agent with a live grant: both refuse.
    let fx = seed(&su, &wp, Grant::Live).await;
    let run = direct_run(&su, &wp, fx.ws, fx.agent, fx.room, fx.alice).await;
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
        .bind(fx.agent)
        .execute(&su)
        .await
        .expect("disable the agent");
    let (ws, agent) = (fx.ws, fx.agent);
    let rust = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            momo_agent::team_memory_grant::can_agent_read_team_memory_in_tx(conn, ws, agent, true)
                .await
        })
    })
    .await
    .expect("rust verdict");
    let mut tx = su.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE mem_definer")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let sql: bool = sqlx::query_scalar("SELECT mem_run_team_memory_ok($1)")
        .bind(run)
        .fetch_one(&mut *tx)
        .await
        .expect("sql verdict");
    tx.rollback().await.unwrap();
    assert_eq!((sql, rust), (false, false), "inactive agent");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_verdict_and_the_grant_table_stay_locked() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    let f = "public.mem_run_team_memory_ok(uuid,boolean)";
    let row = sqlx::query(
        "SELECT p.prosecdef, coalesce(array_to_string(p.proconfig, ','), '') AS cfg \
           FROM pg_proc p WHERE p.oid = $1::regprocedure",
    )
    .bind(f)
    .fetch_one(&su)
    .await
    .expect("the verdict exists");
    assert!(
        !row.get::<bool, _>("prosecdef"),
        "the verdict is SECURITY INVOKER"
    );
    assert!(
        row.get::<String, _>("cfg")
            .contains("search_path=pg_catalog, public, pg_temp"),
        "the verdict pins its search_path"
    );
    let executors: Vec<String> = sqlx::query_scalar(
        "SELECT r.rolname::text FROM pg_roles r \
          WHERE NOT r.rolsuper AND has_function_privilege(r.oid, $1::regprocedure, 'EXECUTE') \
          ORDER BY 1",
    )
    .bind(f)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        executors,
        vec!["mem_definer".to_string()],
        "only mem_definer runs the verdict"
    );
    let public_exec: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a \
          WHERE p.oid = $1::regprocedure AND a.grantee = 0)",
    )
    .bind(f)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(!public_exec, "PUBLIC cannot run the verdict");
    // mem_definer reads the grant table and nothing more; runtime roles still hold nothing.
    for (role, want_select) in [
        ("mem_definer", true),
        ("momo_memory", false),
        ("momo_worker", false),
        ("momo_relay", false),
        ("momo_notifier", false),
        ("momo_helper_read", false),
    ] {
        for (privilege, want) in [
            ("SELECT", want_select),
            ("INSERT", false),
            ("UPDATE", false),
            ("DELETE", false),
            ("TRUNCATE", false),
        ] {
            let has: Option<bool> = sqlx::query_scalar(
                "SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) \
                        THEN has_table_privilege($1, 'public.agent_team_memory_grant', $2) END",
            )
            .bind(role)
            .bind(privilege)
            .fetch_one(&su)
            .await
            .unwrap();
            if let Some(has) = has {
                assert_eq!(has, want, "{role} {privilege} on agent_team_memory_grant");
            }
        }
    }
}
