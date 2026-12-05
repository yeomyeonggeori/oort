//! #6397 (#6364 후속) / ADR-0221 D1 · ADR-0196 증보 불변식 2 — migration 201이 답이 아닌 기억 읽기 길에서
//! 그룹 출신 DM의 기존 기억 행을 가리는지 실제 격리 PostgreSQL(`pgvector/pgvector:pg18`)에서 검증한다.
//!
//! #6364(migration 199)는 새 수집·쓰기·답 서빙을 차단했다. 이 시험은 199 이전 행을 시드로 심어
//! 그룹 출신 DM(ⓐ 3인 이상 `group:`/`admitted:` · ⓑ 둘만 남은 5변형)과 사람끼리 DM(ⓒ-보조)의
//! 요약·항목·근거·이벤트·제안(pending/accepted)·영수증·커서·주제·임베딩 백필 행이
//! **답이 아닌 모든 읽기 길**(HTTP API + `momo_app` RLS 직접 조회 + `momo_memory` 임베딩 백필)에서
//! 0건으로 가려지고, 양성 대조(ⓒ 처음부터 1:1 사람↔에이전트 DM · ⓓ 공개 채널)는 그대로 보이는지 잰다.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!   --test group_dm_memory_read_paths_pg -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `group_origin_dm_rows_are_hidden_on_all_memory_http_read_endpoints` | migration 201의 `mem_digest_evidence_ok` · `mem_item_readable_by` · `mem_proposal_evidence_ok` · `mem_reject_proposal` 또는 `mem_proposal_sel` · `mem_serving_sel` · `mem_cursor_sel`에서 199 원천 채널 제외 판정을 빼면 그룹 출신 DM 행이 HTTP 목록·검색·상세·제안·영수증·커서에 노출되거나 편집·거절이 통과해 RED |
//! | `group_origin_dm_rows_are_hidden_under_direct_rls_and_worker_backfill_reads` | migration 201의 `mem_evidence_sel` · `mem_event_sel` · `mem_serving_sel` · `mem_cursor_sel` · `mem_proposal_sel` · `mem_topic_sel` · `mem_topic_summary_sel` · `mem_items_to_embed` · `mem_embedding_stats`에서 199 원천 채널 제외 판정을 빼면 직접 SQL 조회 또는 임베딩 백필에 그룹 출신 DM 행이 잡혀 RED |

mod common;

use common::{login, start_server, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool_with_max, momo_worker_password,
    superuser_pool_with_max, test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

const SEARCH_KEY: &str = "읽기경로점검키워드";
const EMBED_MODEL: &str = "test-embed-e5-6397";

async fn superuser_pool() -> PgPool {
    superuser_pool_with_max(4).await
}

async fn momo_app_pool() -> PgPool {
    momo_app_pool_with_max(4).await
}

async fn worker_memory_pool() -> PgPool {
    let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL parses");
    let password = momo_worker_password();
    PgPoolOptions::new()
        .max_connections(2)
        .after_connect(|conn, _meta| {
            Box::pin(async move {
                sqlx::query("SET ROLE momo_memory").execute(conn).await?;
                Ok(())
            })
        })
        .connect_with(options.username("momo_worker").password(&password))
        .await
        .expect("connect as momo_worker (bootstrap_roles.sql)")
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

struct Human {
    id: Uuid,
    email: String,
}

#[derive(Clone)]
struct ChannelSeeds {
    label: &'static str,
    channel_id: Uuid,
    msg_id: Uuid,
    digest_id: Uuid,
    item_id: Uuid,
    pending_proposal_id: Uuid,
    accepted_proposal_id: Uuid,
    run_id: Uuid,
    topic_id: Uuid,
    event_with_channel_id: Uuid,
    event_legacy_null_channel_id: Uuid,
}

struct ReadMatrixWorld {
    ws: Uuid,
    member_a: Human,
    member_b: Human,
    /// Negative controls: 7 group-origin DM variants + 1 human-only 1:1 DM.
    excluded: Vec<ChannelSeeds>,
    /// Positive control ⓒ: 1:1 human+agent personal DM (plain hash dm_key).
    personal_agent_dm: ChannelSeeds,
    /// Positive control ⓓ: public channel.
    public_ch: ChannelSeeds,
    /// Cross-channel poisoned digest stored in public_ch but citing a group-origin DM message.
    poisoned_digest_id: Uuid,
    /// Cross-channel poisoned item stored in public_ch but citing a group-origin DM message.
    poisoned_item_id: Uuid,
    /// Public-channel receipt mixing legitimate public rows and legacy group-origin DM ids.
    mixed_public_run_id: Uuid,
}

async fn seed_workspace(su: &PgPool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(id)
        .bind(format!("mem6397-{id}"))
        .execute(su)
        .await
        .expect("workspace");
    id
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str) -> Human {
    let id = Uuid::new_v4();
    let handle = format!("h6397-{}", &id.simple().to_string()[..10]);
    let email = format!("{id}@mem6397.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', $3, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(id)
    .bind(ws)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("human");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("workspace_membership");
    Human { id, email }
}

async fn seed_agent(su: &PgPool, ws: Uuid, owner: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    let handle = format!("ag6397-{}", &id.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, \
         max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("agent");
    id
}

async fn seed_channel(
    su: &PgPool,
    ws: Uuid,
    kind: &str,
    dm_key_prefix: Option<&str>,
    creator: Uuid,
    members: &[Uuid],
) -> Uuid {
    let id = Uuid::new_v4();
    let dm_key = (kind == "dm").then(|| match dm_key_prefix {
        Some(prefix) => format!("{prefix}{id}"),
        None => format!("{}{}", id.simple(), id.simple()),
    });
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by, dm_key) \
         VALUES ($1, $2, $3::channel_kind, $4, '', $5, $6)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind((kind != "dm").then(|| format!("c6397-{}", &id.simple().to_string()[..8])))
    .bind(creator)
    .bind(dm_key)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    for member_id in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(id)
        .bind(member_id)
        .execute(su)
        .await
        .expect("membership");
    }
    id
}

async fn seed_message(
    su: &PgPool,
    ws: Uuid,
    channel_id: Uuid,
    author: Uuid,
    body: &str,
) -> (Uuid, i64) {
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
    )
    .bind(channel_id)
    .fetch_one(su)
    .await
    .expect("channel_seq bump");
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
         author_member_id, type, body) VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', $6)",
    )
    .bind(id)
    .bind(ws)
    .bind(channel_id)
    .bind(seq)
    .bind(author)
    .bind(body)
    .execute(su)
    .await
    .expect("message");
    (id, seq)
}

/// Directly seeds pre-199 legacy memory rows into a channel as superuser (simulating rows
/// accumulated before migration 199 stopped collection/serving).
async fn seed_legacy_memory_rows(
    su: &PgPool,
    ws: Uuid,
    label: &'static str,
    channel_id: Uuid,
    is_dm: bool,
    author: Uuid,
    agent: Uuid,
) -> ChannelSeeds {
    let (msg_id, seq) = seed_message(
        su,
        ws,
        channel_id,
        author,
        &format!("{SEARCH_KEY} 원문 메시지 ({label})"),
    )
    .await;

    // 1. mem_cursor
    sqlx::query("INSERT INTO mem_cursor (channel_id, workspace_id, last_seq) VALUES ($1, $2, $3)")
        .bind(channel_id)
        .bind(ws)
        .bind(seq)
        .execute(su)
        .await
        .expect("mem_cursor");

    // 2. mem_digest + mem_evidence(digest_id)
    let digest_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_digest \
         (id, workspace_id, channel_id, level, from_seq, to_seq, body, source_count, prompt_version) \
         VALUES ($1, $2, $3, 'window', $4, $4, $5, 1, 'digest-v2')",
    )
    .bind(digest_id)
    .bind(ws)
    .bind(channel_id)
    .bind(seq)
    .bind(format!("{SEARCH_KEY} 창 요약 ({label})"))
    .execute(su)
    .await
    .expect("mem_digest");

    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, digest_id, message_id, channel_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(ws)
    .bind(digest_id)
    .bind(msg_id)
    .bind(channel_id)
    .execute(su)
    .await
    .expect("digest evidence");

    // 3. mem_item + mem_evidence(item_id)
    let item_id = Uuid::new_v4();
    let (space_kind, owner_member_id) = if is_dm {
        ("personal", Some(author))
    } else {
        ("channel", None)
    };
    sqlx::query(
        "INSERT INTO mem_item \
         (id, workspace_id, space_kind, channel_id, owner_member_id, kind, origin, body, \
          valid_from, content_hash, extractor_version, source_count) \
         VALUES ($1, $2, $3, $4, $5, 'fact', 'extracted', $6, now(), $7, 'items-v1', 1)",
    )
    .bind(item_id)
    .bind(ws)
    .bind(space_kind)
    .bind(channel_id)
    .bind(owner_member_id)
    .bind(format!("{SEARCH_KEY} 기억 항목 ({label})"))
    .bind(format!("hash-item-{label}-{}", item_id.simple()))
    .execute(su)
    .await
    .expect("mem_item");

    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(ws)
    .bind(item_id)
    .bind(msg_id)
    .bind(channel_id)
    .execute(su)
    .await
    .expect("item evidence");

    // 4. mem_event (both channel_id IS NOT NULL and legacy channel_id IS NULL)
    let event_with_channel_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_event \
         (id, workspace_id, target_kind, target_id, action, actor_member_id, detail, channel_id, owner_member_id) \
         VALUES ($1, $2, 'item', $3, 'created', $4, $5, $6, $7)",
    )
    .bind(event_with_channel_id)
    .bind(ws)
    .bind(item_id)
    .bind(author)
    .bind(json!({"source_count": 1}))
    .bind(channel_id)
    .bind(owner_member_id)
    .execute(su)
    .await
    .expect("mem_event with channel_id");

    let event_legacy_null_channel_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_event \
         (id, workspace_id, target_kind, target_id, action, actor_member_id, detail) \
         VALUES ($1, $2, 'item', $3, 'created', $4, $5)",
    )
    .bind(event_legacy_null_channel_id)
    .bind(ws)
    .bind(item_id)
    .bind(author)
    .bind(json!({"source_count": 1}))
    .execute(su)
    .await
    .expect("mem_event legacy null channel_id");

    // 5. agent_run + mem_serving
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(run_id)
    .bind(ws)
    .bind(agent)
    .bind(channel_id)
    .bind(msg_id)
    .execute(su)
    .await
    .expect("agent_run");

    sqlx::query(
        "INSERT INTO mem_serving \
         (workspace_id, run_id, channel_id, digest_ids, item_ids, withheld_count, budget_chars, used_chars) \
         VALUES ($1, $2, $3, $4, $5, 1, 6000, 120)",
    )
    .bind(ws)
    .bind(run_id)
    .bind(channel_id)
    .bind(vec![digest_id])
    .bind(vec![item_id])
    .execute(su)
    .await
    .expect("mem_serving");

    // 6. mem_proposal: one pending + one accepted shell (status <> 'pending')
    let pending_proposal_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_proposal \
         (id, workspace_id, channel_id, run_id, agent_member_id, requester_member_id, \
          kind, body, evidence_message_ids, content_hash, status, op) \
         VALUES ($1, $2, $3, $4, $5, $6, 'fact', $7, $8, $9, 'pending', 'add')",
    )
    .bind(pending_proposal_id)
    .bind(ws)
    .bind(channel_id)
    .bind(run_id)
    .bind(agent)
    .bind(author)
    .bind(format!("{SEARCH_KEY} 대기 제안 ({label})"))
    .bind(vec![msg_id])
    .bind(format!(
        "hash-prop-pending-{label}-{}",
        pending_proposal_id.simple()
    ))
    .execute(su)
    .await
    .expect("pending proposal");

    let accepted_proposal_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_proposal \
         (id, workspace_id, channel_id, run_id, agent_member_id, requester_member_id, \
          kind, body, subject_key, evidence_message_ids, content_hash, status, decided_by, decided_at, item_id, op) \
         VALUES ($1, $2, $3, $4, $5, $6, 'fact', NULL, NULL, '{}'::uuid[], $7, 'accepted', $6, now(), $8, 'add')",
    )
    .bind(accepted_proposal_id)
    .bind(ws)
    .bind(channel_id)
    .bind(run_id)
    .bind(agent)
    .bind(author)
    .bind(format!("hash-prop-accepted-{label}-{}", accepted_proposal_id.simple()))
    .bind(item_id)
    .execute(su)
    .await
    .expect("accepted proposal");

    // 7. mem_topic + mem_topic_summary
    let topic_id = Uuid::new_v4();
    let topic_label = format!("주제-{}", &topic_id.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO mem_topic \
         (id, workspace_id, channel_id, depth, owner_member_id, label, label_key, created_by_item_id) \
         VALUES ($1, $2, $3, 0, $4, $5, $5, $6)",
    )
    .bind(topic_id)
    .bind(ws)
    .bind(channel_id)
    .bind(owner_member_id)
    .bind(&topic_label)
    .bind(item_id)
    .execute(su)
    .await
    .expect("mem_topic");

    sqlx::query("UPDATE mem_item SET topic_id = $1 WHERE id = $2")
        .bind(topic_id)
        .bind(item_id)
        .execute(su)
        .await
        .expect("link mem_item.topic_id");

    sqlx::query(
        "INSERT INTO mem_topic_summary \
         (topic_id, workspace_id, channel_id, body, item_ids, item_hash, prompt_version) \
         VALUES ($1, $2, $3, $4, $5, $6, 'topic-v1')",
    )
    .bind(topic_id)
    .bind(ws)
    .bind(channel_id)
    .bind(format!("{SEARCH_KEY} 주제 요약 ({label})"))
    .bind(vec![item_id])
    .bind(format!("hash-topic-{}", topic_id.simple()))
    .execute(su)
    .await
    .expect("mem_topic_summary");

    ChannelSeeds {
        label,
        channel_id,
        msg_id,
        digest_id,
        item_id,
        pending_proposal_id,
        accepted_proposal_id,
        run_id,
        topic_id,
        event_with_channel_id,
        event_legacy_null_channel_id,
    }
}

async fn build_world(su: &PgPool) -> ReadMatrixWorld {
    let ws = seed_workspace(su).await;
    let member_a = seed_human(su, ws, "member").await;
    let member_b = seed_human(su, ws, "member").await;
    let agent = seed_agent(su, ws, member_a.id).await;

    // ⓐ group-origin DM, still 3 members
    let a_group_prefix_3 = seed_channel(
        su,
        ws,
        "dm",
        Some("group:"),
        member_a.id,
        &[member_a.id, member_b.id, agent],
    )
    .await;
    let a_admitted_prefix_3 = seed_channel(
        su,
        ws,
        "dm",
        Some("admitted:"),
        member_a.id,
        &[member_a.id, member_b.id, agent],
    )
    .await;

    // ⓑ group-origin DM shrunk to 2 active (human 1 + active agent 1)
    let b_group_shrunk_left = seed_channel(
        su,
        ws,
        "dm",
        Some("group:"),
        member_a.id,
        &[member_a.id, member_b.id, agent],
    )
    .await;
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(b_group_shrunk_left)
        .bind(member_b.id)
        .execute(su)
        .await
        .expect("leave b_group_shrunk_left");

    let b_group_shrunk_removed = seed_channel(
        su,
        ws,
        "dm",
        Some("group:"),
        member_a.id,
        &[member_a.id, member_b.id, agent],
    )
    .await;
    sqlx::query("DELETE FROM membership WHERE channel_id = $1 AND member_id = $2")
        .bind(b_group_shrunk_removed)
        .bind(member_b.id)
        .execute(su)
        .await
        .expect("remove b_group_shrunk_removed");

    let b_admitted_shrunk_left = seed_channel(
        su,
        ws,
        "dm",
        Some("admitted:"),
        member_a.id,
        &[member_a.id, member_b.id, agent],
    )
    .await;
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(b_admitted_shrunk_left)
        .bind(member_b.id)
        .execute(su)
        .await
        .expect("leave b_admitted_shrunk_left");

    let b_admitted_shrunk_removed = seed_channel(
        su,
        ws,
        "dm",
        Some("admitted:"),
        member_a.id,
        &[member_a.id, member_b.id, agent],
    )
    .await;
    sqlx::query("DELETE FROM membership WHERE channel_id = $1 AND member_id = $2")
        .bind(b_admitted_shrunk_removed)
        .bind(member_b.id)
        .execute(su)
        .await
        .expect("remove b_admitted_shrunk_removed");

    let b_unprefixed_shrunk_left = seed_channel(
        su,
        ws,
        "dm",
        None,
        member_a.id,
        &[member_a.id, member_b.id, agent],
    )
    .await;
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(b_unprefixed_shrunk_left)
        .bind(member_b.id)
        .execute(su)
        .await
        .expect("leave b_unprefixed_shrunk_left");

    // ⓒ-aux human-only 1:1 DM (excluded)
    let c_human_dm =
        seed_channel(su, ws, "dm", None, member_a.id, &[member_a.id, member_b.id]).await;

    // ⓒ positive control: 1:1 human + agent DM
    let personal_agent_dm_id =
        seed_channel(su, ws, "dm", None, member_a.id, &[member_a.id, agent]).await;

    // ⓓ positive control: public channel
    let public_ch_id = seed_channel(
        su,
        ws,
        "public",
        None,
        member_a.id,
        &[member_a.id, member_b.id, agent],
    )
    .await;

    let mut excluded = Vec::new();
    for (label, ch) in [
        ("a_group_prefix_3", a_group_prefix_3),
        ("a_admitted_prefix_3", a_admitted_prefix_3),
        ("b_group_shrunk_left", b_group_shrunk_left),
        ("b_group_shrunk_removed", b_group_shrunk_removed),
        ("b_admitted_shrunk_left", b_admitted_shrunk_left),
        ("b_admitted_shrunk_removed", b_admitted_shrunk_removed),
        ("b_unprefixed_shrunk_left", b_unprefixed_shrunk_left),
        ("c_human_dm", c_human_dm),
    ] {
        excluded.push(seed_legacy_memory_rows(su, ws, label, ch, true, member_a.id, agent).await);
    }
    let personal_agent_dm = seed_legacy_memory_rows(
        su,
        ws,
        "c_personal_agent_dm",
        personal_agent_dm_id,
        true,
        member_a.id,
        agent,
    )
    .await;
    let public_ch = seed_legacy_memory_rows(
        su,
        ws,
        "d_public_ch",
        public_ch_id,
        false,
        member_a.id,
        agent,
    )
    .await;

    // Cross-channel evidence poisoning: stored in public_ch, cites a group-origin DM message.
    let group_ref = &excluded[3]; // b_group_shrunk_removed
    let (_, extra_seq) = seed_message(
        su,
        ws,
        public_ch.channel_id,
        member_a.id,
        &format!("{SEARCH_KEY} 공개 채널 추가 메시지"),
    )
    .await;

    let poisoned_digest_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_digest \
         (id, workspace_id, channel_id, level, from_seq, to_seq, body, source_count, prompt_version) \
         VALUES ($1, $2, $3, 'window', $4, $4, $5, 1, 'digest-v2')",
    )
    .bind(poisoned_digest_id)
    .bind(ws)
    .bind(public_ch.channel_id)
    .bind(extra_seq)
    .bind(format!("{SEARCH_KEY} 교차 오염 요약"))
    .execute(su)
    .await
    .expect("poisoned digest");
    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, digest_id, message_id, channel_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(ws)
    .bind(poisoned_digest_id)
    .bind(group_ref.msg_id)
    .bind(group_ref.channel_id)
    .execute(su)
    .await
    .expect("poisoned digest evidence");

    let poisoned_item_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_item \
         (id, workspace_id, space_kind, channel_id, owner_member_id, kind, origin, body, \
          valid_from, content_hash, extractor_version, source_count) \
         VALUES ($1, $2, 'channel', $3, NULL, 'fact', 'extracted', $4, now(), $5, 'items-v1', 1)",
    )
    .bind(poisoned_item_id)
    .bind(ws)
    .bind(public_ch.channel_id)
    .bind(format!("{SEARCH_KEY} 교차 오염 항목"))
    .bind(format!("hash-poisoned-{}", poisoned_item_id.simple()))
    .execute(su)
    .await
    .expect("poisoned item");
    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(ws)
    .bind(poisoned_item_id)
    .bind(group_ref.msg_id)
    .bind(group_ref.channel_id)
    .execute(su)
    .await
    .expect("poisoned item evidence");

    // Mixed receipt in public_ch containing both legitimate public rows and legacy group DM rows.
    let mixed_public_run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(mixed_public_run_id)
    .bind(ws)
    .bind(agent)
    .bind(public_ch.channel_id)
    .bind(public_ch.msg_id)
    .execute(su)
    .await
    .expect("mixed public agent_run");
    sqlx::query(
        "INSERT INTO mem_serving \
         (workspace_id, run_id, channel_id, digest_ids, item_ids, withheld_count, budget_chars, used_chars) \
         VALUES ($1, $2, $3, $4, $5, 0, 6000, 240)",
    )
    .bind(ws)
    .bind(mixed_public_run_id)
    .bind(public_ch.channel_id)
    .bind(vec![public_ch.digest_id, group_ref.digest_id])
    .bind(vec![public_ch.item_id, group_ref.item_id])
    .execute(su)
    .await
    .expect("mixed public mem_serving");

    ReadMatrixWorld {
        ws,
        member_a,
        member_b,
        excluded,
        personal_agent_dm,
        public_ch,
        poisoned_digest_id,
        poisoned_item_id,
        mixed_public_run_id,
    }
}

// ---------------------------------------------------------------------------
// http helpers
// ---------------------------------------------------------------------------

async fn http_get(http: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let response = http.get(url).bearer_auth(token).send().await.expect("GET");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

async fn http_post(http: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let response = http
        .post(url)
        .bearer_auth(token)
        .send()
        .await
        .expect("POST");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

async fn http_patch(http: &reqwest::Client, url: &str, token: &str, body: Value) -> (u16, Value) {
    let response = http
        .patch(url)
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("PATCH");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

async fn http_delete(http: &reqwest::Client, url: &str, token: &str) -> (u16, Value) {
    let response = http
        .delete(url)
        .bearer_auth(token)
        .send()
        .await
        .expect("DELETE");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

fn ids_from_array(body: &Value, key: &str) -> Vec<String> {
    body[key]
        .as_array()
        .unwrap_or_else(|| panic!("expected array at '{key}', got {body}"))
        .iter()
        .map(|entry| {
            entry["id"]
                .as_str()
                .unwrap_or_else(|| panic!("expected string id in {entry}"))
                .to_string()
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Test 1: HTTP API non-serving read paths (browser, search, digests, proposals, receipts)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn group_origin_dm_rows_are_hidden_on_all_memory_http_read_endpoints() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let w = build_world(&su).await;
    let base = start_server(momo_app_pool().await).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, w.ws, &w.member_a.email).await;
    let token_b = login(&http, &base, w.ws, &w.member_b.email).await;

    // 1. Memory browser list: GET /v1/workspaces/{ws}/memory/items (unfiltered + per-channel)
    let (status, list_body) = http_get(
        &http,
        &format!("{base}/v1/workspaces/{}/memory/items?limit=100", w.ws),
        &token,
    )
    .await;
    assert_eq!(status, 200, "list_items: {list_body}");
    let listed_ids = ids_from_array(&list_body, "items");
    assert!(
        listed_ids.contains(&w.personal_agent_dm.item_id.to_string()),
        "positive control ⓒ (1:1 human+agent DM) must appear in memory browser list: {listed_ids:?}"
    );
    assert!(
        listed_ids.contains(&w.public_ch.item_id.to_string()),
        "positive control ⓓ (public channel) must appear in memory browser list: {listed_ids:?}"
    );
    assert!(
        !listed_ids.contains(&w.poisoned_item_id.to_string()),
        "cross-channel item citing group-origin DM evidence must be hidden"
    );
    for ex in &w.excluded {
        assert!(
            !listed_ids.contains(&ex.item_id.to_string()),
            "{}: group/human DM item must not appear in unfiltered memory browser list",
            ex.label
        );
        let (ch_status, ch_body) = http_get(
            &http,
            &format!(
                "{base}/v1/workspaces/{}/memory/items?channelId={}&limit=50",
                w.ws, ex.channel_id
            ),
            &token,
        )
        .await;
        assert_eq!(ch_status, 200);
        assert!(
            ids_from_array(&ch_body, "items").is_empty(),
            "{}: channel-filtered memory browser list must be empty",
            ex.label
        );
    }

    // 2. Memory browser keyword search: GET /v1/workspaces/{ws}/memory/items?q=...
    let search_resp = http
        .get(format!("{base}/v1/workspaces/{}/memory/items", w.ws))
        .bearer_auth(&token)
        .query(&[("q", SEARCH_KEY), ("limit", "50")])
        .send()
        .await
        .expect("GET search");
    let search_status = search_resp.status().as_u16();
    let search_body: Value = search_resp.json().await.unwrap_or(Value::Null);
    assert_eq!(search_status, 200, "search_items: {search_body}");
    let search_ids = ids_from_array(&search_body, "items");
    assert!(
        search_ids.contains(&w.personal_agent_dm.item_id.to_string()),
        "positive control ⓒ must match keyword search: {search_ids:?}"
    );
    assert!(
        search_ids.contains(&w.public_ch.item_id.to_string()),
        "positive control ⓓ must match keyword search: {search_ids:?}"
    );
    assert!(
        !search_ids.contains(&w.poisoned_item_id.to_string()),
        "cross-channel poisoned item must not match keyword search"
    );
    for ex in &w.excluded {
        assert!(
            !search_ids.contains(&ex.item_id.to_string()),
            "{}: excluded DM item must not match keyword search",
            ex.label
        );
    }

    // 3. Item detail, evidence, events, edit, forget (negative & positive)
    for pos in [&w.personal_agent_dm, &w.public_ch] {
        for suffix in ["", "/evidence", "/events"] {
            let (st, body) = http_get(
                &http,
                &format!(
                    "{base}/v1/workspaces/{}/memory/items/{}{suffix}",
                    w.ws, pos.item_id
                ),
                &token,
            )
            .await;
            assert_eq!(
                st, 200,
                "{}: positive control item{suffix} must return 200: {body}",
                pos.label
            );
        }
    }
    let (st_poisoned, _) = http_get(
        &http,
        &format!(
            "{base}/v1/workspaces/{}/memory/items/{}",
            w.ws, w.poisoned_item_id
        ),
        &token,
    )
    .await;
    assert_eq!(st_poisoned, 404, "poisoned item detail must be 404");

    for ex in &w.excluded {
        for suffix in ["", "/evidence", "/events"] {
            let (st, body) = http_get(
                &http,
                &format!(
                    "{base}/v1/workspaces/{}/memory/items/{}{suffix}",
                    w.ws, ex.item_id
                ),
                &token,
            )
            .await;
            assert_eq!(
                st, 404,
                "{}: excluded DM item{suffix} must return 404, got {body}",
                ex.label
            );
        }
        let (st_patch, _) = http_patch(
            &http,
            &format!("{base}/v1/workspaces/{}/memory/items/{}", w.ws, ex.item_id),
            &token,
            json!({ "body": "수정 시도 본문" }),
        )
        .await;
        assert_eq!(
            st_patch, 404,
            "{}: PATCH on excluded DM item must return 404",
            ex.label
        );
        let (st_del, _) = http_delete(
            &http,
            &format!("{base}/v1/workspaces/{}/memory/items/{}", w.ws, ex.item_id),
            &token,
        )
        .await;
        assert_eq!(
            st_del, 404,
            "{}: DELETE on excluded DM item must return 404",
            ex.label
        );
    }

    // 4. Digests list (incl. summarizedThroughSeq) & single digest GET
    for pos in [&w.personal_agent_dm, &w.public_ch] {
        let (st, body) = http_get(
            &http,
            &format!(
                "{base}/v1/workspaces/{}/channels/{}/memory/digests",
                w.ws, pos.channel_id
            ),
            &token,
        )
        .await;
        assert_eq!(st, 200, "{}: list_digests {body}", pos.label);
        let ids = ids_from_array(&body, "digests");
        assert!(
            ids.contains(&pos.digest_id.to_string()),
            "{}: positive control digest must appear: {ids:?}",
            pos.label
        );
        assert!(
            body.get("summarizedThroughSeq")
                .is_some_and(|v| !v.is_null()),
            "{}: positive control must expose summarizedThroughSeq: {body}",
            pos.label
        );
        let (st_one, _) = http_get(
            &http,
            &format!(
                "{base}/v1/workspaces/{}/memory/digests/{}",
                w.ws, pos.digest_id
            ),
            &token,
        )
        .await;
        assert_eq!(
            st_one, 200,
            "{}: positive control digest GET 200",
            pos.label
        );
    }
    let (st_poisoned_dig, _) = http_get(
        &http,
        &format!(
            "{base}/v1/workspaces/{}/memory/digests/{}",
            w.ws, w.poisoned_digest_id
        ),
        &token,
    )
    .await;
    assert_eq!(st_poisoned_dig, 404, "poisoned digest GET must be 404");

    for ex in &w.excluded {
        let (st, body) = http_get(
            &http,
            &format!(
                "{base}/v1/workspaces/{}/channels/{}/memory/digests",
                w.ws, ex.channel_id
            ),
            &token,
        )
        .await;
        assert_eq!(st, 200);
        assert!(
            ids_from_array(&body, "digests").is_empty(),
            "{}: excluded DM digest list must be empty: {body}",
            ex.label
        );
        assert!(
            body.get("summarizedThroughSeq").is_none(),
            "{}: excluded DM must hide mem_cursor (summarizedThroughSeq absent): {body}",
            ex.label
        );
        let (st_one, _) = http_get(
            &http,
            &format!(
                "{base}/v1/workspaces/{}/memory/digests/{}",
                w.ws, ex.digest_id
            ),
            &token,
        )
        .await;
        assert_eq!(
            st_one, 404,
            "{}: excluded DM digest GET must be 404",
            ex.label
        );
    }

    // 5. Proposals list (both pending & accepted shells) + accept/reject refusal
    for pos in [&w.personal_agent_dm, &w.public_ch] {
        for (status_q, expected_id) in [
            ("pending", pos.pending_proposal_id),
            ("accepted", pos.accepted_proposal_id),
        ] {
            let (st, body) = http_get(
                &http,
                &format!(
                    "{base}/v1/workspaces/{}/channels/{}/memory/proposals?status={status_q}",
                    w.ws, pos.channel_id
                ),
                &token,
            )
            .await;
            assert_eq!(st, 200, "{}: proposals({status_q}) {body}", pos.label);
            let ids = ids_from_array(&body, "proposals");
            assert!(
                ids.contains(&expected_id.to_string()),
                "{}: positive control proposal({status_q}) must appear: {ids:?}",
                pos.label
            );
        }
    }
    for ex in &w.excluded {
        for status_q in ["pending", "accepted"] {
            let (st, body) = http_get(
                &http,
                &format!(
                    "{base}/v1/workspaces/{}/channels/{}/memory/proposals?status={status_q}",
                    w.ws, ex.channel_id
                ),
                &token,
            )
            .await;
            assert_eq!(st, 200);
            assert!(
                ids_from_array(&body, "proposals").is_empty(),
                "{}: excluded DM proposals({status_q}) must be empty: {body}",
                ex.label
            );
        }
        // Active member on excluded DM: both accept (199) and reject (201) raise SQLSTATE 55000
        // → HTTP 409 Conflict (`routes/memory.rs` proposal_db_error), leaving the proposal pending
        // and writing zero mem_event rows.
        for verb in ["accept", "reject"] {
            let (st, body) = http_post(
                &http,
                &format!(
                    "{base}/v1/workspaces/{}/memory/proposals/{}/{verb}",
                    w.ws, ex.pending_proposal_id
                ),
                &token,
            )
            .await;
            assert_eq!(
                st, 409,
                "{}: active member POST proposals/{verb} on excluded DM must return 409 (55000): {body}",
                ex.label
            );
        }
        let still_pending: String =
            sqlx::query_scalar("SELECT status FROM mem_proposal WHERE id = $1")
                .bind(ex.pending_proposal_id)
                .fetch_one(&su)
                .await
                .expect("proposal status");
        assert_eq!(
            still_pending, "pending",
            "{}: refused proposal must remain untouched",
            ex.label
        );
        let proposal_events: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM mem_event WHERE target_kind = 'proposal' AND target_id = $1",
        )
        .bind(ex.pending_proposal_id)
        .fetch_one(&su)
        .await
        .expect("proposal event count");
        assert_eq!(
            proposal_events, 0,
            "{}: refused accept/reject must write 0 proposal mem_event rows",
            ex.label
        );
    }

    // Non-member (departed / removed member_b) gets 403 (42501, same as unknown UUID — no oracle).
    for non_member_prop in [
        w.excluded[2].pending_proposal_id, // b_group_shrunk_left
        w.excluded[3].pending_proposal_id, // b_group_shrunk_removed
        Uuid::new_v4(),
    ] {
        for verb in ["accept", "reject"] {
            let (st, body) = http_post(
                &http,
                &format!(
                    "{base}/v1/workspaces/{}/memory/proposals/{non_member_prop}/{verb}",
                    w.ws
                ),
                &token_b,
            )
            .await;
            assert_eq!(
                st, 403,
                "non-member / unknown POST proposals/{verb} must return 403 (42501): {body}"
            );
        }
    }

    // 6. Memory receipt: excluded DM receipts -> 404; mixed public receipt strips group DM rows;
    //    positive control receipts -> 200 with their rows.
    for ex in &w.excluded {
        let (st, body) = http_get(
            &http,
            &format!(
                "{base}/v1/workspaces/{}/agent-runs/{}/memory-receipt",
                w.ws, ex.run_id
            ),
            &token,
        )
        .await;
        assert_eq!(
            st, 404,
            "{}: excluded DM receipt must return 404: {body}",
            ex.label
        );
    }
    for pos in [&w.personal_agent_dm, &w.public_ch] {
        let (st, body) = http_get(
            &http,
            &format!(
                "{base}/v1/workspaces/{}/agent-runs/{}/memory-receipt",
                w.ws, pos.run_id
            ),
            &token,
        )
        .await;
        assert_eq!(st, 200, "{}: positive receipt 200: {body}", pos.label);
        assert_eq!(body["receipt"]["servedCount"].as_i64(), Some(2));
    }
    let (st_mix, mix_body) = http_get(
        &http,
        &format!(
            "{base}/v1/workspaces/{}/agent-runs/{}/memory-receipt",
            w.ws, w.mixed_public_run_id
        ),
        &token,
    )
    .await;
    assert_eq!(st_mix, 200, "mixed public receipt: {mix_body}");
    assert_eq!(
        mix_body["receipt"]["servedCount"].as_i64(),
        Some(2),
        "mixed receipt must count only the 2 readable public rows, not group DM rows: {mix_body}"
    );
    let mix_digests = ids_from_array(&mix_body["receipt"], "digests");
    let mix_items = ids_from_array(&mix_body["receipt"], "items");
    assert_eq!(mix_digests, vec![w.public_ch.digest_id.to_string()]);
    assert_eq!(mix_items, vec![w.public_ch.item_id.to_string()]);

    // 7. Positive control for migration 201's `mem_reject_proposal`: active member can still reject
    //    pending proposals on ⓒ (1:1 human+agent DM) and ⓓ (public channel).
    for pos in [&w.personal_agent_dm, &w.public_ch] {
        let (st, body) = http_post(
            &http,
            &format!(
                "{base}/v1/workspaces/{}/memory/proposals/{}/reject",
                w.ws, pos.pending_proposal_id
            ),
            &token,
        )
        .await;
        assert_eq!(
            st, 200,
            "{}: positive control POST proposals/reject must succeed: {body}",
            pos.label
        );
        assert_eq!(body["proposal"]["status"].as_str(), Some("rejected"));
    }
}

// ---------------------------------------------------------------------------
// Test 2: Direct SQL RLS (`momo_app`) + topic policies + worker embed backfill (`momo_memory`)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn group_origin_dm_rows_are_hidden_under_direct_rls_and_worker_backfill_reads() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wk = worker_memory_pool().await;
    let w = build_world(&su).await;

    let excluded_channels: Vec<Uuid> = w.excluded.iter().map(|e| e.channel_id).collect();
    let excluded_digests: Vec<Uuid> = w.excluded.iter().map(|e| e.digest_id).collect();
    let excluded_items: Vec<Uuid> = w.excluded.iter().map(|e| e.item_id).collect();
    let excluded_proposals: Vec<Uuid> = w
        .excluded
        .iter()
        .flat_map(|e| [e.pending_proposal_id, e.accepted_proposal_id])
        .collect();
    let excluded_events: Vec<Uuid> = w
        .excluded
        .iter()
        .flat_map(|e| [e.event_with_channel_id, e.event_legacy_null_channel_id])
        .collect();
    let excluded_runs: Vec<Uuid> = w.excluded.iter().map(|e| e.run_id).collect();

    // 1. Direct `momo_app` RLS reads across every readable memory table and search function.
    {
        let mut tx = app.begin().await.expect("app begin");
        sqlx::query(
            "SELECT set_config('app.workspace_id', $1, true), set_config('app.member_id', $2, true)",
        )
        .bind(w.ws.to_string())
        .bind(w.member_a.id.to_string())
        .execute(&mut *tx)
        .await
        .expect("set gucs");

        let digests: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM mem_digest")
            .fetch_all(&mut *tx)
            .await
            .expect("mem_digest");
        assert!(digests.contains(&w.personal_agent_dm.digest_id));
        assert!(digests.contains(&w.public_ch.digest_id));
        assert!(!digests.contains(&w.poisoned_digest_id));
        for id in &excluded_digests {
            assert!(!digests.contains(id), "direct mem_digest leaked {id}");
        }

        let items: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM mem_item")
            .fetch_all(&mut *tx)
            .await
            .expect("mem_item");
        assert!(items.contains(&w.personal_agent_dm.item_id));
        assert!(items.contains(&w.public_ch.item_id));
        assert!(!items.contains(&w.poisoned_item_id));
        for id in &excluded_items {
            assert!(!items.contains(id), "direct mem_item leaked {id}");
        }

        let ev_channels: Vec<Uuid> =
            sqlx::query_scalar("SELECT DISTINCT channel_id FROM mem_evidence")
                .fetch_all(&mut *tx)
                .await
                .expect("mem_evidence");
        assert!(ev_channels.contains(&w.personal_agent_dm.channel_id));
        assert!(ev_channels.contains(&w.public_ch.channel_id));
        for ch in &excluded_channels {
            assert!(
                !ev_channels.contains(ch),
                "direct mem_evidence (digest or item) leaked excluded channel {ch}"
            );
        }
        let poisoned_ev_count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM mem_evidence WHERE digest_id = $1 OR item_id = $2",
        )
        .bind(w.poisoned_digest_id)
        .bind(w.poisoned_item_id)
        .fetch_one(&mut *tx)
        .await
        .expect("poisoned evidence count");
        assert_eq!(poisoned_ev_count, 0, "poisoned evidence must be hidden");

        let proposals: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM mem_proposal")
            .fetch_all(&mut *tx)
            .await
            .expect("mem_proposal");
        assert!(proposals.contains(&w.personal_agent_dm.pending_proposal_id));
        assert!(proposals.contains(&w.personal_agent_dm.accepted_proposal_id));
        assert!(proposals.contains(&w.public_ch.pending_proposal_id));
        assert!(proposals.contains(&w.public_ch.accepted_proposal_id));
        for id in &excluded_proposals {
            assert!(!proposals.contains(id), "direct mem_proposal leaked {id}");
        }

        let events: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM mem_event")
            .fetch_all(&mut *tx)
            .await
            .expect("mem_event");
        assert!(events.contains(&w.personal_agent_dm.event_with_channel_id));
        assert!(events.contains(&w.personal_agent_dm.event_legacy_null_channel_id));
        assert!(events.contains(&w.public_ch.event_with_channel_id));
        assert!(events.contains(&w.public_ch.event_legacy_null_channel_id));
        for id in &excluded_events {
            assert!(!events.contains(id), "direct mem_event leaked {id}");
        }

        let servings: Vec<Uuid> = sqlx::query_scalar("SELECT run_id FROM mem_serving")
            .fetch_all(&mut *tx)
            .await
            .expect("mem_serving");
        assert!(servings.contains(&w.personal_agent_dm.run_id));
        assert!(servings.contains(&w.public_ch.run_id));
        assert!(servings.contains(&w.mixed_public_run_id));
        for run_id in &excluded_runs {
            assert!(
                !servings.contains(run_id),
                "direct mem_serving leaked {run_id}"
            );
        }

        let cursors: Vec<Uuid> = sqlx::query_scalar("SELECT channel_id FROM mem_cursor")
            .fetch_all(&mut *tx)
            .await
            .expect("mem_cursor");
        assert!(cursors.contains(&w.personal_agent_dm.channel_id));
        assert!(cursors.contains(&w.public_ch.channel_id));
        for ch in &excluded_channels {
            assert!(!cursors.contains(ch), "direct mem_cursor leaked {ch}");
        }

        let search_hits: Vec<Uuid> =
            sqlx::query_scalar("SELECT id FROM mem_search_items($1, 50, NULL::uuid, NULL::text)")
                .bind(SEARCH_KEY)
                .fetch_all(&mut *tx)
                .await
                .expect("mem_search_items");
        assert!(search_hits.contains(&w.personal_agent_dm.item_id));
        assert!(search_hits.contains(&w.public_ch.item_id));
        assert!(!search_hits.contains(&w.poisoned_item_id));
        for id in &excluded_items {
            assert!(!search_hits.contains(id), "mem_search_items leaked {id}");
        }

        // mem_topic_summary_ok: false for every excluded DM topic, true for ⓒ and ⓓ.
        for pos in [&w.personal_agent_dm, &w.public_ch] {
            let ok: bool = sqlx::query_scalar("SELECT mem_topic_summary_ok($1)")
                .bind(pos.topic_id)
                .fetch_one(&mut *tx)
                .await
                .expect("topic_summary_ok pos");
            assert!(
                ok,
                "{}: positive control topic summary must be ok",
                pos.label
            );
        }
        for ex in &w.excluded {
            let ok: bool = sqlx::query_scalar("SELECT mem_topic_summary_ok($1)")
                .bind(ex.topic_id)
                .fetch_one(&mut *tx)
                .await
                .expect("topic_summary_ok ex");
            assert!(
                !ok,
                "{}: excluded DM topic summary must return false",
                ex.label
            );
        }

        tx.rollback().await.expect("app rollback");
    }

    // 2. Topic RLS policies (`mem_topic_sel` / `mem_topic_summary_sel`): verify in a rolled-back
    //    tx with temporary SELECT granted to momo_app so future API exposure cannot leak group DMs.
    {
        let mut tx = su.begin().await.expect("su begin");
        sqlx::query("GRANT SELECT ON mem_topic, mem_topic_summary TO momo_app")
            .execute(&mut *tx)
            .await
            .expect("temp grant");
        sqlx::query(
            "SELECT set_config('app.workspace_id', $1, true), set_config('app.member_id', $2, true)",
        )
        .bind(w.ws.to_string())
        .bind(w.member_a.id.to_string())
        .execute(&mut *tx)
        .await
        .expect("set gucs");
        sqlx::query("SET LOCAL ROLE momo_app")
            .execute(&mut *tx)
            .await
            .expect("set role");

        let topics: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM mem_topic")
            .fetch_all(&mut *tx)
            .await
            .expect("mem_topic");
        assert!(topics.contains(&w.personal_agent_dm.topic_id));
        assert!(topics.contains(&w.public_ch.topic_id));
        for ex in &w.excluded {
            assert!(
                !topics.contains(&ex.topic_id),
                "{}: mem_topic_sel leaked excluded DM topic",
                ex.label
            );
        }

        let topic_summaries: Vec<Uuid> =
            sqlx::query_scalar("SELECT topic_id FROM mem_topic_summary")
                .fetch_all(&mut *tx)
                .await
                .expect("mem_topic_summary");
        assert!(topic_summaries.contains(&w.personal_agent_dm.topic_id));
        assert!(topic_summaries.contains(&w.public_ch.topic_id));
        for ex in &w.excluded {
            assert!(
                !topic_summaries.contains(&ex.topic_id),
                "{}: mem_topic_summary_sel leaked excluded DM topic summary",
                ex.label
            );
        }

        tx.rollback().await.expect("su rollback");
    }

    // 3. Worker embedding backfill (`mem_items_to_embed` & `mem_embedding_stats` as `momo_memory`)
    {
        let mut tx = wk.begin().await.expect("wk begin");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(w.ws.to_string())
            .execute(&mut *tx)
            .await
            .expect("ws guc");

        let to_embed: Vec<Uuid> =
            sqlx::query_scalar("SELECT item_id FROM mem_items_to_embed($1, 100)")
                .bind(EMBED_MODEL)
                .fetch_all(&mut *tx)
                .await
                .expect("mem_items_to_embed");
        assert!(
            to_embed.contains(&w.personal_agent_dm.item_id),
            "positive control ⓒ must stay eligible for embedding backfill"
        );
        assert!(
            to_embed.contains(&w.public_ch.item_id),
            "positive control ⓓ must stay eligible for embedding backfill"
        );
        assert!(
            !to_embed.contains(&w.poisoned_item_id),
            "cross-channel poisoned item must not enter embedding backfill"
        );
        for id in &excluded_items {
            assert!(
                !to_embed.contains(id),
                "mem_items_to_embed leaked excluded DM item {id}"
            );
        }

        let (live_items, embedded_items): (i64, i64) =
            sqlx::query_as("SELECT live_items, embedded_items FROM mem_embedding_stats($1)")
                .bind(EMBED_MODEL)
                .fetch_one(&mut *tx)
                .await
                .expect("mem_embedding_stats");
        assert_eq!(
            live_items, 2,
            "mem_embedding_stats must count only the 2 non-excluded live items (ⓒ + ⓓ), got {live_items}"
        );
        assert_eq!(embedded_items, 0);

        tx.rollback().await.expect("wk rollback");
    }
}
