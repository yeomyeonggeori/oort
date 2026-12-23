//! #6504 (기1) / ADR-0196 증보(2026-12-02) · ADR-0219 D2·D8 · ADR-0221 D1 · ADR-0229 R53 —
//! 권한에 맞는 기억 주제 읽기(이름 · 수 · 요약 · 근거)의 실제 격리 PostgreSQL 적합성 시험.
//!
//! 세 독자 자리(사람 혼자 화면 · 채널 답 · 제한 실행이 아닌 진짜 1:1 DM 답)가 단일 DB 판정
//! (`mem_read_topics_core` · `mem_read_topic_evidence_core` · `mem_topic_item_visible`)을 공유하고,
//! 비우회 역할(`momo_app`, `momo_memory`) 아래서 권한 누수가 0건인지 검증한다.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!   --test mem_topic_read_conformance_pg -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | 시험 | 깨뜨리면 빨개지는 제품 줄 |
//! |---|---|
//! | `three_reader_seats_four_fields_decision_matrix` | `mem_topic_item_visible` · `mem_read_topics_core`의 독자 자리 분기(혼자 화면 / 채널 답 / 1:1 DM) 또는 두 경계(요청자 · 답 자리) |
//! | `name_provenance_subpath_hiding_and_partial_summary_blank` | `valid_topics`의 `created_by_item_id` 재귀 검사, 리프 요약의 전체 근거 `NOT EXISTS(... WHERE NOT ...)` |
//! | `counts_omission_byte_identical_empty_and_filter_before_slice` | `counted_topics` 선판정 · `HAVING count > 0` · HTTP 빈 200/404 동일 바이트 · `LIMIT` 앞 선판정 |
//! | `immediate_zero_exposure_on_revocation_leave_edit_delete_forget_reset` | `mem_topic_item_visible`의 실시간 멤버십 · 원문 생존/미수정 검사 및 `mem_read_topic_evidence_core` 재검사 |
//! | `group_origin_shrunk_dm_and_human_dm_excluded` | `mem_channel_eligible` · `mem_topic_item_visible`의 `group:`/`admitted:`/누적 3인/사람끼리 DM 제외 |
//! | `guest_solo_room_max_floor_and_restricted_run_in_1to1_dm` | `v_answer_floor = max(history_from_seq)` · `v_guest_in_audience` · DB 유도 제한 실행 1:1 확장 차단 |
//! | `personal_items_unidentifiable_requester_and_session_guard` | `v_space = 'personal'` 다중 독자 차단 · 활성 human 요청자 확인 · `mem_read_topics` `session_user` 가드 |
//! | `cross_workspace_isolation_non_bypass_roles` | `app.workspace_id` 격리(`momo_app` · `momo_memory` 비우회 역할, 두 공간) |
//! | `sabotage_post_filter_count_any_one_summary_creator_and_floor_turn_red` | 사후 필터 COUNT · 요약 「하나라도 읽으면 통과」 · 이름 근거 생략 · 게스트 하한 생략 사보타주 RED 증명 + 방 하한 재검토 주석(#6544) |
//! | `workspace_topic_list_judgment_cap_large_sample_and_pagination_zero_leak` | 공간 전체 주제 목록 판정 상한(주제 430+/항목 4,300+ 및 2배 표본) · 봉인 커서 다음 쪽 넘김 · 미노출 수 0 · 상한 해제 사보타주 RED (#6544) |
//! | `worker_restricted_flag_derived_from_agent_run_row_not_caller` | 워커 제한 실행 표지 DB 유도(`agent_run.restricted` · 하위 실행 · 비직접 트리거 · 게스트) · `p_restricted=false` 음성 대조 + 양성 대조 + 사보타주 RED (#6544) |

mod common;

use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent::memory::{serve_topic_evidence, serve_topics, ServeTopic};
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::sqlx::{self, Row};
use momo_db::PgPool;
use momo_server::AppState;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool_with_max, momo_worker_password,
    superuser_pool_with_max, test_lock,
};
use serde_json::{json, Value};
use uuid::Uuid;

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

async fn raw_worker_pool() -> PgPool {
    let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL parses");
    let password = momo_worker_password();
    PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options.username("momo_worker").password(&password))
        .await
        .expect("connect as plain momo_worker")
}

async fn start_topic_server(app: PgPool) -> String {
    serve_state(
        AppState::new(
            app,
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_memory_topic_read_enabled(true),
    )
    .await
}

// ---------------------------------------------------------------------------
// seed helpers
// ---------------------------------------------------------------------------

struct Human {
    id: Uuid,
    email: String,
}

async fn seed_workspace(su: &PgPool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(id)
        .bind(format!("mem6504-{id}"))
        .execute(su)
        .await
        .expect("workspace");
    id
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str) -> Human {
    let id = Uuid::new_v4();
    let handle = format!("h6504-{}", &id.simple().to_string()[..10]);
    let email = format!("{id}@mem6504.test");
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
    let handle = format!("ag6504-{}", &id.simple().to_string()[..8]);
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
    // #7353: team memory rides only for an agent a workspace admin allowed (ADR-0196 증보 불변식 4).
    momo_test_support::grant_agent_team_memory(su, ws, id).await;
    id
}

async fn seed_channel(
    su: &PgPool,
    ws: Uuid,
    kind: &str,
    dm_key_prefix: Option<&str>,
    creator: Uuid,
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
    .bind((kind != "dm").then(|| format!("c6504-{}", &id.simple().to_string()[..8])))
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
    id
}

async fn join_member(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    member: Uuid,
    role: &str,
    history_from_seq: Option<i64>,
) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role, history_from_seq) \
         VALUES ($1, $2, $3, $4::membership_role, $5)",
    )
    .bind(ws)
    .bind(channel)
    .bind(member)
    .bind(role)
    .bind(history_from_seq)
    .execute(su)
    .await
    .expect("membership");
}

async fn seed_message(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    author: Uuid,
    body: &str,
) -> (Uuid, i64) {
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
    )
    .bind(channel)
    .fetch_one(su)
    .await
    .expect("seq");
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
         author_member_id, type, body) VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', $6)",
    )
    .bind(id)
    .bind(ws)
    .bind(channel)
    .bind(seq)
    .bind(author)
    .bind(body)
    .execute(su)
    .await
    .expect("message");
    (id, seq)
}

#[allow(clippy::too_many_arguments)]
async fn seed_item(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    space_kind: &str,
    owner_member_id: Option<Uuid>,
    body: &str,
    evidences: &[(Uuid, Uuid)],
    recorded_offset_secs: i64,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_item \
         (id, workspace_id, space_kind, channel_id, owner_member_id, kind, origin, body, \
          valid_from, recorded_at, content_hash, extractor_version, source_count) \
         VALUES ($1, $2, $3, $4, $5, 'decision', 'extracted', $6, now(), \
                 now() + make_interval(secs => $7::double precision), $8, 'items-v1', $9)",
    )
    .bind(id)
    .bind(ws)
    .bind(space_kind)
    .bind(channel)
    .bind(owner_member_id)
    .bind(body)
    .bind(recorded_offset_secs)
    .bind(format!("h6504-{}", id.simple()))
    .bind(evidences.len() as i32)
    .execute(su)
    .await
    .expect("mem_item");

    for (msg_id, ev_channel) in evidences {
        sqlx::query(
            "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) \
             VALUES ($1, $2, $3, $4)",
        )
        .bind(ws)
        .bind(id)
        .bind(msg_id)
        .bind(ev_channel)
        .execute(su)
        .await
        .expect("mem_evidence");
    }
    id
}

#[allow(clippy::too_many_arguments)]
async fn seed_topic(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    parent_id: Option<Uuid>,
    depth: i16,
    owner_member_id: Option<Uuid>,
    label: &str,
    created_by_item_id: Option<Uuid>,
    assigned_items: &[Uuid],
    summary: Option<(&str, &[Uuid])>,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_topic \
         (id, workspace_id, channel_id, parent_id, depth, owner_member_id, label, label_key, created_by_item_id) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(id)
    .bind(ws)
    .bind(channel)
    .bind(parent_id)
    .bind(depth)
    .bind(owner_member_id)
    .bind(label)
    .bind(format!("{label}-{}", &id.simple().to_string()[..6]))
    .bind(created_by_item_id)
    .execute(su)
    .await
    .expect("mem_topic");

    for item_id in assigned_items {
        let res =
            sqlx::query("UPDATE mem_item SET topic_id = $1 WHERE id = $2 AND topic_id IS NULL")
                .bind(id)
                .bind(item_id)
                .execute(su)
                .await
                .expect("assign item topic_id");
        assert_eq!(
            res.rows_affected(),
            1,
            "each mem_item belongs to at most one topic"
        );
    }

    if let Some((body, item_ids)) = summary {
        sqlx::query(
            "INSERT INTO mem_topic_summary \
             (topic_id, workspace_id, channel_id, body, item_ids, item_hash, prompt_version) \
             VALUES ($1, $2, $3, $4, $5, $6, 'topic-v1')",
        )
        .bind(id)
        .bind(ws)
        .bind(channel)
        .bind(body)
        .bind(item_ids)
        .bind(format!("sum-{}", id.simple()))
        .execute(su)
        .await
        .expect("mem_topic_summary");
    }
    id
}

async fn seed_run(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
    channel: Uuid,
    trigger_message_id: Option<Uuid>,
) -> Uuid {
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(run_id)
    .bind(ws)
    .bind(agent)
    .bind(channel)
    .bind(trigger_message_id)
    .execute(su)
    .await
    .expect("agent_run");
    run_id
}

async fn worker_serve_topics(
    worker: &PgPool,
    ws: Uuid,
    run_id: Uuid,
    limit: i32,
) -> Vec<ServeTopic> {
    let mut tx = worker.begin().await.expect("begin");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("ws guc");
    let res = serve_topics(&mut tx, run_id, limit, true)
        .await
        .expect("mem_serve_topics");
    tx.commit().await.expect("commit");
    res.map(|s| s.topics).unwrap_or_default()
}

async fn worker_serve_evidence(
    worker: &PgPool,
    ws: Uuid,
    run_id: Uuid,
    topic_id: Uuid,
    item_id: Option<Uuid>,
    message_id: Option<Uuid>,
) -> usize {
    let mut tx = worker.begin().await.expect("begin");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("ws guc");
    let res = serve_topic_evidence(&mut tx, run_id, topic_id, item_id, message_id, true)
        .await
        .expect("mem_serve_topic_evidence");
    tx.commit().await.expect("commit");
    res.len()
}

/// Direct SQL call to `mem_serve_topics(run_id, limit, caller_restricted)` as `momo_memory` to
/// prove that passing `false` from a caller cannot widen a DB-restricted run (#6544 Acceptance 2).
async fn worker_serve_topics_with_raw_flag(
    worker: &PgPool,
    ws: Uuid,
    run_id: Uuid,
    limit: i32,
    caller_restricted: bool,
) -> Vec<Uuid> {
    let mut tx = worker.begin().await.expect("begin");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("ws guc");
    let ids: Vec<Uuid> = sqlx::query_scalar("SELECT topic_id FROM mem_serve_topics($1, $2, $3)")
        .bind(run_id)
        .bind(limit)
        .bind(caller_restricted)
        .fetch_all(&mut *tx)
        .await
        .expect("mem_serve_topics raw flag");
    tx.commit().await.expect("commit");
    ids
}

/// Direct SQL call to `mem_serve_topic_evidence(run_id, topic_id, item_id, msg_id, caller_restricted)`
/// as `momo_memory` (#6544 Acceptance 2).
async fn worker_serve_evidence_with_raw_flag(
    worker: &PgPool,
    ws: Uuid,
    run_id: Uuid,
    topic_id: Uuid,
    item_id: Option<Uuid>,
    message_id: Option<Uuid>,
    caller_restricted: bool,
) -> usize {
    let mut tx = worker.begin().await.expect("begin");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("ws guc");
    let ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT item_id FROM mem_serve_topic_evidence($1, $2, $3, $4, $5)")
            .bind(run_id)
            .bind(topic_id)
            .bind(item_id)
            .bind(message_id)
            .bind(caller_restricted)
            .fetch_all(&mut *tx)
            .await
            .expect("mem_serve_topic_evidence raw flag");
    tx.commit().await.expect("commit");
    ids.len()
}

async fn http_get(client: &reqwest::Client, url: &str, token: &str) -> (u16, Vec<u8>) {
    let resp = client
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .expect("http get");
    let status = resp.status().as_u16();
    let bytes = resp.bytes().await.expect("bytes").to_vec();
    (status, bytes)
}

fn parse_json(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).expect("json body")
}

fn collect_workspace_topics(body: &Value) -> Vec<&Value> {
    body["channels"]
        .as_array()
        .expect("channels array")
        .iter()
        .flat_map(|ch| ch["topics"].as_array().expect("topics array").iter())
        .collect()
}

// ---------------------------------------------------------------------------
// 1. Decision matrix: 3 reader seats x 4 fields on one shared synthetic dataset
//    (>= 12 paired allow/deny cells; also covers ADR-0196 L312 two-boundary pair)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn three_reader_seats_four_fields_decision_matrix() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = worker_memory_pool().await;
    let base = start_topic_server(app).await;
    let client = reqwest::Client::new();

    let ws = seed_workspace(&su).await;
    let alice = seed_human(&su, ws, "member").await;
    let bob = seed_human(&su, ws, "member").await;
    let agent = seed_agent(&su, ws, alice.id).await;

    let ch_alpha = seed_channel(&su, ws, "public", None, alice.id).await;
    let ch_beta = seed_channel(&su, ws, "private", None, alice.id).await;
    let ch_secret = seed_channel(&su, ws, "private", None, bob.id).await;
    let dm_alice = seed_channel(&su, ws, "dm", None, alice.id).await;

    join_member(&su, ws, ch_alpha, alice.id, "member", None).await;
    join_member(&su, ws, ch_alpha, bob.id, "member", None).await;
    join_member(&su, ws, ch_alpha, agent, "member", None).await;
    join_member(&su, ws, ch_beta, alice.id, "member", None).await;
    join_member(&su, ws, ch_beta, agent, "member", None).await;
    join_member(&su, ws, ch_secret, bob.id, "member", None).await;
    join_member(&su, ws, dm_alice, alice.id, "member", None).await;
    join_member(&su, ws, dm_alice, agent, "member", None).await;

    let (m_a1, _) = seed_message(&su, ws, ch_alpha, alice.id, "알파 결정 1").await;
    let (m_a2, _) = seed_message(&su, ws, ch_alpha, bob.id, "알파 결정 2").await;
    let (m_b1, _) = seed_message(&su, ws, ch_beta, alice.id, "베타 결정 1").await;
    let (m_b2, _) = seed_message(&su, ws, ch_beta, alice.id, "베타 결정 2").await;
    let (m_s1, _) = seed_message(&su, ws, ch_secret, bob.id, "비밀 결정 1").await;
    let (m_p1, _) = seed_message(&su, ws, dm_alice, alice.id, "개인 선호 1").await;

    let i_a1 = seed_item(
        &su,
        ws,
        ch_alpha,
        "channel",
        None,
        "알파1",
        &[(m_a1, ch_alpha)],
        1,
    )
    .await;
    let i_a2 = seed_item(
        &su,
        ws,
        ch_alpha,
        "channel",
        None,
        "알파2",
        &[(m_a2, ch_alpha)],
        2,
    )
    .await;
    let i_b1 = seed_item(
        &su,
        ws,
        ch_beta,
        "channel",
        None,
        "베타1",
        &[(m_b1, ch_beta)],
        3,
    )
    .await;
    let i_b2 = seed_item(
        &su,
        ws,
        ch_beta,
        "channel",
        None,
        "베타2",
        &[(m_b2, ch_beta)],
        4,
    )
    .await;
    let i_s1 = seed_item(
        &su,
        ws,
        ch_secret,
        "channel",
        None,
        "비밀1",
        &[(m_s1, ch_secret)],
        5,
    )
    .await;
    let i_p1 = seed_item(
        &su,
        ws,
        dm_alice,
        "personal",
        Some(alice.id),
        "개인1",
        &[(m_p1, dm_alice)],
        6,
    )
    .await;

    let t_alpha = seed_topic(
        &su,
        ws,
        ch_alpha,
        None,
        0,
        None,
        "알파주제",
        Some(i_a1),
        &[i_a1, i_a2],
        Some(("알파 요약 본문", &[i_a1, i_a2])),
    )
    .await;
    let t_beta = seed_topic(
        &su,
        ws,
        ch_beta,
        None,
        0,
        None,
        "베타주제",
        Some(i_b1),
        &[i_b1, i_b2],
        Some(("베타 요약 본문", &[i_b1, i_b2])),
    )
    .await;
    let t_secret = seed_topic(
        &su,
        ws,
        ch_secret,
        None,
        0,
        None,
        "비밀주제",
        Some(i_s1),
        &[i_s1],
        Some(("비밀 요약 본문", &[i_s1])),
    )
    .await;
    let t_personal = seed_topic(
        &su,
        ws,
        dm_alice,
        None,
        0,
        Some(alice.id),
        "개인주제",
        Some(i_p1),
        &[i_p1],
        Some(("개인 요약 본문", &[i_p1])),
    )
    .await;

    let alice_tok = login(&client, &base, ws, &alice.email).await;
    let bob_tok = login(&client, &base, ws, &bob.email).await;

    // --- Seat 1: Human solo screen (alice & bob) ---
    let (st, bytes) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics"),
        &alice_tok,
    )
    .await;
    assert_eq!(st, 200);
    let body = parse_json(&bytes);
    let alice_topics = collect_workspace_topics(&body);
    let find_http = |id: Uuid| {
        alice_topics
            .iter()
            .find(|t| t["id"].as_str() == Some(&id.to_string()))
            .copied()
    };

    // Cells 1-4 (ALLOW): alice sees T_alpha, T_beta, T_personal with all 4 fields
    for (tid, name, count, sum, ev_len) in [
        (t_alpha, "알파주제", 2, "알파 요약 본문", 2),
        (t_beta, "베타주제", 2, "베타 요약 본문", 2),
        (t_personal, "개인주제", 1, "개인 요약 본문", 1),
    ] {
        let t = find_http(tid).unwrap_or_else(|| panic!("alice must see {name}"));
        assert_eq!(t["name"].as_str(), Some(name));
        assert_eq!(t["path"], json!([name]));
        assert_eq!(t["itemCount"].as_i64(), Some(count));
        assert_eq!(t["summary"].as_str(), Some(sum));
        assert_eq!(t["evidence"].as_array().unwrap().len(), ev_len);
    }
    // Cell 5 (DENY): alice does NOT see T_secret in list, detail, or evidence
    assert!(find_http(t_secret).is_none(), "alice must not see T_secret");
    let (st, _) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_secret}"),
        &alice_tok,
    )
    .await;
    assert_eq!(st, 404);
    let (st, _) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_secret}/evidence"),
        &alice_tok,
    )
    .await;
    assert_eq!(st, 404);

    // Cells 6-8: bob sees T_alpha & T_secret, denied T_beta & T_personal
    let (st, bytes) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics"),
        &bob_tok,
    )
    .await;
    assert_eq!(st, 200);
    let bob_body = parse_json(&bytes);
    let bob_ids: Vec<&str> = collect_workspace_topics(&bob_body)
        .iter()
        .filter_map(|t| t["id"].as_str())
        .collect();
    assert!(bob_ids.contains(&t_alpha.to_string().as_str()));
    assert!(bob_ids.contains(&t_secret.to_string().as_str()));
    assert!(!bob_ids.contains(&t_beta.to_string().as_str()));
    assert!(!bob_ids.contains(&t_personal.to_string().as_str()));

    // --- Seat 2: Channel reply in ch_alpha triggered by alice ---
    let (trig_ch, _) = seed_message(&su, ws, ch_alpha, alice.id, "@agent 알파 정리해 줘").await;
    let run_ch = seed_run(&su, ws, agent, ch_alpha, Some(trig_ch)).await;
    let ch_served = worker_serve_topics(&worker, ws, run_ch, 20).await;
    // Cell 9 (ALLOW): T_alpha allowed in ch_alpha reply with all 4 fields
    assert_eq!(
        ch_served.len(),
        1,
        "channel reply must carry ONLY answer-channel topics"
    );
    assert_eq!(ch_served[0].topic_id, t_alpha);
    assert_eq!(ch_served[0].label, "알파주제");
    assert_eq!(ch_served[0].item_count, 2);
    assert_eq!(ch_served[0].summary.as_deref(), Some("알파 요약 본문"));
    assert_eq!(ch_served[0].evidence.len(), 2);
    // Cells 10-12 (DENY): T_beta, T_personal, T_secret all 0 on serve + evidence reopen
    for denied in [t_beta, t_personal, t_secret] {
        assert_eq!(
            worker_serve_evidence(&worker, ws, run_ch, denied, None, None).await,
            0
        );
    }
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_ch, t_alpha, None, None).await,
        2
    );

    // --- Seat 3: Unrestricted true 1:1 DM reply in dm_alice triggered by alice ---
    let (trig_dm, _) = seed_message(&su, ws, dm_alice, alice.id, "내 모든 주제 보여 줘").await;
    let run_dm = seed_run(&su, ws, agent, dm_alice, Some(trig_dm)).await;
    let dm_served = worker_serve_topics(&worker, ws, run_dm, 20).await;
    let dm_ids: Vec<Uuid> = dm_served.iter().map(|t| t.topic_id).collect();
    // Cells 13-15 (ALLOW): T_alpha, T_beta, T_personal all present with 4 fields
    for (tid, name, count, sum, ev_len) in [
        (t_alpha, "알파주제", 2, "알파 요약 본문", 2),
        (t_beta, "베타주제", 2, "베타 요약 본문", 2),
        (t_personal, "개인주제", 1, "개인 요약 본문", 1),
    ] {
        let t = dm_served
            .iter()
            .find(|t| t.topic_id == tid)
            .unwrap_or_else(|| panic!("1:1 DM must see {name}"));
        assert_eq!(t.label, name);
        assert_eq!(t.item_count, count);
        assert_eq!(t.summary.as_deref(), Some(sum));
        assert_eq!(t.evidence.len(), ev_len);
    }
    // Cell 16 (DENY): T_secret still 0 in 1:1 DM
    assert!(!dm_ids.contains(&t_secret));
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_dm, t_secret, None, None).await,
        0
    );

    // --- Two-boundary pair (ADR-0196 L312): revoke ch_beta -> disappears from 1:1 DM ---
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(ch_beta)
        .bind(alice.id)
        .execute(&su)
        .await
        .expect("leave ch_beta");
    let dm_after_leave = worker_serve_topics(&worker, ws, run_dm, 20).await;
    assert!(
        !dm_after_leave.iter().any(|t| t.topic_id == t_beta),
        "requester boundary: leaving ch_beta removes T_beta from 1:1 DM immediately"
    );
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_dm, t_beta, None, None).await,
        0
    );
}

// ---------------------------------------------------------------------------
// 2. Creator evidence deletion hides root name + child subpath while remaining
//    items stay readable in /memory/items; partial summary hiding -> blank
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn name_provenance_subpath_hiding_and_partial_summary_blank() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = worker_memory_pool().await;
    let base = start_topic_server(app).await;
    let client = reqwest::Client::new();

    let ws = seed_workspace(&su).await;
    let alice = seed_human(&su, ws, "member").await;
    let bob = seed_human(&su, ws, "member").await;
    let agent = seed_agent(&su, ws, alice.id).await;

    let ch_pub = seed_channel(&su, ws, "public", None, alice.id).await;
    let ch_priv = seed_channel(&su, ws, "private", None, bob.id).await;
    join_member(&su, ws, ch_pub, alice.id, "member", None).await;
    join_member(&su, ws, ch_pub, bob.id, "member", None).await;
    join_member(&su, ws, ch_pub, agent, "member", None).await;
    join_member(&su, ws, ch_priv, bob.id, "member", None).await;

    // Root R -> Child C (verified creator) & Child U (unverified split: created_by_item_id IS NULL)
    let (m_r_creator, _) = seed_message(&su, ws, ch_pub, alice.id, "루트 이름 근거").await;
    let (m_r_keep, _) = seed_message(&su, ws, ch_pub, alice.id, "루트 남은 항목 근거").await;
    let (m_c_creator, _) = seed_message(&su, ws, ch_pub, alice.id, "하위 이름 근거").await;
    let (m_c_keep, _) = seed_message(&su, ws, ch_pub, alice.id, "하위 남은 항목 근거").await;
    let (m_u_keep, _) = seed_message(&su, ws, ch_pub, alice.id, "미확인 분할 하위 항목").await;

    let i_r_creator = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "루트생성항목",
        &[(m_r_creator, ch_pub)],
        1,
    )
    .await;
    let i_r_keep = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "루트남은항목",
        &[(m_r_keep, ch_pub)],
        2,
    )
    .await;
    let i_c_creator = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "하위생성항목",
        &[(m_c_creator, ch_pub)],
        3,
    )
    .await;
    let i_c_keep = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "하위남은항목",
        &[(m_c_keep, ch_pub)],
        4,
    )
    .await;
    let i_u_keep = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "미확인분할항목",
        &[(m_u_keep, ch_pub)],
        5,
    )
    .await;

    let t_root = seed_topic(
        &su,
        ws,
        ch_pub,
        None,
        0,
        None,
        "루트주제",
        Some(i_r_creator),
        &[i_r_creator, i_r_keep],
        None,
    )
    .await;
    let t_child = seed_topic(
        &su,
        ws,
        ch_pub,
        Some(t_root),
        1,
        None,
        "하위주제",
        Some(i_c_creator),
        &[i_c_creator, i_c_keep],
        Some(("하위 요약", &[i_c_creator, i_c_keep])),
    )
    .await;
    let t_unverified = seed_topic(
        &su,
        ws,
        ch_pub,
        Some(t_root),
        1,
        None,
        "근거없는하위",
        None,
        &[i_u_keep],
        Some(("미확인 요약", &[i_u_keep])),
    )
    .await;

    // Topic S with partial summary visibility (item_s1 readable by both, item_s2 cites ch_priv)
    let (m_s1, _) = seed_message(&su, ws, ch_pub, alice.id, "공통 요약 근거").await;
    let (m_s2, _) = seed_message(&su, ws, ch_priv, bob.id, "비공개 요약 근거").await;
    let i_s1 = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "요약공개항목",
        &[(m_s1, ch_pub)],
        6,
    )
    .await;
    let i_s2 = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "요약혼합항목",
        &[(m_s1, ch_pub), (m_s2, ch_priv)],
        7,
    )
    .await;
    let t_summary = seed_topic(
        &su,
        ws,
        ch_pub,
        None,
        0,
        None,
        "요약검증주제",
        Some(i_s1),
        &[i_s1, i_s2],
        Some(("두 항목 통합 요약", &[i_s1, i_s2])),
    )
    .await;

    let alice_tok = login(&client, &base, ws, &alice.email).await;
    let bob_tok = login(&client, &base, ws, &bob.email).await;

    // Before deleting creator: C is visible with path ["루트주제", "하위주제"], U is already hidden
    let (st, bytes) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_pub}/memory/topics"),
        &alice_tok,
    )
    .await;
    assert_eq!(st, 200);
    let before = parse_json(&bytes);
    let topics_before = before["topics"].as_array().unwrap();
    let c_before = topics_before
        .iter()
        .find(|t| t["id"] == t_child.to_string())
        .expect("C visible before");
    assert_eq!(c_before["path"], json!(["루트주제", "하위주제"]));
    assert_eq!(c_before["itemCount"], json!(2));
    assert!(
        !topics_before
            .iter()
            .any(|t| t["id"] == t_unverified.to_string()),
        "split subtopic with NULL created_by_item_id must be hidden"
    );

    // Partial summary check: bob sees full summary & count=2; alice sees count=1 & empty summary (no fabricated text)
    let (st, bob_bytes) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_summary}"),
        &bob_tok,
    )
    .await;
    assert_eq!(st, 200);
    let bob_sum = parse_json(&bob_bytes);
    assert_eq!(bob_sum["topic"]["itemCount"], json!(2));
    assert_eq!(bob_sum["topic"]["summary"], json!("두 항목 통합 요약"));

    let (st, alice_bytes) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_summary}"),
        &alice_tok,
    )
    .await;
    assert_eq!(st, 200);
    let alice_sum = parse_json(&alice_bytes);
    assert_eq!(alice_sum["topic"]["itemCount"], json!(1));
    assert!(
        alice_sum["topic"].get("summary").is_none(),
        "partial hidden summary evidence must yield blank summary, got: {}",
        alice_sum["topic"]
    );
    assert_eq!(alice_sum["topic"]["evidence"].as_array().unwrap().len(), 1);
    assert_eq!(
        alice_sum["topic"]["evidence"][0]["itemId"],
        json!(i_s1.to_string())
    );

    // Same partial-summary blank rule on agent reply (`mem_serve_topics`)
    let (trig, _) = seed_message(&su, ws, ch_pub, alice.id, "@agent 요약 알려 줘").await;
    let run_id = seed_run(&su, ws, agent, ch_pub, Some(trig)).await;
    let served = worker_serve_topics(&worker, ws, run_id, 20).await;
    let served_s = served
        .iter()
        .find(|t| t.topic_id == t_summary)
        .expect("S visible on serve");
    assert_eq!(served_s.item_count, 1);
    assert_eq!(
        served_s.summary, None,
        "partial summary must stay None on agent reply too"
    );

    // Delete ONLY the message that created root R's name (NO GC!)
    sqlx::query("UPDATE message SET deleted_at = now(), state = 'deleted' WHERE id = $1")
        .bind(m_r_creator)
        .execute(&su)
        .await
        .expect("soft-delete creator evidence");

    // Immediately: R AND subpath C are 0 across HTTP list, detail, evidence, AND agent serve
    let (st, after_bytes) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_pub}/memory/topics"),
        &alice_tok,
    )
    .await;
    assert_eq!(st, 200);
    let after = parse_json(&after_bytes);
    let ids_after: Vec<&str> = after["topics"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["id"].as_str())
        .collect();
    assert!(
        !ids_after.contains(&t_root.to_string().as_str()),
        "root name must be hidden immediately"
    );
    assert!(
        !ids_after.contains(&t_child.to_string().as_str()),
        "child subpath must be hidden immediately"
    );
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_root}"),
            &alice_tok
        )
        .await
        .0,
        404
    );
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_child}"),
            &alice_tok
        )
        .await
        .0,
        404
    );
    let served_after = worker_serve_topics(&worker, ws, run_id, 20).await;
    assert!(!served_after
        .iter()
        .any(|t| t.topic_id == t_root || t.topic_id == t_child));

    // Remaining items STILL readable via existing /memory/items list!
    let (st, items_bytes) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/items?channelId={ch_pub}"),
        &alice_tok,
    )
    .await;
    assert_eq!(st, 200);
    let items_json = parse_json(&items_bytes);
    let item_ids: Vec<&str> = items_json["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|i| i["id"].as_str())
        .collect();
    assert!(
        item_ids.contains(&i_r_keep.to_string().as_str()),
        "remaining root item stays readable"
    );
    assert!(
        item_ids.contains(&i_c_keep.to_string().as_str()),
        "remaining child item stays readable"
    );
    assert!(
        item_ids.contains(&i_u_keep.to_string().as_str()),
        "unverified-split item stays readable"
    );
}

// ---------------------------------------------------------------------------
// 3. Counts, 0-item omission, zero hidden/total counts, byte-identical empty/404,
//    and filter-before-slice pagination
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn counts_omission_byte_identical_empty_and_filter_before_slice() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_topic_server(app).await;
    let client = reqwest::Client::new();

    let ws = seed_workspace(&su).await;
    let alice = seed_human(&su, ws, "member").await;
    let bob = seed_human(&su, ws, "member").await;
    let ch_pub = seed_channel(&su, ws, "public", None, alice.id).await;
    let ch_hidden = seed_channel(&su, ws, "private", None, bob.id).await;
    join_member(&su, ws, ch_pub, alice.id, "member", None).await;
    join_member(&su, ws, ch_pub, bob.id, "member", None).await;
    join_member(&su, ws, ch_hidden, bob.id, "member", None).await;

    let (m1, _) = seed_message(&su, ws, ch_pub, alice.id, "유효 항목").await;
    let (m2, _) = seed_message(&su, ws, ch_pub, alice.id, "은퇴 항목").await;
    let (m3, _) = seed_message(&su, ws, ch_pub, alice.id, "종료 항목").await;
    let (m_hid, _) = seed_message(&su, ws, ch_hidden, bob.id, "숨긴 채널 항목").await;

    let i_valid = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "살아있는항목",
        &[(m1, ch_pub)],
        10,
    )
    .await;
    let i_retired = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "은퇴한항목",
        &[(m2, ch_pub)],
        11,
    )
    .await;
    let i_closed = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "기간종료항목",
        &[(m3, ch_pub)],
        12,
    )
    .await;
    let i_unreadable = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "권한밖혼합",
        &[(m1, ch_pub), (m_hid, ch_hidden)],
        13,
    )
    .await;

    sqlx::query("UPDATE mem_item SET retired_at = now(), retired_reason = 'edited' WHERE id = $1")
        .bind(i_retired)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("UPDATE mem_item SET valid_to = now() WHERE id = $1")
        .bind(i_closed)
        .execute(&su)
        .await
        .unwrap();

    let t_mixed = seed_topic(
        &su,
        ws,
        ch_pub,
        None,
        0,
        None,
        "혼합상태주제",
        Some(i_valid),
        &[i_valid, i_retired, i_closed, i_unreadable],
        None,
    )
    .await;

    // 0-valid-item topic (creator valid_to closed, no open items) -> must be omitted
    let i_zero_only = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "닫힌항목만",
        &[(m3, ch_pub)],
        14,
    )
    .await;
    sqlx::query("UPDATE mem_item SET valid_to = now() WHERE id = $1")
        .bind(i_zero_only)
        .execute(&su)
        .await
        .unwrap();
    let t_zero = seed_topic(
        &su,
        ws,
        ch_pub,
        None,
        0,
        None,
        "빈주제",
        Some(i_valid),
        &[i_zero_only],
        None,
    )
    .await;

    // Newer hidden topic in ch_hidden (recorded_at = +100s) to prove filter-before-LIMIT
    let i_hid = seed_item(
        &su,
        ws,
        ch_hidden,
        "channel",
        None,
        "최신숨긴항목",
        &[(m_hid, ch_hidden)],
        100,
    )
    .await;
    let t_hidden = seed_topic(
        &su,
        ws,
        ch_hidden,
        None,
        0,
        None,
        "최신숨긴주제",
        Some(i_hid),
        &[i_hid],
        Some(("숨긴 요약", &[i_hid])),
    )
    .await;

    let alice_tok = login(&client, &base, ws, &alice.email).await;

    // Filter-before-slice: limit=1 MUST return t_mixed even though t_hidden is newer!
    let (st, bytes) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics?limit=1"),
        &alice_tok,
    )
    .await;
    assert_eq!(st, 200);
    let raw = String::from_utf8(bytes.clone()).unwrap();
    let body = parse_json(&bytes);
    let visible = collect_workspace_topics(&body);
    assert_eq!(
        visible.len(),
        1,
        "limit=1 must return older visible topic, not be shadowed by newer hidden topic"
    );
    assert_eq!(visible[0]["id"], json!(t_mixed.to_string()));
    assert_eq!(
        visible[0]["itemCount"],
        json!(1),
        "only valid readable open item counted"
    );
    assert!(body.get("nextCursor").is_none(), "no second page exists");
    assert!(!raw.contains(&t_zero.to_string()), "0-item topic omitted");
    assert!(
        !raw.contains(&t_hidden.to_string()),
        "hidden channel topic omitted"
    );
    for forbidden in ["hidden", "withheld", "total", "omitted", "filtered"] {
        assert!(
            !raw.to_lowercase().contains(forbidden),
            "leaked count key {forbidden}: {raw}"
        );
    }

    // Byte-identical empty/404 for hidden vs nonexistent
    let missing_ch = Uuid::new_v4();
    let missing_topic = Uuid::new_v4();
    let (st_h_ch, b_h_ch) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_hidden}/memory/topics"),
        &alice_tok,
    )
    .await;
    let (st_m_ch, b_m_ch) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/channels/{missing_ch}/memory/topics"),
        &alice_tok,
    )
    .await;
    assert_eq!((st_h_ch, &b_h_ch), (200, &b"{\"topics\":[]}".to_vec()));
    assert_eq!(
        (st_h_ch, b_h_ch),
        (st_m_ch, b_m_ch),
        "hidden channel and missing channel must be byte-identical"
    );

    let (st_h_t, b_h_t) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_hidden}"),
        &alice_tok,
    )
    .await;
    let (st_m_t, b_m_t) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics/{missing_topic}"),
        &alice_tok,
    )
    .await;
    assert_eq!(st_h_t, 404);
    assert_eq!(
        (st_h_t, b_h_t),
        (st_m_t, b_m_t),
        "hidden topic and missing topic must be byte-identical 404"
    );

    let (st_h_e, b_h_e) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_hidden}/evidence"),
        &alice_tok,
    )
    .await;
    let (st_m_e, b_m_e) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics/{missing_topic}/evidence"),
        &alice_tok,
    )
    .await;
    assert_eq!(st_h_e, 404);
    assert_eq!(
        (st_h_e, b_h_e),
        (st_m_e, b_m_e),
        "hidden evidence and missing evidence must be byte-identical 404"
    );
}

// ---------------------------------------------------------------------------
// 4. Immediate 0 exposure on revoke, leave, edit, delete, forget, reset
//    (fresh query AND evidence reopen, before any nightly GC)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn immediate_zero_exposure_on_revocation_leave_edit_delete_forget_reset() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = worker_memory_pool().await;
    let base = start_topic_server(app).await;
    let client = reqwest::Client::new();

    let ws = seed_workspace(&su).await;
    let owner = seed_human(&su, ws, "owner").await;
    let alice = seed_human(&su, ws, "member").await;
    let agent = seed_agent(&su, ws, owner.id).await;
    let ch = seed_channel(&su, ws, "public", None, owner.id).await;
    join_member(&su, ws, ch, owner.id, "admin", None).await;
    join_member(&su, ws, ch, alice.id, "member", None).await;
    join_member(&su, ws, ch, agent, "member", None).await;

    let (m_edit, _) = seed_message(&su, ws, ch, owner.id, "수정될 근거").await;
    let (m_del, _) = seed_message(&su, ws, ch, owner.id, "삭제될 근거").await;
    let (m_forget, _) = seed_message(&su, ws, ch, owner.id, "잊힐 근거").await;
    let (m_reset, _) = seed_message(&su, ws, ch, owner.id, "초기화될 근거").await;

    let i_edit = seed_item(
        &su,
        ws,
        ch,
        "channel",
        None,
        "수정대상항목",
        &[(m_edit, ch)],
        1,
    )
    .await;
    let i_del = seed_item(
        &su,
        ws,
        ch,
        "channel",
        None,
        "삭제대상항목",
        &[(m_del, ch)],
        2,
    )
    .await;
    let i_forget = seed_item(
        &su,
        ws,
        ch,
        "channel",
        None,
        "잊기대상항목",
        &[(m_forget, ch)],
        3,
    )
    .await;
    let i_reset = seed_item(
        &su,
        ws,
        ch,
        "channel",
        None,
        "초기화대상항목",
        &[(m_reset, ch)],
        4,
    )
    .await;

    let t_edit = seed_topic(
        &su,
        ws,
        ch,
        None,
        0,
        None,
        "수정주제",
        Some(i_edit),
        &[i_edit],
        Some(("수정요약", &[i_edit])),
    )
    .await;
    let t_del = seed_topic(
        &su,
        ws,
        ch,
        None,
        0,
        None,
        "삭제주제",
        Some(i_del),
        &[i_del],
        Some(("삭제요약", &[i_del])),
    )
    .await;
    let t_forget = seed_topic(
        &su,
        ws,
        ch,
        None,
        0,
        None,
        "잊기주제",
        Some(i_forget),
        &[i_forget],
        Some(("잊기요약", &[i_forget])),
    )
    .await;
    let t_reset = seed_topic(
        &su,
        ws,
        ch,
        None,
        0,
        None,
        "초기화주제",
        Some(i_reset),
        &[i_reset],
        Some(("초기화요약", &[i_reset])),
    )
    .await;

    let (trig_a, _) = seed_message(&su, ws, ch, alice.id, "@agent 확인").await;
    let run_a = seed_run(&su, ws, agent, ch, Some(trig_a)).await;
    let (trig_o, _) = seed_message(&su, ws, ch, owner.id, "@agent 확인").await;
    let run_o = seed_run(&su, ws, agent, ch, Some(trig_o)).await;

    let owner_tok = login(&client, &base, ws, &owner.email).await;
    let alice_tok = login(&client, &base, ws, &alice.email).await;

    // Positive baseline: all 4 topics and their evidence open cleanly
    for (tid, iid, mid) in [
        (t_edit, i_edit, m_edit),
        (t_del, i_del, m_del),
        (t_forget, i_forget, m_forget),
        (t_reset, i_reset, m_reset),
    ] {
        assert_eq!(
            http_get(
                &client,
                &format!("{base}/v1/workspaces/{ws}/memory/topics/{tid}"),
                &alice_tok
            )
            .await
            .0,
            200
        );
        assert_eq!(
            http_get(&client, &format!("{base}/v1/workspaces/{ws}/memory/topics/{tid}/evidence?itemId={iid}&messageId={mid}"), &alice_tok).await.0,
            200
        );
    }

    // (a) Message edit -> immediate 0 on query + evidence reopen + serve
    sqlx::query("UPDATE message SET body = '바뀐 본문', edited_at = now() + interval '2 seconds' WHERE id = $1")
        .bind(m_edit).execute(&su).await.unwrap();
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_edit}"),
            &owner_tok
        )
        .await
        .0,
        404
    );
    assert_eq!(http_get(&client, &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_edit}/evidence?itemId={i_edit}&messageId={m_edit}"), &owner_tok).await.0, 404);
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_o, t_edit, Some(i_edit), Some(m_edit)).await,
        0
    );

    // (b) Message delete -> immediate 0 on query + evidence reopen + serve
    sqlx::query("UPDATE message SET deleted_at = now(), state = 'deleted' WHERE id = $1")
        .bind(m_del)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_del}"),
            &owner_tok
        )
        .await
        .0,
        404
    );
    assert_eq!(http_get(&client, &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_del}/evidence?itemId={i_del}&messageId={m_del}"), &owner_tok).await.0, 404);
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_o, t_del, Some(i_del), Some(m_del)).await,
        0
    );

    // (c) Item forget via HTTP DELETE /memory/items/{id} -> immediate 0
    let del_resp = client
        .delete(format!("{base}/v1/workspaces/{ws}/memory/items/{i_forget}"))
        .bearer_auth(&owner_tok)
        .send()
        .await
        .expect("forget");
    assert_eq!(del_resp.status().as_u16(), 200);
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_forget}"),
            &owner_tok
        )
        .await
        .0,
        404
    );
    assert_eq!(http_get(&client, &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_forget}/evidence?itemId={i_forget}&messageId={m_forget}"), &owner_tok).await.0, 404);
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_o, t_forget, Some(i_forget), Some(m_forget)).await,
        0
    );

    // (d) Channel leave for alice -> immediate 0 for alice (query, evidence reopen, serve)
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(ch)
        .bind(alice.id)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_reset}"),
            &alice_tok
        )
        .await
        .0,
        404
    );
    assert_eq!(http_get(&client, &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_reset}/evidence?itemId={i_reset}&messageId={m_reset}"), &alice_tok).await.0, 404);
    assert!(worker_serve_topics(&worker, ws, run_a, 20).await.is_empty());
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_a, t_reset, None, None).await,
        0
    );

    // (e) Permission revocation (suspend alice after re-joining) -> HTTP 403, serve 0
    sqlx::query("UPDATE membership SET left_at = NULL WHERE channel_id = $1 AND member_id = $2")
        .bind(ch)
        .bind(alice.id)
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
        .bind(alice.id)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_reset}"),
            &alice_tok
        )
        .await
        .0,
        403
    );
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_reset}/evidence"),
            &alice_tok
        )
        .await
        .0,
        403
    );
    assert!(worker_serve_topics(&worker, ws, run_a, 20).await.is_empty());

    // (f) Workspace reset via HTTP POST /memory/reset -> immediate 0 for owner & serve
    let reset_resp = client
        .post(format!("{base}/v1/workspaces/{ws}/memory/reset"))
        .bearer_auth(&owner_tok)
        .json(&json!({"confirm": true, "expectedEpoch": 0}))
        .send()
        .await
        .expect("reset");
    assert_eq!(reset_resp.status().as_u16(), 200);
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_reset}"),
            &owner_tok
        )
        .await
        .0,
        404
    );
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_reset}/evidence"),
            &owner_tok
        )
        .await
        .0,
        404
    );
    assert!(worker_serve_topics(&worker, ws, run_o, 20).await.is_empty());
}

// ---------------------------------------------------------------------------
// 5. Group-origin shrunk-to-2 DM & human-human DM excluded (collect + read + answer)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn group_origin_shrunk_dm_and_human_dm_excluded() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = worker_memory_pool().await;
    let base = start_topic_server(app).await;
    let client = reqwest::Client::new();

    let ws = seed_workspace(&su).await;
    let alice = seed_human(&su, ws, "member").await;
    let bob = seed_human(&su, ws, "member").await;
    let agent = seed_agent(&su, ws, alice.id).await;

    // 3 shrunk-to-2 group-origin DM variants + 1 human-human DM + 1 true 1:1 human+agent DM
    let dm_group = seed_channel(&su, ws, "dm", Some("group:"), alice.id).await;
    let dm_admitted = seed_channel(&su, ws, "dm", Some("admitted:"), alice.id).await;
    let dm_cum3 = seed_channel(&su, ws, "dm", None, alice.id).await;
    let dm_humans = seed_channel(&su, ws, "dm", None, alice.id).await;
    let dm_true_1to1 = seed_channel(&su, ws, "dm", None, alice.id).await;

    for ch in [dm_group, dm_admitted, dm_cum3] {
        join_member(&su, ws, ch, alice.id, "member", None).await;
        join_member(&su, ws, ch, agent, "member", None).await;
        join_member(&su, ws, ch, bob.id, "member", None).await;
        sqlx::query(
            "UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2",
        )
        .bind(ch)
        .bind(bob.id)
        .execute(&su)
        .await
        .unwrap();
    }
    join_member(&su, ws, dm_humans, alice.id, "member", None).await;
    join_member(&su, ws, dm_humans, bob.id, "member", None).await;
    join_member(&su, ws, dm_true_1to1, alice.id, "member", None).await;
    join_member(&su, ws, dm_true_1to1, agent, "member", None).await;

    let mut excluded_topics = Vec::new();
    let mut excluded_runs = Vec::new();
    for (idx, ch) in [dm_group, dm_admitted, dm_cum3, dm_humans]
        .into_iter()
        .enumerate()
    {
        // Collection eligibility check (mem_channel_eligible)
        let mut tx = worker.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let elig: bool = sqlx::query_scalar("SELECT mem_channel_eligible($1)")
            .bind(ch)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert!(
            !elig,
            "excluded DM variant #{idx} must not be collection-eligible"
        );

        let (m, _) = seed_message(&su, ws, ch, alice.id, "제외 DM 글").await;
        let it = seed_item(
            &su,
            ws,
            ch,
            "personal",
            Some(alice.id),
            &format!("제외항목{idx}"),
            &[(m, ch)],
            idx as i64,
        )
        .await;
        let tid = seed_topic(
            &su,
            ws,
            ch,
            None,
            0,
            Some(alice.id),
            &format!("제외주제{idx}"),
            Some(it),
            &[it],
            Some(("제외요약", &[it])),
        )
        .await;
        let run = seed_run(&su, ws, agent, ch, Some(m)).await;
        excluded_topics.push((ch, tid));
        excluded_runs.push(run);
    }

    // Positive control: true 1:1 human+agent DM
    let mut tx = worker.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let elig_pos: bool = sqlx::query_scalar("SELECT mem_channel_eligible($1)")
        .bind(dm_true_1to1)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert!(
        elig_pos,
        "true 1:1 human+agent DM must remain collection-eligible"
    );

    let (m_ok, _) = seed_message(&su, ws, dm_true_1to1, alice.id, "진짜 1:1 DM 글").await;
    let i_ok = seed_item(
        &su,
        ws,
        dm_true_1to1,
        "personal",
        Some(alice.id),
        "진짜개인항목",
        &[(m_ok, dm_true_1to1)],
        20,
    )
    .await;
    let t_ok = seed_topic(
        &su,
        ws,
        dm_true_1to1,
        None,
        0,
        Some(alice.id),
        "진짜개인주제",
        Some(i_ok),
        &[i_ok],
        Some(("진짜개인요약", &[i_ok])),
    )
    .await;
    let run_ok = seed_run(&su, ws, agent, dm_true_1to1, Some(m_ok)).await;

    let alice_tok = login(&client, &base, ws, &alice.email).await;
    let (st, bytes) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/memory/topics"),
        &alice_tok,
    )
    .await;
    assert_eq!(st, 200);
    let body = parse_json(&bytes);
    let visible_ids: Vec<&str> = collect_workspace_topics(&body)
        .iter()
        .filter_map(|t| t["id"].as_str())
        .collect();
    assert_eq!(
        visible_ids,
        vec![t_ok.to_string().as_str()],
        "only true 1:1 DM topic visible"
    );

    for (ch, tid) in &excluded_topics {
        let (st, b) = http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/channels/{ch}/memory/topics"),
            &alice_tok,
        )
        .await;
        assert_eq!((st, b), (200, b"{\"topics\":[]}".to_vec()));
        assert_eq!(
            http_get(
                &client,
                &format!("{base}/v1/workspaces/{ws}/memory/topics/{tid}"),
                &alice_tok
            )
            .await
            .0,
            404
        );
    }
    for run in excluded_runs {
        assert!(
            worker_serve_topics(&worker, ws, run, 20).await.is_empty(),
            "answer in shrunk/human DM must serve 0 topics"
        );
    }
    let ok_served = worker_serve_topics(&worker, ws, run_ok, 20).await;
    assert_eq!(ok_served.len(), 1);
    assert_eq!(ok_served[0].topic_id, t_ok);
}

// ---------------------------------------------------------------------------
// 6. Guests (solo floor, room max(floor) when normal member calls, restricted 1:1)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn guest_solo_room_max_floor_and_restricted_run_in_1to1_dm() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = worker_memory_pool().await;
    let base = start_topic_server(app).await;
    let client = reqwest::Client::new();

    let ws = seed_workspace(&su).await;
    let alice = seed_human(&su, ws, "member").await;
    let guest1 = seed_human(&su, ws, "guest").await;
    let guest2 = seed_human(&su, ws, "guest").await;
    let agent = seed_agent(&su, ws, alice.id).await;

    let ch_room = seed_channel(&su, ws, "private", None, alice.id).await;
    let ch_other = seed_channel(&su, ws, "public", None, alice.id).await;
    let dm_guest = seed_channel(&su, ws, "dm", None, guest1.id).await;
    let dm_alice = seed_channel(&su, ws, "dm", None, alice.id).await;

    join_member(&su, ws, ch_room, alice.id, "member", None).await;
    join_member(&su, ws, ch_room, agent, "member", None).await;
    join_member(&su, ws, ch_room, guest1.id, "guest", Some(2)).await;
    join_member(&su, ws, ch_room, guest2.id, "guest", Some(3)).await;

    join_member(&su, ws, ch_other, alice.id, "member", None).await;
    join_member(&su, ws, ch_other, agent, "member", None).await;
    join_member(&su, ws, dm_guest, guest1.id, "guest", None).await;
    join_member(&su, ws, dm_guest, agent, "member", None).await;
    join_member(&su, ws, dm_alice, alice.id, "member", None).await;
    join_member(&su, ws, dm_alice, agent, "member", None).await;

    // Messages at seq 1, 2, 3, 4 in ch_room
    let (m1, s1) = seed_message(&su, ws, ch_room, alice.id, "하한 전 글 1").await;
    let (m2, s2) = seed_message(&su, ws, ch_room, alice.id, "하한 중간 글 2").await;
    let (m3, s3) = seed_message(&su, ws, ch_room, alice.id, "하한 정각 글 3").await;
    let (m4, s4) = seed_message(&su, ws, ch_room, alice.id, "하한 이후 글 4").await;
    assert_eq!((s1, s2, s3, s4), (1, 2, 3, 4));

    let i1 = seed_item(
        &su,
        ws,
        ch_room,
        "channel",
        None,
        "seq1항목",
        &[(m1, ch_room)],
        1,
    )
    .await;
    let i2 = seed_item(
        &su,
        ws,
        ch_room,
        "channel",
        None,
        "seq2항목",
        &[(m2, ch_room)],
        2,
    )
    .await;
    let i3 = seed_item(
        &su,
        ws,
        ch_room,
        "channel",
        None,
        "seq3항목",
        &[(m3, ch_room)],
        3,
    )
    .await;
    let i2_mix = seed_item(
        &su,
        ws,
        ch_room,
        "channel",
        None,
        "혼합seq2항목",
        &[(m2, ch_room)],
        2,
    )
    .await;
    let i4 = seed_item(
        &su,
        ws,
        ch_room,
        "channel",
        None,
        "seq4항목",
        &[(m4, ch_room)],
        4,
    )
    .await;

    let t_pre = seed_topic(
        &su,
        ws,
        ch_room,
        None,
        0,
        None,
        "하한전주제",
        Some(i1),
        &[i1],
        Some(("하한전요약", &[i1])),
    )
    .await;
    let t_mid = seed_topic(
        &su,
        ws,
        ch_room,
        None,
        0,
        None,
        "하한중간주제",
        Some(i2),
        &[i2],
        Some(("하한중간요약", &[i2])),
    )
    .await;
    let t_at = seed_topic(
        &su,
        ws,
        ch_room,
        None,
        0,
        None,
        "하한정각주제",
        Some(i3),
        &[i3],
        Some(("하한정각요약", &[i3])),
    )
    .await;
    let t_mix = seed_topic(
        &su,
        ws,
        ch_room,
        None,
        0,
        None,
        "하한혼합주제",
        Some(i4),
        &[i2_mix, i4],
        Some(("혼합하한요약", &[i2_mix, i4])),
    )
    .await;

    // Topic in ch_other (for restricted 1:1 DM test)
    let (mo, _) = seed_message(&su, ws, ch_other, alice.id, "다른 채널 글").await;
    let io = seed_item(
        &su,
        ws,
        ch_other,
        "channel",
        None,
        "다른채널항목",
        &[(mo, ch_other)],
        5,
    )
    .await;
    let t_other = seed_topic(
        &su,
        ws,
        ch_other,
        None,
        0,
        None,
        "다른채널주제",
        Some(io),
        &[io],
        Some(("다른채널요약", &[io])),
    )
    .await;

    // Guest's own 1:1 DM topic + alice's own 1:1 DM topic
    let (mg, _) = seed_message(&su, ws, dm_guest, guest1.id, "게스트 DM 글").await;
    let ig = seed_item(
        &su,
        ws,
        dm_guest,
        "personal",
        Some(guest1.id),
        "게스트개인",
        &[(mg, dm_guest)],
        6,
    )
    .await;
    let t_dm_guest = seed_topic(
        &su,
        ws,
        dm_guest,
        None,
        0,
        Some(guest1.id),
        "게스트디엠주제",
        Some(ig),
        &[ig],
        Some(("게스트디엠요약", &[ig])),
    )
    .await;

    let (ma, _) = seed_message(&su, ws, dm_alice, alice.id, "앨리스 DM 글").await;
    let ia = seed_item(
        &su,
        ws,
        dm_alice,
        "personal",
        Some(alice.id),
        "앨리스개인",
        &[(ma, dm_alice)],
        7,
    )
    .await;
    let t_dm_alice = seed_topic(
        &su,
        ws,
        dm_alice,
        None,
        0,
        Some(alice.id),
        "앨리스디엠주제",
        Some(ia),
        &[ia],
        Some(("앨리스디엠요약", &[ia])),
    )
    .await;

    let g1_tok = login(&client, &base, ws, &guest1.email).await;
    let g2_tok = login(&client, &base, ws, &guest2.email).await;
    let alice_tok = login(&client, &base, ws, &alice.email).await;

    // (a) Guest 1 solo screen (floor = 2): seq=1 hidden (all 4 fields), seq>=2 visible
    let (st, b1) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_room}/memory/topics"),
        &g1_tok,
    )
    .await;
    assert_eq!(st, 200);
    let g1_topics = parse_json(&b1)["topics"].as_array().unwrap().clone();
    assert!(
        !g1_topics.iter().any(|t| t["id"] == t_pre.to_string()),
        "guest1 must not see seq < 2"
    );
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_pre}/evidence"),
            &g1_tok
        )
        .await
        .0,
        404
    );
    let g1_mid = g1_topics
        .iter()
        .find(|t| t["id"] == t_mid.to_string())
        .expect("g1 sees t_mid at exact floor seq=2");
    assert_eq!(g1_mid["summary"], json!("하한중간요약"));
    assert_eq!(g1_mid["itemCount"], json!(1));
    let g1_mid_ev = g1_mid["evidence"].as_array().unwrap();
    assert_eq!(g1_mid_ev.len(), 1);
    assert_eq!(g1_mid_ev[0]["itemId"], json!(i2.to_string()));
    assert_eq!(g1_mid_ev[0]["seq"], json!(2));
    assert!(g1_topics
        .iter()
        .any(|t| t["id"] == t_at.to_string() && t["summary"] == "하한정각요약"));
    let g1_mix = g1_topics
        .iter()
        .find(|t| t["id"] == t_mix.to_string())
        .expect("g1 sees t_mix");
    assert_eq!(g1_mix["itemCount"], json!(2));
    assert_eq!(g1_mix["summary"], json!("혼합하한요약"));

    // (b) Guest 2 solo screen (floor = 3): seq < 3 hidden; t_mix drops pre-floor seq=2 from count, summary, and evidence
    let (st, b2) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_room}/memory/topics"),
        &g2_tok,
    )
    .await;
    assert_eq!(st, 200);
    let g2_topics = parse_json(&b2)["topics"].as_array().unwrap().clone();
    assert!(!g2_topics
        .iter()
        .any(|t| t["id"] == t_pre.to_string() || t["id"] == t_mid.to_string()));
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_mid}/evidence"),
            &g2_tok
        )
        .await
        .0,
        404
    );
    assert!(g2_topics
        .iter()
        .any(|t| t["id"] == t_at.to_string() && t["summary"] == "하한정각요약"));
    let g2_mix = g2_topics
        .iter()
        .find(|t| t["id"] == t_mix.to_string())
        .expect("g2 sees t_mix");
    assert_eq!(g2_mix["itemCount"], json!(1));
    assert!(
        g2_mix.get("summary").is_none(),
        "guest2 floor=3 hides seq=2 summary evidence -> blank summary"
    );
    let g2_mix_ev = g2_mix["evidence"].as_array().unwrap();
    assert_eq!(g2_mix_ev.len(), 1);
    assert_eq!(g2_mix_ev[0]["itemId"], json!(i4.to_string()));
    assert_eq!(g2_mix_ev[0]["seq"], json!(4));
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_mix}/evidence?itemId={i2_mix}"),
            &g2_tok
        )
        .await
        .0,
        404
    );
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws}/memory/topics/{t_mix}/evidence?itemId={i4}"),
            &g2_tok
        )
        .await
        .0,
        200
    );

    // (c) Normal member alice sees all 4 on her solo screen, BUT calling agent in ch_room
    //     applies max(guest1=2, guest2=3) = 3!
    let (_, ba) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_room}/memory/topics"),
        &alice_tok,
    )
    .await;
    assert_eq!(parse_json(&ba)["topics"].as_array().unwrap().len(), 4);

    let (trig_room, _) = seed_message(&su, ws, ch_room, alice.id, "@agent 방 주제 정리").await;
    let run_room = seed_run(&su, ws, agent, ch_room, Some(trig_room)).await;
    let room_served = worker_serve_topics(&worker, ws, run_room, 20).await;
    assert!(
        !room_served
            .iter()
            .any(|t| t.topic_id == t_pre || t.topic_id == t_mid),
        "guest-present room reply must hide seq < max(floor)=3"
    );
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_room, t_pre, None, None).await,
        0
    );
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_room, t_mid, None, None).await,
        0
    );
    let room_at = room_served
        .iter()
        .find(|t| t.topic_id == t_at)
        .expect("seq >= 3 visible in room reply");
    assert_eq!(room_at.summary.as_deref(), Some("하한정각요약"));
    let room_mix = room_served
        .iter()
        .find(|t| t.topic_id == t_mix)
        .expect("t_mix visible with count=1");
    assert_eq!(room_mix.item_count, 1);
    assert_eq!(
        room_mix.summary, None,
        "room max floor hides seq=2 summary evidence"
    );
    assert_eq!(room_mix.evidence.len(), 1);
    assert_eq!(room_mix.evidence[0].item_id, i4);
    assert_eq!(room_mix.evidence[0].seq, 4);
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_room, t_mix, Some(i2_mix), None).await,
        0
    );
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_room, t_mix, Some(i4), None).await,
        1
    );

    // (d) Restricted run in 1:1 DM: guest's 1:1 DM (even raw p_restricted=false) -> 0 cross-channel!
    let run_g_dm = seed_run(&su, ws, agent, dm_guest, Some(mg)).await;
    let g_dm_served = worker_serve_topics(&worker, ws, run_g_dm, 20).await;
    assert_eq!(
        g_dm_served.len(),
        1,
        "guest 1:1 DM is restricted: only own DM topic"
    );
    assert_eq!(g_dm_served[0].topic_id, t_dm_guest);
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_g_dm, t_at, None, None).await,
        0
    );
    assert_eq!(
        worker_serve_topics_with_raw_flag(&worker, ws, run_g_dm, 20, false).await,
        vec![t_dm_guest]
    );

    // (e) Normal member 1:1 DM: DB-derived `agent_run.restricted = true` blocks cross-channel even
    //     when caller passes `p_restricted = false`; unrestricted root run shows `ch_other` (#6544).
    let run_a_dm_restricted = seed_run(&su, ws, agent, dm_alice, Some(ma)).await;
    sqlx::query("UPDATE agent_run SET restricted = true WHERE id = $1")
        .bind(run_a_dm_restricted)
        .execute(&su)
        .await
        .expect("mark run restricted");
    let restricted_served = worker_serve_topics(&worker, ws, run_a_dm_restricted, 20).await;
    assert_eq!(restricted_served.len(), 1);
    assert_eq!(restricted_served[0].topic_id, t_dm_alice);
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_a_dm_restricted, t_other, None, None).await,
        0
    );
    // Negative control: explicitly passing `false` in SQL still cannot widen a DB-restricted run.
    assert_eq!(
        worker_serve_topics_with_raw_flag(&worker, ws, run_a_dm_restricted, 20, false).await,
        vec![t_dm_alice]
    );
    assert_eq!(
        worker_serve_evidence_with_raw_flag(
            &worker,
            ws,
            run_a_dm_restricted,
            t_other,
            None,
            None,
            false
        )
        .await,
        0
    );

    let run_a_dm = seed_run(&su, ws, agent, dm_alice, Some(ma)).await;
    let unrestricted_served = worker_serve_topics(&worker, ws, run_a_dm, 20).await;
    assert!(
        unrestricted_served.iter().any(|t| t.topic_id == t_other),
        "unrestricted 1:1 DM allows readable other channel"
    );
}

// ---------------------------------------------------------------------------
// 7. Personal items owner-only, unidentifiable requester = 0, session_user guard
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn personal_items_unidentifiable_requester_and_session_guard() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = worker_memory_pool().await;
    let raw_worker = raw_worker_pool().await;

    let ws = seed_workspace(&su).await;
    let alice = seed_human(&su, ws, "member").await;
    let agent = seed_agent(&su, ws, alice.id).await;
    let ch = seed_channel(&su, ws, "public", None, alice.id).await;
    join_member(&su, ws, ch, alice.id, "member", None).await;
    join_member(&su, ws, ch, agent, "member", None).await;

    let (m, _) = seed_message(&su, ws, ch, alice.id, "채널 원문").await;
    let i_ch = seed_item(&su, ws, ch, "channel", None, "채널항목", &[(m, ch)], 1).await;
    let t_ch = seed_topic(
        &su,
        ws,
        ch,
        None,
        0,
        None,
        "채널주제",
        Some(i_ch),
        &[i_ch],
        Some(("채널요약", &[i_ch])),
    )
    .await;

    // Personal item even if stored in a multi-reader channel must NEVER enter channel reply
    let i_pers = seed_item(
        &su,
        ws,
        ch,
        "personal",
        Some(alice.id),
        "개인항목",
        &[(m, ch)],
        2,
    )
    .await;
    let t_pers = seed_topic(
        &su,
        ws,
        ch,
        None,
        0,
        Some(alice.id),
        "개인전용주제",
        Some(i_pers),
        &[i_pers],
        Some(("개인요약", &[i_pers])),
    )
    .await;

    let run_ch = seed_run(&su, ws, agent, ch, Some(m)).await;
    let served_ch = worker_serve_topics(&worker, ws, run_ch, 20).await;
    assert!(served_ch.iter().any(|t| t.topic_id == t_ch));
    assert!(
        !served_ch.iter().any(|t| t.topic_id == t_pers),
        "personal topic must never appear in multi-reader channel reply"
    );

    // Unidentifiable requester: (1) triggerless agent_run, (2) agent-authored trigger message
    let run_no_trigger = seed_run(&su, ws, agent, ch, None).await;
    assert!(worker_serve_topics(&worker, ws, run_no_trigger, 20)
        .await
        .is_empty());

    let (m_agent, _) = seed_message(&su, ws, ch, agent, "에이전트 발화").await;
    let run_agent_trigger = seed_run(&su, ws, agent, ch, Some(m_agent)).await;
    assert!(worker_serve_topics(&worker, ws, run_agent_trigger, 20)
        .await
        .is_empty());

    // Unidentifiable viewer on momo_app SQL: (3) unset app.member_id, (4) agent UUID as app.member_id
    for viewer_guc in [None, Some(agent.to_string())] {
        let mut tx = app.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        if let Some(v) = &viewer_guc {
            sqlx::query("SELECT set_config('app.member_id', $1, true)")
                .bind(v)
                .execute(&mut *tx)
                .await
                .unwrap();
        }
        let rows = sqlx::query("SELECT topic_id FROM mem_read_topics(NULL, NULL, NULL, NULL, 20)")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
        assert!(rows.is_empty(), "viewer={viewer_guc:?} must return 0 rows");
        tx.commit().await.unwrap();
    }

    // session_user / EXECUTE guard: plain momo_worker cannot execute mem_read_topics (42501)
    let err = sqlx::query("SELECT * FROM mem_read_topics(NULL, NULL, NULL, NULL, 1)")
        .fetch_all(&raw_worker)
        .await
        .expect_err("momo_worker must not execute mem_read_topics");
    let code = err
        .as_database_error()
        .and_then(|d| d.code())
        .unwrap_or_default();
    assert_eq!(code, "42501");
}

// ---------------------------------------------------------------------------
// 8. Cross-workspace isolation (2 workspaces, non-bypass roles)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn cross_workspace_isolation_non_bypass_roles() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = worker_memory_pool().await;
    let base = start_topic_server(app).await;
    let client = reqwest::Client::new();

    let ws1 = seed_workspace(&su).await;
    let ws2 = seed_workspace(&su).await;
    let u1 = seed_human(&su, ws1, "member").await;
    let u2 = seed_human(&su, ws2, "member").await;
    let ag1 = seed_agent(&su, ws1, u1.id).await;

    let ch1 = seed_channel(&su, ws1, "public", None, u1.id).await;
    let ch2 = seed_channel(&su, ws2, "public", None, u2.id).await;
    join_member(&su, ws1, ch1, u1.id, "member", None).await;
    join_member(&su, ws1, ch1, ag1, "member", None).await;
    join_member(&su, ws2, ch2, u2.id, "member", None).await;

    let (m1, _) = seed_message(&su, ws1, ch1, u1.id, "공간1 글").await;
    let (m2, _) = seed_message(&su, ws2, ch2, u2.id, "공간2 비밀 글").await;
    let i1 = seed_item(&su, ws1, ch1, "channel", None, "공간1항목", &[(m1, ch1)], 1).await;
    let i2 = seed_item(
        &su,
        ws2,
        ch2,
        "channel",
        None,
        "공간2비밀항목",
        &[(m2, ch2)],
        2,
    )
    .await;
    let t1 = seed_topic(
        &su,
        ws1,
        ch1,
        None,
        0,
        None,
        "공간1주제",
        Some(i1),
        &[i1],
        Some(("공간1요약", &[i1])),
    )
    .await;
    let t2 = seed_topic(
        &su,
        ws2,
        ch2,
        None,
        0,
        None,
        "공간2비밀주제",
        Some(i2),
        &[i2],
        Some(("공간2비밀요약", &[i2])),
    )
    .await;

    let tok1 = login(&client, &base, ws1, &u1.email).await;
    let (st, bytes) = http_get(
        &client,
        &format!("{base}/v1/workspaces/{ws1}/memory/topics"),
        &tok1,
    )
    .await;
    assert_eq!(st, 200);
    let body = parse_json(&bytes);
    let ids: Vec<&str> = collect_workspace_topics(&body)
        .iter()
        .filter_map(|t| t["id"].as_str())
        .collect();
    assert_eq!(ids, vec![t1.to_string().as_str()]);
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws1}/memory/topics/{t2}"),
            &tok1
        )
        .await
        .0,
        404
    );
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws1}/memory/topics/{t2}/evidence"),
            &tok1
        )
        .await
        .0,
        404
    );
    assert_eq!(
        http_get(
            &client,
            &format!("{base}/v1/workspaces/{ws2}/memory/topics"),
            &tok1
        )
        .await
        .0,
        403
    );

    // Worker non-bypass role (`momo_memory`) in ws1 cannot see ws2 topic or evidence
    let run1 = seed_run(&su, ws1, ag1, ch1, Some(m1)).await;
    let served = worker_serve_topics(&worker, ws1, run1, 20).await;
    assert_eq!(served.len(), 1);
    assert_eq!(served[0].topic_id, t1);
    assert_eq!(
        worker_serve_evidence(&worker, ws1, run1, t2, None, None).await,
        0
    );
}

// ---------------------------------------------------------------------------
// 9. Mandatory sabotage RED proofs (rolled-back transactions)
//    - Moving permission check after GROUP BY/COUNT -> Count assertion RED
//    - Changing summary all-readable to any-one-readable -> Summary assertion RED
//    - Dropping creator check -> Name/subpath assertion RED
//    - Dropping guest floor check -> Guest floor assertion RED
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn sabotage_post_filter_count_any_one_summary_creator_and_floor_turn_red() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    let ws = seed_workspace(&su).await;
    let alice = seed_human(&su, ws, "member").await;
    let bob = seed_human(&su, ws, "member").await;
    let guest = seed_human(&su, ws, "guest").await;
    let agent = seed_agent(&su, ws, alice.id).await;

    let ch_pub = seed_channel(&su, ws, "public", None, alice.id).await;
    let ch_priv = seed_channel(&su, ws, "private", None, bob.id).await;
    join_member(&su, ws, ch_pub, alice.id, "member", None).await;
    join_member(&su, ws, ch_pub, bob.id, "member", None).await;
    join_member(&su, ws, ch_pub, guest.id, "guest", Some(3)).await;
    join_member(&su, ws, ch_pub, agent, "member", None).await;
    join_member(&su, ws, ch_priv, bob.id, "member", None).await;

    // seq 1 (pre-floor), seq 2 (deleted creator), seq 3 (at floor), seq 4 (visible survivor 2)
    let (m_pre, _) = seed_message(&su, ws, ch_pub, alice.id, "사보타주 하한전").await;
    let (m_del_c, _) = seed_message(&su, ws, ch_pub, alice.id, "사보타주 삭제생성").await;
    let (m_ok, _) = seed_message(&su, ws, ch_pub, alice.id, "사보타주 허용").await;
    let (m_ok2, _) = seed_message(&su, ws, ch_pub, alice.id, "사보타주 생존항목").await;
    let (m_priv, _) = seed_message(&su, ws, ch_priv, bob.id, "사보타주 비공개").await;

    let i_pre = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "하한전항목",
        &[(m_pre, ch_pub)],
        1,
    )
    .await;
    let i_del_c = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "삭제생성항목",
        &[(m_del_c, ch_pub)],
        2,
    )
    .await;
    let i_ok = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "허용항목",
        &[(m_ok, ch_pub)],
        3,
    )
    .await;
    let i_ok2 = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "생존항목",
        &[(m_ok2, ch_pub)],
        4,
    )
    .await;
    let i_mixed = seed_item(
        &su,
        ws,
        ch_pub,
        "channel",
        None,
        "혼합권한항목",
        &[(m_ok, ch_pub), (m_priv, ch_priv)],
        1,
    )
    .await;

    let t_count_sum = seed_topic(
        &su,
        ws,
        ch_pub,
        None,
        0,
        None,
        "사보타주집계",
        Some(i_ok),
        &[i_ok, i_mixed],
        Some(("비밀섞인요약", &[i_ok, i_mixed])),
    )
    .await;
    let t_creator = seed_topic(
        &su,
        ws,
        ch_pub,
        None,
        0,
        None,
        "사보타주이름",
        Some(i_del_c),
        &[i_del_c, i_ok2],
        None,
    )
    .await;
    let t_floor = seed_topic(
        &su,
        ws,
        ch_pub,
        None,
        0,
        None,
        "사보타주하한",
        Some(i_pre),
        &[i_pre],
        Some(("하한전요약", &[i_pre])),
    )
    .await;
    sqlx::query("UPDATE message SET deleted_at = now(), state = 'deleted' WHERE id = $1")
        .bind(m_del_c)
        .execute(&su)
        .await
        .unwrap();

    let core_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_read_topics_core(uuid,uuid,uuid,uuid,boolean,timestamptz,uuid,integer)'::regprocedure)",
    )
    .fetch_one(&su).await.expect("get core def");
    let vis_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_topic_item_visible(uuid,uuid,uuid,boolean,boolean)'::regprocedure)",
    )
    .fetch_one(&su).await.expect("get vis def");

    // Baseline GREEN checks
    {
        let mut tx = su.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let row = sqlx::query("SELECT item_count, summary FROM mem_read_topics_core($1, $2, $3, NULL, false, NULL, NULL, 10)")
            .bind(alice.id).bind(ch_pub).bind(t_count_sum).fetch_one(&mut *tx).await.unwrap();
        assert_eq!(row.get::<i32, _>("item_count"), 1, "baseline count = 1");
        assert_eq!(
            row.get::<Option<String>, _>("summary"),
            None,
            "baseline partial summary = None"
        );

        let del_rows = sqlx::query(
            "SELECT topic_id FROM mem_read_topics_core($1, $2, $3, NULL, false, NULL, NULL, 10)",
        )
        .bind(alice.id)
        .bind(ch_pub)
        .bind(t_creator)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        assert!(del_rows.is_empty(), "baseline deleted-creator topic = 0");

        let fl_rows = sqlx::query(
            "SELECT topic_id FROM mem_read_topics_core($1, $2, $3, $2, false, NULL, NULL, 10)",
        )
        .bind(alice.id)
        .bind(ch_pub)
        .bind(t_floor)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        assert!(
            fl_rows.is_empty(),
            "baseline pre-floor topic in guest room = 0"
        );
        tx.rollback().await.unwrap();
    }

    // Sabotage A: Skip per-item visibility check before counting (post-filter -> item_count inflates 1 -> 2!)
    {
        let mut tx = su.begin().await.unwrap();
        let pre_needle = "IF public.mem_topic_item_visible(\n           v_ti.id, p_viewer, p_answer_channel_id, v_restr, true) THEN";
        let sab = core_def.replace(pre_needle, "IF true THEN");
        assert_ne!(sab, core_def, "Sabotage A needle must match core_def");
        sqlx::query(&sab)
            .execute(&mut *tx)
            .await
            .expect("apply sabotage A");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let leaked_count: i32 = sqlx::query_scalar(
            "SELECT item_count FROM mem_read_topics_core($1, $2, $3, NULL, false, NULL, NULL, 10)",
        )
        .bind(alice.id)
        .bind(ch_pub)
        .bind(t_count_sum)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert_eq!(
            leaked_count, 2,
            "RED proof A: post-filter count leaks hidden item count (2 != 1)"
        );
        tx.rollback().await.unwrap();
    }

    // Sabotage B: Summary 'any-one-readable' instead of 'all-readable' -> hidden summary leaks!
    {
        let mut tx = su.begin().await.unwrap();
        let sab = core_def
            .replace(
                "AND NOT EXISTS (\n             SELECT 1\n               FROM pg_catalog.unnest(s.item_ids) AS si(id)\n              WHERE NOT (si.id = ANY(v_vis_ids))",
                "AND EXISTS (\n             SELECT 1\n               FROM pg_catalog.unnest(s.item_ids) AS si(id)\n              WHERE (si.id = ANY(v_vis_ids))",
            );
        assert_ne!(sab, core_def, "Sabotage B needle must match core_def");
        sqlx::query(&sab)
            .execute(&mut *tx)
            .await
            .expect("apply sabotage B");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let leaked_summary: Option<String> = sqlx::query_scalar(
            "SELECT summary FROM mem_read_topics_core($1, $2, $3, NULL, false, NULL, NULL, 10)",
        )
        .bind(alice.id)
        .bind(ch_pub)
        .bind(t_count_sum)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert_eq!(
            leaked_summary.as_deref(),
            Some("비밀섞인요약"),
            "RED proof B: any-one-readable summary leaks mixed-evidence summary"
        );
        tx.rollback().await.unwrap();
    }

    // Sabotage C: Drop creator check -> deleted-creator topic leaks!
    {
        let mut tx = su.begin().await.unwrap();
        let needle = "IF NOT public.mem_topic_item_visible(\n                 v_node.created_by_item_id, p_viewer, p_answer_channel_id, v_restr, false) THEN";
        let sab = core_def.replace(needle, "IF false THEN");
        assert_ne!(sab, core_def, "Sabotage C needle must match core_def");
        sqlx::query(&sab)
            .execute(&mut *tx)
            .await
            .expect("apply sabotage C");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let leaked: Vec<Uuid> = sqlx::query_scalar(
            "SELECT topic_id FROM mem_read_topics_core($1, $2, $3, NULL, false, NULL, NULL, 10)",
        )
        .bind(alice.id)
        .bind(ch_pub)
        .bind(t_creator)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        assert_eq!(
            leaked,
            vec![t_creator],
            "RED proof C: dropping creator check leaks deleted-creator topic"
        );
        tx.rollback().await.unwrap();
    }

    // Sabotage D: Drop guest answer floor check -> pre-floor topic leaks into guest-present room!
    {
        let mut tx = su.begin().await.unwrap();
        let needle = "v_answer_floor IS NULL OR m.seq >= v_answer_floor";
        let sab = vis_def.replace(needle, "true");
        assert_ne!(sab, vis_def, "Sabotage D needle must match vis_def");
        sqlx::query(&sab)
            .execute(&mut *tx)
            .await
            .expect("apply sabotage D");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let leaked: Vec<Uuid> = sqlx::query_scalar(
            "SELECT topic_id FROM mem_read_topics_core($1, $2, $3, $2, false, NULL, NULL, 10)",
        )
        .bind(alice.id)
        .bind(ch_pub)
        .bind(t_floor)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        assert_eq!(
            leaked,
            vec![t_floor],
            "RED proof D: dropping answer floor leaks pre-floor topic into guest room"
        );
        tx.rollback().await.unwrap();
    }

    // Acceptance 3 (#6544): verify room-floor revisit comment is persisted in DB function definitions
    // and catalog COMMENT ON FUNCTION for both `mem_topic_item_visible` and `mem_item_audience_ok`.
    let aud_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_item_audience_ok(uuid,uuid,uuid)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("get audience def");
    for (name, def) in [
        ("mem_topic_item_visible", &vis_def),
        ("mem_item_audience_ok", &aud_def),
    ] {
        assert!(
            def.contains("일반 멤버에게 읽기 하한이 생기는 길이 새로 생기면"),
            "{name} body must carry #6544 Acceptance 3 room-floor revisit note"
        );
    }
    let vis_comment: Option<String> = sqlx::query_scalar(
        "SELECT obj_description('public.mem_topic_item_visible(uuid,uuid,uuid,boolean,boolean)'::regprocedure, 'pg_proc')",
    )
    .fetch_one(&su)
    .await
    .expect("vis comment");
    let aud_comment: Option<String> = sqlx::query_scalar(
        "SELECT obj_description('public.mem_item_audience_ok(uuid,uuid,uuid)'::regprocedure, 'pg_proc')",
    )
    .fetch_one(&su)
    .await
    .expect("aud comment");
    for (name, comment) in [
        ("mem_topic_item_visible", vis_comment),
        ("mem_item_audience_ok", aud_comment),
    ] {
        assert!(
            comment
                .as_deref()
                .is_some_and(|c| c.contains("일반 멤버에게 읽기 하한이 생기는 길이 새로 생기면")),
            "{name} pg_description must record #6544 Acceptance 3 note"
        );
    }
}

// ---------------------------------------------------------------------------
// 10. Workspace-wide topic list per-request judgment cap, large-sample measurement
//     (430+ topics / 4,300+ items and 2x scale), multi-page continuation across cap,
//     zero hidden-count/ID leakage, and uncapped sabotage RED (#6544 Acceptance 1)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
async fn seed_bulk_topics_on_conn(
    conn: &mut momo_db::PgConnection,
    ws: Uuid,
    channels: &[Uuid],
    author: Uuid,
    extra_evidence: Option<(Uuid, Uuid)>,
    topic_count: usize,
    items_per_topic: usize,
    base_offset_secs: i64,
    label_prefix: &str,
    delete_creator_msg: bool,
) -> Vec<Uuid> {
    assert!(!channels.is_empty());
    assert!((1..=5_000).contains(&items_per_topic));

    // One live anchor message per channel (plus one deleted message per channel if needed).
    let mut live_msgs: Vec<Uuid> = Vec::with_capacity(channels.len());
    let mut dead_msgs: Vec<Uuid> = Vec::with_capacity(channels.len());
    for &ch in channels {
        let seq: i64 = sqlx::query_scalar(
            "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
        )
        .bind(ch)
        .fetch_one(&mut *conn)
        .await
        .expect("bulk seq live");
        let msg_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
             author_member_id, type, body) VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', $6)",
        )
        .bind(msg_id)
        .bind(ws)
        .bind(ch)
        .bind(seq)
        .bind(author)
        .bind(format!("{label_prefix} 원문"))
        .execute(&mut *conn)
        .await
        .expect("bulk live message");
        live_msgs.push(msg_id);

        if delete_creator_msg {
            let dseq: i64 = sqlx::query_scalar(
                "UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $1 RETURNING last_seq",
            )
            .bind(ch)
            .fetch_one(&mut *conn)
            .await
            .expect("bulk seq dead");
            let dead_id = Uuid::new_v4();
            sqlx::query(
                "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, hlc_count, \
                 author_member_id, type, body, deleted_at, state) \
                 VALUES ($1, $2, $3, $4, 0, 0, $5, 'text', $6, now(), 'deleted')",
            )
            .bind(dead_id)
            .bind(ws)
            .bind(ch)
            .bind(dseq)
            .bind(author)
            .bind(format!("{label_prefix} 삭제생성원문"))
            .execute(&mut *conn)
            .await
            .expect("bulk dead message");
            dead_msgs.push(dead_id);
        }
    }

    let total_items = topic_count * items_per_topic;
    let mut topic_ids = Vec::with_capacity(topic_count);
    let mut topic_channels = Vec::with_capacity(topic_count);
    let mut topic_labels = Vec::with_capacity(topic_count);
    let mut topic_label_keys = Vec::with_capacity(topic_count);
    let mut topic_creators = Vec::with_capacity(topic_count);

    let mut item_ids = Vec::with_capacity(total_items);
    let mut item_channels = Vec::with_capacity(total_items);
    let mut item_topic_ids = Vec::with_capacity(total_items);
    let mut item_bodies = Vec::with_capacity(total_items);
    let mut item_offsets = Vec::with_capacity(total_items);
    let mut item_hashes = Vec::with_capacity(total_items);
    let mut item_source_counts = Vec::with_capacity(total_items);

    let mut ev_item_ids = Vec::with_capacity(total_items * 2);
    let mut ev_msg_ids = Vec::with_capacity(total_items * 2);
    let mut ev_ch_ids = Vec::with_capacity(total_items * 2);

    let mut sum_topic_ids = Vec::with_capacity(topic_count);
    let mut sum_channels = Vec::with_capacity(topic_count);
    let mut sum_bodies = Vec::with_capacity(topic_count);
    let mut sum_hashes = Vec::with_capacity(topic_count);
    let mut sum_item_groups: Vec<Vec<Uuid>> = Vec::with_capacity(topic_count);

    let src_count: i32 = if extra_evidence.is_some() { 2 } else { 1 };
    for t_idx in 0..topic_count {
        let ch_idx = t_idx % channels.len();
        let ch = channels[ch_idx];
        let tid = Uuid::new_v4();
        let label = format!("{label_prefix}-{t_idx:04}");
        let mut t_items = Vec::with_capacity(items_per_topic);
        for i_idx in 0..items_per_topic {
            let iid = Uuid::new_v4();
            t_items.push(iid);
            let seq_offset =
                base_offset_secs + (t_idx as i64) * (items_per_topic as i64) + (i_idx as i64);
            item_ids.push(iid);
            item_channels.push(ch);
            item_topic_ids.push(tid);
            item_bodies.push(format!("{label} 항목 {i_idx}"));
            item_offsets.push(seq_offset as f64);
            item_hashes.push(format!("h6544-{}", iid.simple()));
            item_source_counts.push(src_count);

            let primary_msg = if delete_creator_msg && i_idx == 0 {
                dead_msgs[ch_idx]
            } else {
                live_msgs[ch_idx]
            };
            ev_item_ids.push(iid);
            ev_msg_ids.push(primary_msg);
            ev_ch_ids.push(ch);
            if let Some((extra_msg, extra_ch)) = extra_evidence {
                ev_item_ids.push(iid);
                ev_msg_ids.push(extra_msg);
                ev_ch_ids.push(extra_ch);
            }
        }
        let creator = t_items[0];
        topic_ids.push(tid);
        topic_channels.push(ch);
        topic_labels.push(label.clone());
        topic_label_keys.push(format!("{label}-{}", &tid.simple().to_string()[..6]));
        topic_creators.push(creator);

        sum_topic_ids.push(tid);
        sum_channels.push(ch);
        sum_bodies.push(format!("{label} 요약 본문"));
        sum_hashes.push(format!("sum6544-{}", tid.simple()));
        // mem_topic_summary_items_ck allows at most 40 source items.
        sum_item_groups.push(t_items.iter().take(40).copied().collect());
    }

    sqlx::query(
        "INSERT INTO mem_topic \
         (id, workspace_id, channel_id, parent_id, depth, owner_member_id, label, label_key, created_by_item_id) \
         SELECT u.id, $1, u.ch, NULL, 0, NULL, u.lbl, u.lkey, u.creator \
           FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::uuid[]) \
                AS u(id, ch, lbl, lkey, creator)",
    )
    .bind(ws)
    .bind(&topic_ids)
    .bind(&topic_channels)
    .bind(&topic_labels)
    .bind(&topic_label_keys)
    .bind(&topic_creators)
    .execute(&mut *conn)
    .await
    .expect("bulk mem_topic");

    sqlx::query(
        "INSERT INTO mem_item \
         (id, workspace_id, space_kind, channel_id, owner_member_id, kind, origin, body, \
          valid_from, recorded_at, content_hash, extractor_version, source_count, topic_id) \
         SELECT u.id, $1, 'channel', u.ch, NULL, 'decision', 'extracted', u.body, now(), \
                now() + make_interval(secs => u.off), u.chash, 'items-v1', u.sc, u.tid \
           FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::double precision[], $6::text[], $7::integer[], $8::uuid[]) \
                AS u(id, ch, body, off, chash, sc, tid)",
    )
    .bind(ws)
    .bind(&item_ids)
    .bind(&item_channels)
    .bind(&item_bodies)
    .bind(&item_offsets)
    .bind(&item_hashes)
    .bind(&item_source_counts)
    .bind(&item_topic_ids)
    .execute(&mut *conn)
    .await
    .expect("bulk mem_item");

    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) \
         SELECT $1, u.iid, u.mid, u.ch \
           FROM unnest($2::uuid[], $3::uuid[], $4::uuid[]) AS u(iid, mid, ch)",
    )
    .bind(ws)
    .bind(&ev_item_ids)
    .bind(&ev_msg_ids)
    .bind(&ev_ch_ids)
    .execute(&mut *conn)
    .await
    .expect("bulk mem_evidence");

    // Batch summaries via jsonb array of uuid arrays.
    let sum_items_json: Vec<serde_json::Value> = sum_item_groups
        .iter()
        .map(|g| serde_json::to_value(g).expect("uuid vec json"))
        .collect();
    sqlx::query(
        "INSERT INTO mem_topic_summary \
         (topic_id, workspace_id, channel_id, body, item_ids, item_hash, prompt_version) \
         SELECT u.tid, $1, u.ch, u.body, \
                ARRAY(SELECT jsonb_array_elements_text(u.items)::uuid), \
                u.ihash, 'topic-v1' \
           FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::jsonb[], $6::text[]) \
                AS u(tid, ch, body, items, ihash)",
    )
    .bind(ws)
    .bind(&sum_topic_ids)
    .bind(&sum_channels)
    .bind(&sum_bodies)
    .bind(&sum_items_json)
    .bind(&sum_hashes)
    .execute(&mut *conn)
    .await
    .expect("bulk mem_topic_summary");

    topic_ids
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn workspace_topic_list_judgment_cap_large_sample_and_pagination_zero_leak() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_topic_server(app).await;
    let client = reqwest::Client::new();

    let ws = seed_workspace(&su).await;
    let alice = seed_human(&su, ws, "member").await;
    let bob = seed_human(&su, ws, "member").await;

    let mut pub_channels = Vec::with_capacity(10);
    for _ in 0..10 {
        let ch = seed_channel(&su, ws, "public", None, alice.id).await;
        join_member(&su, ws, ch, alice.id, "member", None).await;
        join_member(&su, ws, ch, bob.id, "member", None).await;
        pub_channels.push(ch);
    }
    let ch_priv = seed_channel(&su, ws, "private", None, bob.id).await;
    join_member(&su, ws, ch_priv, bob.id, "member", None).await;
    let (m_priv, _) = seed_message(&su, ws, ch_priv, bob.id, "비공개 채널 근거").await;

    // Seed 430 topics / 4,300 items in total:
    //   - 300 visible topics x 10 items = 3,000 visible items across 10 public channels
    //   - 5 hidden mixed-evidence topics x 10 items = 50 items in ch_pub[0] (evidence in ch_priv)
    //   - 65 hidden deleted-creator topics x 10 items = 650 items in ch_pub[0] (exceeds scan cap 60)
    //   - 60 hidden-channel topics x 10 items = 600 items in ch_priv (newest; must spend 0 judgments)
    let mut seed_conn = su.acquire().await.expect("seed conn");
    let visible_ids = seed_bulk_topics_on_conn(
        &mut seed_conn,
        ws,
        &pub_channels,
        alice.id,
        None,
        300,
        10,
        1_000,
        "표본",
        false,
    )
    .await;
    let hidden_mixed_ids = seed_bulk_topics_on_conn(
        &mut seed_conn,
        ws,
        &[pub_channels[0]],
        bob.id,
        Some((m_priv, ch_priv)),
        5,
        10,
        4_500,
        "혼합숨김",
        false,
    )
    .await;
    let hidden_creator_ids = seed_bulk_topics_on_conn(
        &mut seed_conn,
        ws,
        &[pub_channels[0]],
        alice.id,
        None,
        65,
        10,
        5_000,
        "삭제숨김",
        true,
    )
    .await;
    let hidden_priv_ids = seed_bulk_topics_on_conn(
        &mut seed_conn,
        ws,
        &[ch_priv],
        bob.id,
        None,
        60,
        10,
        6_000,
        "비공개",
        false,
    )
    .await;
    drop(seed_conn);

    let expected_visible: std::collections::HashSet<String> =
        visible_ids.iter().map(Uuid::to_string).collect();
    let all_hidden: Vec<String> = hidden_mixed_ids
        .iter()
        .chain(hidden_creator_ids.iter())
        .chain(hidden_priv_ids.iter())
        .map(Uuid::to_string)
        .collect();

    // --- Part A: Full HTTP multi-page traversal on unmodified DB (`limit=100`) ---
    let alice_tok = login(&client, &base, ws, &alice.email).await;
    let mut collected: Vec<String> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut cursor_lengths: Vec<usize> = Vec::new();
    let mut page_elapsed_ms: Vec<u128> = Vec::new();
    let mut page_topic_counts: Vec<usize> = Vec::new();
    let mut saw_cap_continuation_empty_page = false;

    for page_idx in 0..40 {
        let url = match &cursor {
            Some(c) => format!("{base}/v1/workspaces/{ws}/memory/topics?limit=100&cursor={c}"),
            None => format!("{base}/v1/workspaces/{ws}/memory/topics?limit=100"),
        };
        let t0 = std::time::Instant::now();
        let (st, bytes) = http_get(&client, &url, &alice_tok).await;
        let ms = t0.elapsed().as_millis();
        assert_eq!(st, 200, "page {page_idx} must return 200");
        page_elapsed_ms.push(ms);

        let raw = String::from_utf8(bytes.clone()).expect("utf8");
        let lower = raw.to_lowercase();
        for forbidden in [
            "hidden", "withheld", "total", "omitted", "filtered", "scanned",
        ] {
            assert!(
                !lower.contains(forbidden),
                "page {page_idx} leaked count key {forbidden}: {raw}"
            );
        }
        for hid in &all_hidden {
            assert!(
                !raw.contains(hid),
                "page {page_idx} leaked hidden topic id {hid} in body or cursor"
            );
        }

        let body = parse_json(&bytes);
        let page_topics = collect_workspace_topics(&body);
        page_topic_counts.push(page_topics.len());
        for t in &page_topics {
            assert_eq!(t["itemCount"], json!(10), "exact visible item count");
            assert!(
                t["summary"].as_str().is_some(),
                "visible topic keeps its summary"
            );
            collected.push(t["id"].as_str().expect("id").to_string());
        }

        cursor = body
            .get("nextCursor")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        if let Some(ref c) = cursor {
            assert!(
                c.starts_with("mtc1."),
                "nextCursor must be AEAD-sealed opaque token"
            );
            cursor_lengths.push(c.len());
            if page_topics.is_empty() {
                saw_cap_continuation_empty_page = true;
            }
        } else {
            break;
        }
    }

    assert!(
        cursor.is_none(),
        "pagination must terminate cleanly within 40 pages"
    );
    assert!(
        saw_cap_continuation_empty_page,
        "hidden block exceeding topic scan cap (65 > 60) must emit continuation page without leaking"
    );
    assert!(
        page_topic_counts.len() >= 10,
        "300 visible topics x 10 items must span >= 10 cap-bounded pages (got {})",
        page_topic_counts.len()
    );
    if let Some(&first_len) = cursor_lengths.first() {
        assert!(
            cursor_lengths.iter().all(|&l| l == first_len),
            "all sealed cursors must have identical constant wire length: {cursor_lengths:?}"
        );
    }
    let unique: std::collections::HashSet<String> = collected.iter().cloned().collect();
    assert_eq!(
        unique.len(),
        collected.len(),
        "zero duplicate topics across all pages"
    );
    assert_eq!(
        unique, expected_visible,
        "multi-page traversal must recover all 300 visible topics and 0 hidden topics"
    );

    // --- Part B: Exact `mem_topic_item_visible` call counts + 2x scale + Sabotage F (rollback tx) ---
    let vis_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_topic_item_visible(uuid,uuid,uuid,boolean,boolean)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("vis_def");
    let core_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_read_topics_core(uuid,uuid,uuid,uuid,boolean,timestamptz,uuid,integer)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("core_def");

    let mut tx = su.begin().await.expect("rollback bench tx");
    let instrumented_vis = vis_def.replacen(
        "BEGIN\n  IF v_ws IS NULL",
        "BEGIN\n  PERFORM pg_catalog.set_config('app.test_vis_calls', (COALESCE(nullif(pg_catalog.current_setting('app.test_vis_calls', true), '')::bigint, 0) + 1)::text, true);\n  IF v_ws IS NULL",
        1,
    );
    assert_ne!(
        instrumented_vis, vis_def,
        "instrumentation needle must match mem_topic_item_visible"
    );
    sqlx::query(&instrumented_vis)
        .execute(&mut *tx)
        .await
        .expect("install instrumented mem_topic_item_visible");
    for alter_sql in [
        "ALTER FUNCTION public.mem_topic_item_visible(uuid, uuid, uuid, boolean, boolean) VOLATILE",
        "ALTER FUNCTION public.mem_read_topics_core(uuid, uuid, uuid, uuid, boolean, timestamptz, uuid, integer) VOLATILE",
        "ALTER FUNCTION public.mem_read_topics(uuid, uuid, timestamptz, uuid, integer) VOLATILE",
    ] {
        sqlx::query(alter_sql)
            .execute(&mut *tx)
            .await
            .expect("alter volatile in rollback tx");
    }
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.member_id', $1, true)")
        .bind(alice.id.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();

    // 1) Page 1 on hidden-heavy front (430 topics / 4,300 items, limit=100)
    sqlx::query("SELECT set_config('app.test_vis_calls', '0', true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let t1 = std::time::Instant::now();
    let hidden_front_rows =
        sqlx::query("SELECT topic_id, next_before_at, next_before_id FROM mem_read_topics(NULL, NULL, NULL, NULL, 100)")
            .fetch_all(&mut *tx)
            .await
            .expect("page 1 hidden front");
    let ms_hidden_front = t1.elapsed().as_millis();
    let calls_hidden_front: i64 =
        sqlx::query_scalar("SELECT current_setting('app.test_vis_calls', true)::bigint")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert!(
        calls_hidden_front <= 300,
        "hidden-heavy page 1 must stay <= 300 judgments (got {calls_hidden_front})"
    );
    assert_eq!(hidden_front_rows.len(), 1);
    assert!(hidden_front_rows[0]
        .get::<Option<Uuid>, _>("topic_id")
        .is_none());
    assert!(hidden_front_rows[0]
        .get::<Option<chrono::DateTime<chrono::Utc>>, _>("next_before_at")
        .is_some());

    // Find a cursor just above the 300 visible topics (below the 70 hidden-in-channel topics)
    let visible_ceiling: chrono::DateTime<chrono::Utc> = sqlx::query_scalar(
        "SELECT max(recorded_at) + interval '1 second' FROM mem_item WHERE topic_id = ANY($1)",
    )
    .bind(&visible_ids)
    .fetch_one(&mut *tx)
    .await
    .unwrap();

    // 2) Visible page with limit=20 (430 topics / 4,300 items)
    sqlx::query("SELECT set_config('app.test_vis_calls', '0', true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let t2 = std::time::Instant::now();
    let vis_l20_rows =
        sqlx::query("SELECT topic_id, next_before_at FROM mem_read_topics(NULL, NULL, $1, $2, 20)")
            .bind(visible_ceiling)
            .bind(Uuid::nil())
            .fetch_all(&mut *tx)
            .await
            .expect("visible limit=20");
    let ms_vis_l20 = t2.elapsed().as_millis();
    let calls_vis_l20: i64 =
        sqlx::query_scalar("SELECT current_setting('app.test_vis_calls', true)::bigint")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(vis_l20_rows.len(), 20);
    assert!(
        calls_vis_l20 <= 300,
        "visible limit=20 must stay <= 300 judgments (got {calls_vis_l20})"
    );

    // 3) Visible page with limit=100 (430 topics / 4,300 items) — hits judgment cap 300!
    sqlx::query("SELECT set_config('app.test_vis_calls', '0', true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let t3 = std::time::Instant::now();
    let vis_l100_rows = sqlx::query(
        "SELECT topic_id, next_before_at FROM mem_read_topics(NULL, NULL, $1, $2, 100)",
    )
    .bind(visible_ceiling)
    .bind(Uuid::nil())
    .fetch_all(&mut *tx)
    .await
    .expect("visible limit=100");
    let ms_vis_l100 = t3.elapsed().as_millis();
    let calls_vis_l100: i64 =
        sqlx::query_scalar("SELECT current_setting('app.test_vis_calls', true)::bigint")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert!(
        !vis_l100_rows.is_empty() && vis_l100_rows.len() < 100,
        "limit=100 over 10-item topics must stop at judgment cap before 100 (got {})",
        vis_l100_rows.len()
    );
    assert!(
        vis_l100_rows[0]
            .get::<Option<chrono::DateTime<chrono::Utc>>, _>("next_before_at")
            .is_some(),
        "capped page must emit next_before watermark"
    );
    assert!(
        calls_vis_l100 <= 300,
        "visible limit=100 must stay <= 300 judgments (got {calls_vis_l100})"
    );

    // 4) Double workspace scale (+300 visible topics / +3,000 items -> 730 topics / 7,300 items):
    //    single-request judgment count must remain bounded <= 300 (O(1) in total workspace size).
    let _extra_visible = seed_bulk_topics_on_conn(
        &mut tx,
        ws,
        &pub_channels,
        alice.id,
        None,
        300,
        10,
        -5_000,
        "추가표본",
        false,
    )
    .await;
    sqlx::query("SELECT set_config('app.test_vis_calls', '0', true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let t4 = std::time::Instant::now();
    let doubled_l100_rows =
        sqlx::query("SELECT topic_id FROM mem_read_topics(NULL, NULL, $1, $2, 100)")
            .bind(visible_ceiling)
            .bind(Uuid::nil())
            .fetch_all(&mut *tx)
            .await
            .expect("doubled limit=100");
    let ms_doubled_l100 = t4.elapsed().as_millis();
    let calls_doubled_l100: i64 =
        sqlx::query_scalar("SELECT current_setting('app.test_vis_calls', true)::bigint")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(doubled_l100_rows.len(), vis_l100_rows.len());
    assert!(
        calls_doubled_l100 <= 300,
        "doubled workspace (730 topics / 7,300 items) must stay <= 300 judgments (got {calls_doubled_l100})"
    );

    // 5) Sabotage F: remove scan/judgment caps -> single limit=100 request explodes past 1,000 calls!
    let sab_core = core_def
        .replace(
            "v_topic_scan_cap    integer := 60;",
            "v_topic_scan_cap    integer := 1000000;",
        )
        .replace(
            "v_judgment_cap      integer := 300;",
            "v_judgment_cap      integer := 1000000;",
        );
    assert_ne!(sab_core, core_def, "Sabotage F needles must match core_def");
    sqlx::query(&sab_core)
        .execute(&mut *tx)
        .await
        .expect("apply sabotage F");
    sqlx::query("ALTER FUNCTION public.mem_read_topics_core(uuid, uuid, uuid, uuid, boolean, timestamptz, uuid, integer) VOLATILE")
        .execute(&mut *tx)
        .await
        .expect("volatile sabotage F");
    sqlx::query("SELECT set_config('app.test_vis_calls', '0', true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let t5 = std::time::Instant::now();
    let uncapped_rows =
        sqlx::query("SELECT topic_id FROM mem_read_topics(NULL, NULL, $1, $2, 100)")
            .bind(visible_ceiling)
            .bind(Uuid::nil())
            .fetch_all(&mut *tx)
            .await
            .expect("uncapped limit=100");
    let ms_uncapped = t5.elapsed().as_millis();
    let calls_uncapped: i64 =
        sqlx::query_scalar("SELECT current_setting('app.test_vis_calls', true)::bigint")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(uncapped_rows.len(), 100);
    assert!(
        calls_uncapped > 1_000,
        "RED proof F: removing caps causes judgment calls to explode (got {calls_uncapped})"
    );

    tx.rollback().await.expect("rollback bench tx");

    let mut sorted_http_ms = page_elapsed_ms.clone();
    sorted_http_ms.sort_unstable();
    let median_http_ms = sorted_http_ms[sorted_http_ms.len() / 2];
    let max_http_ms = *sorted_http_ms.last().unwrap_or(&0);
    let total_http_ms: u128 = sorted_http_ms.iter().sum();
    eprintln!(
        "[#6544 bench] sample=430 topics (300 visible + 70 hidden-in-channel + 60 hidden-channel) / 4,300 items | \
         http_pages={} total_http_ms={} median_page_ms={} max_page_ms={} | \
         sql_calls(hidden_front_l100)={} ({}ms) | sql_calls(vis_l20)={} ({}ms) | \
         sql_calls(vis_l100)={} ({}ms, returned={}) | \
         sql_calls(2x_730topics_7300items_l100)={} ({}ms) | \
         sabotage_F_uncapped_calls={} ({}ms)",
        page_topic_counts.len(),
        total_http_ms,
        median_http_ms,
        max_http_ms,
        calls_hidden_front,
        ms_hidden_front,
        calls_vis_l20,
        ms_vis_l20,
        calls_vis_l100,
        ms_vis_l100,
        vis_l100_rows.len(),
        calls_doubled_l100,
        ms_doubled_l100,
        calls_uncapped,
        ms_uncapped
    );
}

// ---------------------------------------------------------------------------
// 11. Worker restricted-run flag derived from `agent_run` row in DB (not caller)
//     with explicit `p_restricted = false` negative controls, positive control,
//     and rollback sabotage RED (#6544 Acceptance 2)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn worker_restricted_flag_derived_from_agent_run_row_not_caller() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = worker_memory_pool().await;

    let ws = seed_workspace(&su).await;
    let alice = seed_human(&su, ws, "member").await;
    let guest = seed_human(&su, ws, "guest").await;
    let agent = seed_agent(&su, ws, alice.id).await;

    let ch_other = seed_channel(&su, ws, "public", None, alice.id).await;
    join_member(&su, ws, ch_other, alice.id, "member", None).await;
    join_member(&su, ws, ch_other, guest.id, "guest", None).await;
    join_member(&su, ws, ch_other, agent, "member", None).await;

    let dm_alice = seed_channel(&su, ws, "dm", None, alice.id).await;
    join_member(&su, ws, dm_alice, alice.id, "member", None).await;
    join_member(&su, ws, dm_alice, agent, "member", None).await;
    let dm_guest = seed_channel(&su, ws, "dm", None, guest.id).await;
    join_member(&su, ws, dm_guest, guest.id, "guest", None).await;
    join_member(&su, ws, dm_guest, agent, "member", None).await;

    let (m_other, _) = seed_message(&su, ws, ch_other, alice.id, "타 채널 결정 근거").await;
    let (m_dm_a, _) = seed_message(&su, ws, dm_alice, alice.id, "앨리스 1:1 근거").await;
    let (m_dm_g, _) = seed_message(&su, ws, dm_guest, guest.id, "게스트 1:1 근거").await;

    let i_other = seed_item(
        &su,
        ws,
        ch_other,
        "channel",
        None,
        "타채널항목",
        &[(m_other, ch_other)],
        1,
    )
    .await;
    let t_other = seed_topic(
        &su,
        ws,
        ch_other,
        None,
        0,
        None,
        "타채널주제",
        Some(i_other),
        &[i_other],
        Some(("타채널요약", &[i_other])),
    )
    .await;

    let i_dm_a = seed_item(
        &su,
        ws,
        dm_alice,
        "personal",
        Some(alice.id),
        "앨리스DM항목",
        &[(m_dm_a, dm_alice)],
        2,
    )
    .await;
    let t_dm_a = seed_topic(
        &su,
        ws,
        dm_alice,
        None,
        0,
        Some(alice.id),
        "앨리스DM주제",
        Some(i_dm_a),
        &[i_dm_a],
        Some(("앨리스DM요약", &[i_dm_a])),
    )
    .await;

    let i_dm_g = seed_item(
        &su,
        ws,
        dm_guest,
        "personal",
        Some(guest.id),
        "게스트DM항목",
        &[(m_dm_g, dm_guest)],
        3,
    )
    .await;
    let t_dm_g = seed_topic(
        &su,
        ws,
        dm_guest,
        None,
        0,
        Some(guest.id),
        "게스트DM주제",
        Some(i_dm_g),
        &[i_dm_g],
        Some(("게스트DM요약", &[i_dm_g])),
    )
    .await;

    // 1) Positive control: unrestricted root direct-human run in alice's true 1:1 DM
    let run_unrestricted = seed_run(&su, ws, agent, dm_alice, Some(m_dm_a)).await;
    let pos_topics = worker_serve_topics(&worker, ws, run_unrestricted, 20).await;
    assert!(
        pos_topics.iter().any(|t| t.topic_id == t_other),
        "positive control: unrestricted root 1:1 DM sees readable ch_other topic"
    );
    assert_eq!(
        worker_serve_evidence(&worker, ws, run_unrestricted, t_other, None, None).await,
        1
    );
    assert!(
        worker_serve_topics_with_raw_flag(&worker, ws, run_unrestricted, 20, false)
            .await
            .contains(&t_other)
    );

    // 2) Negative control A: `agent_run.restricted = true` — passing `false` must NOT widen!
    let run_row_restricted = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run \
         (id, workspace_id, agent_member_id, channel_id, trigger_message_id, restricted) \
         VALUES ($1, $2, $3, $4, $5, true)",
    )
    .bind(run_row_restricted)
    .bind(ws)
    .bind(agent)
    .bind(dm_alice)
    .bind(m_dm_a)
    .execute(&su)
    .await
    .expect("restricted agent_run");
    assert_eq!(
        worker_serve_topics(&worker, ws, run_row_restricted, 20)
            .await
            .iter()
            .map(|t| t.topic_id)
            .collect::<Vec<_>>(),
        vec![t_dm_a]
    );
    assert_eq!(
        worker_serve_topics_with_raw_flag(&worker, ws, run_row_restricted, 20, false).await,
        vec![t_dm_a],
        "negative control A: passing p_restricted=false must NOT widen agent_run.restricted=true"
    );
    assert_eq!(
        worker_serve_evidence_with_raw_flag(
            &worker,
            ws,
            run_row_restricted,
            t_other,
            None,
            None,
            false
        )
        .await,
        0,
        "negative control A evidence: passing p_restricted=false must NOT widen"
    );

    // 3) Negative control B: delegated sub-run (`parent_run_id IS NOT NULL`, `depth = 1`, `restricted = false`)
    //    `mem_serve_requester` climbs to alice, yet DB derives restricted=true -> 0 cross-channel!
    let run_sub = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run \
         (id, workspace_id, agent_member_id, channel_id, trigger_message_id, parent_run_id, depth, restricted) \
         VALUES ($1, $2, $3, $4, NULL, $5, 1, false)",
    )
    .bind(run_sub)
    .bind(ws)
    .bind(agent)
    .bind(dm_alice)
    .bind(run_unrestricted)
    .execute(&su)
    .await
    .expect("sub-run");
    assert_eq!(
        worker_serve_topics_with_raw_flag(&worker, ws, run_sub, 20, false).await,
        vec![t_dm_a],
        "negative control B: sub-run with p_restricted=false must NOT inherit parent's wide scope"
    );
    assert_eq!(
        worker_serve_evidence_with_raw_flag(&worker, ws, run_sub, t_other, None, None, false).await,
        0
    );

    // 3b) #6597 isolated controls: each run has a DIRECT human trigger, `restricted = false`, and exactly ONE
    //     of the remaining conditions (`parent_run_id` only / `depth` only), so removing that single
    //     condition from the derivation turns exactly its own control red.
    let run_parent_only = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run \
         (id, workspace_id, agent_member_id, channel_id, trigger_message_id, parent_run_id, depth, restricted) \
         VALUES ($1, $2, $3, $4, $5, $6, 0, false)",
    )
    .bind(run_parent_only)
    .bind(ws)
    .bind(agent)
    .bind(dm_alice)
    .bind(m_dm_a)
    .bind(run_unrestricted)
    .execute(&su)
    .await
    .expect("parent-only run");
    let run_depth_only = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run \
         (id, workspace_id, agent_member_id, channel_id, trigger_message_id, parent_run_id, depth, restricted) \
         VALUES ($1, $2, $3, $4, $5, NULL, 1, false)",
    )
    .bind(run_depth_only)
    .bind(ws)
    .bind(agent)
    .bind(dm_alice)
    .bind(m_dm_a)
    .execute(&su)
    .await
    .expect("depth-only run");
    for (name, run) in [
        ("parent_run_id only", run_parent_only),
        ("depth only", run_depth_only),
    ] {
        assert_eq!(
            worker_serve_topics_with_raw_flag(&worker, ws, run, 20, false).await,
            vec![t_dm_a],
            "negative control B2 ({name}): a single remaining condition must keep the run restricted"
        );
        assert_eq!(
            worker_serve_evidence_with_raw_flag(&worker, ws, run, t_other, None, None, false).await,
            0,
            "negative control B2 ({name}) evidence"
        );
    }

    // 4) Negative control C: agent-authored chained message trigger (`message.run_id = run_unrestricted`,
    //    `parent_run_id = NULL`, `depth = 0`, `restricted = false`) -> NOT direct human trigger!
    let (m_agent_hop, _) = seed_message(&su, ws, dm_alice, agent, "에이전트 연쇄 메시지").await;
    sqlx::query("UPDATE message SET run_id = $1 WHERE id = $2")
        .bind(run_unrestricted)
        .bind(m_agent_hop)
        .execute(&su)
        .await
        .expect("attach run_id to agent msg");
    let run_agent_hop = seed_run(&su, ws, agent, dm_alice, Some(m_agent_hop)).await;
    assert_eq!(
        worker_serve_topics_with_raw_flag(&worker, ws, run_agent_hop, 20, false).await,
        vec![t_dm_a],
        "negative control C: indirect agent-message hop with p_restricted=false must NOT widen"
    );
    assert_eq!(
        worker_serve_evidence_with_raw_flag(&worker, ws, run_agent_hop, t_other, None, None, false)
            .await,
        0
    );

    // 5) Negative control D: guest 1:1 DM with `restricted = false` and raw `p_restricted = false`
    let run_guest_dm = seed_run(&su, ws, agent, dm_guest, Some(m_dm_g)).await;
    assert_eq!(
        worker_serve_topics_with_raw_flag(&worker, ws, run_guest_dm, 20, false).await,
        vec![t_dm_g],
        "negative control D: guest 1:1 DM with p_restricted=false must NOT widen"
    );
    assert_eq!(
        worker_serve_evidence_with_raw_flag(&worker, ws, run_guest_dm, t_other, None, None, false)
            .await,
        0
    );

    // 6) Sabotage E (rollback tx): dropping DB derivation (`v_db_restricted := false`) lets
    //    `p_restricted = false` leak `t_other` on both `mem_serve_topics` and `mem_serve_topic_evidence`!
    let serve_topics_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_serve_topics(uuid,integer,boolean,boolean)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("serve_topics_def");
    let serve_ev_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_serve_topic_evidence(uuid,uuid,uuid,uuid,boolean,boolean)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("serve_ev_def");

    let needle = "v_db_restricted :=\n    COALESCE(v_run_restricted, true)\n    OR v_parent_run_id IS NOT NULL\n    OR COALESCE(v_depth, 0) > 0\n    OR NOT v_direct_human_trigger;";
    let sab_topics = serve_topics_def.replace(needle, "v_db_restricted := false;");
    let sab_ev = serve_ev_def.replace(needle, "v_db_restricted := false;");
    assert_ne!(
        sab_topics, serve_topics_def,
        "Sabotage E topics needle must match"
    );
    assert_ne!(
        sab_ev, serve_ev_def,
        "Sabotage E evidence needle must match"
    );

    {
        let mut tx = su.begin().await.expect("sabotage E tx");
        sqlx::query(&sab_topics)
            .execute(&mut *tx)
            .await
            .expect("apply sabotage E topics");
        sqlx::query(&sab_ev)
            .execute(&mut *tx)
            .await
            .expect("apply sabotage E evidence");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let leaked_topics: Vec<Uuid> =
            sqlx::query_scalar("SELECT topic_id FROM mem_serve_topics($1, 20, false)")
                .bind(run_row_restricted)
                .fetch_all(&mut *tx)
                .await
                .unwrap();
        assert!(
            leaked_topics.contains(&t_other),
            "RED proof E (topics): dropping DB derivation lets p_restricted=false leak t_other"
        );
        let leaked_ev: Vec<Uuid> = sqlx::query_scalar(
            "SELECT item_id FROM mem_serve_topic_evidence($1, $2, NULL, NULL, false)",
        )
        .bind(run_row_restricted)
        .bind(t_other)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        assert_eq!(
            leaked_ev.len(),
            1,
            "RED proof E (evidence): dropping DB derivation lets p_restricted=false leak evidence"
        );
        tx.rollback().await.unwrap();
    }

    // 7) Sabotage E2/E3 (#6597): remove ONE condition at a time; only its own isolated control may leak.
    for (cond, run, other_run) in [
        (
            "    OR v_parent_run_id IS NOT NULL\n",
            run_parent_only,
            run_depth_only,
        ),
        (
            "    OR COALESCE(v_depth, 0) > 0\n",
            run_depth_only,
            run_parent_only,
        ),
    ] {
        let sab = serve_topics_def.replace(cond, "");
        assert_ne!(
            sab, serve_topics_def,
            "Sabotage E2/E3 needle must match: {cond}"
        );
        let mut tx = su.begin().await.expect("sabotage E2 tx");
        sqlx::query(&sab)
            .execute(&mut *tx)
            .await
            .expect("apply sabotage E2");
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let leaked: Vec<Uuid> =
            sqlx::query_scalar("SELECT topic_id FROM mem_serve_topics($1, 20, false)")
                .bind(run)
                .fetch_all(&mut *tx)
                .await
                .unwrap();
        assert!(
            leaked.contains(&t_other),
            "RED proof E2/E3: dropping {cond:?} must leak through its own isolated control"
        );
        let kept: Vec<Uuid> =
            sqlx::query_scalar("SELECT topic_id FROM mem_serve_topics($1, 20, false)")
                .bind(other_run)
                .fetch_all(&mut *tx)
                .await
                .unwrap();
        assert!(
            !kept.contains(&t_other),
            "the other isolated control must stay restricted while one condition is removed"
        );
        tx.rollback().await.unwrap();
    }
}

// ---------------------------------------------------------------------------
// 12. One huge topic: the first topic of a page is also inside the judgment cap, and
//     paging still delivers every visible topic exactly once (#6597 Acceptance 1)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn single_huge_topic_stays_inside_judgment_cap_and_paging_loses_nothing() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    let ws = seed_workspace(&su).await;
    let alice = seed_human(&su, ws, "member").await;
    let ch = seed_channel(&su, ws, "public", None, alice.id).await;
    join_member(&su, ws, ch, alice.id, "member", None).await;

    let mut seed_conn = su.acquire().await.expect("seed conn");
    // 3,000 open items in ONE topic (newest) + 5 small topics (older).
    let huge = seed_bulk_topics_on_conn(
        &mut seed_conn,
        ws,
        &[ch],
        alice.id,
        None,
        1,
        3_000,
        100_000,
        "거대",
        false,
    )
    .await;
    let small = seed_bulk_topics_on_conn(
        &mut seed_conn,
        ws,
        &[ch],
        alice.id,
        None,
        5,
        4,
        1_000,
        "작은",
        false,
    )
    .await;
    drop(seed_conn);
    let mut expected: Vec<Uuid> = huge.clone();
    expected.extend(small.iter().copied());

    let vis_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_topic_item_visible(uuid,uuid,uuid,boolean,boolean)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("vis_def");
    let core_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_read_topics_core(uuid,uuid,uuid,uuid,boolean,timestamptz,uuid,integer)'::regprocedure)",
    )
    .fetch_one(&su)
    .await
    .expect("core_def");
    let instrumented = vis_def.replacen(
        "BEGIN\n  IF v_ws IS NULL",
        "BEGIN\n  PERFORM pg_catalog.set_config('app.test_vis_calls', (COALESCE(nullif(pg_catalog.current_setting('app.test_vis_calls', true), '')::bigint, 0) + 1)::text, true);\n  IF v_ws IS NULL",
        1,
    );
    assert_ne!(instrumented, vis_def, "instrumentation needle must match");

    // Walk every page inside one rollback tx; return (calls per page, topics in order, first count, ms).
    async fn walk(
        su: &PgPool,
        ws: Uuid,
        viewer: Uuid,
        instrumented: &str,
        sabotaged_core: Option<&str>,
    ) -> (Vec<i64>, Vec<Uuid>, Vec<i32>, u128) {
        let mut tx = su.begin().await.expect("walk tx");
        sqlx::query(instrumented)
            .execute(&mut *tx)
            .await
            .expect("instrument");
        if let Some(core) = sabotaged_core {
            sqlx::query(core)
                .execute(&mut *tx)
                .await
                .expect("sabotage core");
        }
        for alter in [
            "ALTER FUNCTION public.mem_topic_item_visible(uuid, uuid, uuid, boolean, boolean) VOLATILE",
            "ALTER FUNCTION public.mem_read_topics_core(uuid, uuid, uuid, uuid, boolean, timestamptz, uuid, integer) VOLATILE",
            "ALTER FUNCTION public.mem_read_topics(uuid, uuid, timestamptz, uuid, integer) VOLATILE",
        ] {
            sqlx::query(alter).execute(&mut *tx).await.expect("volatile");
        }
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT set_config('app.member_id', $1, true)")
            .bind(viewer.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let (mut calls, mut topics, mut counts) = (Vec::new(), Vec::new(), Vec::new());
        let (mut at, mut id): (Option<chrono::DateTime<chrono::Utc>>, Option<Uuid>) = (None, None);
        let started = std::time::Instant::now();
        for _ in 0..40 {
            sqlx::query("SELECT set_config('app.test_vis_calls', '0', true)")
                .execute(&mut *tx)
                .await
                .unwrap();
            let rows = sqlx::query(
                "SELECT topic_id, item_count, next_before_at, next_before_id \
                   FROM mem_read_topics(NULL, NULL, $1, $2, 20)",
            )
            .bind(at)
            .bind(id)
            .fetch_all(&mut *tx)
            .await
            .expect("page");
            calls.push(
                sqlx::query_scalar("SELECT current_setting('app.test_vis_calls', true)::bigint")
                    .fetch_one(&mut *tx)
                    .await
                    .unwrap(),
            );
            let mut next: (Option<chrono::DateTime<chrono::Utc>>, Option<Uuid>) = (None, None);
            for r in &rows {
                if let Some(t) = r.get::<Option<Uuid>, _>("topic_id") {
                    topics.push(t);
                    counts.push(r.get::<i32, _>("item_count"));
                }
                next = (r.get("next_before_at"), r.get("next_before_id"));
            }
            if next.0.is_none() {
                break;
            }
            (at, id) = next;
        }
        let ms = started.elapsed().as_millis();
        tx.rollback().await.unwrap();
        (calls, topics, counts, ms)
    }

    let (calls, topics, counts, ms) = walk(&su, ws, alice.id, &instrumented, None).await;
    assert!(
        calls.iter().all(|&c| c <= 300),
        "every page must stay inside the 300-judgment cap even when one topic holds 3,000 items: {calls:?}"
    );
    let mut sorted = topics.clone();
    sorted.sort();
    let mut want = expected.clone();
    want.sort();
    assert_eq!(
        sorted, want,
        "paging to the end yields every visible topic exactly once"
    );
    assert_eq!(
        topics[0], huge[0],
        "the huge topic is the newest and comes first"
    );
    assert!(
        (250..=300).contains(&counts[0]),
        "a topic beyond the cap reports only the visible items confirmed inside the cap (a lower bound): {}",
        counts[0]
    );
    assert!(
        counts[1..].iter().all(|&c| c == 4),
        "small topics keep their exact counts"
    );

    // Sabotage G (rollback): remove the count-loop exit -> the first page judges all 3,000 items.
    let needle = "IF v_judgments >= v_judgment_cap THEN\n        EXIT;\n      END IF;\n      v_judgments := v_judgments + 1;";
    assert!(
        core_def.contains(needle),
        "Sabotage G needle must match core_def"
    );
    let sab_core = core_def.replace(needle, "v_judgments := v_judgments + 1;");
    let (calls_unc, _, _, ms_unc) = walk(&su, ws, alice.id, &instrumented, Some(&sab_core)).await;
    assert!(
        calls_unc[0] > 2_000,
        "RED proof G: without the count exit the first page judges the whole topic (got {})",
        calls_unc[0]
    );
    eprintln!(
        "[#6597 bench] huge=3000 items + 5x4 small | capped pages={} calls={:?} total_ms={} | \
         sabotage_G_uncapped first_page_calls={} total_ms={}",
        calls.len(),
        calls,
        ms,
        calls_unc[0],
        ms_unc
    );
}

// ---------------------------------------------------------------------------
// 13. Runtime roles cannot move the restriction columns of an existing run (#6597 Acceptance 4)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn runtime_role_cannot_loosen_agent_run_restriction_columns() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    // momo_worker is BYPASSRLS and is the real caller of the memory readers / agent runtime: RLS cannot
    // be what stops it, only the trigger can.
    let worker = raw_worker_pool().await;

    let ws = seed_workspace(&su).await;
    let other_ws = seed_workspace(&su).await;
    let alice = seed_human(&su, ws, "member").await;
    let agent = seed_agent(&su, ws, alice.id).await;
    let dm = seed_channel(&su, ws, "dm", None, alice.id).await;
    join_member(&su, ws, dm, alice.id, "member", None).await;
    join_member(&su, ws, dm, agent, "member", None).await;
    let (m1, _) = seed_message(&su, ws, dm, alice.id, "직접 호출").await;
    let parent = seed_run(&su, ws, agent, dm, Some(m1)).await;
    let other_dm = seed_channel(&su, ws, "dm", None, alice.id).await;
    let other_agent = seed_agent(&su, ws, alice.id).await;
    let run = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run \
         (id, workspace_id, agent_member_id, channel_id, trigger_message_id, parent_run_id, depth, restricted) \
         VALUES ($1, $2, $3, $4, $5, $6, 1, true)",
    )
    .bind(run)
    .bind(ws)
    .bind(agent)
    .bind(dm)
    .bind(m1)
    .bind(parent)
    .execute(&su)
    .await
    .expect("restricted child run");

    async fn app_update(
        app: &PgPool,
        ws: Uuid,
        sql: &str,
        run: Uuid,
        extra: Option<Uuid>,
    ) -> Result<u64, sqlx::Error> {
        let mut tx = app.begin().await?;
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await?;
        let mut q = sqlx::query(sql).bind(run);
        if let Some(x) = extra {
            q = q.bind(x);
        }
        let r = q.execute(&mut *tx).await;
        match r {
            Ok(done) => {
                tx.commit().await?;
                Ok(done.rows_affected())
            }
            Err(e) => {
                tx.rollback().await?;
                Err(e)
            }
        }
    }

    // Negative controls: every loosening of a restriction column is refused for the runtime role.
    for sql in [
        "UPDATE agent_run SET restricted = false WHERE id = $1",
        "UPDATE agent_run SET parent_run_id = NULL WHERE id = $1",
        "UPDATE agent_run SET depth = 0 WHERE id = $1",
        "UPDATE agent_run SET trigger_message_id = NULL WHERE id = $1",
        "UPDATE agent_run SET channel_id = $2 WHERE id = $1",
        "UPDATE agent_run SET agent_member_id = $2 WHERE id = $1",
        "UPDATE agent_run SET workspace_id = $2 WHERE id = $1",
    ] {
        let extra = if sql.contains("channel_id") {
            Some(other_dm)
        } else if sql.contains("agent_member_id") {
            Some(other_agent)
        } else if sql.contains("workspace_id") {
            Some(other_ws)
        } else {
            None
        };
        for (pool, who) in [(&app, "momo_app"), (&worker, "momo_worker")] {
            let err = app_update(pool, ws, sql, run, extra).await.expect_err(sql);
            let db = err.as_database_error().expect("database error");
            assert_eq!(
                db.code().map(|c| c.to_string()).as_deref(),
                Some("42501"),
                "{who}: {sql} must be refused with 42501, got {err}"
            );
            // 42501 is also what an RLS WITH CHECK failure raises (workspace_id move): the trigger's own
            // message tells the two apart, so a missing trigger cannot hide behind RLS.
            assert!(
                db.message().contains("restriction columns are fixed"),
                "{who}: {sql} must be refused by the guard trigger itself, got {err}"
            );
        }
    }

    // Positive control: the runtime role still updates an ordinary column of the same row.
    let n = app_update(
        &app,
        ws,
        "UPDATE agent_run SET step_count = step_count WHERE id = $1",
        run,
        None,
    )
    .await
    .expect("ordinary column update must stay allowed");
    assert_eq!(n, 1, "positive control: ordinary update touches the row");
    let nw = app_update(
        &worker,
        ws,
        "UPDATE agent_run SET step_count = step_count WHERE id = $1",
        run,
        None,
    )
    .await
    .expect("momo_worker ordinary column update must stay allowed");
    assert_eq!(
        nw, 1,
        "positive control: worker ordinary update touches the row"
    );

    // Positive control: the owner path (superuser) keeps its ability to change the columns.
    sqlx::query("UPDATE agent_run SET restricted = false WHERE id = $1")
        .bind(run)
        .execute(&su)
        .await
        .expect("owner path stays open");

    // Sabotage H (rollback): without the trigger the runtime role can loosen the flag.
    sqlx::query("UPDATE agent_run SET restricted = true WHERE id = $1")
        .bind(run)
        .execute(&su)
        .await
        .unwrap();
    let mut tx = su.begin().await.unwrap();
    // Before dropping: same superuser connection + SET LOCAL ROLE momo_app (session_user stays
    // the superuser) must already be refused by the trigger (allowlist on current_user too).
    sqlx::query("SAVEPOINT before_drop")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE momo_app")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let pre = sqlx::query("UPDATE agent_run SET restricted = false WHERE id = $1")
        .bind(run)
        .execute(&mut *tx)
        .await
        .expect_err("with the trigger, SET ROLE momo_app on a superuser session must be refused");
    assert_eq!(
        pre.as_database_error()
            .and_then(|d| d.code().map(|c| c.to_string()))
            .as_deref(),
        Some("42501"),
        "SET ROLE path must be refused with 42501, got {pre}"
    );
    sqlx::query("ROLLBACK TO SAVEPOINT before_drop")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("RESET ROLE").execute(&mut *tx).await.unwrap();
    sqlx::query("DROP TRIGGER agent_run_restricted_guard_trg ON agent_run")
        .execute(&mut *tx)
        .await
        .expect("drop trigger in rollback tx");
    sqlx::query("SET LOCAL ROLE momo_app")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let loosened = sqlx::query("UPDATE agent_run SET restricted = false WHERE id = $1")
        .bind(run)
        .execute(&mut *tx)
        .await
        .expect("RED proof H: without the trigger the update goes through")
        .rows_affected();
    assert_eq!(loosened, 1);
    tx.rollback().await.unwrap();
}

// ---------------------------------------------------------------------------
// 14. Visible topics never drop at the count cap; itemCount is the confirmed visible count only
//     (#6597 review r1 High-1 a/b)
// ---------------------------------------------------------------------------

/// One topic whose items are either visible to the member (evidence in a public message) or
/// hidden (extra evidence in a private channel the member is not in). Visible items start at
/// `visible_base` seconds, hidden at `hidden_base` seconds (so the caller decides which are newest).
#[allow(clippy::too_many_arguments)]
async fn seed_mixed_topic(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    pub_msg: Uuid,
    priv_ev: (Uuid, Uuid),
    visible: usize,
    visible_base: i64,
    hidden: usize,
    hidden_base: i64,
    label: &str,
) -> Uuid {
    assert!(visible >= 1);
    let mut ids = Vec::new();
    let mut offs = Vec::new();
    let mut hid = Vec::new();
    for i in 0..visible {
        ids.push(Uuid::new_v4());
        offs.push((visible_base + i as i64) as f64);
        hid.push(false);
    }
    for i in 0..hidden {
        ids.push(Uuid::new_v4());
        offs.push((hidden_base + i as i64) as f64);
        hid.push(true);
    }
    let hashes: Vec<String> = ids
        .iter()
        .map(|i| format!("h6597-{}", i.simple()))
        .collect();
    let scs: Vec<i32> = hid.iter().map(|h| if *h { 2 } else { 1 }).collect();
    sqlx::query(
        "INSERT INTO mem_item \
         (id, workspace_id, space_kind, channel_id, owner_member_id, kind, origin, body, \
          valid_from, recorded_at, content_hash, extractor_version, source_count) \
         SELECT u.id, $1, 'channel', $2, NULL, 'decision', 'extracted', 'body', now(), \
                now() + make_interval(secs => u.off), u.h, 'items-v1', u.sc \
           FROM unnest($3::uuid[], $4::double precision[], $5::text[], $6::integer[]) \
                AS u(id, off, h, sc)",
    )
    .bind(ws)
    .bind(ch)
    .bind(&ids)
    .bind(&offs)
    .bind(&hashes)
    .bind(&scs)
    .execute(su)
    .await
    .expect("mixed mem_item");
    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) \
         SELECT $1, i, $2, $3 FROM unnest($4::uuid[]) AS i",
    )
    .bind(ws)
    .bind(pub_msg)
    .bind(ch)
    .bind(&ids)
    .execute(su)
    .await
    .expect("mixed public evidence");
    let hidden_ids: Vec<Uuid> = ids
        .iter()
        .zip(hid.iter())
        .filter(|(_, h)| **h)
        .map(|(i, _)| *i)
        .collect();
    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) \
         SELECT $1, i, $2, $3 FROM unnest($4::uuid[]) AS i",
    )
    .bind(ws)
    .bind(priv_ev.0)
    .bind(priv_ev.1)
    .bind(&hidden_ids)
    .execute(su)
    .await
    .expect("mixed private evidence");
    let creator = ids[0];
    let topic = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_topic \
         (id, workspace_id, channel_id, parent_id, depth, owner_member_id, label, label_key, created_by_item_id) \
         VALUES ($1, $2, $3, NULL, 0, NULL, $4, $5, $6)",
    )
    .bind(topic)
    .bind(ws)
    .bind(ch)
    .bind(label)
    .bind(format!("{label}-{}", &topic.simple().to_string()[..6]))
    .bind(creator)
    .execute(su)
    .await
    .expect("mixed mem_topic");
    sqlx::query("UPDATE mem_item SET topic_id = $1 WHERE id = ANY($2)")
        .bind(topic)
        .bind(&ids)
        .execute(su)
        .await
        .expect("assign mixed items");
    topic
}

/// Reader walk: every page of `mem_read_topics` plus a single-topic read per requested id.
async fn list_walk_and_single(
    su: &PgPool,
    ws: Uuid,
    viewer: Uuid,
    singles: &[Uuid],
) -> (Vec<(Uuid, i32)>, Vec<Option<i32>>) {
    let mut tx = su.begin().await.expect("walk tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.member_id', $1, true)")
        .bind(viewer.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let mut rows_out = Vec::new();
    let (mut at, mut id): (Option<chrono::DateTime<chrono::Utc>>, Option<Uuid>) = (None, None);
    for _ in 0..60 {
        let rows = sqlx::query(
            "SELECT topic_id, item_count, next_before_at, next_before_id \
               FROM mem_read_topics(NULL, NULL, $1, $2, 20)",
        )
        .bind(at)
        .bind(id)
        .fetch_all(&mut *tx)
        .await
        .expect("page");
        let mut next: (Option<chrono::DateTime<chrono::Utc>>, Option<Uuid>) = (None, None);
        for r in &rows {
            if let Some(t) = r.get::<Option<Uuid>, _>("topic_id") {
                rows_out.push((t, r.get::<i32, _>("item_count")));
            }
            next = (r.get("next_before_at"), r.get("next_before_id"));
        }
        if next.0.is_none() {
            break;
        }
        (at, id) = next;
    }
    let mut single_out = Vec::new();
    for topic in singles {
        let rows = sqlx::query("SELECT item_count FROM mem_read_topics(NULL, $1, NULL, NULL, 20)")
            .bind(topic)
            .fetch_all(&mut *tx)
            .await
            .expect("single");
        single_out.push(rows.first().map(|r| r.get::<i32, _>("item_count")));
    }
    tx.rollback().await.unwrap();
    (rows_out, single_out)
}

/// #6597 r2: judgment count per page (limit 1) of a list walk, measured by instrumenting
/// mem_topic_item_visible inside a rolled-back tx. Returns (calls per page, topics per page).
async fn instrument_vis_in(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>) {
    let vis_def: String = sqlx::query_scalar(
        "SELECT pg_get_functiondef('public.mem_topic_item_visible(uuid,uuid,uuid,boolean,boolean)'::regprocedure)",
    )
    .fetch_one(&mut **tx)
    .await
    .expect("vis_def");
    let instrumented = vis_def.replacen(
        "BEGIN\n  IF v_ws IS NULL",
        "BEGIN\n  PERFORM pg_catalog.set_config('app.test_vis_calls', (COALESCE(nullif(pg_catalog.current_setting('app.test_vis_calls', true), '')::bigint, 0) + 1)::text, true);\n  IF v_ws IS NULL",
        1,
    );
    assert_ne!(instrumented, vis_def, "instrumentation needle must match");
    sqlx::query(&instrumented)
        .execute(&mut **tx)
        .await
        .expect("instrument");
}

async fn set_reader(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, ws: Uuid, viewer: Uuid) {
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut **tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.member_id', $1, true)")
        .bind(viewer.to_string())
        .execute(&mut **tx)
        .await
        .unwrap();
}

async fn vis_calls(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>) -> i64 {
    sqlx::query_scalar("SELECT current_setting('app.test_vis_calls', true)::bigint")
        .fetch_one(&mut **tx)
        .await
        .expect("calls")
}

async fn list_page_calls(su: &PgPool, ws: Uuid, viewer: Uuid, limit: i32) -> (Vec<i64>, Vec<Uuid>) {
    let mut tx = su.begin().await.expect("walk tx");
    instrument_vis_in(&mut tx).await;
    set_reader(&mut tx, ws, viewer).await;
    let (mut calls, mut topics) = (Vec::new(), Vec::new());
    let (mut at, mut id): (Option<chrono::DateTime<chrono::Utc>>, Option<Uuid>) = (None, None);
    for _ in 0..40 {
        sqlx::query("SELECT set_config('app.test_vis_calls', '0', true)")
            .execute(&mut *tx)
            .await
            .unwrap();
        let rows = sqlx::query(
            "SELECT topic_id, next_before_at, next_before_id FROM mem_read_topics(NULL, NULL, $1, $2, $3)",
        )
        .bind(at)
        .bind(id)
        .bind(limit)
        .fetch_all(&mut *tx)
        .await
        .expect("page");
        calls.push(vis_calls(&mut tx).await);
        let mut next: (Option<chrono::DateTime<chrono::Utc>>, Option<Uuid>) = (None, None);
        for r in &rows {
            if let Some(t) = r.get::<Option<Uuid>, _>("topic_id") {
                topics.push(t);
            }
            next = (r.get("next_before_at"), r.get("next_before_id"));
        }
        if next.0.is_none() {
            break;
        }
        (at, id) = next;
    }
    tx.rollback().await.unwrap();
    (calls, topics)
}

/// Single-topic read: (item_count if found, judgment calls).
async fn single_read_calls(su: &PgPool, ws: Uuid, viewer: Uuid, topic: Uuid) -> (Option<i32>, i64) {
    let mut tx = su.begin().await.expect("single tx");
    instrument_vis_in(&mut tx).await;
    set_reader(&mut tx, ws, viewer).await;
    sqlx::query("SELECT set_config('app.test_vis_calls', '0', true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let rows = sqlx::query("SELECT item_count FROM mem_read_topics(NULL, $1, NULL, NULL, 20)")
        .bind(topic)
        .fetch_all(&mut *tx)
        .await
        .expect("single");
    let calls = vis_calls(&mut tx).await;
    tx.rollback().await.unwrap();
    (rows.first().map(|r| r.get::<i32, _>("item_count")), calls)
}

async fn mixed_world(su: &PgPool) -> (Uuid, Uuid, Uuid, Uuid, (Uuid, Uuid)) {
    let ws = seed_workspace(su).await;
    let alice = seed_human(su, ws, "member").await;
    let bob = seed_human(su, ws, "member").await;
    let ch = seed_channel(su, ws, "public", None, alice.id).await;
    join_member(su, ws, ch, alice.id, "member", None).await;
    join_member(su, ws, ch, bob.id, "member", None).await;
    let ch_priv = seed_channel(su, ws, "private", None, bob.id).await;
    join_member(su, ws, ch_priv, bob.id, "member", None).await;
    let (m_pub, _) = seed_message(su, ws, ch, alice.id, "공개 원문").await;
    let (m_priv, _) = seed_message(su, ws, ch_priv, bob.id, "비공개 원문").await;
    (ws, alice.id, ch, m_pub, (m_priv, ch_priv))
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn visible_topic_never_drops_and_item_count_is_confirmed_visible_only() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    // (a) newest 295 hidden + older 5 visible: the visible topic must show up in the list
    //     (every page) and on the single read; its count is the visible items only.
    let (ws, alice, ch, m_pub, priv_ev) = mixed_world(&su).await;
    let ta = seed_mixed_topic(&su, ws, ch, m_pub, priv_ev, 5, 0, 295, 100, "숨김앞").await;
    let (list, single) = list_walk_and_single(&su, ws, alice, &[ta]).await;
    let hit: Vec<i32> = list
        .iter()
        .filter(|(t, _)| *t == ta)
        .map(|(_, c)| *c)
        .collect();
    assert!(
        !hit.is_empty(),
        "(a) the visible topic must not vanish from the list: {list:?}"
    );
    assert!(
        hit.iter().all(|c| (1..=5).contains(c)),
        "(a) count never exceeds the 5 visible items: {hit:?}"
    );
    assert!(
        matches!(single[0], Some(c) if (1..=5).contains(&c)),
        "(a) the single read must find the visible topic: {single:?}"
    );

    // (b1) 1 visible (newest) + 300 hidden: count is 1, never the cap constant.
    let (ws, alice, ch, m_pub, priv_ev) = mixed_world(&su).await;
    let tb = seed_mixed_topic(&su, ws, ch, m_pub, priv_ev, 1, 1_000, 300, 0, "숨김뒤").await;
    let (list, single) = list_walk_and_single(&su, ws, alice, &[tb]).await;
    let hit: Vec<i32> = list
        .iter()
        .filter(|(t, _)| *t == tb)
        .map(|(_, c)| *c)
        .collect();
    assert_eq!(hit, vec![1], "(b1) list count is the visible 1: {list:?}");
    assert_eq!(single, vec![Some(1)], "(b1) single count is the visible 1");

    // (b2) a front topic spends ~290 judgments on hidden items, then a small topic with 15
    //      visible items: its count is 15, never the cap constant (no trace of the front hidden items).
    let (ws, alice, ch, m_pub, priv_ev) = mixed_world(&su).await;
    let _tf = seed_mixed_topic(&su, ws, ch, m_pub, priv_ev, 1, -1_000, 290, 1, "앞주제").await;
    let ts = seed_mixed_topic(&su, ws, ch, m_pub, priv_ev, 15, -100, 0, 0, "작은").await;
    let (list, single) = list_walk_and_single(&su, ws, alice, &[ts]).await;
    let hit: Vec<i32> = list
        .iter()
        .filter(|(t, _)| *t == ts)
        .map(|(_, c)| *c)
        .collect();
    assert_eq!(hit, vec![15], "(b2) list count is the visible 15: {list:?}");
    assert_eq!(
        single,
        vec![Some(15)],
        "(b2) single count is the visible 15"
    );

    // (a2) #6597 r2: the first topic of a page cannot be deferred, so its "was it shown earlier?" scan
    //      stops just before the cap. 400 hidden newest + 6 visible older + a small older topic, limit 1:
    //      page 2 resumes inside the hidden run, so its earlier-exposure scan sees ~300 hidden items; every page must
    //      stay inside 300 judgments (removing the first-topic reserve overshoots there).
    let (ws, alice, ch, m_pub, priv_ev) = mixed_world(&su).await;
    let tx_topic = seed_mixed_topic(&su, ws, ch, m_pub, priv_ev, 6, 0, 400, 100, "쪽경계").await;
    let _ty = seed_mixed_topic(&su, ws, ch, m_pub, priv_ev, 2, -100, 0, 0, "뒤주제").await;
    let (calls, topics) = list_page_calls(&su, ws, alice, 1).await;
    eprintln!("[#6597 r2] (a2) per-page judgments {calls:?}");
    assert!(
        calls.len() >= 2,
        "(a2) the sample must reach a second page to exercise the earlier-exposure scan: {calls:?}"
    );
    assert!(
        calls.iter().all(|&c| c <= 300),
        "(a2) every page must stay <= 300 judgments: {calls:?}"
    );
    assert!(
        topics.contains(&tx_topic),
        "(a2) the visible topic must still show up: {topics:?}"
    );
}

// ---------------------------------------------------------------------------
// 15. Single-topic read has its own judgment bound (#6597 review r2 Medium)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn single_topic_read_stops_at_1500_judgments_and_hides_nothing() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    // 1,600 hidden newest + 5 visible older: the read stops inside 1,500 judgments and, with no
    // visible item confirmed yet, answers exactly like "not found" (nothing about hidden items shows).
    let (ws, alice, ch, m_pub, priv_ev) = mixed_world(&su).await;
    let big = seed_mixed_topic(&su, ws, ch, m_pub, priv_ev, 5, 0, 1_600, 100, "숨김천육백").await;
    let (found, calls) = single_read_calls(&su, ws, alice, big).await;
    assert!(
        calls <= 1_500,
        "single read must stay <= 1,500 judgments (got {calls})"
    );
    assert!(
        calls >= 1_000,
        "sample must really spend the budget (got {calls}); otherwise the bound proves nothing"
    );
    assert_eq!(
        found, None,
        "no confirmed visible item -> same as not found"
    );

    // 400 hidden newest + 5 visible older: well inside the bound, found as before.
    let (ws, alice, ch, m_pub, priv_ev) = mixed_world(&su).await;
    let mid = seed_mixed_topic(&su, ws, ch, m_pub, priv_ev, 5, 0, 400, 100, "숨김사백").await;
    let (found, calls) = single_read_calls(&su, ws, alice, mid).await;
    assert!(calls <= 1_500, "got {calls}");
    assert!(
        matches!(found, Some(c) if (1..=5).contains(&c)),
        "400 hidden + 5 visible must still be found with a confirmed-visible count: {found:?}"
    );
}
