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
//! | `ac9_limit_write_authorization_and_atomic_audit_rollback_in_two_workspaces` | server-side key resolution, uniform 404 on missing/inaccessible refs, atomic limit+audit rollback, and operator session setting stays off during workspace limit writes |
//! | `h1_db_limit_binding_guard_and_reserve_owner_check` | `model_key_limit_guard()` enforces real-key binding and `model_key_ledger_reserve()` enforces owner match |
//! | `team_key_ref_definer_privileges_and_app_role_rls_limit_writes` | `momo_key_ref_definer` holds column-only SELECT (zero secret columns), `model_key_team_ref_exists` is `momo_app`-only (PUBLIC 0), and `momo_app` under FORCE RLS without operator session settings passes real-key writes while refusing invalid references |
//! | `u1_concurrent_double_mark_moves_two_from_active_to_unknown_exactly_once` | (#7119) remove the advisory lock + `FOR UPDATE` or the `already_unknown` early return from `model_key_ledger_mark_unknown`, or drop `model_key_attempt_unknown_hold_trg` |
//! | `u2_bound_two_holds_across_24h_and_is_not_charged_to_the_next_month` | (#7119) move the amount in `now()`'s period instead of the attempt's |
//! | `u3_real_roles_refuse_foreign_wrong_run_terminal_and_roll_back_mid_failure` | (#7119) grant EXECUTE beyond `momo_key_ledger_worker` in the role block, or drop the `app.workspace_id` or run match in `model_key_ledger_mark_unknown` |
//! | `c1_concurrent_double_close_next_month_charges_the_original_month_once` | (#7252) drop the advisory lock + `FOR UPDATE` or the `already_closed` return from `model_key_ledger_close_unknown`, close in `now()`'s period, or skip the closing audit |
//! | `c2_only_verified_closers_with_evidence_and_audit_failure_changes_nothing` | (#7252) drop the owner/admin or personal-owner check, the `app.requester_member_id` match, the evidence check, or the `app.workspace_id` match; grant EXECUTE beyond `momo_app`; or write the audit outside the closing transaction |
//! | `w1_two_requesters_on_two_team_keys_race_for_the_workspace_ceiling_and_one_reserves` | (#7256) drop or narrow the workspace advisory lock in `model_key_ledger_reserve`, or sum only the requested key's balance under the workspace ceiling |
//! | `w1_workspace_monthly_cap_route_auth_validation_audit_and_live_reserve` | (#7737 · #7994) weaken owner/admin-only auth, drop `check_workspace_monthly_cap_write_allowed` (letting numeric PUT persist before enforcement is ready), break `null` clear + atomic audit rollback, or ignore pre-existing workspace cap during concurrent reserves |
//! | `w2_workspace_monthly_cap_crossing_from_real_settle_and_budget_totals` | (#7943) add active/unknown reservations to confirmed spend, skip `SettleOutcome::Settled` or `b_conf < cap` guard, or drop workspace/month match in `evaluate_workspace_monthly_cap_crossing` |
//! | `f1_replay_carries_existing_attempt_status_and_denies_transmit_right_for_finished_attempts` | (#6592 AC1) drop `attempt_status` on replay or treat `IdempotentReplay` as `KeyLimitVerdict::Fits` / granted transmit right |
//! | `f2_settle_release_state_guards_and_unknown_close_preserves_sibling_active_reservation` | (#6592 AC2) let worker settle/release proceed on `unknown` without `55000` guard, or subtract unknown close from `active_reserved` |
//! | `f3_mixed_capped_and_uncapped_concurrent_reserves_respect_db_workspace_and_task_ceilings` | (#6592 AC3) gate workspace/task advisory locks on caller arguments or ignore DB-stored workspace/task ceilings when caller passes `NULL` |
//! | `f4_stop_reason_parity_across_policy_ledger_and_sql_on_mixed_reservations` | (#6592 AC4) check only `unknown_reserved > 0` instead of the shared active/unknown tie-breaker in SQL or `evaluate_pre_call_reserve` |
//! | `f5_limit_guard_allows_fk_update_after_key_delete_while_blocking_identity_changes` | (#6592 AC5) re-run key existence check on every UPDATE (blocking FK `ON DELETE SET NULL`), or drop the identity-column immutability check |
//! | `u4_unknown_timing_roles_cross_ws_immutability_and_late_settle` | (#7701) grant EXECUTE beyond `momo_key_ledger_worker` on `model_key_ledger_mark_unknown(4)` or `model_key_ledger_unknown_state`, drop `unknown_marked_at` immutability, leak cross-workspace unknown counts, or allow marking unpriced attempts unknown |
//! | `u5_unknown_hold_latch_3_to_4_to_4_and_shortfall_alert_dedup_with_rls_and_roles` | (#7792) drop hold latch at 4, duplicate threshold alert on 3->4->4, conflate shortfall alert with threshold alert, leak cross-workspace holds/alerts, or widen table/function grants beyond lockdown |
//! | `u6_unknown_hold_confirm_r77_permissions_zero_balance_delta_concurrency_and_expired_token` | (#7792) weaken R77 role/owner checks on confirm/list, allow confirming while pending >= 4, mutate balances or replay outbox on confirm, duplicate confirm audit under concurrency, allow expired JWT, or drop revocation serialization |

mod common;

use std::sync::Arc;

use chrono::{DateTime, Utc};
use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx::{self, Row};
use momo_db::{with_tenant_tx, with_worker_key_ledger_tx, PgPool};
use momo_server::AppState;
use momo_settings::{
    compute_period_bounds_in_tx, evaluate_candidates, evaluate_pre_call_reserve,
    judge_single_key_pre_call, mark_unknown_model_key_attempt_in_worker_tx,
    read_model_key_period_state_in_worker_tx, read_model_key_unknown_state_in_worker_tx,
    record_unknown_shortfall_alert_in_worker_tx, release_model_key_attempt_in_worker_tx,
    reserve_model_key_attempt_in_worker_tx, settle_model_key_attempt_in_worker_tx,
    ActualUsageInput, AttemptCostState, AttemptStatus, BillingOrg, CandidateDecisionDetail,
    CandidateEvaluationInput, KeyCandidate, KeyCandidateSource, KeyLimitScope, KeyLimitVerdict,
    KeyUsageFlags, KeyUsagePurpose, MarkUnknownOutcome, MaxCostEstimateInput, ModelAllowance,
    ModelCallKind, ModelKeyStopReason, OptionalKeyLimit, PreCallReserveCheckInput,
    RecordShortfallAlertRequest, ReleaseOutcome, ReserveAttemptRequest, ReserveOutcome,
    ReserveTransmitRight, SelectedEntitlement, SettleAttemptRequest, SettleOutcome,
    ShortfallAlertOutcome, TeamCostAttribution, TeamLimitMode, MICRO_USD_PER_USD,
};
use momo_settings::{
    evaluate_workspace_monthly_cap_crossing, read_model_key_budget_totals_in_worker_tx,
    WorkspaceBudgetTotalsSnapshot,
};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_worker_pool, momo_worker_pool_with_max,
    role_pool_with_max, superuser_pool, test_lock,
};
use serde_json::{json, Value};
use tokio::sync::{oneshot, Barrier};
use tokio::time::{timeout, Duration};
use uuid::Uuid;

const USD: i64 = MICRO_USD_PER_USD;

// ---------------------------------------------------------------------------
// Non-DB structural guards (always run offline)
// ---------------------------------------------------------------------------

#[test]
fn bootstrap_roles_and_runtime_roles_share_identical_model_key_ledger_lockdown_block() {
    const BEGIN: &str = "-- BEGIN model-key-ledger-lockdown";
    let migrations_dir = std::path::Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../server/Migrations"
    ));
    let mut carrying_migrations: Vec<(i64, std::path::PathBuf, String)> =
        std::fs::read_dir(migrations_dir)
            .expect("read server/Migrations")
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let path = entry.path();
                let name = path.file_name()?.to_str()?;
                if !name.ends_with(".sql") {
                    return None;
                }
                let num: i64 = name.split('_').next()?.parse().ok()?;
                let sql = std::fs::read_to_string(&path).expect("read migration");
                if sql.contains(BEGIN) {
                    Some((num, path, sql))
                } else {
                    None
                }
            })
            .collect();
    carrying_migrations.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let (_, _, migration) = carrying_migrations
        .pop()
        .expect("expected at least one migration carrying model-key-ledger-lockdown");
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

    let mig_block = extract(&migration, "model_key_ledger migration");
    let dev_block = extract(dev, "bootstrap_roles.sql");
    let runtime_block = extract(runtime, "bootstrap_runtime_roles.sql");
    assert_eq!(
        mig_block, dev_block,
        "model-key-ledger-lockdown blocks must stay byte-identical between migration and bootstrap_roles.sql"
    );
    assert_eq!(
        dev_block, runtime_block,
        "model-key-ledger-lockdown blocks must stay byte-identical between bootstrap files"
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
            "provider_link_admin",
            "with_tenant_tx_conditional_provider_link_read",
            "with_provider_link_admin_tx",
            "with_provider_link_admin_readonly_tx",
            "bind_admin_guc",
        ] {
            assert!(
                !src.contains(forbidden),
                "{label} production code must not contain `{forbidden}`"
            );
        }
    }
    for forbidden in [
        "require_workspace_operator",
        "require_instance_operator",
        "set_config",
    ] {
        assert!(
            !route_src.contains(forbidden),
            "routes/model_key_limits.rs must never use `{forbidden}`"
        );
    }
    for forbidden in ["FROM provider_link", "FROM provider_link_chain"] {
        assert!(
            !ledger_src.contains(forbidden),
            "momo-settings/src/model_key_ledger.rs must use model_key_team_ref_exists instead of `{forbidden}`"
        );
    }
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

async fn seed_team_primary_key(su: &PgPool) -> (Uuid, bool) {
    let existing: Option<Uuid> =
        sqlx::query_scalar("SELECT credential_id FROM provider_link WHERE id = true")
            .fetch_optional(su)
            .await
            .expect("check existing provider_link");
    if let Some(id) = existing {
        return (id, false);
    }
    let credential_id: Uuid = sqlx::query_scalar(
        "INSERT INTO provider_link (id, base_url, bearer_ciphertext, mode) \
         VALUES (true, 'https://primary.ledger.test/v1', $1, 'external-hermes') \
         RETURNING credential_id",
    )
    .bind(b"test-sealed-primary-key".as_slice())
    .fetch_one(su)
    .await
    .expect("seed provider_link");
    (credential_id, true)
}

async fn cleanup_team_primary_key(su: &PgPool, credential_id: Uuid, created: bool) {
    if created {
        sqlx::query("DELETE FROM provider_link WHERE id = true AND credential_id = $1")
            .bind(credential_id)
            .execute(su)
            .await
            .expect("cleanup provider_link");
    }
}

async fn seed_team_chain_key(su: &PgPool, position: i32, enabled: bool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO provider_link_chain (id, position, base_url, bearer_ciphertext, mode, enabled) \
         VALUES ($1, $2, $3, $4, 'external-hermes', $5) \
         ON CONFLICT (position) DO UPDATE \
            SET id = EXCLUDED.id, base_url = EXCLUDED.base_url, enabled = EXCLUDED.enabled",
    )
    .bind(id)
    .bind(position)
    .bind(format!("https://chain-{position}.ledger.test/v1"))
    .bind(b"test-sealed-chain-key".as_slice())
    .bind(enabled)
    .execute(su)
    .await
    .expect("seed provider_link_chain");
    id
}

async fn cleanup_team_chain_keys(su: &PgPool, ids: &[Uuid]) {
    if ids.is_empty() {
        return;
    }
    sqlx::query("DELETE FROM provider_link_chain WHERE id = ANY($1)")
        .bind(ids)
        .execute(su)
        .await
        .expect("cleanup provider_link_chain");
}

async fn seed_personal_key(su: &PgPool, ws: Uuid, owner_member_id: Uuid, issued_by: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    let fingerprint = format!("{:032x}{:032x}", id.as_u128(), owner_member_id.as_u128());
    sqlx::query(
        "INSERT INTO personal_provider_link \
           (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by) \
         VALUES ($1, $2, $3, 'openai', 'https://api.personal.ledger.test/v1', $4, $5, $6)",
    )
    .bind(id)
    .bind(ws)
    .bind(owner_member_id)
    .bind(b"test-sealed-personal-key".as_slice())
    .bind(&fingerprint)
    .bind(issued_by)
    .execute(su)
    .await
    .expect("seed personal_provider_link");
    id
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
    key_owner_member_id: Option<Uuid>,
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
        key_owner_member_id,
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

    let key_zero = seed_team_chain_key(&su, 9101, true).await;
    let key_none = seed_team_chain_key(&su, 9102, true).await;
    let key_ten = seed_team_chain_key(&su, 9103, true).await;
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
            None,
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
            None,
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
            None,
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
            None,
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
            None,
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

    cleanup_team_chain_keys(&su, &[key_zero, key_none, key_ten]).await;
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

    let key = seed_team_chain_key(&su, 9201, true).await;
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
            None,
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
            None,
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
            None,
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
        None,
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
        None,
        &model,
        2 * USD,
    );
    req_ws.workspace_limit_micro_usd = Some(10 * USD);
    let r_ws = run_reserve(&worker, req_ws).await.unwrap();
    assert_eq!(r_ws.outcome, ReserveOutcome::StopWorkspaceCapExceeded);
    assert!(!r_ws.next_candidate_allowed);

    cleanup_team_chain_keys(&su, &[key]).await;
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

    let key = seed_team_chain_key(&su, 9301, true).await;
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
            None,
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
            None,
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
            None,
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

    cleanup_team_chain_keys(&su, &[key]).await;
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

    let key = seed_team_chain_key(&su, 9401, true).await;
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
            None,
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
            None,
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
            None,
            &model,
            100,
        ),
    )
    .await
    .unwrap();
    assert_eq!(next.outcome, ReserveOutcome::SkipKeyLimitExhausted);
    assert!(next.attempt_id.is_none());

    cleanup_team_chain_keys(&su, &[key]).await;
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
    let key = seed_team_chain_key(&su, 9501, true).await;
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
            None,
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

    cleanup_team_chain_keys(&su, &[key]).await;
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

    // Each active personal_provider_link is unique per (workspace, owner_member_id), so use
    // two distinct owners for the capped vs unlimited personal keys.
    let personal_capped = seed_personal_key(&su, fx.ws, fx.member.id, fx.owner.id).await;
    let personal_unlimited = seed_personal_key(&su, fx.ws, fx.owner.id, fx.owner.id).await;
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
        Some(fx.owner.id),
        None,
        "UTC",
        fx.owner.id,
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
            Some(fx.member.id),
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
        Some(fx.owner.id),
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
        Some(fx.owner.id),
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
            Some(fx.owner.id),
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
            None,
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
            None,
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
            None,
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

    let key_a = seed_team_chain_key(&su, 9801, true).await;
    let key_b = seed_team_chain_key(&su, 9802, true).await;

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
            None,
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
                None,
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
            None,
            &model,
            1000,
        ),
    )
    .await
    .expect("valid same-workspace worker reserve must succeed");
    assert_eq!(ok_res.outcome, ReserveOutcome::Reserved);

    cleanup_team_chain_keys(&su, &[key_a, key_b]).await;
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

    let tok_a_owner = login(&http, &base, fx_a.ws, &fx_a.owner.email).await;
    let tok_a_admin = login(&http, &base, fx_a.ws, &fx_a.admin.email).await;
    let tok_a_member = login(&http, &base, fx_a.ws, &fx_a.member.email).await;
    let tok_a_guest = login(&http, &base, fx_a.ws, &fx_a.guest.email).await;
    let tok_b_admin = login(&http, &base, fx_b.ws, &fx_b.admin.email).await;
    let tok_b_install_op_owner = login(&http, &base, fx_b.ws, &fx_b.owner.email).await;
    let tok_a_install_op_scope = mint_platform_read_session(&su, fx_a.ws, fx_a.member.id).await;

    // Seed real key records in PostgreSQL: primary team key, enabled + disabled backup chain keys,
    // ws_a member's personal key, ws_a admin's personal key, and ws_b member's personal key.
    let (team_primary_ref, created_primary) = seed_team_primary_key(&su).await;
    let team_chain_ref = seed_team_chain_key(&su, 9901, true).await;
    let team_disabled_ref = seed_team_chain_key(&su, 9902, false).await;
    let member_personal_ref = seed_personal_key(&su, fx_a.ws, fx_a.member.id, fx_a.admin.id).await;
    let admin_personal_ref = seed_personal_key(&su, fx_a.ws, fx_a.admin.id, fx_a.owner.id).await;
    let foreign_personal_ref = seed_personal_key(&su, fx_b.ws, fx_b.member.id, fx_b.admin.id).await;
    let missing_ref = Uuid::new_v4();

    let url_for = |key_ref: Uuid| {
        format!(
            "{base}/v1/workspaces/{}/model-key-limits/{key_ref}",
            fx_a.ws
        )
    };
    let team_payload = json!({
        "keyScope": "team",
        "optionalLimitMicroUsd": 10 * USD,
        "periodTz": "Asia/Seoul",
    });
    let personal_payload = json!({
        "keyScope": "personal",
        "optionalLimitMicroUsd": 0,
        "periodTz": "Asia/Seoul",
    });

    // Baseline 404 status + exact bytes for a non-existent key reference.
    let baseline_missing_resp = http
        .put(url_for(missing_ref))
        .bearer_auth(&tok_a_admin)
        .json(&team_payload)
        .send()
        .await
        .expect("send missing ref PUT");
    let baseline_status = baseline_missing_resp.status();
    let baseline_bytes = baseline_missing_resp
        .bytes()
        .await
        .expect("missing ref body");
    assert_eq!(baseline_status, 404);

    // 1) Pre-lookup 403 refusals (guest / foreign workspace admin / foreign install-operator)
    //    against real team key reference -> 403 and 0 rows persisted; guest gets identical 403
    //    bytes on both real and missing references.
    let guest_missing = http
        .put(url_for(missing_ref))
        .bearer_auth(&tok_a_guest)
        .json(&team_payload)
        .send()
        .await
        .expect("send guest missing PUT");
    let guest_missing_status = guest_missing.status();
    let guest_missing_bytes = guest_missing.bytes().await.expect("guest missing body");
    assert_eq!(guest_missing_status, 403);

    for (label, tok) in [
        ("guest in ws_a", &tok_a_guest),
        ("admin of ws_b", &tok_b_admin),
        (
            "install-operator email owner of ws_b",
            &tok_b_install_op_owner,
        ),
    ] {
        let resp = http
            .put(url_for(team_chain_ref))
            .bearer_auth(tok)
            .json(&team_payload)
            .send()
            .await
            .expect("send pre-lookup denied PUT");
        let status = resp.status();
        let bytes = resp.bytes().await.expect("pre-lookup denied body");
        assert_eq!(status, 403, "{label} must be refused with 403");
        if label == "guest in ws_a" {
            assert_eq!(
                bytes, guest_missing_bytes,
                "guest 403 must be byte-identical across real and missing key references"
            );
        }
    }

    // 2) Normal member and installation-operator-only member targeting real team keys
    //    (both primary and backup chain, with BOTH "team" and "personal" scopes) ->
    //    identical 404 bytes to missing ref, 0 rows persisted!
    for (label, tok, target_ref, payload) in [
        (
            "member on team chain with team scope",
            &tok_a_member,
            team_chain_ref,
            &team_payload,
        ),
        (
            "member on team chain with personal scope",
            &tok_a_member,
            team_chain_ref,
            &personal_payload,
        ),
        (
            "member on team primary with personal scope",
            &tok_a_member,
            team_primary_ref,
            &personal_payload,
        ),
        (
            "install-operator platform:read member on team chain with team scope",
            &tok_a_install_op_scope,
            team_chain_ref,
            &team_payload,
        ),
        (
            "install-operator platform:read member on team chain with personal scope",
            &tok_a_install_op_scope,
            team_chain_ref,
            &personal_payload,
        ),
        (
            "install-operator platform:read member on team primary with personal scope",
            &tok_a_install_op_scope,
            team_primary_ref,
            &personal_payload,
        ),
        (
            "member on missing ref",
            &tok_a_member,
            missing_ref,
            &personal_payload,
        ),
        (
            "member on admin personal key",
            &tok_a_member,
            admin_personal_ref,
            &personal_payload,
        ),
        (
            "member on foreign workspace personal key",
            &tok_a_member,
            foreign_personal_ref,
            &personal_payload,
        ),
    ] {
        let resp = http
            .put(url_for(target_ref))
            .bearer_auth(tok)
            .json(payload)
            .send()
            .await
            .expect("send inaccessible PUT");
        let status = resp.status();
        let bytes = resp.bytes().await.expect("inaccessible body");
        assert_eq!(
            status, baseline_status,
            "{label}: status must match missing-ref 404"
        );
        assert_eq!(
            bytes, baseline_bytes,
            "{label}: body must be byte-identical to missing-ref 404"
        );
    }

    // 3) Workspace owner/admin targeting another member's personal key, foreign workspace key,
    //    or disabled backup hop -> byte-identical 404 to missing ref, 0 rows persisted!
    for (label, tok, target_ref, payload) in [
        (
            "ws_a admin on member personal key (personal scope)",
            &tok_a_admin,
            member_personal_ref,
            &personal_payload,
        ),
        (
            "ws_a admin on member personal key (team scope)",
            &tok_a_admin,
            member_personal_ref,
            &team_payload,
        ),
        (
            "ws_a owner on member personal key (personal scope)",
            &tok_a_owner,
            member_personal_ref,
            &personal_payload,
        ),
        (
            "ws_a admin on foreign workspace personal key",
            &tok_a_admin,
            foreign_personal_ref,
            &personal_payload,
        ),
        (
            "ws_a admin on disabled backup team key",
            &tok_a_admin,
            team_disabled_ref,
            &team_payload,
        ),
        (
            "ws_a admin on missing ref (personal scope)",
            &tok_a_admin,
            missing_ref,
            &personal_payload,
        ),
    ] {
        let resp = http
            .put(url_for(target_ref))
            .bearer_auth(tok)
            .json(payload)
            .send()
            .await
            .expect("send admin denied PUT");
        let status = resp.status();
        let bytes = resp.bytes().await.expect("admin denied body");
        assert_eq!(
            status, baseline_status,
            "{label}: status must match missing-ref 404"
        );
        assert_eq!(
            bytes, baseline_bytes,
            "{label}: body must be byte-identical to missing-ref 404"
        );
    }

    let rows_after_denied: i64 =
        sqlx::query_scalar("SELECT count(*) FROM model_key_limit WHERE workspace_id = $1")
            .bind(fx_a.ws)
            .fetch_one(&su)
            .await
            .expect("count limit rows");
    assert_eq!(rows_after_denied, 0, "denied callers must persist 0 rows");

    // 4) Positive controls on the EXACT same key references:
    //    Verify invariant: `app.provider_link_admin` stays off inside workspace admin/member
    //    limit-write transactions (checked via a temporary BEFORE trigger on `model_key_limit`).
    sqlx::query(
        "CREATE OR REPLACE FUNCTION test_verify_no_operator_guc_on_limit_write() RETURNS trigger \
         LANGUAGE plpgsql AS $$ BEGIN \
           IF COALESCE(pg_catalog.current_setting('app.provider_link_admin', true), '') = 'on' THEN \
             RAISE EXCEPTION 'operator session setting must stay off during workspace limit writes (#6510)'; \
           END IF; \
           RETURN NEW; \
         END $$",
    )
    .execute(&su)
    .await
    .expect("create no-operator-guc guard trigger fn");
    sqlx::query(
        "DROP TRIGGER IF EXISTS test_verify_no_operator_guc_on_limit_write_trg ON model_key_limit",
    )
    .execute(&su)
    .await
    .expect("drop stale no-operator-guc trigger");
    sqlx::query(
        "CREATE TRIGGER test_verify_no_operator_guc_on_limit_write_trg \
           BEFORE INSERT OR UPDATE ON model_key_limit \
           FOR EACH ROW EXECUTE FUNCTION test_verify_no_operator_guc_on_limit_write()",
    )
    .execute(&su)
    .await
    .expect("attach no-operator-guc guard trigger");

    //    (a) workspace A admin sets limits on real team keys (chain + primary) -> 200 + audit 1 each.
    let resp_ok = http
        .put(url_for(team_chain_ref))
        .bearer_auth(&tok_a_admin)
        .json(&team_payload)
        .send()
        .await
        .expect("send allowed team chain PUT");
    let resp_primary_ok = http
        .put(url_for(team_primary_ref))
        .bearer_auth(&tok_a_admin)
        .json(&team_payload)
        .send()
        .await
        .expect("send allowed team primary PUT");
    //    (b) true personal key owner (`fx_a.member`) sets limit on their own personal key -> 200!
    let resp_owner_ok = http
        .put(url_for(member_personal_ref))
        .bearer_auth(&tok_a_member)
        .json(&json!({
            "keyScope": "personal",
            "optionalLimitMicroUsd": 5 * USD,
            "periodTz": "UTC",
        }))
        .send()
        .await
        .expect("send allowed personal owner PUT");

    // Clean up temporary trigger immediately before asserting so no state leaks on failure.
    sqlx::query(
        "DROP TRIGGER IF EXISTS test_verify_no_operator_guc_on_limit_write_trg ON model_key_limit",
    )
    .execute(&su)
    .await
    .expect("drop no-operator-guc trigger");
    sqlx::query("DROP FUNCTION IF EXISTS test_verify_no_operator_guc_on_limit_write()")
        .execute(&su)
        .await
        .expect("drop no-operator-guc trigger fn");

    assert_eq!(
        resp_ok.status(),
        200,
        "workspace admin team chain PUT must succeed with app.provider_link_admin off"
    );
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
    assert_eq!(body["keyScope"], "team");
    assert!(body.get("ownerMemberId").is_none());
    assert_eq!(body["optionalLimitMicroUsd"], 10 * USD);
    assert_eq!(body["periodTz"], "Asia/Seoul");

    assert_eq!(
        resp_primary_ok.status(),
        200,
        "workspace admin team primary PUT must succeed with app.provider_link_admin off"
    );

    assert_eq!(
        resp_owner_ok.status(),
        200,
        "personal key owner PUT must succeed with app.provider_link_admin off"
    );
    let owner_body: Value = resp_owner_ok.json().await.expect("parse personal PUT JSON");
    assert_eq!(owner_body["keyScope"], "personal");
    assert_eq!(owner_body["ownerMemberId"], fx_a.member.id.to_string());
    assert_eq!(owner_body["optionalLimitMicroUsd"], 5 * USD);

    //    (c) authorized caller sending mismatched keyScope gets 400 (only AFTER passing auth).
    let resp_mismatch = http
        .put(url_for(member_personal_ref))
        .bearer_auth(&tok_a_member)
        .json(&team_payload)
        .send()
        .await
        .expect("send scope mismatch PUT by owner");
    assert_eq!(resp_mismatch.status(), 400);

    // 5) Period spend visibility on GET list: record real spend on both team_chain_ref and
    //    member_personal_ref, then verify admin sees ONLY team keys (+ own personal if any)
    //    and member sees ONLY their own personal key spend.
    let worker = momo_worker_pool().await;
    let model = format!("mkl-ac9-{}", fx_a.ws.simple());
    seed_unit_pricing(&su, fx_a.ws, &model).await;
    let team_attempt = run_reserve(
        &worker,
        base_reserve_req(
            fx_a.ws,
            fx_a.run,
            1,
            1,
            "ac9-team-spend",
            team_chain_ref,
            KeyLimitScope::Team,
            None,
            &model,
            2 * USD,
        ),
    )
    .await
    .expect("reserve team spend");
    assert_eq!(team_attempt.outcome, ReserveOutcome::Reserved);
    let pers_attempt = run_reserve(
        &worker,
        base_reserve_req(
            fx_a.ws,
            fx_a.run,
            2,
            1,
            "ac9-pers-spend",
            member_personal_ref,
            KeyLimitScope::Personal,
            Some(fx_a.member.id),
            &model,
            USD,
        ),
    )
    .await
    .expect("reserve personal spend");
    assert_eq!(pers_attempt.outcome, ReserveOutcome::Reserved);

    // Runtime proof (#6592 AC6): `GET /v1/workspaces/{ws}/model-key-limits` (both admin and
    // member list reads) keeps `app.provider_link_admin` OFF. Attach a temporary RESTRICTIVE
    // SELECT policy on `model_key_limit` whose helper raises 42501 whenever the operator GUC is
    // `'on'`, verify a negative control trips it, then execute both HTTP GET requests under it.
    sqlx::query(
        "CREATE OR REPLACE FUNCTION public.test_verify_no_operator_guc_on_limit_read() \
         RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$ BEGIN \
           IF COALESCE(pg_catalog.current_setting('app.provider_link_admin', true), '') = 'on' THEN \
             RAISE EXCEPTION 'operator session setting must stay off during workspace limit reads (#6592)' \
               USING ERRCODE = '42501'; \
           END IF; \
           RETURN true; \
         END $$",
    )
    .execute(&su)
    .await
    .expect("create no-operator-guc read guard fn");
    sqlx::query(
        "GRANT EXECUTE ON FUNCTION public.test_verify_no_operator_guc_on_limit_read() TO momo_app",
    )
    .execute(&su)
    .await
    .expect("grant execute on read guard fn");
    sqlx::query(
        "DROP POLICY IF EXISTS test_verify_no_operator_guc_on_limit_read_pol ON public.model_key_limit",
    )
    .execute(&su)
    .await
    .expect("drop stale read guard policy");
    sqlx::query(
        "CREATE POLICY test_verify_no_operator_guc_on_limit_read_pol \
           ON public.model_key_limit AS RESTRICTIVE FOR SELECT TO momo_app \
           USING (public.test_verify_no_operator_guc_on_limit_read())",
    )
    .execute(&su)
    .await
    .expect("attach read guard policy");

    // Negative control: if a transaction DOES set `app.provider_link_admin = 'on'`, the read guard
    // immediately fails with SQLSTATE 42501 (proving the runtime check cannot silently go blind).
    let app_check = momo_app_pool().await;
    let ws_read_check = fx_a.ws;
    let read_guard_neg = with_tenant_tx(&app_check, ws_read_check, move |conn| {
        Box::pin(async move {
            sqlx::query("SELECT set_config('app.provider_link_admin', 'on', true)")
                .execute(&mut *conn)
                .await?;
            let _count: i64 = sqlx::query_scalar("SELECT count(*) FROM model_key_limit")
                .fetch_one(&mut *conn)
                .await?;
            Ok(())
        })
    })
    .await;

    let list_url = format!("{base}/v1/workspaces/{}/model-key-limits", fx_a.ws);
    let admin_list_resp = http
        .get(&list_url)
        .bearer_auth(&tok_a_admin)
        .send()
        .await
        .expect("admin GET list");
    let member_list_resp = http
        .get(&list_url)
        .bearer_auth(&tok_a_member)
        .send()
        .await
        .expect("member GET list");

    // Clean up temporary read guard policy/function immediately before asserting.
    sqlx::query(
        "DROP POLICY IF EXISTS test_verify_no_operator_guc_on_limit_read_pol ON public.model_key_limit",
    )
    .execute(&su)
    .await
    .expect("drop read guard policy");
    sqlx::query("DROP FUNCTION IF EXISTS public.test_verify_no_operator_guc_on_limit_read()")
        .execute(&su)
        .await
        .expect("drop read guard fn");

    assert!(
        matches!(
            read_guard_neg,
            Err(momo_db::DbError::Sqlx(sqlx::Error::Database(ref db_err)))
                if db_err.code().as_deref() == Some("42501")
        ),
        "read guard negative control must trip with 42501 when app.provider_link_admin is on: {read_guard_neg:?}"
    );
    assert_eq!(
        admin_list_resp.status(),
        200,
        "admin GET list must succeed with app.provider_link_admin off"
    );
    let admin_list: Value = admin_list_resp.json().await.expect("parse admin list");
    let admin_items = admin_list["limits"].as_array().expect("admin limits array");
    assert!(
        admin_items
            .iter()
            .any(|it| it["keyRefId"] == team_chain_ref.to_string()
                && it["workspaceSpendEstimate"]["activeReservedMicroUsd"] == 2 * USD),
        "admin list must include team key period spend"
    );
    assert!(
        !admin_items
            .iter()
            .any(|it| it["keyRefId"] == member_personal_ref.to_string()),
        "admin list must NEVER include another member's personal key or spend"
    );

    assert_eq!(
        member_list_resp.status(),
        200,
        "member GET list must succeed with app.provider_link_admin off"
    );
    let member_list: Value = member_list_resp.json().await.expect("parse member list");
    let member_items = member_list["limits"]
        .as_array()
        .expect("member limits array");
    assert_eq!(member_items.len(), 1);
    assert_eq!(member_items[0]["keyRefId"], member_personal_ref.to_string());
    assert_eq!(
        member_items[0]["workspaceSpendEstimate"]["activeReservedMicroUsd"],
        USD
    );

    let guest_list_resp = http
        .get(&list_url)
        .bearer_auth(&tok_a_guest)
        .send()
        .await
        .expect("guest GET list");
    assert_eq!(guest_list_resp.status(), 403);

    let audits: Vec<(Option<Uuid>, Value)> = sqlx::query_as(
        "SELECT actor_member_id, detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'model_key_limit.updated' AND target_id = $2",
    )
    .bind(fx_a.ws)
    .bind(team_chain_ref)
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
        .put(url_for(team_chain_ref))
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
    .bind(team_chain_ref)
    .fetch_one(&su)
    .await
    .expect("read persisted limit after rollback");
    assert_eq!(
        persisted_limit,
        (Some(10 * USD), 1),
        "limit write must roll back completely when audit_log insert fails"
    );

    cleanup_team_chain_keys(&su, &[team_chain_ref, team_disabled_ref]).await;
    cleanup_team_primary_key(&su, team_primary_ref, created_primary).await;
}

// ---------------------------------------------------------------------------
// H1 DB defense — model_key_limit_guard refuses rows without a real key record,
//                 and model_key_ledger_reserve closes on owner mismatch
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6510)"]
async fn h1_db_limit_binding_guard_and_reserve_owner_check() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let fx_a = seed_workspace(&su, "h1-a").await;
    let fx_b = seed_workspace(&su, "h1-b").await;
    let model = format!("mkl-h1-{}", fx_a.ws.simple());
    seed_unit_pricing(&su, fx_a.ws, &model).await;

    let (team_primary_ref, created_primary) = seed_team_primary_key(&su).await;
    let team_chain_ref = seed_team_chain_key(&su, 9951, true).await;
    let member_personal_ref = seed_personal_key(&su, fx_a.ws, fx_a.member.id, fx_a.admin.id).await;
    let foreign_personal_ref = seed_personal_key(&su, fx_b.ws, fx_b.member.id, fx_b.admin.id).await;
    let nonexistent_ref = Uuid::new_v4();

    // 1) Direct DB INSERT into model_key_limit without a matching real key record MUST fail.
    for (label, key_ref, scope, owner) in [
        ("missing ref as team", nonexistent_ref, "team", None),
        (
            "missing ref as personal",
            nonexistent_ref,
            "personal",
            Some(fx_a.member.id),
        ),
        (
            "real team key as personal",
            team_chain_ref,
            "personal",
            Some(fx_a.member.id),
        ),
        (
            "real personal key as team",
            member_personal_ref,
            "team",
            None,
        ),
        (
            "real personal key with wrong owner",
            member_personal_ref,
            "personal",
            Some(fx_a.admin.id),
        ),
        (
            "foreign workspace personal key in ws_a",
            foreign_personal_ref,
            "personal",
            Some(fx_a.member.id),
        ),
    ] {
        let res = sqlx::query(
            "INSERT INTO model_key_limit \
               (workspace_id, key_ref_id, key_scope, owner_member_id, optional_limit_micro_usd, period_tz, updated_by) \
             VALUES ($1, $2, $3, $4, 1000000, 'UTC', $5)",
        )
        .bind(fx_a.ws)
        .bind(key_ref)
        .bind(scope)
        .bind(owner)
        .bind(fx_a.owner.id)
        .execute(&su)
        .await;
        assert!(
            res.is_err(),
            "DB guard must reject model_key_limit INSERT for {label}"
        );
    }

    let invalid_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM model_key_limit WHERE workspace_id = $1")
            .bind(fx_a.ws)
            .fetch_one(&su)
            .await
            .expect("count invalid rows");
    assert_eq!(invalid_rows, 0, "0 invalid model_key_limit rows may exist");

    // 2) Positive control: direct DB INSERT succeeds for real primary team key, real chain key,
    //    and real personal key with its true owner.
    seed_key_limit(
        &su,
        fx_a.ws,
        team_primary_ref,
        "team",
        None,
        Some(10 * USD),
        "UTC",
        fx_a.owner.id,
    )
    .await;
    seed_key_limit(
        &su,
        fx_a.ws,
        team_chain_ref,
        "team",
        None,
        Some(10 * USD),
        "UTC",
        fx_a.owner.id,
    )
    .await;
    seed_key_limit(
        &su,
        fx_a.ws,
        member_personal_ref,
        "personal",
        Some(fx_a.member.id),
        Some(10 * USD),
        "UTC",
        fx_a.member.id,
    )
    .await;

    // 3) Reserve function owner check: mismatched owner or missing owner closes (never silently
    //    applies another member's limit row), while matching owner succeeds.
    let wrong_owner_err = run_reserve(
        &worker,
        base_reserve_req(
            fx_a.ws,
            fx_a.run,
            1,
            1,
            "h1-wrong-owner",
            member_personal_ref,
            KeyLimitScope::Personal,
            Some(fx_a.admin.id), // does NOT match limit row's owner_member_id (fx_a.member.id)
            &model,
            USD,
        ),
    )
    .await;
    assert!(
        wrong_owner_err.is_err(),
        "reserve must close when limit row owner differs from calling context owner"
    );

    let missing_owner_err = run_reserve(
        &worker,
        base_reserve_req(
            fx_a.ws,
            fx_a.run,
            2,
            1,
            "h1-missing-owner",
            member_personal_ref,
            KeyLimitScope::Personal,
            None,
            &model,
            USD,
        ),
    )
    .await;
    assert!(
        missing_owner_err.is_err(),
        "reserve must close when personal scope omits owner_member_id"
    );

    let team_with_owner_err = run_reserve(
        &worker,
        base_reserve_req(
            fx_a.ws,
            fx_a.run,
            3,
            1,
            "h1-team-with-owner",
            team_chain_ref,
            KeyLimitScope::Team,
            Some(fx_a.admin.id),
            &model,
            USD,
        ),
    )
    .await;
    assert!(
        team_with_owner_err.is_err(),
        "reserve must close when team scope carries owner_member_id"
    );

    let attempts_after_reject: i64 =
        sqlx::query_scalar("SELECT count(*) FROM model_key_attempt WHERE workspace_id = $1")
            .bind(fx_a.ws)
            .fetch_one(&su)
            .await
            .expect("count attempts");
    assert_eq!(attempts_after_reject, 0, "0 attempts on mismatched owner");

    // Positive controls for reserve: true personal owner and team(None) succeed.
    let ok_personal = run_reserve(
        &worker,
        base_reserve_req(
            fx_a.ws,
            fx_a.run,
            4,
            1,
            "h1-true-owner",
            member_personal_ref,
            KeyLimitScope::Personal,
            Some(fx_a.member.id),
            &model,
            USD,
        ),
    )
    .await
    .expect("reserve with matching personal owner must succeed");
    assert_eq!(ok_personal.outcome, ReserveOutcome::Reserved);

    let ok_team = run_reserve(
        &worker,
        base_reserve_req(
            fx_a.ws,
            fx_a.run,
            5,
            1,
            "h1-true-team",
            team_chain_ref,
            KeyLimitScope::Team,
            None,
            &model,
            USD,
        ),
    )
    .await
    .expect("reserve with team scope and None owner must succeed");
    assert_eq!(ok_team.outcome, ReserveOutcome::Reserved);

    cleanup_team_chain_keys(&su, &[team_chain_ref]).await;
    cleanup_team_primary_key(&su, team_primary_ref, created_primary).await;
}

// ---------------------------------------------------------------------------
// Read-only key-ref definer boundary & app-role (`momo_app`) RLS limit writes
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6510)"]
async fn team_key_ref_definer_privileges_and_app_role_rls_limit_writes() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = momo_worker_pool().await;
    let fx_a = seed_workspace(&su, "refdef-a").await;
    let fx_b = seed_workspace(&su, "refdef-b").await;

    let (team_primary_ref, created_primary) = seed_team_primary_key(&su).await;
    let team_chain_ref = seed_team_chain_key(&su, 9961, true).await;
    let team_disabled_ref = seed_team_chain_key(&su, 9962, false).await;
    let member_personal_ref = seed_personal_key(&su, fx_a.ws, fx_a.member.id, fx_a.admin.id).await;
    let foreign_personal_ref = seed_personal_key(&su, fx_b.ws, fx_b.member.id, fx_b.admin.id).await;
    let nonexistent_ref = Uuid::new_v4();

    // 1) Read-only definer role `momo_key_ref_definer`: NOLOGIN / NOSUPERUSER / NOBYPASSRLS,
    //    column-only SELECT on `(provider_link: id, credential_id)` and
    //    `(provider_link_chain: id, enabled)`, zero secret columns, zero writes, zero ledger tables.
    let role_flags: (bool, bool, bool) = sqlx::query_as(
        "SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'momo_key_ref_definer'",
    )
    .fetch_one(&su)
    .await
    .expect("read momo_key_ref_definer flags");
    assert_eq!(
        role_flags,
        (false, false, false),
        "momo_key_ref_definer must be NOLOGIN NOSUPERUSER NOBYPASSRLS"
    );

    // Schema CREATE, catalog-wide membership (0), and catalog-wide readable tables (exact 2) (#6592 AC6).
    let ref_definer_public_create: bool = sqlx::query_scalar(
        "SELECT has_schema_privilege('momo_key_ref_definer', 'public', 'CREATE')",
    )
    .fetch_one(&su)
    .await
    .expect("check momo_key_ref_definer public CREATE");
    assert!(
        !ref_definer_public_create,
        "momo_key_ref_definer must NOT hold CREATE on schema public"
    );
    let ref_definer_members: Vec<String> = sqlx::query_scalar(
        "SELECT m.rolname::text \
           FROM pg_auth_members am \
           JOIN pg_roles r ON r.oid = am.roleid \
           JOIN pg_roles m ON m.oid = am.member \
          WHERE r.rolname = 'momo_key_ref_definer' \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("scan pg_auth_members for momo_key_ref_definer members");
    assert!(
        ref_definer_members.is_empty(),
        "momo_key_ref_definer must have 0 members across the catalog: {ref_definer_members:?}"
    );
    let ref_definer_member_of: Vec<String> = sqlx::query_scalar(
        "SELECT r.rolname::text \
           FROM pg_auth_members am \
           JOIN pg_roles r ON r.oid = am.roleid \
           JOIN pg_roles m ON m.oid = am.member \
          WHERE m.rolname = 'momo_key_ref_definer' \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("scan pg_auth_members for momo_key_ref_definer granted roles");
    assert!(
        ref_definer_member_of.is_empty(),
        "momo_key_ref_definer must hold 0 role memberships: {ref_definer_member_of:?}"
    );
    let ref_definer_catalog_tables: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s.%s', n.nspname, c.relname) \
           FROM pg_class c \
           JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE n.nspname !~ '^pg_' \
            AND n.nspname <> 'information_schema' \
            AND c.relkind IN ('r', 'p', 'v', 'm', 'f') \
            AND ( \
              has_any_column_privilege('momo_key_ref_definer', c.oid, 'SELECT') \
              OR has_any_column_privilege('momo_key_ref_definer', c.oid, 'INSERT') \
              OR has_any_column_privilege('momo_key_ref_definer', c.oid, 'UPDATE') \
              OR has_any_column_privilege('momo_key_ref_definer', c.oid, 'REFERENCES') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'SELECT') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'INSERT') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'UPDATE') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'DELETE') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'TRUNCATE') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'REFERENCES') \
              OR has_table_privilege('momo_key_ref_definer', c.oid, 'TRIGGER') \
            ) \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("scan entire catalog for momo_key_ref_definer relation privileges");
    assert_eq!(
        ref_definer_catalog_tables,
        vec![
            "public.provider_link".to_string(),
            "public.provider_link_chain".to_string(),
        ],
        "momo_key_ref_definer must reach ONLY public.provider_link and public.provider_link_chain across the entire catalog"
    );

    let pl_select_cols: Vec<String> = sqlx::query_scalar(
        "SELECT column_name::text FROM information_schema.column_privileges \
          WHERE table_schema = 'public' AND table_name = 'provider_link' \
            AND grantee = 'momo_key_ref_definer' AND privilege_type = 'SELECT' \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("provider_link column privileges");
    assert_eq!(
        pl_select_cols,
        vec!["credential_id".to_string(), "id".to_string()],
        "momo_key_ref_definer must hold SELECT only on provider_link(id, credential_id)"
    );

    let plc_select_cols: Vec<String> = sqlx::query_scalar(
        "SELECT column_name::text FROM information_schema.column_privileges \
          WHERE table_schema = 'public' AND table_name = 'provider_link_chain' \
            AND grantee = 'momo_key_ref_definer' AND privilege_type = 'SELECT' \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("provider_link_chain column privileges");
    assert_eq!(
        plc_select_cols,
        vec!["enabled".to_string(), "id".to_string()],
        "momo_key_ref_definer must hold SELECT only on provider_link_chain(id, enabled)"
    );

    // Explicitly verify secret columns and table-level/write privileges are all false.
    for (table, secret_col) in [
        ("public.provider_link", "bearer_ciphertext"),
        ("public.provider_link", "sealed_envelope"),
        ("public.provider_link", "base_url"),
        ("public.provider_link_chain", "bearer_ciphertext"),
        ("public.provider_link_chain", "sealed_envelope"),
        ("public.provider_link_chain", "base_url"),
    ] {
        let can_read: bool = sqlx::query_scalar(
            "SELECT has_column_privilege('momo_key_ref_definer', $1, $2, 'SELECT')",
        )
        .bind(table)
        .bind(secret_col)
        .fetch_one(&su)
        .await
        .expect("check secret column privilege");
        assert!(
            !can_read,
            "momo_key_ref_definer must NOT hold SELECT on {table}.{secret_col}"
        );
    }

    for table in ["public.provider_link", "public.provider_link_chain"] {
        for priv_name in [
            "SELECT",
            "INSERT",
            "UPDATE",
            "DELETE",
            "TRUNCATE",
            "REFERENCES",
            "TRIGGER",
        ] {
            let has_tbl: bool =
                sqlx::query_scalar("SELECT has_table_privilege('momo_key_ref_definer', $1, $2)")
                    .bind(table)
                    .bind(priv_name)
                    .fetch_one(&su)
                    .await
                    .expect("check definer table privilege");
            assert!(
                !has_tbl,
                "momo_key_ref_definer must NOT hold table-level {priv_name} on {table}"
            );
        }
        for col_priv in ["INSERT", "UPDATE", "REFERENCES"] {
            let has_col: bool = sqlx::query_scalar(
                "SELECT has_any_column_privilege('momo_key_ref_definer', $1, $2)",
            )
            .bind(table)
            .bind(col_priv)
            .fetch_one(&su)
            .await
            .expect("check definer write column privilege");
            assert!(
                !has_col,
                "momo_key_ref_definer must NOT hold column-level {col_priv} on {table}"
            );
        }
        // Ledger writer definer stays completely isolated from provider_link*.
        for col_priv in ["SELECT", "INSERT", "UPDATE"] {
            let ledger_has: bool = sqlx::query_scalar(
                "SELECT has_any_column_privilege('momo_key_ledger_definer', $1, $2)",
            )
            .bind(table)
            .bind(col_priv)
            .fetch_one(&su)
            .await
            .expect("check ledger definer provider_link isolation");
            assert!(
                !ledger_has,
                "momo_key_ledger_definer must NOT hold {col_priv} on {table}"
            );
        }
    }

    // Read-only key-ref definer holds zero privileges on the three ledger tables.
    for ledger_table in [
        "public.model_key_limit",
        "public.model_key_period_balance",
        "public.model_key_attempt",
    ] {
        for priv_name in ["SELECT", "INSERT", "UPDATE"] {
            let has_priv: bool = sqlx::query_scalar(
                "SELECT has_any_column_privilege('momo_key_ref_definer', $1, $2)",
            )
            .bind(ledger_table)
            .bind(priv_name)
            .fetch_one(&su)
            .await
            .expect("check key-ref definer ledger isolation");
            assert!(
                !has_priv,
                "momo_key_ref_definer must NOT hold {priv_name} on {ledger_table}"
            );
        }
    }

    // 2) `public.model_key_team_ref_exists(uuid, boolean)`: SECURITY DEFINER owned by
    //    `momo_key_ref_definer`, search_path pinned with `pg_temp` last, PUBLIC EXECUTE = false,
    //    `momo_app` EXECUTE = true, every other runtime role EXECUTE = false.
    let fn_sig = "public.model_key_team_ref_exists(uuid, boolean)";
    let (prosecdef, owner_name, has_pinned_search_path): (bool, String, bool) = sqlx::query_as(
        "SELECT pr.prosecdef, o.rolname::text, \
                ('search_path=pg_catalog, public, pg_temp' = ANY(COALESCE(pr.proconfig, '{}'::text[]))) \
           FROM pg_proc pr JOIN pg_roles o ON o.oid = pr.proowner \
          WHERE pr.oid = to_regprocedure($1)",
    )
    .bind(fn_sig)
    .fetch_one(&su)
    .await
    .expect("inspect model_key_team_ref_exists metadata");
    assert!(prosecdef, "{fn_sig} must be SECURITY DEFINER");
    assert_eq!(owner_name, "momo_key_ref_definer");
    assert!(
        has_pinned_search_path,
        "{fn_sig} must pin search_path = pg_catalog, public, pg_temp"
    );

    let public_exec: bool =
        sqlx::query_scalar("SELECT has_function_privilege('public', $1, 'EXECUTE')")
            .bind(fn_sig)
            .fetch_one(&su)
            .await
            .expect("check PUBLIC EXECUTE");
    assert!(!public_exec, "PUBLIC must NOT execute {fn_sig}");

    let app_exec: bool =
        sqlx::query_scalar("SELECT has_function_privilege('momo_app', $1, 'EXECUTE')")
            .bind(fn_sig)
            .fetch_one(&su)
            .await
            .expect("check momo_app EXECUTE");
    assert!(app_exec, "momo_app must execute {fn_sig}");

    let other_exec_roles: Vec<String> = sqlx::query_scalar(
        "SELECT rolname::text FROM pg_roles \
          WHERE rolname IN ('momo_relay', 'momo_worker', 'momo_notifier', \
                            'momo_platform_admin', 'momo_helper_read', 'momo_memory', \
                            'momo_key_ledger_worker', 'momo_key_ledger_definer') \
            AND has_function_privilege(rolname, $1, 'EXECUTE') \
          ORDER BY 1",
    )
    .bind(fn_sig)
    .fetch_all(&su)
    .await
    .expect("check non-app EXECUTE");
    assert!(
        other_exec_roles.is_empty(),
        "only momo_app may execute {fn_sig}; unexpected roles: {other_exec_roles:?}"
    );

    // Direct call as `momo_worker` must fail at the first wall (ACL permission denied, 42501).
    let worker_call: Result<bool, _> =
        sqlx::query_scalar("SELECT public.model_key_team_ref_exists($1, true)")
            .bind(team_chain_ref)
            .fetch_one(&worker)
            .await;
    assert!(
        worker_call.is_err(),
        "momo_worker must not be permitted to execute {fn_sig}"
    );

    // Second wall (#6592 AC6): a distinct non-superuser LOGIN role that IS granted EXECUTE on
    // `model_key_team_ref_exists` passes the ACL wall and MUST still be rejected by the internal
    // `session_user` guard with SQLSTATE 42501 and the defined error message.
    let wall_role = format!(
        "momo_test_ref_wall_{}",
        &Uuid::new_v4().simple().to_string()[..8]
    );
    let wall_pw = "momo-test-ref-wall-pw-6592";
    sqlx::query(&format!(
        "CREATE ROLE {wall_role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '{wall_pw}'"
    ))
    .execute(&su)
    .await
    .expect("create temporary non-app login role");
    sqlx::query(&format!("GRANT USAGE ON SCHEMA public TO {wall_role}"))
        .execute(&su)
        .await
        .expect("grant schema usage to temp role");
    sqlx::query(&format!(
        "GRANT EXECUTE ON FUNCTION {fn_sig} TO {wall_role}"
    ))
    .execute(&su)
    .await
    .expect("grant execute on model_key_team_ref_exists to temp role");

    let wall_pool = role_pool_with_max(&wall_role, wall_pw, 2).await;
    let second_wall_res: Result<bool, sqlx::Error> =
        sqlx::query_scalar("SELECT public.model_key_team_ref_exists($1, true)")
            .bind(team_chain_ref)
            .fetch_one(&wall_pool)
            .await;
    wall_pool.close().await;
    sqlx::query(&format!("REVOKE ALL ON FUNCTION {fn_sig} FROM {wall_role}"))
        .execute(&su)
        .await
        .expect("revoke execute from temp role");
    sqlx::query(&format!("REVOKE ALL ON SCHEMA public FROM {wall_role}"))
        .execute(&su)
        .await
        .expect("revoke schema from temp role");
    sqlx::query(&format!("DROP ROLE {wall_role}"))
        .execute(&su)
        .await
        .expect("drop temporary login role");

    match second_wall_res {
        Err(sqlx::Error::Database(db_err)) => {
            assert_eq!(
                db_err.code().as_deref(),
                Some("42501"),
                "second wall must fail with SQLSTATE 42501"
            );
            assert!(
                db_err.message().contains(
                    "model_key_team_ref_exists: only the API role may check team key references"
                ),
                "second wall must raise the function's caller-guard message, got: {}",
                db_err.message()
            );
        }
        other => panic!("expected 42501 Database error from second wall, got: {other:?}"),
    }

    // 3) Under `momo_app` + FORCE RLS in a plain tenant transaction (`app.provider_link_admin`
    //    OFF), direct SELECT on provider_link* returns 0 rows, `model_key_team_ref_exists`
    //    returns exact booleans without turning the setting on, and direct writes to
    //    `model_key_limit` pass for real team/personal keys while rejecting invalid references.
    let (guc_before, pl_direct, plc_direct, checks, guc_after) =
        with_tenant_tx(&app, fx_a.ws, move |conn| {
            Box::pin(async move {
                let guc_before: String = sqlx::query_scalar(
                    "SELECT COALESCE(current_setting('app.provider_link_admin', true), '')",
                )
                .fetch_one(&mut *conn)
                .await?;
                let pl_direct: i64 = sqlx::query_scalar("SELECT count(*) FROM provider_link")
                    .fetch_one(&mut *conn)
                    .await?;
                let plc_direct: i64 =
                    sqlx::query_scalar("SELECT count(*) FROM provider_link_chain")
                        .fetch_one(&mut *conn)
                        .await?;
                let checks: (bool, bool, bool, bool, bool, bool) = sqlx::query_as(
                    "SELECT public.model_key_team_ref_exists($1, true), \
                            public.model_key_team_ref_exists($2, true), \
                            public.model_key_team_ref_exists($3, true), \
                            public.model_key_team_ref_exists($3, false), \
                            public.model_key_team_ref_exists($4, false), \
                            public.model_key_team_ref_exists($5, false)",
                )
                .bind(team_primary_ref)
                .bind(team_chain_ref)
                .bind(team_disabled_ref)
                .bind(member_personal_ref)
                .bind(nonexistent_ref)
                .fetch_one(&mut *conn)
                .await?;
                let guc_after: String = sqlx::query_scalar(
                    "SELECT COALESCE(current_setting('app.provider_link_admin', true), '')",
                )
                .fetch_one(&mut *conn)
                .await?;
                Ok((guc_before, pl_direct, plc_direct, checks, guc_after))
            })
        })
        .await
        .expect("app-role plain tenant tx checks");
    assert_eq!(
        guc_before, "",
        "operator GUC must be off in plain tenant tx"
    );
    assert_eq!(guc_after, "", "definer function must not set operator GUC");
    assert_eq!(
        pl_direct, 0,
        "momo_app sees 0 rows on provider_link without operator GUC"
    );
    assert_eq!(
        plc_direct, 0,
        "momo_app sees 0 rows on provider_link_chain without operator GUC"
    );
    assert_eq!(
        checks,
        (true, true, false, true, false, false),
        "model_key_team_ref_exists(primary/true, chain/true, disabled/true, disabled/false, personal/false, missing/false)"
    );

    // Invalid direct INSERTs under `momo_app` + FORCE RLS (no operator GUC) must all be rejected.
    for (label, key_ref, scope, owner) in [
        ("missing ref as team", nonexistent_ref, "team", None),
        (
            "missing ref as personal",
            nonexistent_ref,
            "personal",
            Some(fx_a.member.id),
        ),
        (
            "real team key as personal",
            team_chain_ref,
            "personal",
            Some(fx_a.member.id),
        ),
        (
            "real personal key as team",
            member_personal_ref,
            "team",
            None,
        ),
        (
            "real personal key with wrong owner",
            member_personal_ref,
            "personal",
            Some(fx_a.admin.id),
        ),
        (
            "foreign workspace personal key in ws_a",
            foreign_personal_ref,
            "personal",
            Some(fx_a.member.id),
        ),
    ] {
        let ws_a = fx_a.ws;
        let actor = fx_a.owner.id;
        let res = with_tenant_tx(&app, ws_a, move |conn| {
            Box::pin(async move {
                sqlx::query(
                    "INSERT INTO model_key_limit \
                       (workspace_id, key_ref_id, key_scope, owner_member_id, optional_limit_micro_usd, period_tz, updated_by) \
                     VALUES ($1, $2, $3, $4, 1000000, 'UTC', $5)",
                )
                .bind(ws_a)
                .bind(key_ref)
                .bind(scope)
                .bind(owner)
                .bind(actor)
                .execute(&mut *conn)
                .await?;
                Ok(())
            })
        })
        .await;
        assert!(
            res.is_err(),
            "momo_app under RLS must reject invalid model_key_limit INSERT for {label}"
        );
    }

    let invalid_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM model_key_limit WHERE workspace_id = $1")
            .bind(fx_a.ws)
            .fetch_one(&su)
            .await
            .expect("count invalid app rows");
    assert_eq!(
        invalid_rows, 0,
        "0 invalid rows may persist after momo_app rejected inserts"
    );

    // Valid direct INSERT + UPDATE under `momo_app` + FORCE RLS with operator GUC off must succeed.
    let ws_a = fx_a.ws;
    let owner_a = fx_a.owner.id;
    let member_a = fx_a.member.id;
    let guc_after_writes: String = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            for (key_ref, scope, owner, actor) in [
                (team_primary_ref, "team", None, owner_a),
                (team_chain_ref, "team", None, owner_a),
                (member_personal_ref, "personal", Some(member_a), member_a),
            ] {
                sqlx::query(
                    "INSERT INTO model_key_limit \
                       (workspace_id, key_ref_id, key_scope, owner_member_id, optional_limit_micro_usd, period_tz, updated_by) \
                     VALUES ($1, $2, $3, $4, $5, 'UTC', $6)",
                )
                .bind(ws_a)
                .bind(key_ref)
                .bind(scope)
                .bind(owner)
                .bind(5 * USD)
                .bind(actor)
                .execute(&mut *conn)
                .await?;
            }
            sqlx::query(
                "UPDATE model_key_limit \
                    SET optional_limit_micro_usd = $3, limit_version = limit_version + 1 \
                  WHERE workspace_id = $1 AND key_ref_id = $2",
            )
            .bind(ws_a)
            .bind(team_chain_ref)
            .bind(8 * USD)
            .execute(&mut *conn)
            .await?;
            let guc: String = sqlx::query_scalar(
                "SELECT COALESCE(current_setting('app.provider_link_admin', true), '')",
            )
            .fetch_one(&mut *conn)
            .await?;
            Ok(guc)
        })
    })
    .await
    .expect("momo_app valid team + personal limit INSERT/UPDATE under RLS must succeed");
    assert_eq!(
        guc_after_writes, "",
        "operator GUC must remain off after momo_app team limit writes"
    );

    let valid_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM model_key_limit WHERE workspace_id = $1")
            .bind(fx_a.ws)
            .fetch_one(&su)
            .await
            .expect("count valid app rows");
    assert_eq!(
        valid_rows, 3,
        "all 3 valid momo_app limit rows (primary team, chain team, personal) must persist"
    );

    cleanup_team_chain_keys(&su, &[team_chain_ref, team_disabled_ref]).await;
    cleanup_team_primary_key(&su, team_primary_ref, created_primary).await;
}

// ---------------------------------------------------------------------------
// 로18 ② (#7119) — 응답을 잃은 진행 중 예약을 원래 기간의 불명 예약으로 한 번만 옮겨요
// ---------------------------------------------------------------------------

type Bal = (i64, i64, i64);
type Span = (DateTime<Utc>, DateTime<Utc>);

async fn utc_bounds_at(su: &PgPool, at: DateTime<Utc>) -> Span {
    sqlx::query_as("SELECT period_start, period_end FROM model_key_ledger_period_bounds('UTC', $1)")
        .bind(at)
        .fetch_one(su)
        .await
        .expect("UTC month bounds")
}

/// One priced `reserved` attempt of 2 on `key` in `span`. The balance row starts at (8, 2, 0);
/// when it already exists only its active reservation grows by 2.
async fn seed_reserved(
    su: &PgPool,
    fx: &WorkspaceFixture,
    seq: i32,
    key: Uuid,
    span: Span,
    at: DateTime<Utc>,
) -> Uuid {
    seed_reserved_scoped(su, fx, seq, (key, "team"), span, at).await
}

async fn seed_reserved_scoped(
    su: &PgPool,
    fx: &WorkspaceFixture,
    seq: i32,
    (key, scope): (Uuid, &str),
    span: Span,
    at: DateTime<Utc>,
) -> Uuid {
    sqlx::query(
        "INSERT INTO model_key_period_balance (workspace_id, key_ref_id, period_tz, period_start, \
           period_end, confirmed_spent_micro_usd, active_reserved_micro_usd) \
         VALUES ($1, $2, 'UTC', $3, $4, $5, $6) ON CONFLICT (workspace_id, key_ref_id, period_start) \
         DO UPDATE SET active_reserved_micro_usd = model_key_period_balance.active_reserved_micro_usd + $6",
    )
    .bind(fx.ws).bind(key).bind(span.0).bind(span.1).bind(8 * USD).bind(2 * USD)
    .execute(su)
    .await
    .expect("seed balance");
    sqlx::query_scalar(
        "INSERT INTO model_key_attempt (workspace_id, run_id, call_seq, attempt_no, idempotency_key, \
           key_ref_id, key_scope, model, pricing_version, input_pico_usd_per_token, \
           output_pico_usd_per_token, cache_write_pico_usd_per_token, cache_read_pico_usd_per_token, \
           period_tz, period_start, period_end, cost_state, max_reserved_micro_usd, status, reserved_at) \
         VALUES ($1, $2, $3, 1, $1::text || $3::text || $4::text, $4, $9, 'mkl-unknown', 'seed@1', \
                 1000000, 1000000, 1000000, 100000, 'UTC', $5, $6, 'priced', $7, 'reserved', $8) \
         RETURNING id",
    )
    .bind(fx.ws).bind(fx.run).bind(seq).bind(key).bind(span.0).bind(span.1).bind(2 * USD).bind(at)
    .bind(scope)
    .fetch_one(su)
    .await
    .expect("seed reserved attempt")
}

/// The worker-only definer, called as the deployed worker (`SET LOCAL ROLE momo_key_ledger_worker`,
/// `app.workspace_id = bound`).
async fn mark_unknown(
    worker: &PgPool,
    bound: Uuid,
    ws: Uuid,
    run: Uuid,
    attempt: Uuid,
) -> Result<(String, Bal), momo_db::DbError> {
    with_worker_key_ledger_tx(worker, bound, move |conn| {
        Box::pin(async move {
            let row = sqlx::query(
                "SELECT outcome, confirmed_spent_micro_usd, active_reserved_micro_usd, \
                        unknown_reserved_micro_usd FROM model_key_ledger_mark_unknown($1, $2, $3)",
            )
            .bind(ws)
            .bind(run)
            .bind(attempt)
            .fetch_one(&mut *conn)
            .await?;
            let bal = (row.try_get(1)?, row.try_get(2)?, row.try_get(3)?);
            Ok((row.try_get(0)?, bal))
        })
    })
    .await
}

async fn read_ledger(su: &PgPool, attempt: Uuid) -> (Bal, String) {
    let row = sqlx::query(
        "SELECT b.confirmed_spent_micro_usd, b.active_reserved_micro_usd, \
                b.unknown_reserved_micro_usd, a.status \
           FROM model_key_attempt a JOIN model_key_period_balance b USING (workspace_id, key_ref_id, period_start) \
          WHERE a.id = $1",
    )
    .bind(attempt)
    .fetch_one(su)
    .await
    .expect("read ledger");
    ((row.get(0), row.get(1), row.get(2)), row.get(3))
}

async fn settle_one(worker: &PgPool, fx: &WorkspaceFixture, attempt: Uuid, idem: &str) -> bool {
    let usage = ActualUsageInput {
        prompt_tokens: USD as u32,
        completion_tokens: 0,
        cache_write_tokens: 0,
        cached_tokens: 0,
        reasoning_tokens: 0,
        tool_cost_micro_usd: 0,
    };
    let req = SettleAttemptRequest {
        workspace_id: fx.ws,
        run_id: fx.run,
        attempt_id: attempt,
        settlement_idempotency_key: idem.into(),
        usage,
    };
    run_settle(worker, req).await.is_ok()
}

async fn release_one(worker: &PgPool, fx: &WorkspaceFixture, attempt: Uuid) -> bool {
    let (ws, run) = (fx.ws, fx.run);
    with_worker_key_ledger_tx(worker, ws, move |conn| {
        Box::pin(
            async move { release_model_key_attempt_in_worker_tx(conn, ws, run, attempt).await },
        )
    })
    .await
    .is_ok()
}

fn bound_two() -> (Bal, String) {
    ((8 * USD, 0, 2 * USD), "unknown".to_string())
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 ② #7119)"]
async fn u1_concurrent_double_mark_moves_two_from_active_to_unknown_exactly_once() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool_with_max(4).await;
    let fx = seed_workspace(&su, "u1").await;
    let key = seed_team_chain_key(&su, 9711, true).await;
    let now = Utc::now();
    let span = utc_bounds_at(&su, now).await;
    // A sibling in-flight 2 keeps active >= 4, so a double move cannot hide behind the >= 0 check.
    seed_reserved(&su, &fx, 1, key, span, now).await;
    let mut last = Uuid::nil();
    for round in 0..20_i64 {
        let attempt = seed_reserved(&su, &fx, 2 + round as i32, key, span, now).await;
        last = attempt;
        let barrier = Arc::new(Barrier::new(2));
        let mut tasks = Vec::new();
        for _ in 0..2 {
            let (worker, barrier, ws, run) = (worker.clone(), barrier.clone(), fx.ws, fx.run);
            tasks.push(tokio::spawn(async move {
                barrier.wait().await;
                mark_unknown(&worker, ws, ws, run, attempt)
                    .await
                    .expect("mark")
                    .0
            }));
        }
        let mut outcomes = Vec::new();
        for task in tasks {
            outcomes.push(task.await.expect("join"));
        }
        outcomes.sort();
        assert_eq!(
            outcomes,
            ["already_unknown", "marked_unknown"],
            "round {round}"
        );
        let bal = (8 * USD, 2 * USD, 2 * USD * (round + 1));
        assert_eq!(
            read_ledger(&su, attempt).await,
            (bal, "unknown".into()),
            "round {round}"
        );
    }
    // With the sibling 2 still active, the worker's existing settle / release must not charge or
    // free a bound 2 either: the hold trigger refuses them, not the >= 0 check.
    assert!(!settle_one(&worker, &fx, last, "u1-settle").await);
    assert!(!release_one(&worker, &fx, last).await);
    let bal = (8 * USD, 2 * USD, 40 * USD);
    assert_eq!(read_ledger(&su, last).await, (bal, "unknown".into()));
    cleanup_team_chain_keys(&su, &[key]).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 ② #7119)"]
async fn u2_bound_two_holds_across_24h_and_is_not_charged_to_the_next_month() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let fx = seed_workspace(&su, "u2").await;
    let model = format!("mkl-u2-{}", fx.ws.simple());
    seed_unit_pricing(&su, fx.ws, &model).await;
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT now()")
        .fetch_one(&su)
        .await
        .unwrap();
    let span = utc_bounds_at(&su, now).await;
    let prior_at = span.0 - chrono::Duration::seconds(1);
    let prior = utc_bounds_at(&su, prior_at).await;
    let day = chrono::Duration::hours(24);
    let sec = chrono::Duration::seconds(1);
    let mut keys = Vec::new();
    // Reserved 24 h minus 1 s, exactly 24 h, 24 h plus 1 s ago; then 1 s before this month began.
    let cases = [
        (now - day + sec, span),
        (now - day, span),
        (now - day - sec, span),
        (prior_at, prior),
    ];
    for (i, (at, case_span)) in cases.into_iter().enumerate() {
        let i = i as i32;
        let key = seed_team_chain_key(&su, 9712 + i, true).await;
        keys.push(key);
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
        let attempt = seed_reserved(&su, &fx, 1 + i, key, case_span, at).await;
        let marked = mark_unknown(&worker, fx.ws, fx.ws, fx.run, attempt)
            .await
            .unwrap();
        assert_eq!(marked, ("marked_unknown".into(), bound_two().0), "case {i}");
        // The worker's existing settle / release can neither charge nor free the bound 2.
        assert!(!settle_one(&worker, &fx, attempt, &format!("u2-settle-{i}")).await);
        assert!(!release_one(&worker, &fx, attempt).await);

        let want = if case_span == span { 2 * USD } else { 10 * USD };
        let req = base_reserve_req(
            fx.ws,
            fx.run,
            10 + i,
            1,
            &format!("u2-new-{i}"),
            key,
            KeyLimitScope::Team,
            None,
            &model,
            want,
        );
        let next = run_reserve(&worker, req).await.unwrap();
        if case_span == span {
            assert_eq!(
                next.outcome,
                ReserveOutcome::StopBlockedByUnknownReservation,
                "case {i}"
            );
            assert!(
                !next.next_candidate_allowed,
                "the bound 2 must not open the next key"
            );
        } else {
            // A new month: the prior month's 2 is not subtracted, so the whole limit 10 fits.
            assert_eq!(next.outcome, ReserveOutcome::Reserved);
            let fresh = (
                next.confirmed_spent_micro_usd,
                next.active_reserved_micro_usd,
                next.unknown_reserved_micro_usd,
            );
            assert_eq!((next.period_start, fresh), (span.0, (0, 10 * USD, 0)));
        }
        assert_eq!(read_ledger(&su, attempt).await, bound_two(), "case {i}");
    }
    cleanup_team_chain_keys(&su, &keys).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 ② #7119)"]
async fn u3_real_roles_refuse_foreign_wrong_run_terminal_and_roll_back_mid_failure() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let app = momo_app_pool().await;
    let (fx_a, fx_b) = (
        seed_workspace(&su, "u3-a").await,
        seed_workspace(&su, "u3-b").await,
    );
    let key_a = seed_team_chain_key(&su, 9716, true).await;
    let key_b = seed_team_chain_key(&su, 9717, true).await;
    let now = Utc::now();
    let span = utc_bounds_at(&su, now).await;
    let (agent, channel): (Uuid, Uuid) =
        sqlx::query_as("SELECT agent_member_id, channel_id FROM agent_run WHERE id = $1")
            .bind(fx_a.run)
            .fetch_one(&su)
            .await
            .unwrap();
    let run_a2 = seed_run(&su, fx_a.ws, agent, channel).await;
    let att_a = seed_reserved(&su, &fx_a, 1, key_a, span, now).await;
    let att_b = seed_reserved(&su, &fx_b, 1, key_b, span, now).await;
    let settled = seed_reserved(&su, &fx_a, 2, key_a, span, now).await;
    let released = seed_reserved(&su, &fx_a, 3, key_a, span, now).await;
    assert!(settle_one(&worker, &fx_a, settled, "u3-settled").await);
    assert!(release_one(&worker, &fx_a, released).await);
    let (before_a, before_b) = (read_ledger(&su, att_a).await, read_ledger(&su, att_b).await);
    assert_eq!(before_a, ((9 * USD, 2 * USD, 0), "reserved".into()));

    // Only the ledger SET ROLE target executes the function.
    for role in [
        "momo_app",
        "momo_worker",
        "momo_relay",
        "momo_notifier",
        "momo_key_ledger_worker",
    ] {
        let can: bool = sqlx::query_scalar(
            "SELECT has_function_privilege($1, 'public.model_key_ledger_mark_unknown(uuid, uuid, uuid)', 'EXECUTE')",
        )
        .bind(role)
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(can, role == "momo_key_ledger_worker", "{role} EXECUTE");
    }
    let (ws_a, run_a) = (fx_a.ws, fx_a.run);
    let call = "SELECT * FROM model_key_ledger_mark_unknown($1, $2, $3)";
    let refused = [
        mark_unknown(&worker, ws_a, fx_b.ws, fx_b.run, att_b)
            .await
            .is_err(),
        mark_unknown(&worker, ws_a, fx_b.ws, run_a, att_a)
            .await
            .is_err(),
        mark_unknown(&worker, ws_a, ws_a, fx_b.run, att_b)
            .await
            .is_err(),
        mark_unknown(&worker, ws_a, ws_a, run_a, att_b)
            .await
            .is_err(),
        mark_unknown(&worker, ws_a, ws_a, run_a2, att_a)
            .await
            .is_err(),
        mark_unknown(&worker, ws_a, ws_a, run_a, settled)
            .await
            .is_err(),
        mark_unknown(&worker, ws_a, ws_a, run_a, released)
            .await
            .is_err(),
        with_tenant_tx(&app, ws_a, move |conn| {
            Box::pin(async move {
                sqlx::query(call)
                    .bind(ws_a)
                    .bind(run_a)
                    .bind(att_a)
                    .fetch_one(&mut *conn)
                    .await?;
                Ok(())
            })
        })
        .await
        .is_err(),
        sqlx::query(call)
            .bind(ws_a)
            .bind(run_a)
            .bind(att_a)
            .fetch_one(&worker)
            .await
            .is_err(),
        with_worker_key_ledger_tx(&worker, ws_a, move |conn| {
            Box::pin(async move {
                sqlx::query("UPDATE model_key_attempt SET status = 'unknown' WHERE id = $1")
                    .bind(att_a)
                    .execute(&mut *conn)
                    .await?;
                Ok(())
            })
        })
        .await
        .is_err(),
        // Mid-failure: the move succeeds inside the transaction, then a later statement fails.
        with_worker_key_ledger_tx(&worker, ws_a, move |conn| {
            Box::pin(async move {
                sqlx::query(call)
                    .bind(ws_a)
                    .bind(run_a)
                    .bind(att_a)
                    .fetch_one(&mut *conn)
                    .await?;
                sqlx::query("SELECT 1 / 0").execute(&mut *conn).await?;
                Ok(())
            })
        })
        .await
        .is_err(),
    ];
    assert_eq!(refused, [true; 11], "every refusal above must fail");
    assert_eq!(
        read_ledger(&su, att_a).await,
        before_a,
        "0 change in workspace A"
    );
    assert_eq!(
        read_ledger(&su, att_b).await,
        before_b,
        "0 change in workspace B"
    );
    assert_eq!(read_ledger(&su, settled).await.1, "settled");
    assert_eq!(read_ledger(&su, released).await.1, "released");

    // Positive control: the same worker with matching workspace, run and attempt.
    let marked = mark_unknown(&worker, ws_a, ws_a, run_a, att_a)
        .await
        .unwrap();
    assert_eq!(marked, ("marked_unknown".into(), (9 * USD, 0, 2 * USD)));
    cleanup_team_chain_keys(&su, &[key_a, key_b]).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 ③ 앞 #7701)"]
async fn u4_unknown_timing_roles_cross_ws_immutability_and_late_settle() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let app = momo_app_pool().await;
    let fx_a = seed_workspace(&su, "u4a").await;
    let fx_b = seed_workspace(&su, "u4b").await;
    let key_a = seed_team_chain_key(&su, 9771, true).await;
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT now()")
        .fetch_one(&su)
        .await
        .unwrap();
    let span = utc_bounds_at(&su, now).await;

    // 1. Real role EXECUTE lockdown on both new worker-only SECURITY DEFINER functions.
    for func in [
        "public.model_key_ledger_mark_unknown(uuid, uuid, uuid, uuid)",
        "public.model_key_ledger_unknown_state(uuid, uuid, uuid)",
    ] {
        let pub_can: bool =
            sqlx::query_scalar("SELECT has_function_privilege('public', $1, 'EXECUTE')")
                .bind(func)
                .fetch_one(&su)
                .await
                .unwrap();
        assert!(!pub_can, "PUBLIC must not execute {func}");
        for role in [
            "momo_app",
            "momo_worker",
            "momo_relay",
            "momo_notifier",
            "momo_key_ledger_worker",
        ] {
            let can: bool = sqlx::query_scalar("SELECT has_function_privilege($1, $2, 'EXECUTE')")
                .bind(role)
                .bind(func)
                .fetch_one(&su)
                .await
                .unwrap();
            assert_eq!(
                can,
                role == "momo_key_ledger_worker",
                "{role} EXECUTE on {func}"
            );
        }
    }

    // 2. Scoped mark stamps unknown_marked_at once; replay preserves exact timestamp;
    //    foreign requester is refused; cross-workspace read sees 0 rows.
    let att_a = seed_reserved(&su, &fx_a, 1, key_a, span, now).await;
    let foreign_req = fx_b.owner.id;
    let (ws_a, run_a, owner_a) = (fx_a.ws, fx_a.run, fx_a.owner.id);
    let foreign_res = with_worker_key_ledger_tx(&worker, ws_a, move |conn| {
        Box::pin(async move {
            mark_unknown_model_key_attempt_in_worker_tx(conn, ws_a, run_a, att_a, Some(foreign_req))
                .await
        })
    })
    .await;
    assert!(
        foreign_res.is_err(),
        "foreign workspace requester must be refused"
    );

    let first = with_worker_key_ledger_tx(&worker, ws_a, move |conn| {
        Box::pin(async move {
            mark_unknown_model_key_attempt_in_worker_tx(conn, ws_a, run_a, att_a, Some(owner_a))
                .await
        })
    })
    .await
    .expect("first scoped mark");
    assert_eq!(first.outcome, MarkUnknownOutcome::MarkedUnknown);

    let replay = with_worker_key_ledger_tx(&worker, ws_a, move |conn| {
        Box::pin(async move {
            mark_unknown_model_key_attempt_in_worker_tx(conn, ws_a, run_a, att_a, Some(owner_a))
                .await
        })
    })
    .await
    .expect("replay scoped mark");
    assert_eq!(replay.outcome, MarkUnknownOutcome::AlreadyUnknown);
    assert_eq!(
        replay.unknown_marked_at, first.unknown_marked_at,
        "re-marking must not move unknown_marked_at"
    );

    // Direct tampering of unknown_marked_at is blocked by trigger even as superuser.
    let tamper = sqlx::query(
        "UPDATE model_key_attempt SET unknown_marked_at = now() + interval '1 hour' WHERE id = $1",
    )
    .bind(att_a)
    .execute(&su)
    .await;
    assert!(tamper.is_err(), "unknown_marked_at must be immutable");

    // Own workspace sees count=1 and exact unknown_marked_at; foreign workspace sees 0.
    let state_a = with_worker_key_ledger_tx(&worker, ws_a, move |conn| {
        Box::pin(async move {
            read_model_key_unknown_state_in_worker_tx(conn, ws_a, key_a, Some(owner_a)).await
        })
    })
    .await
    .expect("state_a");
    assert_eq!(state_a.pending_unknown_count, 1);
    assert_eq!(state_a.last_unknown_at, Some(first.unknown_marked_at));

    let ws_b = fx_b.ws;
    let state_b = with_worker_key_ledger_tx(&worker, ws_b, move |conn| {
        Box::pin(async move {
            read_model_key_unknown_state_in_worker_tx(conn, ws_b, key_a, Some(owner_a)).await
        })
    })
    .await
    .expect("state_b");
    assert_eq!(state_b.pending_unknown_count, 0);
    assert_eq!(state_b.last_unknown_at, None);

    // 3. AC9: unpriced personal attempt is refused by mark_unknown and never counted.
    let pkey = seed_personal_key(&su, fx_a.ws, fx_a.owner.id, fx_a.owner.id).await;
    let unpriced_req = ReserveAttemptRequest {
        workspace_id: fx_a.ws,
        run_id: fx_a.run,
        call_seq: 9,
        attempt_no: 1,
        idempotency_key: format!("u4-unpriced-{}", Uuid::new_v4()),
        key_ref_id: pkey,
        key_scope: KeyLimitScope::Personal,
        key_owner_member_id: Some(fx_a.owner.id),
        model: format!("unpriced-u4-{}", fx_a.ws.simple()),
        estimate: MaxCostEstimateInput {
            uncached_input_tokens: 10,
            cache_write_tokens: 0,
            cache_read_tokens: 0,
            max_output_tokens: 10,
            max_reasoning_tokens: 0,
            max_tool_cost_micro_usd: 0,
        },
        fallback_period_tz: "UTC".to_string(),
        task_limit_micro_usd: None,
        task_prior_confirmed_micro_usd: 0,
        task_prior_reserved_micro_usd: 0,
        workspace_limit_micro_usd: None,
        workspace_prior_confirmed_micro_usd: 0,
        workspace_prior_reserved_micro_usd: 0,
    };
    let unpriced = run_reserve(&worker, unpriced_req)
        .await
        .expect("reserve unpriced");
    assert_eq!(unpriced.cost_state, AttemptCostState::UnknownUnpriced);
    let unpriced_att = unpriced.attempt_id.expect("unpriced attempt id");
    let mark_unpriced = with_worker_key_ledger_tx(&worker, ws_a, move |conn| {
        Box::pin(async move {
            mark_unknown_model_key_attempt_in_worker_tx(
                conn,
                ws_a,
                run_a,
                unpriced_att,
                Some(owner_a),
            )
            .await
        })
    })
    .await;
    assert!(
        mark_unpriced.is_err(),
        "unpriced attempt must not enter unknown count"
    );
    let state_p = with_worker_key_ledger_tx(&worker, ws_a, move |conn| {
        Box::pin(async move {
            read_model_key_unknown_state_in_worker_tx(conn, ws_a, pkey, Some(owner_a)).await
        })
    })
    .await
    .expect("state_p");
    assert_eq!(state_p.pending_unknown_count, 0);
    assert_eq!(state_p.last_unknown_at, None);

    // 4. AC8: after verified close_unknown settles the attempt once, a late settle returns
    //    already_settled with 0 double-counting, while unknown_marked_at stays preserved.
    let (closed_out, closed_bal) = close_unknown(
        &app,
        (fx_a.ws, Some(fx_a.owner.id)),
        (fx_a.ws, fx_a.run, att_a),
        ("billed", "inv-u4-1", Some(USD)),
    )
    .await
    .expect("close_unknown");
    assert_eq!(closed_out, "closed");
    assert_eq!(closed_bal, (9 * USD, 0, 0));

    let late_settle = run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx_a.ws,
            run_id: fx_a.run,
            attempt_id: att_a,
            settlement_idempotency_key: "u4-late-settle".into(),
            usage: ActualUsageInput {
                prompt_tokens: USD as u32,
                completion_tokens: 0,
                cache_write_tokens: 0,
                cached_tokens: 0,
                reasoning_tokens: 0,
                tool_cost_micro_usd: 0,
            },
        },
    )
    .await
    .expect("late settle after close");
    assert_eq!(late_settle.outcome, SettleOutcome::AlreadySettled);
    assert_eq!(late_settle.confirmed_spent_micro_usd, 9 * USD);
    assert_eq!(late_settle.unknown_reserved_micro_usd, 0);
    let state_after_close = with_worker_key_ledger_tx(&worker, ws_a, move |conn| {
        Box::pin(async move {
            read_model_key_unknown_state_in_worker_tx(conn, ws_a, key_a, Some(owner_a)).await
        })
    })
    .await
    .expect("state_after_close");
    assert_eq!(state_after_close.pending_unknown_count, 0);
    assert_eq!(
        state_after_close.last_unknown_at,
        Some(first.unknown_marked_at)
    );

    cleanup_team_chain_keys(&su, &[key_a]).await;
}

// ---------------------------------------------------------------------------
// 로18 ④ (#7252) — 청구 근거를 확인한 사람이 불명 시도를 원래 기간에서 한 번만 닫아요
// ---------------------------------------------------------------------------

/// Billing evidence: `("billed", reference, Some(actual))` or `("not_billed", reference, None)`.
type Evidence = (&'static str, &'static str, Option<i64>);
const CLOSED_ACTION: &str = "model_key.unknown_attempt.closed";

/// The verified close as the authenticated requester: `app.member_id` = `app.requester_member_id` = `actor`.
async fn close_unknown(
    app: &PgPool,
    (bound, actor): (Uuid, Option<Uuid>),
    ids: (Uuid, Uuid, Uuid),
    evidence: Evidence,
) -> Result<(String, Bal), momo_db::DbError> {
    close_unknown_as(app, (bound, actor, actor), ids, evidence).await
}

/// The close called as the API role with `app.workspace_id = bound`, `app.member_id = actor` and
/// `app.requester_member_id = requester` (the server binds the latter from the authenticated request).
async fn close_unknown_as(
    app: &PgPool,
    (bound, actor, requester): (Uuid, Option<Uuid>, Option<Uuid>),
    (ws, run, attempt): (Uuid, Uuid, Uuid),
    (evidence, reference, actual): Evidence,
) -> Result<(String, Bal), momo_db::DbError> {
    with_tenant_tx(app, bound, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "SELECT set_config('app.member_id', $1, true), \
                        set_config('app.requester_member_id', $2, true)",
            )
            .bind(actor.map(|a| a.to_string()).unwrap_or_default())
            .bind(requester.map(|a| a.to_string()).unwrap_or_default())
            .execute(&mut *conn)
            .await?;
            let row = sqlx::query(
                "SELECT outcome, confirmed_spent_micro_usd, active_reserved_micro_usd, \
                        unknown_reserved_micro_usd \
                   FROM model_key_ledger_close_unknown($1, $2, $3, $4, $5, $6)",
            )
            .bind(ws)
            .bind(run)
            .bind(attempt)
            .bind(evidence)
            .bind(reference)
            .bind(actual)
            .fetch_one(&mut *conn)
            .await?;
            let bal = (row.try_get(1)?, row.try_get(2)?, row.try_get(3)?);
            Ok((row.try_get(0)?, bal))
        })
    })
    .await
}

async fn close_audits(su: &PgPool, attempt: Uuid) -> Vec<(Option<Uuid>, Value)> {
    sqlx::query_as(
        "SELECT actor_member_id, detail FROM audit_log WHERE action = $1 AND target_id = $2",
    )
    .bind(CLOSED_ACTION)
    .bind(attempt)
    .fetch_all(su)
    .await
    .expect("read close audits")
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 ④ #7252)"]
async fn c1_concurrent_double_close_next_month_charges_the_original_month_once() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let (worker, app) = (momo_worker_pool().await, momo_app_pool().await);
    let fx = seed_workspace(&su, "c1").await;
    let now = Utc::now();
    let prior_at = utc_bounds_at(&su, now).await.0 - chrono::Duration::seconds(1);
    let prior = utc_bounds_at(&su, prior_at).await;
    let cases: [(Evidence, (Bal, &str)); 2] = [
        (
            ("billed", "inv-c1/1", Some(USD)),
            ((9 * USD, 0, 0), "settled"),
        ),
        (
            ("not_billed", "usage-c1#2", None),
            ((8 * USD, 0, 0), "released"),
        ),
    ];
    let mut keys = Vec::new();
    for (i, (evidence, (want, status))) in cases.into_iter().enumerate() {
        let key = seed_team_chain_key(&su, 9721 + i as i32, true).await;
        keys.push(key);
        // 확정 8 · 불명 2 in last month, closed this month by the workspace admin, twice at once.
        let attempt = seed_reserved(&su, &fx, 1 + i as i32, key, prior, prior_at).await;
        mark_unknown(&worker, fx.ws, fx.ws, fx.run, attempt)
            .await
            .unwrap();
        let barrier = Arc::new(Barrier::new(2));
        let mut tasks = Vec::new();
        for _ in 0..2 {
            let (app, barrier, ws, run, admin) =
                (app.clone(), barrier.clone(), fx.ws, fx.run, fx.admin.id);
            tasks.push(tokio::spawn(async move {
                barrier.wait().await;
                close_unknown(&app, (ws, Some(admin)), (ws, run, attempt), evidence).await
            }));
        }
        let mut outcomes = Vec::new();
        for task in tasks {
            outcomes.push(task.await.expect("join").expect("close").0);
        }
        outcomes.sort();
        assert_eq!(outcomes, ["already_closed", "closed"], "case {i}");
        assert_eq!(
            read_ledger(&su, attempt).await,
            (want, status.into()),
            "case {i}"
        );
        let audits = close_audits(&su, attempt).await;
        assert_eq!(audits.len(), 1, "case {i}: one closing audit");
        assert_eq!(audits[0].0, Some(fx.admin.id));
        assert_eq!(
            (
                audits[0].1["evidence"].as_str(),
                audits[0].1["evidence_ref"].as_str()
            ),
            (Some(evidence.0), Some(evidence.1))
        );
        let (pending, this_month): (i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM model_key_attempt WHERE key_ref_id = $1 AND status = 'unknown'), \
                    (SELECT count(*) FROM model_key_period_balance WHERE key_ref_id = $1 AND period_start > $2)",
        )
        .bind(key)
        .bind(prior.0)
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(
            (pending, this_month),
            (0, 0),
            "case {i}: 미결 0, nothing moved to this month"
        );
    }
    cleanup_team_chain_keys(&su, &keys).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 ④ #7252)"]
async fn c2_only_verified_closers_with_evidence_and_audit_failure_changes_nothing() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let (worker, app) = (momo_worker_pool().await, momo_app_pool().await);
    let (fx, fx_b) = (
        seed_workspace(&su, "c2-a").await,
        seed_workspace(&su, "c2-b").await,
    );
    let span = utc_bounds_at(&su, Utc::now()).await;
    let team_key = seed_team_chain_key(&su, 9724, true).await;
    let own_key = seed_personal_key(&su, fx.ws, fx.member.id, fx.owner.id).await;
    let team = seed_reserved_scoped(&su, &fx, 1, (team_key, "team"), span, span.0).await;
    let own = seed_reserved_scoped(&su, &fx, 2, (own_key, "personal"), span, span.0).await;
    for attempt in [team, own] {
        mark_unknown(&worker, fx.ws, fx.ws, fx.run, attempt)
            .await
            .unwrap();
    }
    let before = (read_ledger(&su, team).await, read_ledger(&su, own).await);
    assert_eq!(before.0, bound_two());

    for role in [
        "momo_app",
        "momo_worker",
        "momo_relay",
        "momo_notifier",
        "momo_key_ledger_worker",
    ] {
        let can: bool = sqlx::query_scalar(
            "SELECT has_function_privilege($1, \
               'public.model_key_ledger_close_unknown(uuid, uuid, uuid, text, text, bigint)', 'EXECUTE')",
        )
        .bind(role)
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(can, role == "momo_app", "{role} EXECUTE");
    }
    let (ws, run) = (fx.ws, fx.run);
    let billed: Evidence = ("billed", "inv-c2", Some(USD));
    // A failing audit insert must roll the whole close back.
    sqlx::query(
        "CREATE OR REPLACE FUNCTION test_fail_unknown_close_audit() RETURNS trigger \
         LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated audit failure (#7252)'; END $$",
    )
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TRIGGER test_fail_unknown_close_audit_trg BEFORE INSERT ON audit_log FOR EACH ROW \
         WHEN (NEW.action = 'model_key.unknown_attempt.closed') EXECUTE FUNCTION test_fail_unknown_close_audit()",
    )
    .execute(&su)
    .await
    .unwrap();
    let audit_failed = close_unknown(&app, (ws, Some(fx.admin.id)), (ws, run, team), billed)
        .await
        .is_err();
    sqlx::query("DROP TRIGGER test_fail_unknown_close_audit_trg ON audit_log")
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION test_fail_unknown_close_audit()")
        .execute(&su)
        .await
        .unwrap();

    // Closers who are not the authenticated requester, or not an active undeleted human admin.
    let suspended = seed_human(&su, fx.ws, "admin").await.id;
    let deleted = seed_human(&su, fx.ws, "admin").await.id;
    let agent: Uuid = sqlx::query_scalar("SELECT agent_member_id FROM agent_run WHERE id = $1")
        .bind(fx.run)
        .fetch_one(&su)
        .await
        .unwrap();
    for (sql, id) in [
        (
            "UPDATE member SET status = 'suspended' WHERE id = $1",
            suspended,
        ),
        (
            "UPDATE member SET deleted_at = now() WHERE id = $1",
            deleted,
        ),
        (
            "UPDATE workspace_membership SET role = 'admin' WHERE member_id = $1",
            agent,
        ),
    ] {
        sqlx::query(sql).bind(id).execute(&su).await.expect(sql);
    }
    let refused = [
        audit_failed,
        // Team key: a plain member, a guest, the other workspace's admin (bound to either workspace).
        close_unknown(&app, (ws, Some(fx.member.id)), (ws, run, team), billed)
            .await
            .is_err(),
        close_unknown(&app, (ws, Some(fx.guest.id)), (ws, run, team), billed)
            .await
            .is_err(),
        close_unknown(&app, (ws, Some(fx_b.admin.id)), (ws, run, team), billed)
            .await
            .is_err(),
        close_unknown(
            &app,
            (fx_b.ws, Some(fx_b.admin.id)),
            (ws, run, team),
            billed,
        )
        .await
        .is_err(),
        close_unknown(
            &app,
            (fx_b.ws, Some(fx_b.admin.id)),
            (fx_b.ws, run, team),
            billed,
        )
        .await
        .is_err(),
        close_unknown(&app, (ws, None), (ws, run, team), billed)
            .await
            .is_err(),
        // Bound to A as A's admin, but naming workspace B: only the app.workspace_id match refuses it.
        close_unknown(&app, (ws, Some(fx.admin.id)), (fx_b.ws, run, team), billed)
            .await
            .is_err(),
        // app.member_id must be the authenticated requester: a different one, or none, is refused.
        close_unknown_as(
            &app,
            (ws, Some(fx.admin.id), Some(fx.member.id)),
            (ws, run, team),
            billed,
        )
        .await
        .is_err(),
        close_unknown_as(&app, (ws, Some(fx.admin.id), None), (ws, run, team), billed)
            .await
            .is_err(),
        close_unknown_as(
            &app,
            (ws, Some(fx.member.id), Some(fx.admin.id)),
            (ws, run, own),
            billed,
        )
        .await
        .is_err(),
        // A suspended admin, a deleted admin, an agent member holding the admin role.
        close_unknown(&app, (ws, Some(suspended)), (ws, run, team), billed)
            .await
            .is_err(),
        close_unknown(&app, (ws, Some(deleted)), (ws, run, team), billed)
            .await
            .is_err(),
        close_unknown(&app, (ws, Some(agent)), (ws, run, team), billed)
            .await
            .is_err(),
        // Personal key: only its owner, not the workspace owner or admin.
        close_unknown(&app, (ws, Some(fx.admin.id)), (ws, run, own), billed)
            .await
            .is_err(),
        close_unknown(&app, (ws, Some(fx.owner.id)), (ws, run, own), billed)
            .await
            .is_err(),
        // No evidence: blank reference, billed without an amount, an unknown kind, not_billed with one.
        close_unknown(
            &app,
            (ws, Some(fx.admin.id)),
            (ws, run, team),
            ("billed", "", Some(USD)),
        )
        .await
        .is_err(),
        close_unknown(
            &app,
            (ws, Some(fx.admin.id)),
            (ws, run, team),
            ("billed", "inv", None),
        )
        .await
        .is_err(),
        close_unknown(
            &app,
            (ws, Some(fx.admin.id)),
            (ws, run, team),
            ("guess", "inv", None),
        )
        .await
        .is_err(),
        close_unknown(
            &app,
            (ws, Some(fx.admin.id)),
            (ws, run, team),
            ("not_billed", "inv", Some(0)),
        )
        .await
        .is_err(),
        // The ledger worker cannot close at all.
        with_worker_key_ledger_tx(&worker, ws, move |conn| {
            Box::pin(async move {
                sqlx::query(
                    "SELECT * FROM model_key_ledger_close_unknown($1, $2, $3, 'billed', 'inv', 1)",
                )
                .bind(ws)
                .bind(run)
                .bind(team)
                .fetch_one(&mut *conn)
                .await?;
                Ok(())
            })
        })
        .await
        .is_err(),
    ];
    assert_eq!(refused, [true; 21], "every refusal above must fail");
    assert_eq!(
        (read_ledger(&su, team).await, read_ledger(&su, own).await),
        before,
        "0 change"
    );
    assert!(close_audits(&su, team).await.is_empty() && close_audits(&su, own).await.is_empty());

    // Positive controls: the workspace owner on the team key, the key owner on the personal key.
    let closed = close_unknown(&app, (ws, Some(fx.owner.id)), (ws, run, team), billed)
        .await
        .unwrap();
    assert_eq!(closed, ("closed".into(), (9 * USD, 0, 0)));
    let own_closed = close_unknown(
        &app,
        (ws, Some(fx.member.id)),
        (ws, run, own),
        ("not_billed", "inv-own", None),
    )
    .await
    .unwrap();
    assert_eq!(own_closed, ("closed".into(), (8 * USD, 0, 0)));
    assert_eq!(close_audits(&su, own).await[0].0, Some(fx.member.id));
    cleanup_team_chain_keys(&su, &[team_key]).await;
}

// ---------------------------------------------------------------------------
// W1 (#7256) — Workspace monthly ceiling: two requesters on two team keys, each key with
//              plenty of room, race for the workspace's last 2; the first commits late
// ---------------------------------------------------------------------------

/// Another agent (owned by another member) with its own run, so the two racing requests share
/// nothing but the workspace.
async fn seed_other_requester_run(su: &PgPool, fx: &WorkspaceFixture) -> Uuid {
    let channel: Uuid = sqlx::query_scalar("SELECT channel_id FROM agent_run WHERE id = $1")
        .bind(fx.run)
        .fetch_one(su)
        .await
        .expect("fixture channel");
    let agent = Uuid::new_v4();
    let handle = format!("mkl-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(fx.ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed second agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'ledger-priced-model', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(agent)
    .bind(fx.ws)
    .bind(fx.admin.id)
    .execute(su)
    .await
    .expect("seed second agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
    )
    .bind(fx.ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed second agent membership");
    seed_run(su, fx.ws, agent, channel).await
}

/// A team-key request of `usd` under a workspace ceiling of 10 (the prior sums stay 0, so the
/// ceiling is judged from the ledger alone).
fn wsc_req(
    ws: Uuid,
    run: Uuid,
    seq: i32,
    key: Uuid,
    model: &str,
    usd: i64,
) -> ReserveAttemptRequest {
    let idem = format!("wsc-{run}-{seq}");
    let mut req = base_reserve_req(
        ws,
        run,
        seq,
        1,
        &idem,
        key,
        KeyLimitScope::Team,
        None,
        model,
        usd * USD,
    );
    req.workspace_limit_micro_usd = Some(10 * USD);
    req
}

async fn wsc_settle(worker: &PgPool, ws: Uuid, run: Uuid, attempt: Uuid, usd: i64) {
    let usage = ActualUsageInput {
        prompt_tokens: u32::try_from(usd * USD).expect("fits u32"),
        completion_tokens: 0,
        cache_write_tokens: 0,
        cached_tokens: 0,
        reasoning_tokens: 0,
        tool_cost_micro_usd: 0,
    };
    let req = SettleAttemptRequest {
        workspace_id: ws,
        run_id: run,
        attempt_id: attempt,
        settlement_idempotency_key: format!("wsc-settle-{attempt}"),
        usage,
    };
    let settled = run_settle(worker, req).await.expect("settle");
    assert_eq!(settled.outcome, SettleOutcome::Settled);
}

/// (confirmed, active reserved, reserved attempts, all attempts) across the whole workspace.
async fn wsc_sums(su: &PgPool, ws: Uuid) -> (i64, i64, i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT COALESCE(SUM(confirmed_spent_micro_usd), 0)::bigint \
                   FROM model_key_period_balance WHERE workspace_id = $1), \
                (SELECT COALESCE(SUM(active_reserved_micro_usd), 0)::bigint \
                   FROM model_key_period_balance WHERE workspace_id = $1), \
                (SELECT count(*) FROM model_key_attempt WHERE workspace_id = $1 AND status = 'reserved'), \
                (SELECT count(*) FROM model_key_attempt WHERE workspace_id = $1)",
    )
    .bind(ws)
    .fetch_one(su)
    .await
    .expect("workspace sums")
}

/// A workspace with two team keys capped at 100 each and 8 confirmed (4 per key, one per
/// requester). Returns the fixture, the second requester's run and the priced model.
async fn wsc_workspace(
    su: &PgPool,
    worker: &PgPool,
    hint: &str,
    keys: [Uuid; 2],
) -> (WorkspaceFixture, Uuid, String) {
    let fx = seed_workspace(su, hint).await;
    let model = format!("mkl-wsc-{}", fx.ws.simple());
    seed_unit_pricing(su, fx.ws, &model).await;
    let run_b = seed_other_requester_run(su, &fx).await;
    for (run, key) in [(fx.run, keys[0]), (run_b, keys[1])] {
        seed_key_limit(
            su,
            fx.ws,
            key,
            "team",
            None,
            Some(100 * USD),
            "UTC",
            fx.owner.id,
        )
        .await;
        let r = run_reserve(worker, wsc_req(fx.ws, run, 1, key, &model, 4))
            .await
            .unwrap();
        assert_eq!(r.outcome, ReserveOutcome::Reserved);
        wsc_settle(worker, fx.ws, run, r.attempt_id.unwrap(), 4).await;
    }
    assert_eq!(wsc_sums(su, fx.ws).await, (8 * USD, 0, 0, 2));
    (fx, run_b, model)
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #7256)"]
async fn w1_two_requesters_on_two_team_keys_race_for_the_workspace_ceiling_and_one_reserves() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool_with_max(8).await;
    let keys = [
        seed_team_chain_key(&su, 9731, true).await,
        seed_team_chain_key(&su, 9732, true).await,
    ];
    let (fx, run_b, model) = wsc_workspace(&su, &worker, "wsc", keys).await;
    let ws = fx.ws;
    let sides = [(fx.run, keys[0]), (run_b, keys[1])];

    for round in 1..=100_i32 {
        let (first, second) = if round % 2 == 1 {
            (sides[0], sides[1])
        } else {
            (sides[1], sides[0])
        };
        let req_first = wsc_req(ws, first.0, round + 1, first.1, &model, 2);
        let req_second = wsc_req(ws, second.0, round + 1, second.1, &model, 2);
        let (reserved_tx, reserved_rx) = oneshot::channel::<()>();
        let (done_tx, done_rx) = oneshot::channel::<()>();

        // The first reserves inside its own transaction and holds the commit; the second may not
        // finish before that commit (both only share the workspace ceiling).
        let w1 = worker.clone();
        let first_task = tokio::spawn(async move {
            with_worker_key_ledger_tx(&w1, ws, move |conn| {
                Box::pin(async move {
                    let r = reserve_model_key_attempt_in_worker_tx(conn, &req_first).await?;
                    let _ = reserved_tx.send(());
                    let early = timeout(Duration::from_millis(250), done_rx).await.is_ok();
                    Ok((r, early))
                })
            })
            .await
            .expect("first reserve")
        });
        reserved_rx.await.expect("first reserved before its commit");
        let w2 = worker.clone();
        let second_task = tokio::spawn(async move {
            let r = run_reserve(&w2, req_second).await.expect("second reserve");
            let _ = done_tx.send(());
            r
        });
        let (first_res, second_res) = timeout(Duration::from_secs(20), async {
            (first_task.await, second_task.await)
        })
        .await
        .expect("round must not hang");
        let ((ra, early), rb) = (
            first_res.expect("join first"),
            second_res.expect("join second"),
        );

        assert!(
            !early,
            "round {round}: second finished while the first was uncommitted"
        );
        assert_eq!(ra.outcome, ReserveOutcome::Reserved, "round {round}");
        assert_eq!(
            rb.outcome,
            ReserveOutcome::StopWorkspaceCapExceeded,
            "round {round}"
        );
        assert!(
            rb.attempt_id.is_none() && !rb.next_candidate_allowed,
            "round {round}"
        );
        let attempts = 2 + i64::from(round);
        assert_eq!(
            wsc_sums(&su, ws).await,
            (8 * USD, 2 * USD, 1, attempts),
            "round {round}"
        );

        let winner = ra.attempt_id.expect("winner attempt");
        if round < 100 {
            let run = first.0;
            let rel = with_worker_key_ledger_tx(&worker, ws, move |conn| {
                Box::pin(async move {
                    release_model_key_attempt_in_worker_tx(conn, ws, run, winner).await
                })
            })
            .await
            .expect("release winner");
            assert_eq!(rel.outcome, ReleaseOutcome::Released);
        } else {
            wsc_settle(&worker, ws, first.0, winner, 2).await;
        }
    }

    // Settled at 2: the workspace is full, so neither key reserves nor hands off to a candidate.
    let full = wsc_sums(&su, ws).await;
    assert_eq!(full, (10 * USD, 0, 0, 102));
    for (i, (run, key)) in sides.into_iter().enumerate() {
        let seq = 200 + i32::try_from(i).unwrap();
        let r = run_reserve(&worker, wsc_req(ws, run, seq, key, &model, 2))
            .await
            .unwrap();
        assert_eq!(
            r.outcome,
            ReserveOutcome::StopWorkspaceCapExceeded,
            "key {i}"
        );
        assert!(
            r.attempt_id.is_none() && !r.next_candidate_allowed,
            "key {i}"
        );
    }
    assert_eq!(
        wsc_sums(&su, ws).await,
        full,
        "0 new reservations on either key"
    );

    // Positive control: another workspace under the same conditions reserves one.
    let (fx2, _, model2) = wsc_workspace(&su, &worker, "wsc-other", keys).await;
    let r = run_reserve(&worker, wsc_req(fx2.ws, fx2.run, 2, keys[0], &model2, 2))
        .await
        .unwrap();
    assert_eq!(r.outcome, ReserveOutcome::Reserved);
    assert_eq!(wsc_sums(&su, fx2.ws).await, (8 * USD, 2 * USD, 1, 3));
    assert_eq!(
        wsc_sums(&su, ws).await,
        full,
        "the other workspace leaves this one untouched"
    );

    cleanup_team_chain_keys(&su, &keys).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18-3-1 #7943)"]
async fn w2_workspace_monthly_cap_crossing_from_real_settle_and_budget_totals() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let (su, w) = (superuser_pool().await, momo_worker_pool().await);
    let keys = [
        seed_team_chain_key(&su, 9741, true).await,
        seed_team_chain_key(&su, 9742, true).await,
    ];
    let (fx_a, run_a2, ma) = wsc_workspace(&su, &w, "wsc-x-a", keys).await;
    let (fx_b, run_b2, mb) = wsc_workspace(&su, &w, "wsc-x-b", keys).await;
    let (fx_c, _, mc) = wsc_workspace(&su, &w, "wsc-x-c", keys).await;
    let snap = |ws, run, period_start, period_end| {
        let pool = w.clone();
        async move {
            let totals = with_worker_key_ledger_tx(&pool, ws, move |c| {
                Box::pin(async move { read_model_key_budget_totals_in_worker_tx(c, ws, run).await })
            })
            .await
            .expect("totals");
            WorkspaceBudgetTotalsSnapshot {
                workspace_id: ws,
                period_start,
                period_end,
                totals,
            }
        }
    };
    let res = |ws, run, k, m: &str, u| run_reserve(&w, wsc_req(ws, run, 2, k, m, u));
    let settle = |ws, run, attempt_id, idem: &str, usd: i64| {
        let (pool, key) = (w.clone(), idem.to_string());
        let usage = ActualUsageInput {
            prompt_tokens: u32::try_from(usd * USD).unwrap(),
            ..Default::default()
        };
        let req = SettleAttemptRequest {
            workspace_id: ws,
            run_id: run,
            attempt_id,
            settlement_idempotency_key: key,
            usage,
        };
        async move { run_settle(&pool, req).await.expect("settle") }
    };
    let cap10 = OptionalKeyLimit::Capped(10 * USD);
    let unlim = OptionalKeyLimit::Unlimited;
    let eval = evaluate_workspace_monthly_cap_crossing;

    // A: 8 + active 2 -> 0; 8->10 crosses once (repeatable, 0 writes); unlimited/replay/10->11 -> 0.
    let ra1 = res(fx_a.ws, fx_a.run, keys[0], &ma, 1).await.unwrap();
    let ra2 = res(fx_a.ws, run_a2, keys[1], &ma, 1).await.unwrap();
    let (wa, p0, p1) = (fx_a.ws, ra1.period_start, ra1.period_end);
    let a0 = snap(wa, fx_a.run, p0, p1).await;
    assert_eq!(a0.totals.ws_confirmed_spent_micro_usd, 8 * USD);
    assert_eq!(a0.totals.ws_active_reserved_micro_usd, 2 * USD);
    assert_eq!(eval(cap10, &a0, &a0, None), None);
    let sa1 = settle(wa, fx_a.run, ra1.attempt_id.unwrap(), "w2-a1", 2).await;
    let a10 = snap(wa, fx_a.run, p0, p1).await;
    let sums10 = wsc_sums(&su, wa).await;
    let hit = eval(cap10, &a0, &a10, Some((wa, &sa1))).expect("8->10");
    assert_eq!(eval(cap10, &a0, &a10, Some((wa, &sa1))), Some(hit));
    assert_eq!(wsc_sums(&su, wa).await, sums10);
    assert_eq!(eval(unlim, &a0, &a10, Some((wa, &sa1))), None);
    let sa1_rep = settle(wa, fx_a.run, ra1.attempt_id.unwrap(), "w2-a1", 2).await;
    assert_eq!(sa1_rep.outcome, SettleOutcome::AlreadySettled);
    assert_eq!(eval(cap10, &a0, &a10, Some((wa, &sa1_rep))), None);
    let sa2 = settle(wa, run_a2, ra2.attempt_id.unwrap(), "w2-a2", 1).await;
    let a11 = snap(wa, run_a2, p0, p1).await;
    assert_eq!(eval(cap10, &a10, &a11, Some((wa, &sa2))), None);

    // B: 8->9 with unknown 1 (confirmed+unknown = 10) -> 0; cross-ws & cross-month -> 0.
    let rb1 = res(fx_b.ws, fx_b.run, keys[0], &mb, 1).await.unwrap();
    let rb2 = res(fx_b.ws, run_b2, keys[1], &mb, 1).await.unwrap();
    let (wb, r1, att1) = (fx_b.ws, fx_b.run, rb1.attempt_id.unwrap());
    let mk = with_worker_key_ledger_tx(&w, wb, move |c| {
        Box::pin(
            async move { mark_unknown_model_key_attempt_in_worker_tx(c, wb, r1, att1, None).await },
        )
    })
    .await
    .expect("mark unknown");
    assert_eq!(mk.outcome, MarkUnknownOutcome::MarkedUnknown);
    let b0 = snap(wb, run_b2, rb2.period_start, rb2.period_end).await;
    let sb2 = settle(wb, run_b2, rb2.attempt_id.unwrap(), "w2-b2", 1).await;
    let b9 = snap(wb, run_b2, rb2.period_start, rb2.period_end).await;
    let mut next_m = a10;
    (next_m.period_start, next_m.period_end) = (p1, p1 + chrono::Duration::days(31));
    assert_eq!(eval(cap10, &b0, &b9, Some((wb, &sb2))), None);
    assert_eq!(eval(cap10, &b0, &a10, Some((wa, &sa1))), None);
    assert_eq!(eval(cap10, &a0, &next_m, Some((wa, &sa1))), None);

    // C: 8->11 overage crosses once.
    let rc1 = res(fx_c.ws, fx_c.run, keys[0], &mc, 2).await.unwrap();
    let c0 = snap(fx_c.ws, fx_c.run, rc1.period_start, rc1.period_end).await;
    let sc1 = settle(fx_c.ws, fx_c.run, rc1.attempt_id.unwrap(), "w2-c1", 3).await;
    let c11 = snap(fx_c.ws, fx_c.run, rc1.period_start, rc1.period_end).await;
    let hit11 = eval(cap10, &c0, &c11, Some((fx_c.ws, &sc1))).expect("8->11");
    assert_eq!(hit11.after_confirmed_spent_micro_usd, 11 * USD);
    cleanup_team_chain_keys(&su, &keys).await;
}

// ---------------------------------------------------------------------------
// #6592 — 키 한도 장부 ① 보안 검수 후속 (AC1~AC5)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6592 AC1)"]
async fn f1_replay_carries_existing_attempt_status_and_denies_transmit_right_for_finished_attempts()
{
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let fx = seed_workspace(&su, "f1-replay").await;
    let model = format!("mkl-f1-{}", fx.ws.simple());
    seed_unit_pricing(&su, fx.ws, &model).await;
    let key = seed_team_chain_key(&su, 9801, true).await;
    seed_key_limit(
        &su,
        fx.ws,
        key,
        "team",
        None,
        Some(50 * USD),
        "UTC",
        fx.owner.id,
    )
    .await;

    // 1) Fresh reservation: holds transmit right and status = Reserved.
    let req_settle = base_reserve_req(
        fx.ws,
        fx.run,
        1,
        1,
        "f1-idem-settled",
        key,
        KeyLimitScope::Team,
        None,
        &model,
        2 * USD,
    );
    let fresh = run_reserve(&worker, req_settle.clone())
        .await
        .expect("fresh reserve");
    assert_eq!(fresh.outcome, ReserveOutcome::Reserved);
    assert_eq!(fresh.attempt_status, Some(AttemptStatus::Reserved));
    assert!(fresh.has_transmit_right());
    assert_eq!(fresh.verdict(), KeyLimitVerdict::Fits);
    assert_eq!(fresh.transmit_right(), ReserveTransmitRight::Granted);
    let att_settle = fresh.attempt_id.expect("attempt id");

    // 2) Replay while still Reserved: carries Reserved status, no second transmit right.
    let replay_inflight = run_reserve(&worker, req_settle.clone())
        .await
        .expect("replay while reserved");
    assert_eq!(replay_inflight.outcome, ReserveOutcome::IdempotentReplay);
    assert_eq!(replay_inflight.attempt_id, Some(att_settle));
    assert_eq!(
        replay_inflight.attempt_status,
        Some(AttemptStatus::Reserved)
    );
    assert!(!replay_inflight.has_transmit_right());
    assert_ne!(replay_inflight.verdict(), KeyLimitVerdict::Fits);
    assert_eq!(
        replay_inflight.transmit_right(),
        ReserveTransmitRight::ReplayNoTransmitRight {
            existing_status: AttemptStatus::Reserved,
        }
    );

    // 3) Settle attempt -> replay carries Settled and MUST NOT return Fits or transmit right.
    let settled = run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id: att_settle,
            settlement_idempotency_key: "f1-settle-1".to_string(),
            usage: ActualUsageInput {
                prompt_tokens: USD as u32,
                ..Default::default()
            },
        },
    )
    .await
    .expect("settle");
    assert_eq!(settled.outcome, SettleOutcome::Settled);
    let replay_settled = run_reserve(&worker, req_settle)
        .await
        .expect("replay after settle");
    assert_eq!(replay_settled.outcome, ReserveOutcome::IdempotentReplay);
    assert_eq!(replay_settled.attempt_id, Some(att_settle));
    assert_eq!(replay_settled.attempt_status, Some(AttemptStatus::Settled));
    assert!(!replay_settled.has_transmit_right());
    assert_ne!(replay_settled.verdict(), KeyLimitVerdict::Fits);
    assert!(!replay_settled.verdict().allows_next_candidate());
    assert_eq!(
        replay_settled.transmit_right(),
        ReserveTransmitRight::ReplayNoTransmitRight {
            existing_status: AttemptStatus::Settled,
        }
    );
    assert_eq!(replay_settled.confirmed_spent_micro_usd, USD);
    assert_eq!(replay_settled.active_reserved_micro_usd, 0);

    // 4) Released attempt -> replay carries Released and MUST NOT return Fits or transmit right.
    let req_release = base_reserve_req(
        fx.ws,
        fx.run,
        2,
        1,
        "f1-idem-released",
        key,
        KeyLimitScope::Team,
        None,
        &model,
        2 * USD,
    );
    let r2 = run_reserve(&worker, req_release.clone())
        .await
        .expect("reserve 2");
    assert!(r2.has_transmit_right());
    let att_release = r2.attempt_id.expect("attempt 2");
    let ws = fx.ws;
    let run = fx.run;
    let rel = with_worker_key_ledger_tx(&worker, ws, move |conn| {
        Box::pin(
            async move { release_model_key_attempt_in_worker_tx(conn, ws, run, att_release).await },
        )
    })
    .await
    .expect("release");
    assert_eq!(rel.outcome, ReleaseOutcome::Released);
    let replay_released = run_reserve(&worker, req_release)
        .await
        .expect("replay after release");
    assert_eq!(replay_released.outcome, ReserveOutcome::IdempotentReplay);
    assert_eq!(replay_released.attempt_id, Some(att_release));
    assert_eq!(
        replay_released.attempt_status,
        Some(AttemptStatus::Released)
    );
    assert!(!replay_released.has_transmit_right());
    assert_ne!(replay_released.verdict(), KeyLimitVerdict::Fits);
    assert_eq!(
        replay_released.transmit_right(),
        ReserveTransmitRight::ReplayNoTransmitRight {
            existing_status: AttemptStatus::Released,
        }
    );
    assert_eq!(replay_released.active_reserved_micro_usd, 0);

    // 5) Unknown attempt -> replay carries Unknown and MUST NOT return Fits or transmit right.
    let req_unknown = base_reserve_req(
        fx.ws,
        fx.run,
        3,
        1,
        "f1-idem-unknown",
        key,
        KeyLimitScope::Team,
        None,
        &model,
        2 * USD,
    );
    let r3 = run_reserve(&worker, req_unknown.clone())
        .await
        .expect("reserve 3");
    let att_unknown = r3.attempt_id.expect("attempt 3");
    mark_unknown(&worker, fx.ws, fx.ws, fx.run, att_unknown)
        .await
        .expect("mark unknown");
    let replay_unknown = run_reserve(&worker, req_unknown)
        .await
        .expect("replay after mark_unknown");
    assert_eq!(replay_unknown.outcome, ReserveOutcome::IdempotentReplay);
    assert_eq!(replay_unknown.attempt_id, Some(att_unknown));
    assert_eq!(replay_unknown.attempt_status, Some(AttemptStatus::Unknown));
    assert!(!replay_unknown.has_transmit_right());
    assert_ne!(replay_unknown.verdict(), KeyLimitVerdict::Fits);
    assert_eq!(
        replay_unknown.verdict(),
        KeyLimitVerdict::Stop {
            reason: ModelKeyStopReason::Unknown,
            detail: CandidateDecisionDetail::IdempotentReplayNoTransmitRight,
        }
    );
    assert_eq!(
        replay_unknown.transmit_right(),
        ReserveTransmitRight::ReplayNoTransmitRight {
            existing_status: AttemptStatus::Unknown,
        }
    );

    cleanup_team_chain_keys(&su, &[key]).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6592 AC2)"]
async fn f2_settle_release_state_guards_and_unknown_close_preserves_sibling_active_reservation() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let app = momo_app_pool().await;
    let fx = seed_workspace(&su, "f2-state").await;
    let model = format!("mkl-f2-{}", fx.ws.simple());
    seed_unit_pricing(&su, fx.ws, &model).await;
    let key = seed_team_chain_key(&su, 9802, true).await;
    seed_key_limit(
        &su,
        fx.ws,
        key,
        "team",
        None,
        Some(50 * USD),
        "UTC",
        fx.owner.id,
    )
    .await;

    // Seed sibling normal reservation (3 USD) + two unknown attempts (2 USD + 2 USD = 4 USD).
    let sibling = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            1,
            1,
            "f2-sibling-3",
            key,
            KeyLimitScope::Team,
            None,
            &model,
            3 * USD,
        ),
    )
    .await
    .expect("reserve sibling")
    .attempt_id
    .unwrap();
    let unk1 = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            2,
            1,
            "f2-unk-1",
            key,
            KeyLimitScope::Team,
            None,
            &model,
            2 * USD,
        ),
    )
    .await
    .expect("reserve unk1")
    .attempt_id
    .unwrap();
    let unk2 = run_reserve(
        &worker,
        base_reserve_req(
            fx.ws,
            fx.run,
            3,
            1,
            "f2-unk-2",
            key,
            KeyLimitScope::Team,
            None,
            &model,
            2 * USD,
        ),
    )
    .await
    .expect("reserve unk2")
    .attempt_id
    .unwrap();
    mark_unknown(&worker, fx.ws, fx.ws, fx.run, unk1)
        .await
        .expect("mark unk1");
    mark_unknown(&worker, fx.ws, fx.ws, fx.run, unk2)
        .await
        .expect("mark unk2");
    assert_eq!(
        read_ledger(&su, sibling).await,
        ((0, 3 * USD, 4 * USD), "reserved".to_string())
    );

    // Negative controls: worker settle & release MUST reject unknown attempts with explicit
    // SQLSTATE 55000 BEFORE touching balance, leaving sibling active_reserved=3 untouched.
    let settle_unk = run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id: unk1,
            settlement_idempotency_key: "f2-settle-unk1".to_string(),
            usage: ActualUsageInput {
                prompt_tokens: USD as u32,
                ..Default::default()
            },
        },
    )
    .await;
    assert!(
        matches!(
            settle_unk,
            Err(momo_db::DbError::Sqlx(sqlx::Error::Database(ref db_err)))
                if db_err.code().as_deref() == Some("55000")
        ),
        "worker settle on unknown must fail with explicit 55000 state guard, got: {settle_unk:?}"
    );
    let ws = fx.ws;
    let run = fx.run;
    let release_unk = with_worker_key_ledger_tx(&worker, ws, move |conn| {
        Box::pin(async move { release_model_key_attempt_in_worker_tx(conn, ws, run, unk1).await })
    })
    .await;
    assert!(
        matches!(
            release_unk,
            Err(momo_db::DbError::Sqlx(sqlx::Error::Database(ref db_err)))
                if db_err.code().as_deref() == Some("55000")
        ),
        "worker release on unknown must fail with explicit 55000 state guard, got: {release_unk:?}"
    );
    // Negative control: verified close_unknown MUST reject a normal `reserved` attempt with 55000.
    let close_reserved = close_unknown(
        &app,
        (fx.ws, Some(fx.admin.id)),
        (fx.ws, fx.run, sibling),
        ("not_billed", "f2-neg-res", None),
    )
    .await;
    assert!(
        matches!(
            close_reserved,
            Err(momo_db::DbError::Sqlx(sqlx::Error::Database(ref db_err)))
                if db_err.code().as_deref() == Some("55000")
        ),
        "close_unknown on reserved attempt must fail with 55000, got: {close_reserved:?}"
    );
    assert_eq!(
        read_ledger(&su, sibling).await,
        ((0, 3 * USD, 4 * USD), "reserved".to_string()),
        "failed state-guard calls must leave both active_reserved and unknown_reserved untouched"
    );

    // Positive controls: closing unknown attempts (billed & not_billed) subtracts ONLY from
    // unknown_reserved and never reduces the sibling's active_reserved (3 USD).
    let closed_billed = close_unknown(
        &app,
        (fx.ws, Some(fx.admin.id)),
        (fx.ws, fx.run, unk1),
        ("billed", "f2-inv-1", Some(USD)),
    )
    .await
    .expect("close unk1 billed");
    assert_eq!(
        closed_billed,
        ("closed".to_string(), (USD, 3 * USD, 2 * USD))
    );
    let closed_not_billed = close_unknown(
        &app,
        (fx.ws, Some(fx.admin.id)),
        (fx.ws, fx.run, unk2),
        ("not_billed", "f2-inv-2", None),
    )
    .await
    .expect("close unk2 not_billed");
    assert_eq!(closed_not_billed, ("closed".to_string(), (USD, 3 * USD, 0)));
    assert_eq!(
        read_ledger(&su, sibling).await,
        ((USD, 3 * USD, 0), "reserved".to_string()),
        "sibling normal active reservation must remain intact at 3 USD"
    );

    // Positive control: worker settles the sibling normal reservation cleanly (active 3 -> 0).
    let settled_sib = run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id: sibling,
            settlement_idempotency_key: "f2-settle-sib".to_string(),
            usage: ActualUsageInput {
                prompt_tokens: (2 * USD) as u32,
                ..Default::default()
            },
        },
    )
    .await
    .expect("settle sibling");
    assert_eq!(settled_sib.outcome, SettleOutcome::Settled);
    assert_eq!(settled_sib.confirmed_spent_micro_usd, 3 * USD);
    assert_eq!(settled_sib.active_reserved_micro_usd, 0);
    assert_eq!(settled_sib.unknown_reserved_micro_usd, 0);

    // Negative controls: worker release on settled & settle on released both fail with 55000.
    let rel_settled = with_worker_key_ledger_tx(&worker, ws, move |conn| {
        Box::pin(
            async move { release_model_key_attempt_in_worker_tx(conn, ws, run, sibling).await },
        )
    })
    .await;
    assert!(
        matches!(
            rel_settled,
            Err(momo_db::DbError::Sqlx(sqlx::Error::Database(ref db_err)))
                if db_err.code().as_deref() == Some("55000")
        ),
        "worker release on settled attempt must fail with 55000"
    );
    let settle_released = run_settle(
        &worker,
        SettleAttemptRequest {
            workspace_id: fx.ws,
            run_id: fx.run,
            attempt_id: unk2,
            settlement_idempotency_key: "f2-settle-released".to_string(),
            usage: ActualUsageInput {
                prompt_tokens: USD as u32,
                ..Default::default()
            },
        },
    )
    .await;
    assert!(
        matches!(
            settle_released,
            Err(momo_db::DbError::Sqlx(sqlx::Error::Database(ref db_err)))
                if db_err.code().as_deref() == Some("55000")
        ),
        "worker settle on released attempt must fail with 55000"
    );

    cleanup_team_chain_keys(&su, &[key]).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6592 AC3)"]
async fn f3_mixed_capped_and_uncapped_concurrent_reserves_respect_db_workspace_and_task_ceilings() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool_with_max(8).await;
    let keys = [
        seed_team_chain_key(&su, 9811, true).await,
        seed_team_chain_key(&su, 9812, true).await,
    ];
    let (fx, run_b, model) = wsc_workspace(&su, &worker, "f3-cap", keys).await;
    let ws = fx.ws;

    // Persist workspace monthly cap (10 USD) in the DB so even callers passing
    // `workspace_limit_micro_usd = None` are serialized and bounded under the exact same lock.
    sqlx::query("UPDATE workspace SET model_key_monthly_cap_micro_usd = $2 WHERE id = $1")
        .bind(ws)
        .bind(10 * USD)
        .execute(&su)
        .await
        .expect("set DB workspace monthly cap");

    // 40 rounds mixing one uncapped-caller request (`workspace_limit_micro_usd = None`) and one
    // capped-caller request (`workspace_limit_micro_usd = Some(10 * USD)`), alternating order
    // while holding commit for 150ms. Total workspace spend+reserved must NEVER exceed 10 USD.
    for round in 1..=40_i32 {
        let mut uncapped = wsc_req(ws, fx.run, 100 + round, keys[0], &model, 2);
        uncapped.workspace_limit_micro_usd = None;
        let capped = wsc_req(ws, run_b, 100 + round, keys[1], &model, 2);

        let (req_first, run_first, req_second) = if round % 2 == 1 {
            (capped, run_b, uncapped)
        } else {
            (uncapped, fx.run, capped)
        };
        let (reserved_tx, reserved_rx) = oneshot::channel::<()>();
        let (done_tx, done_rx) = oneshot::channel::<()>();

        let w1 = worker.clone();
        let first_task = tokio::spawn(async move {
            with_worker_key_ledger_tx(&w1, ws, move |conn| {
                Box::pin(async move {
                    let r = reserve_model_key_attempt_in_worker_tx(conn, &req_first).await?;
                    let _ = reserved_tx.send(());
                    let early = timeout(Duration::from_millis(150), done_rx).await.is_ok();
                    Ok((r, early))
                })
            })
            .await
            .expect("first mixed reserve")
        });
        reserved_rx.await.expect("first reserved before commit");
        let w2 = worker.clone();
        let second_task = tokio::spawn(async move {
            let r = run_reserve(&w2, req_second)
                .await
                .expect("second mixed reserve");
            let _ = done_tx.send(());
            r
        });
        let (first_res, second_res) = timeout(Duration::from_secs(20), async {
            (first_task.await, second_task.await)
        })
        .await
        .expect("mixed round must not hang");
        let ((ra, early), rb) = (
            first_res.expect("join first"),
            second_res.expect("join second"),
        );

        assert!(
            !early,
            "round {round}: uncapped and capped callers must serialize under the same workspace lock"
        );
        assert_eq!(ra.outcome, ReserveOutcome::Reserved, "round {round}");
        assert_eq!(
            rb.outcome,
            ReserveOutcome::StopWorkspaceCapExceeded,
            "round {round}: second caller (even with None cap) must stop at DB workspace cap"
        );
        assert!(rb.attempt_id.is_none() && !rb.next_candidate_allowed);
        let sums = wsc_sums(&su, ws).await;
        assert_eq!(
            (sums.0, sums.1, sums.2),
            (8 * USD, 2 * USD, 1),
            "round {round}: workspace total must never exceed 10 USD"
        );

        let winner = ra.attempt_id.expect("winner id");
        let rel = with_worker_key_ledger_tx(&worker, ws, move |conn| {
            Box::pin(async move {
                release_model_key_attempt_in_worker_tx(conn, ws, run_first, winner).await
            })
        })
        .await
        .expect("release winner");
        assert_eq!(rel.outcome, ReleaseOutcome::Released);
    }

    // Caller passing a HIGHER cap (50 USD) cannot weaken the DB workspace cap (10 USD).
    let mut weaken_req = wsc_req(ws, fx.run, 500, keys[0], &model, 3);
    weaken_req.workspace_limit_micro_usd = Some(50 * USD);
    let weaken_res = run_reserve(&worker, weaken_req).await.expect("weaken test");
    assert_eq!(weaken_res.outcome, ReserveOutcome::StopWorkspaceCapExceeded);

    // Part B: DB-stored task limit (`agent_run.model_key_task_limit_micro_usd`) holds under mixed
    // concurrent callers (`task_limit_micro_usd = None` vs `Some(4 * USD)`) across two keys.
    let fx_t = seed_workspace(&su, "f3-task").await;
    let model_t = format!("mkl-f3t-{}", fx_t.ws.simple());
    seed_unit_pricing(&su, fx_t.ws, &model_t).await;
    sqlx::query("UPDATE agent_run SET model_key_task_limit_micro_usd = $2 WHERE id = $1")
        .bind(fx_t.run)
        .bind(4 * USD)
        .execute(&su)
        .await
        .expect("set DB task limit");
    for key in keys {
        seed_key_limit(
            &su,
            fx_t.ws,
            key,
            "team",
            None,
            Some(100 * USD),
            "UTC",
            fx_t.owner.id,
        )
        .await;
    }

    for round in 1..=10_i32 {
        let mut req_none = base_reserve_req(
            fx_t.ws,
            fx_t.run,
            round * 2,
            1,
            &format!("f3-task-none-{round}"),
            keys[0],
            KeyLimitScope::Team,
            None,
            &model_t,
            3 * USD,
        );
        req_none.task_limit_micro_usd = None;
        let mut req_some = base_reserve_req(
            fx_t.ws,
            fx_t.run,
            round * 2 + 1,
            1,
            &format!("f3-task-some-{round}"),
            keys[1],
            KeyLimitScope::Team,
            None,
            &model_t,
            3 * USD,
        );
        req_some.task_limit_micro_usd = Some(4 * USD);

        let barrier = Arc::new(Barrier::new(2));
        let (w1, w2, b1, b2) = (
            worker.clone(),
            worker.clone(),
            barrier.clone(),
            barrier.clone(),
        );
        let t1 = tokio::spawn(async move {
            b1.wait().await;
            run_reserve(&w1, req_none).await.expect("task none reserve")
        });
        let t2 = tokio::spawn(async move {
            b2.wait().await;
            run_reserve(&w2, req_some).await.expect("task some reserve")
        });
        let (r1, r2) = (t1.await.unwrap(), t2.await.unwrap());
        let mut outcomes = [r1.outcome.as_str(), r2.outcome.as_str()];
        outcomes.sort();
        assert_eq!(
            outcomes,
            ["reserved", "stop_task_budget_exceeded"],
            "task round {round}: exactly one may reserve under DB task limit 4 USD"
        );
        let winner = r1.attempt_id.or(r2.attempt_id).expect("task winner");
        let ws_t = fx_t.ws;
        let run_t = fx_t.run;
        with_worker_key_ledger_tx(&worker, ws_t, move |conn| {
            Box::pin(async move {
                release_model_key_attempt_in_worker_tx(conn, ws_t, run_t, winner).await
            })
        })
        .await
        .expect("release task winner");
    }

    cleanup_team_chain_keys(&su, &keys).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6592 AC4)"]
async fn f4_stop_reason_parity_across_policy_ledger_and_sql_on_mixed_reservations() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let worker = momo_worker_pool().await;
    let fx = seed_workspace(&su, "f4-parity").await;
    let model = format!("mkl-f4-{}", fx.ws.simple());
    seed_unit_pricing(&su, fx.ws, &model).await;
    let now = Utc::now();
    let span = utc_bounds_at(&su, now).await;

    // Three mixed active+unknown cases:
    //  1) confirmed=6, active=3, unknown=1, req=2, limit=10 -> active alone blocks (6+3+2=11>10),
    //     unknown alone fits (6+1+2=9<=10) => "active_reservation_held" in all 3 places.
    //  2) confirmed=5, active=2, unknown=1, req=3, limit=10 -> fits without unknown (5+2+3=10<=10)
    //     => "unknown" in all 3 places.
    //  3) confirmed=6, active=3, unknown=3, req=2, limit=10 -> both alone block => "unknown".
    let cases = [
        (
            "active dominant over small unknown",
            6 * USD,
            3 * USD,
            USD,
            2 * USD,
            ReserveOutcome::StopBlockedByActiveReservation,
            "active_reservation_held",
        ),
        (
            "fits without unknown",
            5 * USD,
            2 * USD,
            USD,
            3 * USD,
            ReserveOutcome::StopBlockedByUnknownReservation,
            "unknown",
        ),
        (
            "both active and unknown alone block",
            6 * USD,
            3 * USD,
            3 * USD,
            2 * USD,
            ReserveOutcome::StopBlockedByUnknownReservation,
            "unknown",
        ),
    ];
    let mut keys = Vec::new();
    for (idx, (label, confirmed, active, unknown, req_max, want_outcome, want_reason)) in
        cases.into_iter().enumerate()
    {
        let key = seed_team_chain_key(&su, 9820 + idx as i32, true).await;
        keys.push(key);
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
        sqlx::query(
            "INSERT INTO model_key_period_balance \
               (workspace_id, key_ref_id, period_tz, period_start, period_end, \
                confirmed_spent_micro_usd, active_reserved_micro_usd, unknown_reserved_micro_usd) \
             VALUES ($1, $2, 'UTC', $3, $4, $5, $6, $7)",
        )
        .bind(fx.ws)
        .bind(key)
        .bind(span.0)
        .bind(span.1)
        .bind(confirmed)
        .bind(active)
        .bind(unknown)
        .execute(&su)
        .await
        .expect("seed mixed period balance");

        // Place 1: SQL `model_key_ledger_reserve`
        let sql_res = run_reserve(
            &worker,
            base_reserve_req(
                fx.ws,
                fx.run,
                idx as i32 + 1,
                1,
                &format!("f4-sql-{idx}"),
                key,
                KeyLimitScope::Team,
                None,
                &model,
                req_max,
            ),
        )
        .await
        .expect("sql reserve");
        assert_eq!(sql_res.outcome, want_outcome, "{label}: SQL outcome");
        assert_eq!(
            sql_res.attempt_status, None,
            "{label}: rejected has no status"
        );
        assert!(!sql_res.next_candidate_allowed);
        let sql_reason = sql_res
            .verdict()
            .stop_reason()
            .map(ModelKeyStopReason::as_str);

        // Place 2: pure `evaluate_pre_call_reserve`
        let (pure_outcome, _, _) = evaluate_pre_call_reserve(&PreCallReserveCheckInput {
            key_scope: KeyLimitScope::Team,
            optional_limit: OptionalKeyLimit::Capped(10 * USD),
            confirmed_spent_micro_usd: confirmed,
            active_reserved_micro_usd: active,
            unknown_reserved_micro_usd: unknown,
            estimated_max_cost_micro_usd: Some(req_max),
            task_budget: None,
            workspace_cap: None,
        });
        let pure_reason = pure_outcome
            .verdict()
            .stop_reason()
            .map(ModelKeyStopReason::as_str);

        // Place 3: `model_key_policy` (`judge_single_key_pre_call` & `evaluate_candidates`)
        let cand = KeyCandidate {
            key_id: key,
            workspace_id: Some(fx.ws),
            source: KeyCandidateSource::WorkspaceTeamPrimary,
            provider: "openai".to_string(),
            allowed_models: ModelAllowance::AnyModel,
            enabled: true,
            revoked: false,
            workspace_suspended: false,
            usage_flags: KeyUsageFlags::default(),
            billing_org: BillingOrg::parse(Some("org-f4")),
            confirmed_spent_micro_usd: confirmed,
            optional_limit_micro_usd: Some(10 * USD),
            active_reserved_micro_usd: active,
            unknown_reserved_micro_usd: unknown,
            unknown_count: 0,
            confirmation_hold: false,
            last_unknown_at_ms: None,
        };
        let (judge_verdict, _) = judge_single_key_pre_call(&cand, Some(req_max), None, None, 0);
        let judge_reason = judge_verdict.stop_reason().map(ModelKeyStopReason::as_str);
        let eval_res = evaluate_candidates(&CandidateEvaluationInput {
            call_kind: ModelCallKind::LiveCall,
            workspace_id: fx.ws,
            caller_member_id: Some(fx.owner.id),
            entitlement: SelectedEntitlement::TeamCredit {
                limit_mode: TeamLimitMode::Free,
                attribution: TeamCostAttribution::HumanMember {
                    member_id: fx.owner.id,
                },
            },
            provider: "openai".to_string(),
            model: model.clone(),
            purpose: KeyUsagePurpose::TeamAgentReply,
            estimated_max_cost_micro_usd: Some(req_max),
            workspace_monthly_cap: None,
            task_budget: None,
            member_quota: None,
            now_ms: 0,
            live_key_failover_enabled: false,
            candidates: vec![cand],
        });
        let eval_reason = eval_res.stop_reason.map(ModelKeyStopReason::as_str);

        assert_eq!(sql_reason, Some(want_reason), "{label}: SQL stop reason");
        assert_eq!(pure_reason, Some(want_reason), "{label}: pure stop reason");
        assert_eq!(
            judge_reason,
            Some(want_reason),
            "{label}: judge stop reason"
        );
        assert_eq!(eval_reason, Some(want_reason), "{label}: eval stop reason");
    }

    cleanup_team_chain_keys(&su, &keys).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #6592 AC5)"]
async fn f5_limit_guard_allows_fk_update_after_key_delete_while_blocking_identity_changes() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fx_a = seed_workspace(&su, "f5-a").await;
    let fx_b = seed_workspace(&su, "f5-b").await;
    let deleter_admin = seed_human(&su, fx_a.ws, "admin").await;

    let team_key = seed_team_chain_key(&su, 9831, true).await;
    let personal_key = seed_personal_key(&su, fx_a.ws, fx_a.member.id, fx_a.admin.id).await;

    seed_key_limit(
        &su,
        fx_a.ws,
        team_key,
        "team",
        None,
        Some(10 * USD),
        "UTC",
        deleter_admin.id,
    )
    .await;
    seed_key_limit(
        &su,
        fx_a.ws,
        personal_key,
        "personal",
        Some(fx_a.member.id),
        Some(5 * USD),
        "UTC",
        deleter_admin.id,
    )
    .await;

    // Delete both backing key records so the referenced keys no longer exist.
    sqlx::query("DELETE FROM provider_link_chain WHERE id = $1")
        .bind(team_key)
        .execute(&su)
        .await
        .expect("delete team chain key");
    sqlx::query("DELETE FROM personal_provider_link WHERE id = $1")
        .bind(personal_key)
        .execute(&su)
        .await
        .expect("delete personal key");

    // Positive control: deleting `deleter_admin` fires FK `ON DELETE SET NULL` on
    // `model_key_limit.updated_by` -> UPDATE on both rows MUST succeed even after key deletion!
    sqlx::query("DELETE FROM workspace_membership WHERE workspace_id = $1 AND member_id = $2")
        .bind(fx_a.ws)
        .bind(deleter_admin.id)
        .execute(&su)
        .await
        .expect("delete membership");
    sqlx::query("DELETE FROM human WHERE member_id = $1")
        .bind(deleter_admin.id)
        .execute(&su)
        .await
        .expect("delete human row");
    sqlx::query("DELETE FROM member WHERE id = $1")
        .bind(deleter_admin.id)
        .execute(&su)
        .await
        .expect("deleting updated_by member must trigger ON DELETE SET NULL without trigger block");

    let remaining_updated_by: Vec<Option<Uuid>> = sqlx::query_scalar(
        "SELECT updated_by FROM model_key_limit \
          WHERE workspace_id = $1 AND key_ref_id IN ($2, $3) \
          ORDER BY key_scope",
    )
    .bind(fx_a.ws)
    .bind(team_key)
    .bind(personal_key)
    .fetch_all(&su)
    .await
    .expect("read updated_by after member delete");
    assert_eq!(remaining_updated_by, vec![None, None]);

    // Negative controls: identity/scope/owner columns remain immutable on UPDATE (23514),
    // and fresh INSERT referencing the deleted keys is still rejected (23503).
    let other_team_key = seed_team_chain_key(&su, 9832, true).await;
    for (label, sql, bind_id) in [
        (
            "change key_scope on team row",
            "UPDATE model_key_limit SET key_scope = 'personal', owner_member_id = $3 \
              WHERE workspace_id = $1 AND key_ref_id = $2",
            fx_a.member.id,
        ),
        (
            "change key_ref_id on team row",
            "UPDATE model_key_limit SET key_ref_id = $3 \
              WHERE workspace_id = $1 AND key_ref_id = $2",
            other_team_key,
        ),
        (
            "change workspace_id on team row",
            "UPDATE model_key_limit SET workspace_id = $3 \
              WHERE workspace_id = $1 AND key_ref_id = $2",
            fx_b.ws,
        ),
    ] {
        let res = sqlx::query(sql)
            .bind(fx_a.ws)
            .bind(team_key)
            .bind(bind_id)
            .execute(&su)
            .await;
        assert!(
            matches!(
                res,
                Err(sqlx::Error::Database(ref db_err))
                    if db_err.code().as_deref() == Some("23514")
            ),
            "{label} must be rejected with 23514 check_violation, got: {res:?}"
        );
    }
    let change_owner = sqlx::query(
        "UPDATE model_key_limit SET owner_member_id = $3 \
          WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(fx_a.ws)
    .bind(personal_key)
    .bind(fx_a.admin.id)
    .execute(&su)
    .await;
    assert!(
        matches!(
            change_owner,
            Err(sqlx::Error::Database(ref db_err))
                if db_err.code().as_deref() == Some("23514")
        ),
        "changing owner_member_id must be rejected with 23514, got: {change_owner:?}"
    );

    // Fresh INSERT referencing deleted keys in workspace B must still fail with 23503.
    let ins_deleted_team = sqlx::query(
        "INSERT INTO model_key_limit \
           (workspace_id, key_ref_id, key_scope, owner_member_id, optional_limit_micro_usd, period_tz, updated_by) \
         VALUES ($1, $2, 'team', NULL, 1000000, 'UTC', $3)",
    )
    .bind(fx_b.ws)
    .bind(team_key)
    .bind(fx_b.owner.id)
    .execute(&su)
    .await;
    assert!(
        matches!(
            ins_deleted_team,
            Err(sqlx::Error::Database(ref db_err))
                if db_err.code().as_deref() == Some("23503")
        ),
        "fresh INSERT of deleted team key must still fail with 23503, got: {ins_deleted_team:?}"
    );
    let ins_deleted_personal = sqlx::query(
        "INSERT INTO model_key_limit \
           (workspace_id, key_ref_id, key_scope, owner_member_id, optional_limit_micro_usd, period_tz, updated_by) \
         VALUES ($1, $2, 'personal', $3, 1000000, 'UTC', $3)",
    )
    .bind(fx_b.ws)
    .bind(personal_key)
    .bind(fx_b.member.id)
    .execute(&su)
    .await;
    assert!(
        matches!(
            ins_deleted_personal,
            Err(sqlx::Error::Database(ref db_err))
                if db_err.code().as_deref() == Some("23503")
        ),
        "fresh INSERT of deleted personal key must still fail with 23503, got: {ins_deleted_personal:?}"
    );

    cleanup_team_chain_keys(&su, &[other_team_key]).await;
}

// ---------------------------------------------------------------------------
// #7737 · #7994 (로18-3 · 끊기 점검) — GET/PUT /v1/workspaces/{ws}/model-key-monthly-cap
//   - Owner/Admin allow, Member/Guest/Agent/Foreign-Admin/Install-Op deny (0 writes, 0 audits)
//   - Invalid values (negative, > 1e12, decimal, string, missing, unknown) -> closed 400 (0 writes)
//   - #7994 cut-over: setting or changing any numeric cap (0, positive, max) is refused with
//     `400 workspace_monthly_cap_unavailable` (0 DB writes, 0 audits), while explicit `null`
//     (clear to unlimited) stays allowed with atomic audit, idempotent repeat, and rollback on
//     audit failure
//   - Pre-existing stored cap (seeded via SQL): GET reads it, numeric PUT change is refused,
//     live concurrent reserve enforces it (cap 10, spent 8, two concurrent 2 USD -> 1 reserved +
//     1 stop), cross-ws isolation holds, and `PUT null` clears it back to uncapped
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 로18 #7737)"]
async fn w1_workspace_monthly_cap_route_auth_validation_audit_and_live_reserve() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = momo_worker_pool_with_max(8).await;

    let keys = [
        seed_team_chain_key(&su, 9773, true).await,
        seed_team_chain_key(&su, 9774, true).await,
    ];
    let (fx_a, run_a2, model_a) = wsc_workspace(&su, &worker, "w1-cap-a", keys).await;
    let (fx_b, _run_b2, model_b) = wsc_workspace(&su, &worker, "w1-cap-b", keys).await;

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

    let tok_a_owner = login(&http, &base, fx_a.ws, &fx_a.owner.email).await;
    let tok_a_admin = login(&http, &base, fx_a.ws, &fx_a.admin.email).await;
    let tok_a_member = login(&http, &base, fx_a.ws, &fx_a.member.email).await;
    let tok_a_guest = login(&http, &base, fx_a.ws, &fx_a.guest.email).await;
    let tok_b_admin = login(&http, &base, fx_b.ws, &fx_b.admin.email).await;
    let tok_a_install_op = mint_platform_read_session(&su, fx_a.ws, fx_a.member.id).await;

    // Seed a real persisted agent bearer credential for workspace A's agent.
    let agent_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM member WHERE workspace_id = $1 AND kind = 'agent' LIMIT 1",
    )
    .bind(fx_a.ws)
    .fetch_one(&su)
    .await
    .expect("read ws_a agent");
    let tok_a_agent = momo_auth::mint_agent_bearer(fx_a.ws).expect("mint agent bearer");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), ARRAY['agent:runs:callback'], 'w1-agent')",
    )
    .bind(fx_a.ws)
    .bind(agent_id)
    .bind(&tok_a_agent)
    .execute(&su)
    .await
    .expect("persist agent bearer");

    let cap_url = format!("{base}/v1/workspaces/{}/model-key-monthly-cap", fx_a.ws);

    let read_db_cap = |ws: Uuid| {
        let su = su.clone();
        async move {
            let cap: Option<i64> = sqlx::query_scalar(
                "SELECT model_key_monthly_cap_micro_usd FROM workspace WHERE id = $1",
            )
            .bind(ws)
            .fetch_one(&su)
            .await
            .expect("read workspace cap");
            cap
        }
    };
    let read_cap_audits = |ws: Uuid| {
        let su = su.clone();
        async move {
            let rows: Vec<(Option<Uuid>, Value)> = sqlx::query_as(
                "SELECT actor_member_id, detail FROM audit_log \
                  WHERE workspace_id = $1 \
                    AND action = 'workspace_model_key_monthly_cap.updated' \
                  ORDER BY created_at ASC, id ASC",
            )
            .bind(ws)
            .fetch_all(&su)
            .await
            .expect("read cap audits");
            rows
        }
    };

    // 1) Initial GET by owner & admin reads explicit null.
    for (label, tok) in [("owner", &tok_a_owner), ("admin", &tok_a_admin)] {
        let resp = http
            .get(&cap_url)
            .bearer_auth(tok)
            .send()
            .await
            .expect("GET cap");
        assert_eq!(resp.status(), 200, "{label} GET must succeed");
        let body: Value = resp.json().await.expect("parse GET");
        assert_eq!(body["schema"], "momo.workspace_model_key_monthly_cap.v0");
        assert!(body["monthlyCapMicroUsd"].is_null());
    }

    // 2) Four negative controls (member, guest, agent, foreign admin) + install-operator-only:
    //    both GET and PUT must be refused (403) with 0 DB changes and 0 audits.
    for (label, tok) in [
        ("member", &tok_a_member),
        ("guest", &tok_a_guest),
        ("agent", &tok_a_agent),
        ("foreign_admin", &tok_b_admin),
        ("install_op_only", &tok_a_install_op),
    ] {
        let g = http
            .get(&cap_url)
            .bearer_auth(tok)
            .send()
            .await
            .expect("neg GET");
        assert_eq!(g.status(), 403, "{label} GET must be 403");
        let p = http
            .put(&cap_url)
            .bearer_auth(tok)
            .json(&json!({"monthlyCapMicroUsd": 10 * USD}))
            .send()
            .await
            .expect("neg PUT");
        assert_eq!(p.status(), 403, "{label} PUT must be 403");
    }
    assert_eq!(read_db_cap(fx_a.ws).await, None);
    assert!(read_cap_audits(fx_a.ws).await.is_empty());

    // 3) Invalid values (negative, > 1e12, decimal, string, missing, unknown field) -> 400 closed code, 0 writes.
    for (label, payload, expected_code) in [
        (
            "negative",
            json!({"monthlyCapMicroUsd": -1}),
            "model_key_limit_out_of_range",
        ),
        (
            "above_max",
            json!({"monthlyCapMicroUsd": momo_settings::MAX_KEY_LIMIT_MICRO_USD + 1}),
            "model_key_limit_out_of_range",
        ),
        (
            "decimal",
            json!({"monthlyCapMicroUsd": 1.5}),
            "workspace_monthly_cap_not_integer",
        ),
        (
            "string",
            json!({"monthlyCapMicroUsd": "10"}),
            "workspace_monthly_cap_not_integer",
        ),
        ("missing", json!({}), "workspace_monthly_cap_missing"),
        (
            "unknown",
            json!({"monthlyCapMicroUsd": 10, "extra": 1}),
            "workspace_monthly_cap_invalid_request",
        ),
    ] {
        let r = http
            .put(&cap_url)
            .bearer_auth(&tok_a_admin)
            .json(&payload)
            .send()
            .await
            .expect("invalid PUT");
        assert_eq!(r.status(), 400, "{label} must be 400");
        let b: Value = r.json().await.expect("parse invalid 400");
        assert_eq!(b["error"]["code"], expected_code, "{label} closed code");
    }
    assert_eq!(read_db_cap(fx_a.ws).await, None);
    assert!(read_cap_audits(fx_a.ws).await.is_empty());

    // 4) #7994 cut-over: setting any new numeric cap (0, typical amount, max bound) by owner or
    //    admin must be refused with `400 workspace_monthly_cap_unavailable` (0 DB writes, 0 audits).
    for (label, tok, amount) in [
        ("admin_10_usd", &tok_a_admin, 10 * USD),
        ("owner_zero", &tok_a_owner, 0_i64),
        (
            "owner_max",
            &tok_a_owner,
            momo_settings::MAX_KEY_LIMIT_MICRO_USD,
        ),
    ] {
        let resp = http
            .put(&cap_url)
            .bearer_auth(tok)
            .json(&json!({"monthlyCapMicroUsd": amount}))
            .send()
            .await
            .expect("cut-over refused PUT");
        assert_eq!(resp.status(), 400, "{label} numeric cap must be 400");
        let body: Value = resp.json().await.expect("parse cut-over 400");
        assert_eq!(
            body["error"]["code"], "workspace_monthly_cap_unavailable",
            "{label} closed unavailable code"
        );
    }
    assert_eq!(read_db_cap(fx_a.ws).await, None);
    assert!(read_cap_audits(fx_a.ws).await.is_empty());

    // 5) Positive control: explicit `null` on an already-uncapped workspace succeeds as a 200 no-op
    //    (0 DB changes, 0 audit rows).
    let noop_null_resp = http
        .put(&cap_url)
        .bearer_auth(&tok_a_admin)
        .json(&json!({"monthlyCapMicroUsd": null}))
        .send()
        .await
        .expect("no-op null PUT");
    assert_eq!(noop_null_resp.status(), 200);
    let noop_null_body: Value = noop_null_resp.json().await.expect("parse no-op null body");
    assert!(noop_null_body["monthlyCapMicroUsd"].is_null());
    assert_eq!(read_db_cap(fx_a.ws).await, None);
    assert!(read_cap_audits(fx_a.ws).await.is_empty());

    // 6) Pre-existing cap (10 USD seeded in DB): GET returns it, changing to any numeric cap (even
    //    repeating 10 USD or 0) is refused with `400 workspace_monthly_cap_unavailable` (0 writes,
    //    0 audits), while the stored 10 USD cap stays intact.
    sqlx::query("UPDATE workspace SET model_key_monthly_cap_micro_usd = $2 WHERE id = $1")
        .bind(fx_a.ws)
        .bind(10 * USD)
        .execute(&su)
        .await
        .expect("seed pre-existing workspace cap");

    let get_existing = http
        .get(&cap_url)
        .bearer_auth(&tok_a_owner)
        .send()
        .await
        .expect("GET pre-existing cap");
    assert_eq!(get_existing.status(), 200);
    let get_existing_body: Value = get_existing.json().await.expect("parse GET pre-existing");
    assert_eq!(get_existing_body["monthlyCapMicroUsd"], 10 * USD);

    for (label, tok, amount) in [
        ("change_25_usd", &tok_a_admin, 25 * USD),
        ("repeat_same_10_usd", &tok_a_owner, 10 * USD),
        ("change_zero", &tok_a_owner, 0_i64),
    ] {
        let resp = http
            .put(&cap_url)
            .bearer_auth(tok)
            .json(&json!({"monthlyCapMicroUsd": amount}))
            .send()
            .await
            .expect("change numeric cap PUT");
        assert_eq!(resp.status(), 400, "{label} must be 400");
        let body: Value = resp.json().await.expect("parse change 400");
        assert_eq!(
            body["error"]["code"], "workspace_monthly_cap_unavailable",
            "{label} closed unavailable code"
        );
    }
    assert_eq!(read_db_cap(fx_a.ws).await, Some(10 * USD));
    assert!(read_cap_audits(fx_a.ws).await.is_empty());

    // 7) Live concurrent reservation using the stored 10 USD cap (caller passes None):
    //    cap 10 USD, settled 8 USD, two concurrent 2 USD reserves -> 1 Reserved + 1 StopWorkspaceCapExceeded.
    let mut r1 = wsc_req(fx_a.ws, fx_a.run, 701, keys[0], &model_a, 2);
    r1.workspace_limit_micro_usd = None;
    let mut r2 = wsc_req(fx_a.ws, run_a2, 702, keys[1], &model_a, 2);
    r2.workspace_limit_micro_usd = None;
    let (res1, res2) = tokio::join!(run_reserve(&worker, r1), run_reserve(&worker, r2));
    let (res1, res2) = (res1.expect("reserve 1"), res2.expect("reserve 2"));
    let outcomes = [res1.outcome, res2.outcome];
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| **o == ReserveOutcome::Reserved)
            .count(),
        1,
        "exactly 1 of 2 concurrent 2-USD requests fits in stored 10-USD cap: {outcomes:?}"
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| **o == ReserveOutcome::StopWorkspaceCapExceeded)
            .count(),
        1,
        "second concurrent request must hit StopWorkspaceCapExceeded: {outcomes:?}"
    );
    let winner_attempt = res1.attempt_id.or(res2.attempt_id).expect("winner attempt");
    let winner_run = if res1.attempt_id.is_some() {
        fx_a.run
    } else {
        run_a2
    };
    wsc_settle(&worker, fx_a.ws, winner_run, winner_attempt, 2).await;
    assert_eq!(wsc_sums(&su, fx_a.ws).await.0, 10 * USD);

    // Cross-workspace isolation: workspace B (uncapped) is NOT blocked by workspace A's cap.
    let mut rb = wsc_req(fx_b.ws, fx_b.run, 703, keys[0], &model_b, 5);
    rb.workspace_limit_micro_usd = None;
    let rb_res = run_reserve(&worker, rb).await.expect("ws_b reserve");
    assert_eq!(rb_res.outcome, ReserveOutcome::Reserved);

    // 8) Audit insert failure rolls back clearing the pre-existing workspace cap (0 changes persisted).
    sqlx::query(
        "CREATE OR REPLACE FUNCTION test_fail_ws_cap_audit() RETURNS trigger \
         LANGUAGE plpgsql AS $$ BEGIN \
           IF NEW.action = 'workspace_model_key_monthly_cap.updated' THEN \
             RAISE EXCEPTION 'simulated ws cap audit failure (#7737)'; \
           END IF; \
           RETURN NEW; \
         END $$",
    )
    .execute(&su)
    .await
    .expect("create ws cap fail trigger fn");
    sqlx::query("DROP TRIGGER IF EXISTS test_fail_ws_cap_audit_trg ON audit_log")
        .execute(&su)
        .await
        .expect("drop stale ws cap fail trigger");
    sqlx::query(
        "CREATE TRIGGER test_fail_ws_cap_audit_trg \
           BEFORE INSERT ON audit_log \
           FOR EACH ROW EXECUTE FUNCTION test_fail_ws_cap_audit()",
    )
    .execute(&su)
    .await
    .expect("attach ws cap fail trigger");
    let fail_resp = http
        .put(&cap_url)
        .bearer_auth(&tok_a_owner)
        .json(&json!({"monthlyCapMicroUsd": null}))
        .send()
        .await
        .expect("audit-fail clear PUT");
    sqlx::query("DROP TRIGGER IF EXISTS test_fail_ws_cap_audit_trg ON audit_log")
        .execute(&su)
        .await
        .expect("drop ws cap fail trigger");
    sqlx::query("DROP FUNCTION IF EXISTS test_fail_ws_cap_audit()")
        .execute(&su)
        .await
        .expect("drop ws cap fail trigger fn");
    assert_eq!(fail_resp.status(), 500);
    assert_eq!(
        read_db_cap(fx_a.ws).await,
        Some(10 * USD),
        "failed audit write must roll back workspace monthly cap clear"
    );
    assert!(read_cap_audits(fx_a.ws).await.is_empty());

    // 9) Clearing pre-existing cap to null via PUT -> 200, 1 audit row (before 10 USD -> after null),
    //    idempotent repeat stays at 1 audit row, and subsequent 2 USD reserve in workspace A succeeds.
    let clear_resp = http
        .put(&cap_url)
        .bearer_auth(&tok_a_owner)
        .json(&json!({"monthlyCapMicroUsd": null}))
        .send()
        .await
        .expect("clear cap PUT");
    assert_eq!(clear_resp.status(), 200);
    assert_eq!(read_db_cap(fx_a.ws).await, None);
    let dup_clear_resp = http
        .put(&cap_url)
        .bearer_auth(&tok_a_admin)
        .json(&json!({"monthlyCapMicroUsd": null}))
        .send()
        .await
        .expect("repeat clear cap PUT");
    assert_eq!(dup_clear_resp.status(), 200);
    let audits_after_clear = read_cap_audits(fx_a.ws).await;
    assert_eq!(
        audits_after_clear.len(),
        1,
        "clearing then repeating null must produce 1 audit row total"
    );
    assert_eq!(audits_after_clear[0].0, Some(fx_a.owner.id));
    assert!(audits_after_clear[0].1["changed_at_ms"].is_i64());
    assert_eq!(
        audits_after_clear[0].1["before_monthly_cap_micro_usd"],
        10 * USD
    );
    assert!(audits_after_clear[0].1["after_monthly_cap_micro_usd"].is_null());

    let mut r_after_clear = wsc_req(fx_a.ws, fx_a.run, 704, keys[0], &model_a, 2);
    r_after_clear.workspace_limit_micro_usd = None;
    let after_clear_res = run_reserve(&worker, r_after_clear)
        .await
        .expect("reserve after cap clear");
    assert_eq!(after_clear_res.outcome, ReserveOutcome::Reserved);

    cleanup_team_chain_keys(&su, &keys).await;
}

// ---------------------------------------------------------------------------
// #7792 (로18-2-후속) — 불명 4건 영구 정지 · 알림 중복 방지 · 권한자 확인 재개 · RLS · 경합
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
async fn reserve_and_mark_unknown_7792(
    worker: &PgPool,
    ws: Uuid,
    run: Uuid,
    call_seq: i32,
    key_ref: Uuid,
    key_scope: KeyLimitScope,
    key_owner: Option<Uuid>,
    requester: Option<Uuid>,
    model: &str,
) -> (Uuid, DateTime<Utc>) {
    let res = run_reserve(
        worker,
        ReserveAttemptRequest {
            workspace_id: ws,
            run_id: run,
            call_seq,
            attempt_no: 1,
            idempotency_key: format!("u5-7792-{ws}-{call_seq}-{}", Uuid::new_v4()),
            key_ref_id: key_ref,
            key_scope,
            key_owner_member_id: key_owner,
            model: model.to_string(),
            estimate: MaxCostEstimateInput {
                uncached_input_tokens: USD as u64,
                cache_write_tokens: 0,
                cache_read_tokens: 0,
                max_output_tokens: 0,
                max_reasoning_tokens: 0,
                max_tool_cost_micro_usd: 0,
            },
            fallback_period_tz: "UTC".to_string(),
            task_limit_micro_usd: None,
            task_prior_confirmed_micro_usd: 0,
            task_prior_reserved_micro_usd: 0,
            workspace_limit_micro_usd: None,
            workspace_prior_confirmed_micro_usd: 0,
            workspace_prior_reserved_micro_usd: 0,
        },
    )
    .await
    .expect("reserve 7792");
    assert_eq!(res.outcome, ReserveOutcome::Reserved);
    let att = res.attempt_id.expect("attempt id");
    let marked = with_worker_key_ledger_tx(worker, ws, move |conn| {
        Box::pin(async move {
            mark_unknown_model_key_attempt_in_worker_tx(conn, ws, run, att, requester).await
        })
    })
    .await
    .expect("mark unknown 7792");
    assert_eq!(marked.outcome, MarkUnknownOutcome::MarkedUnknown);
    (att, marked.period_start)
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 · ADR-0228 #7792 AC1 · AC2 · AC6)"]
async fn u5_unknown_hold_latch_3_to_4_to_4_and_shortfall_alert_dedup_with_rls_and_roles() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = momo_worker_pool_with_max(8).await;

    let fx_a = seed_workspace(&su, "u5-a").await;
    let fx_b = seed_workspace(&su, "u5-b").await;
    let model = format!("m-u5-{}", fx_a.ws.simple());
    seed_unit_pricing(&su, fx_a.ws, &model).await;
    let team_key = seed_team_chain_key(&su, 9792, true).await;
    let personal_key = seed_personal_key(&su, fx_a.ws, fx_a.member.id, fx_a.member.id).await;

    // 1. 1 -> 2 -> 3 unknowns: 0 holds, 0 threshold alerts.
    let mut atts = Vec::new();
    let mut period_start = Utc::now();
    for seq in 1..=3 {
        let (att, ps) = reserve_and_mark_unknown_7792(
            &worker,
            fx_a.ws,
            fx_a.run,
            seq,
            team_key,
            KeyLimitScope::Team,
            None,
            Some(fx_a.member.id),
            &model,
        )
        .await;
        atts.push(att);
        period_start = ps;
        let st = with_worker_key_ledger_tx(&worker, fx_a.ws, move |conn| {
            Box::pin(async move {
                read_model_key_unknown_state_in_worker_tx(
                    conn,
                    fx_a.ws,
                    team_key,
                    Some(fx_a.member.id),
                )
                .await
            })
        })
        .await
        .expect("state < 4");
        assert_eq!(st.pending_unknown_count, seq);
        assert!(!st.confirmation_hold);
        assert!(st.active_hold_id.is_none());
    }

    // 2. 3 -> 4 unknowns: latches 1 hold + 1 'unknown_threshold_hold' alert ('workspace_admins').
    let (att4, _) = reserve_and_mark_unknown_7792(
        &worker,
        fx_a.ws,
        fx_a.run,
        4,
        team_key,
        KeyLimitScope::Team,
        None,
        Some(fx_a.member.id),
        &model,
    )
    .await;
    atts.push(att4);

    // 3. 4 -> 3 -> 4 while STILL unconfirmed + 5th unknown -> STILL exactly 1 hold and 1 alert!
    let (closed_out, _) = close_unknown(
        &app,
        (fx_a.ws, Some(fx_a.owner.id)),
        (fx_a.ws, fx_a.run, atts[0]),
        ("not_billed", "u5-close-1", None),
    )
    .await
    .expect("close 1st unknown");
    assert_eq!(closed_out, "closed");
    let (att5, _) = reserve_and_mark_unknown_7792(
        &worker,
        fx_a.ws,
        fx_a.run,
        5,
        team_key,
        KeyLimitScope::Team,
        None,
        Some(fx_a.member.id),
        &model,
    )
    .await;
    atts.push(att5);
    let (att6, _) = reserve_and_mark_unknown_7792(
        &worker,
        fx_a.ws,
        fx_a.run,
        6,
        team_key,
        KeyLimitScope::Team,
        None,
        Some(fx_a.member.id),
        &model,
    )
    .await;
    atts.push(att6);

    let (holds_a, thresh_alerts_a): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM model_key_unknown_hold WHERE workspace_id = $1 AND key_ref_id = $2), \
                (SELECT COUNT(*) FROM model_key_unknown_alert WHERE workspace_id = $1 AND key_ref_id = $2 AND reason = 'unknown_threshold_hold')",
    )
    .bind(fx_a.ws)
    .bind(team_key)
    .fetch_one(&su)
    .await
    .expect("count team holds/alerts");
    assert_eq!(holds_a, 1, "3->4->4->5 while unconfirmed must keep 1 hold");
    assert_eq!(
        thresh_alerts_a, 1,
        "3->4->4->5 while unconfirmed must emit exactly 1 threshold alert"
    );

    // 4. Separate shortfall alert: concurrent double call -> 1 'recorded' + 1 'already_recorded',
    //    counted separately from the threshold alert (1 shortfall + 1 threshold = 2 total).
    let sf_req = RecordShortfallAlertRequest {
        workspace_id: fx_a.ws,
        key_ref_id: team_key,
        key_scope: KeyLimitScope::Team,
        owner_member_id: None,
        requester_member_id: Some(fx_a.member.id),
        period_start,
        unknown_reserved_micro_usd: 4 * USD,
    };
    let (sf1, sf2) = tokio::join!(
        with_worker_key_ledger_tx(&worker, fx_a.ws, move |conn| {
            Box::pin(
                async move { record_unknown_shortfall_alert_in_worker_tx(conn, &sf_req).await },
            )
        }),
        with_worker_key_ledger_tx(&worker, fx_a.ws, move |conn| {
            Box::pin(
                async move { record_unknown_shortfall_alert_in_worker_tx(conn, &sf_req).await },
            )
        })
    );
    let sf_outcomes = [sf1.expect("sf1").outcome, sf2.expect("sf2").outcome];
    assert_eq!(
        sf_outcomes
            .iter()
            .filter(|o| **o == ShortfallAlertOutcome::Recorded)
            .count(),
        1
    );
    assert_eq!(
        sf_outcomes
            .iter()
            .filter(|o| **o == ShortfallAlertOutcome::AlreadyRecorded)
            .count(),
        1
    );
    let sf_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM model_key_unknown_alert \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND reason = 'unknown_reservation_shortfall'",
    )
    .bind(fx_a.ws)
    .bind(team_key)
    .fetch_one(&su)
    .await
    .expect("count shortfall");
    assert_eq!(sf_count, 1);

    // Personal key 4 unknowns -> target_audience = 'key_owner', owner_member_id = fx_a.member.id.
    for seq in 10..=13 {
        let _ = reserve_and_mark_unknown_7792(
            &worker,
            fx_a.ws,
            fx_a.run,
            seq,
            personal_key,
            KeyLimitScope::Personal,
            Some(fx_a.member.id),
            Some(fx_a.member.id),
            &model,
        )
        .await;
    }
    let (p_aud, p_owner): (String, Option<Uuid>) = sqlx::query_as(
        "SELECT target_audience, owner_member_id FROM model_key_unknown_alert \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND reason = 'unknown_threshold_hold'",
    )
    .bind(fx_a.ws)
    .bind(personal_key)
    .fetch_one(&su)
    .await
    .expect("personal alert audience");
    assert_eq!(p_aud, "key_owner");
    assert_eq!(p_owner, Some(fx_a.member.id));

    // 5. AC2: another requester (fx_a.admin) on SAME team key has confirmation_hold == false.
    let admin_state = with_worker_key_ledger_tx(&worker, fx_a.ws, move |conn| {
        Box::pin(async move {
            read_model_key_unknown_state_in_worker_tx(conn, fx_a.ws, team_key, Some(fx_a.admin.id))
                .await
        })
    })
    .await
    .expect("admin state");
    assert!(!admin_state.confirmation_hold);
    assert_eq!(admin_state.pending_unknown_count, 0);

    // 6. AC6: FORCE RLS cross-workspace isolation & role lockdown boundaries.
    let (ws_b_holds, ws_b_alerts): (i64, i64) = with_tenant_tx(&app, fx_b.ws, |conn| {
        Box::pin(async move {
            let h: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM model_key_unknown_hold")
                .fetch_one(&mut *conn)
                .await?;
            let a: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM model_key_unknown_alert")
                .fetch_one(&mut *conn)
                .await?;
            Ok((h, a))
        })
    })
    .await
    .expect("ws_b rls read");
    assert_eq!((ws_b_holds, ws_b_alerts), (0, 0), "ws_b must see 0 rows");

    // Cross-workspace direct UPDATE as momo_app under ws_b affects 0 rows; INSERT/DELETE refused.
    let cross_upd = with_tenant_tx(&app, fx_b.ws, move |conn| {
        Box::pin(async move {
            let res = sqlx::query(
                "UPDATE model_key_unknown_hold SET updated_at = now() WHERE workspace_id = $1",
            )
            .bind(fx_a.ws)
            .execute(&mut *conn)
            .await?;
            Ok(res.rows_affected())
        })
    })
    .await
    .expect("cross ws update");
    assert_eq!(cross_upd, 0);

    for bad_sql in [
        "SELECT COUNT(*) FROM model_key_unknown_hold",
        "SELECT COUNT(*) FROM model_key_unknown_alert",
    ] {
        assert!(
            sqlx::query(bad_sql).execute(&worker).await.is_err(),
            "momo_worker must have 0 direct privileges: {bad_sql}"
        );
    }
    assert!(
        with_tenant_tx(&app, fx_a.ws, move |conn| {
            Box::pin(async move {
                sqlx::query("DELETE FROM model_key_unknown_hold WHERE workspace_id = $1")
                    .bind(fx_a.ws)
                    .execute(&mut *conn)
                    .await?;
                Ok(())
            })
        })
        .await
        .is_err(),
        "momo_app must not hold DELETE on model_key_unknown_hold"
    );
    assert!(
        with_tenant_tx(&app, fx_a.ws, move |conn| {
            Box::pin(async move {
                sqlx::query("SELECT * FROM model_key_ledger_unknown_hold_state($1, $2, NULL)")
                    .bind(fx_a.ws)
                    .bind(team_key)
                    .fetch_one(&mut *conn)
                    .await?;
                Ok(())
            })
        })
        .await
        .is_err(),
        "momo_app must not execute worker-only model_key_ledger_unknown_hold_state"
    );

    cleanup_team_chain_keys(&su, &[team_key]).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 · ADR-0228 · R77 #7792 AC2 · AC3 · AC4 · AC7)"]
async fn u6_unknown_hold_confirm_r77_permissions_zero_balance_delta_concurrency_and_expired_token()
{
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = momo_worker_pool_with_max(8).await;

    let fx_a = seed_workspace(&su, "u6-a").await;
    let fx_b = seed_workspace(&su, "u6-b").await;
    let model = format!("m-u6-{}", fx_a.ws.simple());
    seed_unit_pricing(&su, fx_a.ws, &model).await;
    let team_key = seed_team_chain_key(&su, 9793, true).await;
    let personal_key = seed_personal_key(&su, fx_a.ws, fx_a.member.id, fx_a.member.id).await;

    // Seed 4 unknown attempts on team_key (for fx_a.member) and 4 on personal_key (owned by fx_a.member).
    let mut team_atts = Vec::new();
    let mut personal_atts = Vec::new();
    for seq in 1..=4 {
        let (ta, _) = reserve_and_mark_unknown_7792(
            &worker,
            fx_a.ws,
            fx_a.run,
            seq,
            team_key,
            KeyLimitScope::Team,
            None,
            Some(fx_a.member.id),
            &model,
        )
        .await;
        team_atts.push(ta);
        let (pa, _) = reserve_and_mark_unknown_7792(
            &worker,
            fx_a.ws,
            fx_a.run,
            10 + seq,
            personal_key,
            KeyLimitScope::Personal,
            Some(fx_a.member.id),
            Some(fx_a.member.id),
            &model,
        )
        .await;
        personal_atts.push(pa);
    }

    let team_hold_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM model_key_unknown_hold \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND confirmed_at IS NULL",
    )
    .bind(fx_a.ws)
    .bind(team_key)
    .fetch_one(&su)
    .await
    .expect("team hold id");
    let personal_hold_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM model_key_unknown_hold \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND confirmed_at IS NULL",
    )
    .bind(fx_a.ws)
    .bind(personal_key)
    .fetch_one(&su)
    .await
    .expect("personal hold id");

    let settings = momo_server::config::SettingsConfig {
        platform_admin_emails: vec![
            fx_a.member.email.clone(),
            fx_a.guest.email.clone(),
            fx_b.owner.email.clone(),
        ],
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

    let tok_owner = login(&http, &base, fx_a.ws, &fx_a.owner.email).await;
    let tok_admin = login(&http, &base, fx_a.ws, &fx_a.admin.email).await;
    let tok_member = login(&http, &base, fx_a.ws, &fx_a.member.email).await;
    let tok_guest = login(&http, &base, fx_a.ws, &fx_a.guest.email).await;
    let tok_b_owner = login(&http, &base, fx_b.ws, &fx_b.owner.email).await;
    // Installation-operator credentials across three roles:
    // - in-workspace regular member (must stay scoped to own personal key only, NEVER elevated to team)
    // - in-workspace guest (must stay 403, NEVER elevated past guest refusal)
    // - foreign-workspace installation operator (must stay 403)
    let tok_member_install_op = mint_platform_read_session(&su, fx_a.ws, fx_a.member.id).await;
    let tok_guest_install_op = mint_platform_read_session(&su, fx_a.ws, fx_a.guest.id).await;
    let tok_b_install_op = mint_platform_read_session(&su, fx_b.ws, fx_b.owner.id).await;
    // Real non-full developer token issued to fx_a.owner (even workspace owner must be 403 without FullPersonSession).
    let tok_owner_dev = {
        use momo_auth::dev_token::{
            issue_dev_card_in_tx, DevTool, NewDevCard, DEV_SCOPES, FIXED_POLICY,
        };
        let card = NewDevCard {
            label: "u6-non-full".to_string(),
            tool: DevTool::Cli,
            scopes: DEV_SCOPES.iter().map(|s| s.to_string()).collect(),
            channel_ids: None,
            expires_in_days: 30,
        };
        let owner_id = fx_a.owner.id;
        with_tenant_tx(&app, fx_a.ws, move |conn| {
            Box::pin(async move {
                issue_dev_card_in_tx(conn, fx_a.ws, owner_id, &card, FIXED_POLICY)
                    .await
                    .map_err(momo_db::DbError::from)
            })
        })
        .await
        .expect("issue dev card tx")
        .expect("issue dev card")
        .secret
    };
    let tok_expired =
        momo_auth::sign_app_token(fx_a.owner.id, fx_a.ws, &[], "access", -60, TEST_JWT_SECRET)
            .expect("mint expired jwt")
            .token;

    // Seed agent bearer for R77 `self_agent` negative control.
    let agent_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM member WHERE workspace_id = $1 AND kind = 'agent' LIMIT 1",
    )
    .bind(fx_a.ws)
    .fetch_one(&su)
    .await
    .expect("agent id");
    let tok_agent = momo_auth::mint_agent_bearer(fx_a.ws).expect("mint agent bearer");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), ARRAY['agent:runs:callback'], 'u6-ag')",
    )
    .bind(fx_a.ws)
    .bind(agent_id)
    .bind(&tok_agent)
    .execute(&su)
    .await
    .expect("insert agent token");

    let list_url = format!("{base}/v1/workspaces/{}/model-key-unknown-holds", fx_a.ws);
    let team_confirm_url = format!("{list_url}/{team_hold_id}/confirm");
    let personal_confirm_url = format!("{list_url}/{personal_hold_id}/confirm");

    // 1. Expired JWT -> 401 on GET and POST (AC4).
    assert_eq!(
        http.get(&list_url)
            .bearer_auth(&tok_expired)
            .send()
            .await
            .expect("exp get")
            .status(),
        401
    );
    assert_eq!(
        http.post(&team_confirm_url)
            .bearer_auth(&tok_expired)
            .send()
            .await
            .expect("exp post")
            .status(),
        401
    );

    // 2. Visibility split on GET: owner sees team hold only (NOT member's personal hold);
    //    member & member+install_op see own personal hold only (NOT team hold — operator status
    //    never elevates); guest / guest+install_op / agent / foreign / foreign+install_op /
    //    owner developer token (non-full session) -> 403.
    let owner_list: Value = http
        .get(&list_url)
        .bearer_auth(&tok_owner)
        .send()
        .await
        .expect("owner list")
        .json()
        .await
        .expect("parse owner list");
    assert_eq!(owner_list["holds"].as_array().expect("holds").len(), 1);
    assert_eq!(owner_list["holds"][0]["id"], team_hold_id.to_string());

    for (label, tok) in [
        ("member", &tok_member),
        ("member_install_op", &tok_member_install_op),
    ] {
        let resp = http
            .get(&list_url)
            .bearer_auth(tok)
            .send()
            .await
            .expect(label);
        assert_eq!(
            resp.status(),
            200,
            "{label} GET must return 200 scoped to own personal hold only"
        );
        let list: Value = resp.json().await.expect("parse member list");
        assert_eq!(
            list["holds"].as_array().expect("holds").len(),
            1,
            "{label} must see only own personal hold (0 team holds)"
        );
        assert_eq!(list["holds"][0]["id"], personal_hold_id.to_string());
    }

    for (label, tok) in [
        ("guest", &tok_guest),
        ("guest_install_op", &tok_guest_install_op),
        ("agent", &tok_agent),
        ("foreign_owner", &tok_b_owner),
        ("foreign_install_op", &tok_b_install_op),
        ("owner_dev_non_full", &tok_owner_dev),
    ] {
        let st = http
            .get(&list_url)
            .bearer_auth(tok)
            .send()
            .await
            .expect(label)
            .status();
        assert_eq!(st, 403, "{label} GET must be 403");
    }

    // 3. While pending == 4, even authorized owner gets 409 and hold remains unconfirmed.
    assert_eq!(
        http.post(&team_confirm_url)
            .bearer_auth(&tok_owner)
            .send()
            .await
            .expect("confirm while 4 pending")
            .status(),
        409
    );

    // 4. Close all 4 unknowns on both keys (pending -> 0). Holds MUST stay latched!
    for att in &team_atts {
        let _ = close_unknown(
            &app,
            (fx_a.ws, Some(fx_a.owner.id)),
            (fx_a.ws, fx_a.run, *att),
            ("billed", "u6-t", Some(USD)),
        )
        .await
        .expect("close team att");
    }
    for att in &personal_atts {
        let _ = close_unknown(
            &app,
            (fx_a.ws, Some(fx_a.member.id)),
            (fx_a.ws, fx_a.run, *att),
            ("not_billed", "u6-p", None),
        )
        .await
        .expect("close personal att");
    }

    // 5. R77 negative controls:
    //    - Team hold refused for member & member+install_op (404, no elevation and no existence leak),
    //      and refused (403) for guest, guest+install_op, agent, foreign owner, foreign+install_op,
    //      and owner developer token (non-full session).
    //    - Personal hold refused for workspace owner (404) & admin (404) who are NOT key owner,
    //      and refused (403) for guest+install_op, foreign+install_op, and owner developer token!
    for (label, tok) in [
        ("member", &tok_member),
        ("member_install_op", &tok_member_install_op),
    ] {
        assert_eq!(
            http.post(&team_confirm_url)
                .bearer_auth(tok)
                .send()
                .await
                .expect(label)
                .status(),
            404,
            "{label} team confirm must be 404 (no operator elevation)"
        );
    }
    for (label, tok) in [
        ("guest", &tok_guest),
        ("guest_install_op", &tok_guest_install_op),
        ("agent", &tok_agent),
        ("foreign_owner", &tok_b_owner),
        ("foreign_install_op", &tok_b_install_op),
        ("owner_dev_non_full", &tok_owner_dev),
    ] {
        assert_eq!(
            http.post(&team_confirm_url)
                .bearer_auth(tok)
                .send()
                .await
                .expect(label)
                .status(),
            403,
            "{label} team confirm must be 403"
        );
    }
    for (label, tok) in [("ws_owner", &tok_owner), ("ws_admin", &tok_admin)] {
        assert_eq!(
            http.post(&personal_confirm_url)
                .bearer_auth(tok)
                .send()
                .await
                .expect(label)
                .status(),
            404,
            "{label} must NOT confirm another member's personal key hold"
        );
    }
    for (label, tok) in [
        ("guest_install_op", &tok_guest_install_op),
        ("foreign_install_op", &tok_b_install_op),
        ("owner_dev_non_full", &tok_owner_dev),
    ] {
        assert_eq!(
            http.post(&personal_confirm_url)
                .bearer_auth(tok)
                .send()
                .await
                .expect(label)
                .status(),
            403,
            "{label} personal confirm must be 403"
        );
    }

    // 6. AC4 revocation race: hold lock on fx_a.admin's workspace_membership, demote to 'member'
    //    and commit while concurrent POST .../confirm waits -> confirm sees demotion and refuses (404),
    //    0 hold updates, 0 audit rows!
    let mut rev_tx = su.begin().await.expect("begin rev tx");
    sqlx::query(
        "SELECT 1 FROM workspace_membership WHERE workspace_id = $1 AND member_id = $2 FOR UPDATE",
    )
    .bind(fx_a.ws)
    .bind(fx_a.admin.id)
    .fetch_one(&mut *rev_tx)
    .await
    .expect("lock admin membership");
    let http_race = http.clone();
    let url_race = team_confirm_url.clone();
    let tok_race = tok_admin.clone();
    let race_handle = tokio::spawn(async move {
        http_race
            .post(&url_race)
            .bearer_auth(&tok_race)
            .send()
            .await
            .expect("race confirm")
            .status()
    });
    tokio::time::sleep(Duration::from_millis(80)).await;
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(fx_a.ws)
    .bind(fx_a.admin.id)
    .execute(&mut *rev_tx)
    .await
    .expect("demote admin");
    rev_tx.commit().await.expect("commit demotion");
    let race_status = timeout(Duration::from_secs(5), race_handle)
        .await
        .expect("race finished")
        .expect("race join");
    assert_eq!(
        race_status, 404,
        "confirm racing behind admin role revocation must be refused with 0 writes"
    );
    let race_confirmed: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT confirmed_at FROM model_key_unknown_hold WHERE id = $1")
            .bind(team_hold_id)
            .fetch_one(&su)
            .await
            .expect("check hold still unconfirmed after race");
    assert!(
        race_confirmed.is_none(),
        "revocation race must leave hold unconfirmed"
    );
    let race_audits: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'model_key.unknown_hold.confirmed' AND target_id = $2",
    )
    .bind(fx_a.ws)
    .bind(team_hold_id)
    .fetch_one(&su)
    .await
    .expect("count audits after race");
    assert_eq!(race_audits, 0, "revocation race must write 0 audit rows");

    // 7. AC3 + AC4: Snapshot balances & outbox before concurrent double confirm by ws owner ->
    //    1 confirmed (changed=true) + 1 already_confirmed (changed=false), 1 audit row,
    //    0 balance delta, 0 new outbox rows!
    let bal_before: (i64, i64, i64) = sqlx::query_as(
        "SELECT confirmed_spent_micro_usd, active_reserved_micro_usd, unknown_reserved_micro_usd \
           FROM model_key_period_balance WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(fx_a.ws)
    .bind(team_key)
    .fetch_one(&su)
    .await
    .expect("bal before");
    let outbox_before: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM outbox WHERE workspace_id = $1")
            .bind(fx_a.ws)
            .fetch_one(&su)
            .await
            .expect("outbox before");

    let (r1, r2) = tokio::join!(
        http.post(&team_confirm_url).bearer_auth(&tok_owner).send(),
        http.post(&team_confirm_url).bearer_auth(&tok_owner).send()
    );
    let r1 = r1.expect("confirm 1");
    let r2 = r2.expect("confirm 2");
    assert_eq!(r1.status(), 200);
    assert_eq!(r2.status(), 200);
    let b1: Value = r1.json().await.expect("b1");
    let b2: Value = r2.json().await.expect("b2");
    let changed_cnt = [&b1, &b2]
        .iter()
        .filter(|b| b["changed"] == Value::Bool(true))
        .count();
    assert_eq!(
        changed_cnt, 1,
        "concurrent confirm must apply once: {b1} {b2}"
    );

    let bal_after: (i64, i64, i64) = sqlx::query_as(
        "SELECT confirmed_spent_micro_usd, active_reserved_micro_usd, unknown_reserved_micro_usd \
           FROM model_key_period_balance WHERE workspace_id = $1 AND key_ref_id = $2",
    )
    .bind(fx_a.ws)
    .bind(team_key)
    .fetch_one(&su)
    .await
    .expect("bal after");
    let outbox_after: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM outbox WHERE workspace_id = $1")
            .bind(fx_a.ws)
            .fetch_one(&su)
            .await
            .expect("outbox after");
    assert_eq!(bal_after, bal_before, "confirm must cause 0 balance delta");
    assert_eq!(
        outbox_after, outbox_before,
        "confirm must enqueue 0 outbox retries"
    );

    let confirm_audits: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'model_key.unknown_hold.confirmed' AND target_id = $2",
    )
    .bind(fx_a.ws)
    .bind(team_hold_id)
    .fetch_one(&su)
    .await
    .expect("count confirm audits");
    assert_eq!(confirm_audits, 1);

    // 8. Positive control for personal key hold: key owner (fx_a.member) confirms -> 200 changed=true.
    let p_resp = http
        .post(&personal_confirm_url)
        .bearer_auth(&tok_member)
        .send()
        .await
        .expect("member confirms own personal hold");
    assert_eq!(p_resp.status(), 200);
    let p_body: Value = p_resp.json().await.expect("parse p_body");
    assert_eq!(p_body["outcome"], "confirmed");
    assert_eq!(p_body["changed"], true);

    cleanup_team_chain_keys(&su, &[team_key]).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (ADR-0147 · #7792 High 1 pre-304 backfill)"]
async fn u7_backfill_migrates_preexisting_four_unknowns_once_and_holds_after_close() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = momo_worker_pool_with_max(8).await;

    let fx = seed_workspace(&su, "u7-bf").await;
    let model = format!("m-u7-{}", fx.ws.simple());
    seed_unit_pricing(&su, fx.ws, &model).await;
    let team_key_4 = seed_team_chain_key(&su, 9794, true).await;
    let team_key_3 = seed_team_chain_key(&su, 9795, true).await;
    let personal_key_4 = seed_personal_key(&su, fx.ws, fx.member.id, fx.member.id).await;

    let mut team_4_atts = Vec::new();
    for seq in 1..=4 {
        let (att, _) = reserve_and_mark_unknown_7792(
            &worker,
            fx.ws,
            fx.run,
            seq,
            team_key_4,
            KeyLimitScope::Team,
            None,
            Some(fx.member.id),
            &model,
        )
        .await;
        team_4_atts.push(att);
        let _ = reserve_and_mark_unknown_7792(
            &worker,
            fx.ws,
            fx.run,
            10 + seq,
            personal_key_4,
            KeyLimitScope::Personal,
            Some(fx.member.id),
            Some(fx.member.id),
            &model,
        )
        .await;
    }
    for seq in 21..=23 {
        let _ = reserve_and_mark_unknown_7792(
            &worker,
            fx.ws,
            fx.run,
            seq,
            team_key_3,
            KeyLimitScope::Team,
            None,
            Some(fx.member.id),
            &model,
        )
        .await;
    }

    // Strip holds/alerts to reproduce a pre-304 database where 4 unknowns already accumulated.
    sqlx::query("DELETE FROM model_key_unknown_alert WHERE workspace_id = $1")
        .bind(fx.ws)
        .execute(&su)
        .await
        .expect("strip alerts");
    sqlx::query("DELETE FROM model_key_unknown_hold WHERE workspace_id = $1")
        .bind(fx.ws)
        .execute(&su)
        .await
        .expect("strip holds");

    let mig_sql = include_str!("../../../../server/Migrations/304_model_key_unknown_hold.sql");
    const START: &str = "-- BACKFILL_START model-key-unknown-hold";
    const END: &str = "-- BACKFILL_END model-key-unknown-hold";
    let start_idx = mig_sql.find(START).expect("backfill start marker");
    let end_idx = mig_sql[start_idx..].find(END).expect("backfill end marker");
    let backfill_sql = &mig_sql[start_idx..start_idx + end_idx + END.len()];

    for pass in 1..=2 {
        sqlx::raw_sql(backfill_sql)
            .execute(&su)
            .await
            .unwrap_or_else(|e| panic!("backfill pass {pass}: {e}"));
        let team4_cnt: (i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM model_key_unknown_hold WHERE workspace_id = $1 AND key_ref_id = $2 AND confirmed_at IS NULL), \
                    (SELECT COUNT(*) FROM model_key_unknown_alert WHERE workspace_id = $1 AND key_ref_id = $2 AND reason = 'unknown_threshold_hold' AND target_audience = 'workspace_admins')",
        )
        .bind(fx.ws)
        .bind(team_key_4)
        .fetch_one(&su)
        .await
        .expect("team4 counts");
        let personal4_cnt: (i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM model_key_unknown_hold WHERE workspace_id = $1 AND key_ref_id = $2 AND owner_member_id = $3 AND confirmed_at IS NULL), \
                    (SELECT COUNT(*) FROM model_key_unknown_alert WHERE workspace_id = $1 AND key_ref_id = $2 AND reason = 'unknown_threshold_hold' AND target_audience = 'key_owner')",
        )
        .bind(fx.ws)
        .bind(personal_key_4)
        .bind(fx.member.id)
        .fetch_one(&su)
        .await
        .expect("personal4 counts");
        let team3_cnt: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM model_key_unknown_hold WHERE workspace_id = $1 AND key_ref_id = $2",
        )
        .bind(fx.ws)
        .bind(team_key_3)
        .fetch_one(&su)
        .await
        .expect("team3 count");
        assert_eq!(team4_cnt, (1, 1), "pass {pass}: team 4-unknown");
        assert_eq!(personal4_cnt, (1, 1), "pass {pass}: personal 4-unknown");
        assert_eq!(
            team3_cnt, 0,
            "pass {pass}: 3-unknown must not backfill hold"
        );
    }

    // Close all 4 unknowns on team_key_4 (pending 4 -> 0): confirmation_hold must STILL be true!
    for att in &team_4_atts {
        let _ = close_unknown(
            &app,
            (fx.ws, Some(fx.owner.id)),
            (fx.ws, fx.run, *att),
            ("not_billed", "u7-close", None),
        )
        .await
        .expect("close unknown");
    }
    let st_before_confirm = with_worker_key_ledger_tx(&worker, fx.ws, move |conn| {
        Box::pin(async move {
            read_model_key_unknown_state_in_worker_tx(conn, fx.ws, team_key_4, Some(fx.member.id))
                .await
        })
    })
    .await
    .expect("state before confirm");
    assert_eq!(st_before_confirm.pending_unknown_count, 0);
    assert!(
        st_before_confirm.confirmation_hold,
        "backfilled hold must stay latched after pending drops 4 -> 0"
    );

    let hold_id = st_before_confirm
        .active_hold_id
        .expect("backfilled active_hold_id");
    let confirm_res = with_tenant_tx(&app, fx.ws, move |conn| {
        Box::pin(async move {
            let actor = momo_settings::LimitWriteActor {
                actor_member_id: fx.owner.id,
                principal_workspace_id: fx.ws,
                workspace_role: Some(momo_auth::WorkspaceRole::Owner),
                is_human: true,
                has_full_person_session: true,
                is_installation_operator: false,
            };
            momo_settings::confirm_model_key_unknown_hold_with_audit_in_tx(
                conn, fx.ws, &actor, None, hold_id,
            )
            .await
            .map_err(|e| momo_db::DbError::Sqlx(sqlx::Error::Protocol(format!("{e:?}"))))
        })
    })
    .await
    .expect("confirm backfilled hold");
    assert!(confirm_res.changed);

    let st_after_confirm = with_worker_key_ledger_tx(&worker, fx.ws, move |conn| {
        Box::pin(async move {
            read_model_key_unknown_state_in_worker_tx(conn, fx.ws, team_key_4, Some(fx.member.id))
                .await
        })
    })
    .await
    .expect("state after confirm");
    assert!(!st_after_confirm.confirmation_hold);

    cleanup_team_chain_keys(&su, &[team_key_4, team_key_3]).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#7995 · #7701 · #7252 ADR-0147 로18-2)"]
async fn u8_unknown_attempts_list_and_close_http_unlocks_409_hold_confirm_under_r77() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let worker = momo_worker_pool_with_max(8).await;

    let fx_a = seed_workspace(&su, "u8-a").await;
    let fx_b = seed_workspace(&su, "u8-b").await;
    let model = format!("m-u8-{}", fx_a.ws.simple());
    seed_unit_pricing(&su, fx_a.ws, &model).await;
    let team_key = seed_team_chain_key(&su, 9796, true).await;
    let personal_key = seed_personal_key(&su, fx_a.ws, fx_a.member.id, fx_a.member.id).await;

    let mut team_atts = Vec::new();
    let mut personal_atts = Vec::new();
    for seq in 1..=4 {
        let (t_att, _) = reserve_and_mark_unknown_7792(
            &worker,
            fx_a.ws,
            fx_a.run,
            seq,
            team_key,
            KeyLimitScope::Team,
            None,
            Some(fx_a.member.id),
            &model,
        )
        .await;
        team_atts.push(t_att);

        let (p_att, _) = reserve_and_mark_unknown_7792(
            &worker,
            fx_a.ws,
            fx_a.run,
            10 + seq,
            personal_key,
            KeyLimitScope::Personal,
            Some(fx_a.member.id),
            Some(fx_a.member.id),
            &model,
        )
        .await;
        personal_atts.push(p_att);
    }

    // Seed one non-unknown (`reserved`) team attempt to verify 409 NotUnknown for authorized owner
    // and uniform 404 for unauthorized member.
    let now = Utc::now();
    let cur_bounds = utc_bounds_at(&su, now).await;
    let reserved_team_att = seed_reserved(&su, &fx_a, 99, team_key, cur_bounds, now).await;

    let team_hold_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM model_key_unknown_hold \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND confirmed_at IS NULL",
    )
    .bind(fx_a.ws)
    .bind(team_key)
    .fetch_one(&su)
    .await
    .expect("team hold id");
    let personal_hold_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM model_key_unknown_hold \
          WHERE workspace_id = $1 AND key_ref_id = $2 AND confirmed_at IS NULL",
    )
    .bind(fx_a.ws)
    .bind(personal_key)
    .fetch_one(&su)
    .await
    .expect("personal hold id");

    let settings = momo_server::config::SettingsConfig {
        platform_admin_emails: vec![
            fx_a.member.email.clone(),
            fx_a.guest.email.clone(),
            fx_b.owner.email.clone(),
        ],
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

    let tok_owner = login(&http, &base, fx_a.ws, &fx_a.owner.email).await;
    let tok_admin = login(&http, &base, fx_a.ws, &fx_a.admin.email).await;
    let tok_member = login(&http, &base, fx_a.ws, &fx_a.member.email).await;
    let tok_guest = login(&http, &base, fx_a.ws, &fx_a.guest.email).await;
    let tok_b_owner = login(&http, &base, fx_b.ws, &fx_b.owner.email).await;
    let tok_member_install_op = mint_platform_read_session(&su, fx_a.ws, fx_a.member.id).await;
    let tok_guest_install_op = mint_platform_read_session(&su, fx_a.ws, fx_a.guest.id).await;
    let tok_b_install_op = mint_platform_read_session(&su, fx_b.ws, fx_b.owner.id).await;
    let tok_owner_dev = {
        use momo_auth::dev_token::{
            issue_dev_card_in_tx, DevTool, NewDevCard, DEV_SCOPES, FIXED_POLICY,
        };
        let card = NewDevCard {
            label: "u8-non-full".to_string(),
            tool: DevTool::Cli,
            scopes: DEV_SCOPES.iter().map(|s| s.to_string()).collect(),
            channel_ids: None,
            expires_in_days: 30,
        };
        let owner_id = fx_a.owner.id;
        with_tenant_tx(&app, fx_a.ws, move |conn| {
            Box::pin(async move {
                issue_dev_card_in_tx(conn, fx_a.ws, owner_id, &card, FIXED_POLICY)
                    .await
                    .map_err(momo_db::DbError::from)
            })
        })
        .await
        .expect("issue dev card tx")
        .expect("issue dev card")
        .secret
    };
    let tok_expired =
        momo_auth::sign_app_token(fx_a.owner.id, fx_a.ws, &[], "access", -60, TEST_JWT_SECRET)
            .expect("mint expired jwt")
            .token;

    let agent_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM member WHERE workspace_id = $1 AND kind = 'agent' LIMIT 1",
    )
    .bind(fx_a.ws)
    .fetch_one(&su)
    .await
    .expect("agent id");
    let tok_agent = momo_auth::mint_agent_bearer(fx_a.ws).expect("mint agent bearer");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), ARRAY['agent:runs:callback'], 'u8-ag')",
    )
    .bind(fx_a.ws)
    .bind(agent_id)
    .bind(&tok_agent)
    .execute(&su)
    .await
    .expect("insert agent token");

    let holds_url = format!("{base}/v1/workspaces/{}/model-key-unknown-holds", fx_a.ws);
    let team_confirm_url = format!("{holds_url}/{team_hold_id}/confirm");
    let personal_confirm_url = format!("{holds_url}/{personal_hold_id}/confirm");
    let attempts_url = format!(
        "{base}/v1/workspaces/{}/model-key-unknown-attempts",
        fx_a.ws
    );
    let team_close_url = format!("{attempts_url}/{}/close", team_atts[0]);
    let personal_close_url = format!("{attempts_url}/{}/close", personal_atts[0]);
    let reserved_close_url = format!("{attempts_url}/{reserved_team_att}/close");
    let missing_close_url = format!("{attempts_url}/{}/close", Uuid::new_v4());

    let billed_body = serde_json::json!({
        "evidence": "billed",
        "evidenceRef": "u8-team-inv/1",
        "actualCostMicroUsd": USD
    });
    let not_billed_body = serde_json::json!({
        "evidence": "not_billed",
        "evidenceRef": "u8-personal#1"
    });
    let invalid_body = serde_json::json!({
        "evidence": "not_billed",
        "evidenceRef": "u8-bad",
        "actualCostMicroUsd": 1
    });

    // 1. While 4 unknowns remain pending, both hold confirms are blocked with 409.
    assert_eq!(
        http.post(&team_confirm_url)
            .bearer_auth(&tok_owner)
            .send()
            .await
            .expect("team confirm 409")
            .status(),
        409
    );
    assert_eq!(
        http.post(&personal_confirm_url)
            .bearer_auth(&tok_member)
            .send()
            .await
            .expect("personal confirm 409")
            .status(),
        409
    );

    // 2. Expired JWT -> 401 on GET and POST.
    assert_eq!(
        http.get(&attempts_url)
            .bearer_auth(&tok_expired)
            .send()
            .await
            .expect("exp get attempts")
            .status(),
        401
    );
    assert_eq!(
        http.post(&team_close_url)
            .bearer_auth(&tok_expired)
            .json(&billed_body)
            .send()
            .await
            .expect("exp post close")
            .status(),
        401
    );

    // 3. GET /model-key-unknown-attempts visibility split:
    //    - owner & admin see ONLY the 4 team unknown attempts (0 personal, 0 reserved)
    //    - member & member+install_op see ONLY their own 4 personal unknown attempts (0 team)
    //    - guest, guest+install_op, agent, foreign, foreign+install_op, owner dev token -> 403.
    for (label, tok) in [("owner", &tok_owner), ("admin", &tok_admin)] {
        let resp = http
            .get(&attempts_url)
            .bearer_auth(tok)
            .send()
            .await
            .expect(label);
        assert_eq!(resp.status(), 200, "{label} GET attempts");
        let list: Value = resp.json().await.expect("parse admin attempts");
        assert_eq!(list["schema"], "momo.model_key_unknown_attempts.v0");
        let arr = list["attempts"].as_array().expect("attempts array");
        assert_eq!(arr.len(), 4, "{label} must see only 4 team unknowns");
        for item in arr {
            assert_eq!(item["keyScope"], "team");
            assert_eq!(item["keyRefId"], team_key.to_string());
            assert_eq!(item["maxReservedMicroUsd"], USD);
            assert!(item.get("ownerMemberId").is_none());
        }
    }
    for (label, tok) in [
        ("member", &tok_member),
        ("member_install_op", &tok_member_install_op),
    ] {
        let resp = http
            .get(&attempts_url)
            .bearer_auth(tok)
            .send()
            .await
            .expect(label);
        assert_eq!(resp.status(), 200, "{label} GET attempts");
        let list: Value = resp.json().await.expect("parse member attempts");
        let arr = list["attempts"].as_array().expect("attempts array");
        assert_eq!(
            arr.len(),
            4,
            "{label} must see only own 4 personal unknowns"
        );
        for item in arr {
            assert_eq!(item["keyScope"], "personal");
            assert_eq!(item["keyRefId"], personal_key.to_string());
            assert_eq!(item["ownerMemberId"], fx_a.member.id.to_string());
        }
    }
    for (label, tok) in [
        ("guest", &tok_guest),
        ("guest_install_op", &tok_guest_install_op),
        ("agent", &tok_agent),
        ("foreign_owner", &tok_b_owner),
        ("foreign_install_op", &tok_b_install_op),
        ("owner_dev_non_full", &tok_owner_dev),
    ] {
        assert_eq!(
            http.get(&attempts_url)
                .bearer_auth(tok)
                .send()
                .await
                .expect(label)
                .status(),
            403,
            "{label} GET attempts must be 403"
        );
    }

    // 4. Negative controls on POST /close:
    //    - Team attempt: member & member+install_op get 404 (even with invalid body, no oracle);
    //      guest / guest+install_op / agent / foreign / foreign+install_op / owner dev -> 403.
    //    - Personal attempt: ws owner & ws admin get 404 (even with invalid body, no oracle);
    //      guest+install_op / foreign+install_op / owner dev -> 403.
    //    - Missing UUID: owner gets identical 404.
    for (label, tok, body) in [
        ("member valid", &tok_member, &billed_body),
        ("member invalid body", &tok_member, &invalid_body),
        ("member_install_op", &tok_member_install_op, &billed_body),
    ] {
        let resp = http
            .post(&team_close_url)
            .bearer_auth(tok)
            .json(body)
            .send()
            .await
            .expect(label);
        assert_eq!(resp.status(), 404, "{label} team close must be 404");
        let err_json: Value = resp.json().await.expect("parse 404");
        assert_eq!(
            err_json["error"]["code"],
            "model_key_unknown_attempt_not_found"
        );
    }
    for (label, tok) in [
        ("guest", &tok_guest),
        ("guest_install_op", &tok_guest_install_op),
        ("agent", &tok_agent),
        ("foreign_owner", &tok_b_owner),
        ("foreign_install_op", &tok_b_install_op),
        ("owner_dev_non_full", &tok_owner_dev),
    ] {
        assert_eq!(
            http.post(&team_close_url)
                .bearer_auth(tok)
                .json(&billed_body)
                .send()
                .await
                .expect(label)
                .status(),
            403,
            "{label} team close must be 403"
        );
    }
    for (label, tok, body) in [
        ("ws_owner valid", &tok_owner, &not_billed_body),
        ("ws_owner invalid body", &tok_owner, &invalid_body),
        ("ws_admin valid", &tok_admin, &not_billed_body),
    ] {
        let resp = http
            .post(&personal_close_url)
            .bearer_auth(tok)
            .json(body)
            .send()
            .await
            .expect(label);
        assert_eq!(
            resp.status(),
            404,
            "{label} must NOT close another member's personal attempt"
        );
    }
    for (label, tok) in [
        ("guest_install_op", &tok_guest_install_op),
        ("foreign_install_op", &tok_b_install_op),
        ("owner_dev_non_full", &tok_owner_dev),
    ] {
        assert_eq!(
            http.post(&personal_close_url)
                .bearer_auth(tok)
                .json(&not_billed_body)
                .send()
                .await
                .expect(label)
                .status(),
            403,
            "{label} personal close must be 403"
        );
    }
    assert_eq!(
        http.post(&missing_close_url)
            .bearer_auth(&tok_owner)
            .json(&billed_body)
            .send()
            .await
            .expect("missing close")
            .status(),
        404
    );

    // Authorized owner gets 400 on invalid billing evidence and 409 on non-unknown (`reserved`).
    assert_eq!(
        http.post(&team_close_url)
            .bearer_auth(&tok_owner)
            .json(&invalid_body)
            .send()
            .await
            .expect("owner invalid body")
            .status(),
        400
    );
    let not_unknown_resp = http
        .post(&reserved_close_url)
        .bearer_auth(&tok_owner)
        .json(&billed_body)
        .send()
        .await
        .expect("close reserved attempt");
    assert_eq!(not_unknown_resp.status(), 409);
    let not_unknown_json: Value = not_unknown_resp.json().await.expect("parse 409");
    assert_eq!(
        not_unknown_json["error"]["code"],
        "model_key_unknown_attempt_not_unknown"
    );
    assert_eq!(close_audits(&su, team_atts[0]).await.len(), 0);
    assert_eq!(close_audits(&su, personal_atts[0]).await.len(), 0);

    // 5. Revocation race: demote fx_a.admin while POST /close waits on workspace_membership lock ->
    //    refused (404), 0 state changes, 0 audit rows.
    let mut rev_tx = su.begin().await.expect("begin rev tx");
    sqlx::query(
        "SELECT 1 FROM workspace_membership WHERE workspace_id = $1 AND member_id = $2 FOR UPDATE",
    )
    .bind(fx_a.ws)
    .bind(fx_a.admin.id)
    .fetch_one(&mut *rev_tx)
    .await
    .expect("lock admin membership");
    let http_race = http.clone();
    let url_race = team_close_url.clone();
    let tok_race = tok_admin.clone();
    let body_race = billed_body.clone();
    let race_handle = tokio::spawn(async move {
        http_race
            .post(&url_race)
            .bearer_auth(&tok_race)
            .json(&body_race)
            .send()
            .await
            .expect("race close")
            .status()
    });
    tokio::time::sleep(Duration::from_millis(80)).await;
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(fx_a.ws)
    .bind(fx_a.admin.id)
    .execute(&mut *rev_tx)
    .await
    .expect("demote admin");
    rev_tx.commit().await.expect("commit demotion");
    let race_status = timeout(Duration::from_secs(5), race_handle)
        .await
        .expect("race finished")
        .expect("race join");
    assert_eq!(
        race_status, 404,
        "close racing behind admin role revocation must be refused with 0 writes"
    );
    assert_eq!(close_audits(&su, team_atts[0]).await.len(), 0);

    // 6. Positive control (team key): concurrent double HTTP close by owner -> 1 closed + 1
    //    already_closed, 1 audit row, pending drops 4 -> 3, hold stays unconfirmed until explicit
    //    POST /model-key-unknown-holds/{holdId}/confirm now returns 200!
    let barrier = Arc::new(Barrier::new(2));
    let mut tasks = Vec::new();
    for _ in 0..2 {
        let (http, url, tok, body, barrier) = (
            http.clone(),
            team_close_url.clone(),
            tok_owner.clone(),
            billed_body.clone(),
            barrier.clone(),
        );
        tasks.push(tokio::spawn(async move {
            barrier.wait().await;
            let resp = http
                .post(&url)
                .bearer_auth(&tok)
                .json(&body)
                .send()
                .await
                .expect("concurrent close");
            assert_eq!(resp.status(), 200);
            resp.json::<Value>().await.expect("parse close resp")
        }));
    }
    let mut outcomes = Vec::new();
    let mut changed_count = 0usize;
    for task in tasks {
        let body = task.await.expect("join close");
        assert_eq!(body["schema"], "momo.model_key_unknown_attempt_close.v0");
        assert_eq!(body["attemptId"], team_atts[0].to_string());
        assert_eq!(body["confirmedSpentMicroUsd"], USD);
        assert_eq!(body["unknownReservedMicroUsd"], 3 * USD);
        if body["changed"] == true {
            changed_count += 1;
        }
        outcomes.push(body["outcome"].as_str().expect("outcome").to_string());
    }
    outcomes.sort();
    assert_eq!(outcomes, ["already_closed", "closed"]);
    assert_eq!(changed_count, 1);
    assert_eq!(close_audits(&su, team_atts[0]).await.len(), 1);

    let owner_after_list: Value = http
        .get(&attempts_url)
        .bearer_auth(&tok_owner)
        .send()
        .await
        .expect("owner list after close")
        .json()
        .await
        .expect("parse list after close");
    assert_eq!(
        owner_after_list["attempts"].as_array().expect("arr").len(),
        3,
        "closed attempt must leave pending list (4 -> 3)"
    );
    // Closing an attempt does NOT clear the hold automatically (ADR-0147 D4).
    let hold_still_unconfirmed: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT confirmed_at FROM model_key_unknown_hold WHERE id = $1")
            .bind(team_hold_id)
            .fetch_one(&su)
            .await
            .expect("read team hold");
    assert!(hold_still_unconfirmed.is_none());

    // Now that pending == 3 (< 4), existing confirm endpoint succeeds with 200!
    let team_confirm_resp = http
        .post(&team_confirm_url)
        .bearer_auth(&tok_owner)
        .send()
        .await
        .expect("confirm team hold after close");
    assert_eq!(team_confirm_resp.status(), 200);
    let team_confirm_json: Value = team_confirm_resp.json().await.expect("parse team confirm");
    assert_eq!(team_confirm_json["outcome"], "confirmed");
    assert_eq!(team_confirm_json["changed"], true);

    // 7. Positive control (personal key): member closes one own personal attempt via HTTP
    //    (`not_billed`), pending drops 4 -> 3, hold stays latched until member confirms (200).
    let p_close_resp = http
        .post(&personal_close_url)
        .bearer_auth(&tok_member)
        .json(&not_billed_body)
        .send()
        .await
        .expect("member close personal attempt");
    assert_eq!(p_close_resp.status(), 200);
    let p_close_json: Value = p_close_resp.json().await.expect("parse personal close");
    assert_eq!(p_close_json["outcome"], "closed");
    assert_eq!(p_close_json["changed"], true);
    assert_eq!(p_close_json["confirmedSpentMicroUsd"], 0);
    assert_eq!(p_close_json["unknownReservedMicroUsd"], 3 * USD);
    assert_eq!(close_audits(&su, personal_atts[0]).await.len(), 1);

    let member_after_list: Value = http
        .get(&attempts_url)
        .bearer_auth(&tok_member)
        .send()
        .await
        .expect("member list after close")
        .json()
        .await
        .expect("parse member list after close");
    assert_eq!(
        member_after_list["attempts"].as_array().expect("arr").len(),
        3
    );
    let p_hold_still_unconfirmed: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT confirmed_at FROM model_key_unknown_hold WHERE id = $1")
            .bind(personal_hold_id)
            .fetch_one(&su)
            .await
            .expect("read personal hold");
    assert!(p_hold_still_unconfirmed.is_none());

    let p_confirm_resp = http
        .post(&personal_confirm_url)
        .bearer_auth(&tok_member)
        .send()
        .await
        .expect("confirm personal hold after close");
    assert_eq!(p_confirm_resp.status(), 200);
    let p_confirm_json: Value = p_confirm_resp.json().await.expect("parse personal confirm");
    assert_eq!(p_confirm_json["outcome"], "confirmed");
    assert_eq!(p_confirm_json["changed"], true);

    cleanup_team_chain_keys(&su, &[team_key]).await;
}
