//! #7368 — An approval-resumed reply (`method='resume_approval'`) must re-read the
//! live conversation window, effective system prompt, read tier and team memory on
//! resume rather than answering with only the tool result line.
//!
//! Runs against a throwaway pgvector/pg18 database with the real `AgentWorker::drain_once`,
//! the real `momo_worker` role, real `momo_agent::approval::resume_job_payload` and a
//! recording `MockChatProvider`.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test approval_resume_context_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | product change that makes it red |
//! |---|---|
//! | `t7368_resumed_reply_keeps_six_turn_conversation_system_prompt_memory_and_last_tool_result` | drop `hydrate_resume_context` in `src/lib.rs`, skip `load_agent_resume_context_in_tx`, or stop appending `resumed_tool_note` as the last turn |
//! | `t7368_resumed_reply_respects_max_context_chars_budget_like_first_turn` | ignore `self.config.max_context_chars` or `payload.trigger_message_id` on resume |
//! | `t7368_resumed_reply_drops_deleted_and_read_tier_revoked_lines_while_keeping_readable_lines` | skip `read_floor::hold_recent_messages_to_read_floor` inside `hydrate_resume_context`, or include deleted rows in the window |
//! | `t7368_resumed_run_stops_before_any_read_tool_or_model_call_when_agent_left_was_suspended_or_deleted` | let a `None` from `lock_gateway_run_in_tx` fall through on a resume in `process()` (the start gate), or drop the `member` join from `load_agent_resume_context_in_tx` |
//! | `t7368_resumed_reply_continues_in_a_dm_room_under_the_worker_role` | the worker role loses read access to `dm_agent_admission` / `membership` / `member`, or the resume window stops honouring the DM admission floor |
//! | `t7368_resumed_reply_re_evaluates_memory_when_disabled_or_channel_excluded` | cache the first turn's memory block instead of calling `serving::serve` again on resume |
//! | `t7398_resumed_window_uses_locked_run_and_workspace_scope` | read `payload.channel_id` or `payload.agent_member_id` instead of the locked run row in `hydrate_resume_context`, or drop `CONTEXT_WORKSPACE_FILTER` from `agent_context_window_for_member_in_tx` |
//! | `t7398_resumed_reply_respects_membership_history_from_seq_like_first_turn` | drop `context_history_floor_in_tx` (or the `m.seq >=` predicate) in `agent_context_window_for_member_in_tx` |
//! | `n8096_a_resumed_run_starts_no_earlier_than_the_person_who_began_the_chain` | pass `None` instead of the first person in `hydrate_resume_context`, or read the window when that person is unknown |
//! | `t7398_cancelled_resumed_run_stops_at_start_gate_before_read_tool_or_model` | drop the `RunStatus::Cancelled` resume arm from the start gate in `AgentWorker::process` |

use std::sync::Arc;

use chrono::Utc;
use momo_agent::approval::{
    decision_event_payload, decision_receipt, lock_approval_in_tx, mark_approval_decided_in_tx,
    record_decision_in_tx, resume_job_payload,
};
use momo_agent::memory as mem;
use momo_agent::{
    cancel_run_in_tx, create_agent_run_from_in_tx, create_agent_run_in_tx,
    load_mention_candidates_in_tx, mention_job_payload, mention_run_input,
    requeue_run_from_approval_in_tx, resolve_mention_routing, A2aLimits, MentionTrigger,
    NewAgentRun, RunOrigin, RunTrigger, WORK_SESSION_END,
};
use momo_agent_worker::a2a::{route_a2a_mentions_in_tx, A2aSend};
use momo_agent_worker::provider::{ChatMessage, MockChatProvider, ProviderToolCall};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{
    agent_context_window_for_member_in_tx, send_message_in_tx, MessageType, NewMessage,
};
use momo_outbox::{emit_outbox, OutboxKind, RESUME_APPROVAL_JOB_METHOD};
use momo_test_support::{
    database_url, ensure_schema_and_roles, grant_agent_team_memory, momo_app_pool,
    momo_worker_pool, superuser_pool,
};
use serde_json::{json, Value};
use uuid::Uuid;

const AGENT_BASE_PROMPT: &str = "PROMPT-BASE-7368: 간결하고 사실 위주로 답하세요.";
const AGENT_PROFILE_INSTRUCTIONS: &str =
    "PROMPT-PROFILE-7368: 승인 후 결과와 맥락을 함께 정리하세요.";

async fn settle_residual_worker_jobs(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND method = ANY($1) \
            AND status IN ('pending', 'processing')",
    )
    .bind(momo_outbox::WORKER_JOB_METHODS.map(str::to_string).to_vec())
    .execute(su)
    .await
    .expect("sweep residual worker agent_jobs");
}

struct Seat {
    workspace_id: Uuid,
    human_id: Uuid,
    agent_id: Uuid,
    channel_id: Uuid,
}

async fn seed_seat(su: &PgPool) -> Seat {
    let workspace_id = Uuid::new_v4();
    let human_id = Uuid::new_v4();
    let agent_id = Uuid::new_v4();
    let channel_id = Uuid::new_v4();

    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace_id)
        .bind(format!(
            "w7368-{}",
            &workspace_id.simple().to_string()[..10]
        ))
        .execute(su)
        .await
        .expect("workspace");

    for (id, kind, display, handle) in [
        (
            human_id,
            "human",
            "요청자",
            format!("h-{}", &human_id.simple().to_string()[..8]),
        ),
        (
            agent_id,
            "agent",
            "hermes",
            format!("hermes-{}", &agent_id.simple().to_string()[..8]),
        ),
    ] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
             VALUES ($1, $2, $3::member_kind, 'active', $4, $5)",
        )
        .bind(id)
        .bind(workspace_id)
        .bind(kind)
        .bind(display)
        .bind(handle)
        .execute(su)
        .await
        .expect("member");
    }

    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'owner')",
    )
    .bind(workspace_id)
    .bind(human_id)
    .execute(su)
    .await
    .expect("workspace_membership");

    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, system_prompt, \
                            max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', $3, 4, 20)",
    )
    .bind(agent_id)
    .bind(workspace_id)
    .bind(AGENT_BASE_PROMPT)
    .execute(su)
    .await
    .expect("agent");

    sqlx::query(
        "INSERT INTO agent_profile (workspace_id, agent_member_id, instructions, enabled_tools, version, updated_by) \
         VALUES ($1, $2, $3, $4, 1, $5)",
    )
    .bind(workspace_id)
    .bind(agent_id)
    .bind(AGENT_PROFILE_INSTRUCTIONS)
    .bind(json!(["card_suggest"]))
    .bind(human_id)
    .execute(su)
    .await
    .expect("agent_profile");

    grant_agent_team_memory(su, workspace_id, agent_id).await;

    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(channel_id)
        .bind(workspace_id)
        .bind(format!("c7368-{}", &channel_id.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("channel");

    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel_id)
        .bind(workspace_id)
        .execute(su)
        .await
        .expect("channel_seq");

    for member in [human_id, agent_id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
    }

    sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4)",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_id)
    .bind(human_id)
    .execute(su)
    .await
    .expect("history grant");

    Seat {
        workspace_id,
        human_id,
        agent_id,
        channel_id,
    }
}

async fn post_message(
    pool: &PgPool,
    seat: &Seat,
    author: Uuid,
    body: &str,
    root_id: Option<Uuid>,
    mention_agent: bool,
) -> (Uuid, i64) {
    let ws = seat.workspace_id;
    let channel_id = seat.channel_id;
    let agent_id = seat.agent_id;
    let body = body.to_string();
    with_tenant_tx(pool, ws, move |conn| {
        Box::pin(async move {
            let props = if mention_agent {
                json!({"mention_member_ids": [agent_id.to_string().to_uppercase()]})
            } else {
                json!({})
            };
            let sent = send_message_in_tx(
                conn,
                ws,
                NewMessage {
                    channel_id,
                    author_member_id: author,
                    message_type: MessageType::Text,
                    body: Some(body),
                    props,
                    root_id,
                    reply_to_id: None,
                    client_msg_id: None,
                    run_id: None,
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;
            Ok((sent.message.id, sent.message.seq))
        })
    })
    .await
    .expect("post message")
}

async fn write_old_digest(wp: &PgPool, seat: &Seat, count: usize, digest_body: &str) {
    let mut evidence: Vec<(Uuid, i64)> = Vec::new();
    for i in 0..count {
        let (id, seq) = post_message(
            wp,
            seat,
            seat.human_id,
            &format!("OLD-EVIDENCE-7368-{i}"),
            None,
            false,
        )
        .await;
        evidence.push((id, seq));
    }
    let refs: Vec<mem::EvidenceRef> = evidence
        .iter()
        .map(|(id, seq)| mem::EvidenceRef {
            message_id: *id,
            seq: *seq,
            edited_at: None,
        })
        .collect();
    let (from_seq, to_seq) = (evidence.first().unwrap().1, evidence.last().unwrap().1);
    let ws = seat.workspace_id;
    let channel_id = seat.channel_id;
    let body = digest_body.to_string();
    let read_at = with_tenant_tx(wp, ws, |conn| {
        Box::pin(async move { mem::read_clock(conn).await })
    })
    .await
    .expect("read_clock");
    mem::with_memory_tx(wp, ws, move |conn| {
        Box::pin(async move {
            mem::apply_digest(
                conn,
                &mem::NewDigest {
                    channel_id,
                    thread_root_id: None,
                    level: "window",
                    from_seq,
                    to_seq,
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
    .expect("apply_digest");
}

/// Enqueue a first-turn `publish` mention job using the exact same domain functions
/// the server's mention route uses (`load_mention_candidates_in_tx` +
/// `agent_context_window_for_member_in_tx` + `mention_job_payload`).
async fn enqueue_first_turn_mention(
    pool: &PgPool,
    seat: &Seat,
    body: &str,
    context_max_messages: i64,
) -> (Uuid, Uuid) {
    let (trigger_id, trigger_seq) = post_message(pool, seat, seat.human_id, body, None, true).await;
    let ws = seat.workspace_id;
    let channel_id = seat.channel_id;
    let agent_id = seat.agent_id;
    let human_id = seat.human_id;
    let body = body.to_string();
    let run_id = with_tenant_tx(pool, ws, move |conn| {
        Box::pin(async move {
            let candidates = load_mention_candidates_in_tx(conn, ws, channel_id).await?;
            let agent = candidates
                .iter()
                .find(|c| c.member_id == agent_id)
                .expect("agent mention candidate");
            let routing = resolve_mention_routing(agent, None).expect("routing");
            let trigger = MentionTrigger {
                workspace_id: ws,
                channel_id,
                message_id: trigger_id,
                message_seq: trigger_seq,
                author_member_id: human_id,
                body: &body,
                hlc_ts: Utc::now().timestamp_millis(),
            };
            let run_trigger = RunTrigger::Mention {
                message_id: trigger_id,
                agent_member_id: agent_id,
            };
            let idempotency_key = run_trigger.idempotency_key();
            let created = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id,
                    trigger: run_trigger,
                    parent_run_id: None,
                    max_steps: agent.max_run_steps,
                    depth: 0,
                    input: mention_run_input(&trigger, agent_id, &idempotency_key, None, 0, None),
                },
            )
            .await?;
            let window = agent_context_window_for_member_in_tx(
                conn,
                channel_id,
                trigger_id,
                context_max_messages,
                Some(agent_id),
            )
            .await?;
            let payload =
                mention_job_payload(&trigger, agent, &routing, created.id, &window, 0, "worker");
            emit_outbox(
                conn,
                ws,
                OutboxKind::AgentJob,
                "publish",
                &payload,
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(created.id)
        })
    })
    .await
    .expect("enqueue first turn");
    (run_id, trigger_id)
}

/// Approve the pending approval for `run_id` and enqueue the real `resume_approval`
/// outbox job via `momo_agent::approval::resume_job_payload`. Returns the queued
/// payload so tests can verify the resume outbox contract itself.
async fn approve_and_enqueue_resume(app: &PgPool, su: &PgPool, seat: &Seat, run_id: Uuid) -> Value {
    let approval_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM approval WHERE workspace_id = $1 AND run_id = $2 AND status = 'pending'",
    )
    .bind(seat.workspace_id)
    .bind(run_id)
    .fetch_one(su)
    .await
    .expect("pending approval");

    let ws = seat.workspace_id;
    let human_id = seat.human_id;
    let agent_id = seat.agent_id;
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            let approval = lock_approval_in_tx(conn, ws, approval_id)
                .await?
                .expect("locked approval");
            let now = Utc::now();
            let event = decision_event_payload(&approval, "approved", Some(human_id), now, None);
            mark_approval_decided_in_tx(conn, approval.id, "approved", human_id, now, None).await?;
            record_decision_in_tx(
                conn,
                ws,
                approval.id,
                Uuid::new_v4(),
                human_id,
                true,
                "approved",
                None,
                &decision_receipt(approval.id, "approved", Some(human_id), now, None),
            )
            .await?;
            assert!(
                requeue_run_from_approval_in_tx(conn, approval.run_id).await?,
                "approved run must return to queued"
            );
            let resume_payload = resume_job_payload(ws, &approval, human_id, &event, None);
            emit_outbox(
                conn,
                ws,
                OutboxKind::AgentJob,
                RESUME_APPROVAL_JOB_METHOD,
                &resume_payload,
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(resume_payload)
        })
    })
    .await
    .expect("approve and enqueue resume")
}

async fn run_status(su: &PgPool, run_id: Uuid) -> String {
    sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(run_id)
        .fetch_one(su)
        .await
        .expect("run status")
}

fn worker_config(context_max_messages: i64, max_context_chars: usize) -> WorkerConfig {
    let mut cfg = WorkerConfig::for_target(database_url());
    cfg.provider.bearer = "test-bearer-7368".to_string();
    cfg.context_max_messages = context_max_messages;
    cfg.max_context_chars = max_context_chars;
    cfg.memory.serve_enabled = true;
    cfg.channel_access_layer_enabled = true;
    cfg
}

async fn build_worker(provider: Arc<MockChatProvider>, cfg: WorkerConfig) -> AgentWorker {
    AgentWorker::new(momo_worker_pool().await, provider, cfg)
}

fn tool_call_needing_approval() -> ProviderToolCall {
    ProviderToolCall {
        id: "call-7368-end".to_string(),
        name: WORK_SESSION_END.to_string(),
        arguments: json!({"session_id": Uuid::new_v4().to_string()}).to_string(),
    }
}

fn count_occurrences(messages: &[ChatMessage], needle: &str) -> usize {
    messages
        .iter()
        .map(|m| m.content.matches(needle).count())
        .sum()
}

fn memory_system_block(messages: &[ChatMessage]) -> Option<&str> {
    messages
        .iter()
        .find(|m| m.role == "system" && m.content.contains("<기억 참고자료>"))
        .map(|m| m.content.as_str())
}

/// Acceptance 1 · 2 · 4(positive) · 5:
/// Six distinct conversation lines precede a mention that triggers an approval-gated
/// tool call. After approval, the resumed model request carries:
/// - all six conversation lines (plus the trigger),
/// - the exact same effective system prompt and profile directive as the first turn,
/// - the exact same team-memory block as the first turn, and
/// - the tool result as the very last message.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7368_resumed_reply_keeps_six_turn_conversation_system_prompt_memory_and_last_tool_result()
{
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;
    let seat = seed_seat(&su).await;

    // 4 old evidence lines (seq 1..4) summarised into a digest, followed by 6 live lines
    // (seq 5..10) + 1 trigger (seq 11). With `context_max_messages = 10`, both the first
    // turn (seq 2..11, min_seq=2) and the resumed turn (seq 4..13, min_seq=4) keep all 6
    // live lines AND satisfy `digest.from_seq (1) < min_seq`.
    let digest_marker = "DIGEST-7368-POSITIVE-MEM";
    write_old_digest(&wp, &seat, 4, &format!("지난 회의 결정: {digest_marker}")).await;

    let six_markers = [
        "TURN-7368-ALPHA-01",
        "TURN-7368-BRAVO-02",
        "TURN-7368-CHARLIE-03",
        "TURN-7368-DELTA-04",
        "TURN-7368-ECHO-05",
        "TURN-7368-FOXTROT-06",
    ];
    for marker in six_markers {
        post_message(
            &wp,
            &seat,
            seat.human_id,
            &format!("대화 맥락 {marker}"),
            None,
            false,
        )
        .await;
    }

    let trigger_marker = "TRIGGER-7368-END-SESSION";
    let (run_id, _trigger_id) = enqueue_first_turn_mention(
        &wp,
        &seat,
        &format!("@hermes 작업 세션을 종료해 줘 {trigger_marker}"),
        10,
    )
    .await;

    let provider = Arc::new(
        MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
    );
    let worker = build_worker(Arc::clone(&provider), worker_config(10, 24_000)).await;

    // Turn 1: parks on approval.
    worker.drain_once().await.expect("first drain");
    assert_eq!(run_status(&su, run_id).await, "awaiting_approval");

    let calls_after_first = provider.calls();
    assert_eq!(calls_after_first.len(), 1);
    let first_msgs = &calls_after_first[0].messages;
    for marker in six_markers {
        assert!(
            count_occurrences(first_msgs, marker) >= 1,
            "first turn must carry {marker}: {first_msgs:?}"
        );
    }
    let first_system_prompt = first_msgs
        .first()
        .filter(|m| m.role == "system")
        .map(|m| m.content.clone())
        .expect("first turn must start with effective system prompt");
    assert!(first_system_prompt.contains(AGENT_BASE_PROMPT));
    assert!(first_system_prompt.contains(AGENT_PROFILE_INSTRUCTIONS));
    let first_card_directive = first_msgs
        .iter()
        .find(|m| m.role == "system" && m.content.contains("card_suggest"))
        .map(|m| m.content.clone())
        .expect("first turn carries card_suggest system directive from agent_profile");
    let first_memory_block = memory_system_block(first_msgs)
        .expect("first turn carries memory block")
        .to_string();
    assert!(first_memory_block.contains(digest_marker));

    // Human approves; confirm the queued resume payload omits transcript & system_prompt.
    let resume_payload = approve_and_enqueue_resume(&app, &su, &seat, run_id).await;
    assert!(resume_payload.get("recent_messages").is_none());
    assert!(resume_payload.get("system_prompt").is_none());

    // Turn 2 (resume): runs the approved tool and continues with live context.
    worker.drain_once().await.expect("resume drain");
    assert_eq!(run_status(&su, run_id).await, "succeeded");

    let calls = provider.calls();
    assert_eq!(calls.len(), 2, "expected first turn + resumed turn");
    let resumed_msgs = &calls[1].messages;

    // Acceptance 1: every one of the six conversation lines is present in the resumed request.
    for marker in six_markers {
        assert!(
            count_occurrences(resumed_msgs, marker) >= 1,
            "resumed turn must carry conversation marker {marker}: {resumed_msgs:?}"
        );
    }
    assert!(
        count_occurrences(resumed_msgs, trigger_marker) >= 1,
        "resumed turn must carry trigger marker {trigger_marker}"
    );

    // Acceptance 5: system prompt matches the first turn's piece verbatim, including profile directive.
    let resumed_system_prompt = resumed_msgs
        .first()
        .filter(|m| m.role == "system")
        .map(|m| m.content.as_str())
        .expect("resumed turn must start with effective system prompt");
    assert_eq!(
        resumed_system_prompt, first_system_prompt,
        "resumed system prompt must match the first turn's effective system prompt"
    );
    let resumed_card_directive = resumed_msgs
        .iter()
        .find(|m| m.role == "system" && m.content.contains("card_suggest"))
        .map(|m| m.content.as_str())
        .expect("resumed turn must keep profile card_suggest system directive");
    assert_eq!(resumed_card_directive, first_card_directive);

    // Acceptance 4 (positive): team memory block matches the first turn's block.
    let resumed_memory_block = memory_system_block(resumed_msgs)
        .expect("resumed turn must carry the same memory block when switches are unchanged");
    assert_eq!(
        resumed_memory_block, first_memory_block,
        "resumed memory block must match the first turn's block"
    );

    // Acceptance 5: tool result stays the very last message.
    let last = resumed_msgs.last().expect("at least one message");
    assert_eq!(last.role, "user");
    assert!(
        last.content
            .starts_with(&format!("Tool result ({WORK_SESSION_END}):")),
        "last turn must be the tool result, got: {}",
        last.content
    );
}

/// Acceptance 2 (character cap):
/// The resumed reply applies the exact same `max_context_chars` budget trim as the first
/// turn — dropping the oldest lines beyond the cap while preserving the newest lines,
/// the trigger message and the final tool result.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7368_resumed_reply_respects_max_context_chars_budget_like_first_turn() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;
    let seat = seed_seat(&su).await;

    let pad = "가".repeat(180);
    let old_markers = [
        "CAP-7368-OLD-01",
        "CAP-7368-OLD-02",
        "CAP-7368-OLD-03",
        "CAP-7368-OLD-04",
    ];
    for marker in old_markers {
        post_message(
            &wp,
            &seat,
            seat.human_id,
            &format!("{marker} {pad}"),
            None,
            false,
        )
        .await;
    }
    let keep_marker = "CAP-7368-RECENT-06";
    post_message(
        &wp,
        &seat,
        seat.human_id,
        &format!("CAP-7368-RECENT-05 {pad}"),
        None,
        false,
    )
    .await;
    post_message(
        &wp,
        &seat,
        seat.human_id,
        &format!("최신 맥락 {keep_marker}"),
        None,
        false,
    )
    .await;

    let trigger_marker = "CAP-7368-TRIGGER";
    let (run_id, _) = enqueue_first_turn_mention(
        &wp,
        &seat,
        &format!("@hermes 상한 점검 {trigger_marker}"),
        30,
    )
    .await;

    // Budget fits the recent lines + trigger + tool cards, not the four 180-char old lines.
    let cap = 260;
    let provider = Arc::new(
        MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
    );
    let worker = build_worker(Arc::clone(&provider), worker_config(30, cap)).await;

    worker.drain_once().await.expect("first drain");
    assert_eq!(run_status(&su, run_id).await, "awaiting_approval");
    let first_msgs = &provider.calls()[0].messages;
    assert_eq!(
        count_occurrences(first_msgs, old_markers[0]),
        0,
        "first turn drops oldest line outside max_context_chars"
    );
    assert!(count_occurrences(first_msgs, keep_marker) >= 1);
    assert!(count_occurrences(first_msgs, trigger_marker) >= 1);

    approve_and_enqueue_resume(&app, &su, &seat, run_id).await;
    worker.drain_once().await.expect("resume drain");
    assert_eq!(run_status(&su, run_id).await, "succeeded");

    let resumed_msgs = &provider.calls()[1].messages;
    assert_eq!(
        count_occurrences(resumed_msgs, old_markers[0]),
        0,
        "resumed turn must drop oldest line outside max_context_chars"
    );
    assert!(
        count_occurrences(resumed_msgs, keep_marker) >= 1,
        "resumed turn must keep newest line inside budget: {resumed_msgs:?}"
    );
    assert!(
        count_occurrences(resumed_msgs, trigger_marker) >= 1,
        "resumed turn must preserve the trigger under budget trim"
    );
    assert!(
        resumed_msgs.last().is_some_and(|m| m
            .content
            .starts_with(&format!("Tool result ({WORK_SESSION_END}):"))),
        "tool result remains the last line"
    );
}

/// Acceptance 2 · 3 (two negatives + positive):
/// While waiting for approval:
/// - one line is deleted (`state = 'deleted', deleted_at = now()`), and
/// - the agent's channel read tier is narrowed from `history` (③) to `mention_thread` (①)
///   (and in a second specimen, fully revoked).
/// On resume, the deleted line and the read-revoked lines appear **0 times**, while the
/// remaining readable lines in the same specimen are still present.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7368_resumed_reply_drops_deleted_and_read_tier_revoked_lines_while_keeping_readable_lines(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;

    for revoke_mode in ["narrow_to_mention_thread", "revoke_grant"] {
        let seat = seed_seat(&su).await;

        let deleted_marker = format!("DEL-7368-{revoke_mode}");
        let revoked_a = format!("REV-A-7368-{revoke_mode}");
        let revoked_b = format!("REV-B-7368-{revoke_mode}");
        let keep_call = format!("KEEP-CALL-7368-{revoke_mode}");
        let keep_reply_1 = format!("KEEP-R1-7368-{revoke_mode}");
        let keep_reply_2 = format!("KEEP-R2-7368-{revoke_mode}");
        let trigger_marker = format!("TRIG-7368-{revoke_mode}");

        // 1. Deleted while waiting for approval.
        let (deleted_id, _) =
            post_message(&wp, &seat, seat.human_id, &deleted_marker, None, false).await;
        // 2 & 3. Ordinary channel lines (not a mention thread) — readable under ③, hidden under ①/revoked.
        post_message(&wp, &seat, seat.human_id, &revoked_a, None, false).await;
        post_message(&wp, &seat, seat.human_id, &revoked_b, None, false).await;
        // 4, 5, 6. An earlier valid call of this agent and its two thread replies — stay readable under ①.
        let (prior_call_id, _) =
            post_message(&wp, &seat, seat.human_id, &keep_call, None, true).await;
        sqlx::query(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, \
                trigger_message_id, status) VALUES ($1, $2, $3, $4, 'succeeded')",
        )
        .bind(seat.workspace_id)
        .bind(seat.agent_id)
        .bind(seat.channel_id)
        .bind(prior_call_id)
        .execute(&su)
        .await
        .expect("prior call run");
        post_message(
            &wp,
            &seat,
            seat.human_id,
            &keep_reply_1,
            Some(prior_call_id),
            false,
        )
        .await;
        post_message(
            &wp,
            &seat,
            seat.human_id,
            &keep_reply_2,
            Some(prior_call_id),
            false,
        )
        .await;

        let (run_id, _) = enqueue_first_turn_mention(
            &wp,
            &seat,
            &format!("@hermes 권한 변화 점검 {trigger_marker}"),
            30,
        )
        .await;

        let provider = Arc::new(
            MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
        );
        let worker = build_worker(Arc::clone(&provider), worker_config(30, 24_000)).await;

        // First turn under ③ (`history`): all six lines + trigger are visible.
        worker.drain_once().await.expect("first drain");
        assert_eq!(run_status(&su, run_id).await, "awaiting_approval");
        let first_msgs = &provider.calls()[0].messages;
        for marker in [
            &deleted_marker,
            &revoked_a,
            &revoked_b,
            &keep_call,
            &keep_reply_1,
            &keep_reply_2,
            &trigger_marker,
        ] {
            assert!(
                count_occurrences(first_msgs, marker) >= 1,
                "[{revoke_mode}] first turn under ③ must see {marker}"
            );
        }

        // While awaiting approval: delete one message AND narrow/revoke the read grant.
        sqlx::query(
            "UPDATE message SET state = 'deleted', deleted_at = now() \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(seat.workspace_id)
        .bind(deleted_id)
        .execute(&su)
        .await
        .expect("delete message during approval wait");

        if revoke_mode == "narrow_to_mention_thread" {
            sqlx::query(
                "UPDATE agent_channel_read_grant SET tier = 'mention_thread' \
                  WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
                    AND revoked_at IS NULL",
            )
            .bind(seat.workspace_id)
            .bind(seat.channel_id)
            .bind(seat.agent_id)
            .execute(&su)
            .await
            .expect("narrow read tier");
        } else {
            sqlx::query(
                "UPDATE agent_channel_read_grant SET revoked_at = now() \
                  WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
                    AND revoked_at IS NULL",
            )
            .bind(seat.workspace_id)
            .bind(seat.channel_id)
            .bind(seat.agent_id)
            .execute(&su)
            .await
            .expect("revoke read tier");
        }

        approve_and_enqueue_resume(&app, &su, &seat, run_id).await;
        worker.drain_once().await.expect("resume drain");
        assert_eq!(run_status(&su, run_id).await, "succeeded");

        let resumed_msgs = &provider.calls()[1].messages;

        // Negative 1: deleted line is 0 occurrences.
        assert_eq!(
            count_occurrences(resumed_msgs, &deleted_marker),
            0,
            "[{revoke_mode}] deleted line must not appear in resumed context"
        );
        // Negative 2: read-revoked lines are 0 occurrences.
        assert_eq!(
            count_occurrences(resumed_msgs, &revoked_a),
            0,
            "[{revoke_mode}] read-revoked line A must not appear in resumed context"
        );
        assert_eq!(
            count_occurrences(resumed_msgs, &revoked_b),
            0,
            "[{revoke_mode}] read-revoked line B must not appear in resumed context"
        );
        // Positive: remaining readable lines in the same specimen are still present.
        for kept in [&keep_call, &keep_reply_1, &keep_reply_2, &trigger_marker] {
            assert!(
                count_occurrences(resumed_msgs, kept) >= 1,
                "[{revoke_mode}] readable line {kept} must remain in resumed context: {resumed_msgs:?}"
            );
        }
        assert!(
            resumed_msgs.last().is_some_and(|m| m
                .content
                .starts_with(&format!("Tool result ({WORK_SESSION_END}):"))),
            "[{revoke_mode}] tool result stays the last line"
        );
    }
}

/// Acceptance 4 (negatives):
/// Team memory is re-evaluated through the same serving path on resume:
/// - if workspace memory is turned off while waiting for approval → 0 memory lines,
/// - if the channel is excluded from memory while waiting for approval → 0 memory lines,
/// while the live six-line conversation, system prompt and final tool result still ride.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7368_resumed_reply_re_evaluates_memory_when_disabled_or_channel_excluded() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;

    for switch_case in ["workspace_disabled", "channel_excluded"] {
        let seat = seed_seat(&su).await;
        let digest_marker = format!("DIGEST-7368-{switch_case}");
        write_old_digest(&wp, &seat, 4, &format!("과거 결정: {digest_marker}")).await;

        let line_markers: Vec<String> = (1..=6)
            .map(|n| format!("MEMCASE-7368-{switch_case}-L{n}"))
            .collect();
        for marker in &line_markers {
            post_message(&wp, &seat, seat.human_id, marker, None, false).await;
        }
        let (run_id, _) = enqueue_first_turn_mention(
            &wp,
            &seat,
            &format!("@hermes 기억 스위치 점검 {switch_case}"),
            10,
        )
        .await;

        let provider = Arc::new(
            MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
        );
        let worker = build_worker(Arc::clone(&provider), worker_config(10, 24_000)).await;

        // Turn 1: memory block is served before the switch flips.
        worker.drain_once().await.expect("first drain");
        assert_eq!(run_status(&su, run_id).await, "awaiting_approval");
        let first_msgs = &provider.calls()[0].messages;
        let first_mem = memory_system_block(first_msgs)
            .expect("first turn must serve memory before switch flip");
        assert!(first_mem.contains(&digest_marker));

        // Flip memory switch while waiting for approval.
        if switch_case == "workspace_disabled" {
            sqlx::query(
                "INSERT INTO mem_settings (workspace_id, scope, channel_id, member_id, enabled, paused, excluded) \
                 VALUES ($1, 'workspace', NULL, NULL, false, false, false)",
            )
            .bind(seat.workspace_id)
            .execute(&su)
            .await
            .expect("disable workspace memory");
        } else {
            sqlx::query(
                "INSERT INTO mem_settings (workspace_id, scope, channel_id, member_id, enabled, paused, excluded) \
                 VALUES ($1, 'channel', $2, NULL, true, false, true)",
            )
            .bind(seat.workspace_id)
            .bind(seat.channel_id)
            .execute(&su)
            .await
            .expect("exclude channel from memory");
        }

        approve_and_enqueue_resume(&app, &su, &seat, run_id).await;
        worker.drain_once().await.expect("resume drain");
        assert_eq!(run_status(&su, run_id).await, "succeeded");

        let resumed_msgs = &provider.calls()[1].messages;
        assert_eq!(
            count_occurrences(resumed_msgs, &digest_marker),
            0,
            "[{switch_case}] memory digest must not ride once switched off / excluded"
        );
        assert!(
            memory_system_block(resumed_msgs).is_none(),
            "[{switch_case}] no <기억 참고자료> block may appear on resume"
        );
        for marker in &line_markers {
            assert!(
                count_occurrences(resumed_msgs, marker) >= 1,
                "[{switch_case}] conversation line {marker} still rides on resume"
            );
        }
        assert!(
            resumed_msgs
                .first()
                .is_some_and(|m| m.role == "system" && m.content.contains(AGENT_BASE_PROMPT)),
            "[{switch_case}] system prompt still rides on resume"
        );
        assert!(
            resumed_msgs.last().is_some_and(|m| m
                .content
                .starts_with(&format!("Tool result ({WORK_SESSION_END}):"))),
            "[{switch_case}] tool result stays the last line"
        );
    }
}

async fn message_count(su: &PgPool, channel_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id = $1")
        .bind(channel_id)
        .fetch_one(su)
        .await
        .expect("message count")
}

/// While the approval waited, the agent left the channel, was suspended, or was deleted. After the
/// approval the resumed job must stop before it re-reads the window, prompt or memory, runs the
/// approved tool or calls the model: no second model call, no new message, the run ends `failed`
/// and the job `failed`. The member-and-active case is the positive control (the other tests here).
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7368_resumed_run_stops_before_any_read_tool_or_model_call_when_agent_left_was_suspended_or_deleted(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;

    for case in ["left_channel", "suspended", "deleted"] {
        let seat = seed_seat(&su).await;
        for n in 1..=3 {
            post_message(
                &wp,
                &seat,
                seat.human_id,
                &format!("RETRACTED-7368-{case}-L{n}"),
                None,
                false,
            )
            .await;
        }
        let (run_id, _) =
            enqueue_first_turn_mention(&wp, &seat, &format!("@hermes 종료 점검 {case}"), 10).await;
        let provider = Arc::new(
            MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
        );
        let worker = build_worker(Arc::clone(&provider), worker_config(10, 24_000)).await;
        worker.drain_once().await.expect("first drain");
        assert_eq!(run_status(&su, run_id).await, "awaiting_approval", "{case}");
        assert_eq!(provider.calls().len(), 1, "{case}");

        approve_and_enqueue_resume(&app, &su, &seat, run_id).await;

        // The change lands between the approval and the worker picking the job up.
        let (sql, label) = match case {
            "left_channel" => (
                "UPDATE membership SET left_at = now() \
                  WHERE workspace_id = $1 AND channel_id = $3 AND member_id = $2",
                "left",
            ),
            "suspended" => (
                "UPDATE member SET status = 'suspended' \
                  WHERE workspace_id = $1 AND id = $2 AND $3::uuid IS NOT NULL",
                "suspended",
            ),
            _ => (
                "UPDATE member SET status = 'deleted', deleted_at = now() \
                  WHERE workspace_id = $1 AND id = $2 AND $3::uuid IS NOT NULL",
                "deleted",
            ),
        };
        sqlx::query(sql)
            .bind(seat.workspace_id)
            .bind(seat.agent_id)
            .bind(seat.channel_id)
            .execute(&su)
            .await
            .unwrap_or_else(|e| panic!("{label}: {e}"));

        let messages_before = message_count(&su, seat.channel_id).await;
        worker.drain_once().await.expect("resume drain");

        assert_eq!(
            provider.calls().len(),
            1,
            "{case}: the resumed job must not call the model"
        );
        assert_eq!(
            message_count(&su, seat.channel_id).await,
            messages_before,
            "{case}: no tool result, answer or failure notice may land in the channel"
        );
        assert_eq!(run_status(&su, run_id).await, "failed", "{case}");
        let reason: Option<String> =
            sqlx::query_scalar("SELECT error->>'reason' FROM agent_run WHERE id = $1")
                .bind(run_id)
                .fetch_one(&su)
                .await
                .expect("run error");
        assert_eq!(
            reason.as_deref(),
            Some("run missing or agent ineligible"),
            "{case}"
        );
        let job_status: String = sqlx::query_scalar(
            "SELECT status::text FROM outbox \
              WHERE workspace_id = $1 AND kind = 'agent_job' AND method = $2",
        )
        .bind(seat.workspace_id)
        .bind(RESUME_APPROVAL_JOB_METHOD)
        .fetch_one(&su)
        .await
        .expect("resume job status");
        assert_eq!(job_status, "failed", "{case}");
    }
}

/// A resume in a DM room: the window re-read now runs as the worker role, so every table only a DM
/// room consults (`dm_agent_admission`, `membership`, `member`) must be readable by it and the
/// admission floor must hold.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7368_resumed_reply_continues_in_a_dm_room_under_the_worker_role() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;
    let mut seat = seed_seat(&su).await;

    let dm = Uuid::new_v4();
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, dm_key) VALUES ($1, $2, 'dm', $3)")
        .bind(dm)
        .bind(seat.workspace_id)
        .bind(format!("dm-{}", dm.simple()))
        .execute(&su)
        .await
        .expect("dm channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(dm)
        .bind(seat.workspace_id)
        .execute(&su)
        .await
        .expect("dm seq");
    for member in [seat.human_id, seat.agent_id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(seat.workspace_id)
        .bind(dm)
        .bind(member)
        .execute(&su)
        .await
        .expect("dm membership");
    }
    seat.channel_id = dm;

    let pre_marker = "DM-7368-BEFORE-ADMISSION";
    post_message(&wp, &seat, seat.human_id, pre_marker, None, false).await;
    let (request_id, _) = post_message(
        &wp,
        &seat,
        seat.human_id,
        "DM-7368-ADMISSION-REQUEST",
        None,
        false,
    )
    .await;
    sqlx::query(
        "INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, \
            trigger_message_id, required_human_ids, expires_at, admitted_at, admitted_after_seq) \
         SELECT $1, $2, $3, $4, $5, ARRAY[$4::uuid], now() + interval '15 minutes', \
                clock_timestamp(), last_seq FROM channel_seq WHERE channel_id = $2",
    )
    .bind(seat.workspace_id)
    .bind(dm)
    .bind(seat.agent_id)
    .bind(seat.human_id)
    .bind(request_id)
    .execute(&su)
    .await
    .expect("admission");
    sqlx::query("UPDATE channel SET dm_key = 'admitted:' || id::text WHERE id = $1")
        .bind(dm)
        .execute(&su)
        .await
        .expect("dm key");

    let after_markers = ["DM-7368-AFTER-01", "DM-7368-AFTER-02", "DM-7368-AFTER-03"];
    for marker in after_markers {
        post_message(&wp, &seat, seat.human_id, marker, None, false).await;
    }
    let (run_id, _) = enqueue_first_turn_mention(&wp, &seat, "@hermes DM 종료 점검", 10).await;

    let provider = Arc::new(
        MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
    );
    let worker = build_worker(Arc::clone(&provider), worker_config(10, 24_000)).await;
    worker.drain_once().await.expect("first drain");
    assert_eq!(run_status(&su, run_id).await, "awaiting_approval");

    approve_and_enqueue_resume(&app, &su, &seat, run_id).await;
    worker.drain_once().await.expect("resume drain");
    assert_eq!(run_status(&su, run_id).await, "succeeded");

    let calls = provider.calls();
    assert_eq!(calls.len(), 2, "first turn + resumed turn");
    let first = &calls[0].messages;
    let resumed = &calls[1].messages;
    for marker in after_markers {
        assert!(
            count_occurrences(first, marker) >= 1,
            "first turn: {marker}"
        );
        assert!(
            count_occurrences(resumed, marker) >= 1,
            "resumed DM turn must carry {marker}: {resumed:?}"
        );
    }
    assert_eq!(
        count_occurrences(resumed, pre_marker),
        count_occurrences(first, pre_marker),
        "the resumed window must honour the DM admission floor exactly as the first turn does"
    );
    assert_eq!(count_occurrences(resumed, pre_marker), 0);
}

/// Helper: enqueue a first-turn mention as `author_id` over `app` with `REQUEST_HUMAN_MEMBER`
/// bound, matching `momo-server`'s real first-turn path (including `dm_leave_history_floor` RLS).
async fn enqueue_first_turn_mention_as_human(
    app: &PgPool,
    seat: &Seat,
    author_id: Uuid,
    body: &str,
    root_id: Option<Uuid>,
    context_max_messages: i64,
) -> (Uuid, Uuid) {
    let ws = seat.workspace_id;
    let channel_id = seat.channel_id;
    let agent_id = seat.agent_id;
    let body_owned = body.to_string();
    momo_db::tenant::REQUEST_HUMAN_MEMBER
        .scope(
            author_id,
            with_tenant_tx(app, ws, move |conn| {
                Box::pin(async move {
                    let sent = send_message_in_tx(
                        conn,
                        ws,
                        NewMessage {
                            channel_id,
                            author_member_id: author_id,
                            message_type: MessageType::Text,
                            body: Some(body_owned.clone()),
                            props: json!({"mention_member_ids": [agent_id.to_string().to_uppercase()]}),
                            root_id,
                            reply_to_id: None,
                            client_msg_id: None,
                            run_id: None,
                            hlc_ts: None,
                            hlc_count: None,
                        },
                    )
                    .await?;
                    let trigger_id = sent.message.id;
                    let trigger_seq = sent.message.seq;
                    let candidates = load_mention_candidates_in_tx(conn, ws, channel_id).await?;
                    let agent = candidates
                        .iter()
                        .find(|c| c.member_id == agent_id)
                        .expect("agent mention candidate");
                    let routing = resolve_mention_routing(agent, None).expect("routing");
                    let trigger = MentionTrigger {
                        workspace_id: ws,
                        channel_id,
                        message_id: trigger_id,
                        message_seq: trigger_seq,
                        author_member_id: author_id,
                        body: &body_owned,
                        hlc_ts: Utc::now().timestamp_millis(),
                    };
                    let run_trigger = RunTrigger::Mention {
                        message_id: trigger_id,
                        agent_member_id: agent_id,
                    };
                    let idempotency_key = run_trigger.idempotency_key();
                    let created = create_agent_run_in_tx(
                        conn,
                        ws,
                        NewAgentRun {
                            channel_id,
                            trigger: run_trigger,
                            parent_run_id: None,
                            max_steps: agent.max_run_steps,
                            depth: 0,
                            input: mention_run_input(
                                &trigger,
                                agent_id,
                                &idempotency_key,
                                None,
                                0,
                                None,
                            ),
                        },
                    )
                    .await?;
                    let window = agent_context_window_for_member_in_tx(
                        conn,
                        channel_id,
                        trigger_id,
                        context_max_messages,
                        Some(agent_id),
                    )
                    .await?;
                    let payload = mention_job_payload(
                        &trigger,
                        agent,
                        &routing,
                        created.id,
                        &window,
                        0,
                        "worker",
                    );
                    emit_outbox(
                        conn,
                        ws,
                        OutboxKind::AgentJob,
                        "publish",
                        &payload,
                        Some(agent_id),
                    )
                    .await
                    .map_err(momo_db::DbError::from)?;
                    Ok((created.id, trigger_id))
                })
            }),
        )
        .await
        .expect("enqueue first turn as human")
}

/// #7398 AC-1:
/// 1) `agent_context_window_for_member_in_tx` enforces the current workspace explicitly in SQL so
///    even a `BYPASSRLS` (`momo_worker`) query with a foreign workspace's channel_id returns 0
///    rows (both top-level and thread paths), while its own workspace returns the rows (control).
/// 2) `hydrate_resume_context` uses the locked `agent_run` row's `channel_id` and `agent_member_id`
///    rather than the job payload's fields, so tampering a `resume_approval` payload to point at a
///    foreign workspace's channel OR another channel/agent in the same workspace reads 0 lines from
///    the tampered target and uses the locked run's real channel and agent.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7398_resumed_window_uses_locked_run_and_workspace_scope() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;

    let seat_a = seed_seat(&su).await;
    let seat_b = seed_seat(&su).await;

    let foreign_top_marker = "FOREIGN-WS-TOP-7398";
    let foreign_root_marker = "FOREIGN-WS-THREAD-ROOT-7398";
    let foreign_reply_marker = "FOREIGN-WS-THREAD-REPLY-7398";
    let (foreign_top_id, _) = post_message(
        &wp,
        &seat_b,
        seat_b.human_id,
        foreign_top_marker,
        None,
        false,
    )
    .await;
    let (foreign_root_id, _) = post_message(
        &wp,
        &seat_b,
        seat_b.human_id,
        foreign_root_marker,
        None,
        false,
    )
    .await;
    let (foreign_reply_id, _) = post_message(
        &wp,
        &seat_b,
        seat_b.human_id,
        foreign_reply_marker,
        Some(foreign_root_id),
        false,
    )
    .await;

    let own_marker_1 = "LOCKED-ROOM-7398-L1";
    let own_marker_2 = "LOCKED-ROOM-7398-L2";
    let (own_msg_id, _) =
        post_message(&wp, &seat_a, seat_a.human_id, own_marker_1, None, false).await;
    post_message(&wp, &seat_a, seat_a.human_id, own_marker_2, None, false).await;

    // --- Part 1: Direct SQL workspace guard under BYPASSRLS `momo_worker` ---
    let (ws_a, ch_a, agent_a) = (seat_a.workspace_id, seat_a.channel_id, seat_a.agent_id);
    let (ws_b, ch_b, agent_b) = (seat_b.workspace_id, seat_b.channel_id, seat_b.agent_id);

    let (foreign_top_from_a, foreign_thread_from_a, own_from_a) =
        with_tenant_tx(&wp, ws_a, move |conn| {
            Box::pin(async move {
                let top = agent_context_window_for_member_in_tx(
                    conn,
                    ch_b,
                    foreign_top_id,
                    20,
                    Some(agent_b),
                )
                .await?;
                let thread = agent_context_window_for_member_in_tx(
                    conn,
                    ch_b,
                    foreign_reply_id,
                    20,
                    Some(agent_b),
                )
                .await?;
                let own = agent_context_window_for_member_in_tx(
                    conn,
                    ch_a,
                    own_msg_id,
                    20,
                    Some(agent_a),
                )
                .await?;
                Ok((top, thread, own))
            })
        })
        .await
        .expect("workspace-scoped window queries in ws_a");

    assert!(
        foreign_top_from_a.is_empty(),
        "negative: foreign workspace channel must return 0 rows under BYPASSRLS worker: {foreign_top_from_a:?}"
    );
    assert!(
        foreign_thread_from_a.is_empty(),
        "negative: foreign workspace thread channel must return 0 rows under BYPASSRLS worker: {foreign_thread_from_a:?}"
    );
    let own_json = serde_json::to_string(&own_from_a).unwrap();
    assert!(
        own_json.contains(own_marker_1) && own_json.contains(own_marker_2),
        "positive control: own workspace channel returns its messages: {own_json}"
    );

    let foreign_in_own_ws = with_tenant_tx(&wp, ws_b, move |conn| {
        Box::pin(async move {
            agent_context_window_for_member_in_tx(conn, ch_b, foreign_reply_id, 20, Some(agent_b))
                .await
        })
    })
    .await
    .expect("positive control in ws_b");
    let foreign_in_own_json = serde_json::to_string(&foreign_in_own_ws).unwrap();
    assert!(
        foreign_in_own_json.contains(foreign_top_marker)
            && foreign_in_own_json.contains(foreign_root_marker)
            && foreign_in_own_json.contains(foreign_reply_marker),
        "positive control: ws_b reads its own channel normally: {foreign_in_own_json}"
    );

    // --- Part 2: Tampered resume payload with foreign workspace channel_id ---
    let (run_foreign, _) =
        enqueue_first_turn_mention(&wp, &seat_a, "@hermes 다른 공간 채널 변조 점검", 20).await;
    let provider_foreign = Arc::new(
        MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
    );
    let worker_foreign =
        build_worker(Arc::clone(&provider_foreign), worker_config(20, 24_000)).await;
    worker_foreign.drain_once().await.expect("first drain");
    assert_eq!(run_status(&su, run_foreign).await, "awaiting_approval");

    approve_and_enqueue_resume(&app, &su, &seat_a, run_foreign).await;
    sqlx::query(
        "UPDATE outbox \
            SET payload = jsonb_set(payload, '{channel_id}', to_jsonb($2::text)) \
          WHERE workspace_id = $1 AND kind = 'agent_job' \
            AND method = $3 AND status = 'pending'",
    )
    .bind(ws_a)
    .bind(ch_b.to_string())
    .bind(RESUME_APPROVAL_JOB_METHOD)
    .execute(&su)
    .await
    .expect("tamper resume payload channel_id to foreign workspace");

    worker_foreign
        .drain_once()
        .await
        .expect("resume drain with foreign channel_id");
    assert_eq!(run_status(&su, run_foreign).await, "succeeded");
    let resumed_foreign = &provider_foreign.calls()[1].messages;
    assert_eq!(
        count_occurrences(resumed_foreign, foreign_top_marker),
        0,
        "foreign workspace top message must never appear on resume"
    );
    assert_eq!(
        count_occurrences(resumed_foreign, foreign_root_marker),
        0,
        "foreign workspace thread message must never appear on resume"
    );
    assert!(
        count_occurrences(resumed_foreign, own_marker_1) >= 1
            && count_occurrences(resumed_foreign, own_marker_2) >= 1,
        "resume must read the locked run's own channel instead of the tampered payload channel_id"
    );

    // --- Part 3: Tampered resume payload with same-workspace other channel & other agent ---
    // Create a second channel in ws_a (where agent_a ALSO sits with history tier) and a second
    // active agent with a distinct system prompt, so ONLY using the locked run row blocks them.
    let other_ch_a = Uuid::new_v4();
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(other_ch_a)
        .bind(ws_a)
        .bind(format!(
            "c7398-other-{}",
            &other_ch_a.simple().to_string()[..8]
        ))
        .execute(&su)
        .await
        .expect("other channel in ws_a");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(other_ch_a)
        .bind(ws_a)
        .execute(&su)
        .await
        .expect("other channel_seq");
    for member in [seat_a.human_id, agent_a] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws_a)
        .bind(other_ch_a)
        .bind(member)
        .execute(&su)
        .await
        .expect("other channel membership");
    }
    sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4)",
    )
    .bind(ws_a)
    .bind(other_ch_a)
    .bind(agent_a)
    .bind(seat_a.human_id)
    .execute(&su)
    .await
    .expect("other channel history grant");

    let other_room_marker = "OTHER-ROOM-SAME-WS-7398";
    let other_room_seat = Seat {
        workspace_id: ws_a,
        human_id: seat_a.human_id,
        agent_id: agent_a,
        channel_id: other_ch_a,
    };
    post_message(
        &wp,
        &other_room_seat,
        seat_a.human_id,
        other_room_marker,
        None,
        false,
    )
    .await;

    let other_agent_a = Uuid::new_v4();
    let other_agent_prompt = "OTHER-AGENT-PROMPT-7398: 다른 에이전트 지시문";
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', 'other-agent', $3)",
    )
    .bind(other_agent_a)
    .bind(ws_a)
    .bind(format!(
        "other-{}",
        &other_agent_a.simple().to_string()[..8]
    ))
    .execute(&su)
    .await
    .expect("other agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, system_prompt, \
                            max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', $3, 4, 20)",
    )
    .bind(other_agent_a)
    .bind(ws_a)
    .bind(other_agent_prompt)
    .execute(&su)
    .await
    .expect("other agent row");
    for ch in [ch_a, other_ch_a] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws_a)
        .bind(ch)
        .bind(other_agent_a)
        .execute(&su)
        .await
        .expect("other agent membership");
    }

    let (run_same_ws, _) = enqueue_first_turn_mention(
        &wp,
        &seat_a,
        "@hermes 같은 공간 채널·에이전트 변조 점검",
        20,
    )
    .await;
    let provider_same = Arc::new(
        MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
    );
    let worker_same = build_worker(Arc::clone(&provider_same), worker_config(20, 24_000)).await;
    worker_same.drain_once().await.expect("first drain");
    assert_eq!(run_status(&su, run_same_ws).await, "awaiting_approval");

    approve_and_enqueue_resume(&app, &su, &seat_a, run_same_ws).await;
    sqlx::query(
        "UPDATE outbox \
            SET payload = jsonb_set( \
                  jsonb_set(payload, '{channel_id}', to_jsonb($2::text)), \
                  '{agent_member_id}', to_jsonb($3::text) \
                ) \
          WHERE workspace_id = $1 AND kind = 'agent_job' \
            AND method = $4 AND status = 'pending'",
    )
    .bind(ws_a)
    .bind(other_ch_a.to_string())
    .bind(other_agent_a.to_string())
    .bind(RESUME_APPROVAL_JOB_METHOD)
    .execute(&su)
    .await
    .expect("tamper resume payload channel_id and agent_member_id");

    worker_same
        .drain_once()
        .await
        .expect("resume drain with tampered channel and agent");
    assert_eq!(run_status(&su, run_same_ws).await, "succeeded");

    let resumed_same = &provider_same.calls()[1].messages;
    assert_eq!(
        count_occurrences(resumed_same, other_room_marker),
        0,
        "negative: tampered payload.channel_id must not steer resume window to another channel"
    );
    assert_eq!(
        count_occurrences(resumed_same, other_agent_prompt),
        0,
        "negative: tampered payload.agent_member_id must not load another agent's prompt"
    );
    assert!(
        count_occurrences(resumed_same, own_marker_1) >= 1,
        "positive control: locked run's real channel rides on resume"
    );
    assert!(
        resumed_same
            .first()
            .is_some_and(|m| m.role == "system" && m.content.contains(AGENT_BASE_PROMPT)),
        "positive control: locked run's real agent prompt rides on resume"
    );
}

/// #7398 AC-2 (ADR-0219):
/// A resumed turn enforces `membership.history_from_seq` with the exact same lower bound as the
/// first turn:
/// - Member WITH `history_from_seq`: pre-floor lines are 0 on both first turn and resumed turn
///   (main flow and thread-reply paths), while lines at/after `history_from_seq` ride.
/// - Member WITHOUT `history_from_seq` in the same channel (positive control): both pre-floor and
///   post-floor lines ride on first turn and resumed turn.
/// - Active human guest WITH `history_from_seq` in the channel: a non-guest member's resumed turn
///   also respects the room's guest floor (ADR-0219 audience floor).
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7398_resumed_reply_respects_membership_history_from_seq_like_first_turn() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;

    let seat = seed_seat(&su).await;
    let member_full = seat.human_id;
    let member_floored = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', '하한멤버', $3)",
    )
    .bind(member_floored)
    .bind(seat.workspace_id)
    .bind(format!("hf-{}", &member_floored.simple().to_string()[..8]))
    .execute(&su)
    .await
    .expect("floored member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(seat.workspace_id)
    .bind(member_floored)
    .execute(&su)
    .await
    .expect("floored member workspace_membership");
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(seat.workspace_id)
        .bind(seat.channel_id)
        .bind(member_floored)
        .execute(&su)
        .await
        .expect("floored member channel membership");

    let pre_1 = "FLOOR-7398-PRE-01";
    let pre_2 = "FLOOR-7398-PRE-02";
    let post_1 = "FLOOR-7398-POST-01";
    let post_2 = "FLOOR-7398-POST-02";

    post_message(&wp, &seat, member_full, pre_1, None, false).await;
    post_message(&wp, &seat, member_full, pre_2, None, false).await;
    let (post_root_id, floor_seq) =
        post_message(&wp, &seat, member_full, post_1, None, false).await;
    post_message(&wp, &seat, member_full, post_2, Some(post_root_id), false).await;

    sqlx::query(
        "UPDATE membership SET history_from_seq = $3 \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $4",
    )
    .bind(seat.workspace_id)
    .bind(seat.channel_id)
    .bind(floor_seq)
    .bind(member_floored)
    .execute(&su)
    .await
    .expect("set history_from_seq on member_floored");

    // --- Subcase A: member WITH history_from_seq (main flow AND thread-reply branches) ---
    for (case, root) in [("main_flow", None), ("thread_reply", Some(post_root_id))] {
        let (run_id, _) = enqueue_first_turn_mention_as_human(
            &app,
            &seat,
            member_floored,
            &format!("@hermes 시작점 점검 {case}"),
            root,
            20,
        )
        .await;
        let provider = Arc::new(
            MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
        );
        let worker = build_worker(Arc::clone(&provider), worker_config(20, 24_000)).await;
        worker.drain_once().await.expect("first drain");
        assert_eq!(run_status(&su, run_id).await, "awaiting_approval", "{case}");

        let first_msgs = &provider.calls()[0].messages;
        assert_eq!(
            count_occurrences(first_msgs, pre_1),
            0,
            "{case}: first turn must hide {pre_1}"
        );
        assert_eq!(
            count_occurrences(first_msgs, pre_2),
            0,
            "{case}: first turn must hide {pre_2}"
        );
        assert!(
            count_occurrences(first_msgs, post_1) >= 1,
            "{case}: first turn must include exact floor boundary {post_1}"
        );

        approve_and_enqueue_resume(&app, &su, &seat, run_id).await;
        worker.drain_once().await.expect("resume drain");
        assert_eq!(run_status(&su, run_id).await, "succeeded", "{case}");

        let resumed_msgs = &provider.calls()[1].messages;
        assert_eq!(
            count_occurrences(resumed_msgs, pre_1),
            0,
            "{case}: resumed turn must hide {pre_1} below history_from_seq"
        );
        assert_eq!(
            count_occurrences(resumed_msgs, pre_2),
            0,
            "{case}: resumed turn must hide {pre_2} below history_from_seq"
        );
        assert!(
            count_occurrences(resumed_msgs, post_1) >= 1,
            "{case}: resumed turn must keep exact floor boundary {post_1}"
        );
        assert!(
            count_occurrences(resumed_msgs, post_2) >= 1,
            "{case}: resumed turn must keep post-floor {post_2}"
        );
    }

    // --- Subcase B: member WITHOUT history_from_seq in the same channel (positive control) ---
    let (run_full, _) = enqueue_first_turn_mention_as_human(
        &app,
        &seat,
        member_full,
        "@hermes 시작점 없는 멤버 대조",
        None,
        20,
    )
    .await;
    let provider_full = Arc::new(
        MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
    );
    let worker_full = build_worker(Arc::clone(&provider_full), worker_config(20, 24_000)).await;
    worker_full.drain_once().await.expect("first drain");
    assert_eq!(run_status(&su, run_full).await, "awaiting_approval");

    approve_and_enqueue_resume(&app, &su, &seat, run_full).await;
    worker_full.drain_once().await.expect("resume drain");
    assert_eq!(run_status(&su, run_full).await, "succeeded");

    for (turn_label, msgs) in [
        ("first", &provider_full.calls()[0].messages),
        ("resumed", &provider_full.calls()[1].messages),
    ] {
        for marker in [pre_1, pre_2, post_1, post_2] {
            assert!(
                count_occurrences(msgs, marker) >= 1,
                "positive control ({turn_label}): member without history_from_seq must see {marker}"
            );
        }
    }

    // --- Subcase C: active human guest with history_from_seq in the room (ADR-0219) ---
    let guest_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', '게스트', $3)",
    )
    .bind(guest_id)
    .bind(seat.workspace_id)
    .bind(format!("g-{}", &guest_id.simple().to_string()[..8]))
    .execute(&su)
    .await
    .expect("guest member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'guest')",
    )
    .bind(seat.workspace_id)
    .bind(guest_id)
    .execute(&su)
    .await
    .expect("guest workspace_membership");
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role, history_from_seq) \
         VALUES ($1, $2, $3, 'guest', $4)",
    )
    .bind(seat.workspace_id)
    .bind(seat.channel_id)
    .bind(guest_id)
    .bind(floor_seq)
    .execute(&su)
    .await
    .expect("guest channel membership with floor");

    let (run_guest_room, _) = enqueue_first_turn_mention_as_human(
        &app,
        &seat,
        member_full,
        "@hermes 게스트 청중 하한 점검",
        None,
        20,
    )
    .await;
    let provider_guest = Arc::new(
        MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
    );
    let worker_guest = build_worker(Arc::clone(&provider_guest), worker_config(20, 24_000)).await;
    worker_guest.drain_once().await.expect("first drain");
    assert_eq!(run_status(&su, run_guest_room).await, "awaiting_approval");

    approve_and_enqueue_resume(&app, &su, &seat, run_guest_room).await;
    worker_guest.drain_once().await.expect("resume drain");
    assert_eq!(run_status(&su, run_guest_room).await, "succeeded");

    for (turn_label, msgs) in [
        ("first", &provider_guest.calls()[0].messages),
        ("resumed", &provider_guest.calls()[1].messages),
    ] {
        assert_eq!(
            count_occurrences(msgs, pre_1),
            0,
            "guest audience ({turn_label}): must hide {pre_1}"
        );
        assert_eq!(
            count_occurrences(msgs, pre_2),
            0,
            "guest audience ({turn_label}): must hide {pre_2}"
        );
        assert!(
            count_occurrences(msgs, post_1) >= 1,
            "guest audience ({turn_label}): must keep {post_1}"
        );
    }
}

/// #7398 AC-3:
/// A run cancelled immediately after approval stops at the resume start gate:
/// 0 context/prompt/memory reads, 0 tool executions, 0 model calls, 0 new channel messages,
/// 0 resumed `thinking` rail frames; the run stays `cancelled` and the job settles `done`
/// (`"run cancelled"`). Positive control: an uncancelled approved run continues as before.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn t7398_cancelled_resumed_run_stops_at_start_gate_before_read_tool_or_model() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;

    // --- Negative test: cancelled right after approval ---
    let seat = seed_seat(&su).await;
    for n in 1..=3 {
        post_message(
            &wp,
            &seat,
            seat.human_id,
            &format!("CANCEL-7398-L{n}"),
            None,
            false,
        )
        .await;
    }
    let (run_id, _) =
        enqueue_first_turn_mention(&wp, &seat, "@hermes 승인 직후 취소 점검", 10).await;
    let provider = Arc::new(
        MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
    );
    let worker = build_worker(Arc::clone(&provider), worker_config(10, 24_000)).await;
    worker.drain_once().await.expect("first drain");
    assert_eq!(run_status(&su, run_id).await, "awaiting_approval");
    assert_eq!(provider.calls().len(), 1);

    approve_and_enqueue_resume(&app, &su, &seat, run_id).await;
    assert_eq!(run_status(&su, run_id).await, "queued");

    let ws = seat.workspace_id;
    let cancelled = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            cancel_run_in_tx(
                conn,
                ws,
                run_id,
                &json!({"code": "cancelled", "reason": "human cancelled after approval"}),
            )
            .await
        })
    })
    .await
    .expect("cancel run");
    assert!(cancelled, "queued run after approval must be cancellable");
    assert_eq!(run_status(&su, run_id).await, "cancelled");

    let messages_before = message_count(&su, seat.channel_id).await;
    worker.drain_once().await.expect("cancelled resume drain");

    assert_eq!(
        provider.calls().len(),
        1,
        "cancelled resumed run must make 0 additional model calls"
    );
    assert_eq!(
        message_count(&su, seat.channel_id).await,
        messages_before,
        "cancelled resumed run must not execute the tool or post any message"
    );
    assert_eq!(
        run_status(&su, run_id).await,
        "cancelled",
        "cancelled run status must remain cancelled"
    );
    let (job_status, job_reason): (String, Option<String>) = sqlx::query_as(
        "SELECT status::text, last_error FROM outbox \
          WHERE workspace_id = $1 AND kind = 'agent_job' AND method = $2",
    )
    .bind(seat.workspace_id)
    .bind(RESUME_APPROVAL_JOB_METHOD)
    .fetch_one(&su)
    .await
    .expect("resume outbox row");
    assert_eq!(job_status, "done");
    assert_eq!(job_reason.as_deref(), Some("run cancelled"));

    let resumed_thinking_frames: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload::text LIKE '%thinking:resumed:%'",
    )
    .bind(seat.workspace_id)
    .fetch_one(&su)
    .await
    .expect("thinking:resumed frames");
    assert_eq!(
        resumed_thinking_frames, 0,
        "cancelled resumed run must not publish a thinking:resumed rail frame"
    );

    // --- Positive control: uncancelled approved run continues as before ---
    let seat_ok = seed_seat(&su).await;
    let ok_marker = "UNCANCELLED-7398-LINE";
    post_message(&wp, &seat_ok, seat_ok.human_id, ok_marker, None, false).await;
    let (run_ok, _) =
        enqueue_first_turn_mention(&wp, &seat_ok, "@hermes 취소되지 않은 실행 대조", 10).await;
    let provider_ok = Arc::new(
        MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
    );
    let worker_ok = build_worker(Arc::clone(&provider_ok), worker_config(10, 24_000)).await;
    worker_ok.drain_once().await.expect("first drain");
    assert_eq!(run_status(&su, run_ok).await, "awaiting_approval");

    approve_and_enqueue_resume(&app, &su, &seat_ok, run_ok).await;
    let messages_before_ok = message_count(&su, seat_ok.channel_id).await;
    worker_ok.drain_once().await.expect("resume drain");

    assert_eq!(
        provider_ok.calls().len(),
        2,
        "positive control: uncancelled run continues to model call"
    );
    assert_eq!(run_status(&su, run_ok).await, "succeeded");
    assert!(
        message_count(&su, seat_ok.channel_id).await > messages_before_ok,
        "positive control: tool result and reply land in the channel"
    );
    assert!(
        count_occurrences(&provider_ok.calls()[1].messages, ok_marker) >= 1,
        "positive control: conversation window rides on resume"
    );
}

/// #8096 (ADR-0222 증보 2026-12-23 N4 · NA-8). A resumed turn counts the history start of the person
/// who began the chain where the run itself does not name one: a root begun by 「맡기기」, and a child of
/// a thread-reply root. A chain the server cannot follow resumes with no earlier conversation.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a throwaway pgvector/pg18 database"]
async fn n8096_a_resumed_run_starts_no_earlier_than_the_person_who_began_the_chain() {
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Case {
        WorkRoot { person_starts_late: bool },
        Child,
        UnknownRoot,
    }
    const BEFORE: &str = "BEFORE-8096";
    const AFTER: &str = "AFTER-8096";

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let wp = momo_worker_pool().await;
    settle_residual_worker_jobs(&su).await;

    for (case, before, after) in [
        (
            Case::WorkRoot {
                person_starts_late: false,
            },
            true,
            true,
        ),
        (
            Case::WorkRoot {
                person_starts_late: true,
            },
            false,
            true,
        ),
        (Case::Child, false, true),
        (Case::UnknownRoot, false, false),
    ] {
        let seat = seed_seat(&su).await;
        let (ws, ch, human, agent_id) = (
            seat.workspace_id,
            seat.channel_id,
            seat.human_id,
            seat.agent_id,
        );
        post_message(&wp, &seat, human, BEFORE, None, false).await;
        let (_, from) = post_message(&wp, &seat, human, AFTER, None, false).await;
        if !matches!(
            case,
            Case::WorkRoot {
                person_starts_late: false
            }
        ) {
            sqlx::query(
                "UPDATE membership SET history_from_seq = $3 WHERE channel_id = $1 AND member_id = $2",
            )
            .bind(ch)
            .bind(human)
            .bind(from)
            .execute(&su)
            .await
            .expect("set the person's start");
        }

        let run_id = if case == Case::Child {
            // Another agent, woken by the person's reply, hands the work to the seat's agent.
            let other = Uuid::new_v4();
            for sql in [
                "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
                 VALUES ($1, $2, 'agent', 'active', 'relay', 'relay-' || left($1::text, 8))",
                "INSERT INTO agent (member_id, workspace_id, model, base_url, max_run_steps) \
                 VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 20)",
            ] {
                sqlx::query(sql)
                    .bind(other)
                    .bind(ws)
                    .execute(&su)
                    .await
                    .expect("seed the other agent");
            }
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
            )
            .bind(ws)
            .bind(ch)
            .bind(other)
            .execute(&su)
            .await
            .expect("seat the other agent");
            let (reply, _) = post_message(&wp, &seat, human, "이어서", None, false).await;
            with_tenant_tx(&wp, ws, move |conn| {
                Box::pin(async move {
                    let parent = create_agent_run_in_tx(
                        conn,
                        ws,
                        NewAgentRun {
                            channel_id: ch,
                            trigger: RunTrigger::ThreadReply {
                                message_id: reply,
                                agent_member_id: other,
                            },
                            parent_run_id: None,
                            max_steps: 20,
                            depth: 0,
                            input: json!({}),
                        },
                    )
                    .await?;
                    let body = format!("@{agent_id} 이어서 부탁해요");
                    let mut answer = NewMessage::text(ch, other, body.clone());
                    answer.run_id = Some(parent.id);
                    let answer = send_message_in_tx(conn, ws, answer).await?.message;
                    let routing = route_a2a_mentions_in_tx(
                        conn,
                        A2aSend {
                            workspace_id: ws,
                            channel_id: ch,
                            message_id: answer.id,
                            message_seq: answer.seq,
                            root_id: None,
                            author_agent_member_id: other,
                            source_run_id: parent.id,
                            body: &body,
                            hlc_ts: answer.hlc_ts,
                            gateway_enabled: false,
                            context_max_messages: 20,
                            limits: A2aLimits::default(),
                        },
                    )
                    .await?;
                    Ok(routing.delegated[0].run_id)
                })
            })
            .await
            .expect("hand over to the seat's agent")
        } else {
            with_tenant_tx(&wp, ws, move |conn| {
                Box::pin(async move {
                    let candidates = load_mention_candidates_in_tx(conn, ws, ch).await?;
                    let agent = candidates
                        .iter()
                        .find(|candidate| candidate.member_id == agent_id)
                        .expect("the seat's agent");
                    let routing = resolve_mention_routing(agent, None).expect("routing");
                    let run = create_agent_run_from_in_tx(
                        conn,
                        ws,
                        NewAgentRun {
                            channel_id: ch,
                            trigger: RunTrigger::Work {
                                channel_id: ch,
                                actor_member_id: human,
                                agent_member_id: agent_id,
                                client_run_id: Uuid::new_v4(),
                            },
                            parent_run_id: None,
                            max_steps: 20,
                            depth: 0,
                            input: json!({"type": "work", "title": "정리", "brief": "정리"}),
                        },
                        RunOrigin {
                            called_from_app: true,
                            requested_by_member_id: Some(human),
                        },
                    )
                    .await?;
                    let trigger = MentionTrigger {
                        workspace_id: ws,
                        channel_id: ch,
                        message_id: Uuid::new_v4(),
                        message_seq: 0,
                        author_member_id: human,
                        body: "정리",
                        hlc_ts: Utc::now().timestamp_millis(),
                    };
                    let mut payload =
                        mention_job_payload(&trigger, agent, &routing, run.id, &[], 0, "worker");
                    let payload_map = payload.as_object_mut().expect("payload");
                    payload_map.remove("trigger_message_id");
                    payload_map.remove("trigger_message_seq");
                    emit_outbox(
                        conn,
                        ws,
                        OutboxKind::AgentJob,
                        "publish",
                        &payload,
                        Some(agent_id),
                    )
                    .await
                    .map_err(momo_db::DbError::from)?;
                    Ok(run.id)
                })
            })
            .await
            .expect("enqueue the work run")
        };

        let provider = Arc::new(
            MockChatProvider::echo().with_tool_calls([vec![tool_call_needing_approval()], vec![]]),
        );
        let worker = build_worker(Arc::clone(&provider), worker_config(20, 24_000)).await;
        worker.drain_once().await.expect("first drain");
        assert_eq!(
            run_status(&su, run_id).await,
            "awaiting_approval",
            "{case:?}"
        );
        if case == Case::UnknownRoot {
            sqlx::query("UPDATE agent_run SET idempotency_key = 'later:' || id WHERE id = $1")
                .bind(run_id)
                .execute(&su)
                .await
                .expect("a trigger the table does not know");
        }
        approve_and_enqueue_resume(&app, &su, &seat, run_id).await;
        worker.drain_once().await.expect("resume drain");
        assert_eq!(run_status(&su, run_id).await, "succeeded", "{case:?}");

        let calls = provider.calls();
        let resumed = &calls.last().expect("the resumed call").messages;
        assert_eq!(calls.len(), 2, "{case:?}");
        assert_eq!(count_occurrences(resumed, BEFORE) > 0, before, "{case:?}");
        assert_eq!(count_occurrences(resumed, AFTER) > 0, after, "{case:?}");
    }
}
