//! #6397 (#6364 후속) / ADR-0221 D1 · ADR-0196 증보 불변식 2 — migration 202의
//! 기존 그룹 출신 DM 팀 기억 정리 SQL(`server/Migrations/202_mem_group_dm_legacy_purge.sql`)을
//! 파일에서 그대로 읽어 실제 격리 PostgreSQL(`pgvector/pgvector:pg18`)에서 검증한다.
//!
//! 테스트 하네스는 migration 전체(202 포함)를 먼저 적용하므로 202 적용 전 상태를 따로 만들 수 없다.
//! 대신 202 적용 후 DB에 그룹 출신 DM(ⓐ 2종 · ⓑ 5종) · 사람끼리 DM(ⓒ-보조) · 교차 오염 행 ·
//! 개인 1:1 DM(ⓒ) · 공개 채널(ⓓ) · 다른 워크스페이스의 행을 심고, `202_mem_group_dm_legacy_purge.sql`
//! 원본 파일을 `psql`로 두 번 실행해 다음 불변식을 잰다:
//!   1. 제외 대상 DM 및 교차 오염 행은 모든 정리 대상 테이블에서 0건, 혼합 영수증은 정상 공개 ID만 순서대로 보존
//!   2. 개인 1:1 DM(ⓒ)과 공개 채널(ⓓ)의 정상 행은 개수·ID·본문·`xmin` 그대로 보존
//!   3. 다른 워크스페이스의 모든 `mem_*` 행은 개수·키·`xmin` 무변화
//!   4. 두 번째 실행의 모든 삭제·정리 건수는 0건(멱등)이며, `RAISE NOTICE`는 건수만 기록(내용·식별자·UUID 0)
//!   5. 비-BYPASSRLS 역할은 `42501`로 거절되고, 정리 뒤에도 삭제 가드(`mem_settings_epoch_no_delete_trg`),
//!      `FORCE RLS`, `mem_item_suppressed` 트리거 및 핵심 CHECK 제약이 그대로 동작
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!   --test group_dm_memory_legacy_purge_pg -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | sabotage that makes it red |
//! |---|---|
//! | `group_origin_dm_legacy_purge_deletes_only_excluded_rows_idempotently_with_counts_only_notice` | 202 판정을 넓히면(예: `c.kind = 'dm'` 또는 `AND NOT (...)` 완화) 개인 1:1·공개 채널·타 워크스페이스 보존 단정이 RED; 판정 일부를 빼거나 정리 테이블을 누락하면 제외 DM 0건·교차 오염 정리·혼합 영수증·NOTICE 단정이 RED |
//! | `group_origin_dm_legacy_purge_requires_bypassrls_and_preserves_delete_guard_and_constraints` | 202의 BYPASSRLS 가드를 빼면 `momo_app` 실행이 `42501` 대신 통과해 RED; 삭제 가드/FORCE RLS/제약을 건드리면 사후 불변식 단정이 RED |

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;

use momo_db::migrate::default_migrations_dir;
use momo_db::sqlx;
use momo_db::PgPool;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool_with_max, resolve_psql,
    superuser_pool_with_max, test_lock,
};
use serde_json::json;
use uuid::Uuid;

const EMBED_MODEL: &str = "test-embed-e5-6397-purge";
const CANARY_BODY_MARKER: &str = "LEGACY_PURGE_CANARY_SECRET_TOKEN_6397";

const NOTICE_KEYS: [&str; 14] = [
    "digests",
    "items",
    "evidence",
    "proposals",
    "embeddings",
    "topics",
    "topic_summaries",
    "servings_deleted",
    "servings_scrubbed",
    "cons_states",
    "cons_pairs",
    "cursors",
    "suppress",
    "suppress_msg",
];

fn migration_202_path() -> PathBuf {
    let path = default_migrations_dir().join("202_mem_group_dm_legacy_purge.sql");
    assert!(
        path.is_file(),
        "migration 202 file must exist at {}",
        path.display()
    );
    path
}

async fn superuser_pool() -> PgPool {
    superuser_pool_with_max(4).await
}

async fn momo_app_pool() -> PgPool {
    momo_app_pool_with_max(4).await
}

// ---------------------------------------------------------------------------
// Execution + NOTICE parsing
// ---------------------------------------------------------------------------

struct PurgeRunOutput {
    notice_payload: String,
    counts: BTreeMap<String, i64>,
}

fn run_migration_202_via_psql() -> PurgeRunOutput {
    let sql_path = migration_202_path();
    let output = Command::new(resolve_psql())
        .env("LC_MESSAGES", "C")
        .arg(database_url())
        .args([
            "-v",
            "ON_ERROR_STOP=1",
            "--no-psqlrc",
            "--single-transaction",
            "-c",
            "SET LOCAL client_min_messages = notice;",
        ])
        .arg("-f")
        .arg(&sql_path)
        .output()
        .expect("spawn psql for migration 202");

    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    assert!(
        output.status.success(),
        "migration 202 psql execution failed (code={:?})\nstdout:\n{stdout}\nstderr:\n{stderr}",
        output.status.code()
    );

    let notices: Vec<String> = stderr
        .lines()
        .filter_map(|line| {
            line.split_once("NOTICE:")
                .map(|(_, rest)| rest.trim().to_string())
        })
        .collect();
    assert_eq!(
        notices.len(),
        1,
        "expected exactly one NOTICE line from migration 202, got {notices:?}\nfull stderr:\n{stderr}"
    );
    let notice_payload = notices.into_iter().next().unwrap();
    let prefix = "202 mem group-dm legacy purge:";
    let rest = notice_payload
        .strip_prefix(prefix)
        .unwrap_or_else(|| panic!("unexpected NOTICE format: {notice_payload:?}"))
        .trim();

    let mut counts = BTreeMap::new();
    for pair in rest.split_whitespace() {
        let (k, v) = pair.split_once('=').unwrap_or_else(|| {
            panic!("malformed count token {pair:?} in NOTICE {notice_payload:?}")
        });
        let n: i64 = v
            .parse()
            .unwrap_or_else(|e| panic!("non-integer count {v:?} for {k}: {e}"));
        assert!(
            counts.insert(k.to_string(), n).is_none(),
            "duplicate key {k} in NOTICE"
        );
    }
    assert_eq!(
        counts.len(),
        NOTICE_KEYS.len(),
        "NOTICE key set mismatch: {counts:?}"
    );
    for key in NOTICE_KEYS {
        assert!(
            counts.contains_key(key),
            "missing key {key} in NOTICE: {counts:?}"
        );
    }

    PurgeRunOutput {
        notice_payload,
        counts,
    }
}

fn contains_uuid(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() < 36 {
        return false;
    }
    for i in 0..=bytes.len() - 36 {
        let s = &bytes[i..i + 36];
        let hyphens_ok = s[8] == b'-' && s[13] == b'-' && s[18] == b'-' && s[23] == b'-';
        if !hyphens_ok {
            continue;
        }
        let hex_ok = s
            .iter()
            .enumerate()
            .all(|(idx, b)| matches!(idx, 8 | 13 | 18 | 23) || b.is_ascii_hexdigit());
        if hex_ok {
            return true;
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Seed helpers
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct SeededChannelMemory {
    label: &'static str,
    channel_id: Uuid,
    msg_1: Uuid,
    msg_2: Uuid,
    digest_1: Uuid,
    digest_2: Uuid,
    item_1: Uuid,
    item_2: Uuid,
    root_topic_id: Uuid,
    child_topic_id: Uuid,
    run_id: Uuid,
    pending_add_prop_id: Uuid,
    accepted_add_prop_id: Uuid,
    pending_merge_prop_id: Uuid,
    suppress_hash: String,
    event_id: Uuid,
}

async fn seed_workspace(su: &PgPool, tag: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(id)
        .bind(format!("p6397-{tag}-{}", &id.simple().to_string()[..10]))
        .execute(su)
        .await
        .expect("workspace");
    id
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str, tag: &str) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let handle = format!("h6397-{tag}-{}", &id.simple().to_string()[..8]);
    let email = format!("{handle}@purge6397.test");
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
         VALUES ($1, $2, $3, true, momo_password_hash('purge-test-password-6397'))",
    )
    .bind(id)
    .bind(ws)
    .bind(&email)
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
    (id, handle)
}

async fn seed_agent(su: &PgPool, ws: Uuid, owner: Uuid, tag: &str) -> Uuid {
    let id = Uuid::new_v4();
    let handle = format!("ag6397-{tag}-{}", &id.simple().to_string()[..8]);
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
) -> (Uuid, Option<String>) {
    let id = Uuid::new_v4();
    let dm_key = (kind == "dm").then(|| match dm_key_prefix {
        Some(prefix) => format!("{prefix}{id}"),
        None => format!("{}{}", id.simple(), id.simple()),
    });
    let name = (kind != "dm").then(|| format!("ch6397-{}", &id.simple().to_string()[..8]));
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by, dm_key) \
         VALUES ($1, $2, $3::channel_kind, $4, '', $5, $6)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind(&name)
    .bind(creator)
    .bind(&dm_key)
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
    (id, dm_key.or(name))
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

async fn seed_full_channel_memory(
    su: &PgPool,
    ws: Uuid,
    label: &'static str,
    channel_id: Uuid,
    is_dm: bool,
    author: Uuid,
    agent: Uuid,
) -> SeededChannelMemory {
    let (msg_1, seq_1) = seed_message(
        su,
        ws,
        channel_id,
        author,
        &format!("{CANARY_BODY_MARKER} msg1 ({label})"),
    )
    .await;
    let (msg_2, seq_2) = seed_message(
        su,
        ws,
        channel_id,
        author,
        &format!("{CANARY_BODY_MARKER} msg2 ({label})"),
    )
    .await;

    // 1. mem_cursor
    sqlx::query("INSERT INTO mem_cursor (channel_id, workspace_id, last_seq) VALUES ($1, $2, $3)")
        .bind(channel_id)
        .bind(ws)
        .bind(seq_2)
        .execute(su)
        .await
        .expect("mem_cursor");

    // 2. mem_digest (2 rows) + mem_evidence(digest_id)
    let digest_1 = Uuid::new_v4();
    let digest_2 = Uuid::new_v4();
    for (did, seq, mid, tag) in [
        (digest_1, seq_1, msg_1, "d1"),
        (digest_2, seq_2, msg_2, "d2"),
    ] {
        sqlx::query(
            "INSERT INTO mem_digest \
             (id, workspace_id, channel_id, level, from_seq, to_seq, body, source_count, prompt_version) \
             VALUES ($1, $2, $3, 'window', $4, $4, $5, 1, 'digest-v2')",
        )
        .bind(did)
        .bind(ws)
        .bind(channel_id)
        .bind(seq)
        .bind(format!("{CANARY_BODY_MARKER} digest {tag} ({label})"))
        .execute(su)
        .await
        .expect("mem_digest");

        sqlx::query(
            "INSERT INTO mem_evidence (workspace_id, digest_id, message_id, channel_id) \
             VALUES ($1, $2, $3, $4)",
        )
        .bind(ws)
        .bind(did)
        .bind(mid)
        .bind(channel_id)
        .execute(su)
        .await
        .expect("digest evidence");
    }

    // 3. mem_item (2 rows) + mem_evidence(item_id) + mem_item_embedding (2 rows)
    let item_1 = Uuid::new_v4();
    let item_2 = Uuid::new_v4();
    let (space_kind, owner_member_id) = if is_dm {
        ("personal", Some(author))
    } else {
        ("channel", None)
    };
    for (iid, mid, tag) in [(item_1, msg_1, "i1"), (item_2, msg_2, "i2")] {
        sqlx::query(
            "INSERT INTO mem_item \
             (id, workspace_id, space_kind, channel_id, owner_member_id, kind, origin, body, \
              valid_from, content_hash, extractor_version, source_count) \
             VALUES ($1, $2, $3, $4, $5, 'fact', 'extracted', $6, now(), $7, 'items-v1', 1)",
        )
        .bind(iid)
        .bind(ws)
        .bind(space_kind)
        .bind(channel_id)
        .bind(owner_member_id)
        .bind(format!("{CANARY_BODY_MARKER} item {tag} ({label})"))
        .bind(format!("hash-item-{label}-{tag}-{}", iid.simple()))
        .execute(su)
        .await
        .expect("mem_item");

        sqlx::query(
            "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) \
             VALUES ($1, $2, $3, $4)",
        )
        .bind(ws)
        .bind(iid)
        .bind(mid)
        .bind(channel_id)
        .execute(su)
        .await
        .expect("item evidence");

        sqlx::query(
            "INSERT INTO mem_item_embedding (item_id, workspace_id, model, dims, embedding) \
             VALUES ($1, $2, $3, 384, array_fill(0.01::real, ARRAY[384])::vector)",
        )
        .bind(iid)
        .bind(ws)
        .bind(EMBED_MODEL)
        .execute(su)
        .await
        .expect("mem_item_embedding");
    }

    // 4. mem_topic (depth 0 root + depth 1 child) + mem_item.topic_id link + mem_topic_summary
    let root_topic_id = Uuid::new_v4();
    let root_label = format!("루트-{}", &root_topic_id.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO mem_topic \
         (id, workspace_id, channel_id, parent_id, depth, owner_member_id, label, label_key, created_by_item_id) \
         VALUES ($1, $2, $3, NULL, 0, $4, $5, $5, $6)",
    )
    .bind(root_topic_id)
    .bind(ws)
    .bind(channel_id)
    .bind(owner_member_id)
    .bind(&root_label)
    .bind(item_1)
    .execute(su)
    .await
    .expect("root mem_topic");

    let child_topic_id = Uuid::new_v4();
    let child_label = format!("하위-{}", &child_topic_id.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO mem_topic \
         (id, workspace_id, channel_id, parent_id, depth, owner_member_id, label, label_key, created_by_item_id) \
         VALUES ($1, $2, $3, $4, 1, $5, $6, $6, NULL)",
    )
    .bind(child_topic_id)
    .bind(ws)
    .bind(channel_id)
    .bind(root_topic_id)
    .bind(owner_member_id)
    .bind(&child_label)
    .execute(su)
    .await
    .expect("child mem_topic");

    sqlx::query("UPDATE mem_item SET topic_id = $1 WHERE id IN ($2, $3)")
        .bind(child_topic_id)
        .bind(item_1)
        .bind(item_2)
        .execute(su)
        .await
        .expect("link mem_item.topic_id");

    sqlx::query(
        "INSERT INTO mem_topic_summary \
         (topic_id, workspace_id, channel_id, body, item_ids, item_hash, prompt_version) \
         VALUES ($1, $2, $3, $4, $5, $6, 'topic-v1')",
    )
    .bind(child_topic_id)
    .bind(ws)
    .bind(channel_id)
    .bind(format!("{CANARY_BODY_MARKER} topic summary ({label})"))
    .bind(vec![item_1, item_2])
    .bind(format!("hash-tsum-{}", child_topic_id.simple()))
    .execute(su)
    .await
    .expect("mem_topic_summary");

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
    .bind(msg_1)
    .execute(su)
    .await
    .expect("agent_run");

    sqlx::query(
        "INSERT INTO mem_serving \
         (workspace_id, run_id, channel_id, digest_ids, item_ids, withheld_count, budget_chars, used_chars) \
         VALUES ($1, $2, $3, $4, $5, 0, 6000, 120)",
    )
    .bind(ws)
    .bind(run_id)
    .bind(channel_id)
    .bind(vec![digest_1])
    .bind(vec![item_1])
    .execute(su)
    .await
    .expect("mem_serving");

    // 6. mem_proposal: pending add + accepted add shell + pending merge
    let pending_add_prop_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_proposal \
         (id, workspace_id, channel_id, run_id, agent_member_id, requester_member_id, \
          kind, body, evidence_message_ids, content_hash, status, op) \
         VALUES ($1, $2, $3, $4, $5, $6, 'fact', $7, $8, $9, 'pending', 'add')",
    )
    .bind(pending_add_prop_id)
    .bind(ws)
    .bind(channel_id)
    .bind(run_id)
    .bind(agent)
    .bind(author)
    .bind(format!("{CANARY_BODY_MARKER} pending add ({label})"))
    .bind(vec![msg_1])
    .bind(format!("hash-padd-{}", pending_add_prop_id.simple()))
    .execute(su)
    .await
    .expect("pending add proposal");

    let accepted_add_prop_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_proposal \
         (id, workspace_id, channel_id, run_id, agent_member_id, requester_member_id, \
          kind, body, subject_key, evidence_message_ids, content_hash, status, decided_by, decided_at, item_id, op) \
         VALUES ($1, $2, $3, $4, $5, $6, 'fact', NULL, NULL, '{}'::uuid[], $7, 'accepted', $6, now(), $8, 'add')",
    )
    .bind(accepted_add_prop_id)
    .bind(ws)
    .bind(channel_id)
    .bind(run_id)
    .bind(agent)
    .bind(author)
    .bind(format!("hash-pacc-{}", accepted_add_prop_id.simple()))
    .bind(item_1)
    .execute(su)
    .await
    .expect("accepted add proposal");

    let pending_merge_prop_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_proposal \
         (id, workspace_id, channel_id, run_id, agent_member_id, requester_member_id, \
          kind, body, evidence_message_ids, content_hash, status, op, target_item_id, other_item_id) \
         VALUES ($1, $2, $3, NULL, NULL, NULL, 'fact', $4, $5, $6, 'pending', 'merge', $7, $8)",
    )
    .bind(pending_merge_prop_id)
    .bind(ws)
    .bind(channel_id)
    .bind(format!("{CANARY_BODY_MARKER} pending merge ({label})"))
    .bind(vec![msg_1])
    .bind(format!("hash-pmrg-{}", pending_merge_prop_id.simple()))
    .bind(item_1)
    .bind(item_2)
    .execute(su)
    .await
    .expect("pending merge proposal");

    // 7. mem_cons_state + mem_cons_pair
    sqlx::query(
        "INSERT INTO mem_cons_state (channel_id, workspace_id, last_run_at) VALUES ($1, $2, now())",
    )
    .bind(channel_id)
    .bind(ws)
    .execute(su)
    .await
    .expect("mem_cons_state");

    sqlx::query(
        "INSERT INTO mem_cons_pair (workspace_id, low_id, high_id, verdict) \
         VALUES ($1, LEAST($2, $3), GREATEST($2, $3), 'distinct')",
    )
    .bind(ws)
    .bind(item_1)
    .bind(item_2)
    .execute(su)
    .await
    .expect("mem_cons_pair");

    // 8. mem_suppress (distinct content_hash so mem_item_suppressed trigger never hits seeded items)
    //    + mem_suppress_msg
    let suppress_hash = format!("hash-suppress-{label}-{}", Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO mem_suppress (workspace_id, channel_id, content_hash) VALUES ($1, $2, $3)",
    )
    .bind(ws)
    .bind(channel_id)
    .bind(&suppress_hash)
    .execute(su)
    .await
    .expect("mem_suppress");

    sqlx::query(
        "INSERT INTO mem_suppress_msg (workspace_id, channel_id, message_id) VALUES ($1, $2, $3)",
    )
    .bind(ws)
    .bind(channel_id)
    .bind(msg_2)
    .execute(su)
    .await
    .expect("mem_suppress_msg");

    // 9. mem_event (audit ledger — preserved by migration 202)
    let event_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_event \
         (id, workspace_id, target_kind, target_id, action, actor_member_id, detail, channel_id, owner_member_id) \
         VALUES ($1, $2, 'item', $3, 'created', $4, $5, $6, $7)",
    )
    .bind(event_id)
    .bind(ws)
    .bind(item_1)
    .bind(author)
    .bind(json!({"source_count": 1}))
    .bind(channel_id)
    .bind(owner_member_id)
    .execute(su)
    .await
    .expect("mem_event");

    SeededChannelMemory {
        label,
        channel_id,
        msg_1,
        msg_2,
        digest_1,
        digest_2,
        item_1,
        item_2,
        root_topic_id,
        child_topic_id,
        run_id,
        pending_add_prop_id,
        accepted_add_prop_id,
        pending_merge_prop_id,
        suppress_hash,
        event_id,
    }
}

async fn bump_workspace_reset_epoch_to_1(app: &PgPool, ws: Uuid, owner_id: Uuid) {
    let mut tx = app.begin().await.expect("app begin");
    sqlx::query(
        "SELECT set_config('app.workspace_id', $1, true), set_config('app.member_id', $2, true)",
    )
    .bind(ws.to_string())
    .bind(owner_id.to_string())
    .execute(&mut *tx)
    .await
    .expect("set gucs");
    let _: serde_json::Value = sqlx::query_scalar("SELECT mem_reset_workspace(0)")
        .fetch_one(&mut *tx)
        .await
        .expect("mem_reset_workspace(0)");
    tx.commit().await.expect("commit mem_reset_workspace");
}

// ---------------------------------------------------------------------------
// Snapshot helpers (counts + primary keys + xmin for strict zero-mutation proof)
// ---------------------------------------------------------------------------

async fn workspace_mem_snapshot(
    su: &PgPool,
    ws: Uuid,
) -> BTreeMap<&'static str, Vec<(String, String)>> {
    let specs: [(&'static str, &'static str); 16] = [
        ("mem_digest", "SELECT id::text, xmin::text FROM mem_digest WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_item", "SELECT id::text, xmin::text FROM mem_item WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_evidence", "SELECT id::text, xmin::text FROM mem_evidence WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_proposal", "SELECT id::text, xmin::text FROM mem_proposal WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_item_embedding", "SELECT item_id::text || ':' || model, xmin::text FROM mem_item_embedding WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_topic", "SELECT id::text, xmin::text FROM mem_topic WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_topic_summary", "SELECT topic_id::text, xmin::text FROM mem_topic_summary WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_serving", "SELECT id::text, xmin::text FROM mem_serving WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_cons_state", "SELECT channel_id::text, xmin::text FROM mem_cons_state WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_cons_pair", "SELECT low_id::text || ':' || high_id::text, xmin::text FROM mem_cons_pair WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_cursor", "SELECT channel_id::text, xmin::text FROM mem_cursor WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_suppress", "SELECT channel_id::text || ':' || content_hash, xmin::text FROM mem_suppress WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_suppress_msg", "SELECT message_id::text, xmin::text FROM mem_suppress_msg WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_settings", "SELECT id::text, xmin::text FROM mem_settings WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_usage", "SELECT day::text, xmin::text FROM mem_usage WHERE workspace_id = $1 ORDER BY 1"),
        ("mem_event", "SELECT id::text, xmin::text FROM mem_event WHERE workspace_id = $1 ORDER BY 1"),
    ];
    let mut out = BTreeMap::new();
    for (name, sql) in specs {
        let rows: Vec<(String, String)> = sqlx::query_as(sql)
            .bind(ws)
            .fetch_all(su)
            .await
            .unwrap_or_else(|e| panic!("snapshot {name}: {e}"));
        out.insert(name, rows);
    }
    out
}

async fn count_for_channels(su: &PgPool, table: &str, ws: Uuid, channels: &[Uuid]) -> i64 {
    let sql =
        format!("SELECT count(*) FROM {table} WHERE workspace_id = $1 AND channel_id = ANY($2)");
    sqlx::query_scalar(&sql)
        .bind(ws)
        .bind(channels)
        .fetch_one(su)
        .await
        .unwrap_or_else(|e| panic!("count {table}: {e}"))
}

// ---------------------------------------------------------------------------
// Test 1: Full purge matrix, positive controls, other workspace, idempotency, NOTICE hygiene
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn group_origin_dm_legacy_purge_deletes_only_excluded_rows_idempotently_with_counts_only_notice(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    // --- Workspace A (target workspace with excluded DMs + positive controls + cross-channel rows) ---
    let ws_a = seed_workspace(&su, "a").await;
    let (owner_a, handle_a) = seed_human(&su, ws_a, "owner", "a").await;
    let (member_b, handle_b) = seed_human(&su, ws_a, "member", "b").await;
    let agent_a = seed_agent(&su, ws_a, owner_a, "a").await;
    bump_workspace_reset_epoch_to_1(&app, ws_a, owner_a).await;

    // 8 excluded DM variants (ⓐ 2 + ⓑ 5 + ⓒ-aux human-only 1:1 DM)
    let (a_group_3, k1) = seed_channel(
        &su,
        ws_a,
        "dm",
        Some("group:"),
        owner_a,
        &[owner_a, member_b, agent_a],
    )
    .await;
    let (a_admitted_3, k2) = seed_channel(
        &su,
        ws_a,
        "dm",
        Some("admitted:"),
        owner_a,
        &[owner_a, member_b, agent_a],
    )
    .await;

    let (b_group_left, k3) = seed_channel(
        &su,
        ws_a,
        "dm",
        Some("group:"),
        owner_a,
        &[owner_a, member_b, agent_a],
    )
    .await;
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(b_group_left)
        .bind(member_b)
        .execute(&su)
        .await
        .expect("leave");

    let (b_group_removed, k4) = seed_channel(
        &su,
        ws_a,
        "dm",
        Some("group:"),
        owner_a,
        &[owner_a, member_b, agent_a],
    )
    .await;
    sqlx::query("DELETE FROM membership WHERE channel_id = $1 AND member_id = $2")
        .bind(b_group_removed)
        .bind(member_b)
        .execute(&su)
        .await
        .expect("remove");

    let (b_admitted_left, k5) = seed_channel(
        &su,
        ws_a,
        "dm",
        Some("admitted:"),
        owner_a,
        &[owner_a, member_b, agent_a],
    )
    .await;
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(b_admitted_left)
        .bind(member_b)
        .execute(&su)
        .await
        .expect("leave");

    let (b_admitted_removed, k6) = seed_channel(
        &su,
        ws_a,
        "dm",
        Some("admitted:"),
        owner_a,
        &[owner_a, member_b, agent_a],
    )
    .await;
    sqlx::query("DELETE FROM membership WHERE channel_id = $1 AND member_id = $2")
        .bind(b_admitted_removed)
        .bind(member_b)
        .execute(&su)
        .await
        .expect("remove");

    let (b_unprefixed_left, k7) = seed_channel(
        &su,
        ws_a,
        "dm",
        None,
        owner_a,
        &[owner_a, member_b, agent_a],
    )
    .await;
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(b_unprefixed_left)
        .bind(member_b)
        .execute(&su)
        .await
        .expect("leave");

    let (c_human_dm, k8) = seed_channel(&su, ws_a, "dm", None, owner_a, &[owner_a, member_b]).await;

    // Positive controls in ws_a: ⓒ 1:1 human+agent DM & ⓓ public channel
    let (personal_dm_id, k_personal) =
        seed_channel(&su, ws_a, "dm", None, owner_a, &[owner_a, agent_a]).await;
    let (public_ch_id, k_public) = seed_channel(
        &su,
        ws_a,
        "public",
        None,
        owner_a,
        &[owner_a, member_b, agent_a],
    )
    .await;

    let mut excluded_seeds = Vec::new();
    for (label, ch_id) in [
        ("a_group_3", a_group_3),
        ("a_admitted_3", a_admitted_3),
        ("b_group_left", b_group_left),
        ("b_group_removed", b_group_removed),
        ("b_admitted_left", b_admitted_left),
        ("b_admitted_removed", b_admitted_removed),
        ("b_unprefixed_left", b_unprefixed_left),
        ("c_human_dm", c_human_dm),
    ] {
        excluded_seeds
            .push(seed_full_channel_memory(&su, ws_a, label, ch_id, true, owner_a, agent_a).await);
    }
    let personal_dm = seed_full_channel_memory(
        &su,
        ws_a,
        "c_personal_agent_dm",
        personal_dm_id,
        true,
        owner_a,
        agent_a,
    )
    .await;
    let public_ch = seed_full_channel_memory(
        &su,
        ws_a,
        "d_public_ch",
        public_ch_id,
        false,
        owner_a,
        agent_a,
    )
    .await;

    // Preserved operational tables in ws_a: mem_settings (channel + member) & mem_usage
    sqlx::query(
        "INSERT INTO mem_settings (workspace_id, scope, channel_id, excluded) VALUES ($1, 'channel', $2, true)",
    )
    .bind(ws_a).bind(b_group_removed).execute(&su).await.expect("excluded dm mem_settings");
    sqlx::query(
        "INSERT INTO mem_settings (workspace_id, scope, channel_id, paused) VALUES ($1, 'channel', $2, false)",
    )
    .bind(ws_a).bind(public_ch_id).execute(&su).await.expect("public mem_settings");
    sqlx::query(
        "INSERT INTO mem_settings (workspace_id, scope, member_id, paused) VALUES ($1, 'member', $2, false)",
    )
    .bind(ws_a).bind(owner_a).execute(&su).await.expect("member mem_settings");
    sqlx::query("INSERT INTO mem_usage (workspace_id, day, tokens) VALUES ($1, current_date, 42)")
        .bind(ws_a)
        .execute(&su)
        .await
        .expect("mem_usage");

    // Cross-channel poisoned rows stored on public_ch, referencing excluded_seeds[3] (b_group_removed)
    let group_ref = &excluded_seeds[3];
    let (_, extra_seq) = seed_message(&su, ws_a, public_ch_id, owner_a, "public extra msg").await;

    let poisoned_digest_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_digest \
         (id, workspace_id, channel_id, level, from_seq, to_seq, body, source_count, prompt_version) \
         VALUES ($1, $2, $3, 'window', $4, $4, $5, 1, 'digest-v2')",
    )
    .bind(poisoned_digest_id).bind(ws_a).bind(public_ch_id).bind(extra_seq)
    .bind(format!("{CANARY_BODY_MARKER} poisoned digest"))
    .execute(&su).await.expect("poisoned digest");
    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, digest_id, message_id, channel_id) VALUES ($1, $2, $3, $4)",
    )
    .bind(ws_a).bind(poisoned_digest_id).bind(group_ref.msg_1).bind(group_ref.channel_id)
    .execute(&su).await.expect("poisoned digest evidence");

    let poisoned_item_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_item \
         (id, workspace_id, space_kind, channel_id, owner_member_id, kind, origin, body, \
          valid_from, content_hash, extractor_version, source_count) \
         VALUES ($1, $2, 'channel', $3, NULL, 'fact', 'extracted', $4, now(), $5, 'items-v1', 1)",
    )
    .bind(poisoned_item_id)
    .bind(ws_a)
    .bind(public_ch_id)
    .bind(format!("{CANARY_BODY_MARKER} poisoned item"))
    .bind(format!("hash-poisoned-item-{}", poisoned_item_id.simple()))
    .execute(&su)
    .await
    .expect("poisoned item");
    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) VALUES ($1, $2, $3, $4)",
    )
    .bind(ws_a).bind(poisoned_item_id).bind(group_ref.msg_1).bind(group_ref.channel_id)
    .execute(&su).await.expect("poisoned item evidence");
    sqlx::query(
        "INSERT INTO mem_item_embedding (item_id, workspace_id, model, dims, embedding) \
         VALUES ($1, $2, $3, 384, array_fill(0.02::real, ARRAY[384])::vector)",
    )
    .bind(poisoned_item_id)
    .bind(ws_a)
    .bind(EMBED_MODEL)
    .execute(&su)
    .await
    .expect("poisoned embedding");
    sqlx::query(
        "INSERT INTO mem_cons_pair (workspace_id, low_id, high_id, verdict) \
         VALUES ($1, LEAST($2, $3), GREATEST($2, $3), 'distinct')",
    )
    .bind(ws_a)
    .bind(poisoned_item_id)
    .bind(public_ch.item_1)
    .execute(&su)
    .await
    .expect("poisoned cons_pair");

    let poisoned_add_prop_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_proposal \
         (id, workspace_id, channel_id, run_id, agent_member_id, requester_member_id, \
          kind, body, evidence_message_ids, content_hash, status, op) \
         VALUES ($1, $2, $3, NULL, $4, $5, 'fact', $6, $7, $8, 'pending', 'add')",
    )
    .bind(poisoned_add_prop_id)
    .bind(ws_a)
    .bind(public_ch_id)
    .bind(agent_a)
    .bind(owner_a)
    .bind(format!("{CANARY_BODY_MARKER} poisoned add proposal"))
    .bind(vec![group_ref.msg_1])
    .bind(format!("hash-ppadd-{}", poisoned_add_prop_id.simple()))
    .execute(&su)
    .await
    .expect("poisoned add proposal");

    let poisoned_merge_prop_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_proposal \
         (id, workspace_id, channel_id, run_id, agent_member_id, requester_member_id, \
          kind, body, evidence_message_ids, content_hash, status, op, target_item_id, other_item_id) \
         VALUES ($1, $2, $3, NULL, NULL, NULL, 'fact', $4, $5, $6, 'pending', 'merge', $7, $8)",
    )
    .bind(poisoned_merge_prop_id).bind(ws_a).bind(public_ch_id)
    .bind(format!("{CANARY_BODY_MARKER} poisoned merge proposal"))
    .bind(vec![public_ch.msg_1])
    .bind(format!("hash-ppmrg-{}", poisoned_merge_prop_id.simple()))
    .bind(public_ch.item_1).bind(poisoned_item_id)
    .execute(&su).await.expect("poisoned merge proposal");

    // Cross-channel topic created by poisoned_item_id (+ child + summary) and a clean public item attached to it
    let poisoned_creator_root_topic = Uuid::new_v4();
    let poisoned_root_label = format!(
        "오염루트-{}",
        &poisoned_creator_root_topic.simple().to_string()[..8]
    );
    sqlx::query(
        "INSERT INTO mem_topic \
         (id, workspace_id, channel_id, parent_id, depth, owner_member_id, label, label_key, created_by_item_id) \
         VALUES ($1, $2, $3, NULL, 0, NULL, $4, $4, $5)",
    )
    .bind(poisoned_creator_root_topic).bind(ws_a).bind(public_ch_id)
    .bind(&poisoned_root_label).bind(poisoned_item_id)
    .execute(&su).await.expect("poisoned creator root topic");

    let poisoned_creator_child_topic = Uuid::new_v4();
    let poisoned_child_label = format!(
        "오염하위-{}",
        &poisoned_creator_child_topic.simple().to_string()[..8]
    );
    sqlx::query(
        "INSERT INTO mem_topic \
         (id, workspace_id, channel_id, parent_id, depth, owner_member_id, label, label_key, created_by_item_id) \
         VALUES ($1, $2, $3, $4, 1, NULL, $5, $5, NULL)",
    )
    .bind(poisoned_creator_child_topic).bind(ws_a).bind(public_ch_id)
    .bind(poisoned_creator_root_topic).bind(&poisoned_child_label)
    .execute(&su).await.expect("poisoned creator child topic");

    sqlx::query(
        "INSERT INTO mem_topic_summary \
         (topic_id, workspace_id, channel_id, body, item_ids, item_hash, prompt_version) \
         VALUES ($1, $2, $3, $4, $5, $6, 'topic-v1')",
    )
    .bind(poisoned_creator_child_topic)
    .bind(ws_a)
    .bind(public_ch_id)
    .bind(format!(
        "{CANARY_BODY_MARKER} poisoned creator topic summary"
    ))
    .bind(vec![public_ch.item_1])
    .bind(format!(
        "hash-pcts-{}",
        poisoned_creator_child_topic.simple()
    ))
    .execute(&su)
    .await
    .expect("poisoned creator topic summary");

    let detached_public_item_id = Uuid::new_v4();
    let detached_public_body = "clean public item detached from purged topic";
    sqlx::query(
        "INSERT INTO mem_item \
         (id, workspace_id, space_kind, channel_id, owner_member_id, kind, origin, body, \
          valid_from, content_hash, extractor_version, source_count, topic_id) \
         VALUES ($1, $2, 'channel', $3, NULL, 'fact', 'extracted', $4, now(), $5, 'items-v1', 1, $6)",
    )
    .bind(detached_public_item_id).bind(ws_a).bind(public_ch_id)
    .bind(detached_public_body)
    .bind(format!("hash-detached-{}", detached_public_item_id.simple()))
    .bind(poisoned_creator_child_topic)
    .execute(&su).await.expect("detached public item");
    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) VALUES ($1, $2, $3, $4)",
    )
    .bind(ws_a).bind(detached_public_item_id).bind(public_ch.msg_1).bind(public_ch_id)
    .execute(&su).await.expect("detached public item evidence");

    // Clean public topic whose summary cites [public_ch.item_1, poisoned_item_id] -> summary purged, topic preserved
    let clean_topic_poisoned_summary_id = Uuid::new_v4();
    let clean_topic_label = format!(
        "정상주제-{}",
        &clean_topic_poisoned_summary_id.simple().to_string()[..8]
    );
    sqlx::query(
        "INSERT INTO mem_topic \
         (id, workspace_id, channel_id, parent_id, depth, owner_member_id, label, label_key, created_by_item_id) \
         VALUES ($1, $2, $3, NULL, 0, NULL, $4, $4, $5)",
    )
    .bind(clean_topic_poisoned_summary_id).bind(ws_a).bind(public_ch_id)
    .bind(&clean_topic_label).bind(public_ch.item_1)
    .execute(&su).await.expect("clean topic with poisoned summary");
    sqlx::query(
        "INSERT INTO mem_topic_summary \
         (topic_id, workspace_id, channel_id, body, item_ids, item_hash, prompt_version) \
         VALUES ($1, $2, $3, $4, $5, $6, 'topic-v1')",
    )
    .bind(clean_topic_poisoned_summary_id)
    .bind(ws_a)
    .bind(public_ch_id)
    .bind(format!("{CANARY_BODY_MARKER} mixed topic summary"))
    .bind(vec![public_ch.item_1, poisoned_item_id])
    .bind(format!(
        "hash-mixed-tsum-{}",
        clean_topic_poisoned_summary_id.simple()
    ))
    .execute(&su)
    .await
    .expect("mixed topic summary");

    // Mixed public receipt referencing [public_1, excluded, poisoned, public_2] -> scrubbed preserving order
    let mixed_public_run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(mixed_public_run_id).bind(ws_a).bind(agent_a).bind(public_ch_id).bind(public_ch.msg_1)
    .execute(&su).await.expect("mixed public agent_run");
    sqlx::query(
        "INSERT INTO mem_serving \
         (workspace_id, run_id, channel_id, digest_ids, item_ids, withheld_count, budget_chars, used_chars) \
         VALUES ($1, $2, $3, $4, $5, 0, 6000, 300)",
    )
    .bind(ws_a).bind(mixed_public_run_id).bind(public_ch_id)
    .bind(vec![public_ch.digest_1, group_ref.digest_1, poisoned_digest_id, public_ch.digest_2])
    .bind(vec![public_ch.item_1, group_ref.item_1, poisoned_item_id, public_ch.item_2])
    .execute(&su).await.expect("mixed public mem_serving");

    // --- Workspace B (unrelated clean tenant: MUST experience 0 deletes and 0 updates) ---
    let ws_other = seed_workspace(&su, "other").await;
    let (owner_other, handle_other) = seed_human(&su, ws_other, "owner", "other").await;
    let agent_other = seed_agent(&su, ws_other, owner_other, "other").await;
    bump_workspace_reset_epoch_to_1(&app, ws_other, owner_other).await;
    let (other_dm_id, _) = seed_channel(
        &su,
        ws_other,
        "dm",
        None,
        owner_other,
        &[owner_other, agent_other],
    )
    .await;
    let (other_pub_id, _) = seed_channel(
        &su,
        ws_other,
        "public",
        None,
        owner_other,
        &[owner_other, agent_other],
    )
    .await;
    let _other_dm = seed_full_channel_memory(
        &su,
        ws_other,
        "other_dm",
        other_dm_id,
        true,
        owner_other,
        agent_other,
    )
    .await;
    let _other_pub = seed_full_channel_memory(
        &su,
        ws_other,
        "other_pub",
        other_pub_id,
        false,
        owner_other,
        agent_other,
    )
    .await;
    sqlx::query(
        "INSERT INTO mem_settings (workspace_id, scope, channel_id, paused) VALUES ($1, 'channel', $2, false)",
    )
    .bind(ws_other).bind(other_pub_id).execute(&su).await.expect("other mem_settings");
    sqlx::query("INSERT INTO mem_usage (workspace_id, day, tokens) VALUES ($1, current_date, 99)")
        .bind(ws_other)
        .execute(&su)
        .await
        .expect("other mem_usage");

    // Snapshot ws_other across all 16 mem_* tables BEFORE Run 1
    let other_before = workspace_mem_snapshot(&su, ws_other).await;
    for (table, rows) in &other_before {
        assert!(
            !rows.is_empty(),
            "ws_other snapshot for {table} must be non-empty before purge"
        );
    }

    // Snapshot ws_a positive-control IDs + xmins BEFORE Run 1
    let ws_a_settings_before: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT id, xmin::text FROM mem_settings WHERE workspace_id = $1 ORDER BY 1",
    )
    .bind(ws_a)
    .fetch_all(&su)
    .await
    .expect("ws_a settings before");
    let ws_a_usage_before: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT day::text, tokens, xmin::text FROM mem_usage WHERE workspace_id = $1 ORDER BY 1",
    )
    .bind(ws_a)
    .fetch_all(&su)
    .await
    .expect("ws_a usage before");
    let ws_a_events_before: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT id, xmin::text FROM mem_event WHERE workspace_id = $1 ORDER BY 1")
            .bind(ws_a)
            .fetch_all(&su)
            .await
            .expect("ws_a events before");

    let pos_clean_items_before: Vec<(Uuid, String, String)> =
        sqlx::query_as("SELECT id, body, xmin::text FROM mem_item WHERE id = ANY($1) ORDER BY 1")
            .bind(vec![
                personal_dm.item_1,
                personal_dm.item_2,
                public_ch.item_1,
                public_ch.item_2,
            ])
            .fetch_all(&su)
            .await
            .expect("pos items before");
    let pos_clean_digests_before: Vec<(Uuid, String, String)> =
        sqlx::query_as("SELECT id, body, xmin::text FROM mem_digest WHERE id = ANY($1) ORDER BY 1")
            .bind(vec![
                personal_dm.digest_1,
                personal_dm.digest_2,
                public_ch.digest_1,
                public_ch.digest_2,
            ])
            .fetch_all(&su)
            .await
            .expect("pos digests before");
    let pos_clean_servings_before: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT run_id, xmin::text FROM mem_serving WHERE run_id = ANY($1) ORDER BY 1",
    )
    .bind(vec![personal_dm.run_id, public_ch.run_id])
    .fetch_all(&su)
    .await
    .expect("pos servings before");

    // --- Run 1 of migration 202 (loaded verbatim from server/Migrations/202_mem_group_dm_legacy_purge.sql) ---
    let run1 = run_migration_202_via_psql();

    // 1a. Verify NOTICE carries counts only (0 content/handles/channel names/dm_keys/UUIDs)
    assert!(
        !contains_uuid(&run1.notice_payload),
        "NOTICE must not contain any UUID: {:?}",
        run1.notice_payload
    );
    for forbidden in [
        CANARY_BODY_MARKER,
        handle_a.as_str(),
        handle_b.as_str(),
        handle_other.as_str(),
        "group:",
        "admitted:",
        k1.as_deref().unwrap_or(""),
        k2.as_deref().unwrap_or(""),
        k3.as_deref().unwrap_or(""),
        k4.as_deref().unwrap_or(""),
        k5.as_deref().unwrap_or(""),
        k6.as_deref().unwrap_or(""),
        k7.as_deref().unwrap_or(""),
        k8.as_deref().unwrap_or(""),
        k_personal.as_deref().unwrap_or(""),
        k_public.as_deref().unwrap_or(""),
    ] {
        if !forbidden.is_empty() {
            assert!(
                !run1.notice_payload.contains(forbidden),
                "NOTICE leaked forbidden token {forbidden:?}: {:?}",
                run1.notice_payload
            );
        }
    }

    // Minimum expected counts from ws_a (using >= because shared-DB runs may also purge leftover
    // excluded-DM rows from earlier Security pack binaries in the same database).
    let expected_mins: [(&str, i64); 14] = [
        ("digests", 17),          // 8 excluded * 2 + 1 poisoned
        ("items", 17),            // 8 excluded * 2 + 1 poisoned
        ("evidence", 34),         // 8 excluded * 4 + 2 poisoned
        ("proposals", 26),        // 8 excluded * 3 + 2 poisoned
        ("embeddings", 17),       // 8 excluded * 2 + 1 poisoned
        ("topics", 18),           // 8 excluded * 2 + 2 poisoned-creator topics
        ("topic_summaries", 10),  // 8 excluded * 1 + 1 poisoned-creator summary + 1 mixed summary
        ("servings_deleted", 8),  // 8 excluded
        ("servings_scrubbed", 1), // 1 mixed public receipt
        ("cons_states", 8),       // 8 excluded
        ("cons_pairs", 9),        // 8 excluded + 1 cross-channel pair
        ("cursors", 8),           // 8 excluded
        ("suppress", 8),          // 8 excluded
        ("suppress_msg", 8),      // 8 excluded
    ];
    for (key, min_val) in expected_mins {
        let got = run1.counts[key];
        assert!(
            got >= min_val,
            "Run 1 NOTICE count {key}={got} expected >= {min_val}; full counts={:?}",
            run1.counts
        );
    }

    // 1b. Excluded DM rows in ws_a MUST be 0 across every purged table
    let excluded_ch_ids: Vec<Uuid> = excluded_seeds.iter().map(|s| s.channel_id).collect();
    let excluded_item_ids: Vec<Uuid> = excluded_seeds
        .iter()
        .flat_map(|s| [s.item_1, s.item_2])
        .chain(std::iter::once(poisoned_item_id))
        .collect();
    for table in [
        "mem_digest",
        "mem_item",
        "mem_evidence",
        "mem_proposal",
        "mem_topic",
        "mem_topic_summary",
        "mem_serving",
        "mem_cons_state",
        "mem_cursor",
        "mem_suppress",
        "mem_suppress_msg",
    ] {
        let rem = count_for_channels(&su, table, ws_a, &excluded_ch_ids).await;
        assert_eq!(
            rem, 0,
            "excluded DMs must have 0 rows in {table}, found {rem}"
        );
    }
    let rem_emb: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mem_item_embedding WHERE item_id = ANY($1)")
            .bind(&excluded_item_ids)
            .fetch_one(&su)
            .await
            .expect("rem emb");
    assert_eq!(rem_emb, 0, "excluded/poisoned embeddings must be 0");

    let rem_pairs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM mem_cons_pair WHERE low_id = ANY($1) OR high_id = ANY($1)",
    )
    .bind(&excluded_item_ids)
    .fetch_one(&su)
    .await
    .expect("rem pairs");
    assert_eq!(rem_pairs, 0, "excluded/poisoned cons_pairs must be 0");

    // 1c. Cross-channel poisoned rows on public_ch MUST be 0; detached item survives with topic_id NULL
    let rem_poisoned_digest: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mem_digest WHERE id = $1")
            .bind(poisoned_digest_id)
            .fetch_one(&su)
            .await
            .expect("poisoned digest");
    assert_eq!(rem_poisoned_digest, 0);
    let rem_poisoned_item: i64 = sqlx::query_scalar("SELECT count(*) FROM mem_item WHERE id = $1")
        .bind(poisoned_item_id)
        .fetch_one(&su)
        .await
        .expect("poisoned item");
    assert_eq!(rem_poisoned_item, 0);
    let rem_poisoned_props: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mem_proposal WHERE id = ANY($1)")
            .bind(vec![poisoned_add_prop_id, poisoned_merge_prop_id])
            .fetch_one(&su)
            .await
            .expect("poisoned props");
    assert_eq!(rem_poisoned_props, 0);
    let rem_poisoned_topics: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mem_topic WHERE id = ANY($1)")
            .bind(vec![
                poisoned_creator_root_topic,
                poisoned_creator_child_topic,
            ])
            .fetch_one(&su)
            .await
            .expect("poisoned topics");
    assert_eq!(rem_poisoned_topics, 0);
    let rem_poisoned_tsums: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mem_topic_summary WHERE topic_id = ANY($1)")
            .bind(vec![
                poisoned_creator_child_topic,
                clean_topic_poisoned_summary_id,
            ])
            .fetch_one(&su)
            .await
            .expect("poisoned topic summaries");
    assert_eq!(rem_poisoned_tsums, 0);

    // Clean topic itself survives even though its poisoned summary was deleted
    let clean_topic_exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM mem_topic WHERE id = $1)")
            .bind(clean_topic_poisoned_summary_id)
            .fetch_one(&su)
            .await
            .expect("clean topic exists");
    assert!(
        clean_topic_exists,
        "clean public topic must survive when only its summary was poisoned"
    );

    // Detached public item survives with body intact and topic_id cleared to NULL
    let (det_body, det_topic): (String, Option<Uuid>) =
        sqlx::query_as("SELECT body, topic_id FROM mem_item WHERE id = $1")
            .bind(detached_public_item_id)
            .fetch_one(&su)
            .await
            .expect("detached item");
    assert_eq!(det_body, detached_public_body);
    assert_eq!(
        det_topic, None,
        "ON DELETE SET NULL must clear topic_id of surviving item"
    );

    // Mixed public receipt scrubbed to keep only legitimate public IDs in exact order
    let (scrubbed_digests, scrubbed_items): (Vec<Uuid>, Vec<Uuid>) =
        sqlx::query_as("SELECT digest_ids, item_ids FROM mem_serving WHERE run_id = $1")
            .bind(mixed_public_run_id)
            .fetch_one(&su)
            .await
            .expect("mixed receipt");
    assert_eq!(
        scrubbed_digests,
        vec![public_ch.digest_1, public_ch.digest_2]
    );
    assert_eq!(scrubbed_items, vec![public_ch.item_1, public_ch.item_2]);

    // 1d. Positive controls ⓒ (1:1 human+agent DM) and ⓓ (public channel) stay completely intact
    let pos_clean_items_after1: Vec<(Uuid, String, String)> =
        sqlx::query_as("SELECT id, body, xmin::text FROM mem_item WHERE id = ANY($1) ORDER BY 1")
            .bind(vec![
                personal_dm.item_1,
                personal_dm.item_2,
                public_ch.item_1,
                public_ch.item_2,
            ])
            .fetch_all(&su)
            .await
            .expect("pos items after1");
    assert_eq!(
        pos_clean_items_after1, pos_clean_items_before,
        "positive control items must be untouched"
    );

    let pos_clean_digests_after1: Vec<(Uuid, String, String)> =
        sqlx::query_as("SELECT id, body, xmin::text FROM mem_digest WHERE id = ANY($1) ORDER BY 1")
            .bind(vec![
                personal_dm.digest_1,
                personal_dm.digest_2,
                public_ch.digest_1,
                public_ch.digest_2,
            ])
            .fetch_all(&su)
            .await
            .expect("pos digests after1");
    assert_eq!(
        pos_clean_digests_after1, pos_clean_digests_before,
        "positive control digests must be untouched"
    );

    let pos_clean_servings_after1: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT run_id, xmin::text FROM mem_serving WHERE run_id = ANY($1) ORDER BY 1",
    )
    .bind(vec![personal_dm.run_id, public_ch.run_id])
    .fetch_all(&su)
    .await
    .expect("pos servings after1");
    assert_eq!(
        pos_clean_servings_after1, pos_clean_servings_before,
        "positive control receipts must be untouched"
    );

    for pos in [&personal_dm, &public_ch] {
        let emb_cnt: i64 =
            sqlx::query_scalar("SELECT count(*) FROM mem_item_embedding WHERE item_id = ANY($1)")
                .bind(vec![pos.item_1, pos.item_2])
                .fetch_one(&su)
                .await
                .expect("pos emb");
        assert_eq!(emb_cnt, 2, "{}: embeddings preserved", pos.label);

        let topic_ids: Vec<Uuid> =
            sqlx::query_scalar("SELECT id FROM mem_topic WHERE id = ANY($1) ORDER BY 1")
                .bind(vec![pos.root_topic_id, pos.child_topic_id])
                .fetch_all(&su)
                .await
                .expect("pos topics");
        let mut expected_topics = vec![pos.root_topic_id, pos.child_topic_id];
        expected_topics.sort();
        assert_eq!(
            topic_ids, expected_topics,
            "{}: topics preserved",
            pos.label
        );

        let tsum_cnt: i64 =
            sqlx::query_scalar("SELECT count(*) FROM mem_topic_summary WHERE topic_id = $1")
                .bind(pos.child_topic_id)
                .fetch_one(&su)
                .await
                .expect("pos tsum");
        assert_eq!(tsum_cnt, 1, "{}: topic summary preserved", pos.label);

        let prop_ids: Vec<Uuid> =
            sqlx::query_scalar("SELECT id FROM mem_proposal WHERE id = ANY($1) ORDER BY 1")
                .bind(vec![
                    pos.pending_add_prop_id,
                    pos.accepted_add_prop_id,
                    pos.pending_merge_prop_id,
                ])
                .fetch_all(&su)
                .await
                .expect("pos props");
        let mut expected_props = vec![
            pos.pending_add_prop_id,
            pos.accepted_add_prop_id,
            pos.pending_merge_prop_id,
        ];
        expected_props.sort();
        assert_eq!(
            prop_ids, expected_props,
            "{}: proposals preserved",
            pos.label
        );

        let cur_cnt: i64 =
            sqlx::query_scalar("SELECT count(*) FROM mem_cursor WHERE channel_id = $1")
                .bind(pos.channel_id)
                .fetch_one(&su)
                .await
                .expect("pos cursor");
        assert_eq!(cur_cnt, 1, "{}: cursor preserved", pos.label);

        let cons_cnt: i64 =
            sqlx::query_scalar("SELECT count(*) FROM mem_cons_state WHERE channel_id = $1")
                .bind(pos.channel_id)
                .fetch_one(&su)
                .await
                .expect("pos cons_state");
        assert_eq!(cons_cnt, 1, "{}: cons_state preserved", pos.label);

        let pair_cnt: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM mem_cons_pair WHERE low_id = LEAST($1, $2) AND high_id = GREATEST($1, $2)",
        )
        .bind(pos.item_1).bind(pos.item_2).fetch_one(&su).await.expect("pos pair");
        assert_eq!(pair_cnt, 1, "{}: cons_pair preserved", pos.label);

        let sup_cnt: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM mem_suppress WHERE workspace_id = $1 AND channel_id = $2 AND content_hash = $3",
        )
        .bind(ws_a).bind(pos.channel_id).bind(&pos.suppress_hash)
        .fetch_one(&su).await.expect("pos suppress");
        assert_eq!(sup_cnt, 1, "{}: suppress preserved", pos.label);

        let smsg_cnt: i64 =
            sqlx::query_scalar("SELECT count(*) FROM mem_suppress_msg WHERE message_id = $1")
                .bind(pos.msg_2)
                .fetch_one(&su)
                .await
                .expect("pos suppress_msg");
        assert_eq!(smsg_cnt, 1, "{}: suppress_msg preserved", pos.label);

        let ev_cnt: i64 = sqlx::query_scalar("SELECT count(*) FROM mem_event WHERE id = $1")
            .bind(pos.event_id)
            .fetch_one(&su)
            .await
            .expect("pos event");
        assert_eq!(ev_cnt, 1, "{}: event preserved", pos.label);
    }

    // Preserved operational tables in ws_a untouched
    let ws_a_settings_after1: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT id, xmin::text FROM mem_settings WHERE workspace_id = $1 ORDER BY 1",
    )
    .bind(ws_a)
    .fetch_all(&su)
    .await
    .expect("ws_a settings after1");
    assert_eq!(
        ws_a_settings_after1, ws_a_settings_before,
        "mem_settings must be untouched"
    );

    let ws_a_usage_after1: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT day::text, tokens, xmin::text FROM mem_usage WHERE workspace_id = $1 ORDER BY 1",
    )
    .bind(ws_a)
    .fetch_all(&su)
    .await
    .expect("ws_a usage after1");
    assert_eq!(
        ws_a_usage_after1, ws_a_usage_before,
        "mem_usage must be untouched"
    );

    let ws_a_events_after1: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT id, xmin::text FROM mem_event WHERE workspace_id = $1 ORDER BY 1")
            .bind(ws_a)
            .fetch_all(&su)
            .await
            .expect("ws_a events after1");
    assert_eq!(
        ws_a_events_after1, ws_a_events_before,
        "mem_event must be untouched"
    );

    // 1e. Other workspace (ws_other) completely unchanged (exact PKs + exact xmins across all 16 tables)
    let other_after1 = workspace_mem_snapshot(&su, ws_other).await;
    assert_eq!(
        other_after1, other_before,
        "unrelated workspace rows must be completely unchanged by migration 202"
    );

    // --- Run 2 of migration 202: strict idempotency (all 14 NOTICE counts == 0, zero row mutations) ---
    let ws_a_after1 = workspace_mem_snapshot(&su, ws_a).await;
    let run2 = run_migration_202_via_psql();
    for key in NOTICE_KEYS {
        assert_eq!(
            run2.counts[key], 0,
            "second run of migration 202 must report {key}=0, got {}; full={:?}",
            run2.counts[key], run2.counts
        );
    }
    assert!(
        !contains_uuid(&run2.notice_payload),
        "Run 2 NOTICE must not contain any UUID"
    );

    let ws_a_after2 = workspace_mem_snapshot(&su, ws_a).await;
    let other_after2 = workspace_mem_snapshot(&su, ws_other).await;
    assert_eq!(
        ws_a_after2, ws_a_after1,
        "Run 2 must not mutate any surviving row in ws_a"
    );
    assert_eq!(
        other_after2, other_before,
        "Run 2 must not mutate any row in ws_other"
    );
}

// ---------------------------------------------------------------------------
// Test 2: Non-BYPASSRLS refusal + post-purge delete guard, FORCE RLS, triggers, constraints
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn group_origin_dm_legacy_purge_requires_bypassrls_and_preserves_delete_guard_and_constraints(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    // 1. Non-BYPASSRLS role (`momo_app`) running the exact 202 SQL file MUST fail with 42501
    let sql_202 = std::fs::read_to_string(migration_202_path()).expect("read migration 202");
    {
        let mut tx = app.begin().await.expect("app begin");
        let err = sqlx::raw_sql(&sql_202)
            .execute(&mut *tx)
            .await
            .expect_err("non-BYPASSRLS role must be refused by migration 202");
        let db_err = err
            .as_database_error()
            .expect("expected PostgreSQL database error for non-BYPASSRLS role");
        assert_eq!(
            db_err.code().as_deref(),
            Some("42501"),
            "expected SQLSTATE 42501 for non-BYPASSRLS role, got {db_err:?}"
        );
        assert!(
            db_err
                .message()
                .contains("requires a superuser or BYPASSRLS role"),
            "expected migration 202 BYPASSRLS guard message, got {:?}",
            db_err.message()
        );
        tx.rollback().await.expect("app rollback");
    }

    // 2. Seed workspace with reset_epoch = 1 (via mem_reset_workspace), excluded DM + public channel,
    //    then run migration 202 and verify every guard and constraint stays enforced afterwards.
    let ws = seed_workspace(&su, "guard").await;
    let (owner, _) = seed_human(&su, ws, "owner", "guard").await;
    let (other, _) = seed_human(&su, ws, "member", "guard2").await;
    let agent = seed_agent(&su, ws, owner, "guard").await;
    bump_workspace_reset_epoch_to_1(&app, ws, owner).await;

    let (group_dm_id, _) =
        seed_channel(&su, ws, "dm", Some("group:"), owner, &[owner, other, agent]).await;
    let (pub_id, _) = seed_channel(&su, ws, "public", None, owner, &[owner, other, agent]).await;
    let _group_seed =
        seed_full_channel_memory(&su, ws, "guard_group", group_dm_id, true, owner, agent).await;
    let pub_seed =
        seed_full_channel_memory(&su, ws, "guard_pub", pub_id, false, owner, agent).await;

    let _ = run_migration_202_via_psql();

    // Excluded DM cleared, public preserved, workspace mem_settings reset_epoch still 1
    assert_eq!(
        count_for_channels(&su, "mem_item", ws, &[group_dm_id]).await,
        0
    );
    assert_eq!(count_for_channels(&su, "mem_item", ws, &[pub_id]).await, 2);
    let epoch: i64 = sqlx::query_scalar(
        "SELECT reset_epoch FROM mem_settings WHERE workspace_id = $1 AND scope = 'workspace'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .expect("workspace reset_epoch");
    assert_eq!(epoch, 1);

    // 3a. Delete-guard trigger (`mem_settings_epoch_no_delete_trg`) still blocks DELETE with 42501
    {
        let mut tx = su.begin().await.expect("su begin");
        let err =
            sqlx::query("DELETE FROM mem_settings WHERE workspace_id = $1 AND scope = 'workspace'")
                .bind(ws)
                .execute(&mut *tx)
                .await
                .expect_err("mem_settings_epoch_no_delete_trg must remain enforced");
        assert_eq!(
            err.as_database_error().and_then(|db| db.code()).as_deref(),
            Some("42501"),
            "expected 42501 from mem_settings_epoch_no_delete_trg, got {err:?}"
        );
        tx.rollback().await.expect("rollback");
    }

    // 3b. Epoch-guard trigger (`mem_settings_epoch_guard_trg`) still blocks lowering reset_epoch with 42501
    {
        let mut tx = su.begin().await.expect("su begin");
        let err = sqlx::query(
            "UPDATE mem_settings SET reset_epoch = 0 WHERE workspace_id = $1 AND scope = 'workspace'",
        )
        .bind(ws)
        .execute(&mut *tx)
        .await
        .expect_err("mem_settings_epoch_guard_trg must remain enforced");
        assert_eq!(
            err.as_database_error().and_then(|db| db.code()).as_deref(),
            Some("42501"),
            "expected 42501 from mem_settings_epoch_guard_trg, got {err:?}"
        );
        tx.rollback().await.expect("rollback");
    }

    // 3c. FORCE RLS remains enabled on every public mem_* table, and momo_app cannot DELETE mem_item
    let unforced: Vec<String> = sqlx::query_scalar(
        "SELECT c.relname::text \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname LIKE 'mem\\_%' \
            AND NOT (c.relrowsecurity AND c.relforcerowsecurity) \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("check force rls");
    assert!(
        unforced.is_empty(),
        "every mem_* table must keep ENABLE + FORCE ROW LEVEL SECURITY: {unforced:?}"
    );
    {
        let mut tx = app.begin().await.expect("app begin");
        sqlx::query(
            "SELECT set_config('app.workspace_id', $1, true), set_config('app.member_id', $2, true)",
        )
        .bind(ws.to_string()).bind(owner.to_string())
        .execute(&mut *tx).await.expect("set gucs");
        let err = sqlx::query("DELETE FROM mem_item WHERE id = $1")
            .bind(pub_seed.item_1)
            .execute(&mut *tx)
            .await
            .expect_err("momo_app must not have DELETE on mem_item");
        assert_eq!(
            err.as_database_error().and_then(|db| db.code()).as_deref(),
            Some("42501"),
            "expected 42501 for momo_app DELETE on mem_item, got {err:?}"
        );
        tx.rollback().await.expect("rollback");
    }

    // 3d. `mem_item_suppressed` trigger still suppresses re-inserting a suppressed content_hash
    {
        let mut tx = su.begin().await.expect("su begin");
        let inserted: Option<Uuid> = sqlx::query_scalar(
            "INSERT INTO mem_item \
             (workspace_id, space_kind, channel_id, owner_member_id, kind, origin, body, \
              valid_from, content_hash, extractor_version, source_count) \
             VALUES ($1, 'channel', $2, NULL, 'fact', 'extracted', 'suppressed re-insert', \
                     now(), $3, 'items-v1', 1) \
             RETURNING id",
        )
        .bind(ws)
        .bind(pub_id)
        .bind(&pub_seed.suppress_hash)
        .fetch_optional(&mut *tx)
        .await
        .expect("suppressed insert check");
        assert!(
            inserted.is_none(),
            "mem_item_suppressed trigger must still suppress matching (ws, channel, content_hash)"
        );
        tx.rollback().await.expect("rollback");
    }

    // 3e. Core CHECK constraints remain enforced (23514) across purged tables
    // mem_cons_pair_order_ck: low_id < high_id
    {
        let mut tx = su.begin().await.expect("su begin");
        let err = sqlx::query(
            "INSERT INTO mem_cons_pair (workspace_id, low_id, high_id, verdict) VALUES ($1, $2, $2, 'distinct')",
        )
        .bind(ws).bind(pub_seed.item_1)
        .execute(&mut *tx)
        .await
        .expect_err("mem_cons_pair_order_ck must reject low_id = high_id");
        assert_eq!(
            err.as_database_error().and_then(|db| db.code()).as_deref(),
            Some("23514")
        );
        tx.rollback().await.expect("rollback");
    }
    // mem_item_embedding_dims_ck: dims = 384
    {
        let mut tx = su.begin().await.expect("su begin");
        let err = sqlx::query(
            "INSERT INTO mem_item_embedding (item_id, workspace_id, model, dims, embedding) \
             VALUES ($1, $2, 'bad-dims-model', 128, array_fill(0.01::real, ARRAY[384])::vector)",
        )
        .bind(pub_seed.item_1)
        .bind(ws)
        .execute(&mut *tx)
        .await
        .expect_err("mem_item_embedding_dims_ck must reject dims <> 384");
        assert_eq!(
            err.as_database_error().and_then(|db| db.code()).as_deref(),
            Some("23514")
        );
        tx.rollback().await.expect("rollback");
    }
    // mem_proposal_shape_ck: accepted proposal must have NULL body
    {
        let mut tx = su.begin().await.expect("su begin");
        let err = sqlx::query(
            "INSERT INTO mem_proposal \
             (workspace_id, channel_id, agent_member_id, requester_member_id, kind, body, \
              evidence_message_ids, content_hash, status, decided_by, decided_at, op) \
             VALUES ($1, $2, $3, $4, 'fact', 'forbidden body on accepted', '{}'::uuid[], \
                     'bad-shape-hash', 'accepted', $4, now(), 'add')",
        )
        .bind(ws)
        .bind(pub_id)
        .bind(agent)
        .bind(owner)
        .execute(&mut *tx)
        .await
        .expect_err("mem_proposal_shape_ck must reject non-null body on accepted proposal");
        assert_eq!(
            err.as_database_error().and_then(|db| db.code()).as_deref(),
            Some("23514")
        );
        tx.rollback().await.expect("rollback");
    }
    // mem_serving_counts_ck: used_chars <= budget_chars
    {
        let mut tx = su.begin().await.expect("su begin");
        let bad_run = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(bad_run).bind(ws).bind(agent).bind(pub_id).bind(pub_seed.msg_1)
        .execute(&mut *tx).await.expect("bad run");
        let err = sqlx::query(
            "INSERT INTO mem_serving (workspace_id, run_id, channel_id, budget_chars, used_chars) \
             VALUES ($1, $2, $3, 100, 200)",
        )
        .bind(ws)
        .bind(bad_run)
        .bind(pub_id)
        .execute(&mut *tx)
        .await
        .expect_err("mem_serving_counts_ck must reject used_chars > budget_chars");
        assert_eq!(
            err.as_database_error().and_then(|db| db.code()).as_deref(),
            Some("23514")
        );
        tx.rollback().await.expect("rollback");
    }
}
