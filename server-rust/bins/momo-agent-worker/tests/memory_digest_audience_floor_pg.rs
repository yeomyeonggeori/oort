//! #7352 / ADR-0196 audience rule — channel digests on an agent answer follow the same audience
//! floor and guest rule as team-memory items.
//!
//! Real worker (`AgentWorker::drain_once`, its memory connection with an empty
//! `app.requester_member_id`) against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test memory_digest_audience_floor_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `digests_before_the_room_floor_never_ride_and_leave_no_receipt` | drop `mem_answer_floor_ok` from `mem_serve_candidates` (served or counted as withheld → a receipt) or from `mem_digest_audience_ok` (served; `mem_record_serving` accepts) |
//! | `a_guest_one_to_one_dm_never_widens_to_other_channel_digests` | drop `mem_answer_guest_in_audience` from `mem_digest_audience_ok` |
//! | `a_room_without_floors_and_the_human_read_path_are_unchanged` | (control) any change to the floor-free room or to the HTTP read policy |
//! | `removing_the_shared_predicate_reopens_the_hole` | (sabotage proof) the shared predicate calls in `mem_digest_audience_ok` / `mem_serve_candidates` / `mem_item_audience_ok` |
//! | `the_shared_predicates_are_callable_by_the_definer_alone` | `GRANT EXECUTE` on the shared predicates to anyone but `mem_definer`, `SECURITY DEFINER`, an unpinned `search_path` |

use std::sync::Arc;

use momo_agent::memory as mem;
use momo_agent::memory_items::{self as mem_items, ItemOutcome, NewItem};
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::provider::{ChatProvider, MockChatProvider};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::memory as api;
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

/// Opt-in only (`MOMO_TEST_REAPPLY_MIGRATION=1`): re-apply this change's migration (it is
/// idempotent) so a mutation of the file is what the tests see, even on a database that recorded
/// it as applied earlier. The sabotage runs of the verify script turn it on; a plain run tests the
/// definitions the database already has and never rewrites them. Found by its name, whatever
/// number it lands under.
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
                .is_some_and(|n| n.ends_with("_mem_digest_audience_floor.sql"))
        })
        .expect("the #7352 migration");
    // Re-applying is only safe while this file holds the newest definitions of its functions.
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
        for f in [
            "mem_serve_candidates(",
            "mem_digest_audience_ok(",
            "mem_item_audience_ok(",
            "mem_answer_floor_ok(",
            "mem_answer_guest_in_audience(",
        ] {
            assert!(
                !text.contains(&format!("FUNCTION {f}"))
                    && !text.contains(&format!("FUNCTION public.{f}")),
                "{} redefines {f}: re-applying the #7352 migration would downgrade it — drop the re-apply",
                later.display()
            );
        }
    }
    let sql = std::fs::read_to_string(&path).expect("read migration");
    sqlx::raw_sql(&sql)
        .execute(su)
        .await
        .expect("re-apply the #7352 migration");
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

/// alice, bob (members), gina (workspace guest), an agent. Channels:
/// * `room`   (private) alice, bob, agent; gina joins later with a history floor
/// * `plain`  (private) alice, bob, agent — nobody has a floor
/// * `other`  (public)  alice, gina, agent
/// * `dm_a`   (dm)      alice, agent
/// * `dm_g`   (dm)      gina, agent
struct Fx {
    ws: Uuid,
    alice: Uuid,
    bob: Uuid,
    gina: Uuid,
    dave: Uuid,
    agent: Uuid,
    room: Uuid,
    plain: Uuid,
    other: Uuid,
    solo: Uuid,
    dm_a: Uuid,
    dm_g: Uuid,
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

async fn join(su: &PgPool, ws: Uuid, channel: Uuid, member: Uuid, role: &str, floor: Option<i64>) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role, history_from_seq) \
         VALUES ($1, $2, $3, $4::membership_role, $5)",
    )
    .bind(ws)
    .bind(channel)
    .bind(member)
    .bind(role)
    .bind(floor)
    .execute(su)
    .await
    .expect("membership");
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
    .bind((kind != "dm").then(|| format!("c7352-{}", &id.simple().to_string()[..8])))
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
        join(su, ws, id, *member, "member", None).await;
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
    let alice = new_member(su, ws, "human", "앨리스", "member").await;
    let bob = new_member(su, ws, "human", "밥", "member").await;
    let gina = new_member(su, ws, "human", "지나", "guest").await;
    let dave = new_member(su, ws, "human", "데이브", "member").await;
    let agent = new_member(su, ws, "agent", "hermes", "member").await;
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50)",
    )
    .bind(agent)
    .bind(ws)
    .execute(su)
    .await
    .expect("agent");
    // #7353: team memory rides only for an agent a workspace admin allowed (ADR-0196 증보 불변식 4).
    momo_test_support::grant_agent_team_memory(su, ws, agent).await;
    let room = new_channel(su, ws, "private", &[alice, bob, agent]).await;
    let plain = new_channel(su, ws, "private", &[alice, bob, agent]).await;
    let other = new_channel(su, ws, "public", &[alice, agent]).await;
    join(su, ws, other, gina, "guest", None).await;
    let solo = new_channel(su, ws, "private", &[alice, bob, agent]).await;
    let dm_a = new_channel(su, ws, "dm", &[alice, agent]).await;
    let dm_g = new_channel(su, ws, "dm", &[gina, agent]).await;
    Fx {
        ws,
        alice,
        bob,
        gina,
        dave,
        agent,
        room,
        plain,
        other,
        solo,
        dm_a,
        dm_g,
    }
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

/// A window digest written the way the summary worker writes it (`mem_apply_digest` in a
/// memory tx) over `messages` fresh messages of `channel`.
async fn write_digest(
    wp: &PgPool,
    ws: Uuid,
    channel: Uuid,
    author: Uuid,
    body: &str,
    messages: usize,
) -> Uuid {
    let mut evidence: Vec<(Uuid, i64)> = Vec::new();
    for n in 0..messages {
        evidence.push(post_in(wp, ws, channel, author, &format!("근거 메시지 {n}")).await);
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

async fn head_seq(su: &PgPool, channel: Uuid) -> i64 {
    sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
        .bind(channel)
        .fetch_one(su)
        .await
        .expect("head seq")
}

/// A mention turn: message, run and outbox job exactly as the send path writes them.
async fn enqueue_turn(wp: &PgPool, fx: &Fx, channel: Uuid, author: Uuid, body: &str) -> Uuid {
    let (ws, agent) = (fx.ws, fx.agent);
    let body = body.to_string();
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
    .expect("enqueue a mention turn")
}

fn config() -> WorkerConfig {
    let mut config =
        WorkerConfig::for_target(database_url()).with_env_bearer("sk-conformance-7352-team");
    config.claim_batch_size = 10;
    config.utc_offset_minutes = 0;
    config
}

/// Run one turn through the real worker; the whole first prompt it sent to the model.
async fn drain_turn(wp: &PgPool, fx: &Fx, channel: Uuid, author: Uuid) -> (Uuid, String) {
    let provider = Arc::new(MockChatProvider::echo());
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        config(),
    );
    let run = enqueue_turn(wp, fx, channel, author, "@hermes 지난 이야기 알려줘").await;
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
    (run, prompt)
}

async fn receipt(su: &PgPool, run: Uuid) -> Option<(Vec<Uuid>, i32)> {
    sqlx::query("SELECT digest_ids, withheld_count FROM mem_serving WHERE run_id = $1")
        .bind(run)
        .fetch_optional(su)
        .await
        .expect("receipt")
        .map(|r| (r.get("digest_ids"), r.get("withheld_count")))
}

/// `mem_serve_candidates` on the worker's own memory connection (`SET LOCAL ROLE momo_memory`,
/// `app.requester_member_id` left empty), with the GUC value it saw.
async fn worker_candidates(wp: &PgPool, ws: Uuid, run: Uuid) -> (Option<String>, Vec<Uuid>, i32) {
    mem::with_memory_tx_bounded(wp, ws, 2_000, 5_000, move |conn| {
        Box::pin(async move {
            let guc: Option<String> = sqlx::query_scalar(
                "SELECT NULLIF(current_setting('app.requester_member_id', true), '')",
            )
            .fetch_one(&mut *conn)
            .await?;
            let got = mem::serve_candidates(conn, run, None, 50, 3000, true).await?;
            Ok(match got {
                Some(c) => (guc, c.digests.iter().map(|d| d.id).collect(), c.withheld),
                None => (guc, Vec::new(), 0),
            })
        })
    })
    .await
    .expect("worker candidates")
}

/// `mem_record_serving` for `digest` on `run` as the worker, the SQLSTATE if it refused.
async fn record_refusal(
    wp: &PgPool,
    ws: Uuid,
    run: Uuid,
    requester: Uuid,
    digest: Uuid,
) -> Option<String> {
    let result = mem::with_memory_tx_bounded(wp, ws, 2_000, 5_000, move |conn| {
        Box::pin(async move {
            mem::record_serving(conn, run, requester, &[digest], &[], 0, 1000, 10, true).await
        })
    })
    .await;
    match result {
        Ok(_) => None,
        Err(e) => Some(mem::sqlstate(&e).unwrap_or_else(|| format!("{e}"))),
    }
}

/// What a person's digest list reads (`GET .../memory/digests`): `momo_app`, RLS on, both the
/// memory reader and the request's human requester bound.
async fn http_digests(app: &PgPool, ws: Uuid, viewer: Uuid, channel: Uuid) -> Vec<Uuid> {
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            sqlx::query("SELECT set_config('app.requester_member_id', $1, true)")
                .bind(viewer.to_string())
                .execute(&mut *conn)
                .await?;
            api::bind_mem_reader_guc(conn, viewer).await?;
            let rows = api::list_digests_in_tx(
                conn,
                &api::DigestListFilter {
                    channel_id: channel,
                    thread_root_id: None,
                    level: None,
                    after_seq: 0,
                    before: None,
                    limit: 50,
                },
            )
            .await?;
            Ok(rows.into_iter().map(|d| d.id).collect())
        })
    })
    .await
    .expect("http digests")
}

/// A team-memory item written the way the worker writes it, resting on two of `digest`'s evidence messages.
async fn add_item(su: &PgPool, wp: &PgPool, ws: Uuid, digest: Uuid, body: &str) -> Uuid {
    let evidence: Vec<Uuid> = sqlx::query_scalar(
        "SELECT message_id FROM mem_evidence WHERE digest_id = $1 ORDER BY message_id LIMIT 2",
    )
    .bind(digest)
    .fetch_all(su)
    .await
    .expect("digest evidence");
    let item = NewItem {
        kind: "fact",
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

/// `mem_item_audience_ok` as the worker: the item path that shares the predicates.
async fn item_audience(wp: &PgPool, ws: Uuid, item: Uuid, answer: Uuid, who: Uuid) -> bool {
    mem::with_memory_tx_bounded(wp, ws, 2_000, 5_000, move |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar("SELECT mem_item_audience_ok($1, $2, $3)")
                    .bind(item)
                    .bind(answer)
                    .bind(who)
                    .fetch_one(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .expect("item audience")
}

const PRE: &str = "카나리아-시작점앞 요약";
const POST: &str = "시작점뒤 요약: 배포는 금요일";
const OTHER: &str = "카나리아-다른채널 요약";
const PLAIN: &str = "시작점 없는 방 요약: 회의는 화요일";

// --- tests ---------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn digests_before_the_room_floor_never_ride_and_leave_no_receipt() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    settle_residual_worker_jobs(&su).await;
    let fx = seed(&su).await;
    let wp = momo_worker_pool().await;

    // A digest of the room's early talk; then gina joins with a history floor after it.
    let pre = write_digest(&wp, fx.ws, fx.room, fx.bob, PRE, 3).await;
    let pre_item = add_item(&su, &wp, fx.ws, pre, "시작점앞 항목").await;
    let floor = head_seq(&su, fx.room).await + 1;
    join(&su, fx.ws, fx.room, fx.gina, "guest", Some(floor)).await;
    // The item path answers the same through the same predicate.
    assert!(!item_audience(&wp, fx.ws, pre_item, fx.room, fx.alice).await);
    assert!(!item_audience(&wp, fx.ws, pre_item, fx.room, fx.gina).await);

    // Only the pre-floor digest exists. ① a member asks, ② the guest (who has the floor) asks:
    // nothing rides, nothing is counted, no receipt.
    for (who, label) in [(fx.alice, "① member"), (fx.gina, "② floor holder")] {
        let (run, prompt) = drain_turn(&wp, &fx, fx.room, who).await;
        assert!(
            !prompt.contains("카나리아-시작점앞"),
            "{label}: pre-floor digest rode the answer"
        );
        assert_eq!(
            receipt(&su, run).await,
            None,
            "{label}: a receipt was written"
        );
        // ④ the same answer on the worker's own connection, whose requester GUC is empty.
        let (guc, served, withheld) = worker_candidates(&wp, fx.ws, run).await;
        assert_eq!(
            guc, None,
            "{label}: the worker connection binds no requester"
        );
        assert!(served.is_empty(), "{label}: candidates {served:?}");
        assert_eq!(withheld, 0, "{label}: the pre-floor digest is counted");
        // The receipt writer refuses the pre-floor digest on its own.
        assert_eq!(
            record_refusal(&wp, fx.ws, run, who, pre).await.as_deref(),
            Some("23514"),
            "{label}: mem_record_serving accepted a pre-floor digest"
        );
    }

    // Positive control: a digest whose evidence is all after the floor rides in the same room, for
    // both callers, and the pre-floor one still neither rides nor counts.
    let post = write_digest(&wp, fx.ws, fx.room, fx.bob, POST, 3).await;
    let post_item = add_item(&su, &wp, fx.ws, post, "시작점뒤 항목").await;
    assert!(item_audience(&wp, fx.ws, post_item, fx.room, fx.alice).await);
    assert!(item_audience(&wp, fx.ws, post_item, fx.room, fx.gina).await);
    for (who, label) in [(fx.alice, "member"), (fx.gina, "floor holder")] {
        let (run, prompt) = drain_turn(&wp, &fx, fx.room, who).await;
        assert!(
            prompt.contains(POST),
            "{label}: post-floor digest missing: {prompt}"
        );
        assert!(
            !prompt.contains("카나리아-시작점앞"),
            "{label}: pre-floor digest rode"
        );
        assert_eq!(
            receipt(&su, run).await,
            Some((vec![post], 0)),
            "{label}: receipt"
        );
    }

    // A non-guest member's own floor (no guest in the room): their own run gets nothing from
    // before it — the requester arm of the floor, apart from the guest arm.
    let solo_pre = write_digest(&wp, fx.ws, fx.solo, fx.bob, PRE, 3).await;
    let solo_floor = head_seq(&su, fx.solo).await + 1;
    join(&su, fx.ws, fx.solo, fx.dave, "member", Some(solo_floor)).await;
    let (run, prompt) = drain_turn(&wp, &fx, fx.solo, fx.dave).await;
    assert!(
        !prompt.contains("카나리아-시작점앞"),
        "own floor: pre-floor digest rode"
    );
    assert_eq!(
        receipt(&su, run).await,
        None,
        "own floor: a receipt was written"
    );
    assert_eq!(
        record_refusal(&wp, fx.ws, run, fx.dave, solo_pre)
            .await
            .as_deref(),
        Some("23514"),
        "own floor: mem_record_serving accepted a pre-floor digest"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_guest_one_to_one_dm_never_widens_to_other_channel_digests() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    settle_residual_worker_jobs(&su).await;
    let fx = seed(&su).await;
    let wp = momo_worker_pool().await;

    // gina is in #other without a floor, so the digest is fully readable to her: only the guest
    // rule (no union in a guest's 1:1 DM) can keep it out of her DM.
    let other = write_digest(&wp, fx.ws, fx.other, fx.alice, OTHER, 3).await;
    let other_item = add_item(&su, &wp, fx.ws, other, "다른채널 항목").await;
    assert!(!item_audience(&wp, fx.ws, other_item, fx.dm_g, fx.gina).await);
    assert!(item_audience(&wp, fx.ws, other_item, fx.dm_a, fx.alice).await);

    // ③ gina asks in her 1:1 agent DM.
    let (run, prompt) = drain_turn(&wp, &fx, fx.dm_g, fx.gina).await;
    assert!(
        !prompt.contains("카나리아-다른채널"),
        "③ guest DM widened: {prompt}"
    );
    let (_, served, _) = worker_candidates(&wp, fx.ws, run).await;
    assert!(served.is_empty(), "③ candidates {served:?}");
    assert_eq!(
        record_refusal(&wp, fx.ws, run, fx.gina, other)
            .await
            .as_deref(),
        Some("23514"),
        "③ mem_record_serving accepted another channel's digest in a guest DM"
    );

    // Positive control: alice's own 1:1 agent DM still gets her union.
    let (run, prompt) = drain_turn(&wp, &fx, fx.dm_a, fx.alice).await;
    assert!(
        prompt.contains("카나리아-다른채널"),
        "alice's DM union: {prompt}"
    );
    assert_eq!(receipt(&su, run).await, Some((vec![other], 0)));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_room_without_floors_and_the_human_read_path_are_unchanged() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    settle_residual_worker_jobs(&su).await;
    let fx = seed(&su).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;

    // A room nobody has a floor in serves its digest exactly as before.
    let plain = write_digest(&wp, fx.ws, fx.plain, fx.bob, PLAIN, 3).await;
    for who in [fx.alice, fx.bob] {
        let (run, prompt) = drain_turn(&wp, &fx, fx.plain, who).await;
        assert!(prompt.contains(PLAIN), "floor-free room: {prompt}");
        assert_eq!(receipt(&su, run).await, Some((vec![plain], 0)));
    }

    // The human read path (RLS, request requester bound) is untouched: members read both room
    // digests, the guest reads only what is after her floor.
    let pre = write_digest(&wp, fx.ws, fx.room, fx.bob, PRE, 3).await;
    let floor = head_seq(&su, fx.room).await + 1;
    join(&su, fx.ws, fx.room, fx.gina, "guest", Some(floor)).await;
    let post = write_digest(&wp, fx.ws, fx.room, fx.bob, POST, 3).await;
    let mut alice_sees = http_digests(&app, fx.ws, fx.alice, fx.room).await;
    alice_sees.sort();
    let mut both = vec![pre, post];
    both.sort();
    assert_eq!(alice_sees, both, "a member's digest list");
    assert_eq!(
        http_digests(&app, fx.ws, fx.gina, fx.room).await,
        vec![post],
        "the guest's digest list"
    );
    assert_eq!(
        http_digests(&app, fx.ws, fx.bob, fx.plain).await,
        vec![plain]
    );
}

async fn candidates_in(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    ws: Uuid,
    run: Uuid,
) -> Vec<Uuid> {
    sqlx::query("SET LOCAL ROLE momo_memory")
        .execute(&mut **tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut **tx)
        .await
        .unwrap();
    let ids: Vec<Option<Uuid>> =
        sqlx::query_scalar("SELECT digest_id FROM mem_serve_candidates($1, NULL, 50, 3000)")
            .bind(run)
            .fetch_all(&mut **tx)
            .await
            .unwrap();
    sqlx::query("RESET ROLE").execute(&mut **tx).await.unwrap();
    ids.into_iter().flatten().collect()
}

async fn item_audience_in(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    ws: Uuid,
    item: Uuid,
    answer: Uuid,
    who: Uuid,
) -> bool {
    sqlx::query("SET LOCAL ROLE momo_memory")
        .execute(&mut **tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut **tx)
        .await
        .unwrap();
    let ok: bool = sqlx::query_scalar("SELECT mem_item_audience_ok($1, $2, $3)")
        .bind(item)
        .bind(answer)
        .bind(who)
        .fetch_one(&mut **tx)
        .await
        .unwrap();
    sqlx::query("RESET ROLE").execute(&mut **tx).await.unwrap();
    ok
}

/// Sabotage proof inside a rolled-back transaction: take the shared predicate out of the two
/// digest serving functions and the pre-floor digest comes back.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn removing_the_shared_predicate_reopens_the_hole() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    settle_residual_worker_jobs(&su).await;
    let fx = seed(&su).await;
    let wp = momo_worker_pool().await;

    let pre = write_digest(&wp, fx.ws, fx.room, fx.bob, PRE, 3).await;
    let floor = head_seq(&su, fx.room).await + 1;
    join(&su, fx.ws, fx.room, fx.gina, "guest", Some(floor)).await;
    let other = write_digest(&wp, fx.ws, fx.other, fx.alice, OTHER, 3).await;
    let pre_item = add_item(&su, &wp, fx.ws, pre, "시작점앞 항목").await;
    let other_item = add_item(&su, &wp, fx.ws, other, "다른채널 항목").await;
    let run_room = enqueue_turn(&wp, &fx, fx.room, fx.alice, "@hermes 알려줘").await;
    let run_dm = enqueue_turn(&wp, &fx, fx.dm_g, fx.gina, "@hermes 알려줘").await;

    let ws = fx.ws;
    // Good state: nothing.
    let mut tx = su.begin().await.unwrap();
    assert!(candidates_in(&mut tx, ws, run_room).await.is_empty());
    assert!(candidates_in(&mut tx, ws, run_dm).await.is_empty());
    tx.rollback().await.unwrap();

    // Each edit must match exactly once, or the sabotage proves nothing.
    let sabotage: [(&str, &str, &str); 5] = [
        (
            "public.mem_serve_candidates(uuid, bigint, integer, integer, boolean)",
            "AND public.mem_answer_floor_ok(NULL, c.id, v_channel, v_req)",
            "AND true",
        ),
        (
            "public.mem_digest_audience_ok(uuid, uuid, uuid)",
            "IF NOT public.mem_answer_floor_ok(NULL, p_digest_id, p_answer_channel_id, p_requester_member_id) THEN",
            "IF false THEN",
        ),
        (
            "public.mem_digest_audience_ok(uuid, uuid, uuid)",
            "AND NOT public.mem_answer_guest_in_audience(p_answer_channel_id, p_requester_member_id)",
            "",
        ),
        (
            "public.mem_item_audience_ok(uuid, uuid, uuid)",
            "IF NOT public.mem_answer_floor_ok(p_item_id, NULL, p_answer_channel_id, p_requester_member_id) THEN",
            "IF false THEN",
        ),
        (
            "public.mem_item_audience_ok(uuid, uuid, uuid)",
            "v_guest_in_audience := public.mem_answer_guest_in_audience(p_answer_channel_id, p_requester_member_id);",
            "v_guest_in_audience := false;",
        ),
    ];
    let mut tx = su.begin().await.unwrap();
    for (function, needle, swap) in sabotage {
        let def: String = sqlx::query_scalar("SELECT pg_get_functiondef($1::regprocedure)")
            .bind(function)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert_eq!(
            def.matches(needle).count(),
            1,
            "{function}: needle {needle}"
        );
        sqlx::query(&def.replace(needle, swap))
            .execute(&mut *tx)
            .await
            .expect("redefine");
    }
    let item_leaks = item_audience_in(&mut tx, ws, pre_item, fx.room, fx.alice).await
        && item_audience_in(&mut tx, ws, other_item, fx.dm_g, fx.gina).await;
    let leaked_room = candidates_in(&mut tx, ws, run_room).await;
    let leaked_dm = candidates_in(&mut tx, ws, run_dm).await;
    tx.rollback().await.unwrap();
    eprintln!("RED shared predicate removed: room {leaked_room:?}, guest DM {leaked_dm:?}, items {item_leaks}");
    assert!(item_leaks, "the item path stands on the same predicates");
    assert_eq!(
        leaked_room,
        vec![pre],
        "the floor predicate was the only wall"
    );
    // With both walls cut, gina's DM widens to every digest she is a member of, the pre-floor one too.
    let mut leaked_dm = leaked_dm;
    leaked_dm.sort();
    let mut expected = vec![other, pre];
    expected.sort();
    assert_eq!(
        leaked_dm, expected,
        "the guest rule and the floor were the only walls"
    );
}

/// The shared predicates are invoker functions callable by the memory definer alone, with a pinned
/// `search_path`, also after the role bootstrap runs again.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_shared_predicates_are_callable_by_the_definer_alone() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reapply_this_migration(&su).await;
    momo_test_support::apply_schema_and_roles(&database_url());
    for signature in [
        "public.mem_answer_guest_in_audience(uuid, uuid)",
        "public.mem_answer_floor_ok(uuid, uuid, uuid, uuid)",
    ] {
        let (definer, config): (bool, Vec<String>) = sqlx::query_as(
            "SELECT prosecdef, COALESCE(proconfig, '{}') FROM pg_proc WHERE oid = $1::regprocedure",
        )
        .bind(signature)
        .fetch_one(&su)
        .await
        .expect("pg_proc");
        assert!(!definer, "{signature} is SECURITY INVOKER");
        assert!(
            config
                .iter()
                .any(|c| c == "search_path=pg_catalog, public, pg_temp"),
            "{signature} pins search_path: {config:?}"
        );
        for (role, expected) in [
            ("public", false),
            ("momo_app", false),
            ("momo_worker", false),
            ("momo_memory", false),
            ("momo_relay", false),
            ("momo_notifier", false),
            ("mem_definer", true),
        ] {
            let exists: bool = sqlx::query_scalar(
                "SELECT $1 = 'public' OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)",
            )
            .bind(role)
            .fetch_one(&su)
            .await
            .expect("role");
            if !exists {
                continue;
            }
            let has: bool = sqlx::query_scalar(
                "SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')",
            )
            .bind(role)
            .bind(signature)
            .fetch_one(&su)
            .await
            .expect("has_function_privilege");
            assert_eq!(has, expected, "{role} EXECUTE {signature}");
        }
    }
}
