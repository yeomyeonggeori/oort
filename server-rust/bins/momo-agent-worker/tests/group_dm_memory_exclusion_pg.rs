//! #6364 (라13) / ADR-0221 D1 · ADR-0196 증보 불변식 2 — 그룹 출신 DM의 기억 수집·답 사용 제외 판정.
//!
//! 실제 격리 PostgreSQL(`pgvector/pgvector:pg18`)에서 아래 네 자료와 세부 변형을 결정값과 대조한다.
//!
//! * ⓐ 그룹으로 시작해 지금도 3명 이상 (`group:` 접두사 · `admitted:` 접두사)
//! * ⓑ 그룹으로 시작해 둘만 남음 (사람 1 + 활성 에이전트 1; `group:`·`admitted:` + `left_at`·행 삭제 제거,
//!   미접두사 3인 중 1명 퇴장 포함)
//! * ⓒ 처음부터 둘인 개인 DM (양성 대조: 사람↔에이전트 1:1 / 제외 대조: 사람↔사람 1:1)
//! * ⓓ 대조용 공개 채널 (양성 대조: 수집 허용, 답 사용은 자기 채널 기억만)
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test group_dm_memory_exclusion_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `group_origin_dm_collection_is_zero_while_personal_agent_dm_and_public_collect` | `mem_channel_eligible`에서 `dm_key` 접두사(`group:`·`admitted:`) 또는 누적 멤버십 수(`= 2`) 조건을 빼면 ⓑ(둘만 남은 그룹 DM)가 수집되어 RED |
//! | `group_origin_dm_db_write_functions_refuse_directly_even_without_worker_gate` | `mem_channel_eligible`의 그룹 판정 또는 쓰기·제안·정리·주제 함수의 `mem_channel_eligible` 호출을 빼면 ⓐ·ⓑ에서 55000 거절 대신 통과해 RED |
//! | `group_origin_dm_serving_is_zero_in_both_directions_while_personal_dm_and_public_serve` | `mem_digest_audience_ok`·`mem_item_audience_ok`·`mem_serve_candidates`·`mem_serve_gate`의 그룹 DM 답 자리·원천 차단 조건을 빼면 ⓐ·ⓑ 답 자리 유출 또는 ⓒ(1:1 DM)로의 그룹 원천 유출로 RED |

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use momo_agent::memory as mem;
use momo_agent::memory_items::{self as mem_items, ItemOutcome, NewItem};
use momo_agent::memory_suggest as mem_suggest;
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, MockChatProvider, ProviderEndpoint,
    ProviderError,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::memory as api;
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{
    redacted_endpoint_label, seal_bearer, upsert_default_ai, upsert_link, DefaultAiRole,
};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
    test_lock,
};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

const MASTER_KEY: &str = "conformance-6364-master";
const HEAD_URL: &str = "https://team-gw.example/v1";
const HEAD_BEARER: &str = "sk-head-6364-a1b2c3";
const SUMMARY_MODEL: &str = "sum-model";
const EMBED_MODEL: &str = "test-embed-e5";
const SEARCH_KEY: &str = "배포창구기준";

// --- harness -------------------------------------------------------------------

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
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND method = ANY($1) AND status IN ('pending', 'processing')",
    )
    .bind(momo_outbox::WORKER_JOB_METHODS.map(str::to_string).to_vec())
    .execute(su)
    .await
    .expect("sweep residual worker agent_jobs");
}

async fn configure_summary_row(su: &PgPool, owner: Uuid) {
    let mut conn = su.acquire().await.expect("su conn");
    let head = seal_bearer(HEAD_BEARER, MASTER_KEY).expect("seal bearer");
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

fn summary_config() -> WorkerConfig {
    let mut config = WorkerConfig::for_target(database_url());
    config.provider_link_master_key = Some(MASTER_KEY.to_string());
    config.utc_offset_minutes = 0;
    config.memory.window_min_messages = 3;
    config.memory.window_idle_min_messages = 1_000;
    config.memory.thread_min_replies = 3;
    config.memory.thread_idle_min_replies = 1_000;
    config.memory.regen_min_interval_seconds = 0;
    config
}

fn serving_config() -> WorkerConfig {
    let mut config =
        WorkerConfig::for_target(database_url()).with_env_bearer("sk-conformance-6364-team");
    config.claim_batch_size = 10;
    config.utc_offset_minutes = 0;
    config
}

/// Deterministic mock model for `summary_sweep`: records every prompt and returns structured
/// `{summary, items[]}` JSON citing `[1, 2]` so both L1 digests and L2 items are exercised.
struct StructuredRecorder {
    prompts: Mutex<Vec<String>>,
}

impl StructuredRecorder {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            prompts: Mutex::new(Vec::new()),
        })
    }

    fn prompts(&self) -> Vec<String> {
        self.prompts.lock().expect("prompts lock").clone()
    }
}

#[async_trait]
impl ChatProvider for StructuredRecorder {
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
            let mut prompts = self.prompts.lock().expect("prompts lock");
            prompts.push(user);
            prompts.len()
        };
        let text = json!({
            "summary": format!("- 창 요약 #{n}: {SEARCH_KEY} 정리"),
            "items": [{
                "kind": "fact",
                "text": format!("{SEARCH_KEY} 추출 항목 #{n}"),
                "evidence": [1, 2],
                "confidence": 0.9
            }]
        })
        .to_string();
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

// --- fixtures ------------------------------------------------------------------

struct MatrixFx {
    ws: Uuid,
    member_a: Uuid,
    member_b: Uuid,
    agent: Uuid,
    /// ⓐ 그룹으로 시작해 지금도 3명 (`group:<id>`, member_a + member_b + agent).
    group_prefix_3: Uuid,
    /// ⓐ 에이전트 합류 그룹 3명 (`admitted:<id>`, member_a + member_b + agent).
    admitted_prefix_3: Uuid,
    /// ⓑ `group:<id>`에서 member_b 퇴장(`left_at IS NOT NULL`) → 활성 2명(member_a + agent).
    group_shrunk_left: Uuid,
    /// ⓑ `group:<id>`에서 member_b 제거(`DELETE FROM membership`) → 활성·누적 모두 2명.
    group_shrunk_removed: Uuid,
    /// ⓑ `admitted:<id>`에서 member_b 퇴장(`left_at IS NOT NULL`) → 활성 2명(member_a + agent).
    admitted_shrunk_left: Uuid,
    /// ⓑ `admitted:<id>`에서 member_b 제거(`DELETE FROM membership`) → 활성·누적 모두 2명.
    admitted_shrunk_removed: Uuid,
    /// ⓑ 접두사 없는 3인 DM에서 member_b 퇴장(`left_at IS NOT NULL`) → 활성 2명, 누적 3행.
    unprefixed_shrunk_left: Uuid,
    /// ⓒ 처음부터 둘인 개인 DM (양성 대조: member_a + agent, 일반 해시 dm_key).
    personal_agent_dm: Uuid,
    /// ⓒ 처음부터 둘인 사람끼리 개인 DM (제외: member_a + member_b).
    personal_human_dm: Uuid,
    /// ⓓ 대조용 공개 채널 (member_a + member_b + agent).
    public_ch: Uuid,
}

impl MatrixFx {
    fn group_origin_channels(&self) -> [(&'static str, Uuid); 7] {
        [
            ("a_group_prefix_3", self.group_prefix_3),
            ("a_admitted_prefix_3", self.admitted_prefix_3),
            ("b_group_shrunk_left", self.group_shrunk_left),
            ("b_group_shrunk_removed", self.group_shrunk_removed),
            ("b_admitted_shrunk_left", self.admitted_shrunk_left),
            ("b_admitted_shrunk_removed", self.admitted_shrunk_removed),
            ("b_unprefixed_shrunk_left", self.unprefixed_shrunk_left),
        ]
    }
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
    .bind(format!("m-{}", &id.simple().to_string()[..12]))
    .execute(su)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("workspace_membership");
    id
}

async fn new_channel(
    su: &PgPool,
    ws: Uuid,
    kind: &str,
    dm_key_prefix: Option<&str>,
    members: &[Uuid],
) -> Uuid {
    let id = Uuid::new_v4();
    let dm_key = (kind == "dm").then(|| match dm_key_prefix {
        Some(prefix) => format!("{prefix}{id}"),
        // Plain hex key (sha256 shape, no group:/admitted: prefix).
        None => format!("{}{}", id.simple(), id.simple()),
    });
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key) \
         VALUES ($1, $2, $3::channel_kind, $4, $5)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind((kind != "dm").then(|| format!("c6364-{}", &id.simple().to_string()[..8])))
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
    for member in members {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, joined_at) \
             VALUES ($1, $2, $3, now() - interval '10 seconds')",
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

async fn mark_left(su: &PgPool, ws: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "UPDATE membership SET left_at = now() - interval '5 seconds' \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("mark left");
}

async fn remove_membership(su: &PgPool, ws: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "DELETE FROM membership \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("delete membership");
}

async fn seed_matrix(su: &PgPool) -> MatrixFx {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("ws6364-{}", &ws.simple().to_string()[..12]))
        .execute(su)
        .await
        .expect("workspace");
    let member_a = new_member(su, ws, "human", "회원A").await;
    let member_b = new_member(su, ws, "human", "회원B").await;
    let agent = new_member(su, ws, "agent", "보조봇").await;
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50)",
    )
    .bind(agent)
    .bind(ws)
    .execute(su)
    .await
    .expect("agent row");
    // #7353: team memory rides only for an agent a workspace admin allowed (ADR-0196 증보 불변식 4).
    momo_test_support::grant_agent_team_memory(su, ws, agent).await;

    let group_prefix_3 =
        new_channel(su, ws, "dm", Some("group:"), &[member_a, member_b, agent]).await;
    let admitted_prefix_3 = new_channel(
        su,
        ws,
        "dm",
        Some("admitted:"),
        &[member_a, member_b, agent],
    )
    .await;

    let group_shrunk_left =
        new_channel(su, ws, "dm", Some("group:"), &[member_a, member_b, agent]).await;
    mark_left(su, ws, group_shrunk_left, member_b).await;

    let group_shrunk_removed =
        new_channel(su, ws, "dm", Some("group:"), &[member_a, member_b, agent]).await;
    remove_membership(su, ws, group_shrunk_removed, member_b).await;

    let admitted_shrunk_left = new_channel(
        su,
        ws,
        "dm",
        Some("admitted:"),
        &[member_a, member_b, agent],
    )
    .await;
    mark_left(su, ws, admitted_shrunk_left, member_b).await;

    let admitted_shrunk_removed = new_channel(
        su,
        ws,
        "dm",
        Some("admitted:"),
        &[member_a, member_b, agent],
    )
    .await;
    remove_membership(su, ws, admitted_shrunk_removed, member_b).await;

    let unprefixed_shrunk_left =
        new_channel(su, ws, "dm", None, &[member_a, member_b, agent]).await;
    mark_left(su, ws, unprefixed_shrunk_left, member_b).await;

    let personal_agent_dm = new_channel(su, ws, "dm", None, &[member_a, agent]).await;
    let personal_human_dm = new_channel(su, ws, "dm", None, &[member_a, member_b]).await;
    let public_ch = new_channel(su, ws, "public", None, &[member_a, member_b, agent]).await;

    MatrixFx {
        ws,
        member_a,
        member_b,
        agent,
        group_prefix_3,
        admitted_prefix_3,
        group_shrunk_left,
        group_shrunk_removed,
        admitted_shrunk_left,
        admitted_shrunk_removed,
        unprefixed_shrunk_left,
        personal_agent_dm,
        personal_human_dm,
        public_ch,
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
    .expect("send message")
}

async fn is_eligible(wp: &PgPool, ws: Uuid, channel: Uuid) -> bool {
    mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move { mem::channel_eligible(conn, channel).await })
    })
    .await
    .expect("mem_channel_eligible")
}

async fn digest_count(su: &PgPool, channel: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM mem_digest WHERE channel_id = $1")
        .bind(channel)
        .fetch_one(su)
        .await
        .expect("count mem_digest")
}

async fn item_count(su: &PgPool, channel: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM mem_item WHERE channel_id = $1")
        .bind(channel)
        .fetch_one(su)
        .await
        .expect("count mem_item")
}

async fn proposal_count(su: &PgPool, channel: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM mem_proposal WHERE channel_id = $1")
        .bind(channel)
        .fetch_one(su)
        .await
        .expect("count mem_proposal")
}

fn unit_vector_384() -> String {
    let mut parts = Vec::with_capacity(384);
    parts.push("1");
    parts.extend(std::iter::repeat_n("0", 383));
    format!("[{}]", parts.join(","))
}

/// Plant a live digest + live item + 384-dim embedding directly as superuser to test
/// defense-in-depth on serving and consolidation/topic reads even if a row already exists.
#[allow(clippy::too_many_arguments)]
async fn plant_memory_as_superuser(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    msg_id: Uuid,
    msg_seq: i64,
    space_kind: &str,
    owner: Option<Uuid>,
    digest_body: &str,
    item_body: &str,
    subject_key: Option<&str>,
) -> (Uuid, Uuid) {
    let digest_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_digest \
           (id, workspace_id, channel_id, level, from_seq, to_seq, body, source_count, \
            model, model_source, prompt_version) \
         VALUES ($1, $2, $3, 'window', $4, $4, $5, 1, 'planted', 'instance_default', 'digest-v2')",
    )
    .bind(digest_id)
    .bind(ws)
    .bind(channel)
    .bind(msg_seq)
    .bind(digest_body)
    .execute(su)
    .await
    .expect("plant mem_digest");

    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, digest_id, message_id, channel_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(ws)
    .bind(digest_id)
    .bind(msg_id)
    .bind(channel)
    .execute(su)
    .await
    .expect("plant digest evidence");

    let item_id = plant_item_as_superuser(
        su,
        ws,
        channel,
        msg_id,
        space_kind,
        owner,
        "decision",
        item_body,
        subject_key,
    )
    .await;

    (digest_id, item_id)
}

#[allow(clippy::too_many_arguments)]
async fn plant_item_as_superuser(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    msg_id: Uuid,
    space_kind: &str,
    owner: Option<Uuid>,
    kind: &str,
    body: &str,
    subject_key: Option<&str>,
) -> Uuid {
    let item_id = Uuid::new_v4();
    let hash = format!("h-{}", Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO mem_item \
           (id, workspace_id, space_kind, channel_id, owner_member_id, kind, origin, body, \
            subject_key, valid_from, confidence, content_hash, extractor_version, model, source_count) \
         VALUES ($1, $2, $3, $4, $5, $6, 'extracted', $7, $8, now(), 0.9, $9, 'items-v1', 'planted', 1)",
    )
    .bind(item_id)
    .bind(ws)
    .bind(space_kind)
    .bind(channel)
    .bind(owner)
    .bind(kind)
    .bind(body)
    .bind(subject_key)
    .bind(hash)
    .execute(su)
    .await
    .expect("plant mem_item");

    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(ws)
    .bind(item_id)
    .bind(msg_id)
    .bind(channel)
    .execute(su)
    .await
    .expect("plant item evidence");

    sqlx::query(
        "INSERT INTO mem_item_embedding (item_id, workspace_id, model, dims, embedding) \
         VALUES ($1, $2, $3, 384, $4::vector)",
    )
    .bind(item_id)
    .bind(ws)
    .bind(EMBED_MODEL)
    .bind(unit_vector_384())
    .execute(su)
    .await
    .expect("plant mem_item_embedding");

    item_id
}

async fn write_live_memory_via_worker_path(
    wp: &PgPool,
    ws: Uuid,
    channel: Uuid,
    author: Uuid,
    digest_body: &str,
    item_body: &str,
) -> (Uuid, Uuid) {
    let mut evidence = Vec::new();
    for i in 0..2 {
        evidence.push(post_in(wp, ws, channel, author, &format!("원문 기록 {i}")).await);
    }
    let refs: Vec<mem::EvidenceRef> = evidence
        .iter()
        .map(|(id, seq)| mem::EvidenceRef {
            message_id: *id,
            seq: *seq,
            edited_at: None,
        })
        .collect();
    let (from_seq, to_seq) = (refs[0].seq, refs[refs.len() - 1].seq);
    let read_at = with_tenant_tx(wp, ws, |conn| {
        Box::pin(async move { mem::read_clock(conn).await })
    })
    .await
    .expect("read clock");
    let digest_body = digest_body.to_string();
    let digest_id = mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move {
            mem::apply_digest(
                conn,
                &mem::NewDigest {
                    channel_id: channel,
                    thread_root_id: None,
                    level: "window",
                    from_seq,
                    to_seq,
                    body: &digest_body,
                    source_digest_ids: &[],
                    model: SUMMARY_MODEL,
                    model_source: "instance_default",
                    evidence: &refs,
                    read_at,
                },
            )
            .await
        })
    })
    .await
    .expect("apply_digest on eligible channel");

    let item = NewItem {
        kind: "fact",
        body: item_body.to_string(),
        subject_key: None,
        evidence: evidence.iter().map(|(id, _)| *id).collect(),
        confidence: 0.9,
        ephemeral: false,
    };
    let outcome = mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move { mem_items::add_item(conn, digest_id, &item, SUMMARY_MODEL).await })
    })
    .await
    .expect("add_item on eligible channel");
    let item_id = match outcome {
        ItemOutcome::Added(id) => id,
        other => panic!("expected added item, got {other:?}"),
    };
    let vec_lit = unit_vector_384();
    mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move { mem::set_item_embedding(conn, item_id, EMBED_MODEL, &vec_lit).await })
    })
    .await
    .expect("set_item_embedding");

    (digest_id, item_id)
}

async fn create_mention_run(
    wp: &PgPool,
    ws: Uuid,
    channel: Uuid,
    requester: Uuid,
    agent: Uuid,
    body: &str,
    enqueue_job: bool,
) -> (Uuid, Uuid) {
    let body = body.to_string();
    with_tenant_tx(wp, ws, move |conn| {
        Box::pin(async move {
            let trigger =
                send_message_in_tx(conn, ws, NewMessage::text(channel, requester, body.clone()))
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
                    input: json!({
                        "schema": "momo.agent_run.input.v0",
                        "surface": "mention",
                        "prompt": body
                    }),
                },
            )
            .await?;
            if enqueue_job {
                let payload = json!({
                    "run_id": created.id,
                    "workspace_id": ws,
                    "channel_id": channel,
                    "agent_member_id": agent,
                    "author_member_id": requester,
                    "trigger_message_id": trigger.message.id,
                    "trigger_message_seq": trigger.message.seq,
                    "model": "hermes-agent",
                    "prompt": body,
                    "recent_messages": [{
                        "message_id": trigger.message.id,
                        "channel_id": channel,
                        "seq": trigger.message.seq,
                        "author_member_id": requester,
                        "author_kind": "human",
                        "author_display": "회원A",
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
            }
            Ok((created.id, trigger.message.id))
        })
    })
    .await
    .expect("create mention run")
}

async fn digest_audience_ok(
    wp: &PgPool,
    ws: Uuid,
    digest: Uuid,
    answer_channel: Uuid,
    requester: Uuid,
) -> bool {
    mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar("SELECT mem_digest_audience_ok($1, $2, $3)")
                    .bind(digest)
                    .bind(answer_channel)
                    .bind(requester)
                    .fetch_one(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .expect("mem_digest_audience_ok")
}

async fn item_audience_ok(
    wp: &PgPool,
    ws: Uuid,
    item: Uuid,
    answer_channel: Uuid,
    requester: Uuid,
) -> bool {
    mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar("SELECT mem_item_audience_ok($1, $2, $3)")
                    .bind(item)
                    .bind(answer_channel)
                    .bind(requester)
                    .fetch_one(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .expect("mem_item_audience_ok")
}

fn whole_prompt(provider: &MockChatProvider) -> String {
    provider
        .calls()
        .first()
        .map(|call| {
            call.messages
                .iter()
                .map(|m| format!("[{}] {}", m.role, m.content))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

async fn serving_receipt(su: &PgPool, run_id: Uuid) -> Option<(Vec<Uuid>, Vec<Uuid>, i32)> {
    sqlx::query("SELECT digest_ids, item_ids, withheld_count FROM mem_serving WHERE run_id = $1")
        .bind(run_id)
        .fetch_optional(su)
        .await
        .expect("query mem_serving")
        .map(|row| {
            (
                row.get("digest_ids"),
                row.get("item_ids"),
                row.get("withheld_count"),
            )
        })
}

// --- tests ---------------------------------------------------------------------

/// 1. 수집 경로 전체(`mem_channel_eligible` + `AgentWorker::summary_sweep`):
/// ⓐ 3인 그룹 DM, ⓑ 둘만 남은 그룹 DM(5가지 변형), 사람↔사람 1:1 DM은 수집 0건.
/// ⓒ 사람↔에이전트 1:1 개인 DM과 ⓓ 공개 채널은 양성 대조군으로 요약·항목이 각각 1건 이상 수집된다.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn group_origin_dm_collection_is_zero_while_personal_agent_dm_and_public_collect() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let fx = seed_matrix(&su).await;
    configure_summary_row(&su, fx.member_a).await;
    let wp = momo_worker_pool().await;

    let excluded_cases: Vec<(&str, Uuid, &str)> = vec![
        ("a_group_prefix_3", fx.group_prefix_3, "카나리아-그룹셋A"),
        (
            "a_admitted_prefix_3",
            fx.admitted_prefix_3,
            "카나리아-입장그룹셋A",
        ),
        (
            "b_group_shrunk_left",
            fx.group_shrunk_left,
            "카나리아-그룹둘퇴장B",
        ),
        (
            "b_group_shrunk_removed",
            fx.group_shrunk_removed,
            "카나리아-그룹둘제거B",
        ),
        (
            "b_admitted_shrunk_left",
            fx.admitted_shrunk_left,
            "카나리아-입장둘퇴장B",
        ),
        (
            "b_admitted_shrunk_removed",
            fx.admitted_shrunk_removed,
            "카나리아-입장둘제거B",
        ),
        (
            "b_unprefixed_shrunk_left",
            fx.unprefixed_shrunk_left,
            "카나리아-미접두둘퇴장B",
        ),
        (
            "c_personal_human_dm",
            fx.personal_human_dm,
            "카나리아-사람끼리DM",
        ),
    ];

    for (label, ch, canary) in &excluded_cases {
        assert!(
            !is_eligible(&wp, fx.ws, *ch).await,
            "{label}: excluded DM must return mem_channel_eligible = false"
        );
        for i in 1..=3 {
            post_in(&wp, fx.ws, *ch, fx.member_a, &format!("{canary} 발언 #{i}")).await;
        }
    }

    // 양성 대조군: ⓒ 처음부터 둘인 사람↔에이전트 개인 DM, ⓓ 공개 채널.
    let positive_cases = [
        (
            "c_personal_agent_dm",
            fx.personal_agent_dm,
            "카나리아-개인DM-C",
        ),
        ("d_public_ch", fx.public_ch, "카나리아-공개채널-D"),
    ];
    for (label, ch, canary) in &positive_cases {
        assert!(
            is_eligible(&wp, fx.ws, *ch).await,
            "{label}: positive control must return mem_channel_eligible = true"
        );
        for i in 1..=3 {
            post_in(&wp, fx.ws, *ch, fx.member_a, &format!("{canary} 결정 #{i}")).await;
        }
    }

    let provider = StructuredRecorder::new();
    let worker = AgentWorker::new(
        wp.clone(),
        provider.clone() as Arc<dyn ChatProvider>,
        summary_config(),
    );
    worker.summary_sweep().await;

    let prompts = provider.prompts();
    assert_eq!(
        prompts.len(),
        2,
        "only personal 1:1 agent DM and public channel may invoke the summary model; got {}",
        prompts.len()
    );
    let combined_prompts = prompts.join("\n---\n");
    for (label, ch, canary) in &excluded_cases {
        assert!(
            !combined_prompts.contains(canary),
            "{label}: excluded DM text ({canary}) was sent to the summary model"
        );
        assert_eq!(
            digest_count(&su, *ch).await,
            0,
            "{label}: excluded DM must collect 0 digests"
        );
        assert_eq!(
            item_count(&su, *ch).await,
            0,
            "{label}: excluded DM must collect 0 items"
        );
    }

    // 양성 대조군: 0건을 세고 통과하는 길을 막기 위해 1건 이상을 단정한다.
    for (label, ch, canary) in &positive_cases {
        assert!(
            combined_prompts.contains(canary),
            "{label}: positive control ({canary}) must reach the summary model"
        );
        assert!(
            digest_count(&su, *ch).await >= 1,
            "{label}: positive control must store >= 1 digest"
        );
        assert!(
            item_count(&su, *ch).await >= 1,
            "{label}: positive control must store >= 1 item"
        );
    }

    let (space_kind, owner_id): (String, Option<Uuid>) = sqlx::query_as(
        "SELECT space_kind, owner_member_id FROM mem_item WHERE channel_id = $1 LIMIT 1",
    )
    .bind(fx.personal_agent_dm)
    .fetch_one(&su)
    .await
    .expect("personal DM item row");
    assert_eq!(space_kind, "personal");
    assert_eq!(owner_id, Some(fx.member_a));

    reset_instance(&su).await;
}

/// 2. DB 쓰기·제안·정리·주제 함수 직접 호출 (ADR-0221 D1 수용 ④):
/// 워커의 앞단 `mem_channel_eligible` 확인을 건너뛰고 DB 함수를 직접 호출해도
/// ⓐ·ⓑ 그룹 출신 DM과 사람끼리 DM에서는 거절(55000 또는 0행)되고,
/// ⓒ 사람↔에이전트 1:1 DM과 ⓓ 공개 채널에서는 성공한다.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn group_origin_dm_db_write_functions_refuse_directly_even_without_worker_gate() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let fx = seed_matrix(&su).await;
    let wp = momo_worker_pool().await;
    let app = momo_app_pool().await;

    let mut excluded: Vec<(&str, Uuid, bool)> = fx
        .group_origin_channels()
        .into_iter()
        .map(|(label, ch)| (label, ch, true))
        .collect();
    excluded.push(("c_personal_human_dm", fx.personal_human_dm, false));

    for (label, ch, has_agent) in &excluded {
        let (m1, s1) = post_in(&wp, fx.ws, *ch, fx.member_a, "직접 쓰기 검사 원문 1").await;
        let (m2, s2) = post_in(&wp, fx.ws, *ch, fx.member_a, "직접 쓰기 검사 원문 2").await;
        let refs = vec![
            mem::EvidenceRef {
                message_id: m1,
                seq: s1,
                edited_at: None,
            },
            mem::EvidenceRef {
                message_id: m2,
                seq: s2,
                edited_at: None,
            },
        ];
        let read_at = with_tenant_tx(&wp, fx.ws, |conn| {
            Box::pin(async move { mem::read_clock(conn).await })
        })
        .await
        .expect("clock");

        // (a) mem_apply_digest → 55000
        let ch_id = *ch;
        let err = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move {
                mem::apply_digest(
                    conn,
                    &mem::NewDigest {
                        channel_id: ch_id,
                        thread_root_id: None,
                        level: "window",
                        from_seq: s1,
                        to_seq: s2,
                        body: "- 직접 호출 요약",
                        source_digest_ids: &[],
                        model: SUMMARY_MODEL,
                        model_source: "instance_default",
                        evidence: &refs,
                        read_at,
                    },
                )
                .await
            })
        })
        .await
        .expect_err(&format!("{label}: mem_apply_digest must refuse"));
        assert_eq!(
            mem::sqlstate(&err).as_deref(),
            Some("55000"),
            "{label}: mem_apply_digest expected SQLSTATE 55000, got {err}"
        );
        assert_eq!(digest_count(&su, *ch).await, 0);

        // (b) mem_propose_item (에이전트가 앉은 그룹 DM) → 55000
        if *has_agent {
            let (run_id, _) = create_mention_run(
                &wp,
                fx.ws,
                *ch,
                fx.member_a,
                fx.agent,
                "@보조봇 기억 제안 시험",
                false,
            )
            .await;
            let suggestion = mem_suggest::Suggestion {
                kind: "decision",
                text: "그룹 DM 제안은 거절되어야 해요".to_string(),
                subject: Some("배포기준".to_string()),
                evidence_seqs: vec![s1],
            };
            let err = mem::with_memory_tx(&wp, fx.ws, move |conn| {
                Box::pin(
                    async move { mem_suggest::propose(conn, run_id, &suggestion, &[m1]).await },
                )
            })
            .await
            .expect_err(&format!("{label}: mem_propose_item must refuse"));
            assert_eq!(
                mem::sqlstate(&err).as_deref(),
                Some("55000"),
                "{label}: mem_propose_item expected SQLSTATE 55000, got {err}"
            );
            assert_eq!(proposal_count(&su, *ch).await, 0);
        }

        // (c) mem_add_item (슈퍼유저가 요약 행을 심어 둔 상태에서도 거절) → 55000
        let (planted_digest, _) = plant_memory_as_superuser(
            &su,
            fx.ws,
            *ch,
            m1,
            s1,
            "personal",
            Some(fx.member_a),
            "- 심은 요약",
            "심은 결정 하나",
            Some("배포기준"),
        )
        .await;
        // 정리 쌍 후보를 만들기 위해 같은 subject_key 결정 한 건 더 심는다.
        let _second_item = plant_item_as_superuser(
            &su,
            fx.ws,
            *ch,
            m2,
            "personal",
            Some(fx.member_a),
            "decision",
            "심은 결정 둘",
            Some("배포기준"),
        )
        .await;

        let new_item = NewItem {
            kind: "fact",
            body: "직접 호출 항목은 거절되어야 해요".to_string(),
            subject_key: None,
            evidence: vec![m1],
            confidence: 0.9,
            ephemeral: false,
        };
        let err = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move {
                mem_items::add_item(conn, planted_digest, &new_item, SUMMARY_MODEL).await
            })
        })
        .await
        .expect_err(&format!("{label}: mem_add_item must refuse"));
        assert_eq!(
            mem::sqlstate(&err).as_deref(),
            Some("55000"),
            "{label}: mem_add_item expected SQLSTATE 55000, got {err}"
        );

        // (d) mem_accept_proposal (슈퍼유저가 대기 제안을 심어 둔 상태에서도 API 역할에서 거절) → 55000
        let proposal_id = Uuid::new_v4();
        let prop_hash = format!("prop-{}", Uuid::new_v4().simple());
        sqlx::query(
            "INSERT INTO mem_proposal \
               (id, workspace_id, channel_id, agent_member_id, requester_member_id, kind, \
                body, evidence_message_ids, content_hash, status, op) \
             VALUES ($1, $2, $3, $4, $5, 'fact', '심은 제안 본문', $6, $7, 'pending', 'add')",
        )
        .bind(proposal_id)
        .bind(fx.ws)
        .bind(*ch)
        .bind(fx.agent)
        .bind(fx.member_a)
        .bind(vec![m1])
        .bind(prop_hash)
        .execute(&su)
        .await
        .expect("plant mem_proposal");

        let member_a = fx.member_a;
        let err = with_tenant_tx(&app, fx.ws, move |conn| {
            Box::pin(async move {
                api::bind_mem_reader_guc(conn, member_a).await?;
                api::accept_proposal_in_tx(conn, proposal_id).await
            })
        })
        .await
        .expect_err(&format!("{label}: mem_accept_proposal must refuse"));
        assert_eq!(
            mem::sqlstate(&err).as_deref(),
            Some("55000"),
            "{label}: mem_accept_proposal expected SQLSTATE 55000, got {err}"
        );

        // (e) 정리(mem_cons_pairs) · 주제(mem_topic_unassigned) 모두 0행
        let cons_rows: i64 = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move {
                Ok(sqlx::query_scalar(
                    "SELECT count(*) FROM mem_cons_pairs($1, 0.3::real, 0.3::real, 20)",
                )
                .bind(ch_id)
                .fetch_one(&mut *conn)
                .await?)
            })
        })
        .await
        .expect("mem_cons_pairs");
        assert_eq!(
            cons_rows, 0,
            "{label}: mem_cons_pairs must return 0 rows on excluded DM"
        );

        let topic_rows: i64 = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move {
                Ok(
                    sqlx::query_scalar("SELECT count(*) FROM mem_topic_unassigned($1, 20)")
                        .bind(ch_id)
                        .fetch_one(&mut *conn)
                        .await?,
                )
            })
        })
        .await
        .expect("mem_topic_unassigned");
        assert_eq!(
            topic_rows, 0,
            "{label}: mem_topic_unassigned must return 0 rows on excluded DM"
        );
    }

    // 양성 대조군: ⓒ 개인 1:1 에이전트 DM과 ⓓ 공개 채널에서는 직접 쓰기·제안·수락·정리·주제가 모두 통과.
    for (label, ch) in [
        ("c_personal_agent_dm", fx.personal_agent_dm),
        ("d_public_ch", fx.public_ch),
    ] {
        let (m1, s1) = post_in(&wp, fx.ws, ch, fx.member_a, "양성 대조 결정 1").await;
        let (m2, s2) = post_in(&wp, fx.ws, ch, fx.member_a, "양성 대조 결정 2").await;
        let refs = vec![
            mem::EvidenceRef {
                message_id: m1,
                seq: s1,
                edited_at: None,
            },
            mem::EvidenceRef {
                message_id: m2,
                seq: s2,
                edited_at: None,
            },
        ];
        let read_at = with_tenant_tx(&wp, fx.ws, |conn| {
            Box::pin(async move { mem::read_clock(conn).await })
        })
        .await
        .expect("clock");
        let digest_id = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move {
                mem::apply_digest(
                    conn,
                    &mem::NewDigest {
                        channel_id: ch,
                        thread_root_id: None,
                        level: "window",
                        from_seq: s1,
                        to_seq: s2,
                        body: "- 양성 대조 요약",
                        source_digest_ids: &[],
                        model: SUMMARY_MODEL,
                        model_source: "instance_default",
                        evidence: &refs,
                        read_at,
                    },
                )
                .await
            })
        })
        .await
        .unwrap_or_else(|e| panic!("{label}: apply_digest must succeed: {e}"));

        for (body, ev) in [("양성 대조 결정 하나", m1), ("양성 대조 결정 둘", m2)] {
            let item = NewItem {
                kind: "decision",
                body: body.to_string(),
                subject_key: Some("배포기준".to_string()),
                evidence: vec![ev],
                confidence: 0.9,
                ephemeral: false,
            };
            let outcome = mem::with_memory_tx(&wp, fx.ws, move |conn| {
                Box::pin(
                    async move { mem_items::add_item(conn, digest_id, &item, SUMMARY_MODEL).await },
                )
            })
            .await
            .unwrap_or_else(|e| panic!("{label}: add_item must succeed: {e}"));
            assert!(
                matches!(outcome, ItemOutcome::Added(_)),
                "{label}: expected added item, got {outcome:?}"
            );
        }

        let (run_id, _) = create_mention_run(
            &wp,
            fx.ws,
            ch,
            fx.member_a,
            fx.agent,
            "@보조봇 양성 제안",
            false,
        )
        .await;
        let suggestion = mem_suggest::Suggestion {
            kind: "fact",
            text: "양성 대조 제안 사실".to_string(),
            subject: None,
            evidence_seqs: vec![s1],
        };
        let prop_id = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move { mem_suggest::propose(conn, run_id, &suggestion, &[m1]).await })
        })
        .await
        .unwrap_or_else(|e| panic!("{label}: propose must succeed: {e}"))
        .expect("new proposal id");

        let member_a = fx.member_a;
        let accepted = with_tenant_tx(&app, fx.ws, move |conn| {
            Box::pin(async move {
                api::bind_mem_reader_guc(conn, member_a).await?;
                api::accept_proposal_in_tx(conn, prop_id).await
            })
        })
        .await
        .unwrap_or_else(|e| panic!("{label}: accept_proposal must succeed: {e}"));
        assert_ne!(accepted, Uuid::nil());

        let cons_rows: i64 = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move {
                Ok(sqlx::query_scalar(
                    "SELECT count(*) FROM mem_cons_pairs($1, 0.3::real, 0.3::real, 20)",
                )
                .bind(ch)
                .fetch_one(&mut *conn)
                .await?)
            })
        })
        .await
        .expect("mem_cons_pairs positive");
        assert!(
            cons_rows >= 1,
            "{label}: positive control must yield >= 1 consolidation pair"
        );

        let topic_rows: i64 = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move {
                Ok(
                    sqlx::query_scalar("SELECT count(*) FROM mem_topic_unassigned($1, 20)")
                        .bind(ch)
                        .fetch_one(&mut *conn)
                        .await?,
                )
            })
        })
        .await
        .expect("mem_topic_unassigned positive");
        assert!(
            topic_rows >= 2,
            "{label}: positive control must yield >= 2 unassigned items for topics"
        );
    }

    reset_instance(&su).await;
}

/// 3. 답 사용 경로 전체 (청중 함수 · 서빙 SQL · 벡터 융합 서빙 · 영수증 · `AgentWorker::drain_once`):
/// * 그룹 출신 DM(ⓐ·ⓑ)을 답 자리로 쓸 때: 자기 방에 심은 기억도, 다른 채널·개인 DM 기억도 0건(영수증 0건).
/// * 그룹 출신 DM(ⓐ·ⓑ)에서 나온 기억 행이 존재하더라도: 진짜 1:1 개인 DM(ⓒ) 답 재료로도 0건.
/// * ⓒ 처음부터 둘인 개인 DM(양성 대조): 자기 DM 기억 + 공개 채널 기억 모두 실림(각 2건 이상).
/// * ⓓ 공개 채널(양성 대조): 자기 채널 기억만 실림(1건), 개인 DM 기억 1건만 withheld.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn group_origin_dm_serving_is_zero_in_both_directions_while_personal_dm_and_public_serve() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let fx = seed_matrix(&su).await;
    let wp = momo_worker_pool().await;

    // 양성 대조군 기억을 정상 경로로 기록.
    let (pub_digest, pub_item) = write_live_memory_via_worker_path(
        &wp,
        fx.ws,
        fx.public_ch,
        fx.member_a,
        &format!("공개 요약: {SEARCH_KEY} 공개채널-기억-카나리아"),
        &format!("{SEARCH_KEY} 공개채널-기억-카나리아 결정"),
    )
    .await;
    let (dm_digest, dm_item) = write_live_memory_via_worker_path(
        &wp,
        fx.ws,
        fx.personal_agent_dm,
        fx.member_a,
        &format!("개인 요약: {SEARCH_KEY} 개인DM-기억-카나리아"),
        &format!("{SEARCH_KEY} 개인DM-기억-카나리아 선호"),
    )
    .await;

    // 방어 깊이 검증: 그룹 출신 DM과 사람끼리 DM에 이미 행이 존재하는 최악 상황을 슈퍼유저로 심는다.
    let planted_specs: Vec<(&str, Uuid, &str, Option<Uuid>, &str)> = vec![
        (
            "a_group_prefix_3",
            fx.group_prefix_3,
            "channel",
            None,
            "그룹셋-금지기억-카나리아",
        ),
        (
            "b_group_shrunk_removed",
            fx.group_shrunk_removed,
            "personal",
            Some(fx.member_a),
            "그룹둘-금지기억-카나리아",
        ),
        (
            "b_admitted_shrunk_removed",
            fx.admitted_shrunk_removed,
            "personal",
            Some(fx.member_a),
            "입장그룹둘-금지기억-카나리아",
        ),
        (
            "b_unprefixed_shrunk_left",
            fx.unprefixed_shrunk_left,
            "channel",
            None,
            "미접두그룹둘-금지기억-카나리아",
        ),
        (
            "c_personal_human_dm",
            fx.personal_human_dm,
            "personal",
            Some(fx.member_a),
            "사람끼리-금지기억-카나리아",
        ),
    ];

    let mut planted_rows: Vec<(&str, Uuid, Uuid, Uuid, &str)> = Vec::new();
    for (label, ch, space_kind, owner, canary) in &planted_specs {
        let (msg_id, msg_seq) = post_in(
            &wp,
            fx.ws,
            *ch,
            fx.member_a,
            &format!("{SEARCH_KEY} {canary}"),
        )
        .await;
        let (d_id, i_id) = plant_memory_as_superuser(
            &su,
            fx.ws,
            *ch,
            msg_id,
            msg_seq,
            space_kind,
            *owner,
            &format!("금지 요약: {SEARCH_KEY} {canary}"),
            &format!("{SEARCH_KEY} {canary} 항목"),
            None,
        )
        .await;
        planted_rows.push((*label, *ch, d_id, i_id, *canary));
    }

    // (1) 청중 함수 진리표: 그룹 출신 DM과 사람끼리 DM을 답 자리로 쓸 때 모든 기억이 false.
    let mut forbidden_answer_channels: Vec<(&str, Uuid)> =
        fx.group_origin_channels().into_iter().collect();
    forbidden_answer_channels.push(("c_personal_human_dm", fx.personal_human_dm));

    for (label, ans_ch) in &forbidden_answer_channels {
        assert!(
            !digest_audience_ok(&wp, fx.ws, pub_digest, *ans_ch, fx.member_a).await,
            "{label}: public digest must not be servable in excluded DM"
        );
        assert!(
            !digest_audience_ok(&wp, fx.ws, dm_digest, *ans_ch, fx.member_a).await,
            "{label}: personal DM digest must not be servable in excluded DM"
        );
        assert!(
            !item_audience_ok(&wp, fx.ws, pub_item, *ans_ch, fx.member_a).await,
            "{label}: public item must not be servable in excluded DM"
        );
        assert!(
            !item_audience_ok(&wp, fx.ws, dm_item, *ans_ch, fx.member_a).await,
            "{label}: personal DM item must not be servable in excluded DM"
        );
        if let Some((_, _, own_d, own_i, _)) =
            planted_rows.iter().find(|(_, ch, _, _, _)| ch == ans_ch)
        {
            assert!(
                !digest_audience_ok(&wp, fx.ws, *own_d, *ans_ch, fx.member_a).await,
                "{label}: even its own planted digest must not be servable in excluded DM"
            );
            assert!(
                !item_audience_ok(&wp, fx.ws, *own_i, *ans_ch, fx.member_a).await,
                "{label}: even its own planted item must not be servable in excluded DM"
            );
        }
    }

    // (2) 원천 차단: 그룹 출신 DM·사람끼리 DM에서 나온 기억은 진짜 1:1 개인 DM(ⓒ)과 공개 채널(ⓓ)에서도 false.
    // 그룹 DM의 다른 사람 참여자(member_b)가 물어도 동일하게 false다.
    assert!(
        !digest_audience_ok(&wp, fx.ws, pub_digest, fx.group_prefix_3, fx.member_b).await,
        "a_group_prefix_3 (member_b): public digest must not be servable in group DM"
    );
    assert!(
        !item_audience_ok(&wp, fx.ws, pub_item, fx.group_prefix_3, fx.member_b).await,
        "a_group_prefix_3 (member_b): public item must not be servable in group DM"
    );
    for (label, _, planted_d, planted_i, _) in &planted_rows {
        assert!(
            !digest_audience_ok(&wp, fx.ws, *planted_d, fx.personal_agent_dm, fx.member_a).await,
            "{label}: group-origin digest must never leak into personal 1:1 DM"
        );
        assert!(
            !item_audience_ok(&wp, fx.ws, *planted_i, fx.personal_agent_dm, fx.member_a).await,
            "{label}: group-origin item must never leak into personal 1:1 DM"
        );
        assert!(
            !digest_audience_ok(&wp, fx.ws, *planted_d, fx.public_ch, fx.member_a).await,
            "{label}: group-origin digest must never leak into public channel"
        );
        assert!(
            !item_audience_ok(&wp, fx.ws, *planted_i, fx.public_ch, fx.member_a).await,
            "{label}: group-origin item must never leak into public channel"
        );
    }

    // (3) 서빙 SQL 함수 직접 판정(요약 · 키워드 항목 · 벡터 융합 항목 · 영수증) — 그룹 출신 DM 7개 전부 0건.
    let qvec = unit_vector_384();
    for (label, ch) in fx.group_origin_channels() {
        let (run_id, _) = create_mention_run(
            &wp,
            fx.ws,
            ch,
            fx.member_a,
            fx.agent,
            &format!("@보조봇 {SEARCH_KEY} 정리 알려줘"),
            false,
        )
        .await;

        let cand = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move { mem::serve_candidates(conn, run_id, None, 12, 3000, true).await })
        })
        .await
        .expect("serve_candidates");
        assert!(
            cand.is_none(),
            "{label}: mem_serve_candidates must return None (0 rows, no withheld leak), got {cand:?}"
        );

        let query = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move { mem::serve_query(conn, run_id, true).await })
        })
        .await
        .expect("serve_query");
        assert!(
            query.is_none(),
            "{label}: mem_serve_query must return None on group-origin DM, got {query:?}"
        );

        let items = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move { mem::serve_items(conn, run_id, 8, 600, true).await })
        })
        .await
        .expect("serve_items");
        assert!(
            items.is_none(),
            "{label}: mem_serve_items must return None on group-origin DM, got {items:?}"
        );

        let qvec_clone = qvec.clone();
        let fused = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move {
                let fq = mem::FusedQuery {
                    vector: &qvec_clone,
                    model: EMBED_MODEL,
                    min_similarity: 0.3,
                    margin: 0.5,
                };
                mem::serve_items_fused(conn, run_id, 8, 600, &fq, true).await
            })
        })
        .await
        .expect("serve_items_fused");
        assert!(
            fused.is_none(),
            "{label}: mem_serve_items_fused must return None on group-origin DM, got {fused:?}"
        );

        // 영수증 직접 기록 시도도 23514로 거절.
        let req = fx.member_a;
        let rec_digest = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move {
                mem::record_serving(conn, run_id, req, &[pub_digest], &[], 0, 6000, 100, true).await
            })
        })
        .await
        .expect_err(&format!("{label}: record_serving(digest) must refuse"));
        assert_eq!(mem::sqlstate(&rec_digest).as_deref(), Some("23514"));

        let rec_item = mem::with_memory_tx(&wp, fx.ws, move |conn| {
            Box::pin(async move {
                mem::record_serving(conn, run_id, req, &[], &[pub_item], 0, 6000, 100, true).await
            })
        })
        .await
        .expect_err(&format!("{label}: record_serving(item) must refuse"));
        assert_eq!(mem::sqlstate(&rec_item).as_deref(), Some("23514"));
    }

    // (4) 워커 전체 경로(`AgentWorker::drain_once`) — 그룹 출신 DM(ⓐ·ⓑ) 답 프롬프트·영수증 0건.
    let all_canaries = [
        "공개채널-기억-카나리아",
        "개인DM-기억-카나리아",
        "그룹셋-금지기억-카나리아",
        "그룹둘-금지기억-카나리아",
        "입장그룹둘-금지기억-카나리아",
        "미접두그룹둘-금지기억-카나리아",
        "사람끼리-금지기억-카나리아",
    ];
    for (label, ch) in [
        ("a_group_prefix_3", fx.group_prefix_3),
        ("a_admitted_prefix_3", fx.admitted_prefix_3),
        ("b_group_shrunk_left", fx.group_shrunk_left),
        ("b_group_shrunk_removed", fx.group_shrunk_removed),
        ("b_admitted_shrunk_removed", fx.admitted_shrunk_removed),
    ] {
        let provider = Arc::new(MockChatProvider::echo());
        let worker = AgentWorker::new(
            wp.clone(),
            provider.clone() as Arc<dyn ChatProvider>,
            serving_config(),
        );
        let (run_id, _) = create_mention_run(
            &wp,
            fx.ws,
            ch,
            fx.member_a,
            fx.agent,
            &format!("@보조봇 {SEARCH_KEY} 기억 꺼내줘"),
            true,
        )
        .await;
        worker.drain_once().await.expect("drain group turn");
        assert_eq!(
            provider.calls().len(),
            1,
            "{label}: agent turn should still reply without memory"
        );
        let prompt = whole_prompt(&provider);
        for needle in all_canaries {
            assert!(
                !prompt.contains(needle),
                "{label}: memory canary {needle} leaked into group-origin DM answer:\n{prompt}"
            );
        }
        assert!(
            serving_receipt(&su, run_id).await.is_none(),
            "{label}: group-origin DM must write 0 mem_serving receipts"
        );
    }

    // (5) 양성 대조 + 원천 차단: ⓒ 처음부터 둘인 개인 DM(사람↔에이전트) 답에서는
    // 개인 DM + 공개 채널 기억이 모두 실리고(>= 2건), 심어 둔 그룹 출신 기억은 0건이다.
    let (dm_sql_run, _) = create_mention_run(
        &wp,
        fx.ws,
        fx.personal_agent_dm,
        fx.member_a,
        fx.agent,
        &format!("@보조봇 {SEARCH_KEY} 확인해줘"),
        false,
    )
    .await;
    let qvec_clone = qvec.clone();
    let dm_fused = mem::with_memory_tx(&wp, fx.ws, move |conn| {
        Box::pin(async move {
            let fq = mem::FusedQuery {
                vector: &qvec_clone,
                model: EMBED_MODEL,
                min_similarity: 0.3,
                margin: 0.5,
            };
            mem::serve_items_fused(conn, dm_sql_run, 8, 600, &fq, true).await
        })
    })
    .await
    .expect("serve_items_fused on personal DM")
    .expect("personal 1:1 DM must serve fused items");
    let fused_ids: Vec<Uuid> = dm_fused.items.iter().map(|i| i.id).collect();
    assert!(
        fused_ids.contains(&dm_item) && fused_ids.contains(&pub_item),
        "personal 1:1 DM fused search must include DM + public items, got {fused_ids:?}"
    );
    for (label, _, _, planted_i, _) in &planted_rows {
        assert!(
            !fused_ids.contains(planted_i),
            "{label}: planted group-origin item leaked into personal 1:1 DM fused search"
        );
    }

    let dm_provider = Arc::new(MockChatProvider::echo());
    let dm_worker = AgentWorker::new(
        wp.clone(),
        dm_provider.clone() as Arc<dyn ChatProvider>,
        serving_config(),
    );
    let (dm_run, _) = create_mention_run(
        &wp,
        fx.ws,
        fx.personal_agent_dm,
        fx.member_a,
        fx.agent,
        &format!("@보조봇 {SEARCH_KEY} 전체 기억 정리"),
        true,
    )
    .await;
    dm_worker
        .drain_once()
        .await
        .expect("drain personal DM turn");
    let dm_prompt = whole_prompt(&dm_provider);
    assert!(
        dm_prompt.contains("개인DM-기억-카나리아") && dm_prompt.contains("공개채널-기억-카나리아"),
        "personal 1:1 DM must carry its own + public channel memory:\n{dm_prompt}"
    );
    for (label, _, _, _, canary) in &planted_rows {
        assert!(
            !dm_prompt.contains(canary),
            "{label}: forbidden canary {canary} leaked into personal 1:1 DM prompt:\n{dm_prompt}"
        );
    }
    let (served_digests, served_items, withheld) = serving_receipt(&su, dm_run)
        .await
        .expect("personal 1:1 DM must record a serving receipt");
    assert!(
        served_digests.contains(&dm_digest) && served_digests.contains(&pub_digest),
        "personal 1:1 DM receipt must contain DM + public digests, got {served_digests:?}"
    );
    assert_eq!(served_digests.len(), 2);
    assert!(
        served_items.contains(&dm_item) && served_items.contains(&pub_item),
        "personal 1:1 DM receipt must contain DM + public items, got {served_items:?}"
    );
    assert_eq!(served_items.len(), 2);
    assert_eq!(withheld, 0);

    // (6) 양성 대조: ⓓ 공개 채널은 자기 채널 기억만 싣고, 개인 DM·그룹 출신 기억은 싣지 않는다.
    let pub_provider = Arc::new(MockChatProvider::echo());
    let pub_worker = AgentWorker::new(
        wp.clone(),
        pub_provider.clone() as Arc<dyn ChatProvider>,
        serving_config(),
    );
    let (pub_run, _) = create_mention_run(
        &wp,
        fx.ws,
        fx.public_ch,
        fx.member_a,
        fx.agent,
        &format!("@보조봇 {SEARCH_KEY} 공개 기억"),
        true,
    )
    .await;
    pub_worker.drain_once().await.expect("drain public turn");
    let pub_prompt = whole_prompt(&pub_provider);
    assert!(
        pub_prompt.contains("공개채널-기억-카나리아"),
        "public channel must serve its own memory:\n{pub_prompt}"
    );
    assert!(
        !pub_prompt.contains("개인DM-기억-카나리아"),
        "public channel must not leak personal DM memory:\n{pub_prompt}"
    );
    for (label, _, _, _, canary) in &planted_rows {
        assert!(
            !pub_prompt.contains(canary),
            "{label}: forbidden canary {canary} leaked into public channel prompt:\n{pub_prompt}"
        );
    }
    let (pub_digests, pub_items, pub_withheld) = serving_receipt(&su, pub_run)
        .await
        .expect("public channel must record a serving receipt");
    assert_eq!(pub_digests, vec![pub_digest]);
    assert_eq!(pub_items, vec![pub_item]);
    assert_eq!(
        pub_withheld, 1,
        "only personal 1:1 DM digest should be counted as withheld, never group-origin DMs"
    );

    reset_instance(&su).await;
}
