//! #6469 (아16) · #7443 (아17) — team key candidate order, closed nine-reason stop/failover gate,
//! diagnostic-vs-live separation, and two-workspace isolation conformance.
//!
//! Two layers:
//!
//! * **Structural (runs in `cargo test`).** Pins that `model_key_policy.rs` holds no raw key
//!   material or fingerprint helpers, never calls diagnostic probe classifiers (`classify_probe_reason`,
//!   `classify_status`), splits pre-send (`KeyLimitReached`) vs post-attempt
//!   (`PreExecutionInsufficientBalance`) next-candidate gates, keeps `ActiveReservationHeld`
//!   distinct from `Unknown`, and keeps `WorkerConfig::live_key_failover_enabled` off by default.
//! * **Behavioural (isolated PostgreSQL 18, `#[ignore]`).** Seeds **two isolated workspaces**
//!   (`workspace_a` and `workspace_b`) with `provider_link` (primary 1), `provider_link_chain`
//!   (8 fallbacks: 5 enabled, 3 disabled), `agent_provider_pin`, and `personal_provider_link`,
//!   then verifies:
//!   - primary + 5 enabled fallbacks match the decision table while the 3 disabled fallbacks
//!     are excluded;
//!   - under the non-bypass `momo_app` role (`rolsuper = false`, `rolbypassrls = false`),
//!     workspace B's tenant transaction sees 0 rows of workspace A's `agent_provider_pin` and
//!     `personal_provider_link` even when explicitly naming workspace A's id in the query's
//!     `WHERE` clause, while workspace A's tenant transaction reads its own rows (positive
//!     control), and the policy evaluator also rejects cross-workspace candidates;
//!   - while `live_key_failover_enabled = false`, `AgentWorker::drain_once` keeps its existing
//!     outbound transmission contract unchanged;
//!   - zero raw secrets and zero fingerprints appear in evaluation output or logs.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test model_key_candidates_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```

use std::sync::Arc;

use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_agent_worker::provider::{ChatProvider, MockChatProvider};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::{with_provider_link_admin_tx, with_tenant_tx, PgPool};
use momo_messaging::{send_message_with_mentions_in_tx, NewMessage, SendExtras};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{
    classify_diagnostic_probe_effect, classify_probe_reason, evaluate_after_attempt_failure,
    evaluate_candidates, issue_personal_link_in_tx, key_fingerprint, read_agent_pin, read_chain,
    read_link, read_owner_key_for_agent, replace_chain, seal_bearer, upsert_agent_pin, upsert_link,
    BillingOrg, BudgetWindowState, CallKindCounters, CandidateEvaluationInput,
    DiagnosticProbeEffect, JobFailoverContext, KeyCandidate, KeyCandidateSource, KeyUsageFlags,
    KeyUsagePurpose, LiveCallFailure, ModelAllowance, ModelCallKind, ModelKeyStopReason,
    NewPersonalLink, PinKind, ProviderConfig, ProviderFormat, ProviderMode, SelectedEntitlement,
    TeamCostAttribution, TeamLimitMode,
};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
};
use serde_json::json;
use uuid::Uuid;

// ---------------------------------------------------------------------------
// structural guards (run without PostgreSQL)
// ---------------------------------------------------------------------------

fn production(source: &str) -> &str {
    source
        .split("#[cfg(test)]")
        .next()
        .expect("split always yields a first part")
}

#[test]
fn model_key_policy_production_code_holds_no_secret_material_and_is_separate_from_probe() {
    let policy = production(include_str!(
        "../../../crates/momo-settings/src/model_key_policy.rs"
    ));

    // Anti-vacuity: this is the actual policy implementation.
    assert!(policy.contains("pub fn evaluate_candidates("));
    assert!(policy.contains("pub fn evaluate_after_attempt_failure("));
    assert!(policy.contains(
        "#[cfg(any(test, feature = \"test-support\"))]\n    pub fn allows_next_candidate("
    ));
    assert!(policy.contains("pub fn allows_next_candidate_before_send("));
    assert!(policy.contains("pub fn allows_next_candidate_after_send("));

    for forbidden in [
        "bearer_ciphertext",
        "open_bearer",
        "seal_bearer",
        "key_fingerprint",
        "classify_probe_reason",
        "classify_status",
        "reqwest",
        "ChatProvider",
    ] {
        assert!(
            !policy.contains(forbidden),
            "model_key_policy.rs production half must not reference `{forbidden}`"
        );
    }
}

#[test]
fn closed_nine_reasons_open_next_candidate_for_only_the_first_two() {
    assert_eq!(ModelKeyStopReason::ALL.len(), 9);
    let opening: Vec<ModelKeyStopReason> = ModelKeyStopReason::ALL
        .into_iter()
        .filter(|reason| reason.allows_next_candidate())
        .collect();
    assert_eq!(
        opening,
        vec![
            ModelKeyStopReason::KeyLimitReached,
            ModelKeyStopReason::PreExecutionInsufficientBalance,
        ]
    );
    let opening_before_send: Vec<ModelKeyStopReason> = ModelKeyStopReason::ALL
        .into_iter()
        .filter(|reason| reason.allows_next_candidate_before_send())
        .collect();
    assert_eq!(
        opening_before_send,
        vec![ModelKeyStopReason::KeyLimitReached]
    );
    let opening_after_send: Vec<ModelKeyStopReason> = ModelKeyStopReason::ALL
        .into_iter()
        .filter(|reason| reason.allows_next_candidate_after_send())
        .collect();
    assert_eq!(
        opening_after_send,
        vec![ModelKeyStopReason::PreExecutionInsufficientBalance]
    );
    assert_ne!(
        ModelKeyStopReason::ActiveReservationHeld.as_str(),
        ModelKeyStopReason::Unknown.as_str(),
        "normal active reservation shortfall must be distinct from unconfirmed/unknown amount"
    );
}

#[test]
fn live_key_failover_switch_defaults_to_off_in_worker_config() {
    let config = WorkerConfig::for_target("postgres://localhost/momo");
    assert!(
        !config.live_key_failover_enabled,
        "live key failover switch must default to off in 아16"
    );
}

// ---------------------------------------------------------------------------
// isolated PostgreSQL 18 two-workspace conformance (#[ignore])
// ---------------------------------------------------------------------------

const MASTER_KEY: &str = "conformance-6469-master";
const PRIMARY_SECRET: &str = "sk-live-6469-primary-secret-000";
const PERSONAL_SECRET_A: &str = "sk-live-6469-personal-a-secret";

struct WorkspaceFixture {
    workspace_id: Uuid,
    owner_id: Uuid,
    teammate_id: Uuid,
    team_agent_id: Uuid,
    pinned_agent_id: Uuid,
    personal_agent_id: Uuid,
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
        // The test issues a personal link (unique key fingerprint); without this a second run on
        // the same isolated PG fails with KeyAlreadyAttached.
        "personal_provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("empty instance table");
    }
}

async fn seed_workspace(su: &PgPool, tag: &str) -> WorkspaceFixture {
    let f = WorkspaceFixture {
        workspace_id: Uuid::new_v4(),
        owner_id: Uuid::new_v4(),
        teammate_id: Uuid::new_v4(),
        team_agent_id: Uuid::new_v4(),
        pinned_agent_id: Uuid::new_v4(),
        personal_agent_id: Uuid::new_v4(),
        channel_id: Uuid::new_v4(),
    };
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(f.workspace_id)
        .bind(format!("ws-6469-{tag}-{}", f.workspace_id.simple()))
        .execute(su)
        .await
        .expect("workspace");

    for (id, kind, role, label) in [
        (f.owner_id, "human", "owner", format!("owner-{tag}")),
        (f.teammate_id, "human", "member", format!("mate-{tag}")),
        (f.team_agent_id, "agent", "member", format!("team-{tag}")),
        (f.pinned_agent_id, "agent", "member", format!("pin-{tag}")),
        (
            f.personal_agent_id,
            "agent",
            "member",
            format!("pers-{tag}"),
        ),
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

    for agent_id in [f.team_agent_id, f.pinned_agent_id] {
        sqlx::query(
            "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                                max_concurrent_runs, max_run_steps) \
             VALUES ($1, $2, 'gpt-5', 'https://gateway.invalid/v1', $3, 4, 50)",
        )
        .bind(agent_id)
        .bind(f.workspace_id)
        .bind(f.owner_id)
        .execute(su)
        .await
        .expect("team/pinned agent");
    }
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            invocation_scope, uses_owner_key, classification, \
                            classification_status, classification_source, classified_at, \
                            max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, 'gpt-5', 'https://gateway.invalid/v1', $3, 'owner_only', true, \
                 'personal', 'classified', 'legacy_assigned_key', now(), 4, 50)",
    )
    .bind(f.personal_agent_id)
    .bind(f.workspace_id)
    .bind(f.owner_id)
    .execute(su)
    .await
    .expect("personal agent");

    for agent_id in [f.team_agent_id, f.pinned_agent_id, f.personal_agent_id] {
        sqlx::query(
            "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
             VALUES ($1, $2, $3, false)",
        )
        .bind(agent_id)
        .bind(f.workspace_id)
        .bind(f.owner_id)
        .execute(su)
        .await
        .expect("agent_profile");
    }

    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)")
        .bind(f.channel_id)
        .bind(f.workspace_id)
        .bind(format!(
            "c6469-{tag}-{}",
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

    for member_id in [
        f.owner_id,
        f.teammate_id,
        f.team_agent_id,
        f.pinned_agent_id,
        f.personal_agent_id,
    ] {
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

/// Real PG two-workspace test:
/// 1) 1 primary (`provider_link`) + 8 fallbacks (`provider_link_chain`: 5 enabled, 3 disabled)
///    match the decision table order;
/// 2) Workspace A's `personal_provider_link` and `agent_provider_pin` never appear in
///    Workspace B's candidates (verified under the non-bypass `momo_app` role's PG RLS +
///    policy evaluator);
/// 3) Diagnostic probe classification stays separate from live-call exhaustion and live counts;
/// 4) Zero secrets or fingerprints leak into evaluation results.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn two_workspaces_pg_candidate_order_isolation_and_zero_secret_leak() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws_a = seed_workspace(&su, "a").await;
    let ws_b = seed_workspace(&su, "b").await;

    // Seed primary (position 0) + 8 fallbacks (positions 1..=8: enabled 1,3,5,7,8; disabled 2,4,6).
    let sealed_primary = seal_bearer(PRIMARY_SECRET, MASTER_KEY).expect("seal primary");
    let chain_rows: Vec<(i32, String, Vec<u8>, String, bool)> = (1..=8)
        .map(|pos| {
            let enabled = matches!(pos, 1 | 3 | 5 | 7 | 8);
            let sealed =
                seal_bearer(&format!("sk-live-6469-fb-{pos}"), MASTER_KEY).expect("seal fb");
            (
                pos,
                format!("https://fb{pos}.example.invalid/v1"),
                sealed,
                ProviderMode::ExternalHermes.as_str().to_string(),
                enabled,
            )
        })
        .collect();

    with_provider_link_admin_tx(&su, ws_a.workspace_id, move |conn| {
        let sealed_primary = sealed_primary.clone();
        let chain_rows = chain_rows.clone();
        Box::pin(async move {
            upsert_link(
                conn,
                "https://primary.example.invalid/v1",
                &sealed_primary,
                ProviderMode::ExternalHermes.as_str(),
                ws_a.owner_id,
            )
            .await?;
            replace_chain(conn, &chain_rows, ws_a.owner_id).await?;
            upsert_agent_pin(
                conn,
                ws_a.workspace_id,
                ws_a.pinned_agent_id,
                PinKind::TeamLink,
                Some(1),
                Some("fb1.example.invalid"),
                ws_a.owner_id,
            )
            .await?;
            Ok(())
        })
    })
    .await
    .expect("seed provider link + chain + pin");

    // Seed workspace A's legacy personal key (owner-only).
    let fp_a = key_fingerprint(PERSONAL_SECRET_A, MASTER_KEY);
    let sealed_personal_a = seal_bearer(PERSONAL_SECRET_A, MASTER_KEY).expect("seal personal");
    let expected_ciphertext = sealed_personal_a.clone();
    let fp_a_clone = fp_a.clone();
    let personal_link_a = with_tenant_tx(&su, ws_a.workspace_id, move |conn| {
        Box::pin(async move {
            issue_personal_link_in_tx(
                conn,
                ws_a.workspace_id,
                &NewPersonalLink {
                    owner_member_id: ws_a.owner_id,
                    format: ProviderFormat::Openai,
                    base_url: "https://api.openai.com/v1",
                    bearer_ciphertext: &sealed_personal_a,
                    key_fingerprint: &fp_a_clone,
                    label: Some("ws-a-owner"),
                    issued_by: ws_a.owner_id,
                },
            )
            .await
        })
    })
    .await
    .expect("issue personal link A");
    let personal_key_id_a = match personal_link_a {
        momo_settings::IssueOutcome::Issued(info) => info.id,
        other => panic!("expected Issued, got {other:?}"),
    };

    // Read stored rows back from PostgreSQL.
    let (stored_primary, stored_chain) = {
        let mut conn = su.acquire().await.expect("conn");
        let primary = read_link(&mut conn).await.expect("read_link").expect("row");
        let chain = read_chain(&mut conn).await.expect("read_chain");
        (primary, chain)
    };
    assert_eq!(stored_chain.len(), 8);

    // Tenant isolation check on PG RLS using the non-bypass `momo_app` role
    // (`rolsuper = false`, `rolbypassrls = false`): even when the query's WHERE clause
    // explicitly asks for `ws_a.workspace_id` (or has no WHERE filter), workspace B's
    // tenant transaction cannot read workspace A's pin or personal key.
    let app = momo_app_pool().await;
    let (rolsuper, rolbypassrls): (bool, bool) =
        sqlx::query_as("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")
            .fetch_one(&app)
            .await
            .expect("read current_user role flags");
    assert!(
        !rolsuper && !rolbypassrls,
        "RLS isolation test must run as a non-bypass role (got rolsuper={rolsuper}, rolbypassrls={rolbypassrls})"
    );

    let (pin_visible_in_b, pin_rows_in_b) = with_tenant_tx(&app, ws_b.workspace_id, move |conn| {
        Box::pin(async move {
            let pin = read_agent_pin(conn, ws_a.workspace_id, ws_a.pinned_agent_id)
                .await
                .expect("read_agent_pin");
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM agent_provider_pin")
                .fetch_one(&mut *conn)
                .await?;
            Ok((pin, count))
        })
    })
    .await
    .expect("tenant tx B pin");
    assert!(
        pin_visible_in_b.is_none(),
        "workspace A pin must be blocked by RLS in workspace B even when WHERE names ws_a"
    );
    assert_eq!(
        pin_rows_in_b, 0,
        "workspace B must see 0 agent_provider_pin rows under momo_app RLS"
    );

    let (owner_key_visible_in_b, personal_rows_in_b) =
        with_tenant_tx(&app, ws_b.workspace_id, move |conn| {
            Box::pin(async move {
                let owner_key = momo_settings::find_personal_link_in_tx(
                    conn,
                    ws_a.workspace_id,
                    personal_key_id_a,
                )
                .await?;
                let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM personal_provider_link")
                    .fetch_one(&mut *conn)
                    .await?;
                Ok((owner_key, count))
            })
        })
        .await
        .expect("tenant tx B personal");
    assert!(
        owner_key_visible_in_b.is_none(),
        "workspace A personal key must be blocked by RLS in workspace B even when WHERE names ws_a"
    );
    assert_eq!(
        personal_rows_in_b, 0,
        "workspace B must see 0 personal_provider_link rows under momo_app RLS"
    );

    // Positive control under the same non-bypass `momo_app` role: workspace A DOES read
    // its own pin and personal key metadata. The worker alone reads the body.
    let (pin_visible_in_a, owner_key_visible_in_a) =
        with_tenant_tx(&app, ws_a.workspace_id, move |conn| {
            Box::pin(async move {
                let pin = read_agent_pin(conn, ws_a.workspace_id, ws_a.pinned_agent_id)
                    .await
                    .expect("read_agent_pin A");
                let owner_key = momo_settings::find_personal_link_in_tx(
                    conn,
                    ws_a.workspace_id,
                    personal_key_id_a,
                )
                .await?;
                Ok((pin, owner_key))
            })
        })
        .await
        .expect("tenant tx A positive control");
    assert_eq!(
        pin_visible_in_a
            .expect("pin A under momo_app")
            .agent_member_id,
        ws_a.pinned_agent_id
    );
    assert_eq!(
        owner_key_visible_in_a
            .expect("owner key metadata A under momo_app")
            .id,
        personal_key_id_a
    );
    let mut worker = momo_worker_pool().await.acquire().await.unwrap();
    let owner_key =
        read_owner_key_for_agent(&mut worker, ws_a.workspace_id, ws_a.personal_agent_id)
            .await
            .unwrap()
            .expect("owner key A under momo_worker");
    assert_eq!(owner_key.link_id, personal_key_id_a);
    assert!(owner_key.bearer_ciphertext == expected_ciphertext);
    assert!(
        read_owner_key_for_agent(&mut worker, ws_b.workspace_id, ws_a.personal_agent_id)
            .await
            .unwrap()
            .is_none()
    );

    // Assemble policy candidates from the PG rows (no bearer material ever enters the policy).
    let primary_key_id = Uuid::from_u128(0x6469_0000);
    let mut candidates = vec![KeyCandidate {
        key_id: primary_key_id,
        workspace_id: None,
        source: KeyCandidateSource::InstallTeamPrimary,
        provider: "openai".to_string(),
        allowed_models: ModelAllowance::AnyModel,
        enabled: !stored_primary.base_url.is_empty(),
        revoked: false,
        workspace_suspended: false,
        usage_flags: KeyUsageFlags::default(),
        billing_org: BillingOrg::parse(Some("org-primary")),
        confirmed_spent_micro_usd: 0,
        optional_limit_micro_usd: None,
        active_reserved_micro_usd: 0,
        unknown_reserved_micro_usd: 0,
        unknown_count: 0,
        confirmation_hold: false,
        last_unknown_at_ms: None,
    }];
    let mut expected_enabled_ids = vec![primary_key_id];
    for entry in &stored_chain {
        if entry.enabled {
            expected_enabled_ids.push(entry.id);
        }
        candidates.push(KeyCandidate {
            key_id: entry.id,
            workspace_id: None,
            source: KeyCandidateSource::InstallTeamFallback {
                position: entry.position as u8,
            },
            provider: "openai".to_string(),
            allowed_models: ModelAllowance::AnyModel,
            enabled: entry.enabled,
            revoked: false,
            workspace_suspended: false,
            usage_flags: KeyUsageFlags::default(),
            billing_org: BillingOrg::parse(Some(&format!("org-fb-{}", entry.position))),
            confirmed_spent_micro_usd: 0,
            optional_limit_micro_usd: None,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            unknown_count: 0,
            confirmation_hold: false,
            last_unknown_at_ms: None,
        });
    }
    // Also inject workspace A's personal key into the candidate bag to prove the evaluator
    // rejects it for workspace B and for team-credit calls.
    candidates.push(KeyCandidate {
        key_id: personal_key_id_a,
        workspace_id: Some(ws_a.workspace_id),
        source: KeyCandidateSource::LegacyPersonalAssigned {
            owner_member_id: ws_a.owner_id,
        },
        provider: "openai".to_string(),
        allowed_models: ModelAllowance::AnyModel,
        enabled: true,
        revoked: false,
        workspace_suspended: false,
        usage_flags: KeyUsageFlags::default(),
        billing_org: BillingOrg::parse(Some("org-personal-a")),
        confirmed_spent_micro_usd: 0,
        optional_limit_micro_usd: None,
        active_reserved_micro_usd: 0,
        unknown_reserved_micro_usd: 0,
        unknown_count: 0,
        confirmation_hold: false,
        last_unknown_at_ms: None,
    });

    // Team credit evaluation in workspace B: exact 1 primary + 5 enabled fallbacks, 0 personal keys.
    let eval_b = evaluate_candidates(&CandidateEvaluationInput {
        call_kind: ModelCallKind::LiveCall,
        workspace_id: ws_b.workspace_id,
        caller_member_id: Some(ws_b.owner_id),
        entitlement: SelectedEntitlement::TeamCredit {
            limit_mode: TeamLimitMode::Free,
            attribution: TeamCostAttribution::HumanMember {
                member_id: ws_b.owner_id,
            },
        },
        provider: "openai".to_string(),
        model: "gpt-5".to_string(),
        purpose: KeyUsagePurpose::TeamAgentReply,
        estimated_max_cost_micro_usd: Some(1_000_000),
        workspace_monthly_cap: None,
        task_budget: None,
        member_quota: None,
        now_ms: 1_700_000_000_000,
        live_key_failover_enabled: true,
        candidates: candidates.clone(),
    });
    assert_eq!(eval_b.ordered_candidate_ids, expected_enabled_ids);
    assert_eq!(eval_b.ordered_candidate_ids.len(), 6);
    assert!(!eval_b.ordered_candidate_ids.contains(&personal_key_id_a));
    assert_eq!(eval_b.member_limit_checks, 0);

    // Cross-workspace legacy personal check: workspace B cannot use workspace A's personal key.
    let cross_ws_personal = evaluate_candidates(&CandidateEvaluationInput {
        call_kind: ModelCallKind::LiveCall,
        workspace_id: ws_b.workspace_id,
        caller_member_id: Some(ws_a.owner_id),
        entitlement: SelectedEntitlement::LegacyPersonalAssigned {
            owner_member_id: ws_a.owner_id,
            assigned_key_id: personal_key_id_a,
        },
        provider: "openai".to_string(),
        model: "gpt-5".to_string(),
        purpose: KeyUsagePurpose::TeamAgentReply,
        estimated_max_cost_micro_usd: Some(1_000_000),
        workspace_monthly_cap: None,
        task_budget: None,
        member_quota: None,
        now_ms: 1_700_000_000_000,
        live_key_failover_enabled: true,
        candidates: candidates.clone(),
    });
    assert!(cross_ws_personal.ordered_candidate_ids.is_empty());
    assert_eq!(cross_ws_personal.selected_key_id, None);

    // Diagnostic probe failure does not exhaust live keys or count as live transmission/success.
    assert!(classify_probe_reason(Some("provider_status_503")).is_fall_over());
    assert_eq!(
        classify_diagnostic_probe_effect(Some("provider_no_credit")),
        DiagnosticProbeEffect::DiagnosticOnlyNeverExhaustsLiveKey
    );
    let mut counters = CallKindCounters::default();
    counters.record(ModelCallKind::DiagnosticProbe, true);
    assert_eq!(counters.live_transmissions, 0);
    assert_eq!(counters.live_successes, 0);

    // Post-failure gate on PG-loaded chain: PreExecutionInsufficientBalance opens the next
    // candidate once, while KeyLimitReached after send opens 0 next candidates (#6475).
    let post_fail_input = CandidateEvaluationInput {
        call_kind: ModelCallKind::LiveCall,
        workspace_id: ws_a.workspace_id,
        caller_member_id: Some(ws_a.owner_id),
        entitlement: SelectedEntitlement::TeamCredit {
            limit_mode: TeamLimitMode::Free,
            attribution: TeamCostAttribution::HumanMember {
                member_id: ws_a.owner_id,
            },
        },
        provider: "openai".to_string(),
        model: "gpt-5".to_string(),
        purpose: KeyUsagePurpose::TeamAgentReply,
        estimated_max_cost_micro_usd: Some(1_000_000),
        workspace_monthly_cap: Some(BudgetWindowState {
            limit_micro_usd: 50_000_000,
            confirmed_spent_micro_usd: 0,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
        }),
        task_budget: None,
        member_quota: None,
        now_ms: 1_700_000_000_000,
        live_key_failover_enabled: true,
        candidates,
    };
    let post_fail = evaluate_after_attempt_failure(
        &post_fail_input,
        primary_key_id,
        LiveCallFailure::PreExecutionInsufficientBalance,
        &JobFailoverContext::first_failover_consented(),
    );
    assert_eq!(post_fail.next_key_id, Some(expected_enabled_ids[1]));
    assert_eq!(post_fail.next_candidate_evaluations, 1);

    let post_fail_key_limit = evaluate_after_attempt_failure(
        &post_fail_input,
        primary_key_id,
        LiveCallFailure::KeyLimitReached,
        &JobFailoverContext::first_failover_consented(),
    );
    assert_eq!(post_fail_key_limit.next_key_id, None);
    assert_eq!(post_fail_key_limit.next_candidate_evaluations, 0);

    // Secret & fingerprint non-leakage check across rendered outputs.
    let rendered = format!("{eval_b:?}\n{cross_ws_personal:?}\n{post_fail:?}");
    assert!(!rendered.contains(PRIMARY_SECRET));
    assert!(!rendered.contains(PERSONAL_SECRET_A));
    assert!(!rendered.contains(&fp_a));

    reset_instance(&su).await;
}

/// Real PG test: while `live_key_failover_enabled` is off (the shipped default),
/// the existing `AgentWorker` outbound transmission path is unchanged.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn with_failover_switch_off_existing_worker_transmission_contract_is_unchanged() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;

    let ws_a = seed_workspace(&su, "worker").await;
    let sealed_primary = seal_bearer(PRIMARY_SECRET, MASTER_KEY).expect("seal primary");
    with_provider_link_admin_tx(&su, ws_a.workspace_id, move |conn| {
        let sealed_primary = sealed_primary.clone();
        Box::pin(async move {
            upsert_link(
                conn,
                "https://primary.example.invalid/v1",
                &sealed_primary,
                ProviderMode::ExternalHermes.as_str(),
                ws_a.owner_id,
            )
            .await?;
            Ok(())
        })
    })
    .await
    .expect("seed primary link");

    let provider = Arc::new(MockChatProvider::echo());
    let mut config = WorkerConfig::for_target(database_url());
    assert!(!config.live_key_failover_enabled);
    config.provider_link_master_key = Some(MASTER_KEY.to_string());
    config.provider = ProviderConfig::default();

    let worker = AgentWorker::new(
        momo_worker_pool().await,
        provider.clone() as Arc<dyn ChatProvider>,
        config,
    );

    let (workspace_id, channel_id, agent_id, owner_id) = (
        ws_a.workspace_id,
        ws_a.channel_id,
        ws_a.team_agent_id,
        ws_a.owner_id,
    );
    with_tenant_tx(&su, workspace_id, move |conn| {
        Box::pin(async move {
            let sent = send_message_with_mentions_in_tx(
                conn,
                workspace_id,
                NewMessage::text(channel_id, owner_id, "hello team".to_string()),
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
                        "prompt": "hello team",
                        "depth": 0
                    }),
                },
            )
            .await?;
            emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                "publish",
                &json!({
                    "run_id": run.id,
                    "workspace_id": workspace_id,
                    "channel_id": channel_id,
                    "agent_member_id": agent_id,
                    "author_member_id": owner_id,
                    "trigger_message_id": sent.message.id,
                    "trigger_message_seq": sent.message.seq,
                    "model": "gpt-5",
                    "prompt": "hello team",
                    "recent_messages": [{
                        "message_id": sent.message.id,
                        "channel_id": channel_id,
                        "seq": sent.message.seq,
                        "author_member_id": owner_id,
                        "author_kind": "human",
                        "author_display": "owner-worker",
                        "type": "text",
                        "body": "hello team",
                    }],
                    "max_output_tokens": 256,
                    "depth": 0,
                    "delivery": "worker",
                    "created_from": "server.message_send.agent_mention.v0",
                }),
                Some(agent_id),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok(())
        })
    })
    .await
    .expect("enqueue job");

    let stats = worker.drain_once().await.expect("drain_once");
    assert_eq!(stats.answered, 1);
    let calls = provider.calls();
    assert_eq!(calls.len(), 1);
    assert!(
        calls[0].bearer == PRIMARY_SECRET,
        "switch-off call must present the primary team bearer"
    );

    reset_instance(&su).await;
}
