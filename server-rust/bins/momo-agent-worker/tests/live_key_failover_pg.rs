//! #7443 (아17) — live-reply team backup key failover, ledger reservation/settlement/release,
//! per-job alternate-key cap, exhausted billing-org carry-forward, and consent/budget guards.
//!
//! Two layers:
//!
//! * **Structural (runs in `cargo test`).** Pins that:
//!   - `live_key_failover.rs` production code calls `evaluate_candidates`,
//!     `evaluate_after_attempt_failure`, `reserve_model_key_attempt_in_worker_tx`,
//!     `settle_model_key_attempt_in_worker_tx`, and `release_model_key_attempt_in_worker_tx`
//!     and `lib.rs` production code routes to `execute_live_call_with_failover` (AC9);
//!   - `ModelKeyStopReason::allows_next_candidate` is test-only (`#[cfg(any(test, feature = "test-support"))]`)
//!     and zero non-test sources in `momo-agent-worker` call `.allows_next_candidate()` on a stop reason (AC8);
//!   - `"active_reservation_held"` is never emitted in worker live-reply responses/notifications (AC11).
//! * **Behavioural (isolated PostgreSQL 18, `#[ignore]`).** Exercises `AgentWorker::drain_once`
//!   end-to-end against real PostgreSQL migrations and runtime roles (`momo_worker` +
//!   `SET LOCAL ROLE momo_key_ledger_worker`):
//!   - AC1: switch off → golden parity + 0 ledger reservations;
//!   - AC2 & AC6: switch on + confirmed pre-execution insufficient balance → 1 send to candidate 2,
//!     1 reply posted, 1 settled attempt, 1 released attempt;
//!   - AC3: unknown / partial output / cap exceeded / permission denied / pinned key failure →
//!     0 sends to candidate 2, 0 duplicate replies, 0 duplicate charges;
//!   - AC4: max 1 alternate-key transmission per job (3rd candidate gets 0 sends);
//!   - AC5: exhausted billing org list excludes same-org and unknown-org candidates (0 sends);
//!   - AC6: reservation denied (key limit / missing pricing) → 0 sends;
//!   - AC7: both cost-account budgets + prior consent (including app-content-read block) must
//!     match before switching keys;
//!   - AC10: zero test key strings in captured tracing logs, DB errors, channel replies, or assertions.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-agent-worker \
//!     --test live_key_failover_pg -- --ignored --test-threads=1 --nocapture
//! ```

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::config::LiveKeyFailoverMeta;
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, DeltaSink, MockChatProvider,
    ProviderEndpoint, ProviderError,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_provider_link_admin_tx, with_tenant_tx, PgPool};
use momo_messaging::{send_message_with_mentions_in_tx, NewMessage, SendExtras};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{
    read_chain, read_link, redacted_endpoint_label, replace_chain, seal_bearer, upsert_agent_pin,
    upsert_link, BillingOrg, PinKind, ProviderConfig, ProviderMode,
};
use momo_test_support::{database_url, ensure_schema_and_roles, momo_worker_pool, superuser_pool};
use serde_json::json;
use tracing::field::{Field, Visit};
use tracing::instrument::WithSubscriber as _;
use tracing::Subscriber;
use uuid::Uuid;

// ---------------------------------------------------------------------------
// structural guards (run without PostgreSQL)
// ---------------------------------------------------------------------------

fn production_code_only(source: &str) -> String {
    let before_tests = source.split("#[cfg(test)]").next().unwrap_or(source);
    // Strip single-line comments so commented-out calls cannot satisfy wiring assertions.
    before_tests
        .lines()
        .map(|line| line.split("//").next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n")
}

/// AC8 · AC9 · AC11 structural guard: removing any live policy or ledger call from production
/// code, re-exposing the union gate outside tests, or emitting `"active_reservation_held"` in
/// live responses turns this test red without needing PostgreSQL.
#[test]
fn live_failover_wiring_calls_policy_and_ledger_in_production_and_blocks_union_gate() {
    let failover_src = production_code_only(include_str!("../src/live_key_failover.rs"));
    let worker_lib_src = production_code_only(include_str!("../src/lib.rs"));
    let policy_raw = include_str!("../../../crates/momo-settings/src/model_key_policy.rs");
    let policy_prod = production_code_only(policy_raw);

    // AC9 & #7701 AC1: deleting any of these calls from the live path breaks this test.
    for required_call in [
        "evaluate_candidates(",
        "evaluate_after_attempt_failure(",
        "reserve_model_key_attempt_in_worker_tx(",
        "settle_model_key_attempt_in_worker_tx(",
        "release_model_key_attempt_in_worker_tx(",
        "mark_unknown_model_key_attempt_in_worker_tx(",
        "read_model_key_unknown_state_in_worker_tx(",
        "record_unknown_shortfall_alert_in_worker_tx(",
        "record_shortfall_alert_with_retry(",
        "cand.confirmation_hold = unknown_state.confirmation_hold;",
    ] {
        assert!(
            failover_src.matches(required_call).count() >= 1,
            "live_key_failover.rs production code must call `{required_call}`"
        );
    }
    // High 2 (#7792): shortfall alert must be wired at ALL 3 decision-based stop sites:
    // (1) initial candidate selection, (2) reserve-denial re-selection, (3) post-failure re-selection.
    assert!(
        failover_src
            .matches("self.record_shortfall_alert_from_decisions(")
            .count()
            >= 3,
        "live_key_failover.rs production code must record shortfall alerts at all 3 decision sites"
    );
    assert!(
        worker_lib_src.contains("execute_live_call_with_failover("),
        "lib.rs production code must route switch-on turns into execute_live_call_with_failover"
    );
    assert!(
        worker_lib_src.contains("self.config.live_key_failover_enabled"),
        "lib.rs production code must gate live failover on WorkerConfig::live_key_failover_enabled"
    );

    // AC8: `ModelKeyStopReason::allows_next_candidate` is strictly test-only, and production
    // code in `model_key_policy.rs` and `momo-agent-worker` has 0 calls to it.
    assert!(
        policy_raw.contains(
            "#[cfg(any(test, feature = \"test-support\"))]\n    pub fn allows_next_candidate("
        ),
        "ModelKeyStopReason::allows_next_candidate must be restricted to test builds"
    );
    assert_eq!(
        policy_prod.matches(".allows_next_candidate()").count(),
        0,
        "model_key_policy.rs production code must not call union allows_next_candidate()"
    );
    assert_eq!(
        worker_lib_src.matches(".allows_next_candidate()").count(),
        0,
        "lib.rs production code must not call allows_next_candidate()"
    );
    // In `live_key_failover.rs`, `verdict.allows_next_candidate()` is `KeyLimitVerdict` (pre-send
    // only), never `ModelKeyStopReason::allows_next_candidate()`; post-send failover uses ONLY
    // `evaluate_after_attempt_failure`.
    assert!(
        !failover_src.contains("allows_next_candidate_after_send(")
            || failover_src.contains("evaluate_after_attempt_failure("),
        "post-send failover must flow through evaluate_after_attempt_failure"
    );

    // AC11: new stop-reason code name `"active_reservation_held"` is never emitted in worker
    // live-reply responses or notifications.
    assert!(
        !failover_src.contains("active_reservation_held"),
        "live_key_failover.rs must not emit active_reservation_held in responses/notifications"
    );
    assert!(
        !worker_lib_src.contains("active_reservation_held"),
        "lib.rs must not emit active_reservation_held in responses/notifications"
    );
}

// ---------------------------------------------------------------------------
// log capture & scripted multi-key provider for isolated PG tests
// ---------------------------------------------------------------------------

const MASTER_KEY: &str = "conformance-7443-master";
const KEY_PRIMARY: &str = "sk-live-7443-canary-primary-000";
const KEY_FB1: &str = "sk-live-7443-canary-fb1-111";
const KEY_FB2: &str = "sk-live-7443-canary-fb2-222";
const KEY_FB3: &str = "sk-live-7443-canary-fb3-333";
const ALL_TEST_KEYS: [&str; 4] = [KEY_PRIMARY, KEY_FB1, KEY_FB2, KEY_FB3];
const PRICED_MODEL: &str = "gpt-6-1-sol";
const UNPRICED_MODEL: &str = "unpriced-model-7443";

#[derive(Default)]
struct LogCapture(Arc<Mutex<String>>);

struct FieldWriter<'a>(&'a mut String);

impl Visit for FieldWriter<'_> {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        use std::fmt::Write as _;
        let _ = write!(self.0, "{}={:?} ", field.name(), value);
    }
}

impl Subscriber for LogCapture {
    fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
        true
    }
    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }
    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        let mut guard = self.0.lock().expect("log capture lock");
        event.record(&mut FieldWriter(&mut guard));
        guard.push('\n');
    }
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
}

fn assert_no_test_key_leak(haystack: &str, surface: &str) {
    for (idx, secret) in ALL_TEST_KEYS.iter().enumerate() {
        assert!(
            !haystack.contains(secret),
            "test key #{idx} leaked into {surface}"
        );
    }
}

#[derive(Clone)]
enum KeyBehavior {
    Succeed(String),
    Fail(ProviderError),
    StreamThenFail {
        delta: String,
        error: ProviderError,
    },
    MutateWorkspaceCapThenFail {
        pool: PgPool,
        workspace_id: Uuid,
        new_cap: i64,
        error: ProviderError,
    },
}

struct RecordedKeyCall {
    key_slot: &'static str,
    model: String,
}

struct ScriptedKeyProvider {
    behaviors: HashMap<String, KeyBehavior>,
    slot_names: HashMap<String, &'static str>,
    calls: Mutex<Vec<RecordedKeyCall>>,
}

impl ScriptedKeyProvider {
    fn new(entries: Vec<(&'static str, &str, KeyBehavior)>) -> Self {
        let mut behaviors = HashMap::new();
        let mut slot_names = HashMap::new();
        for (slot, bearer, behavior) in entries {
            behaviors.insert(bearer.to_string(), behavior);
            slot_names.insert(bearer.to_string(), slot);
        }
        Self {
            behaviors,
            slot_names,
            calls: Mutex::new(Vec::new()),
        }
    }

    fn call_slots(&self) -> Vec<&'static str> {
        self.calls
            .lock()
            .expect("calls lock")
            .iter()
            .map(|c| c.key_slot)
            .collect()
    }

    fn calls(&self) -> Vec<(&'static str, String)> {
        self.calls
            .lock()
            .expect("calls lock")
            .iter()
            .map(|c| (c.key_slot, c.model.clone()))
            .collect()
    }
}

#[async_trait]
impl ChatProvider for ScriptedKeyProvider {
    async fn complete(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let slot = self
            .slot_names
            .get(&endpoint.bearer)
            .copied()
            .unwrap_or("unknown");
        self.calls
            .lock()
            .expect("calls lock")
            .push(RecordedKeyCall {
                key_slot: slot,
                model: request.model.clone(),
            });
        let behavior = self
            .behaviors
            .get(&endpoint.bearer)
            .cloned()
            .unwrap_or_else(|| KeyBehavior::Succeed("fallback-default".to_string()));
        match behavior {
            KeyBehavior::Succeed(text) => Ok(ChatCompletion {
                web_search_requests: 0,
                text,
                tool_calls: Vec::new(),
                usage: Some(ChatUsage {
                    prompt_tokens: 12,
                    completion_tokens: 8,
                    cached_tokens: 0,
                    reasoning_tokens: 0,
                }),
            }),
            KeyBehavior::Fail(err) => Err(err),
            KeyBehavior::StreamThenFail { error, .. } => Err(error),
            KeyBehavior::MutateWorkspaceCapThenFail {
                pool,
                workspace_id,
                new_cap,
                error,
            } => {
                sqlx::query(
                    "UPDATE workspace SET model_key_monthly_cap_micro_usd = $2 WHERE id = $1",
                )
                .bind(workspace_id)
                .bind(new_cap)
                .execute(&pool)
                .await
                .expect("tighten workspace cap mid-flight");
                Err(error)
            }
        }
    }

    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        if let Some(KeyBehavior::StreamThenFail { delta, .. }) =
            self.behaviors.get(&endpoint.bearer)
        {
            sink.text_delta(delta);
        }
        self.complete(endpoint, request).await
    }
}

fn insufficient_quota_error_with_echoed_key(secret: &str) -> ProviderError {
    ProviderError::HttpStatus(
        429,
        format!(
            r#"{{"error":{{"type":"insufficient_quota","code":"insufficient_quota","message":"quota exceeded for {secret}"}}}}"#
        ).into(),
    )
}

struct WorkspaceFixture {
    workspace_id: Uuid,
    owner_id: Uuid,
    agent_id: Uuid,
    channel_id: Uuid,
}

async fn reset_instance(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(su)
    .await
    .expect("sweep agent_job");
    for table in [
        "agent_provider_pin",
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

async fn seed_workspace(su: &PgPool, tag: &str, model: &str) -> WorkspaceFixture {
    let f = WorkspaceFixture {
        workspace_id: Uuid::new_v4(),
        owner_id: Uuid::new_v4(),
        agent_id: Uuid::new_v4(),
        channel_id: Uuid::new_v4(),
    };
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(f.workspace_id)
        .bind(format!("ws-7443-{tag}-{}", f.workspace_id.simple()))
        .execute(su)
        .await
        .expect("workspace");

    for (id, kind, role, label) in [
        (f.owner_id, "human", "owner", format!("owner-{tag}")),
        (f.agent_id, "agent", "member", format!("team-{tag}")),
    ] {
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
             VALUES ($1, $2, $3::member_kind, 'active', $4, $5)",
        )
        .bind(id)
        .bind(f.workspace_id)
        .bind(kind)
        .bind(&label)
        .bind(format!("{label}-{}", &id.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("member");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, $3::membership_role)",
        )
        .bind(f.workspace_id)
        .bind(id)
        .bind(role)
        .execute(su)
        .await
        .expect("workspace_membership");
    }

    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, $3, 'https://api.openai.com/v1', $4, 4, 50)",
    )
    .bind(f.agent_id)
    .bind(f.workspace_id)
    .bind(model)
    .bind(f.owner_id)
    .execute(su)
    .await
    .expect("agent");

    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1, $2, $3, false)",
    )
    .bind(f.agent_id)
    .bind(f.workspace_id)
    .bind(f.owner_id)
    .execute(su)
    .await
    .expect("agent_profile");

    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(f.channel_id)
        .bind(f.workspace_id)
        .bind(format!(
            "c7443-{tag}-{}",
            &f.channel_id.simple().to_string()[..8]
        ))
        .execute(su)
        .await
        .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(f.channel_id)
        .bind(f.workspace_id)
        .execute(su)
        .await
        .expect("channel_seq");

    for member_id in [f.owner_id, f.agent_id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(f.workspace_id)
        .bind(f.channel_id)
        .bind(member_id)
        .execute(su)
        .await
        .expect("membership");
    }
    f
}

async fn seed_primary_and_chain(
    su: &PgPool,
    ws: &WorkspaceFixture,
    fallbacks: Vec<(i32, &str, &str, bool)>,
) -> (Uuid, Vec<Uuid>) {
    let sealed_primary = seal_bearer(KEY_PRIMARY, MASTER_KEY).expect("seal primary");
    let chain_rows: Vec<(i32, String, Vec<u8>, String, bool)> = fallbacks
        .into_iter()
        .map(|(pos, url, secret, enabled)| {
            let sealed = seal_bearer(secret, MASTER_KEY).expect("seal fallback");
            (
                pos,
                url.to_string(),
                sealed,
                ProviderMode::ExternalHermes.as_str().to_string(),
                enabled,
            )
        })
        .collect();

    let owner_id = ws.owner_id;
    with_provider_link_admin_tx(su, ws.workspace_id, move |conn| {
        let sealed_primary = sealed_primary.clone();
        let chain_rows = chain_rows.clone();
        Box::pin(async move {
            upsert_link(
                conn,
                "https://api.openai.com/v1",
                &sealed_primary,
                ProviderMode::ExternalHermes.as_str(),
                owner_id,
            )
            .await?;
            replace_chain(conn, &chain_rows, owner_id).await?;
            Ok(())
        })
    })
    .await
    .expect("seed primary + chain");

    let mut conn = su.acquire().await.expect("conn");
    let primary_id = read_link(&mut conn)
        .await
        .expect("read_link")
        .expect("primary row")
        .credential_id;
    let chain_ids: Vec<Uuid> = read_chain(&mut conn)
        .await
        .expect("read_chain")
        .into_iter()
        .map(|e| e.id)
        .collect();
    (primary_id, chain_ids)
}

async fn enqueue_turn(
    su: &PgPool,
    ws: &WorkspaceFixture,
    model: &str,
    prompt: &str,
    tool_grants: Option<serde_json::Value>,
    task_limit_micro_usd: Option<i64>,
) -> Uuid {
    let (workspace_id, channel_id, agent_id, owner_id) =
        (ws.workspace_id, ws.channel_id, ws.agent_id, ws.owner_id);
    let model = model.to_string();
    let prompt = prompt.to_string();
    let run_id = with_tenant_tx(su, workspace_id, move |conn| {
        let model = model.clone();
        let prompt = prompt.clone();
        let tool_grants = tool_grants.clone();
        Box::pin(async move {
            let sent = send_message_with_mentions_in_tx(
                conn,
                workspace_id,
                NewMessage::text(channel_id, owner_id, prompt.clone()),
                SendExtras::default(),
            )
            .await?
            .expect("send message");
            let run = create_agent_run_in_tx(
                conn,
                workspace_id,
                NewAgentRun {
                    channel_id,
                    trigger: RunTrigger::Mention {
                        message_id: sent.message.id,
                        agent_member_id: agent_id,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({
                        "schema": "momo.agent_run.input.v0",
                        "surface": "mention",
                        "prompt": prompt,
                        "depth": 0
                    }),
                },
            )
            .await?;
            let mut job_payload = json!({
                "run_id": run.id,
                "workspace_id": workspace_id,
                "channel_id": channel_id,
                "agent_member_id": agent_id,
                "author_member_id": owner_id,
                "trigger_message_id": sent.message.id,
                "trigger_message_seq": sent.message.seq,
                "model": model,
                "prompt": prompt,
                "recent_messages": [{
                    "message_id": sent.message.id,
                    "channel_id": channel_id,
                    "seq": sent.message.seq,
                    "author_member_id": owner_id,
                    "author_kind": "human",
                    "author_display": "owner",
                    "type": "text",
                    "body": prompt,
                }],
                "max_output_tokens": 256,
                "depth": 0,
                "delivery": "worker",
                "created_from": "server.message_send.agent_mention.v0",
            });
            if let Some(grants) = tool_grants {
                job_payload["tool_grants"] = grants;
            }
            emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                "publish",
                &job_payload,
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(run.id)
        })
    })
    .await
    .expect("enqueue job");

    if let Some(limit) = task_limit_micro_usd {
        sqlx::query("UPDATE agent_run SET model_key_task_limit_micro_usd = $2 WHERE id = $1")
            .bind(run_id)
            .bind(limit)
            .execute(su)
            .await
            .expect("set task limit");
    }
    run_id
}

async fn attempt_statuses(su: &PgPool, run_id: Uuid) -> Vec<(i32, Uuid, String)> {
    sqlx::query_as(
        "SELECT attempt_no, key_ref_id, status \
           FROM model_key_attempt \
          WHERE run_id = $1 \
          ORDER BY attempt_no ASC",
    )
    .bind(run_id)
    .fetch_all(su)
    .await
    .expect("query model_key_attempt")
}

async fn assistant_messages(su: &PgPool, ws: &WorkspaceFixture) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT body FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3 \
          ORDER BY seq ASC",
    )
    .bind(ws.workspace_id)
    .bind(ws.channel_id)
    .bind(ws.agent_id)
    .fetch_all(su)
    .await
    .expect("query assistant messages")
}

async fn run_status_and_error(su: &PgPool, run_id: Uuid) -> (String, Option<String>) {
    sqlx::query_as("SELECT status::text, error::text FROM agent_run WHERE id = $1")
        .bind(run_id)
        .fetch_one(su)
        .await
        .expect("query agent_run")
}

/// Rows that would bill the run: any measured usage, token, or cost. A failed run still gets the
/// existing one-per-run zero-token placeholder row (`was_estimated = true`, `source = measured`
/// from `record_attempt_usage_in_tx`, unchanged by #7443); that row is not a charge, so failure paths
/// assert on billed rows (and the key ledger via `attempt_statuses`), not on the bare row count.
async fn usage_billed_rows(su: &PgPool, run_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM usage_ledger WHERE run_id = $1 \
           AND (NOT was_estimated OR prompt_tokens <> 0 OR completion_tokens <> 0 \
                OR cached_tokens <> 0 OR reasoning_tokens <> 0 OR cost_micro_usd <> 0)",
    )
    .bind(run_id)
    .fetch_one(su)
    .await
    .expect("query billed usage_ledger rows")
}

async fn usage_ledger_count(su: &PgPool, run_id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM usage_ledger WHERE run_id = $1")
        .bind(run_id)
        .fetch_one(su)
        .await
        .expect("query usage_ledger")
}

fn failover_worker_config(enabled: bool, meta: Vec<(Uuid, LiveKeyFailoverMeta)>) -> WorkerConfig {
    let mut cfg = WorkerConfig::for_target(database_url());
    cfg.provider_link_master_key = Some(MASTER_KEY.to_string());
    cfg.provider = ProviderConfig::default();
    cfg.live_key_failover_enabled = enabled;
    cfg.live_key_failover_meta = meta.into_iter().collect();
    cfg
}

// ---------------------------------------------------------------------------
// AC1: switch off -> golden parity + 0 ledger reservations
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn ac1_switch_off_keeps_golden_requests_order_response_and_zero_ledger_rows() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws = seed_workspace(&su, "ac1", PRICED_MODEL).await;
    let (primary_id, fb_ids) = seed_primary_and_chain(
        &su,
        &ws,
        vec![(1, "https://api.openai.com/v1", KEY_FB1, true)],
    )
    .await;

    // 1. Happy path with switch OFF: identical to golden baseline, 0 ledger rows.
    let provider = Arc::new(MockChatProvider::echo());
    let cfg = failover_worker_config(
        false,
        vec![
            (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
            (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
        ],
    );
    assert!(!cfg.live_key_failover_enabled);
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        cfg,
    );

    let run_ok = enqueue_turn(&su, &ws, PRICED_MODEL, "golden check", None, None).await;
    let stats = worker.drain_once().await.expect("drain_once ok");
    assert_eq!(stats.answered, 1);
    assert_eq!(provider.calls().len(), 1);
    assert_eq!(
        assistant_messages(&su, &ws).await,
        vec!["mock: [owner] golden check".to_string()]
    );
    assert_eq!(attempt_statuses(&su, run_ok).await.len(), 0);

    // 2. Primary pre-execution balance rejection with switch OFF: 0 failover calls, 0 ledger rows.
    let scripted = Arc::new(ScriptedKeyProvider::new(vec![
        (
            "primary",
            KEY_PRIMARY,
            KeyBehavior::Fail(insufficient_quota_error_with_echoed_key(KEY_PRIMARY)),
        ),
        (
            "fb1",
            KEY_FB1,
            KeyBehavior::Succeed("must-not-be-called".to_string()),
        ),
    ]));
    let worker_off = AgentWorker::new(
        momo_worker_pool().await,
        scripted.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(
            false,
            vec![
                (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
                (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
            ],
        ),
    );
    let run_fail = enqueue_turn(&su, &ws, PRICED_MODEL, "off balance fail", None, None).await;
    let _ = worker_off.drain_once().await.expect("drain_once off fail");
    assert_eq!(scripted.call_slots(), vec!["primary"]);
    assert_eq!(attempt_statuses(&su, run_fail).await.len(), 0);

    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// AC2 · AC6 · AC10 · AC11: switch on + confirmed pre-execution failure -> 1 failover
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn ac2_ac6_switch_on_pre_execution_balance_failure_fails_over_once_and_transitions_ledger() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws = seed_workspace(&su, "ac2", PRICED_MODEL).await;
    let (primary_id, fb_ids) = seed_primary_and_chain(
        &su,
        &ws,
        vec![(1, "https://api.openai.com/v1", KEY_FB1, true)],
    )
    .await;

    let provider = Arc::new(ScriptedKeyProvider::new(vec![
        (
            "primary",
            KEY_PRIMARY,
            KeyBehavior::Fail(insufficient_quota_error_with_echoed_key(KEY_PRIMARY)),
        ),
        (
            "fb1",
            KEY_FB1,
            KeyBehavior::Succeed("backup-key-reply".to_string()),
        ),
    ]));
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(
            true,
            vec![
                (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
                (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
            ],
        ),
    );

    let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, "failover please", None, None).await;
    let captured_logs = Arc::new(Mutex::new(String::new()));
    let stats = worker
        .drain_once()
        .with_subscriber(LogCapture(Arc::clone(&captured_logs)))
        .await
        .expect("drain_once");

    assert_eq!(stats.answered, 1);
    assert_eq!(provider.call_slots(), vec!["primary", "fb1"]);
    assert_eq!(
        assistant_messages(&su, &ws).await,
        vec!["backup-key-reply".to_string()]
    );
    let (status, error) = run_status_and_error(&su, run_id).await;
    assert_eq!(status, "succeeded");
    assert!(error.is_none());
    assert_eq!(usage_ledger_count(&su, run_id).await, 1);

    // Ledger transitions: attempt 1 released once, attempt 2 settled once.
    let attempts = attempt_statuses(&su, run_id).await;
    assert_eq!(attempts.len(), 2);
    assert_eq!(attempts[0], (1, primary_id, "released".to_string()));
    assert_eq!(attempts[1], (2, fb_ids[0], "settled".to_string()));

    // AC10 & AC11: zero test key strings in logs; zero new stop-reason code names in messages.
    let logs = captured_logs.lock().expect("logs lock").clone();
    assert_no_test_key_leak(&logs, "tracing logs");
    assert!(!logs.contains("active_reservation_held"));

    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// AC3: five forbidden cases -> 0 next-key sends, 0 duplicate replies/charges
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn ac3_five_forbidden_cases_never_fail_over_and_create_zero_duplicate_replies_or_charges() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws = seed_workspace(&su, "ac3", PRICED_MODEL).await;
    let (primary_id, fb_ids) = seed_primary_and_chain(
        &su,
        &ws,
        vec![(1, "https://api.openai.com/v1", KEY_FB1, true)],
    )
    .await;
    let meta = vec![
        (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
        (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
    ];

    let captured_logs = Arc::new(Mutex::new(String::new()));

    // Case 1: Unknown after send (TimedOut + bare 429) -> 0 fallback sends, 0 releases, 0 retries.
    for (tag, err) in [
        (
            "timeout",
            ProviderError::TimedOut("read timed out".to_string()),
        ),
        (
            "bare429",
            ProviderError::HttpStatus(429, "Too Many Requests".into()),
        ),
    ] {
        let provider = Arc::new(ScriptedKeyProvider::new(vec![
            ("primary", KEY_PRIMARY, KeyBehavior::Fail(err)),
            (
                "fb1",
                KEY_FB1,
                KeyBehavior::Succeed("forbidden".to_string()),
            ),
        ]));
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(true, meta.clone()),
        );
        let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, tag, None, None).await;
        let _ = worker
            .drain_once()
            .with_subscriber(LogCapture(Arc::clone(&captured_logs)))
            .await
            .expect("drain unknown");
        assert_eq!(provider.call_slots(), vec!["primary"], "case={tag}");
        assert_eq!(usage_billed_rows(&su, run_id).await, 0, "case={tag}");
        let attempts = attempt_statuses(&su, run_id).await;
        assert_eq!(
            attempts,
            vec![(1, primary_id, "unknown".to_string())],
            "case={tag}"
        );
        let (status, _) = run_status_and_error(&su, run_id).await;
        assert_eq!(status, "failed", "case={tag}");
        // Clear this subcase's unknown row so the next independent subcase is not gated by 15m cooldown.
        sqlx::query("DELETE FROM model_key_attempt WHERE workspace_id = $1")
            .bind(ws.workspace_id)
            .execute(&su)
            .await
            .expect("clear subcase unknown");
    }

    // Case 2: Partial output before balance error -> 0 fallback sends, 0 releases, 0 duplicate replies. The same for an
    // answer its own deadline cut off half way, and that one is in the usage ledger at what it can have cost (#8097).
    for (error, billed) in [
        (insufficient_quota_error_with_echoed_key(KEY_PRIMARY), 0),
        (ProviderError::CutOff("deadline".to_string()), 1),
    ] {
        let provider = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::StreamThenFail {
                    delta: "partial-prefix ".to_string(),
                    error,
                },
            ),
            (
                "fb1",
                KEY_FB1,
                KeyBehavior::Succeed("forbidden".to_string()),
            ),
        ]));
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(true, meta.clone()),
        );
        let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, "partial case", None, None).await;
        let _ = worker
            .drain_once()
            .with_subscriber(LogCapture(Arc::clone(&captured_logs)))
            .await
            .expect("drain partial");
        assert_eq!(provider.call_slots(), vec!["primary"]);
        assert_eq!(usage_billed_rows(&su, run_id).await, billed);
        let attempts = attempt_statuses(&su, run_id).await;
        assert_eq!(attempts, vec![(1, primary_id, "unknown".to_string())]);
        sqlx::query("DELETE FROM model_key_attempt WHERE workspace_id = $1")
            .bind(ws.workspace_id)
            .execute(&su)
            .await
            .expect("clear partial unknown");
    }

    // Case 3: Cap exceeded (task limit = 1 micro-USD) -> 0 sends to primary and fallback.
    {
        let provider = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::Succeed("forbidden".to_string()),
            ),
            (
                "fb1",
                KEY_FB1,
                KeyBehavior::Succeed("forbidden".to_string()),
            ),
        ]));
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(true, meta.clone()),
        );
        let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, "cap case", None, Some(1)).await;
        let _ = worker
            .drain_once()
            .with_subscriber(LogCapture(Arc::clone(&captured_logs)))
            .await
            .expect("drain cap");
        assert!(provider.call_slots().is_empty());
        assert!(attempt_statuses(&su, run_id).await.is_empty());
        assert_eq!(usage_billed_rows(&su, run_id).await, 0);
    }

    // Case 4: Permission denied (401 auth error) -> 0 fallback sends, primary released.
    {
        let provider = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::Fail(ProviderError::HttpStatus(
                    401,
                    format!(
                        r#"{{"error":{{"type":"authentication_error","message":"bad key {KEY_PRIMARY}"}}}}"#
                    ).into(),
                )),
            ),
            (
                "fb1",
                KEY_FB1,
                KeyBehavior::Succeed("forbidden".to_string()),
            ),
        ]));
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(true, meta.clone()),
        );
        let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, "auth case", None, None).await;
        let _ = worker
            .drain_once()
            .with_subscriber(LogCapture(Arc::clone(&captured_logs)))
            .await
            .expect("drain auth");
        assert_eq!(provider.call_slots(), vec!["primary"]);
        let attempts = attempt_statuses(&su, run_id).await;
        assert_eq!(attempts, vec![(1, primary_id, "released".to_string())]);
        let (_, err_opt) = run_status_and_error(&su, run_id).await;
        if let Some(err_str) = err_opt {
            assert_no_test_key_leak(&err_str, "agent_run.error");
        }
    }

    // Case 5: Pinned key failure (even with pre-execution insufficient balance) -> 0 fallback sends.
    {
        with_provider_link_admin_tx(&su, ws.workspace_id, move |conn| {
            Box::pin(async move {
                upsert_agent_pin(
                    conn,
                    ws.workspace_id,
                    ws.agent_id,
                    PinKind::TeamLink,
                    Some(0),
                    Some(&redacted_endpoint_label("https://api.openai.com/v1")),
                    ws.owner_id,
                )
                .await?;
                Ok(())
            })
        })
        .await
        .expect("pin agent to pos 0");

        let provider = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::Fail(insufficient_quota_error_with_echoed_key(KEY_PRIMARY)),
            ),
            (
                "fb1",
                KEY_FB1,
                KeyBehavior::Succeed("forbidden".to_string()),
            ),
        ]));
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(true, meta),
        );
        let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, "pinned case", None, None).await;
        let _ = worker
            .drain_once()
            .with_subscriber(LogCapture(Arc::clone(&captured_logs)))
            .await
            .expect("drain pinned");
        assert_eq!(provider.call_slots(), vec!["primary"]);
        let attempts = attempt_statuses(&su, run_id).await;
        assert_eq!(attempts, vec![(1, primary_id, "released".to_string())]);
        assert_eq!(usage_billed_rows(&su, run_id).await, 0);
    }

    // AC10 & AC11 across all 5 cases.
    let logs = captured_logs.lock().expect("logs lock").clone();
    assert_no_test_key_leak(&logs, "ac3 tracing logs");
    for body in assistant_messages(&su, &ws).await {
        assert_no_test_key_leak(&body, "channel message");
        assert!(!body.contains("active_reservation_held"));
    }

    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// AC4: max 1 alternate-key transmission per job (3rd candidate gets 0 sends)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn ac4_max_one_alternate_transmission_per_job_blocks_third_candidate() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws = seed_workspace(&su, "ac4", PRICED_MODEL).await;
    let (primary_id, fb_ids) = seed_primary_and_chain(
        &su,
        &ws,
        vec![
            (1, "https://api.openai.com/v1", KEY_FB1, true),
            (2, "https://api.openai.com/v1", KEY_FB2, true),
        ],
    )
    .await;

    let provider = Arc::new(ScriptedKeyProvider::new(vec![
        (
            "primary",
            KEY_PRIMARY,
            KeyBehavior::Fail(insufficient_quota_error_with_echoed_key(KEY_PRIMARY)),
        ),
        (
            "fb1",
            KEY_FB1,
            KeyBehavior::Fail(insufficient_quota_error_with_echoed_key(KEY_FB1)),
        ),
        (
            "fb2",
            KEY_FB2,
            KeyBehavior::Succeed("third-must-not-send".to_string()),
        ),
    ]));
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(
            true,
            vec![
                (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
                (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
                (fb_ids[1], LiveKeyFailoverMeta::consented("org-gamma")),
            ],
        ),
    );

    let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, "cap at 1 alternate", None, None).await;
    let _ = worker.drain_once().await.expect("drain_once");

    assert_eq!(provider.call_slots(), vec!["primary", "fb1"]);
    assert_eq!(
        attempt_statuses(&su, run_id).await,
        vec![
            (1, primary_id, "released".to_string()),
            (2, fb_ids[0], "released".to_string()),
        ]
    );
    assert_eq!(usage_billed_rows(&su, run_id).await, 0);

    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// AC5: exhausted billing org list excludes same-org and unknown-org candidates
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn ac5_exhausted_billing_org_list_excludes_same_org_and_unknown_org_candidates() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws = seed_workspace(&su, "ac5", PRICED_MODEL).await;
    let (primary_id, fb_ids) = seed_primary_and_chain(
        &su,
        &ws,
        vec![
            (1, "https://api.openai.com/v1", KEY_FB1, true),
            (2, "https://api.openai.com/v1", KEY_FB2, true),
            (3, "https://api.openai.com/v1", KEY_FB3, true),
        ],
    )
    .await;

    let provider = Arc::new(ScriptedKeyProvider::new(vec![
        (
            "primary",
            KEY_PRIMARY,
            KeyBehavior::Fail(insufficient_quota_error_with_echoed_key(KEY_PRIMARY)),
        ),
        (
            "fb1_same_org",
            KEY_FB1,
            KeyBehavior::Succeed("same-org-must-not-send".to_string()),
        ),
        (
            "fb2_unknown_org",
            KEY_FB2,
            KeyBehavior::Succeed("unknown-org-must-not-send".to_string()),
        ),
        (
            "fb3_distinct_org",
            KEY_FB3,
            KeyBehavior::Succeed("distinct-org-answer".to_string()),
        ),
    ]));
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(
            true,
            vec![
                (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
                (fb_ids[0], LiveKeyFailoverMeta::consented("ORG-ALPHA")),
                (
                    fb_ids[1],
                    LiveKeyFailoverMeta {
                        billing_org: BillingOrg::Unknown,
                        prior_consent_granted: true,
                        ..LiveKeyFailoverMeta::default()
                    },
                ),
                (fb_ids[2], LiveKeyFailoverMeta::consented("org-beta")),
            ],
        ),
    );

    let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, "org filter", None, None).await;
    let stats = worker.drain_once().await.expect("drain_once");
    assert_eq!(stats.answered, 1);
    assert_eq!(provider.call_slots(), vec!["primary", "fb3_distinct_org"]);
    assert_eq!(
        assistant_messages(&su, &ws).await,
        vec!["distinct-org-answer".to_string()]
    );
    assert_eq!(
        attempt_statuses(&su, run_id).await,
        vec![
            (1, primary_id, "released".to_string()),
            (2, fb_ids[2], "settled".to_string()),
        ]
    );

    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// AC6: reservation denied (missing pricing / key limit) -> 0 sends
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn ac6_reservation_rejection_for_missing_pricing_and_key_limit_sends_zero_times() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws = seed_workspace(&su, "ac6", UNPRICED_MODEL).await;
    let (primary_id, fb_ids) = seed_primary_and_chain(
        &su,
        &ws,
        vec![(1, "https://api.openai.com/v1", KEY_FB1, true)],
    )
    .await;

    // 1. Missing pricing for team key -> 0 sends.
    let provider = Arc::new(ScriptedKeyProvider::new(vec![
        (
            "primary",
            KEY_PRIMARY,
            KeyBehavior::Succeed("forbidden".to_string()),
        ),
        (
            "fb1",
            KEY_FB1,
            KeyBehavior::Succeed("forbidden".to_string()),
        ),
    ]));
    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(
            true,
            vec![
                (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
                (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
            ],
        ),
    );
    let run_unpriced = enqueue_turn(&su, &ws, UNPRICED_MODEL, "no price", None, None).await;
    let _ = worker.drain_once().await.expect("drain unpriced");
    assert!(provider.calls().is_empty());
    assert!(attempt_statuses(&su, run_unpriced).await.is_empty());

    // 2. Key limit = 0 on primary, unlimited on fb1 -> 0 sends to primary, 1 send to fb1.
    sqlx::query(
        "INSERT INTO model_key_limit (workspace_id, key_ref_id, key_scope, optional_limit_micro_usd, period_tz) \
         VALUES ($1, $2, 'team', 0, 'UTC')",
    )
    .bind(ws.workspace_id)
    .bind(primary_id)
    .execute(&su)
    .await
    .expect("set 0 limit on primary");

    let run_skip = enqueue_turn(&su, &ws, PRICED_MODEL, "skip limited primary", None, None).await;
    let stats = worker.drain_once().await.expect("drain skip");
    assert_eq!(stats.answered, 1);
    assert_eq!(provider.call_slots(), vec!["fb1"]);
    assert_eq!(
        attempt_statuses(&su, run_skip).await,
        vec![(1, fb_ids[0], "settled".to_string())]
    );

    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// AC7: both cost-account budgets + prior consent (including app-read block)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn ac7_two_cost_account_budgets_and_prior_consent_gate_failover() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws = seed_workspace(&su, "ac7", PRICED_MODEL).await;
    let (primary_id, fb_ids) = seed_primary_and_chain(
        &su,
        &ws,
        vec![(1, "https://api.openai.com/v1", KEY_FB1, true)],
    )
    .await;

    // Negative A: prior consent NOT granted on fallback 1 -> 0 sends to fb1.
    {
        let provider = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::Fail(insufficient_quota_error_with_echoed_key(KEY_PRIMARY)),
            ),
            (
                "fb1",
                KEY_FB1,
                KeyBehavior::Succeed("forbidden".to_string()),
            ),
        ]));
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(
                true,
                vec![
                    (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
                    (fb_ids[0], LiveKeyFailoverMeta::unconsented("org-beta")),
                ],
            ),
        );
        let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, "no consent", None, None).await;
        let _ = worker.drain_once().await.expect("drain unconsented");
        assert_eq!(provider.call_slots(), vec!["primary"]);
        assert_eq!(
            attempt_statuses(&su, run_id).await,
            vec![(1, primary_id, "released".to_string())]
        );
    }

    // Negative B: app content/grants present on turn -> 0 sends to fb1 even when consented.
    {
        let provider = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::Fail(insufficient_quota_error_with_echoed_key(KEY_PRIMARY)),
            ),
            (
                "fb1",
                KEY_FB1,
                KeyBehavior::Succeed("forbidden".to_string()),
            ),
        ]));
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(
                true,
                vec![
                    (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
                    (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
                ],
            ),
        );
        let run_id = enqueue_turn(
            &su,
            &ws,
            PRICED_MODEL,
            "app read turn",
            Some(json!([{"tool_name": "calendar.read", "app_id": "gcal"}])),
            None,
        )
        .await;
        let _ = worker.drain_once().await.expect("drain app read");
        assert_eq!(provider.call_slots(), vec!["primary"]);
        assert_eq!(
            attempt_statuses(&su, run_id).await,
            vec![(1, primary_id, "released".to_string())]
        );
    }

    // Negative C: second cost account (fb1) budget too small (1 micro-USD) -> 0 sends to fb1.
    {
        sqlx::query(
            "INSERT INTO model_key_limit (workspace_id, key_ref_id, key_scope, optional_limit_micro_usd, period_tz) \
             VALUES ($1, $2, 'team', 1, 'UTC')",
        )
        .bind(ws.workspace_id)
        .bind(fb_ids[0])
        .execute(&su)
        .await
        .expect("set tiny limit on fb1");

        let provider = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::Fail(insufficient_quota_error_with_echoed_key(KEY_PRIMARY)),
            ),
            (
                "fb1",
                KEY_FB1,
                KeyBehavior::Succeed("forbidden".to_string()),
            ),
        ]));
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(
                true,
                vec![
                    (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
                    (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
                ],
            ),
        );
        let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, "fb1 budget low", None, None).await;
        let _ = worker.drain_once().await.expect("drain fb1 budget low");
        assert_eq!(provider.call_slots(), vec!["primary"]);
        assert_eq!(
            attempt_statuses(&su, run_id).await,
            vec![(1, primary_id, "released".to_string())]
        );

        // Raise fb1 limit to plenty for Negative D & Positive control.
        sqlx::query(
            "UPDATE model_key_limit SET optional_limit_micro_usd = 100000000 \
              WHERE workspace_id = $1 AND key_ref_id = $2",
        )
        .bind(ws.workspace_id)
        .bind(fb_ids[0])
        .execute(&su)
        .await
        .expect("raise fb1 limit");
    }

    // Negative D: workspace monthly cap tightened mid-flight before failover -> 0 sends to fb1.
    {
        let provider = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::MutateWorkspaceCapThenFail {
                    pool: su.clone(),
                    workspace_id: ws.workspace_id,
                    new_cap: 1,
                    error: insufficient_quota_error_with_echoed_key(KEY_PRIMARY),
                },
            ),
            (
                "fb1",
                KEY_FB1,
                KeyBehavior::Succeed("forbidden".to_string()),
            ),
        ]));
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(
                true,
                vec![
                    (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
                    (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
                ],
            ),
        );
        let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, "ws cap mid-flight", None, None).await;
        let _ = worker.drain_once().await.expect("drain ws cap mid-flight");
        assert_eq!(provider.call_slots(), vec!["primary"]);
        assert_eq!(
            attempt_statuses(&su, run_id).await,
            vec![(1, primary_id, "released".to_string())]
        );

        sqlx::query(
            "UPDATE workspace SET model_key_monthly_cap_micro_usd = 100000000 WHERE id = $1",
        )
        .bind(ws.workspace_id)
        .execute(&su)
        .await
        .expect("restore ws cap");
    }

    // Positive control: both budgets fit + prior consent granted + no app content -> 1 send to fb1.
    {
        let provider = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::Fail(insufficient_quota_error_with_echoed_key(KEY_PRIMARY)),
            ),
            (
                "fb1",
                KEY_FB1,
                KeyBehavior::Succeed("consented-and-funded".to_string()),
            ),
        ]));
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(
                true,
                vec![
                    (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
                    (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
                ],
            ),
        );
        let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, "positive control", None, None).await;
        let stats = worker.drain_once().await.expect("drain positive");
        assert_eq!(stats.answered, 1);
        assert_eq!(provider.call_slots(), vec!["primary", "fb1"]);
        assert_eq!(
            attempt_statuses(&su, run_id).await,
            vec![
                (1, primary_id, "released".to_string()),
                (2, fb_ids[0], "settled".to_string()),
            ]
        );
    }

    reset_instance(&su).await;
}

// ---------------------------------------------------------------------------
// #7701 (로18 ③ 앞) — 워커 불명 묶기 · 불명 시각 899s/900s 쉼 · 요청자×키 범위
// ---------------------------------------------------------------------------

async fn add_human_member(su: &PgPool, ws: &WorkspaceFixture, tag: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws.workspace_id)
    .bind(tag)
    .bind(format!("{tag}-{}", &id.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws.workspace_id)
    .bind(id)
    .execute(su)
    .await
    .expect("workspace_membership");
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(ws.workspace_id)
        .bind(ws.channel_id)
        .bind(id)
        .execute(su)
        .await
        .expect("channel membership");
    id
}

async fn enqueue_turn_by(
    su: &PgPool,
    ws: &WorkspaceFixture,
    author_id: Uuid,
    prompt: &str,
) -> Uuid {
    let other_ws = WorkspaceFixture {
        workspace_id: ws.workspace_id,
        owner_id: author_id,
        agent_id: ws.agent_id,
        channel_id: ws.channel_id,
    };
    enqueue_turn(su, &other_ws, PRICED_MODEL, prompt, None, None).await
}

async fn seed_unknown_attempt_ago(
    su: &PgPool,
    ws: &WorkspaceFixture,
    key_ref_id: Uuid,
    requester_id: Uuid,
    seconds_ago: i64,
) {
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, status) \
         VALUES ($1, $2, $3, $4, 'failed')",
    )
    .bind(run_id)
    .bind(ws.workspace_id)
    .bind(ws.agent_id)
    .bind(ws.channel_id)
    .execute(su)
    .await
    .expect("seed run");
    sqlx::query(
        "INSERT INTO model_key_period_balance \
           (workspace_id, key_ref_id, period_tz, period_start, period_end, unknown_reserved_micro_usd) \
         SELECT $1, $2, 'UTC', pb.period_start, pb.period_end, 100 \
           FROM model_key_ledger_period_bounds('UTC', now()) pb \
         ON CONFLICT (workspace_id, key_ref_id, period_start) DO NOTHING",
    )
    .bind(ws.workspace_id)
    .bind(key_ref_id)
    .execute(su)
    .await
    .expect("seed balance");
    sqlx::query(
        "INSERT INTO model_key_attempt ( \
           workspace_id, run_id, call_seq, attempt_no, idempotency_key, \
           key_ref_id, key_scope, model, pricing_version, \
           input_pico_usd_per_token, output_pico_usd_per_token, \
           cache_write_pico_usd_per_token, cache_read_pico_usd_per_token, \
           period_tz, period_start, period_end, max_output_tokens, \
           cost_state, max_reserved_micro_usd, status, unknown_marked_at, requester_member_id \
         ) SELECT $1, $2, 1, 1, $3, $4, 'team', $5, 'v1', 1, 1, 1, 1, \
                  'UTC', pb.period_start, pb.period_end, 16, 'priced', 100, \
                  'unknown', now() - ($6::bigint * interval '1 second'), $7 \
             FROM model_key_ledger_period_bounds('UTC', now()) pb",
    )
    .bind(ws.workspace_id)
    .bind(run_id)
    .bind(format!("seed-unk-{}", Uuid::new_v4()))
    .bind(key_ref_id)
    .bind(PRICED_MODEL)
    .bind(seconds_ago)
    .bind(requester_id)
    .execute(su)
    .await
    .expect("seed unknown attempt");
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (#7701 AC1 · AC2 · AC6 · AC10)"]
async fn ac_unknown_mark_and_cooldown_899s_blocked_900s_open_scoped_by_requester_and_key() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws = seed_workspace(&su, "unk-main", PRICED_MODEL).await;
    let member_b = add_human_member(&su, &ws, "req-b").await;
    let (primary_id, fb_ids) = seed_primary_and_chain(
        &su,
        &ws,
        vec![(1, "https://api.openai.com/v1", KEY_FB1, true)],
    )
    .await;
    let meta = vec![
        (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
        (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
    ];
    let captured_logs = Arc::new(Mutex::new(String::new()));

    // 1. Timeout marks exactly 1 unknown attempt with unknown_marked_at + requester_member_id.
    let provider_to = Arc::new(ScriptedKeyProvider::new(vec![
        (
            "primary",
            KEY_PRIMARY,
            KeyBehavior::Fail(ProviderError::TimedOut(format!(
                "lost response {KEY_PRIMARY}"
            ))),
        ),
        ("fb1", KEY_FB1, KeyBehavior::Succeed("never".to_string())),
    ]));
    let worker_to = AgentWorker::new(
        momo_worker_pool().await,
        provider_to.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let run_to = enqueue_turn(&su, &ws, PRICED_MODEL, "timeout-1", None, None).await;
    let _ = worker_to
        .drain_once()
        .with_subscriber(LogCapture(Arc::clone(&captured_logs)))
        .await
        .expect("drain timeout");
    assert_eq!(provider_to.call_slots(), vec!["primary"]);
    let (st, marked_at, req_id): (String, Option<chrono::DateTime<chrono::Utc>>, Option<Uuid>) =
        sqlx::query_as(
            "SELECT status, unknown_marked_at, requester_member_id \
               FROM model_key_attempt WHERE run_id = $1",
        )
        .bind(run_to)
        .fetch_one(&su)
        .await
        .expect("attempt row");
    assert_eq!(st, "unknown");
    assert!(marked_at.is_some(), "unknown_marked_at must be stored");
    assert_eq!(req_id, Some(ws.owner_id));

    // 2. Same requester + same key immediately blocked by 15m cooldown (0 sends, 0 fallback).
    let provider_cd = Arc::new(ScriptedKeyProvider::new(vec![
        (
            "primary",
            KEY_PRIMARY,
            KeyBehavior::Succeed("blocked".into()),
        ),
        ("fb1", KEY_FB1, KeyBehavior::Succeed("blocked".into())),
    ]));
    let worker_cd = AgentWorker::new(
        momo_worker_pool().await,
        provider_cd.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let _ = enqueue_turn(&su, &ws, PRICED_MODEL, "blocked-by-cd", None, None).await;
    let _ = worker_cd.drain_once().await.expect("drain cd");
    assert!(provider_cd.call_slots().is_empty());

    // 3. Different requester (member_b) on same team key succeeds (settled, unknown_marked_at NULL).
    let provider_b = Arc::new(ScriptedKeyProvider::new(vec![(
        "primary",
        KEY_PRIMARY,
        KeyBehavior::Succeed("other-requester-ok".into()),
    )]));
    let worker_b = AgentWorker::new(
        momo_worker_pool().await,
        provider_b.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let run_b = enqueue_turn_by(&su, &ws, member_b, "member-b-ok").await;
    let stats_b = worker_b.drain_once().await.expect("drain member_b");
    assert_eq!(stats_b.answered, 1);
    assert_eq!(provider_b.call_slots(), vec!["primary"]);
    let (st_b, ts_b): (String, Option<chrono::DateTime<chrono::Utc>>) =
        sqlx::query_as("SELECT status, unknown_marked_at FROM model_key_attempt WHERE run_id = $1")
            .bind(run_b)
            .fetch_one(&su)
            .await
            .expect("member_b attempt");
    assert_eq!(st_b, "settled");
    assert!(ts_b.is_none());

    // 4. Same requester (owner) on a different key (pinned to fb1) succeeds (AC6).
    with_provider_link_admin_tx(&su, ws.workspace_id, move |conn| {
        Box::pin(async move {
            upsert_agent_pin(
                conn,
                ws.workspace_id,
                ws.agent_id,
                PinKind::TeamLink,
                Some(1),
                Some(&redacted_endpoint_label("https://api.openai.com/v1")),
                ws.owner_id,
            )
            .await?;
            Ok(())
        })
    })
    .await
    .expect("pin to fb1");
    let provider_other_key = Arc::new(ScriptedKeyProvider::new(vec![(
        "fb1",
        KEY_FB1,
        KeyBehavior::Succeed("other-key-ok".into()),
    )]));
    let worker_other_key = AgentWorker::new(
        momo_worker_pool().await,
        provider_other_key.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let _ = enqueue_turn(&su, &ws, PRICED_MODEL, "other-key", None, None).await;
    let stats_ok = worker_other_key
        .drain_once()
        .await
        .expect("drain other key");
    assert_eq!(stats_ok.answered, 1);
    assert_eq!(provider_other_key.call_slots(), vec!["fb1"]);

    // 5. Stored unknown_marked_at boundary: 899s ago -> blocked (0 sends); 900s ago -> open (1 send).
    let ws_899 = seed_workspace(&su, "unk-899", PRICED_MODEL).await;
    let provider_899 = Arc::new(ScriptedKeyProvider::new(vec![
        (
            "primary",
            KEY_PRIMARY,
            KeyBehavior::Succeed("too-early".into()),
        ),
        ("fb1", KEY_FB1, KeyBehavior::Succeed("no-fallback".into())),
    ]));
    let worker_899 = AgentWorker::new(
        momo_worker_pool().await,
        provider_899.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let _ = enqueue_turn(&su, &ws_899, PRICED_MODEL, "at-899s", None, None).await;
    seed_unknown_attempt_ago(&su, &ws_899, primary_id, ws_899.owner_id, 899).await;
    let _ = worker_899.drain_once().await.expect("drain 899s");
    assert!(
        provider_899.call_slots().is_empty(),
        "899s after unknown_marked_at must remain blocked"
    );

    let ws_900 = seed_workspace(&su, "unk-900", PRICED_MODEL).await;
    seed_unknown_attempt_ago(&su, &ws_900, primary_id, ws_900.owner_id, 900).await;
    let provider_900 = Arc::new(ScriptedKeyProvider::new(vec![(
        "primary",
        KEY_PRIMARY,
        KeyBehavior::Succeed("opened-at-900s".into()),
    )]));
    let worker_900 = AgentWorker::new(
        momo_worker_pool().await,
        provider_900.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta),
    );
    let _ = enqueue_turn(&su, &ws_900, PRICED_MODEL, "at-900s", None, None).await;
    let stats_900 = worker_900.drain_once().await.expect("drain 900s");
    assert_eq!(stats_900.answered, 1);
    assert_eq!(
        provider_900.call_slots(),
        vec!["primary"],
        "900s after unknown_marked_at must open"
    );

    let logs = captured_logs.lock().expect("logs lock").clone();
    assert_no_test_key_leak(&logs, "unknown mark tracing logs");
    reset_instance(&su).await;
}

/// #7792 (로18-2-후속): 4-unknown confirmation hold persists across restart + 24h even after all
/// pending unknowns are closed to 0; another requester on the same team key still succeeds;
/// shortfall alert is recorded once separately; confirming releases only new runs (never replays
/// stopped runs); archived channel or private transition without membership produces 0 sends and
/// 0 messages written.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (#7792 AC1 · AC2 · AC3 · AC4)"]
async fn ac_unknown_hold_persists_across_restart_and_24h_until_confirmed_and_blocks_archived_or_private_channel(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws = seed_workspace(&su, "hold-main", PRICED_MODEL).await;
    let member_b = add_human_member(&su, &ws, "hold-req-b").await;
    let (primary_id, fb_ids) = seed_primary_and_chain(
        &su,
        &ws,
        vec![(1, "https://api.openai.com/v1", KEY_FB1, true)],
    )
    .await;
    let meta = vec![
        (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
        (fb_ids[0], LiveKeyFailoverMeta::consented("org-beta")),
    ];

    // 1. Accumulate 3 -> 4 unknown attempts for ws.owner_id on primary_id (spacing >15m so each
    //    turn sends and times out through the real worker path).
    let mut unknown_runs = Vec::new();
    for idx in 1..=4 {
        if idx > 1 {
            // Backdate existing unknown attempts by 16m so cooldown opens for the next send.
            sqlx::query(
                "ALTER TABLE model_key_attempt DISABLE TRIGGER model_key_attempt_unknown_hold_trg",
            )
            .execute(&su)
            .await
            .expect("disable trigger for test time shift");
            sqlx::query(
                "UPDATE model_key_attempt \
                    SET unknown_marked_at = now() - interval '16 minutes' \
                  WHERE workspace_id = $1 AND key_ref_id = $2 AND status = 'unknown'",
            )
            .bind(ws.workspace_id)
            .bind(primary_id)
            .execute(&su)
            .await
            .expect("shift unknown_marked_at");
            sqlx::query(
                "ALTER TABLE model_key_attempt ENABLE TRIGGER model_key_attempt_unknown_hold_trg",
            )
            .execute(&su)
            .await
            .expect("re-enable trigger");
        }
        let provider = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::Fail(ProviderError::TimedOut(format!("lost-{idx}"))),
            ),
            ("fb1", KEY_FB1, KeyBehavior::Succeed("no-fb".into())),
        ]));
        let worker = AgentWorker::new(
            momo_worker_pool().await,
            provider.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(true, meta.clone()),
        );
        let run_id = enqueue_turn(&su, &ws, PRICED_MODEL, &format!("to-{idx}"), None, None).await;
        let _ = worker.drain_once().await.expect("drain timeout");
        assert_eq!(provider.call_slots(), vec!["primary"]);
        unknown_runs.push(run_id);

        let (hold_cnt, alert_cnt): (i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM model_key_unknown_hold WHERE workspace_id = $1 AND key_ref_id = $2), \
                    (SELECT COUNT(*) FROM model_key_unknown_alert WHERE workspace_id = $1 AND key_ref_id = $2 AND reason = 'unknown_threshold_hold')",
        )
        .bind(ws.workspace_id)
        .bind(primary_id)
        .fetch_one(&su)
        .await
        .expect("count holds and alerts");
        if idx < 4 {
            assert_eq!(
                (hold_cnt, alert_cnt),
                (0, 0),
                "attempt {idx} must not latch"
            );
        } else {
            assert_eq!(
                (hold_cnt, alert_cnt),
                (1, 1),
                "4th attempt must latch 1 hold + 1 alert"
            );
        }
    }

    // 2. Close all 4 unknown attempts (pending 4 -> 0) and shift timestamps > 24h ago.
    let attempt_rows: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT run_id, id FROM model_key_attempt \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND status = 'unknown'",
    )
    .bind(ws.workspace_id)
    .bind(primary_id)
    .fetch_all(&su)
    .await
    .expect("read unknown attempts");
    assert_eq!(attempt_rows.len(), 4);
    for (run_id, att_id) in attempt_rows {
        with_tenant_tx(&su, ws.workspace_id, move |conn| {
            Box::pin(async move {
                sqlx::query(
                    "SELECT set_config('app.member_id', $1, true), \
                            set_config('app.requester_member_id', $1, true)",
                )
                .bind(ws.owner_id.to_string())
                .execute(&mut *conn)
                .await?;
                sqlx::query(
                    "SELECT outcome FROM model_key_ledger_close_unknown($1, $2, $3, 'not_billed', 'ref-close', NULL)",
                )
                .bind(ws.workspace_id)
                .bind(run_id)
                .bind(att_id)
                .fetch_one(&mut *conn)
                .await?;
                Ok(())
            })
        })
        .await
        .expect("close unknown attempt");
    }
    sqlx::query("ALTER TABLE model_key_attempt DISABLE TRIGGER model_key_attempt_unknown_hold_trg")
        .execute(&su)
        .await
        .expect("disable trigger for 25h shift");
    sqlx::query(
        "UPDATE model_key_attempt SET unknown_marked_at = now() - interval '25 hours' \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND unknown_marked_at IS NOT NULL",
    )
    .bind(ws.workspace_id)
    .bind(primary_id)
    .execute(&su)
    .await
    .expect("shift 25h");
    sqlx::query("ALTER TABLE model_key_attempt ENABLE TRIGGER model_key_attempt_unknown_hold_trg")
        .execute(&su)
        .await
        .expect("re-enable trigger");

    // 3. Construct a brand-new AgentWorker (simulating restart) after 25h with pending == 0:
    //    ws.owner_id is STILL blocked (0 sends, 0 fallback); member_b on SAME team key gets 1 send!
    let provider_restart = Arc::new(ScriptedKeyProvider::new(vec![
        (
            "primary",
            KEY_PRIMARY,
            KeyBehavior::Succeed("must-not-send".into()),
        ),
        (
            "fb1",
            KEY_FB1,
            KeyBehavior::Succeed("must-not-fallback".into()),
        ),
    ]));
    let worker_restarted = AgentWorker::new(
        momo_worker_pool().await,
        provider_restart.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let stopped_run = enqueue_turn(&su, &ws, PRICED_MODEL, "after-restart-25h", None, None).await;
    let _ = worker_restarted
        .drain_once()
        .await
        .expect("drain after restart");
    assert!(
        provider_restart.call_slots().is_empty(),
        "pending=0 + restart + 25h must stay blocked until confirmed"
    );

    let provider_b = Arc::new(ScriptedKeyProvider::new(vec![(
        "primary",
        KEY_PRIMARY,
        KeyBehavior::Succeed("member-b-allowed".into()),
    )]));
    let worker_b = AgentWorker::new(
        momo_worker_pool().await,
        provider_b.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let _ = enqueue_turn_by(&su, &ws, member_b, "b-while-a-held").await;
    let stats_b = worker_b.drain_once().await.expect("drain member_b");
    assert_eq!(stats_b.answered, 1);
    assert_eq!(provider_b.call_slots(), vec!["primary"]);

    // 4. Confirm the hold as ws.owner_id: stopped_run is NOT replayed (0 sends), while a NEW run
    //    for ws.owner_id succeeds (1 send).
    let hold_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM model_key_unknown_hold \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND confirmed_at IS NULL",
    )
    .bind(ws.workspace_id)
    .bind(primary_id)
    .fetch_one(&su)
    .await
    .expect("active hold id");
    with_tenant_tx(&su, ws.workspace_id, move |conn| {
        Box::pin(async move {
            let updated = sqlx::query(
                "UPDATE model_key_unknown_hold \
                    SET confirmed_at = now(), confirmed_by = $2, updated_at = now() \
                  WHERE workspace_id = $1 AND id = $3 AND confirmed_at IS NULL",
            )
            .bind(ws.workspace_id)
            .bind(ws.owner_id)
            .bind(hold_id)
            .execute(&mut *conn)
            .await?;
            assert_eq!(updated.rows_affected(), 1);
            Ok(())
        })
    })
    .await
    .expect("confirm hold");

    // Draining without queueing a new run sends 0 calls (stopped_run stays failed, not replayed).
    let provider_no_replay = Arc::new(ScriptedKeyProvider::new(vec![(
        "primary",
        KEY_PRIMARY,
        KeyBehavior::Succeed("never-replay".into()),
    )]));
    let worker_no_replay = AgentWorker::new(
        momo_worker_pool().await,
        provider_no_replay.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let _ = worker_no_replay
        .drain_once()
        .await
        .expect("drain no replay");
    assert!(provider_no_replay.call_slots().is_empty());
    let stopped_status: String =
        sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
            .bind(stopped_run)
            .fetch_one(&su)
            .await
            .expect("stopped run status");
    assert_eq!(stopped_status, "failed");

    // New run after confirm succeeds (1 send).
    let provider_resumed = Arc::new(ScriptedKeyProvider::new(vec![(
        "primary",
        KEY_PRIMARY,
        KeyBehavior::Succeed("resumed-ok".into()),
    )]));
    let worker_resumed = AgentWorker::new(
        momo_worker_pool().await,
        provider_resumed.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let _ = enqueue_turn(&su, &ws, PRICED_MODEL, "after-confirm", None, None).await;
    let stats_resumed = worker_resumed.drain_once().await.expect("drain resumed");
    assert_eq!(stats_resumed.answered, 1);
    assert_eq!(provider_resumed.call_slots(), vec!["primary"]);

    // 5. AC1 shortfall alert via live worker: cap=1_000_000 ($1.00, >= request max ~11k micro-USD),
    //    unknown_reserved=1_000_000, cooldown elapsed -> request fits remaining_confirmed without
    //    unknown, so shortfall is strictly due to unknown reservation (`BlockedByUnknownReservation`).
    //    Two stops produce 0 sends (no fallback to fb1) and exactly 1 'unknown_reservation_shortfall'
    //    alert (separate from the 1 'unknown_threshold_hold' alert).
    let ws_sf = seed_workspace(&su, "hold-sf", PRICED_MODEL).await;
    seed_unknown_attempt_ago(&su, &ws_sf, primary_id, ws_sf.owner_id, 960).await;
    sqlx::query(
        "UPDATE model_key_period_balance \
            SET unknown_reserved_micro_usd = 1000000 \
          WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(ws_sf.workspace_id)
    .bind(primary_id)
    .execute(&su)
    .await
    .expect("set unknown_reserved=1_000_000");
    sqlx::query(
        "INSERT INTO model_key_limit (workspace_id, key_ref_id, key_scope, optional_limit_micro_usd, period_tz) \
         VALUES ($1, $2, 'team', 1000000, 'UTC')",
    )
    .bind(ws_sf.workspace_id)
    .bind(primary_id)
    .execute(&su)
    .await
    .expect("seed cap=1_000_000");
    for n in 1..=2 {
        let p_sf = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::Succeed("blocked".into()),
            ),
            ("fb1", KEY_FB1, KeyBehavior::Succeed("no-fb".into())),
        ]));
        let w_sf = AgentWorker::new(
            momo_worker_pool().await,
            p_sf.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(true, meta.clone()),
        );
        let _ = enqueue_turn(&su, &ws_sf, PRICED_MODEL, &format!("sf-{n}"), None, None).await;
        let _ = w_sf.drain_once().await.expect("drain sf");
        assert!(p_sf.call_slots().is_empty());
    }
    let sf_alerts: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM model_key_unknown_alert \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND reason = 'unknown_reservation_shortfall'",
    )
    .bind(ws_sf.workspace_id)
    .bind(primary_id)
    .fetch_one(&su)
    .await
    .expect("count shortfall alerts");
    assert_eq!(
        sf_alerts, 1,
        "repeated shortfall stops must record exactly 1 alert"
    );

    // 6. AC4: archived channel and private channel without membership -> 0 sends, 0 messages written.
    let agent_msgs_before_archive: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM message WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3",
    )
    .bind(ws.workspace_id)
    .bind(ws.channel_id)
    .bind(ws.agent_id)
    .fetch_one(&su)
    .await
    .expect("count agent msgs before archive");
    let _ = enqueue_turn(&su, &ws, PRICED_MODEL, "queued-before-archive", None, None).await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(ws.channel_id)
        .execute(&su)
        .await
        .expect("archive channel");
    let p_arch = Arc::new(ScriptedKeyProvider::new(vec![(
        "primary",
        KEY_PRIMARY,
        KeyBehavior::Succeed("must-not-write-archived".into()),
    )]));
    let w_arch = AgentWorker::new(
        momo_worker_pool().await,
        p_arch.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let _ = w_arch.drain_once().await.expect("drain archived");
    assert!(
        p_arch.call_slots().is_empty(),
        "archived channel must produce 0 sends"
    );
    let msgs_after_archive: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM message WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3",
    )
    .bind(ws.workspace_id)
    .bind(ws.channel_id)
    .bind(ws.agent_id)
    .fetch_one(&su)
    .await
    .expect("count agent msgs after archive");
    let agent_msgs_before_priv = msgs_after_archive;
    assert_eq!(
        msgs_after_archive, agent_msgs_before_archive,
        "archived channel must write 0 agent replies"
    );

    // Unarchive, convert channel to private, and remove agent membership -> 0 writes.
    sqlx::query("UPDATE channel SET archived_at = NULL, kind = 'private' WHERE id = $1")
        .bind(ws.channel_id)
        .execute(&su)
        .await
        .expect("convert channel private");
    let _ = enqueue_turn(
        &su,
        &ws,
        PRICED_MODEL,
        "queued-before-private-kick",
        None,
        None,
    )
    .await;
    sqlx::query(
        "DELETE FROM membership WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws.workspace_id)
    .bind(ws.channel_id)
    .bind(ws.agent_id)
    .execute(&su)
    .await
    .expect("remove agent from private channel");
    let p_priv = Arc::new(ScriptedKeyProvider::new(vec![(
        "primary",
        KEY_PRIMARY,
        KeyBehavior::Succeed("must-not-deliver-private".into()),
    )]));
    let w_priv = AgentWorker::new(
        momo_worker_pool().await,
        p_priv.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta),
    );
    let _ = w_priv.drain_once().await.expect("drain private");
    let agent_msgs_after_priv: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM message WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3",
    )
    .bind(ws.workspace_id)
    .bind(ws.channel_id)
    .bind(ws.agent_id)
    .fetch_one(&su)
    .await
    .expect("count agent msgs after private");
    assert_eq!(
        agent_msgs_after_priv, agent_msgs_before_priv,
        "private channel without membership must write 0 agent replies"
    );

    reset_instance(&su).await;
}

/// #7792 High 1 & High 2 end-to-end PG regression:
/// 1. Pre-existing 4 unknown attempts (pre-migration 304 state) are migrated ONCE by the
///    304 backfill block into 1 hold + 1 alert; after pending drops 4 -> 0 and cooldown ends,
///    pre-confirm sends = 0 and post-confirm new request sends = 1.
/// 2. Post-provider-failure re-selection (`PreExecutionInsufficientBalance` on primary ->
///    `BlockedByUnknownReservation` on fb1) records 1 deduped shortfall alert for fb1 (0 fb1 sends).
/// 3. A transient 1st-attempt DB failure while inserting into `model_key_unknown_alert` recovers
///    via the worker's retry loop and still leaves exactly 1 shortfall alert row.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 · ADR-0228 #7792 High 1 · High 2)"]
async fn ac_backfill_preexisting_four_unknowns_and_shortfall_reselect_and_retry_recovery() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws = seed_workspace(&su, "backfill-7792", PRICED_MODEL).await;
    let (primary_id, fb_ids) = seed_primary_and_chain(
        &su,
        &ws,
        vec![(1, "https://api.openai.com/v1", KEY_FB1, true)],
    )
    .await;
    let fb1_id = fb_ids[0];
    let meta = vec![
        (primary_id, LiveKeyFailoverMeta::consented("org-alpha")),
        (fb1_id, LiveKeyFailoverMeta::consented("org-beta")),
    ];

    // 1. Seed 4 unknown attempts and strip hold/alert rows to reproduce pre-304 DB state.
    for _ in 0..4 {
        seed_unknown_attempt_ago(&su, &ws, primary_id, ws.owner_id, 1_500).await;
    }
    sqlx::query(
        "UPDATE model_key_period_balance SET unknown_reserved_micro_usd = 400 \
          WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(ws.workspace_id)
    .bind(primary_id)
    .execute(&su)
    .await
    .expect("align unknown_reserved for 4 seeded attempts");
    sqlx::query("DELETE FROM model_key_unknown_alert WHERE workspace_id = $1")
        .bind(ws.workspace_id)
        .execute(&su)
        .await
        .expect("clear alerts");
    sqlx::query("DELETE FROM model_key_unknown_hold WHERE workspace_id = $1")
        .bind(ws.workspace_id)
        .execute(&su)
        .await
        .expect("clear holds");

    // Extract and run the exact 304 migration backfill DO block TWICE (idempotency check).
    let mig_sql = include_str!("../../../../server/Migrations/304_model_key_unknown_hold.sql");
    const START: &str = "-- BACKFILL_START model-key-unknown-hold";
    const END: &str = "-- BACKFILL_END model-key-unknown-hold";
    let start_idx = mig_sql.find(START).expect("backfill start marker");
    let end_idx = mig_sql[start_idx..].find(END).expect("backfill end marker");
    let backfill_sql = &mig_sql[start_idx..start_idx + end_idx + END.len()];

    for run_no in 1..=2 {
        sqlx::raw_sql(backfill_sql)
            .execute(&su)
            .await
            .unwrap_or_else(|e| panic!("backfill run {run_no} failed: {e}"));
        let (holds, alerts): (i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM model_key_unknown_hold WHERE workspace_id = $1 AND key_ref_id = $2 AND confirmed_at IS NULL), \
                    (SELECT COUNT(*) FROM model_key_unknown_alert WHERE workspace_id = $1 AND key_ref_id = $2 AND reason = 'unknown_threshold_hold')",
        )
        .bind(ws.workspace_id)
        .bind(primary_id)
        .fetch_one(&su)
        .await
        .expect("count backfilled hold/alert");
        assert_eq!(
            (holds, alerts),
            (1, 1),
            "backfill pass {run_no} must leave exactly 1 hold + 1 alert"
        );
    }

    // Close all 4 unknown attempts (pending 4 -> 0) and ensure cooldown elapsed (>25h).
    let attempt_rows: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT run_id, id FROM model_key_attempt \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND status = 'unknown'",
    )
    .bind(ws.workspace_id)
    .bind(primary_id)
    .fetch_all(&su)
    .await
    .expect("read unknown attempts");
    assert_eq!(attempt_rows.len(), 4);
    for (run_id, att_id) in attempt_rows {
        with_tenant_tx(&su, ws.workspace_id, move |conn| {
            Box::pin(async move {
                sqlx::query(
                    "SELECT set_config('app.member_id', $1, true), \
                            set_config('app.requester_member_id', $1, true)",
                )
                .bind(ws.owner_id.to_string())
                .execute(&mut *conn)
                .await?;
                sqlx::query(
                    "SELECT outcome FROM model_key_ledger_close_unknown($1, $2, $3, 'not_billed', 'bf-close', NULL)",
                )
                .bind(ws.workspace_id)
                .bind(run_id)
                .bind(att_id)
                .fetch_one(&mut *conn)
                .await?;
                Ok(())
            })
        })
        .await
        .expect("close backfilled unknown");
    }
    sqlx::query("ALTER TABLE model_key_attempt DISABLE TRIGGER model_key_attempt_unknown_hold_trg")
        .execute(&su)
        .await
        .expect("disable trigger for 25h shift");
    sqlx::query(
        "UPDATE model_key_attempt SET unknown_marked_at = now() - interval '25 hours' \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND unknown_marked_at IS NOT NULL",
    )
    .bind(ws.workspace_id)
    .bind(primary_id)
    .execute(&su)
    .await
    .expect("shift 25h");
    sqlx::query("ALTER TABLE model_key_attempt ENABLE TRIGGER model_key_attempt_unknown_hold_trg")
        .execute(&su)
        .await
        .expect("re-enable trigger");

    // Pre-confirm: pending=0 + cooldown ended -> 0 sends!
    let p_pre = Arc::new(ScriptedKeyProvider::new(vec![
        ("primary", KEY_PRIMARY, KeyBehavior::Succeed("no".into())),
        ("fb1", KEY_FB1, KeyBehavior::Succeed("no-fb".into())),
    ]));
    let w_pre = AgentWorker::new(
        momo_worker_pool().await,
        p_pre.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let _ = enqueue_turn(&su, &ws, PRICED_MODEL, "bf-pre-confirm", None, None).await;
    let _ = w_pre.drain_once().await.expect("drain pre-confirm");
    assert!(
        p_pre.call_slots().is_empty(),
        "backfilled hold must block sends even after pending=0 and cooldown ended"
    );

    // Confirm hold -> new request gets 1 send!
    let hold_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM model_key_unknown_hold \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND confirmed_at IS NULL",
    )
    .bind(ws.workspace_id)
    .bind(primary_id)
    .fetch_one(&su)
    .await
    .expect("backfilled hold id");
    with_tenant_tx(&su, ws.workspace_id, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "UPDATE model_key_unknown_hold \
                    SET confirmed_at = now(), confirmed_by = $2, updated_at = now() \
                  WHERE workspace_id = $1 AND id = $3 AND confirmed_at IS NULL",
            )
            .bind(ws.workspace_id)
            .bind(ws.owner_id)
            .bind(hold_id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect("confirm backfilled hold");
    let p_post = Arc::new(ScriptedKeyProvider::new(vec![(
        "primary",
        KEY_PRIMARY,
        KeyBehavior::Succeed("ok-after-confirm".into()),
    )]));
    let w_post = AgentWorker::new(
        momo_worker_pool().await,
        p_post.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta.clone()),
    );
    let _ = enqueue_turn(&su, &ws, PRICED_MODEL, "bf-post-confirm", None, None).await;
    let stats = w_post.drain_once().await.expect("drain post-confirm");
    assert_eq!(stats.answered, 1);
    assert_eq!(p_post.call_slots(), vec!["primary"]);

    // 2. High 2: post-provider-failure re-selection shortfall on fb1 records 1 deduped alert.
    let ws_re = seed_workspace(&su, "sf-reselect", PRICED_MODEL).await;
    seed_unknown_attempt_ago(&su, &ws_re, fb1_id, ws_re.owner_id, 960).await;
    sqlx::query(
        "UPDATE model_key_period_balance SET unknown_reserved_micro_usd = 1000000 \
          WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(ws_re.workspace_id)
    .bind(fb1_id)
    .execute(&su)
    .await
    .expect("set fb1 unknown_reserved");
    sqlx::query(
        "INSERT INTO model_key_limit (workspace_id, key_ref_id, key_scope, optional_limit_micro_usd, period_tz) \
         VALUES ($1, $2, 'team', 1000000, 'UTC')",
    )
    .bind(ws_re.workspace_id)
    .bind(fb1_id)
    .execute(&su)
    .await
    .expect("set fb1 cap");

    for turn in 1..=2 {
        let p_re = Arc::new(ScriptedKeyProvider::new(vec![
            (
                "primary",
                KEY_PRIMARY,
                KeyBehavior::Fail(insufficient_quota_error_with_echoed_key(KEY_PRIMARY)),
            ),
            ("fb1", KEY_FB1, KeyBehavior::Succeed("must-not-send".into())),
        ]));
        let w_re = AgentWorker::new(
            momo_worker_pool().await,
            p_re.clone() as Arc<dyn ChatProvider>,
            failover_worker_config(true, meta.clone()),
        );
        let _ = enqueue_turn(&su, &ws_re, PRICED_MODEL, &format!("re-{turn}"), None, None).await;
        let _ = w_re.drain_once().await.expect("drain reselect shortfall");
        assert_eq!(
            p_re.call_slots(),
            vec!["primary"],
            "fb1 blocked by unknown reservation must get 0 sends"
        );
    }
    let fb1_sf_alerts: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM model_key_unknown_alert \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND reason = 'unknown_reservation_shortfall'",
    )
    .bind(ws_re.workspace_id)
    .bind(fb1_id)
    .fetch_one(&su)
    .await
    .expect("count fb1 shortfall alerts");
    assert_eq!(
        fb1_sf_alerts, 1,
        "post-provider-failure reselection shortfall must record exactly 1 deduped alert for fb1"
    );

    // 3. High 2: transient 1st-attempt DB failure while recording shortfall alert recovers on retry
    //    within the same turn and leaves 1 alert row.
    let ws_flaky = seed_workspace(&su, "sf-flaky", PRICED_MODEL).await;
    seed_unknown_attempt_ago(&su, &ws_flaky, primary_id, ws_flaky.owner_id, 960).await;
    sqlx::query(
        "UPDATE model_key_period_balance SET unknown_reserved_micro_usd = 1000000 \
          WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(ws_flaky.workspace_id)
    .bind(primary_id)
    .execute(&su)
    .await
    .expect("set flaky unknown_reserved");
    sqlx::query(
        "INSERT INTO model_key_limit (workspace_id, key_ref_id, key_scope, optional_limit_micro_usd, period_tz) \
         VALUES ($1, $2, 'team', 1000000, 'UTC')",
    )
    .bind(ws_flaky.workspace_id)
    .bind(primary_id)
    .execute(&su)
    .await
    .expect("set flaky cap");

    sqlx::raw_sql(
        "DROP SEQUENCE IF EXISTS public._test_7792_fail_once_seq; \
         CREATE SEQUENCE public._test_7792_fail_once_seq START 1; \
         CREATE OR REPLACE FUNCTION public._test_7792_fail_first_alert_insert() \
         RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ \
         BEGIN \
           IF nextval('public._test_7792_fail_once_seq') = 1 THEN \
             RAISE EXCEPTION 'injected transient alert insert failure' USING ERRCODE = '40001'; \
           END IF; \
           RETURN NEW; \
         END $$; \
         DROP TRIGGER IF EXISTS _test_7792_fail_first_alert_trg ON public.model_key_unknown_alert; \
         CREATE TRIGGER _test_7792_fail_first_alert_trg \
           BEFORE INSERT ON public.model_key_unknown_alert \
           FOR EACH ROW EXECUTE FUNCTION public._test_7792_fail_first_alert_insert();",
    )
    .execute(&su)
    .await
    .expect("install one-shot failure trigger");

    let p_flaky = Arc::new(ScriptedKeyProvider::new(vec![
        ("primary", KEY_PRIMARY, KeyBehavior::Succeed("no".into())),
        ("fb1", KEY_FB1, KeyBehavior::Succeed("no-fb".into())),
    ]));
    let w_flaky = AgentWorker::new(
        momo_worker_pool().await,
        p_flaky.clone() as Arc<dyn ChatProvider>,
        failover_worker_config(true, meta),
    );
    let _ = enqueue_turn(&su, &ws_flaky, PRICED_MODEL, "sf-flaky-1", None, None).await;
    let drain_res = w_flaky.drain_once().await;

    let _ = sqlx::raw_sql(
        "DROP TRIGGER IF EXISTS _test_7792_fail_first_alert_trg ON public.model_key_unknown_alert; \
         DROP FUNCTION IF EXISTS public._test_7792_fail_first_alert_insert(); \
         DROP SEQUENCE IF EXISTS public._test_7792_fail_once_seq;",
    )
    .execute(&su)
    .await;

    drain_res.expect("drain flaky shortfall");
    assert!(p_flaky.call_slots().is_empty());
    let flaky_alerts: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM model_key_unknown_alert \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND reason = 'unknown_reservation_shortfall'",
    )
    .bind(ws_flaky.workspace_id)
    .bind(primary_id)
    .fetch_one(&su)
    .await
    .expect("count flaky shortfall alerts");
    assert_eq!(
        flaky_alerts, 1,
        "transient first alert write failure must recover on retry and leave 1 alert row"
    );

    reset_instance(&su).await;
}
