//! ADR-0147 증보 2026-12-02 D1 · D2 · 로18 ① (#6510) — Per-key optional spend limits,
//! monthly workspace-timezone periods, atomic reservation/settlement attempt ledger, worker
//! privilege boundary, and atomic limit-write authorization + audit conformance tests.
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:<port>/<db> \
//!   cargo test -p momo-server --test model_key_ledger_conformance_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | mutation/revert that turns it red |
//! |---|---|
//! | `ac1_zero_vs_none_and_exact_fit_vs_single_request_skip` | treat `optional_limit = 0` like `NULL`, change `>` to `>=` on remaining check, or mutate spend/reserved on skip |
//! | `ac2_reservation_hold_stops_without_next_candidate_and_ceilings_override_key_limit` | allow next candidate on active-reservation hold, or check key limit before task/workspace ceilings |
//! | `ac3_concurrent_last_remaining_two_requests_100_rounds_zero_overreservation` | remove `pg_advisory_xact_lock` + `FOR UPDATE` from `model_key_ledger_reserve` |
//! | `ac4_idempotent_settlement_zeroes_reservation_and_records_overage_blocking_next_reserve` | drop `settlement_idempotency_key` check, skip clearing `active_reserved`, or clamp actual cost to reserved |
//! | `ac5_workspace_timezone_month_boundary_settles_into_prior_month_once_and_new_request_uses_new_month` | settle into `now()`'s period instead of attempt's original `period_start`, or compute month start in UTC instead of workspace TZ |
//! | `ac6_unpriced_rejected_under_each_cap_and_unlimited_personal_records_unknown_cost_not_zero` | coerce missing `model_pricing` to `0`, or allow unpriced call under key/task/workspace cap |
//! | `ac7_reorder_and_secret_rotation_preserve_key_ref_spend_and_reservations` | key period balance by chain `position` or secret fingerprint instead of `key_ref_id` |
//! | `ac8_deployed_worker_role_blocked_from_direct_table_writes_and_cross_workspace_mutations` | grant direct INSERT/UPDATE on `model_key_*` to `momo_worker`, or drop workspace/run ownership match in `model_key_ledger_reserve`/`settle` |
//! | `ac9_limit_write_authorization_and_atomic_audit_rollback_in_two_workspaces` | switch `PUT …/model-key-limits/{keyRefId}` to `require_workspace_operator` (allowing `platform:read`), allow normal member/foreign admin, or commit limit write when `write_audit` fails |

mod common;

use std::sync::Arc;

use chrono::{DateTime, Utc};
use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx::{self, Row};
use momo_db::{with_tenant_tx, with_worker_key_ledger_tx, PgPool};
use momo_server::AppState;
use momo_settings::{
    compute_period_bounds_in_tx, read_model_key_period_state_in_worker_tx,
    release_model_key_attempt_in_worker_tx, reserve_model_key_attempt_in_worker_tx,
    settle_model_key_attempt_in_worker_tx, ActualUsageInput, AttemptCostState, KeyLimitScope,
    MaxCostEstimateInput, ReleaseOutcome, ReserveAttemptRequest, ReserveOutcome,
    SettleAttemptRequest, SettleOutcome, MICRO_USD_PER_USD,
};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_worker_pool, momo_worker_pool_with_max,
    superuser_pool, test_lock,
};
use serde_json::{json, Value};
use tokio::sync::Barrier;
use uuid::Uuid;

const USD: i64 = MICRO_USD_PER_USD;

// ---------------------------------------------------------------------------
// Non-DB structural guards (always run offline)
// ---------------------------------------------------------------------------

#[test]
fn bootstrap_roles_and_runtime_roles_share_identical_model_key_ledger_lockdown_block() {
    let dev = include_str!("../../../../infra/rust/sql/bootstrap_roles.sql");
    let runtime = include_str!("../../../../infra/rust/sql/bootstrap_runtime_roles.sql");
    fn extract<'a>(src: &'a str, name: &str) -> &'a str {
        const BEGIN: &str = "-- BEGIN model-key-ledger-lockdown";
        const END: &str = "-- END model-key-ledger-lockdown";
        let start = src
            .find(BEGIN)
            .unwrap_or_else(|| panic!("{name} missing {BEGIN}"));
        let len = src[start..]
            .find(END)
            .unwrap_or_else(|| panic!("{name} missing {END}"))
            + END.len();
        &src[start..start + len]
    }

    assert_eq!(
        extract(dev, "bootstrap_roles.sql"),
        extract(runtime, "bootstrap_runtime_roles.sql"),
        "model-key-ledger-lockdown blocks must stay byte-identical"
    );
}

#[test]
fn model_key_limits_route_and_ledger_forbid_secrets_fingerprints_and_actual_balance() {
    let route_src = include_str!("../src/routes/model_key_limits.rs")
        .split("#[cfg(test)]")
        .next()
        .expect("route production half");
    let ledger_src = include_str!("../../../crates/momo-settings/src/model_key_ledger.rs")
        .split("#[cfg(test)]")
        .next()
        .expect("ledger production half");

    for (label, src) in [
        ("routes/model_key_limits.rs", route_src),
        ("momo-settings/src/model_key_ledger.rs", ledger_src),
    ] {
        for forbidden in [
            "bearer_ciphertext",
            "open_bearer",
            "seal_bearer",
            "key_fingerprint",
            "remainingBalance",
            "actualBalance",
            "providerBalance",
            "accountBalance",
            "creditBalance",
        ] {
            assert!(
                !src.contains(forbidden),
                "{label} production code must not contain `{forbidden}`"
            );
        }
    }
    assert!(
        !route_src.contains("require_workspace_operator"),
        "routes/model_key_limits.rs must never use require_workspace_operator"
    );
    assert!(
        !route_src.contains("require_instance_operator"),
        "routes/model_key_limits.rs must never use require_instance_operator"
    );
}

// ---------------------------------------------------------------------------
// Isolated PostgreSQL 18 fixture helpers
// ---------------------------------------------------------------------------

struct Human {
    id: Uuid,
    email: String,
}

struct WorkspaceFixture {
    ws: Uuid,
    owner: Human,
    admin: Human,
    member: Human,
    guest: Human,
    run: Uuid,
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@model-key-ledger.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(id.to_string())
    .execute(su)
    .await
    .expect("seed human member");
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
    .expect("seed human auth");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    Human { id, email }
}

async fn seed_workspace(su: &PgPool, hint: &str) -> WorkspaceFixture {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("{hint}-{ws}"))
        .execute(su)
        .await
        .expect("seed workspace");
    let owner = seed_human(su, ws, "owner").await;
    let admin = seed_human(su, ws, "admin").await;
    let member = seed_human(su, ws, "member").await;
    let guest = seed_human(su, ws, "guest").await;

    let agent = Uuid::new_v4();
    let handle = format!("mkl-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'ledger-priced-model', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(agent)
    .bind(ws)
    .bind(owner.id)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent membership");

    let channel = Uuid::new_v4();
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(channel)
        .bind(ws)
        .bind(format!("ch-{}", &channel.simple().to_string()[..8]))
        .execute(su)
        .await
        .expect("seed channel");

    let run = seed_run(su, ws, agent, channel).await;
    WorkspaceFixture {
        ws,
        owner,
        admin,
        member,
        guest,
        run,
    }
}

async fn seed_run(su: &PgPool, ws: Uuid, agent: Uuid, channel: Uuid) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, status) \
         VALUES ($1, $2, $3, 'running') RETURNING id",
    )
    .bind(ws)
    .bind(agent)
    .bind(channel)
    .fetch_one(su)
    .await
    .expect("seed agent_run")
}

/// Seed a workspace-scoped `model_pricing` row where 1 input token = 1 micro-USD and
/// 1 output token = 1 micro-USD (`1,000,000` tokens = 1 USD) so dollar figures are exact.
async fn seed_unit_pricing(su: &PgPool, ws: Uuid, model: &str) {
    sqlx::query(
        "INSERT INTO model_pricing \
           (workspace_id, model, currency, input_micro_usd_per_token, output_micro_usd_per_token, \
            cache_write_micro_usd_per_token, cache_read_micro_usd_per_token, reasoning_micro_usd_per_token, \
            effective_from) \
         VALUES ($1, $2, 'USD', 1.000000, 1.000000, 1.000000, 0.100000, 1.000000, now() - interval '1 day')",
    )
    .bind(ws)
    .bind(model)
    .execute(su)
    .await
    .expect("seed model_pricing");
}

#[allow(clippy::too_many_arguments)]
async fn seed_key_limit(
    su: &PgPool,
    ws: Uuid,
    key_ref_id: Uuid,
    scope: &str,
    owner_member_id: Option<Uuid>,
    optional_limit_micro_usd: Option<i64>,
    period_tz: &str,
    actor: Uuid,
) {
    sqlx::query(
        "INSERT INTO model_key_limit \
           (workspace_id, key_ref_id, key_scope, owner_member_id, optional_limit_micro_usd, period_tz, updated_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) \
         ON CONFLICT (workspace_id, key_ref_id) DO UPDATE \
            SET optional_limit_micro_usd = EXCLUDED.optional_limit_micro_usd, \
                period_tz = EXCLUDED.period_tz, \
                limit_version = model_key_limit.limit_version + 1, \
                updated_by = EXCLUDED.updated_by, \
                updated_at = now()",
    )
    .bind(ws)
    .bind(key_ref_id)
    .bind(scope)
    .bind(owner_member_id)
    .bind(optional_limit_micro_usd)
    .bind(period_tz)
    .bind(actor)
    .execute(su)
    .await
    .expect("seed model_key_limit");
}

fn estimate_for_micro_usd(micro_usd: i64) -> MaxCostEstimateInput {
    // Under unit pricing (1 micro-USD/token), uncached_input_tokens == micro_usd.
    MaxCostEstimateInput {
        uncached_input_tokens: u64::try_from(micro_usd).expect("non-negative micro_usd"),
        cache_write_tokens: 0,
        cache_read_tokens: 0,
        max_output_tokens: 0,
        max_reasoning_tokens: 0,
        max_tool_cost_micro_usd: 0,
    }
}

#[allow(clippy::too_many_arguments)]
fn base_reserve_req(
    ws: Uuid,
    run: Uuid,
    call_seq: i32,
    attempt_no: i32,
    idem: &str,
    key_ref_id: Uuid,
    key_scope: KeyLimitScope,
    model: &str,
    estimate_micro_usd: i64,
) -> ReserveAttemptRequest {
    ReserveAttemptRequest {
        workspace_id: ws,
        run_id: run,
        call_seq,
        attempt_no,
        idempotency_key: idem.to_string(),
        key_ref_id,
        key_scope,
        model: model.to_string(),
        estimate: estimate_for_micro_usd(estimate_micro_usd),
        fallback_period_tz: "UTC".to_string(),
        task_limit_micro_usd: None,
        task_prior_confirmed_micro_usd: 0,
        task_prior_reserved_micro_usd: 0,
        workspace_limit_micro_usd: None,
        workspace_prior_confirmed_micro_usd: 0,
        workspace_prior_reserved_micro_usd: 0,
    }
}

async fn run_reserve(
    worker: &PgPool,
    req: ReserveAttemptRequest,
) -> Result<momo_settings::ReserveAttemptResult, momo_db::DbError> {
    let ws = req.workspace_id;
    with_worker_key_ledger_tx(worker, ws, move |conn| {
        Box::pin(async move { reserve_model_key_attempt_in_worker_tx(conn, &req).await })
    })
    .await
}

async fn run_settle(
    worker: &PgPool,
    req: SettleAttemptRequest,
) -> Result<momo_settings::SettleAttemptResult, momo_db::DbError> {
    let ws = req.workspace_id;
    with_worker_key_ledger_tx(worker, ws, move |conn| {
        Box::pin(async move { settle_model_key_attempt_in_worker_tx(conn, &req).await })
    })
    .await
}

async fn mint_platform_read_session(su: &PgPool, ws: Uuid, member_id: Uuid) -> String {
    let token = momo_auth::sign_access(
        member_id,
        ws,
        &["platform:read".to_string()],
        TEST_JWT_SECRET,
    )
    .expect("sign platform:read token")
    .token;
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'session', $2, digest($3::text, 'sha256'), ARRAY['platform:read']::text[], 'install-op-test')",
    )
    .bind(ws)
    .bind(member_id)
    .bind(&token)
    .execute(su)
    .await
    .expect("insert session token");
    token
}

// ---------------------------------------------------------------------------
// AC1 — Optional limit 0 vs None; limit 10, spent 8 -> max 2 fits, max 2.4 skips cleanly
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6510)"]
async fn ac1_zero_vs_none_and_exact_fit_vs_single_request_skip() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let fx = seed_workspace(&su, "ac1").await;
    let model = format!("mkl-ac1-{}", fx.ws.simple());
    seed_unit_pricing(&su, fx.ws, &model).await;

    let key_zero = Uuid::new_v4();
    let key_none = Uuid::new_v4();
    let key_ten = Uuid::new_v4();
    seed_key_limit(
        &su,
        fx.ws,
        key_zero,
        "team",
        None,
        Some(0),
        "UTC",
        fx.owner.id,
    )
    .await;
    seed_key_limit(&su, fx.ws, key_none, "team", None, None, "UTC", fx.owner.id).await;
    seed_key_limit(
        &su,
        fx.ws,
        key_ten,
        "team",
        None,
        Some(10 * USD),
        "UTC",
        fx.owner.id,
    )
    .await;

    // 1) Limit 0 skips even a tiny request; limit None reserves freely.
    let r_zero = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            1,
            1,
            "ac1-zero",
            key_zero,
            KeyLimitScope::Team,
            &model,
            100,
        ),
    )
    .await
    .expect("reserve on limit=0");
    assert_eq!(r_zero.outcome, ReserveOutcome::SkipKeyLimitExhausted);
    assert_eq!(r_zero.optional_limit_micro_usd, Some(0));
    assert!(r_zero.attempt_id.is_none());
    assert!(r_zero.next_candidate_allowed);

    let r_none = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            1,
            2,
            "ac1-none",
            key_none,
            KeyLimitScope::Team,
            &model,
            50 * USD,
        ),
    )
    .await
    .expect("reserve on limit=None");
    assert_eq!(r_none.outcome, ReserveOutcome::Reserved);
    assert_eq!(r_none.optional_limit_micro_usd, None);
    assert!(r_none.attempt_id.is_some());

    // 2) Limit 10: spend & settle 8 USD.
    let first = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            2,
            1,
            "ac1-seed-8",
            key_ten,
            KeyLimitScope::Team,
            &model,
            8 * USD,
        ),
    )
    .await
    .expect("reserve 8");
    assert_eq!(first.outcome, ReserveOutcome::Reserved);
    let settled = run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id: first.attempt_id.unwrap(),
            settlement_idempotency_key: "ac1-settle-8".to_string(),
            usage: ActualUsageInput {
                prompt_tokens: (8 * USD) as u32,
                completion_tokens: 0,
                cache_write_tokens: 0,
                cached_tokens: 0,
                reasoning_tokens: 0,
                tool_cost_micro_usd: 0,
            },
        },
    )
    .await
    .expect("settle 8");
    assert_eq!(settled.outcome, SettleOutcome::Settled);
    assert_eq!(settled.confirmed_spent_micro_usd, 8 * USD);
    assert_eq!(settled.active_reserved_micro_usd, 0);

    // 3) Max 2.4 USD against remaining 2 -> skip only this request, spent stays 8, reserved stays 0.
    let r_24 = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            3,
            1,
            "ac1-try-2.4",
            key_ten,
            KeyLimitScope::Team,
            &model,
            2_400_000,
        ),
    )
    .await
    .expect("reserve 2.4");
    assert_eq!(r_24.outcome, ReserveOutcome::SkipRequestExceedsRemaining);
    assert!(r_24.attempt_id.is_none());
    assert!(r_24.next_candidate_allowed);
    assert_eq!(r_24.confirmed_spent_micro_usd, 8 * USD);
    assert_eq!(r_24.active_reserved_micro_usd, 0);

    // 4) Max 2 USD (exact match with remaining 2) -> enters (Reserved).
    let r_2 = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            4,
            1,
            "ac1-try-2",
            key_ten,
            KeyLimitScope::Team,
            &model,
            2 * USD,
        ),
    )
    .await
    .expect("reserve 2");
    assert_eq!(r_2.outcome, ReserveOutcome::Reserved);
    assert!(r_2.attempt_id.is_some());
    assert_eq!(r_2.confirmed_spent_micro_usd, 8 * USD);
    assert_eq!(r_2.active_reserved_micro_usd, 2 * USD);
}

// ---------------------------------------------------------------------------
// AC2 — Limit 10, spent 6, active reserved 3 -> max 2 stops (next_candidate = false);
//       raising key limit to 12 still stops when task or workspace ceiling is 10
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6510)"]
async fn ac2_reservation_hold_stops_without_next_candidate_and_ceilings_override_key_limit() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let fx = seed_workspace(&su, "ac2").await;
    let model = format!("mkl-ac2-{}", fx.ws.simple());
    seed_unit_pricing(&su, fx.ws, &model).await;

    let key = Uuid::new_v4();
    seed_key_limit(
        &su,
        fx.ws,
        key,
        "team",
        None,
        Some(10 * USD),
        "UTC",
        fx.owner.id,
    )
    .await;

    // Spend 6 USD and settle.
    let a1 = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            1,
            1,
            "ac2-6",
            key,
            KeyLimitScope::Team,
            &model,
            6 * USD,
        ),
    )
    .await
    .unwrap();
    run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id: a1.attempt_id.unwrap(),
            settlement_idempotency_key: "ac2-settle-6".into(),
            usage: ActualUsageInput {
                prompt_tokens: (6 * USD) as u32,
                completion_tokens: 0,
                cache_write_tokens: 0,
                cached_tokens: 0,
                reasoning_tokens: 0,
                tool_cost_micro_usd: 0,
            },
        },
    )
    .await
    .unwrap();

    // Hold active reservation 3 USD (unsettled).
    let a2 = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            2,
            1,
            "ac2-hold-3",
            key,
            KeyLimitScope::Team,
            &model,
            3 * USD,
        ),
    )
    .await
    .unwrap();
    assert_eq!(a2.outcome, ReserveOutcome::Reserved);
    assert_eq!(a2.confirmed_spent_micro_usd, 6 * USD);
    assert_eq!(a2.active_reserved_micro_usd, 3 * USD);

    // New max 2 USD -> STOP (blocked by active reservation), next_candidate_allowed == false (0 evaluations).
    let blocked = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            3,
            1,
            "ac2-try-2",
            key,
            KeyLimitScope::Team,
            &model,
            2 * USD,
        ),
    )
    .await
    .unwrap();
    assert_eq!(
        blocked.outcome,
        ReserveOutcome::StopBlockedByActiveReservation
    );
    assert!(!blocked.next_candidate_allowed);
    assert!(blocked.attempt_id.is_none());

    // Raise key limit to 12 USD: task ceiling 10 -> STOP; workspace ceiling 10 -> STOP.
    seed_key_limit(
        &su,
        fx.ws,
        key,
        "team",
        None,
        Some(12 * USD),
        "UTC",
        fx.owner.id,
    )
    .await;

    let mut req_task = base_reserve_req(
        fx.ws,
        fx.run,
        4,
        1,
        "ac2-task-cap",
        key,
        KeyLimitScope::Team,
        &model,
        2 * USD,
    );
    req_task.task_limit_micro_usd = Some(10 * USD);
    let r_task = run_reserve(&worker, req_task).await.unwrap();
    assert_eq!(r_task.outcome, ReserveOutcome::StopTaskBudgetExceeded);
    assert!(!r_task.next_candidate_allowed);

    let mut req_ws = base_reserve_req(
        fx.ws,
        fx.run,
        5,
        1,
        "ac2-ws-cap",
        key,
        KeyLimitScope::Team,
        &model,
        2 * USD,
    );
    req_ws.workspace_limit_micro_usd = Some(10 * USD);
    let r_ws = run_reserve(&worker, req_ws).await.unwrap();
    assert_eq!(r_ws.outcome, ReserveOutcome::StopWorkspaceCapExceeded);
    assert!(!r_ws.next_candidate_allowed);
}

// ---------------------------------------------------------------------------
// AC3 — Two simultaneous max-2 requests racing for final remaining 2 (100 rounds, 0 over-reserve)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6510)"]
async fn ac3_concurrent_last_remaining_two_requests_100_rounds_zero_overreservation() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool_with_max(8).await;
    let fx = seed_workspace(&su, "ac3").await;
    let model = format!("mkl-ac3-{}", fx.ws.simple());
    seed_unit_pricing(&su, fx.ws, &model).await;

    let key = Uuid::new_v4();
    seed_key_limit(
        &su,
        fx.ws,
        key,
        "team",
        None,
        Some(10 * USD),
        "UTC",
        fx.owner.id,
    )
    .await;

    // Seed 8 USD confirmed spend so exactly 2 USD remain.
    let base = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            1,
            1,
            "ac3-base-8",
            key,
            KeyLimitScope::Team,
            &model,
            8 * USD,
        ),
    )
    .await
    .unwrap();
    run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id: base.attempt_id.unwrap(),
            settlement_idempotency_key: "ac3-base-settle".into(),
            usage: ActualUsageInput {
                prompt_tokens: (8 * USD) as u32,
                completion_tokens: 0,
                cache_write_tokens: 0,
                cached_tokens: 0,
                reasoning_tokens: 0,
                tool_cost_micro_usd: 0,
            },
        },
    )
    .await
    .unwrap();

    for round in 1..=100_i32 {
        let barrier = Arc::new(Barrier::new(2));
        let run_a = fx.run;
        let run_b = fx.run;
        let req_a = base_reserve_req(
            fx.ws,
            run_a,
            round * 10 + 1,
            1,
            &format!("ac3-r{round}-a"),
            key,
            KeyLimitScope::Team,
            &model,
            2 * USD,
        );
        let req_b = base_reserve_req(
            fx.ws,
            run_b,
            round * 10 + 2,
            1,
            &format!("ac3-r{round}-b"),
            key,
            KeyLimitScope::Team,
            &model,
            2 * USD,
        );

        let w1 = worker.clone();
        let w2 = worker.clone();
        let b1 = Arc::clone(&barrier);
        let b2 = Arc::clone(&barrier);

        let (res_a, res_b) = tokio::join!(
            tokio::spawn(async move {
                b1.wait().await;
                run_reserve(&w1, req_a).await.expect("worker A reserve")
            }),
            tokio::spawn(async move {
                b2.wait().await;
                run_reserve(&w2, req_b).await.expect("worker B reserve")
            }),
        );
        let ra = res_a.expect("join A");
        let rb = res_b.expect("join B");

        let winners: Vec<Uuid> = [&ra, &rb]
            .into_iter()
            .filter(|r| r.outcome == ReserveOutcome::Reserved)
            .map(|r| r.attempt_id.expect("winner attempt_id"))
            .collect();
        assert_eq!(
            winners.len(),
            1,
            "round {round}: exactly 1 concurrent request must succeed (got A={:?}, B={:?})",
            ra.outcome,
            rb.outcome
        );

        // Verify persisted balance never exceeded 10 USD (confirmed 8 + active_reserved 2).
        let state = with_worker_key_ledger_tx(&worker, fx.ws, move |conn| {
            Box::pin(async move {
                read_model_key_period_state_in_worker_tx(conn, fx.ws, key, "UTC").await
            })
        })
        .await
        .expect("read period state");
        assert_eq!(state.confirmed_spent_micro_usd, 8 * USD);
        assert_eq!(
            state.active_reserved_micro_usd,
            2 * USD,
            "round {round}: over-reservation detected"
        );

        // Release the winning reservation so the next round starts with exact remaining 2 USD.
        let winner_id = winners[0];
        let rel = with_worker_key_ledger_tx(&worker, fx.ws, move |conn| {
            Box::pin(async move {
                release_model_key_attempt_in_worker_tx(conn, fx.ws, fx.run, winner_id).await
            })
        })
        .await
        .expect("release winning attempt");
        assert_eq!(rel.outcome, ReleaseOutcome::Released);
        assert_eq!(rel.active_reserved_micro_usd, 0);
    }
}

// ---------------------------------------------------------------------------
// AC4 — Duplicate settlement idempotency key settles once; actual 3 > reserved 2 records
//       overage 1, zeroes reservation, and rejects next reservation
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6510)"]
async fn ac4_idempotent_settlement_zeroes_reservation_and_records_overage_blocking_next_reserve() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let fx = seed_workspace(&su, "ac4").await;
    let model = format!("mkl-ac4-{}", fx.ws.simple());
    seed_unit_pricing(&su, fx.ws, &model).await;

    let key = Uuid::new_v4();
    seed_key_limit(
        &su,
        fx.ws,
        key,
        "team",
        None,
        Some(10 * USD),
        "UTC",
        fx.owner.id,
    )
    .await;

    // Seed 7 USD confirmed spend.
    let a0 = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            1,
            1,
            "ac4-7",
            key,
            KeyLimitScope::Team,
            &model,
            7 * USD,
        ),
    )
    .await
    .unwrap();
    run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id: a0.attempt_id.unwrap(),
            settlement_idempotency_key: "ac4-settle-7".into(),
            usage: ActualUsageInput {
                prompt_tokens: (7 * USD) as u32,
                completion_tokens: 0,
                cache_write_tokens: 0,
                cached_tokens: 0,
                reasoning_tokens: 0,
                tool_cost_micro_usd: 0,
            },
        },
    )
    .await
    .unwrap();

    // Reserve 2 USD (remaining 3).
    let a1 = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            2,
            1,
            "ac4-res-2",
            key,
            KeyLimitScope::Team,
            &model,
            2 * USD,
        ),
    )
    .await
    .unwrap();
    assert_eq!(a1.outcome, ReserveOutcome::Reserved);
    assert_eq!(a1.active_reserved_micro_usd, 2 * USD);
    let a1_id = a1.attempt_id.unwrap();

    // Settle #1 with actual 3 USD (> reserved 2 -> overage 1 USD).
    let s1 = run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id: a1_id,
            settlement_idempotency_key: "ac4-dup-key".into(),
            usage: ActualUsageInput {
                prompt_tokens: (3 * USD) as u32,
                completion_tokens: 0,
                cache_write_tokens: 0,
                cached_tokens: 0,
                reasoning_tokens: 0,
                tool_cost_micro_usd: 0,
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(s1.outcome, SettleOutcome::Settled);
    assert_eq!(s1.actual_cost_micro_usd, Some(3 * USD));
    assert_eq!(s1.overage_micro_usd, USD);
    assert_eq!(s1.active_reserved_micro_usd, 0);
    assert_eq!(s1.confirmed_spent_micro_usd, 10 * USD);

    // Settle #2 with the SAME settlement_idempotency_key -> no second charge!
    let s2 = run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id: a1_id,
            settlement_idempotency_key: "ac4-dup-key".into(),
            usage: ActualUsageInput {
                prompt_tokens: (3 * USD) as u32,
                completion_tokens: 0,
                cache_write_tokens: 0,
                cached_tokens: 0,
                reasoning_tokens: 0,
                tool_cost_micro_usd: 0,
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(s2.outcome, SettleOutcome::AlreadySettled);
    assert_eq!(s2.active_reserved_micro_usd, 0);
    assert_eq!(s2.confirmed_spent_micro_usd, 10 * USD);

    // Next reservation must be rejected because overage brought confirmed to limit (10 USD).
    let next = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            3,
            1,
            "ac4-after-overage",
            key,
            KeyLimitScope::Team,
            &model,
            100,
        ),
    )
    .await
    .unwrap();
    assert_eq!(next.outcome, ReserveOutcome::SkipKeyLimitExhausted);
    assert!(next.attempt_id.is_none());
}

// ---------------------------------------------------------------------------
// AC5 — Workspace timezone month boundary: pre-midnight reservation settled twice
//       post-midnight attaches once to prior month; fresh post-midnight request uses new month
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6510)"]
async fn ac5_workspace_timezone_month_boundary_settles_into_prior_month_once_and_new_request_uses_new_month(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = momo_worker_pool().await;
    let fx = seed_workspace(&su, "ac5").await;
    let model = format!("mkl-ac5-{}", fx.ws.simple());
    seed_unit_pricing(&su, fx.ws, &model).await;

    // 1) Verify Postgres IANA bounds split Asia/Seoul midnight cleanly vs UTC.
    let kst_before = DateTime::parse_from_rfc3339("2026-11-30T14:59:59Z")
        .unwrap()
        .with_timezone(&Utc);
    let kst_after = DateTime::parse_from_rfc3339("2026-11-30T15:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let (b_before, b_after) = with_tenant_tx(&app, fx.ws, move |conn| {
        Box::pin(async move {
            let before = compute_period_bounds_in_tx(conn, "Asia/Seoul", kst_before).await?;
            let after = compute_period_bounds_in_tx(conn, "Asia/Seoul", kst_after).await?;
            Ok((before, after))
        })
    })
    .await
    .expect("compute Asia/Seoul month bounds");
    assert_eq!(b_before.period_end, kst_after);
    assert_eq!(b_after.period_start, kst_after);

    // 2) Seed a key with limit 10 USD in Asia/Seoul and a reservation created 1 second before
    //    the current Asia/Seoul month's 00:00 boundary (exhausting the prior month).
    let key = Uuid::new_v4();
    seed_key_limit(
        &su,
        fx.ws,
        key,
        "team",
        None,
        Some(10 * USD),
        "Asia/Seoul",
        fx.owner.id,
    )
    .await;

    let current_bounds: (DateTime<Utc>, DateTime<Utc>) = sqlx::query_as(
        "SELECT period_start, period_end FROM model_key_ledger_period_bounds('Asia/Seoul', now())",
    )
    .fetch_one(&su)
    .await
    .expect("current Asia/Seoul month bounds");
    let prior_instant = current_bounds.0 - chrono::Duration::seconds(1);
    let prior_bounds: (DateTime<Utc>, DateTime<Utc>) = sqlx::query_as(
        "SELECT period_start, period_end FROM model_key_ledger_period_bounds('Asia/Seoul', $1)",
    )
    .bind(prior_instant)
    .fetch_one(&su)
    .await
    .expect("prior Asia/Seoul month bounds");
    assert_eq!(prior_bounds.1, current_bounds.0);

    // Seed prior month's balance (confirmed 8 USD, active_reserved 2 USD) + reserved attempt.
    sqlx::query(
        "INSERT INTO model_key_period_balance \
           (workspace_id, key_ref_id, period_tz, period_start, period_end, \
            confirmed_spent_micro_usd, active_reserved_micro_usd, unknown_reserved_micro_usd) \
         VALUES ($1, $2, 'Asia/Seoul', $3, $4, $5, $6, 0)",
    )
    .bind(fx.ws)
    .bind(key)
    .bind(prior_bounds.0)
    .bind(prior_bounds.1)
    .bind(8 * USD)
    .bind(2 * USD)
    .execute(&su)
    .await
    .expect("seed prior month balance");

    let prior_attempt_id: Uuid = sqlx::query_scalar(
        "INSERT INTO model_key_attempt \
           (workspace_id, run_id, call_seq, attempt_no, idempotency_key, key_ref_id, key_scope, \
            model, pricing_version, input_pico_usd_per_token, output_pico_usd_per_token, \
            cache_write_pico_usd_per_token, cache_read_pico_usd_per_token, reasoning_pico_usd_per_token, \
            applied_limit_version, applied_limit_micro_usd, period_tz, period_start, period_end, \
            max_output_tokens, cost_state, max_reserved_micro_usd, status, reserved_at) \
         VALUES ($1, $2, 1, 1, 'ac5-prior-res', $3, 'team', $4, 'model_pricing:seed@1', \
                 1000000, 1000000, 1000000, 100000, 1000000, \
                 1, $5, 'Asia/Seoul', $6, $7, 0, 'priced', $8, 'reserved', $9) \
         RETURNING id",
    )
    .bind(fx.ws)
    .bind(fx.run)
    .bind(key)
    .bind(&model)
    .bind(10 * USD)
    .bind(prior_bounds.0)
    .bind(prior_bounds.1)
    .bind(2 * USD)
    .bind(prior_instant)
    .fetch_one(&su)
    .await
    .expect("seed prior month attempt");

    // 3) Settle the prior-month attempt TWICE after rollover (at now() in the new month).
    let settle_req = SettleAttemptRequest {
        workspace_id: fx.ws,
        run_id: fx.run,
        attempt_id: prior_attempt_id,
        settlement_idempotency_key: "ac5-prior-settle".into(),
        usage: ActualUsageInput {
            prompt_tokens: (2 * USD) as u32,
            completion_tokens: 0,
            cache_write_tokens: 0,
            cached_tokens: 0,
            reasoning_tokens: 0,
            tool_cost_micro_usd: 0,
        },
    };
    let s1 = run_settle(&worker, settle_req.clone()).await.unwrap();
    let s2 = run_settle(&worker, settle_req).await.unwrap();
    assert_eq!(s1.outcome, SettleOutcome::Settled);
    assert_eq!(s1.period_start, prior_bounds.0);
    assert_eq!(s1.confirmed_spent_micro_usd, 10 * USD);
    assert_eq!(s1.active_reserved_micro_usd, 0);
    assert_eq!(s2.outcome, SettleOutcome::AlreadySettled);
    assert_eq!(s2.period_start, prior_bounds.0);
    assert_eq!(s2.confirmed_spent_micro_usd, 10 * USD);

    // 4) New request right now (new month) is evaluated against the new month's fresh 0 spend -> enters!
    let fresh = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            2,
            1,
            "ac5-new-month-req",
            key,
            KeyLimitScope::Team,
            &model,
            9 * USD,
        ),
    )
    .await
    .unwrap();
    assert_eq!(fresh.outcome, ReserveOutcome::Reserved);
    assert_eq!(fresh.period_start, current_bounds.0);
    assert_eq!(fresh.confirmed_spent_micro_usd, 0);
    assert_eq!(fresh.active_reserved_micro_usd, 9 * USD);
}

// ---------------------------------------------------------------------------
// AC6 — Unpriced path: each cap rejects (0 calls counted as 0 USD); unlimited personal key
//       records attempt + token usage with cost = NULL ("모름")
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6510)"]
async fn ac6_unpriced_rejected_under_each_cap_and_unlimited_personal_records_unknown_cost_not_zero()
{
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let fx = seed_workspace(&su, "ac6").await;
    let unpriced_model = format!("definitely-unpriced-{}", fx.ws.simple());

    let personal_capped = Uuid::new_v4();
    let personal_unlimited = Uuid::new_v4();
    seed_key_limit(
        &su,
        fx.ws,
        personal_capped,
        "personal",
        Some(fx.member.id),
        Some(10 * USD),
        "UTC",
        fx.member.id,
    )
    .await;
    seed_key_limit(
        &su,
        fx.ws,
        personal_unlimited,
        "personal",
        Some(fx.member.id),
        None,
        "UTC",
        fx.member.id,
    )
    .await;

    // 1) Key limit on unpriced path -> rejected.
    let r_key = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            1,
            1,
            "ac6-key-cap",
            personal_capped,
            KeyLimitScope::Personal,
            &unpriced_model,
            1_000,
        ),
    )
    .await
    .unwrap();
    assert_eq!(r_key.outcome, ReserveOutcome::StopMissingPricing);
    assert!(r_key.attempt_id.is_none());

    // 2) Task cap on unpriced path -> rejected.
    let mut req_task = base_reserve_req(
        fx.ws,
        fx.run,
        2,
        1,
        "ac6-task-cap",
        personal_unlimited,
        KeyLimitScope::Personal,
        &unpriced_model,
        1_000,
    );
    req_task.task_limit_micro_usd = Some(10 * USD);
    let r_task = run_reserve(&worker, req_task).await.unwrap();
    assert_eq!(r_task.outcome, ReserveOutcome::StopMissingPricing);
    assert!(r_task.attempt_id.is_none());

    // 3) Workspace cap on unpriced path -> rejected.
    let mut req_ws = base_reserve_req(
        fx.ws,
        fx.run,
        3,
        1,
        "ac6-ws-cap",
        personal_unlimited,
        KeyLimitScope::Personal,
        &unpriced_model,
        1_000,
    );
    req_ws.workspace_limit_micro_usd = Some(10 * USD);
    let r_ws = run_reserve(&worker, req_ws).await.unwrap();
    assert_eq!(r_ws.outcome, ReserveOutcome::StopMissingPricing);
    assert!(r_ws.attempt_id.is_none());

    // 4) Unlimited personal key with ZERO caps anywhere -> enters, records attempt + usage,
    //    cost stays NULL (unknown_unpriced), never coerced to 0 USD.
    let r_free = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            4,
            1,
            "ac6-free-personal",
            personal_unlimited,
            KeyLimitScope::Personal,
            &unpriced_model,
            1_000,
        ),
    )
    .await
    .unwrap();
    assert_eq!(r_free.outcome, ReserveOutcome::Reserved);
    assert_eq!(r_free.cost_state, AttemptCostState::UnknownUnpriced);
    assert_eq!(r_free.max_reserved_micro_usd, None);
    let attempt_id = r_free.attempt_id.unwrap();

    let settled = run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id,
            settlement_idempotency_key: "ac6-free-settle".into(),
            usage: ActualUsageInput {
                prompt_tokens: 1234,
                completion_tokens: 567,
                cache_write_tokens: 0,
                cached_tokens: 0,
                reasoning_tokens: 0,
                tool_cost_micro_usd: 0,
            },
        },
    )
    .await
    .unwrap();
    assert_eq!(settled.outcome, SettleOutcome::Settled);
    assert_eq!(settled.cost_state, AttemptCostState::UnknownUnpriced);
    assert_eq!(settled.actual_cost_micro_usd, None);

    // Confirm DB row stored tokens + NULL cost + unpriced_attempt_count = 1 (0 unpriced rows with cost=0).
    let row = sqlx::query(
        "SELECT cost_state, max_reserved_micro_usd, actual_cost_micro_usd, prompt_tokens, completion_tokens \
           FROM model_key_attempt WHERE id = $1",
    )
    .bind(attempt_id)
    .fetch_one(&su)
    .await
    .expect("read attempt row");
    assert_eq!(row.get::<String, _>("cost_state"), "unknown_unpriced");
    assert_eq!(row.get::<Option<i64>, _>("max_reserved_micro_usd"), None);
    assert_eq!(row.get::<Option<i64>, _>("actual_cost_micro_usd"), None);
    assert_eq!(row.get::<Option<i32>, _>("prompt_tokens"), Some(1234));
    assert_eq!(row.get::<Option<i32>, _>("completion_tokens"), Some(567));

    let zero_coerced: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM model_key_attempt \
          WHERE workspace_id = $1 AND pricing_version IS NULL AND actual_cost_micro_usd IS NOT NULL",
    )
    .bind(fx.ws)
    .fetch_one(&su)
    .await
    .expect("count zero-coerced rows");
    assert_eq!(zero_coerced, 0);
}

// ---------------------------------------------------------------------------
// AC7 — Reordering chain position or rotating key secret preserves key_ref_id spend & holds
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6510)"]
async fn ac7_reorder_and_secret_rotation_preserve_key_ref_spend_and_reservations() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let fx = seed_workspace(&su, "ac7").await;
    let model = format!("mkl-ac7-{}", fx.ws.simple());
    seed_unit_pricing(&su, fx.ws, &model).await;

    // Seed a provider_link_chain hop whose UUID id serves as the position-independent key_ref_id.
    let key_ref_id = Uuid::new_v4();
    let pos_initial: i32 = 9001;
    let pos_reordered: i32 = 9002;
    sqlx::query(
        "INSERT INTO provider_link_chain (id, position, base_url, bearer_ciphertext, mode, enabled) \
         VALUES ($1, $2, 'https://api.example.test/v1', $3, 'external-hermes', true) \
         ON CONFLICT (position) DO NOTHING",
    )
    .bind(key_ref_id)
    .bind(pos_initial)
    .bind(b"sealed-v1-secret-ciphertext".as_slice())
    .execute(&su)
    .await
    .expect("seed provider_link_chain hop");

    seed_key_limit(
        &su,
        fx.ws,
        key_ref_id,
        "team",
        None,
        Some(10 * USD),
        "UTC",
        fx.owner.id,
    )
    .await;

    // Spend 5 USD (settled) + hold 3 USD (active reservation).
    let a1 = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            1,
            1,
            "ac7-5",
            key_ref_id,
            KeyLimitScope::Team,
            &model,
            5 * USD,
        ),
    )
    .await
    .unwrap();
    run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id: a1.attempt_id.unwrap(),
            settlement_idempotency_key: "ac7-settle-5".into(),
            usage: ActualUsageInput {
                prompt_tokens: (5 * USD) as u32,
                completion_tokens: 0,
                cache_write_tokens: 0,
                cached_tokens: 0,
                reasoning_tokens: 0,
                tool_cost_micro_usd: 0,
            },
        },
    )
    .await
    .unwrap();
    let a2 = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            2,
            1,
            "ac7-hold-3",
            key_ref_id,
            KeyLimitScope::Team,
            &model,
            3 * USD,
        ),
    )
    .await
    .unwrap();
    assert_eq!(a2.outcome, ReserveOutcome::Reserved);

    // Reorder position AND rotate bearer_ciphertext on the same key_ref_id.
    sqlx::query(
        "UPDATE provider_link_chain SET position = $2, bearer_ciphertext = $3 WHERE id = $1",
    )
    .bind(key_ref_id)
    .bind(pos_reordered)
    .bind(b"sealed-v2-rotated-ciphertext".as_slice())
    .execute(&su)
    .await
    .expect("reorder and rotate key");

    // Period spend (5 USD) and active reservation (3 USD) remain intact -> 3 USD request stops!
    let state = with_worker_key_ledger_tx(&worker, fx.ws, move |conn| {
        Box::pin(async move {
            read_model_key_period_state_in_worker_tx(conn, fx.ws, key_ref_id, "UTC").await
        })
    })
    .await
    .expect("read period state after reorder/rotation");
    assert_eq!(state.confirmed_spent_micro_usd, 5 * USD);
    assert_eq!(state.active_reserved_micro_usd, 3 * USD);

    let after = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            3,
            1,
            "ac7-after-rotate",
            key_ref_id,
            KeyLimitScope::Team,
            &model,
            3 * USD,
        ),
    )
    .await
    .unwrap();
    assert_eq!(
        after.outcome,
        ReserveOutcome::StopBlockedByActiveReservation
    );

    // Clean up global provider_link_chain test row.
    sqlx::query("DELETE FROM provider_link_chain WHERE id = $1")
        .bind(key_ref_id)
        .execute(&su)
        .await
        .expect("cleanup provider_link_chain");
}

// ---------------------------------------------------------------------------
// AC8 — Deployed worker role (`momo_worker`) has 0 direct table privileges on ledger tables,
//       cannot write/mutate another workspace's rows, while valid same-workspace run succeeds
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6510)"]
async fn ac8_deployed_worker_role_blocked_from_direct_table_writes_and_cross_workspace_mutations() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let fx_a = seed_workspace(&su, "ac8-a").await;
    let fx_b = seed_workspace(&su, "ac8-b").await;
    let model = format!("mkl-ac8-{}", fx_a.ws.simple());
    seed_unit_pricing(&su, fx_a.ws, &model).await;
    seed_unit_pricing(&su, fx_b.ws, &model).await;

    let key_a = Uuid::new_v4();
    let key_b = Uuid::new_v4();

    // 1) Privilege matrix on the live DB: momo_worker holds ZERO table privileges on all 3 tables.
    for table in [
        "public.model_key_limit",
        "public.model_key_period_balance",
        "public.model_key_attempt",
    ] {
        for priv_name in ["SELECT", "INSERT", "UPDATE", "DELETE"] {
            let has_priv: bool =
                sqlx::query_scalar("SELECT has_table_privilege('momo_worker', $1, $2)")
                    .bind(table)
                    .bind(priv_name)
                    .fetch_one(&su)
                    .await
                    .expect("check privilege");
            assert!(
                !has_priv,
                "momo_worker must NOT hold direct {priv_name} on {table}"
            );
        }
    }

    // 2) Direct SQL INSERT/UPDATE/SELECT by `momo_worker` on all 3 ledger tables MUST fail (42501).
    let direct_limit = sqlx::query(
        "INSERT INTO model_key_limit (workspace_id, key_ref_id, key_scope, optional_limit_micro_usd) \
         VALUES ($1, $2, 'team', 1000)",
    )
    .bind(fx_b.ws)
    .bind(key_b)
    .execute(&worker)
    .await;
    assert!(
        direct_limit.is_err(),
        "momo_worker direct INSERT into model_key_limit must be denied"
    );

    let direct_balance = sqlx::query(
        "INSERT INTO model_key_period_balance \
           (workspace_id, key_ref_id, period_tz, period_start, period_end) \
         VALUES ($1, $2, 'UTC', now(), now() + interval '1 day')",
    )
    .bind(fx_b.ws)
    .bind(key_b)
    .execute(&worker)
    .await;
    assert!(
        direct_balance.is_err(),
        "momo_worker direct INSERT into model_key_period_balance must be denied"
    );

    let direct_attempt_select =
        sqlx::query("SELECT id FROM model_key_attempt WHERE workspace_id = $1")
            .bind(fx_b.ws)
            .fetch_all(&worker)
            .await;
    assert!(
        direct_attempt_select.is_err(),
        "momo_worker direct SELECT on model_key_attempt must be denied"
    );

    // 3) Calling the worker definer directly WITHOUT `SET LOCAL ROLE momo_key_ledger_worker` fails
    //    (because membership is WITH INHERIT FALSE, SET TRUE).
    let no_set_role = sqlx::query("SELECT * FROM model_key_ledger_period_state($1, $2, 'UTC')")
        .bind(fx_a.ws)
        .bind(key_a)
        .fetch_one(&worker)
        .await;
    assert!(
        no_set_role.is_err(),
        "momo_worker must not inherit EXECUTE on model_key_ledger_* without SET LOCAL ROLE"
    );

    // 4) Cross-workspace mismatch through the narrow function: binding app.workspace_id = ws_a
    //    while passing ws_b or ws_b's run_id MUST be rejected -> 0 rows written in ws_b!
    let cross_run_err = run_reserve(
        &worker,
        base_reserve_req(
            fx_a.ws,
            fx_b.run, // run belongs to ws_b, NOT ws_a!
            1,
            1,
            "ac8-cross-run",
            key_a,
            KeyLimitScope::Team,
            &model,
            1000,
        ),
    )
    .await;
    assert!(
        cross_run_err.is_err(),
        "reserve with foreign workspace run_id must be rejected"
    );

    let model_for_cross = model.clone();
    let cross_ws_param_err = with_worker_key_ledger_tx(&worker, fx_a.ws, move |conn| {
        Box::pin(async move {
            let req = base_reserve_req(
                fx_b.ws, // parameter ws_b mismatches bound app.workspace_id = ws_a!
                fx_b.run,
                1,
                1,
                "ac8-cross-ws",
                key_b,
                KeyLimitScope::Team,
                &model_for_cross,
                1000,
            );
            reserve_model_key_attempt_in_worker_tx(conn, &req).await
        })
    })
    .await;
    assert!(
        cross_ws_param_err.is_err(),
        "reserve with mismatched workspace_id vs app.workspace_id must be rejected"
    );

    let ws_b_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM model_key_attempt WHERE workspace_id = $1")
            .bind(fx_b.ws)
            .fetch_one(&su)
            .await
            .expect("count ws_b attempt rows");
    assert_eq!(ws_b_rows, 0, "0 ledger rows may be inserted into ws_b");

    // 5) Positive control: same-workspace run via `with_worker_key_ledger_tx` succeeds cleanly.
    let ok_res = run_reserve(
        &worker,
        base_reserve_req(
            fx_a.ws,
            fx_a.run,
            1,
            1,
            "ac8-valid-a",
            key_a,
            KeyLimitScope::Team,
            &model,
            1000,
        ),
    )
    .await
    .expect("valid same-workspace worker reserve must succeed");
    assert_eq!(ok_res.outcome, ReserveOutcome::Reserved);
}

// ---------------------------------------------------------------------------
// AC9 & AC10 — Limit write authorization (member / foreign admin / install-operator-only -> 0),
//              allowed change writes 1 audit row (actor/time/before/after), audit failure rolls
//              back 0 limit changes, and responses contain 0 secrets / fingerprints / actual balance
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6510)"]
async fn ac9_limit_write_authorization_and_atomic_audit_rollback_in_two_workspaces() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx_a = seed_workspace(&su, "ac9-a").await;
    let fx_b = seed_workspace(&su, "ac9-b").await;

    // Configure settings with fx_a.member and fx_b.owner listed in PLATFORM_ADMIN_EMAILS so we
    // prove BOTH `platform:read` AND `PLATFORM_ADMIN_EMAILS` installation-operator credentials
    // alone STILL cannot change workspace A's team key limits!
    let settings = momo_server::config::SettingsConfig {
        platform_admin_emails: vec![fx_a.member.email.clone(), fx_b.owner.email.clone()],
        ..Default::default()
    };
    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(settings);
    let base = serve_state(state).await;
    let http = reqwest::Client::new();

    let tok_a_admin = login(&http, &base, fx_a.ws, &fx_a.admin.email).await;
    let tok_a_member = login(&http, &base, fx_a.ws, &fx_a.member.email).await;
    let tok_a_guest = login(&http, &base, fx_a.ws, &fx_a.guest.email).await;
    let tok_b_admin = login(&http, &base, fx_b.ws, &fx_b.admin.email).await;
    let tok_b_install_op_owner = login(&http, &base, fx_b.ws, &fx_b.owner.email).await;
    let tok_a_install_op_scope = mint_platform_read_session(&su, fx_a.ws, fx_a.member.id).await;

    let team_key_ref = Uuid::new_v4();
    let url = format!(
        "{base}/v1/workspaces/{}/model-key-limits/{team_key_ref}",
        fx_a.ws
    );
    let payload = json!({
        "keyScope": "team",
        "optionalLimitMicroUsd": 10 * USD,
        "periodTz": "Asia/Seoul",
    });

    // Negative controls: normal member (even listed in PLATFORM_ADMIN_EMAILS), guest,
    // foreign workspace admin, foreign workspace owner in PLATFORM_ADMIN_EMAILS, and
    // installation-operator `platform:read` session -> ALL 403, 0 rows persisted!
    for (label, tok) in [
        ("normal member in ws_a", &tok_a_member),
        ("guest in ws_a", &tok_a_guest),
        ("admin of ws_b", &tok_b_admin),
        (
            "install-operator email owner of ws_b",
            &tok_b_install_op_owner,
        ),
        (
            "install-operator platform:read member in ws_a",
            &tok_a_install_op_scope,
        ),
    ] {
        let resp = http
            .put(&url)
            .bearer_auth(tok)
            .json(&payload)
            .send()
            .await
            .expect("send denied PUT");
        assert_eq!(resp.status(), 403, "{label} must be refused with 403");
    }

    let rows_after_denied: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM model_key_limit WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(fx_a.ws)
    .bind(team_key_ref)
    .fetch_one(&su)
    .await
    .expect("count limit rows");
    assert_eq!(rows_after_denied, 0, "denied callers must persist 0 rows");

    // Positive control: workspace A admin succeeds (200) -> 1 limit row + 1 audit row (actor/time/before/after).
    let resp_ok = http
        .put(&url)
        .bearer_auth(&tok_a_admin)
        .json(&payload)
        .send()
        .await
        .expect("send allowed PUT");
    assert_eq!(resp_ok.status(), 200);
    let body_text = resp_ok.text().await.expect("response body");
    for forbidden in [
        "remainingBalance",
        "actualBalance",
        "providerBalance",
        "apiKey",
        "fingerprint",
    ] {
        assert!(
            !body_text.contains(forbidden),
            "HTTP response must not contain `{forbidden}`: {body_text}"
        );
    }
    let body: Value = serde_json::from_str(&body_text).expect("parse response JSON");
    assert_eq!(body["scopeNote"], "workspace_recorded_estimate_only");
    assert_eq!(body["optionalLimitMicroUsd"], 10 * USD);
    assert_eq!(body["periodTz"], "Asia/Seoul");

    let audits: Vec<(Option<Uuid>, Value)> = sqlx::query_as(
        "SELECT actor_member_id, detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'model_key_limit.updated' AND target_id = $2",
    )
    .bind(fx_a.ws)
    .bind(team_key_ref)
    .fetch_all(&su)
    .await
    .expect("read audit rows");
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0].0, Some(fx_a.admin.id));
    assert!(audits[0].1["changed_at_ms"].is_i64());
    assert!(audits[0].1["before"].is_null());
    assert_eq!(audits[0].1["after"]["optional_limit_micro_usd"], 10 * USD);

    // Atomic rollback test: install a failing BEFORE INSERT trigger on `audit_log` for this
    // workspace's action, issue a valid PUT changing limit to 25 USD -> MUST fail (500) and
    // leave `model_key_limit` unchanged at 10 USD (0 changes persisted)!
    sqlx::query(
        "CREATE OR REPLACE FUNCTION test_fail_model_key_limit_audit() RETURNS trigger \
         LANGUAGE plpgsql AS $$ BEGIN \
           IF NEW.action = 'model_key_limit.updated' THEN \
             RAISE EXCEPTION 'simulated audit_log failure (#6510 AC9)'; \
           END IF; \
           RETURN NEW; \
         END $$",
    )
    .execute(&su)
    .await
    .expect("create fail trigger fn");
    sqlx::query(
        "CREATE TRIGGER test_fail_model_key_limit_audit_trg \
           BEFORE INSERT ON audit_log \
           FOR EACH ROW EXECUTE FUNCTION test_fail_model_key_limit_audit()",
    )
    .execute(&su)
    .await
    .expect("attach fail trigger");

    let fail_resp = http
        .put(&url)
        .bearer_auth(&tok_a_admin)
        .json(&json!({
            "keyScope": "team",
            "optionalLimitMicroUsd": 25 * USD,
            "periodTz": "Asia/Seoul",
        }))
        .send()
        .await
        .expect("send PUT under failing audit trigger");

    // Always clean up the temporary trigger immediately before asserting.
    sqlx::query("DROP TRIGGER IF EXISTS test_fail_model_key_limit_audit_trg ON audit_log")
        .execute(&su)
        .await
        .expect("drop fail trigger");
    sqlx::query("DROP FUNCTION IF EXISTS test_fail_model_key_limit_audit()")
        .execute(&su)
        .await
        .expect("drop fail trigger fn");

    assert_eq!(
        fail_resp.status(),
        500,
        "audit failure must fail the request"
    );
    let fail_text = fail_resp.text().await.expect("error body");
    assert!(
        !fail_text.contains("simulated audit_log failure"),
        "500 response must not leak internal SQL trigger details"
    );

    let persisted_limit: (Option<i64>, i64) = sqlx::query_as(
        "SELECT optional_limit_micro_usd, limit_version FROM model_key_limit \
          WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(fx_a.ws)
    .bind(team_key_ref)
    .fetch_one(&su)
    .await
    .expect("read persisted limit after rollback");
    assert_eq!(
        persisted_limit,
        (Some(10 * USD), 1),
        "limit write must roll back completely when audit_log insert fails"
    );
}
