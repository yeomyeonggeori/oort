//! Conformance suite for #6470 (아10 · 기존 에이전트의 분류 이관 ①) and #6521
//! follow-up hardening.
//!
//! Covers ADR-0229 D1-2 · R01 · R02 · 「아10 · 분류 이관」, ADR-0198 증보 3 D8,
//! and ADR-0228 D1.
//!
//! | test | acceptance covered | sabotage that makes it red |
//! |---|---|---|
//! | `existing_call_edit_and_usage_permission_gates_do_not_branch_on_classification` | **informational-only** (excluded from verification evidence count, #6521; edit gate wired in #6651) | branch on `classification` inside `owner_only_gate` or `usage::visible` |
//! | `classification_parser_does_not_inspect_invocation_scope_or_subscription_login` | #6470 #5 (structural) | read `invocation_scope` or `subscription_harness` inside `parse_stored_classification` |
//! | `backfill_lockdown_block_matches_across_bootstrap_role_files` | #6521 AC3 (static) | drift or drop the `agent-classification-backfill-lockdown` block in bootstrap role files |
//! | `guest_notice_constants_match_between_agent_and_messaging_crates` | #6521 AC4 (static) | diverge `GUEST_NON_OWNER_NOTICE_BODY` / `SUBSCRIPTION_NOTICE_SOURCE` between `momo-agent` and `momo-messaging` |
//! | `six_legacy_kinds_migrate_idempotently_with_zero_second_run_writes_and_stable_ids` (`#[ignore]`) | #6470 #1 · #3 | alter any member/connection/message/DM/work-item ID or make the second SQL backfill run update >0 rows |
//! | `sql_backfill_matches_rust_classifier_for_six_kinds_and_pending_with_idempotency_and_isolation` (`#[ignore]`) | #6470 #1 · #2 · #3 · #8 (H2 · M1) | diverge SQL backfill from `classify_legacy_agent_row`, update >0 rows on 2nd run, alter IDs/`invocation_scope`, touch another workspace, or silently allow NOBYPASSRLS workspace scan |
//! | `missing_or_mismatched_evidence_stays_pending_with_zero_new_owners_billing_or_approvals_and_same_read` (`#[ignore]`) | #6470 #2 · #3 | drop a pending branch in SQL backfill and classify rows with missing/mismatched evidence |
//! | `new_registrations_preserve_admin_gate_forbid_workspace_personal_and_classify_owner_only_paths` (`#[ignore]`) | #6470 #4 (H1 · M3) | open `POST /agents` to non-admins, accept `personal` with workspace scope on `POST /agents` or `POST /hosted-agent-connections`, or misclassify owner-only self registrations |
//! | `pending_agent_stays_pending_after_operator_subscription_conversion` (`#[ignore]`) | #6470 #2 (M2) | let `mark_personal_agent_in_tx` rewrite classification columns on a pending row |
//! | `changing_invocation_scope_or_subscription_login_keeps_classification_unchanged` (`#[ignore]`) | #6470 #5 | compute `classification` from `invocation_scope` or `subscription_harness` |
//! | `read_responses_add_classification_and_execution_place_without_leaking_owner_to_guests` (`#[ignore]`) | #6470 #7 · #6521 #5 | expose `executionPlace`/`authLocation` to a guest when owner is hidden, leak owner name/id, or drop owner info when owner IS on the guest's roster |
//! | `two_workspaces_isolation_migrating_workspace_a_changes_zero_rows_in_workspace_b` (`#[ignore]`) | #6470 #8 | drop `workspace_id` scoping or tenant RLS isolation in SQL backfill |
//! | `co_managing_owner_qualification_rejects_suspended_deleted_guest_and_agent_members` (`#[ignore]`) | #6521 AC1 | drop active / non-deleted / non-guest / human qualification check in `active_co_managing_owner_in_tx`, `load_agent_read_facts_in_tx`, `create_agent_identity_in_tx`, or the `agent_classification_people_guard` trigger |
//! | `pending_guard_refuses_widening_and_personal_billing_doors_with_zero_writes` (`#[ignore]`) | #6521 AC2 | remove `pending_guard_allows` from `set_hosted_dm_approval_in_tx`, `agent_runs::create`, `agent_mentions::delivery_gate`, or `read_owner_key_for_agent` |
//! | `pending_owner_only_agent_skips_welcome_with_zero_writes_until_classified` (`#[ignore]`) | #6521 AC2 | remove the `pending_guard_allows` check in `welcome_agent_is_deliverable` |
//! | `backfill_function_revokes_public_execute_and_preserves_migration_parity` (`#[ignore]`) | #6521 AC3 | grant `EXECUTE` on `backfill_workspace_agent_classifications(uuid)` to `PUBLIC` or BYPASSRLS roles |
//! | `guest_reads_non_owner_notice_without_owner_name_or_id_while_member_keeps_original` (`#[ignore]`) | #6521 AC4 | drop guest redaction in replies, history quote, search, pins, or guest-channel broadcast |

mod common;

use common::{login, serve_state_with_connect_info, start_server, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent::{
    active_co_managing_owner_in_tx, classify_legacy_agent_row, is_active_co_managing_owner_in_tx,
    load_agent_read_facts_in_tx, member_qualification_in_tx, resolve_welcome_target_in_tx,
    subscription_transition::{run_transition, Transition, Verdict},
    AgentAuthLocation, AgentClassification, AgentClassificationStatus, AgentExecutionPlace,
    AgentInvocationScope, LegacyAgentEvidence, LegacyClassificationDecision,
    CODE_CLASSIFICATION_PENDING, CODE_OWNER_ONLY_REQUIRES_PERSONAL_CLASSIFICATION,
    CODE_PERSONAL_CLASSIFICATION_REQUIRES_OWNER_ONLY, COHOSTED_HERMES_BASE_URL,
    EXECUTION_MODE_HOSTED_DIAL_IN, EXECUTION_MODE_MEMBER_HOST, GUEST_NON_OWNER_NOTICE_BODY,
    INVOCATION_SCOPE_OWNER_ONLY, INVOCATION_SCOPE_WORKSPACE, WELCOME_AUDIT_QUEUED,
    WELCOME_JOB_CREATED_FROM,
};
use momo_db::sqlx::{self, Row};
use momo_db::tenant::with_tenant_tx;
use momo_db::PgPool;
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, RateLimitConfig,
};
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_password, role_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Offline structural guards (no DB required)
// ---------------------------------------------------------------------------

/// Informational-only source check (excluded from security verification
/// evidence count per #6521): notes that call and usage-visibility helpers do
/// not yet branch on `classification`. (`require_profile_editor_in_tx` was
/// wired to `classification` in #6651 / ADR-0229 R03 · R04.)
#[test]
fn existing_call_edit_and_usage_permission_gates_do_not_branch_on_classification() {
    let subscription_src = include_str!("../../../crates/momo-agent/src/subscription.rs");
    let gate_start = subscription_src
        .find("pub fn owner_only_gate(")
        .expect("owner_only_gate present");
    let gate_end = subscription_src[gate_start..]
        .find("pub fn claude_subscription_blocked(")
        .expect("next fn present");
    let gate_body = &subscription_src[gate_start..gate_start + gate_end];
    assert!(
        !gate_body.contains("classification"),
        "owner_only_gate must not change call permission judgement in #6470"
    );

    let usage_src = include_str!("../src/routes/usage.rs");
    let vis_start = usage_src
        .find("fn visible(")
        .expect("usage::visible present");
    let vis_end = usage_src[vis_start..]
        .find("async fn load_visibility(")
        .expect("load_visibility present");
    let vis_body = &usage_src[vis_start..vis_start + vis_end];
    assert!(
        !vis_body.contains("classification"),
        "usage::visible must not change billing/visibility judgement in #6470"
    );
}

/// Acceptance #5: `parse_stored_classification` reads stored classification
/// columns only and never derives classification from `invocation_scope` or
/// subscription login presence.
#[test]
fn classification_parser_does_not_inspect_invocation_scope_or_subscription_login() {
    let src = include_str!("../../../crates/momo-agent/src/classification.rs");
    let start = src
        .find("pub fn parse_stored_classification(")
        .expect("parse_stored_classification present");
    let end = src[start..]
        .find("pub fn resolve_execution_place(")
        .expect("resolve_execution_place present");
    let body = &src[start..start + end];
    for forbidden in [
        "invocation_scope",
        "subscription_harness",
        "personal_agent",
        "uses_owner_key",
        "has_hosted_connection",
    ] {
        assert!(
            !body.contains(forbidden),
            "parse_stored_classification must not reference `{forbidden}`"
        );
    }
}

/// #6521 AC3 (static lockstep): both runtime role bootstrap SQL files carry the
/// identical `agent-classification-backfill-lockdown` block revoking `PUBLIC`
/// EXECUTE on `public.backfill_workspace_agent_classifications(uuid)`.
#[test]
fn backfill_lockdown_block_matches_across_bootstrap_role_files() {
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let extract = |relative: &str| {
        let text = std::fs::read_to_string(root.join(relative))
            .unwrap_or_else(|err| panic!("read {relative}: {err}"));
        let begin = "-- BEGIN agent-classification-backfill-lockdown";
        let end = "-- END agent-classification-backfill-lockdown";
        assert_eq!(text.matches(begin).count(), 1, "{relative}: one BEGIN");
        assert_eq!(text.matches(end).count(), 1, "{relative}: one END");
        let from = text.find(begin).unwrap();
        let to = text.find(end).unwrap() + end.len();
        text[from..to].to_string()
    };
    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "bootstrap_roles.sql and bootstrap_runtime_roles.sql lockdown blocks must be identical"
    );
    assert!(
        dev.contains("public.backfill_workspace_agent_classifications(uuid)"),
        "lockdown block must target the backfill function"
    );
    assert!(
        dev.contains("REVOKE ALL ON FUNCTION %s FROM PUBLIC"),
        "lockdown block must revoke PUBLIC EXECUTE"
    );
    assert!(
        dev.contains("has_function_privilege('public', f, 'EXECUTE')"),
        "lockdown block must self-verify PUBLIC has no EXECUTE"
    );
}

/// #6521 AC4 (static parity): `momo-agent` and `momo-messaging` agree on the
/// exact server notice source tag and guest-safe nameless copy strings.
#[test]
fn guest_notice_constants_match_between_agent_and_messaging_crates() {
    assert_eq!(
        momo_agent::SUBSCRIPTION_NOTICE_SOURCE,
        momo_messaging::SUBSCRIPTION_NOTICE_SOURCE
    );
    assert_eq!(
        momo_agent::GUEST_NON_OWNER_NOTICE_BODY,
        momo_messaging::GUEST_NON_OWNER_NOTICE_BODY
    );
    assert_eq!(
        momo_agent::GUEST_CONNECTOR_NON_OWNER_NOTICE_BODY,
        momo_messaging::GUEST_CONNECTOR_NON_OWNER_NOTICE_BODY
    );
}

// ---------------------------------------------------------------------------
// Isolated PostgreSQL 18 helpers
// ---------------------------------------------------------------------------

async fn seed_workspace(su: &PgPool, tag: &str) -> Uuid {
    let ws = Uuid::new_v4();
    let slug = format!("{tag}-{}", &ws.simple().to_string()[..8]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(&slug)
        .execute(su)
        .await
        .expect("seed workspace");
    ws
}

async fn seed_human(
    su: &PgPool,
    ws: Uuid,
    role: &str,
    display_name: &str,
    handle_prefix: &str,
) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let handle = format!("{handle_prefix}-{}", &id.simple().to_string()[..8]);
    let email = format!("{handle}@cls6470.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(display_name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, password_hash) \
         VALUES ($1, $2, $3, momo_password_hash($4))",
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
    .expect("seed workspace membership");
    (id, email)
}

async fn seed_channel(
    su: &PgPool,
    ws: Uuid,
    kind: &str,
    name: Option<&str>,
    dm_key: Option<&str>,
    created_by: Uuid,
) -> Uuid {
    let ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $6)",
    )
    .bind(ch)
    .bind(ws)
    .bind(kind)
    .bind(name)
    .bind(dm_key)
    .bind(created_by)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch)
        .bind(ws)
        .execute(su)
        .await
        .expect("seed channel_seq");
    ch
}

async fn join_channel(su: &PgPool, ws: Uuid, channel: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role)",
    )
    .bind(ws)
    .bind(channel)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("join channel");
}

async fn seed_message(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    seq: i64,
    author: Uuid,
    body: &str,
) -> Uuid {
    let msg = Uuid::new_v4();
    sqlx::query("UPDATE channel_seq SET last_seq = GREATEST(last_seq, $3) WHERE workspace_id = $1 AND channel_id = $2")
        .bind(ws)
        .bind(channel)
        .bind(seq)
        .execute(su)
        .await
        .expect("bump channel_seq");
    sqlx::query(
        "INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, body) \
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(msg)
    .bind(ws)
    .bind(channel)
    .bind(seq)
    .bind(1_700_000_000_000i64 + seq)
    .bind(author)
    .bind(body)
    .execute(su)
    .await
    .expect("seed message");
    msg
}

async fn seed_work_item(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    assignee: Uuid,
    doer_agent: Uuid,
    title: &str,
) -> (Uuid, i64) {
    let row = sqlx::query(
        "INSERT INTO work_item \
           (workspace_id, number, home_channel_id, title, assignee_member_id, \
            doer_member_id, requested_by_member_id, on_behalf_of_member_id, created_by_member_id) \
         VALUES ($1, 1, $2, $3, $4, $5, $4, $4, $4) \
         RETURNING id, number",
    )
    .bind(ws)
    .bind(channel)
    .bind(title)
    .bind(assignee)
    .bind(doer_agent)
    .fetch_one(su)
    .await
    .expect("seed work_item");
    (row.get("id"), row.get("number"))
}

#[allow(clippy::too_many_arguments)]
async fn seed_legacy_agent_row(
    su: &PgPool,
    ws: Uuid,
    handle: &str,
    model: &str,
    base_url: &str,
    owner: Option<Uuid>,
    invocation_scope: &str,
    subscription_harness: Option<&str>,
    personal_agent: bool,
    uses_owner_key: bool,
    config: Value,
) -> Uuid {
    let id = Uuid::new_v4();
    let full_handle = format!("{handle}-{}", &id.simple().to_string()[..6]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(&full_handle)
    .bind(&full_handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, owner_human_id, config, \
            invocation_scope, subscription_harness, personal_agent, uses_owner_key) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(id)
    .bind(ws)
    .bind(model)
    .bind(base_url)
    .bind(owner)
    .bind(config)
    .bind(invocation_scope)
    .bind(subscription_harness)
    .bind(personal_agent)
    .bind(uses_owner_key)
    .execute(su)
    .await
    .expect("seed legacy agent row (defaults to classification_status=pending)");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed agent workspace_membership");
    id
}

async fn seed_hosted_connection(su: &PgPool, ws: Uuid, agent_id: Uuid, created_by: Uuid) -> Uuid {
    let conn_id: Uuid = sqlx::query_scalar(
        "INSERT INTO hosted_agent_connection \
           (workspace_id, agent_member_id, pairing_challenge_hash, pairing_expires_at, created_by) \
         VALUES ($1, $2, digest($3, 'sha256'), now() + interval '10 minutes', $4) \
         RETURNING id",
    )
    .bind(ws)
    .bind(agent_id)
    .bind(format!("pair-{agent_id}"))
    .bind(created_by)
    .fetch_one(su)
    .await
    .expect("seed hosted connection");
    conn_id
}

async fn seed_personal_key(
    su: &PgPool,
    ws: Uuid,
    owner: Uuid,
    issued_by: Uuid,
    fp_seed: u8,
) -> Uuid {
    let fp = format!("{fp_seed:02x}").repeat(32);
    let key_id: Uuid = sqlx::query_scalar(
        "INSERT INTO personal_provider_link \
           (workspace_id, owner_member_id, format, base_url, bearer_ciphertext, key_fingerprint, issued_by) \
         VALUES ($1, $2, 'openai', 'https://api.openai.com/v1', $3, $4, $5) \
         RETURNING id",
    )
    .bind(ws)
    .bind(owner)
    .bind(vec![1u8, 2, 3, 4])
    .bind(&fp)
    .bind(issued_by)
    .fetch_one(su)
    .await
    .expect("seed personal_provider_link");
    key_id
}

async fn seed_audit(
    su: &PgPool,
    ws: Uuid,
    actor: Uuid,
    subject: Uuid,
    action: &str,
    detail: Value,
) {
    sqlx::query(
        "INSERT INTO audit_log (workspace_id, actor_member_id, subject_member_id, action, target_type, target_id, detail) \
         VALUES ($1, $2, $3, $4, 'agent', $3, $5)",
    )
    .bind(ws)
    .bind(actor)
    .bind(subject)
    .bind(action)
    .bind(detail)
    .execute(su)
    .await
    .expect("seed audit_log");
}

struct LegacySixFixture {
    ws: Uuid,
    admin: Uuid,
    member: Uuid,
    manager: Uuid,
    alias_agent: Uuid,
    assigned_key_agent: Uuid,
    owner_sub_agent: Uuid,
    owner_sub_conn: Uuid,
    team_reg_agent: Uuid,
    team_hosted_agent: Uuid,
    team_hosted_conn: Uuid,
    cohosted_agent: Uuid,
    public_channel: Uuid,
    dm_channel: Uuid,
    past_message: Uuid,
    work_item_id: Uuid,
    work_item_number: i64,
}

async fn seed_legacy_six_kinds(su: &PgPool, tag: &str, fp_seed: u8) -> LegacySixFixture {
    let ws = seed_workspace(su, tag).await;
    let (admin, _) = seed_human(su, ws, "owner", "관리자", "admin").await;
    let (member, _) = seed_human(su, ws, "member", "팀원", "member").await;
    let (manager, _) = seed_human(su, ws, "member", "담당자", "mgr").await;
    let public_channel = seed_channel(su, ws, "public", Some("general"), None, admin).await;
    join_channel(su, ws, public_channel, admin, "owner").await;
    join_channel(su, ws, public_channel, member, "member").await;
    join_channel(su, ws, public_channel, manager, "member").await;

    // 1. Personal alias
    let alias_agent = seed_legacy_agent_row(
        su,
        ws,
        "alias",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(member),
        "owner_only",
        Some("claude_code"),
        true,
        false,
        json!({"execution_mode": "member_host"}),
    )
    .await;
    seed_audit(
        su,
        ws,
        member,
        alias_agent,
        "personal_agent.enabled",
        json!({}),
    )
    .await;

    // 2. Assigned personal key (assigned owner == agent owner)
    let key_id = seed_personal_key(su, ws, member, admin, fp_seed).await;
    let assigned_key_agent = seed_legacy_agent_row(
        su,
        ws,
        "keyagent",
        "gpt-4o",
        "https://api.openai.com/v1",
        Some(member),
        "owner_only",
        None,
        false,
        true,
        json!({}),
    )
    .await;
    seed_audit(
        su,
        ws,
        admin,
        assigned_key_agent,
        "agent.created",
        json!({"brain": "owner_key", "personal_link_id": key_id.to_string()}),
    )
    .await;

    // 3. Owner-only subscription (self-registered)
    let owner_sub_agent = seed_legacy_agent_row(
        su,
        ws,
        "ownersub",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(admin),
        "owner_only",
        Some("codex"),
        false,
        false,
        json!({"execution_mode": "hosted_dial_in"}),
    )
    .await;
    let owner_sub_conn = seed_hosted_connection(su, ws, owner_sub_agent, admin).await;

    // 4. Legacy team registration with explicit managing human (`manager`)
    let team_reg_agent = seed_legacy_agent_row(
        su,
        ws,
        "teamreg",
        "gpt-4o",
        "https://provider.example/v1",
        Some(manager),
        "workspace",
        None,
        false,
        false,
        json!({}),
    )
    .await;
    seed_audit(su, ws, admin, team_reg_agent, "agent.created", json!({})).await;

    // 5. Admin-created team external hosted connection
    let team_hosted_agent = seed_legacy_agent_row(
        su,
        ws,
        "teamext",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(admin),
        "workspace",
        None,
        false,
        false,
        json!({"execution_mode": "hosted_dial_in"}),
    )
    .await;
    let team_hosted_conn = seed_hosted_connection(su, ws, team_hosted_agent, admin).await;

    // 6. Co-hosted team Hermes on the same server
    let cohosted_agent = seed_legacy_agent_row(
        su,
        ws,
        "cohermes",
        "hermes-agent",
        COHOSTED_HERMES_BASE_URL,
        Some(admin),
        "workspace",
        None,
        false,
        false,
        json!({}),
    )
    .await;
    sqlx::query(
        "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, pinned_by) \
         VALUES ($1, $2, 'operator_env', $3)",
    )
    .bind(cohosted_agent)
    .bind(ws)
    .bind(admin)
    .execute(su)
    .await
    .expect("seed operator_env pin");

    // Past message, DM channel, and work item tied to legacy agents
    join_channel(su, ws, public_channel, team_reg_agent, "member").await;
    let past_message = seed_message(su, ws, public_channel, 1, team_reg_agent, "옛 글").await;
    let dm_key = format!("dm:{member}:{alias_agent}");
    let dm_channel = seed_channel(su, ws, "dm", None, Some(&dm_key), member).await;
    join_channel(su, ws, dm_channel, member, "member").await;
    join_channel(su, ws, dm_channel, alias_agent, "member").await;
    let (work_item_id, work_item_number) =
        seed_work_item(su, ws, public_channel, manager, team_reg_agent, "기존 일감").await;

    LegacySixFixture {
        ws,
        admin,
        member,
        manager,
        alias_agent,
        assigned_key_agent,
        owner_sub_agent,
        owner_sub_conn,
        team_reg_agent,
        team_hosted_agent,
        team_hosted_conn,
        cohosted_agent,
        public_channel,
        dm_channel,
        past_message,
        work_item_id,
        work_item_number,
    }
}

type ClassificationRow = (
    Option<String>,
    String,
    Option<String>,
    Option<String>,
    Option<Uuid>,
);

async fn read_classification_row(su: &PgPool, ws: Uuid, agent_id: Uuid) -> ClassificationRow {
    sqlx::query_as(
        "SELECT classification, classification_status, classification_source, \
                classification_pending_reason, co_managing_owner_id \
           FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent_id)
    .fetch_one(su)
    .await
    .expect("read classification row")
}

async fn read_invocation_scope(su: &PgPool, ws: Uuid, agent_id: Uuid) -> String {
    sqlx::query_scalar(
        "SELECT invocation_scope FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent_id)
    .fetch_one(su)
    .await
    .expect("read invocation_scope")
}

/// Runs the production SQL backfill function (`public.backfill_workspace_agent_classifications`)
/// inside a normal `momo_app` (NOBYPASSRLS) tenant transaction (`SET LOCAL app.workspace_id`).
async fn run_sql_backfill(app: &PgPool, ws: Uuid) -> (i64, i64) {
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            let counts: (i64, i64) = sqlx::query_as(
                "SELECT newly_classified, pending_marked \
                   FROM public.backfill_workspace_agent_classifications($1)",
            )
            .bind(ws)
            .fetch_one(&mut *conn)
            .await?;
            Ok(counts)
        })
    })
    .await
    .expect("run public.backfill_workspace_agent_classifications")
}

fn expected_row_from_decision(decision: LegacyClassificationDecision) -> ClassificationRow {
    match decision {
        LegacyClassificationDecision::Classified {
            classification,
            source,
            co_managing_owner_id,
        } => (
            Some(classification.as_str().to_string()),
            "classified".to_string(),
            Some(source.as_str().to_string()),
            None,
            co_managing_owner_id,
        ),
        LegacyClassificationDecision::Pending { reason } => (
            None,
            "pending".to_string(),
            None,
            Some(reason.as_str().to_string()),
            None,
        ),
    }
}

fn base_legacy_evidence(ws: Uuid, member_id: Uuid) -> LegacyAgentEvidence {
    LegacyAgentEvidence {
        member_id,
        workspace_id: ws,
        invocation_scope: INVOCATION_SCOPE_WORKSPACE.to_string(),
        subscription_harness: None,
        personal_agent: false,
        uses_owner_key: false,
        subscription_retired: false,
        owner_human_id: None,
        owner_is_workspace_human: false,
        owner_is_active_non_guest_human: false,
        registered_by_member_id: None,
        registered_by_is_admin: false,
        execution_mode: String::new(),
        is_team_ai: false,
        base_url: "https://provider.example/v1".to_string(),
        has_operator_env_pin: false,
        has_team_link_pin: false,
        has_confirmed_card: false,
        has_matching_personal_key_for_owner: false,
        has_mismatched_recorded_personal_link: false,
        hosted_connection_count: 0,
        earliest_hosted_creator_is_admin: false,
        any_hosted_created_by_non_owner: false,
        any_hosted_confirmed_by_non_owner: false,
        has_self_personal_audit: false,
        has_proxy_registration_audit: false,
        has_admin_team_create_audit: false,
        has_non_admin_create_audit: false,
    }
}

// ---------------------------------------------------------------------------
// PG Conformance Tests (#6470)
// ---------------------------------------------------------------------------

/// Acceptance #1 · #3: migrating all six synthetic legacy kinds twice through
/// the production SQL backfill function leaves member/connection/message/DM/
/// work-item IDs and `invocation_scope` identical and updates 0 rows on the
/// second run. Explicit managing human on legacy team registration becomes
/// `co_managing_owner_id`.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6470)"]
async fn six_legacy_kinds_migrate_idempotently_with_zero_second_run_writes_and_stable_ids() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let f = seed_legacy_six_kinds(&su, "six6470", 0x11).await;

    // First run (production SQL backfill via momo_app NOBYPASSRLS tenant tx)
    let (newly_classified, pending_marked) = run_sql_backfill(&app, f.ws).await;
    assert_eq!((newly_classified, pending_marked), (6, 0));

    assert_eq!(
        read_classification_row(&su, f.ws, f.alias_agent).await,
        (
            Some("personal".into()),
            "classified".into(),
            Some("legacy_personal_alias".into()),
            None,
            None,
        )
    );
    assert_eq!(
        read_classification_row(&su, f.ws, f.assigned_key_agent).await,
        (
            Some("personal".into()),
            "classified".into(),
            Some("legacy_assigned_key".into()),
            None,
            None,
        )
    );
    assert_eq!(
        read_classification_row(&su, f.ws, f.owner_sub_agent).await,
        (
            Some("personal".into()),
            "classified".into(),
            Some("legacy_owner_subscription".into()),
            None,
            None,
        )
    );
    assert_eq!(
        read_classification_row(&su, f.ws, f.team_reg_agent).await,
        (
            Some("team".into()),
            "classified".into(),
            Some("legacy_team_registration".into()),
            None,
            Some(f.manager),
        )
    );
    assert_eq!(
        read_classification_row(&su, f.ws, f.team_hosted_agent).await,
        (
            Some("team".into()),
            "classified".into(),
            Some("legacy_team_hosted".into()),
            None,
            Some(f.admin),
        )
    );
    assert_eq!(
        read_classification_row(&su, f.ws, f.cohosted_agent).await,
        (
            Some("team".into()),
            "classified".into(),
            Some("legacy_cohosted_hermes".into()),
            None,
            Some(f.admin),
        )
    );

    // Second run must update 0 rows.
    let second = run_sql_backfill(&app, f.ws).await;
    assert_eq!(
        second,
        (0, 0),
        "second SQL backfill run must touch 0 rows: {second:?}"
    );

    // Member, connection, message, DM, and work-item IDs are all preserved verbatim.
    let member_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM member WHERE workspace_id = $1 AND id = ANY($2)")
            .bind(f.ws)
            .bind([
                f.alias_agent,
                f.assigned_key_agent,
                f.owner_sub_agent,
                f.team_reg_agent,
                f.team_hosted_agent,
                f.cohosted_agent,
            ])
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(member_count, 6);

    let conn_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM hosted_agent_connection WHERE workspace_id = $1 AND id = ANY($2)",
    )
    .bind(f.ws)
    .bind([f.owner_sub_conn, f.team_hosted_conn])
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(conn_count, 2);

    let msg_author: Uuid = sqlx::query_scalar(
        "SELECT author_member_id FROM message WHERE workspace_id = $1 AND id = $2",
    )
    .bind(f.ws)
    .bind(f.past_message)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(msg_author, f.team_reg_agent);

    let dm_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channel WHERE workspace_id = $1 AND id = $2)",
    )
    .bind(f.ws)
    .bind(f.dm_channel)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(dm_exists);

    let (wi_num, wi_doer): (i64, Option<Uuid>) = sqlx::query_as(
        "SELECT number, doer_member_id FROM work_item WHERE workspace_id = $1 AND id = $2",
    )
    .bind(f.ws)
    .bind(f.work_item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        (wi_num, wi_doer),
        (f.work_item_number, Some(f.team_reg_agent))
    );
    assert_eq!(f.public_channel, f.public_channel);
}

/// H2 · M1: executes the migration's production SQL backfill function
/// (`public.backfill_workspace_agent_classifications`) on all six legacy kinds
/// plus pending samples and verifies:
/// 1. Every row's SQL outcome matches `classify_legacy_agent_row` on all five
///    classification columns;
/// 2. The second execution updates 0 rows;
/// 3. Member IDs, hosted connection IDs, and `invocation_scope` are unchanged;
/// 4. A second workspace's rows receive 0 changes;
/// 5. A NOBYPASSRLS role (`momo_app`) cannot read the cross-workspace list
///    silently under `row_security = off` (M1) and cannot invoke the backfill
///    function for a workspace other than its `app.workspace_id`.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6470)"]
async fn sql_backfill_matches_rust_classifier_for_six_kinds_and_pending_with_idempotency_and_isolation(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;

    let f_a = seed_legacy_six_kinds(&su, "sql6470a", 0x61).await;
    let f_b = seed_legacy_six_kinds(&su, "sql6470b", 0x62).await;
    let (alice, _) = seed_human(&su, f_a.ws, "member", "앨리스", "alice").await;
    let (bob, _) = seed_human(&su, f_a.ws, "member", "밥", "bob").await;

    // Pending samples in workspace A (all valid under migration 117/123 CHECKs):
    // 1. Bare workspace row with no owner and no registration evidence -> MissingEvidence.
    let pending_orphan = seed_legacy_agent_row(
        &su,
        f_a.ws,
        "sqlorphan",
        "gpt-4o",
        "https://provider.example/v1",
        None,
        INVOCATION_SCOPE_WORKSPACE,
        None,
        false,
        false,
        json!({}),
    )
    .await;
    // 2. Owner-only subscription row with no connection and no self-audit -> MissingEvidence.
    let pending_bare_sub = seed_legacy_agent_row(
        &su,
        f_a.ws,
        "sqlbaresub",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(alice),
        INVOCATION_SCOPE_OWNER_ONLY,
        Some("codex"),
        false,
        false,
        json!({"execution_mode": EXECUTION_MODE_HOSTED_DIAL_IN}),
    )
    .await;
    // 3. Assigned-key row owned by alice when only bob holds a personal key -> OwnerMismatch.
    let _bob_key = seed_personal_key(&su, f_a.ws, bob, f_a.admin, 0x63).await;
    let pending_key_mismatch = seed_legacy_agent_row(
        &su,
        f_a.ws,
        "sqlbadkey",
        "gpt-4o",
        "https://api.openai.com/v1",
        Some(alice),
        INVOCATION_SCOPE_OWNER_ONLY,
        None,
        false,
        true,
        json!({}),
    )
    .await;
    // 4. Owner-only subscription whose connection was created by admin (not owner alice) -> ProxyRegistration.
    let pending_proxy_sub = seed_legacy_agent_row(
        &su,
        f_a.ws,
        "sqlproxysub",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(alice),
        INVOCATION_SCOPE_OWNER_ONLY,
        Some("codex"),
        false,
        false,
        json!({"execution_mode": EXECUTION_MODE_HOSTED_DIAL_IN}),
    )
    .await;
    let proxy_sub_conn = seed_hosted_connection(&su, f_a.ws, pending_proxy_sub, f_a.admin).await;
    // 5. Personal alias whose audit actor is admin instead of owner bob -> ProxyRegistration.
    let pending_proxy_alias = seed_legacy_agent_row(
        &su,
        f_a.ws,
        "sqlproxyalias",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(bob),
        INVOCATION_SCOPE_OWNER_ONLY,
        Some("claude_code"),
        true,
        false,
        json!({"execution_mode": EXECUTION_MODE_MEMBER_HOST}),
    )
    .await;
    seed_audit(
        &su,
        f_a.ws,
        f_a.admin,
        pending_proxy_alias,
        "personal_agent.enabled",
        json!({}),
    )
    .await;
    // 6. Workspace hosted connection created by plain member alice -> NonAdminTeamEvidence.
    let pending_non_admin_hosted = seed_legacy_agent_row(
        &su,
        f_a.ws,
        "sqlnonadmext",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(alice),
        INVOCATION_SCOPE_WORKSPACE,
        None,
        false,
        false,
        json!({"execution_mode": EXECUTION_MODE_HOSTED_DIAL_IN}),
    )
    .await;
    let non_admin_hosted_conn =
        seed_hosted_connection(&su, f_a.ws, pending_non_admin_hosted, alice).await;
    // 7. Workspace row with non-admin agent.created audit only -> NonAdminTeamEvidence.
    let pending_non_admin_create = seed_legacy_agent_row(
        &su,
        f_a.ws,
        "sqlnonadmcreate",
        "gpt-4o",
        "https://provider.example/v1",
        Some(alice),
        INVOCATION_SCOPE_WORKSPACE,
        None,
        false,
        false,
        json!({}),
    )
    .await;
    seed_audit(
        &su,
        f_a.ws,
        alice,
        pending_non_admin_create,
        "agent.created",
        json!({}),
    )
    .await;

    // Ground-truth LegacyAgentEvidence for every seeded row in workspace A.
    let mut e_alias = base_legacy_evidence(f_a.ws, f_a.alias_agent);
    e_alias.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
    e_alias.subscription_harness = Some("claude_code".into());
    e_alias.personal_agent = true;
    e_alias.execution_mode = EXECUTION_MODE_MEMBER_HOST.into();
    e_alias.base_url = "https://hosted-agent.invalid/disabled".into();
    e_alias.owner_human_id = Some(f_a.member);
    e_alias.owner_is_workspace_human = true;
    e_alias.has_self_personal_audit = true;

    let mut e_assigned = base_legacy_evidence(f_a.ws, f_a.assigned_key_agent);
    e_assigned.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
    e_assigned.uses_owner_key = true;
    e_assigned.base_url = "https://api.openai.com/v1".into();
    e_assigned.owner_human_id = Some(f_a.member);
    e_assigned.owner_is_workspace_human = true;
    e_assigned.has_matching_personal_key_for_owner = true;
    e_assigned.has_proxy_registration_audit = true;

    let mut e_owner_sub = base_legacy_evidence(f_a.ws, f_a.owner_sub_agent);
    e_owner_sub.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
    e_owner_sub.subscription_harness = Some("codex".into());
    e_owner_sub.execution_mode = EXECUTION_MODE_HOSTED_DIAL_IN.into();
    e_owner_sub.base_url = "https://hosted-agent.invalid/disabled".into();
    e_owner_sub.owner_human_id = Some(f_a.admin);
    e_owner_sub.owner_is_workspace_human = true;
    e_owner_sub.hosted_connection_count = 1;
    e_owner_sub.earliest_hosted_creator_is_admin = true;

    let mut e_team_reg = base_legacy_evidence(f_a.ws, f_a.team_reg_agent);
    e_team_reg.owner_human_id = Some(f_a.manager);
    e_team_reg.owner_is_workspace_human = true;
    e_team_reg.owner_is_active_non_guest_human = true;
    e_team_reg.has_admin_team_create_audit = true;

    let mut e_team_hosted = base_legacy_evidence(f_a.ws, f_a.team_hosted_agent);
    e_team_hosted.execution_mode = EXECUTION_MODE_HOSTED_DIAL_IN.into();
    e_team_hosted.base_url = "https://hosted-agent.invalid/disabled".into();
    e_team_hosted.owner_human_id = Some(f_a.admin);
    e_team_hosted.owner_is_workspace_human = true;
    e_team_hosted.owner_is_active_non_guest_human = true;
    e_team_hosted.hosted_connection_count = 1;
    e_team_hosted.earliest_hosted_creator_is_admin = true;

    let mut e_cohosted = base_legacy_evidence(f_a.ws, f_a.cohosted_agent);
    e_cohosted.base_url = COHOSTED_HERMES_BASE_URL.into();
    e_cohosted.has_operator_env_pin = true;
    e_cohosted.owner_human_id = Some(f_a.admin);
    e_cohosted.owner_is_workspace_human = true;
    e_cohosted.owner_is_active_non_guest_human = true;

    let e_pending_orphan = base_legacy_evidence(f_a.ws, pending_orphan);

    let mut e_pending_bare_sub = base_legacy_evidence(f_a.ws, pending_bare_sub);
    e_pending_bare_sub.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
    e_pending_bare_sub.subscription_harness = Some("codex".into());
    e_pending_bare_sub.execution_mode = EXECUTION_MODE_HOSTED_DIAL_IN.into();
    e_pending_bare_sub.owner_human_id = Some(alice);
    e_pending_bare_sub.owner_is_workspace_human = true;

    let mut e_pending_key_mismatch = base_legacy_evidence(f_a.ws, pending_key_mismatch);
    e_pending_key_mismatch.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
    e_pending_key_mismatch.uses_owner_key = true;
    e_pending_key_mismatch.owner_human_id = Some(alice);
    e_pending_key_mismatch.owner_is_workspace_human = true;

    let mut e_pending_proxy_sub = base_legacy_evidence(f_a.ws, pending_proxy_sub);
    e_pending_proxy_sub.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
    e_pending_proxy_sub.subscription_harness = Some("codex".into());
    e_pending_proxy_sub.execution_mode = EXECUTION_MODE_HOSTED_DIAL_IN.into();
    e_pending_proxy_sub.owner_human_id = Some(alice);
    e_pending_proxy_sub.owner_is_workspace_human = true;
    e_pending_proxy_sub.hosted_connection_count = 1;
    e_pending_proxy_sub.earliest_hosted_creator_is_admin = true;
    e_pending_proxy_sub.any_hosted_created_by_non_owner = true;

    let mut e_pending_proxy_alias = base_legacy_evidence(f_a.ws, pending_proxy_alias);
    e_pending_proxy_alias.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
    e_pending_proxy_alias.subscription_harness = Some("claude_code".into());
    e_pending_proxy_alias.personal_agent = true;
    e_pending_proxy_alias.execution_mode = EXECUTION_MODE_MEMBER_HOST.into();
    e_pending_proxy_alias.owner_human_id = Some(bob);
    e_pending_proxy_alias.owner_is_workspace_human = true;
    e_pending_proxy_alias.has_proxy_registration_audit = true;

    let mut e_pending_non_admin_hosted = base_legacy_evidence(f_a.ws, pending_non_admin_hosted);
    e_pending_non_admin_hosted.execution_mode = EXECUTION_MODE_HOSTED_DIAL_IN.into();
    e_pending_non_admin_hosted.owner_human_id = Some(alice);
    e_pending_non_admin_hosted.owner_is_workspace_human = true;
    e_pending_non_admin_hosted.hosted_connection_count = 1;
    e_pending_non_admin_hosted.earliest_hosted_creator_is_admin = false;

    let mut e_pending_non_admin_create = base_legacy_evidence(f_a.ws, pending_non_admin_create);
    e_pending_non_admin_create.owner_human_id = Some(alice);
    e_pending_non_admin_create.owner_is_workspace_human = true;
    e_pending_non_admin_create.has_non_admin_create_audit = true;

    let all_rows = [
        ("alias", e_alias),
        ("assigned_key", e_assigned),
        ("owner_sub", e_owner_sub),
        ("team_reg", e_team_reg),
        ("team_hosted", e_team_hosted),
        ("cohosted", e_cohosted),
        ("pending_orphan", e_pending_orphan),
        ("pending_bare_sub", e_pending_bare_sub),
        ("pending_key_mismatch", e_pending_key_mismatch),
        ("pending_proxy_sub", e_pending_proxy_sub),
        ("pending_proxy_alias", e_pending_proxy_alias),
        ("pending_non_admin_hosted", e_pending_non_admin_hosted),
        ("pending_non_admin_create", e_pending_non_admin_create),
    ];

    // Snapshot member IDs, connection IDs, invocation_scope in A, and all rows in B.
    let before_scopes_a: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT member_id, invocation_scope FROM agent WHERE workspace_id = $1 ORDER BY member_id",
    )
    .bind(f_a.ws)
    .fetch_all(&su)
    .await
    .unwrap();
    let before_conns_a: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT id, agent_member_id FROM hosted_agent_connection WHERE workspace_id = $1 ORDER BY id",
    )
    .bind(f_a.ws)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        before_conns_a.len(),
        4,
        "4 connections in workspace A ({}, {}, {proxy_sub_conn}, {non_admin_hosted_conn})",
        f_a.owner_sub_conn,
        f_a.team_hosted_conn
    );

    let snapshot_b = || async {
        sqlx::query_as::<
            _,
            (
                Uuid,
                Option<String>,
                String,
                Option<String>,
                Option<String>,
                Option<Uuid>,
            ),
        >(
            "SELECT member_id, classification, classification_status, classification_source, \
                    classification_pending_reason, co_managing_owner_id \
               FROM agent WHERE workspace_id = $1 ORDER BY member_id",
        )
        .bind(f_b.ws)
        .fetch_all(&su)
        .await
        .unwrap()
    };
    let b_before = snapshot_b().await;

    // 1. Run the production SQL backfill function on workspace A.
    let first = run_sql_backfill(&app, f_a.ws).await;
    assert_eq!(first, (6, 7), "6 classified + 7 pending marked: {first:?}");

    // 2. Every row's SQL outcome must match `classify_legacy_agent_row`.
    for (label, evidence) in &all_rows {
        let expected = expected_row_from_decision(classify_legacy_agent_row(evidence));
        let actual = read_classification_row(&su, f_a.ws, evidence.member_id).await;
        assert_eq!(
            actual, expected,
            "SQL backfill diverged from classify_legacy_agent_row for `{label}`"
        );
    }

    // 3. Second execution updates 0 rows.
    let second = run_sql_backfill(&app, f_a.ws).await;
    assert_eq!(
        second,
        (0, 0),
        "second SQL backfill run must update 0 rows: {second:?}"
    );

    // 4. Member IDs, connection IDs, and invocation_scope are unchanged.
    let after_scopes_a: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT member_id, invocation_scope FROM agent WHERE workspace_id = $1 ORDER BY member_id",
    )
    .bind(f_a.ws)
    .fetch_all(&su)
    .await
    .unwrap();
    let after_conns_a: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT id, agent_member_id FROM hosted_agent_connection WHERE workspace_id = $1 ORDER BY id",
    )
    .bind(f_a.ws)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(before_scopes_a, after_scopes_a);
    assert_eq!(before_conns_a, after_conns_a);

    // 5. Workspace B rows changed = 0.
    let b_after = snapshot_b().await;
    assert_eq!(b_before, b_after);

    // 6. M1: a NOBYPASSRLS role (`momo_app`) fails loudly (SQLSTATE 42501) on
    //    the 186-pattern workspace list read with `row_security = off`, and the
    //    SQL backfill function refuses a workspace ID other than `app.workspace_id`.
    let rls_scan_err = with_tenant_tx(&app, f_a.ws, |conn| {
        Box::pin(async move {
            sqlx::query("SELECT pg_catalog.set_config('row_security', 'off', true)")
                .execute(&mut *conn)
                .await?;
            let _ids: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM public.workspace")
                .fetch_all(&mut *conn)
                .await?;
            Ok(())
        })
    })
    .await
    .expect_err("NOBYPASSRLS role must fail loudly on row_security=off workspace scan");
    assert!(
        format!("{rls_scan_err:?}").contains("42501"),
        "expected SQLSTATE 42501 for NOBYPASSRLS row_security=off scan: {rls_scan_err:?}"
    );

    let cross_ws_err = with_tenant_tx(&app, f_a.ws, move |conn| {
        Box::pin(async move {
            let _res: (i64, i64) = sqlx::query_as(
                "SELECT newly_classified, pending_marked \
                   FROM public.backfill_workspace_agent_classifications($1)",
            )
            .bind(f_b.ws)
            .fetch_one(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect_err("backfill function must refuse mismatched app.workspace_id");
    assert!(
        format!("{cross_ws_err:?}").contains("42501"),
        "expected SQLSTATE 42501 for mismatched workspace id: {cross_ws_err:?}"
    );
}

/// Acceptance #2 · #3: rows with missing or inconsistent evidence stay pending;
/// unknown-owner rows classified as personal = 0; new owners/personal billing/
/// migration approvals = 0; existing read projection before vs after is identical.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6470)"]
async fn missing_or_mismatched_evidence_stays_pending_with_zero_new_owners_billing_or_approvals_and_same_read(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "pend6470").await;
    let (admin, admin_email) = seed_human(&su, ws, "owner", "관리자", "admin").await;
    let (alice, _) = seed_human(&su, ws, "member", "앨리스", "alice").await;
    let (bob, _) = seed_human(&su, ws, "member", "밥", "bob").await;

    // 1. Unknown-owner workspace row with no registration evidence.
    let unknown_owner_row = seed_legacy_agent_row(
        &su,
        ws,
        "orphan",
        "gpt-4o",
        "https://provider.example/v1",
        None,
        "workspace",
        None,
        false,
        false,
        json!({}),
    )
    .await;

    // 2. Assigned-key row whose owner (alice) differs from personal_provider_link owner (bob).
    let _bob_key = seed_personal_key(&su, ws, bob, admin, 0x22).await;
    let mismatched_key_row = seed_legacy_agent_row(
        &su,
        ws,
        "badkey",
        "gpt-4o",
        "https://api.openai.com/v1",
        Some(alice),
        "owner_only",
        None,
        false,
        true,
        json!({}),
    )
    .await;

    // 3. Proxy-registered owner-only subscription (connection created by admin, owner is alice).
    let proxy_sub_row = seed_legacy_agent_row(
        &su,
        ws,
        "proxysub",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(alice),
        "owner_only",
        Some("codex"),
        false,
        false,
        json!({"execution_mode": "hosted_dial_in"}),
    )
    .await;
    let _proxy_conn = seed_hosted_connection(&su, ws, proxy_sub_row, admin).await;

    // 4. Non-admin external hosted connection (created by plain member alice).
    let non_admin_hosted_row = seed_legacy_agent_row(
        &su,
        ws,
        "nonadm",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(alice),
        "workspace",
        None,
        false,
        false,
        json!({"execution_mode": "hosted_dial_in"}),
    )
    .await;
    let _non_admin_conn = seed_hosted_connection(&su, ws, non_admin_hosted_row, alice).await;

    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let roster_url = format!("{base}/v1/workspaces/{ws}/roster?kind=agent");

    let before_roster: Value = http
        .get(&roster_url)
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let usage_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM usage_ledger WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    let approvals_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();

    // Run production SQL backfill twice.
    let first = run_sql_backfill(&app, ws).await;
    assert_eq!(first, (0, 4), "{first:?}");

    let second = run_sql_backfill(&app, ws).await;
    assert_eq!(second, (0, 0), "{second:?}");

    // Zero unknown-owner rows classified personal.
    let unknown_personal: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent WHERE workspace_id = $1 AND owner_human_id IS NULL AND classification = 'personal'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(unknown_personal, 0);

    // Every pending row keeps classification=NULL, status=pending, co_managing_owner_id=NULL.
    for (agent_id, expected_reason) in [
        (unknown_owner_row, "missing_evidence"),
        (mismatched_key_row, "owner_mismatch"),
        (proxy_sub_row, "proxy_registration"),
        (non_admin_hosted_row, "non_admin_team_evidence"),
    ] {
        assert_eq!(
            read_classification_row(&su, ws, agent_id).await,
            (
                None,
                "pending".into(),
                None,
                Some(expected_reason.into()),
                None,
            ),
            "row {agent_id} must stay pending ({expected_reason})"
        );
    }

    // Zero new owners assigned, zero personal billing rows, zero migration approvals.
    let orphan_owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT owner_human_id FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(unknown_owner_row)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(orphan_owner, None);
    let usage_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM usage_ledger WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    let approvals_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(usage_after, usage_before);
    assert_eq!(approvals_after, approvals_before);

    // Roster read result for pending rows is identical before and after migration.
    let after_roster: Value = http
        .get(&roster_url)
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(before_roster, after_roster);
}

/// Acceptance #4 · H1 · M3:
/// - Existing owner-only self registration paths (personal alias, subscription
///   register, personal key, owner_only hosted connection) record `personal` +
///   `owner_only` for a workspace admin registering for self;
/// - `POST /v1/workspaces/{ws}/agents` keeps its pre-#6470 workspace-admin gate
///   (non-admin member or guest always gets 403 `"workspace admin required"` + 0
///   rows for any classification), refuses admin `personal` with 400 closed code
///   + 0 rows, and accepts admin `team` or omitted as 201 `team`;
/// - `POST /v1/workspaces/{ws}/hosted-agent-connections` accepts `personal` only
///   with `owner_only` scope and refuses both `workspace`+`personal` and
///   `owner_only`+`team` with 400 closed codes + 0 rows;
/// - Zero new routes can create `classification = 'personal'` with workspace
///   invocation scope.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6470)"]
async fn new_registrations_preserve_admin_gate_forbid_workspace_personal_and_classify_owner_only_paths(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "reg6470").await;
    let (admin, admin_email) = seed_human(&su, ws, "owner", "관리자", "admin").await;
    let (member, member_email) = seed_human(&su, ws, "member", "팀원", "member").await;
    let (_guest, guest_email) = seed_human(&su, ws, "guest", "게스트", "guest").await;

    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let member_jwt = login(&http, &base, ws, &member_email).await;
    let guest_jwt = login(&http, &base, ws, &guest_email).await;
    let agents_url = format!("{base}/v1/workspaces/{ws}/agents");
    let hosted_url = format!("{base}/v1/workspaces/{ws}/hosted-agent-connections");

    let count_agents = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM agent WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap()
    };

    // 1. Acceptance #4 — workspace admin registers for self through each existing
    //    owner-only path -> `personal` + `owner_only`:
    // (a) Personal alias (`POST /personal-agents`).
    let alias_resp = http
        .post(format!("{base}/v1/workspaces/{ws}/personal-agents"))
        .bearer_auth(&admin_jwt)
        .json(&json!({"harness": "claude_code", "alias": "admin-alias"}))
        .send()
        .await
        .unwrap();
    assert_eq!(alias_resp.status().as_u16(), 201);
    let alias_body: Value = alias_resp.json().await.unwrap();
    let alias_id = Uuid::parse_str(alias_body["agent"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        read_classification_row(&su, ws, alias_id).await,
        (
            Some("personal".into()),
            "classified".into(),
            Some("self_registration".into()),
            None,
            None,
        )
    );
    assert_eq!(read_invocation_scope(&su, ws, alias_id).await, "owner_only");

    // (b) Subscription register (`POST /subscription-agents/register`).
    let sub_resp = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/subscription-agents/register"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "harness": "codex",
            "deviceId": "dev-admin-6470",
            "deviceLabel": "mac",
            "displayName": "관리자 구독",
            "handle": "admin-sub"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(sub_resp.status().as_u16(), 201);
    let sub_body: Value = sub_resp.json().await.unwrap();
    let sub_id = Uuid::parse_str(sub_body["agent"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        read_classification_row(&su, ws, sub_id).await,
        (
            Some("personal".into()),
            "classified".into(),
            Some("self_registration".into()),
            None,
            None,
        )
    );
    assert_eq!(read_invocation_scope(&su, ws, sub_id).await, "owner_only");

    // (c) Personal API key (`POST /personal-keys/{key}/agent`).
    let admin_key = seed_personal_key(&su, ws, admin, admin, 0x64).await;
    let key_resp = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/personal-keys/{admin_key}/agent"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "displayName": "관리자 개인 키",
            "handle": "admin-key-bot",
            "model": "gpt-4o"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(key_resp.status().as_u16(), 201);
    let key_body: Value = key_resp.json().await.unwrap();
    let key_agent_id = Uuid::parse_str(key_body["agent"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        read_classification_row(&su, ws, key_agent_id).await,
        (
            Some("personal".into()),
            "classified".into(),
            Some("self_registration".into()),
            None,
            None,
        )
    );
    assert_eq!(
        read_invocation_scope(&su, ws, key_agent_id).await,
        "owner_only"
    );

    // (d) Owner-only hosted connection (`POST /hosted-agent-connections` with `owner_only` + `personal`).
    let hosted_personal_resp = http
        .post(&hosted_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "displayName": "관리자 구독 연결",
            "handle": "admin-hosted-personal",
            "invocationScope": "owner_only",
            "subscriptionHarness": "codex",
            "classification": "personal"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(hosted_personal_resp.status().as_u16(), 201);
    let hosted_personal_body: Value = hosted_personal_resp.json().await.unwrap();
    let hosted_personal_id = Uuid::parse_str(
        hosted_personal_body["connection"]["agentMemberId"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        read_classification_row(&su, ws, hosted_personal_id).await,
        (
            Some("personal".into()),
            "classified".into(),
            Some("self_registration".into()),
            None,
            None,
        )
    );
    assert_eq!(
        read_invocation_scope(&su, ws, hosted_personal_id).await,
        "owner_only"
    );

    // 2. Workspace admin team registrations (`POST /agents` explicit `team` & omitted default).
    let team_explicit_resp = http
        .post(&agents_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "displayName": "팀 에이전트",
            "handle": "team-bot",
            "model": "gpt-4o",
            "baseUrl": "https://api.example/v1",
            "classification": "team",
            "ownerHumanId": member
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(team_explicit_resp.status().as_u16(), 201);
    let body: Value = team_explicit_resp.json().await.unwrap();
    let team_id = Uuid::parse_str(body["agent"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        read_classification_row(&su, ws, team_id).await,
        (
            Some("team".into()),
            "classified".into(),
            Some("team_registration".into()),
            None,
            Some(member),
        )
    );

    let team_default_resp = http
        .post(&agents_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "displayName": "기본 팀 에이전트",
            "handle": "team-default-bot",
            "model": "gpt-4o",
            "baseUrl": "https://api.example/v1"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(team_default_resp.status().as_u16(), 201);
    let body: Value = team_default_resp.json().await.unwrap();
    let team_default_id = Uuid::parse_str(body["agent"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        read_classification_row(&su, ws, team_default_id).await,
        (
            Some("team".into()),
            "classified".into(),
            Some("team_registration".into()),
            None,
            Some(admin),
        )
    );

    let before_refusals = count_agents().await;
    assert_eq!(before_refusals, 6);

    // 3. H1: plain member calling `POST /agents` (any classification: personal / team / omitted)
    //    gets the exact pre-#6470 403 `"workspace admin required"` + 0 rows.
    for (handle, class_field) in [
        ("member-personal", Some("personal")),
        ("member-team", Some("team")),
        ("member-default", None),
    ] {
        let mut payload = json!({
            "displayName": "팀원 요청",
            "handle": handle,
            "model": "gpt-4o",
            "baseUrl": "https://api.example/v1"
        });
        if let Some(c) = class_field {
            payload["classification"] = json!(c);
        }
        let resp = http
            .post(&agents_url)
            .bearer_auth(&member_jwt)
            .json(&payload)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 403, "{handle}");
        let err_body: Value = resp.json().await.unwrap();
        assert_eq!(
            err_body["error"]["message"], "workspace admin required",
            "{handle}: {err_body}"
        );
    }

    // 4. Guest personal registration refused with 403 + 0 rows across routes.
    let guest_agent_resp = http
        .post(&agents_url)
        .bearer_auth(&guest_jwt)
        .json(&json!({
            "displayName": "게스트 요청",
            "handle": "guest-personal",
            "model": "gpt-4o",
            "baseUrl": "https://api.example/v1",
            "classification": "personal"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(guest_agent_resp.status().as_u16(), 403);

    let guest_alias_resp = http
        .post(format!("{base}/v1/workspaces/{ws}/personal-agents"))
        .bearer_auth(&guest_jwt)
        .json(&json!({"harness": "claude_code", "alias": "guest-alias"}))
        .send()
        .await
        .unwrap();
    assert_eq!(guest_alias_resp.status().as_u16(), 403);

    // 5. H1 + M3: admin sending `classification: personal` to `POST /agents`
    //    (for self or proxy) gets 400 with closed code + 0 rows.
    for (handle, target_owner) in [
        ("admin-server-personal", None),
        ("proxy-server-personal", Some(member)),
    ] {
        let mut payload = json!({
            "displayName": "서버 개인 거절",
            "handle": handle,
            "model": "gpt-4o",
            "baseUrl": "https://api.example/v1",
            "classification": "personal"
        });
        if let Some(owner) = target_owner {
            payload["ownerHumanId"] = json!(owner);
        }
        let resp = http
            .post(&agents_url)
            .bearer_auth(&admin_jwt)
            .json(&payload)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 400, "{handle}");
        let err_body: Value = resp.json().await.unwrap();
        assert_eq!(
            err_body["error"]["code"], CODE_PERSONAL_CLASSIFICATION_REQUIRES_OWNER_ONLY,
            "{handle}: {err_body}"
        );
    }

    // 6. M3: `POST /hosted-agent-connections` refuses `workspace` + `personal`
    //    and `owner_only` + `team` with closed 400 codes + 0 rows.
    let hosted_ws_personal = http
        .post(&hosted_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "displayName": "공간 개인 거절",
            "handle": "hosted-ws-personal",
            "invocationScope": "workspace",
            "classification": "personal"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(hosted_ws_personal.status().as_u16(), 400);
    let err_body: Value = hosted_ws_personal.json().await.unwrap();
    assert_eq!(
        err_body["error"]["code"],
        CODE_PERSONAL_CLASSIFICATION_REQUIRES_OWNER_ONLY
    );

    let hosted_owner_team = http
        .post(&hosted_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "displayName": "주인전용 팀 거절",
            "handle": "hosted-owner-team",
            "invocationScope": "owner_only",
            "subscriptionHarness": "codex",
            "classification": "team"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(hosted_owner_team.status().as_u16(), 400);
    let err_body: Value = hosted_owner_team.json().await.unwrap();
    assert_eq!(
        err_body["error"]["code"],
        CODE_OWNER_ONLY_REQUIRES_PERSONAL_CLASSIFICATION
    );

    assert_eq!(
        count_agents().await,
        before_refusals,
        "every refused registration must write 0 rows"
    );

    // Zero new registrations can create `personal` with non-`owner_only` scope.
    let mismatched_personal: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent \
          WHERE workspace_id = $1 \
            AND classification = 'personal' \
            AND invocation_scope <> 'owner_only'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(mismatched_personal, 0);
}

/// M2: converting a pending legacy subscription agent through the operator
/// transition tool (`Transition::Convert` -> `mark_personal_agent_in_tx`) keeps
/// its classification columns untouched (`pending`, `classification = NULL`,
/// original `classification_pending_reason`, `classification_source = NULL`,
/// `classified_at = NULL`), while an already-classified row keeps its recorded
/// classification provenance.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6470)"]
async fn pending_agent_stays_pending_after_operator_subscription_conversion() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "conv6470").await;
    let (admin, _) = seed_human(&su, ws, "owner", "관리자", "admin").await;
    let (alice, _) = seed_human(&su, ws, "member", "앨리스", "alice").await;

    // 1. Proxy-registered owner_only subscription agent -> stays `pending` (`proxy_registration`).
    let pending_sub = seed_legacy_agent_row(
        &su,
        ws,
        "pendconv",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(alice),
        INVOCATION_SCOPE_OWNER_ONLY,
        Some("codex"),
        false,
        false,
        json!({"execution_mode": EXECUTION_MODE_HOSTED_DIAL_IN}),
    )
    .await;
    let _proxy_conn = seed_hosted_connection(&su, ws, pending_sub, admin).await;

    // 2. Self-registered owner_only subscription agent (different harness) -> `classified` (`personal`).
    let classified_sub = seed_legacy_agent_row(
        &su,
        ws,
        "clsconv",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(alice),
        INVOCATION_SCOPE_OWNER_ONLY,
        Some("claude_code"),
        false,
        false,
        json!({"execution_mode": EXECUTION_MODE_HOSTED_DIAL_IN}),
    )
    .await;
    let _self_conn = seed_hosted_connection(&su, ws, classified_sub, alice).await;

    // Run SQL backfill first.
    assert_eq!(run_sql_backfill(&app, ws).await, (1, 1));
    assert_eq!(
        read_classification_row(&su, ws, pending_sub).await,
        (
            None,
            "pending".into(),
            None,
            Some("proxy_registration".into()),
            None,
        )
    );
    assert_eq!(
        read_classification_row(&su, ws, classified_sub).await,
        (
            Some("personal".into()),
            "classified".into(),
            Some("legacy_owner_subscription".into()),
            None,
            None,
        )
    );

    let pending_handle: String =
        sqlx::query_scalar("SELECT handle FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(pending_sub)
            .fetch_one(&su)
            .await
            .unwrap();
    let classified_handle: String =
        sqlx::query_scalar("SELECT handle FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(classified_sub)
            .fetch_one(&su)
            .await
            .unwrap();

    // Operator transition tool converts the pending row (`personal_agent = true`).
    let pending_report = run_transition(
        &app,
        ws,
        Transition::Convert,
        &pending_handle,
        true,
        "operator convert check",
        "op-host",
    )
    .await
    .expect("run_transition pending")
    .expect("pending agent found");
    assert_eq!(pending_report.verdict, Verdict::Proceed);
    assert!(pending_report.changes.marked);

    // Pending row MUST NOT be promoted to classified `self_registration`.
    assert_eq!(
        read_classification_row(&su, ws, pending_sub).await,
        (
            None,
            "pending".into(),
            None,
            Some("proxy_registration".into()),
            None,
        )
    );
    let (personal_flag, reg_by, has_classified_at): (bool, Option<Uuid>, bool) = sqlx::query_as(
        "SELECT personal_agent, registered_by_member_id, (classified_at IS NOT NULL) \
           FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(pending_sub)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(personal_flag);
    assert_eq!(reg_by, None);
    assert!(!has_classified_at);

    // Positive control: already-classified row keeps its recorded classification.
    let classified_report = run_transition(
        &app,
        ws,
        Transition::Convert,
        &classified_handle,
        true,
        "operator convert classified",
        "op-host",
    )
    .await
    .expect("run_transition classified")
    .expect("classified agent found");
    assert_eq!(classified_report.verdict, Verdict::Proceed);
    assert!(classified_report.changes.marked);
    assert_eq!(
        read_classification_row(&su, ws, classified_sub).await,
        (
            Some("personal".into()),
            "classified".into(),
            Some("legacy_owner_subscription".into()),
            None,
            None,
        )
    );
}

/// Acceptance #5: changing `invocation_scope` in either direction leaves the
/// read classification completely unchanged.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6470)"]
async fn changing_invocation_scope_or_subscription_login_keeps_classification_unchanged() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "axis6470").await;
    let (owner, _) = seed_human(&su, ws, "owner", "주인", "owner").await;

    // A classified personal agent with workspace scope vs owner_only scope.
    let personal_ws_scope = seed_legacy_agent_row(
        &su,
        ws,
        "pws",
        "gpt-4o",
        "https://provider.example/v1",
        Some(owner),
        "workspace",
        None,
        false,
        false,
        json!({}),
    )
    .await;
    sqlx::query(
        "UPDATE agent \
            SET classification = 'personal', classification_status = 'classified', \
                classification_source = 'self_registration', classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(personal_ws_scope)
    .execute(&su)
    .await
    .unwrap();

    // A classified team agent flipped from workspace to owner_only (with harness).
    let team_owner_scope = seed_legacy_agent_row(
        &su,
        ws,
        "tow",
        "gpt-4o",
        "https://provider.example/v1",
        Some(owner),
        "workspace",
        None,
        false,
        false,
        json!({}),
    )
    .await;
    sqlx::query(
        "UPDATE agent \
            SET classification = 'team', classification_status = 'classified', \
                classification_source = 'team_registration', classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(team_owner_scope)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE agent \
            SET invocation_scope = 'owner_only', subscription_harness = 'codex' \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(team_owner_scope)
    .execute(&su)
    .await
    .unwrap();

    let facts = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            load_agent_read_facts_in_tx(conn, ws, &[personal_ws_scope, team_owner_scope]).await
        })
    })
    .await
    .expect("load_agent_read_facts_in_tx");

    let p = facts
        .iter()
        .find(|f| f.agent_member_id == personal_ws_scope)
        .unwrap();
    assert_eq!(p.axes.classification, Some(AgentClassification::Personal));
    assert_eq!(
        p.axes.classification_status,
        AgentClassificationStatus::Classified
    );
    assert_eq!(p.axes.invocation_scope, AgentInvocationScope::Workspace);

    let t = facts
        .iter()
        .find(|f| f.agent_member_id == team_owner_scope)
        .unwrap();
    assert_eq!(t.axes.classification, Some(AgentClassification::Team));
    assert_eq!(
        t.axes.classification_status,
        AgentClassificationStatus::Classified
    );
    assert_eq!(t.axes.invocation_scope, AgentInvocationScope::OwnerOnly);
}

/// Acceptance #7 · M5 · L1: additive `classification`, `classificationStatus`,
/// `executionPlace`, and `authLocation` appear on roster reads for non-guest
/// viewers; for a guest viewer when the owner is not on the guest's roster,
/// `owner`, `personalAgent`, `hostOnline`, `executionPlace`, and `authLocation`
/// are all omitted and 0 owner names or UUIDs appear in any field.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6470)"]
async fn read_responses_add_classification_and_execution_place_without_leaking_owner_to_guests() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let f = seed_legacy_six_kinds(&su, "read6470", 0x33).await;
    let (guest, guest_email) = seed_human(&su, f.ws, "guest", "손님", "guest").await;
    let admin_email: String =
        sqlx::query_scalar("SELECT email FROM human WHERE workspace_id = $1 AND member_id = $2")
            .bind(f.ws)
            .bind(f.admin)
            .fetch_one(&su)
            .await
            .unwrap();
    let guest_room = seed_channel(&su, f.ws, "public", Some("guest-only"), None, f.admin).await;
    join_channel(&su, f.ws, guest_room, guest, "member").await;
    join_channel(&su, f.ws, guest_room, f.alias_agent, "member").await;
    join_channel(&su, f.ws, guest_room, f.assigned_key_agent, "member").await;
    join_channel(&su, f.ws, guest_room, f.cohosted_agent, "member").await;

    assert_eq!(run_sql_backfill(&app, f.ws).await, (6, 0));

    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let guest_jwt = login(&http, &base, f.ws, &guest_email).await;
    let admin_jwt = login(&http, &base, f.ws, &admin_email).await;
    let roster_url = format!("{base}/v1/workspaces/{}/roster", f.ws);

    let guest_roster: Value = http
        .get(&roster_url)
        .bearer_auth(&guest_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let guest_members = guest_roster["members"].as_array().unwrap();
    assert!(!guest_roster
        .to_string()
        .contains(&f.alias_agent.to_string()));
    let key_row = guest_members
        .iter()
        .find(|m| m["id"] == json!(f.assigned_key_agent.to_string()))
        .expect("key agent visible in shared room");
    assert_eq!(key_row["classification"], "personal");
    assert_eq!(key_row["classificationStatus"], "classified");
    assert!(key_row.get("owner").is_none(), "{key_row}");
    assert!(key_row.get("ownerHumanId").is_none(), "{key_row}");
    assert!(key_row.get("personalAgent").is_none(), "{key_row}");
    assert!(key_row.get("hostOnline").is_none(), "{key_row}");
    assert!(
        key_row.get("executionPlace").is_none(),
        "guest must not receive executionPlace when owner is hidden: {key_row}"
    );
    assert!(
        key_row.get("authLocation").is_none(),
        "guest must not receive authLocation when owner is hidden: {key_row}"
    );
    let key_text = key_row.to_string();
    assert!(!key_text.contains("팀원"), "{key_text}");
    assert!(!key_text.contains(&f.member.to_string()), "{key_text}");

    let guest_hermes = guest_members
        .iter()
        .find(|m| m["id"] == json!(f.cohosted_agent.to_string()))
        .expect("cohosted hermes visible in shared room");
    assert_eq!(guest_hermes["classification"], "team");
    assert_eq!(guest_hermes["classificationStatus"], "classified");
    assert!(
        guest_hermes.get("executionPlace").is_none(),
        "{guest_hermes}"
    );
    assert!(guest_hermes.get("authLocation").is_none(), "{guest_hermes}");

    // Non-guest viewer receives all four additive fields including executionPlace/authLocation.
    let admin_roster: Value = http
        .get(&roster_url)
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let admin_members = admin_roster["members"].as_array().unwrap();
    assert!(!admin_roster
        .to_string()
        .contains(&f.alias_agent.to_string()));
    let admin_key = admin_members
        .iter()
        .find(|m| m["id"] == json!(f.assigned_key_agent.to_string()))
        .expect("key agent visible to admin");
    assert_eq!(admin_key["executionPlace"], "shared_runner");
    assert_eq!(admin_key["authLocation"], "server_vault");

    let admin_hermes = admin_members
        .iter()
        .find(|m| m["id"] == json!(f.cohosted_agent.to_string()))
        .expect("cohosted hermes visible to admin");
    assert_eq!(admin_hermes["classification"], "team");
    assert_eq!(admin_hermes["classificationStatus"], "classified");
    assert_eq!(admin_hermes["executionPlace"], "same_server");
    assert_eq!(admin_hermes["authLocation"], "hermes");
    assert_eq!(
        (
            AgentExecutionPlace::SameServer.as_str(),
            AgentAuthLocation::Hermes.as_str()
        ),
        ("same_server", "hermes")
    );

    // #6521 Scope #5 positive control: once the personal agent's owner shares
    // a channel with the guest (so the owner is on the guest's roster), owner
    // info and executionPlace/authLocation remain on the guest's roster while
    // hostOnline stays omitted.
    join_channel(&su, f.ws, guest_room, f.member, "member").await;
    let guest_roster_shared: Value = http
        .get(&roster_url)
        .bearer_auth(&guest_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!guest_roster_shared
        .to_string()
        .contains(&f.alias_agent.to_string()));
    let shared_key = guest_roster_shared["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == json!(f.assigned_key_agent.to_string()))
        .expect("key agent still visible in shared room");
    assert_eq!(
        shared_key["owner"]["id"],
        json!(f.member.to_string()),
        "positive control: owner id stays when owner is on guest's roster: {shared_key}"
    );
    assert_eq!(
        shared_key["owner"]["displayName"],
        json!("팀원"),
        "positive control: owner displayName stays when owner is on guest's roster: {shared_key}"
    );
    assert_eq!(
        shared_key["ownerHumanId"],
        json!(f.member.to_string()),
        "positive control: ownerHumanId stays when owner is on guest's roster: {shared_key}"
    );
    assert!(shared_key.get("personalAgent").is_none());
    assert_eq!(shared_key["executionPlace"], "shared_runner");
    assert_eq!(shared_key["authLocation"], "server_vault");
    assert!(
        shared_key.get("hostOnline").is_none(),
        "liveness stays hidden from guests even when owner is visible: {shared_key}"
    );
}

/// Acceptance #8: migrating workspace A changes 0 rows in workspace B.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6470)"]
async fn two_workspaces_isolation_migrating_workspace_a_changes_zero_rows_in_workspace_b() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws_a = seed_legacy_six_kinds(&su, "isoa6470", 0x44).await;
    let ws_b = seed_legacy_six_kinds(&su, "isob6470", 0x55).await;

    let snapshot_b = || async {
        sqlx::query_as::<
            _,
            (
                Uuid,
                Option<String>,
                String,
                Option<String>,
                Option<String>,
                Option<Uuid>,
            ),
        >(
            "SELECT member_id, classification, classification_status, classification_source, \
                    classification_pending_reason, co_managing_owner_id \
               FROM agent WHERE workspace_id = $1 ORDER BY member_id",
        )
        .bind(ws_b.ws)
        .fetch_all(&su)
        .await
        .unwrap()
    };

    let b_before = snapshot_b().await;
    let counts_a = run_sql_backfill(&app, ws_a.ws).await;
    assert_eq!(counts_a, (6, 0));

    let b_after = snapshot_b().await;
    assert_eq!(
        b_before, b_after,
        "migrating workspace A must change 0 rows in workspace B"
    );
    assert!(
        b_after
            .iter()
            .all(|row| row.1.is_none() && row.2 == "pending"),
        "all workspace B rows remain untouched pending: {b_after:?}"
    );
}

// ---------------------------------------------------------------------------
// #6521 Follow-up Security Hardening PG Conformance Tests (AC1 · AC2 · AC3 · AC4)
// ---------------------------------------------------------------------------

/// #6521 AC1: a team agent whose `co_managing_owner_id` points to a suspended,
/// deleted/withdrawn, guest, or agent member is NOT treated as co-managing owner
/// at permission judgment time or read projection time (negative + positive
/// controls). Also verifies new team agent creation refuses guest/suspended/
/// agent owners with 0 rows written.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6521)"]
async fn co_managing_owner_qualification_rejects_suspended_deleted_guest_and_agent_members() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "co6521").await;
    let (admin, admin_email) = seed_human(&su, ws, "admin", "관리자", "admin").await;
    let (co_owner, _) = seed_human(&su, ws, "member", "공동주인", "member").await;
    let (guest_human, _) = seed_human(&su, ws, "guest", "게스트", "guest").await;
    let other_agent = seed_legacy_agent_row(
        &su,
        ws,
        "other-bot",
        "gpt-4o-mini",
        "https://provider.example/v1",
        Some(admin),
        INVOCATION_SCOPE_WORKSPACE,
        None,
        false,
        false,
        json!({}),
    )
    .await;

    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let agents_url = format!("{base}/v1/workspaces/{ws}/agents");

    // 1. Positive control: creating a team agent with an active non-guest human
    //    succeeds and grants co-managing owner qualification.
    let created = http
        .post(&agents_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "displayName": "팀봇",
            "handle": "teambot6521",
            "model": "gpt-4o-mini",
            "baseUrl": "https://api.example/v1",
            "classification": "team",
            "ownerHumanId": co_owner,
        }))
        .send()
        .await
        .unwrap();
    let created_status = created.status().as_u16();
    let created_text = created.text().await.unwrap();
    assert_eq!(
        created_status, 201,
        "positive control team agent create failed: status={created_status} body={created_text}"
    );
    let created_body: Value = serde_json::from_str(&created_text).unwrap();
    let team_agent: Uuid = created_body["agent"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("missing agent.id in create response: {created_body}"))
        .parse()
        .unwrap();

    let check_co_owner = |actor: Uuid| {
        let app = app.clone();
        async move {
            let (is_auth, resolved, read_co) = with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    let is_auth =
                        is_active_co_managing_owner_in_tx(conn, ws, team_agent, actor).await?;
                    let resolved = active_co_managing_owner_in_tx(conn, ws, team_agent).await?;
                    let facts = load_agent_read_facts_in_tx(conn, ws, &[team_agent]).await?;
                    let read_co = facts.first().and_then(|f| f.co_managing_owner_id);
                    Ok((is_auth, resolved, read_co))
                })
            })
            .await
            .expect("co-managing owner check");
            (is_auth, resolved, read_co)
        }
    };

    assert_eq!(
        check_co_owner(co_owner).await,
        (true, Some(co_owner), Some(co_owner)),
        "positive control: active non-guest human authorizes as co-managing owner"
    );

    // 2. Negative control — suspended member: NOT treated as co-managing owner.
    sqlx::query("UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(co_owner)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        check_co_owner(co_owner).await,
        (false, None, None),
        "suspended member must not authorize as co-managing owner"
    );
    // Restore active -> positive control returns true again.
    sqlx::query("UPDATE member SET status = 'active' WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(co_owner)
        .execute(&su)
        .await
        .unwrap();
    assert!(check_co_owner(co_owner).await.0);

    // 3. Negative control — downgraded to guest: NOT treated as co-managing owner.
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(co_owner)
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(
        check_co_owner(co_owner).await,
        (false, None, None),
        "guest member must not authorize as co-managing owner"
    );
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(co_owner)
    .execute(&su)
    .await
    .unwrap();
    assert!(check_co_owner(co_owner).await.0);

    // 4. Negative control — withdrawn (workspace_membership removed) and deleted:
    sqlx::query("DELETE FROM workspace_membership WHERE workspace_id = $1 AND member_id = $2")
        .bind(ws)
        .bind(co_owner)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        check_co_owner(co_owner).await,
        (false, None, None),
        "withdrawn member (no workspace_membership) must not authorize"
    );
    sqlx::query(
        "UPDATE member SET status = 'deleted', deleted_at = now() WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(co_owner)
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(
        check_co_owner(co_owner).await,
        (false, None, None),
        "deleted member must not authorize"
    );

    // 5. Negative control — agent member: never qualifies; and write-time DB
    //    trigger blocks direct UPDATE of `co_managing_owner_id` to an agent,
    //    suspended member, or guest member with `23514` (check_violation),
    //    while allowing an active non-guest human member.
    let agent_qual = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { member_qualification_in_tx(conn, ws, other_agent).await })
    })
    .await
    .unwrap()
    .expect("agent member row exists");
    assert!(!agent_qual.is_human);
    assert!(!agent_qual.is_active_non_guest_human());
    assert!(!check_co_owner(other_agent).await.0);

    let (suspended_human, _) = seed_human(&su, ws, "member", "정지인원", "susp").await;
    sqlx::query("UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(suspended_human)
        .execute(&su)
        .await
        .unwrap();
    let (active_member, _) = seed_human(&su, ws, "member", "활성멤버", "actmem").await;

    for (label, bad_co_owner) in [
        ("agent", other_agent),
        ("suspended", suspended_human),
        ("guest", guest_human),
    ] {
        let trigger_err = sqlx::query(
            "UPDATE agent SET co_managing_owner_id = $3 \
              WHERE workspace_id = $1 AND member_id = $2",
        )
        .bind(ws)
        .bind(team_agent)
        .bind(bad_co_owner)
        .execute(&su)
        .await
        .expect_err(&format!(
            "DB trigger must refuse {label} member as co_managing_owner_id"
        ));
        let sqlstate = trigger_err
            .as_database_error()
            .and_then(|db_err| db_err.code());
        assert_eq!(
            sqlstate.as_deref(),
            Some("23514"),
            "expected check_violation 23514 for {label}: {trigger_err:?}"
        );
    }

    // Positive control for the write-time DB trigger: direct UPDATE to an
    // active, non-deleted, non-guest human succeeds.
    sqlx::query(
        "UPDATE agent SET co_managing_owner_id = $3 \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(team_agent)
    .bind(active_member)
    .execute(&su)
    .await
    .expect("DB trigger must allow active non-guest human as co_managing_owner_id");
    let updated_co_owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT co_managing_owner_id FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(team_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        updated_co_owner,
        Some(active_member),
        "positive control: active non-guest human persisted as co_managing_owner_id"
    );

    // 6. Write-time provisioning check: `POST /agents` refuses guest, suspended,
    //    deleted, and agent `ownerHumanId` with 400 and 0 new rows.
    let agent_count_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM agent WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    for (label, bad_owner) in [
        ("guest", guest_human),
        ("suspended", suspended_human),
        ("deleted", co_owner),
        ("agent", other_agent),
    ] {
        let resp = http
            .post(&agents_url)
            .bearer_auth(&admin_jwt)
            .json(&json!({
                "displayName": format!("거절-{label}"),
                "handle": format!("reject-{label}-6521"),
                "model": "gpt-4o-mini",
                "baseUrl": "https://api.example/v1",
                "classification": "team",
                "ownerHumanId": bad_owner,
            }))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body_text = resp.text().await.unwrap();
        assert_eq!(
            status, 400,
            "{label} ownerHumanId must be refused at provisioning: status={status} body={body_text}"
        );
    }
    let agent_count_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM agent WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        agent_count_after, agent_count_before,
        "refused provisioning calls must write 0 agent rows"
    );
}

/// #6521 AC2: calling live invocation-widening (`PUT .../dm-approvals/{dm}`) and
/// personal-billing doors (`POST .../agent-runs`, owner mention delivery, and
/// `read_owner_key_for_agent`) with a `Pending` row is refused with 0 rows
/// written. Flipping each row to `Classified` turns every door green (positive
/// control). Removing `pending_guard_allows` from any door turns this test red.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6521)"]
async fn pending_guard_refuses_widening_and_personal_billing_doors_with_zero_writes() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "pend6521").await;
    let (owner, owner_email) = seed_human(&su, ws, "owner", "주인", "owner").await;
    let (teammate, _) = seed_human(&su, ws, "member", "동료", "member").await;
    let room = seed_channel(&su, ws, "public", Some("pend-room"), None, owner).await;
    join_channel(&su, ws, room, owner, "owner").await;
    join_channel(&su, ws, room, teammate, "member").await;

    // 1) Hosted team agent (currently `pending`) + detected hosted connection +
    //    1:1 DM with `teammate` for testing `PUT .../dm-approvals/{dm}`.
    let pending_hosted = seed_legacy_agent_row(
        &su,
        ws,
        "pend-hosted",
        "hosted-agent",
        "https://hosted-agent.invalid/disabled",
        Some(owner),
        INVOCATION_SCOPE_WORKSPACE,
        None,
        false,
        false,
        json!({"execution_mode": "hosted_dial_in"}),
    )
    .await;
    let conn_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, created_by, confirmed_by, confirmed_at, \
            pairing_challenge_hash, pairing_expires_at, pairing_consumed_at, detected_at, detected_by) \
         VALUES ($1, $2, $3, 'detected', $4, $4, now(), \
                 digest('pair-pend6521', 'sha256'), now() + interval '1 hour', now(), now(), $4)",
    )
    .bind(conn_id)
    .bind(ws)
    .bind(pending_hosted)
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();
    let mate_dm = seed_channel(
        &su,
        ws,
        "dm",
        None,
        Some(&format!("dm6521-{}", Uuid::new_v4().simple())),
        teammate,
    )
    .await;
    join_channel(&su, ws, mate_dm, teammate, "member").await;
    join_channel(&su, ws, mate_dm, pending_hosted, "member").await;

    // 2) `owner_only` + `uses_owner_key` agent (currently `pending`) + owner's
    //    active personal_provider_link for testing work runs, mentions, and
    //    personal key read.
    let pending_key_agent = seed_legacy_agent_row(
        &su,
        ws,
        "pend-keybot",
        "gpt-4o-mini",
        "https://api.openai.com/v1",
        Some(owner),
        INVOCATION_SCOPE_OWNER_ONLY,
        None,
        false,
        true,
        json!({}),
    )
    .await;
    let pending_key_handle: String =
        sqlx::query_scalar("SELECT handle FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(pending_key_agent)
            .fetch_one(&su)
            .await
            .unwrap();
    join_channel(&su, ws, room, pending_key_agent, "member").await;
    seed_personal_key(&su, ws, owner, owner, 0x77).await;

    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: "pending-guard-6521-gateway-secret".to_string(),
        allow_legacy_secret: false,
    })
    .with_agent_port(AgentPortConfig {
        external_origin: None,
        window_seconds: 60,
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        oauth: Default::default(),
    });
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let owner_jwt = login(&http, &base, ws, &owner_email).await;

    // ---- (a) Invocation widening: PUT .../dm-approvals/{dm} ----
    let dm_approval_url = format!(
        "{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/dm-approvals/{mate_dm}"
    );
    let audits_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    let pending_dm_resp = http
        .put(&dm_approval_url)
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    let pending_dm_status = pending_dm_resp.status().as_u16();
    let pending_dm_text = pending_dm_resp.text().await.unwrap();
    assert_eq!(
        pending_dm_status, 409,
        "pending DM approval must return 409: status={pending_dm_status} body={pending_dm_text}"
    );
    let pending_dm_body: Value = serde_json::from_str(&pending_dm_text).unwrap();
    assert_eq!(
        pending_dm_body["error"]["code"],
        json!(CODE_CLASSIFICATION_PENDING),
        "{pending_dm_body}"
    );
    let approved_dms: Vec<Uuid> = sqlx::query_scalar(
        "SELECT approved_dm_channel_ids FROM hosted_agent_connection WHERE id = $1",
    )
    .bind(conn_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(approved_dms.is_empty(), "0 DM approvals written on pending");
    let audits_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        audits_after, audits_before,
        "0 audit rows written on pending"
    );

    // Positive control for (a): once settled as Classified + Team, approval opens.
    sqlx::query(
        "UPDATE agent SET classification = 'team', classification_status = 'classified', \
                          classification_source = 'legacy_team_hosted', \
                          co_managing_owner_id = $3, classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(pending_hosted)
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();
    let ok_dm_resp = http
        .put(&dm_approval_url)
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    let ok_dm_status = ok_dm_resp.status().as_u16();
    let ok_dm_text = ok_dm_resp.text().await.unwrap();
    assert_eq!(
        ok_dm_status, 200,
        "positive control classified team DM approval must return 200: status={ok_dm_status} body={ok_dm_text}"
    );

    // ---- (b) Personal-billed work run: POST .../channels/{ch}/agent-runs ----
    let runs_url = format!("{base}/v1/workspaces/{ws}/channels/{room}/agent-runs");
    let runs_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM agent_run WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    let outbox_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    let audits_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    let pending_run_resp = http
        .post(&runs_url)
        .bearer_auth(&owner_jwt)
        .json(&json!({
            "agent_member_id": pending_key_agent,
            "client_run_id": Uuid::new_v4(),
            "input": {
                "type": "work",
                "title": "보류 가드 확인",
                "brief": "분류 보류 상태에서 개인 키 작업 요청 거절 확인",
            },
        }))
        .send()
        .await
        .unwrap();
    let pending_run_status = pending_run_resp.status().as_u16();
    let pending_run_text = pending_run_resp.text().await.unwrap();
    assert_eq!(
        pending_run_status, 409,
        "pending work run must return 409: status={pending_run_status} body={pending_run_text}"
    );
    let pending_run_body: Value = serde_json::from_str(&pending_run_text).unwrap();
    assert_eq!(
        pending_run_body["error"]["code"],
        json!(CODE_CLASSIFICATION_PENDING),
        "{pending_run_body}"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM agent_run WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap(),
        runs_before,
        "0 agent_run rows written on pending refusal"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM outbox WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap(),
        outbox_before,
        "0 outbox rows written on pending refusal"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap(),
        audits_before,
        "0 audit rows written on pending refusal"
    );

    // ---- (c) Personal-billed mention delivery: POST .../messages ----
    let send_url = format!("{base}/v1/workspaces/{ws}/channels/{room}/messages");
    let mention_resp = http
        .post(&send_url)
        .bearer_auth(&owner_jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{pending_key_handle} 안녕"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(mention_resp.status().as_u16(), 201);
    let mention_msg_id: Uuid = mention_resp.json::<Value>().await.unwrap()["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM agent_run WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap(),
        runs_before,
        "pending owner_only mention must write 0 agent_run rows"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'",
        )
        .bind(ws)
        .fetch_one(&su)
        .await
        .unwrap(),
        0,
        "pending owner_only mention must write 0 agent_job rows"
    );
    let skip_reason: Option<String> = sqlx::query_scalar(
        "SELECT detail->>'reason' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent.mention.skipped' \
            AND target_id = $2 AND subject_member_id = $3",
    )
    .bind(ws)
    .bind(mention_msg_id)
    .bind(pending_key_agent)
    .fetch_optional(&su)
    .await
    .unwrap();
    assert_eq!(
        skip_reason.as_deref(),
        Some(CODE_CLASSIFICATION_PENDING),
        "skip audit must record classification_pending"
    );

    // ---- (d) Personal API key credential door: read_owner_key_for_agent ----
    let worker = momo_test_support::momo_worker_pool().await;
    let pending_key = with_tenant_tx(&worker, ws, move |conn| {
        Box::pin(async move {
            momo_settings::read_owner_key_for_agent(conn, ws, pending_key_agent).await
        })
    })
    .await
    .unwrap();
    assert!(
        pending_key.is_none(),
        "pending row must never read owner personal API key"
    );

    // Positive controls for (b), (c), (d): settle as Classified + Personal.
    sqlx::query(
        "UPDATE agent SET classification = 'personal', classification_status = 'classified', \
                          classification_source = 'legacy_assigned_key', classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(pending_key_agent)
    .execute(&su)
    .await
    .unwrap();

    let ok_key = with_tenant_tx(&worker, ws, move |conn| {
        Box::pin(async move {
            momo_settings::read_owner_key_for_agent(conn, ws, pending_key_agent).await
        })
    })
    .await
    .unwrap();
    assert!(
        ok_key.is_some(),
        "positive control: classified personal agent reads owner personal API key"
    );

    let ok_run_resp = http
        .post(&runs_url)
        .bearer_auth(&owner_jwt)
        .json(&json!({
            "agent_member_id": pending_key_agent,
            "client_run_id": Uuid::new_v4(),
            "input": {
                "type": "work",
                "title": "확정 개인 키 작업 확인",
                "brief": "분류 확정 상태에서 개인 키 작업 요청 통과 확인",
            },
        }))
        .send()
        .await
        .unwrap();
    let ok_run_status = ok_run_resp.status().as_u16();
    let ok_run_text = ok_run_resp.text().await.unwrap();
    assert_eq!(
        ok_run_status, 201,
        "positive control: classified personal agent creates work run: status={ok_run_status} body={ok_run_text}"
    );

    let ok_mention_resp = http
        .post(&send_url)
        .bearer_auth(&owner_jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{pending_key_handle} 다시 안녕"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_mention_resp.status().as_u16(), 201);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'",
        )
        .bind(ws)
        .fetch_one(&su)
        .await
        .unwrap(),
        2,
        "positive control: classified personal work run + mention each enqueued an agent_job"
    );
}

/// An `owner_only` agent whose classification is `Pending` is never chosen as
/// the welcome opener speaker and produces zero writes (`agent_run`, `outbox`,
/// `message`, `audit_log`, `hosted_agent_inbox_event`). Once the same row is
/// settled as `Classified` + `Personal`, welcome kickoff succeeds for the owner.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn pending_owner_only_agent_skips_welcome_with_zero_writes_until_classified() {
    const MCP_PATH: &str = "/v1/mcp/agent-port";
    const MCP_VERSION: &str = "2026-07-28";

    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "welpend").await;
    let (owner, owner_email) = seed_human(&su, ws, "owner", "주인", "owner").await;
    let general = seed_channel(&su, ws, "public", Some("general"), None, owner).await;
    sqlx::query(
        "UPDATE channel SET is_default = true, browse_listed = true \
         WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(general)
    .execute(&su)
    .await
    .unwrap();
    join_channel(&su, ws, general, owner, "owner").await;

    let state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        common::DEFAULT_REALTIME_URL.to_string(),
    )
    .with_rate_limit(RateLimitConfig {
        per_ip_limit: 0,
        claim_per_ip_limit: 0,
        ..RateLimitConfig::default()
    })
    .with_agent_port(AgentPortConfig {
        external_origin: None,
        window_seconds: 60,
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        oauth: Default::default(),
    });
    let base = serve_state_with_connect_info(state).await;
    let http = reqwest::Client::new();
    let owner_jwt = login(&http, &base, ws, &owner_email).await;

    let tools_list = |bearer: String| {
        let http = http.clone();
        let base = base.clone();
        async move {
            let resp = http
                .post(format!("{base}{MCP_PATH}"))
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .header("mcp-protocol-version", MCP_VERSION)
                .header("mcp-method", "tools/list")
                .bearer_auth(bearer)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/list",
                    "params": {
                        "_meta": {
                            "io.modelcontextprotocol/protocolVersion": MCP_VERSION,
                            "io.modelcontextprotocol/clientCapabilities": {},
                            "io.modelcontextprotocol/clientInfo": {
                                "name": "welcome-classification-guard",
                                "version": "1.0.0"
                            }
                        }
                    }
                }))
                .send()
                .await
                .expect("agent port tools/list");
            resp.status().as_u16()
        }
    };

    // Provision an `owner_only` hosted connection through the real HTTP DTOs
    // up to `confirm` (connection is `detected`, active credential issued,
    // first activation has not fired yet).
    let created = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections"
        ))
        .bearer_auth(&owner_jwt)
        .json(&json!({
            "displayName": "개인환영에이전트",
            "handle": format!("pendwel-{}", &ws.simple().to_string()[..8]),
            "authMode": "static_bearer",
            "invocationScope": INVOCATION_SCOPE_OWNER_ONLY,
            "subscriptionHarness": "codex",
            "classification": "personal",
        }))
        .send()
        .await
        .expect("create hosted connection");
    let created_status = created.status().as_u16();
    let created_body: Value = created.json().await.expect("create response json");
    assert_eq!(
        created_status, 201,
        "hosted connection create must be 201: {created_body}"
    );
    let connection_id: Uuid = created_body["connection"]["id"]
        .as_str()
        .expect("connection.id")
        .parse()
        .unwrap();
    let agent_member_id: Uuid = created_body["connection"]["agentMemberId"]
        .as_str()
        .expect("connection.agentMemberId")
        .parse()
        .unwrap();
    let pairing_credential = created_body["pairingCredential"]
        .as_str()
        .expect("pairingCredential")
        .to_string();

    assert_eq!(
        tools_list(pairing_credential).await,
        200,
        "pairing tools/list detects the hosted connection"
    );

    let confirmed = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/hosted-agent-connections/{connection_id}/confirm"
        ))
        .bearer_auth(&owner_jwt)
        .json(&json!({
            "agentMemberId": agent_member_id,
            "audience": momo_auth::HOSTED_AGENT_PORT_AUDIENCE,
            "approvedChannelIds": [general],
            "approvedScopes": [
                "agent:port:connect",
                "agent:inbox:read",
                "messages:read",
                "messages:write",
                "agent:jobs:read",
                "agent:runs:callback"
            ],
            "authMode": "static_bearer",
        }))
        .send()
        .await
        .expect("confirm hosted connection");
    let confirm_status = confirmed.status().as_u16();
    let confirm_body: Value = confirmed.json().await.expect("confirm response json");
    assert_eq!(
        confirm_status, 201,
        "hosted connection confirm must be 201: {confirm_body}"
    );
    let active_credential = confirm_body["credential"]
        .as_str()
        .expect("credential")
        .to_string();

    // Hold the row in `Pending` classification before first activation.
    sqlx::query(
        "UPDATE agent \
            SET classification = NULL, \
                classification_status = 'pending', \
                classification_source = NULL, \
                classification_pending_reason = 'missing_evidence', \
                classified_at = NULL \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent_member_id)
    .execute(&su)
    .await
    .unwrap();

    // 1. Negative control: activating a pending `owner_only` agent must NOT
    //    select it as welcome speaker and must write 0 rows across run, job,
    //    message, welcome audit, and hosted inbox.
    assert_eq!(
        tools_list(active_credential.clone()).await,
        200,
        "activation request succeeds at transport level"
    );
    let pending_target = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            resolve_welcome_target_in_tx(conn, ws, true, Some(agent_member_id), owner, true, true)
                .await
        })
    })
    .await
    .unwrap();
    assert!(
        pending_target.is_none(),
        "pending owner_only agent must not resolve as a welcome target"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM agent_run WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap(),
        0,
        "pending owner_only welcome must write 0 agent_run rows"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'",
        )
        .bind(ws)
        .fetch_one(&su)
        .await
        .unwrap(),
        0,
        "pending owner_only welcome must write 0 agent_job outbox rows"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM message WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap(),
        0,
        "pending owner_only welcome must write 0 message rows"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2",
        )
        .bind(ws)
        .bind(WELCOME_AUDIT_QUEUED)
        .fetch_one(&su)
        .await
        .unwrap(),
        0,
        "pending owner_only welcome must write 0 welcome audit rows"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM hosted_agent_inbox_event WHERE workspace_id = $1",
        )
        .bind(ws)
        .fetch_one(&su)
        .await
        .unwrap(),
        0,
        "pending owner_only welcome must write 0 hosted inbox rows"
    );

    // 2. Positive control: once the same agent row is settled as
    //    `Classified` + `Personal`, welcome target resolution and activation
    //    kickoff enqueue the opener for its owner.
    sqlx::query(
        "UPDATE agent \
            SET classification = 'personal', \
                classification_status = 'classified', \
                classification_source = 'legacy_owner_subscription', \
                classification_pending_reason = NULL, \
                classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent_member_id)
    .execute(&su)
    .await
    .unwrap();

    let settled_target = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            resolve_welcome_target_in_tx(conn, ws, true, Some(agent_member_id), owner, true, true)
                .await
        })
    })
    .await
    .unwrap()
    .expect("classified personal owner_only agent must resolve as welcome target");
    assert_eq!(settled_target.agent_member_id, agent_member_id);
    assert_eq!(settled_target.channel_id, general);

    // Reset the connection to `detected` so the same active credential fires
    // the real activation -> `enqueue_owner_welcome_kickoff_in_tx` path again.
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'detected', proved_at = NULL, proved_by = NULL \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(connection_id)
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(
        tools_list(active_credential).await,
        200,
        "post-classification activation succeeds"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2",
        )
        .bind(ws)
        .bind(agent_member_id)
        .fetch_one(&su)
        .await
        .unwrap(),
        1,
        "positive control: classified personal owner_only activation creates 1 welcome run"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM outbox \
              WHERE workspace_id = $1 \
                AND kind = 'agent_job' \
                AND payload->>'created_from' = $2",
        )
        .bind(ws)
        .bind(WELCOME_JOB_CREATED_FROM)
        .fetch_one(&su)
        .await
        .unwrap(),
        1,
        "positive control: classified personal owner_only activation enqueues 1 welcome job"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM audit_log \
              WHERE workspace_id = $1 AND action = $2 AND subject_member_id = $3",
        )
        .bind(ws)
        .bind(WELCOME_AUDIT_QUEUED)
        .bind(agent_member_id)
        .fetch_one(&su)
        .await
        .unwrap(),
        1,
        "positive control: classified personal owner_only activation writes 1 welcome audit row"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM hosted_agent_inbox_event \
              WHERE workspace_id = $1 AND connection_id = $2 AND event_kind = 'agent_job'",
        )
        .bind(ws)
        .bind(connection_id)
        .fetch_one(&su)
        .await
        .unwrap(),
        1,
        "positive control: classified personal owner_only activation appends 1 hosted inbox job ref"
    );
}

/// #6521 AC3: `public.backfill_workspace_agent_classifications(uuid)` revokes
/// `PUBLIC` EXECUTE and denies BYPASSRLS / SET ROLE targets while keeping
/// migration and `momo_app` backfill execution green.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6521)"]
async fn backfill_function_revokes_public_execute_and_preserves_migration_parity() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let sig = "public.backfill_workspace_agent_classifications(uuid)";

    let public_exec: bool =
        sqlx::query_scalar("SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE')")
            .bind(sig)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(!public_exec, "PUBLIC must not hold EXECUTE on {sig}");

    for role in [
        "momo_relay",
        "momo_worker",
        "momo_notifier",
        "momo_platform_admin",
        "momo_helper_read",
        "momo_memory",
    ] {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                .bind(role)
                .fetch_one(&su)
                .await
                .unwrap();
        if !exists {
            continue;
        }
        let can_exec: bool =
            sqlx::query_scalar("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')")
                .bind(role)
                .bind(sig)
                .fetch_one(&su)
                .await
                .unwrap();
        assert!(!can_exec, "{role} must not hold EXECUTE on {sig}");
    }

    let app_exec: bool = sqlx::query_scalar(
        "SELECT has_function_privilege('momo_app', $1::regprocedure, 'EXECUTE')",
    )
    .bind(sig)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(app_exec, "momo_app must retain EXECUTE for RLS-scoped runs");

    let f = seed_legacy_six_kinds(&su, "priv6521", 0x66).await;
    assert_eq!(run_sql_backfill(&app, f.ws).await, (6, 0));
}

/// #6521 AC4: when a non-owner invokes a personal agent in a channel with a
/// guest, the notice read by the guest (thread replies, quote-reply in history,
/// search, pins, and realtime outbox broadcast) contains 0 chars of owner name
/// or owner id, while the notice read by a non-guest member stays unchanged.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6521)"]
async fn guest_reads_non_owner_notice_without_owner_name_or_id_while_member_keeps_original() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "notice6521").await;
    let secret_owner_name = "숨긴주인이름6521";
    let (owner, _) = seed_human(&su, ws, "owner", secret_owner_name, "owner").await;
    let (teammate, mate_email) = seed_human(&su, ws, "member", "팀동료", "member").await;
    let (guest, guest_email) = seed_human(&su, ws, "guest", "외부손님", "guest").await;

    // Channel holds teammate, guest, and the owner's personal agent — NOT the owner.
    let channel = seed_channel(&su, ws, "public", Some("guest-notice"), None, teammate).await;
    join_channel(&su, ws, channel, teammate, "member").await;
    join_channel(&su, ws, channel, guest, "member").await;

    let personal_agent = seed_legacy_agent_row(
        &su,
        ws,
        "owner-key",
        "personal",
        "https://personal.invalid/disabled",
        Some(owner),
        INVOCATION_SCOPE_OWNER_ONLY,
        None,
        false,
        true,
        json!({}),
    )
    .await;
    sqlx::query(
        "UPDATE agent SET classification = 'personal', classification_status = 'classified', \
                          classification_source = 'self_registration', classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(personal_agent)
    .execute(&su)
    .await
    .unwrap();
    let agent_handle: String =
        sqlx::query_scalar("SELECT handle FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(personal_agent)
            .fetch_one(&su)
            .await
            .unwrap();
    join_channel(&su, ws, channel, personal_agent, "member").await;

    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let mate_jwt = login(&http, &base, ws, &mate_email).await;
    let guest_jwt = login(&http, &base, ws, &guest_email).await;

    // Teammate calls the personal agent -> triggers server NonOwner notice in thread.
    let send_url = format!("{base}/v1/workspaces/{ws}/channels/{channel}/messages");
    let trigger_resp = http
        .post(&send_url)
        .bearer_auth(&mate_jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{agent_handle} 확인해 줘"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(trigger_resp.status().as_u16(), 201);
    let trigger_id: Uuid = trigger_resp.json::<Value>().await.unwrap()["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    let (notice_id, stored_body): (Uuid, String) = sqlx::query_as(
        "SELECT id, body FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 \
            AND author_member_id = $3 \
            AND props->>'subscription_notice' = 'non_owner'",
    )
    .bind(ws)
    .bind(channel)
    .bind(personal_agent)
    .fetch_one(&su)
    .await
    .expect("non_owner notice row exists");
    let expected_member_body = format!(
        "{secret_owner_name}의 개인 에이전트예요. 팀이 함께 부르는 에이전트는 AI 화면에서 만들 수 있어요."
    );
    assert_eq!(stored_body, expected_member_body);

    let owner_id_str = owner.to_string();

    // 1. Realtime broadcast (outbox `message.new` for the notice): 0 chars of owner name/id
    //    because the channel has an active guest subscriber.
    let broadcast_payload: Value = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'message.new' \
            AND payload->'data'->'payload'->>'id' = $2",
    )
    .bind(ws)
    .bind(notice_id.to_string())
    .fetch_one(&su)
    .await
    .expect("notice broadcast outbox row");
    assert_eq!(
        broadcast_payload["data"]["payload"]["body"],
        json!(GUEST_NON_OWNER_NOTICE_BODY)
    );
    let broadcast_text = broadcast_payload.to_string();
    assert!(
        !broadcast_text.contains(secret_owner_name),
        "{broadcast_text}"
    );
    assert!(!broadcast_text.contains(&owner_id_str), "{broadcast_text}");

    // 2. Thread replies (`GET .../messages/{root}/replies`):
    //    guest sees nameless sentence (0 chars of owner name/id);
    //    member sees original sentence unchanged.
    let replies_url =
        format!("{base}/v1/workspaces/{ws}/channels/{channel}/messages/{trigger_id}/replies");
    let guest_replies: Value = http
        .get(&replies_url)
        .bearer_auth(&guest_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let guest_notice = guest_replies["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == json!(notice_id.to_string()))
        .expect("notice in guest replies");
    assert_eq!(guest_notice["body"], json!(GUEST_NON_OWNER_NOTICE_BODY));
    let guest_notice_text = guest_notice.to_string();
    assert!(
        !guest_notice_text.contains(secret_owner_name),
        "{guest_notice_text}"
    );
    assert!(
        !guest_notice_text.contains(&owner_id_str),
        "{guest_notice_text}"
    );

    let member_replies: Value = http
        .get(&replies_url)
        .bearer_auth(&mate_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let member_notice = member_replies["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == json!(notice_id.to_string()))
        .expect("notice in member replies");
    assert_eq!(
        member_notice["body"],
        json!(expected_member_body),
        "positive control: member reads unchanged notice body"
    );

    // 3. Search (`GET .../search/messages`):
    //    guest searching owner name -> 0 hits; guest searching generic text -> nameless snippet;
    //    member searching owner name -> 1 hit with original text.
    let guest_owner_search: Value = http
        .get(format!("{base}/v1/workspaces/{ws}/search/messages"))
        .query(&[("q", secret_owner_name)])
        .bearer_auth(&guest_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        guest_owner_search["hits"].as_array().unwrap().len(),
        0,
        "guest search for hidden owner name must yield 0 hits: {guest_owner_search}"
    );
    let guest_generic_search: Value = http
        .get(format!("{base}/v1/workspaces/{ws}/search/messages"))
        .query(&[("q", "개인 에이전트예요")])
        .bearer_auth(&guest_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let guest_hits = guest_generic_search["hits"].as_array().unwrap();
    assert_eq!(guest_hits.len(), 1, "{guest_generic_search}");
    let guest_hit_text = guest_hits[0].to_string();
    assert!(
        !guest_hit_text.contains(secret_owner_name),
        "{guest_hit_text}"
    );
    assert!(!guest_hit_text.contains(&owner_id_str), "{guest_hit_text}");

    let member_owner_search: Value = http
        .get(format!("{base}/v1/workspaces/{ws}/search/messages"))
        .query(&[("q", secret_owner_name)])
        .bearer_auth(&mate_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        member_owner_search["hits"].as_array().unwrap().len(),
        1,
        "positive control: member search still finds original notice: {member_owner_search}"
    );

    // 4. Pins (`PUT .../messages/{notice}/pin` + `GET .../channels/{ch}/pins`):
    let pin_resp = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/messages/{notice_id}/pin"
        ))
        .bearer_auth(&mate_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(pin_resp.status().as_u16(), 200);
    let pins_url = format!("{base}/v1/workspaces/{ws}/channels/{channel}/pins");
    let guest_pins: Value = http
        .get(&pins_url)
        .bearer_auth(&guest_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        guest_pins["pins"][0]["body"],
        json!(GUEST_NON_OWNER_NOTICE_BODY)
    );
    let guest_pins_text = guest_pins.to_string();
    assert!(
        !guest_pins_text.contains(secret_owner_name),
        "{guest_pins_text}"
    );
    assert!(
        !guest_pins_text.contains(&owner_id_str),
        "{guest_pins_text}"
    );

    let member_pins: Value = http
        .get(&pins_url)
        .bearer_auth(&mate_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(member_pins["pins"][0]["body"], json!(expected_member_body));

    // 5. Quote-reply in channel history (`GET .../channels/{ch}/messages`):
    let quote_resp = http
        .post(&send_url)
        .bearer_auth(&mate_jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4(),
            "body": "인용 확인",
            "replyToId": notice_id,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(quote_resp.status().as_u16(), 201);
    let quote_msg_id: String = quote_resp.json::<Value>().await.unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();

    let guest_history: Value = http
        .get(&send_url)
        .bearer_auth(&guest_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let guest_quote = guest_history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == json!(quote_msg_id))
        .expect("quoted message in guest history");
    assert_eq!(
        guest_quote["replyTo"]["body"],
        json!(GUEST_NON_OWNER_NOTICE_BODY)
    );
    let guest_quote_text = guest_quote.to_string();
    assert!(
        !guest_quote_text.contains(secret_owner_name),
        "{guest_quote_text}"
    );
    assert!(
        !guest_quote_text.contains(&owner_id_str),
        "{guest_quote_text}"
    );

    let member_history: Value = http
        .get(&send_url)
        .bearer_auth(&mate_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let member_quote = member_history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == json!(quote_msg_id))
        .expect("quoted message in member history");
    assert_eq!(member_quote["replyTo"]["body"], json!(expected_member_body));
}

// ---------------------------------------------------------------------------
// #6581: trigger narrowing · backfill predicate · cleanup function · static guards
// ---------------------------------------------------------------------------

/// Seeds a classified team agent (classification_status = 'classified', team) so
/// `co_managing_owner_id` may be written (CHECK: team only).
async fn seed_classified_team_agent(su: &PgPool, ws: Uuid, handle: &str, owner: Uuid) -> Uuid {
    let id = seed_legacy_agent_row(
        su,
        ws,
        handle,
        "gpt-4o-mini",
        "https://provider.example/v1",
        Some(owner),
        INVOCATION_SCOPE_WORKSPACE,
        None,
        false,
        false,
        json!({"team_ai": true}),
    )
    .await;
    sqlx::query(
        "UPDATE agent SET classification = 'team', classification_status = 'classified', \
                classification_source = 'legacy_team_registration', classified_at = now() \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("classify team agent");
    id
}

/// How a seeded human is made unqualified (or kept qualified) as a co-managing owner.
#[derive(Clone, Copy, Debug)]
enum OwnerState {
    Active,
    Suspended,
    Deleted,
    Guest,
}

impl OwnerState {
    fn qualifies(self) -> bool {
        matches!(self, OwnerState::Active)
    }
}

async fn seed_human_in_state(su: &PgPool, ws: Uuid, tag: &str, state: OwnerState) -> Uuid {
    let role = if matches!(state, OwnerState::Guest) {
        "guest"
    } else {
        "member"
    };
    let (id, _) = seed_human(su, ws, role, tag, tag).await;
    match state {
        OwnerState::Suspended => {
            sqlx::query(
                "UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2",
            )
            .bind(ws)
            .bind(id)
            .execute(su)
            .await
            .expect("suspend");
        }
        OwnerState::Deleted => {
            sqlx::query(
                "UPDATE member SET status = 'deleted', deleted_at = now() \
                  WHERE workspace_id = $1 AND id = $2",
            )
            .bind(ws)
            .bind(id)
            .execute(su)
            .await
            .expect("delete");
        }
        OwnerState::Active | OwnerState::Guest => {}
    }
    id
}

const ALL_OWNER_STATES: [OwnerState; 4] = [
    OwnerState::Active,
    OwnerState::Suspended,
    OwnerState::Deleted,
    OwnerState::Guest,
];

/// #6581 AC2: the write-time trigger refuses a suspended, deleted, guest or agent
/// member in both people columns by DIRECT writes (no service code in between), and
/// accepts an active member. Dropping any one condition of the trigger turns the
/// matching case red.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6581)"]
async fn people_trigger_refuses_unqualified_members_on_direct_writes_and_accepts_active() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "trg6581").await;
    let (admin, _) = seed_human(&su, ws, "admin", "관리자", "admin").await;
    let agent = seed_classified_team_agent(&su, ws, "trg-bot", admin).await;
    let another_agent = seed_legacy_agent_row(
        &su,
        ws,
        "other-bot",
        "gpt-4o-mini",
        "https://provider.example/v1",
        None,
        INVOCATION_SCOPE_WORKSPACE,
        None,
        false,
        false,
        json!({}),
    )
    .await;

    for column in ["co_managing_owner_id", "registered_by_member_id"] {
        let write =
            format!("UPDATE agent SET {column} = $3 WHERE workspace_id = $1 AND member_id = $2");
        let read = format!("SELECT {column} FROM agent WHERE workspace_id = $1 AND member_id = $2");
        let mut victims: Vec<(String, Uuid, bool)> = Vec::new();
        for state in ALL_OWNER_STATES {
            let id = seed_human_in_state(
                &su,
                ws,
                &format!("{column}-{state:?}").to_lowercase(),
                state,
            )
            .await;
            victims.push((format!("{state:?}"), id, state.qualifies()));
        }
        victims.push(("AgentMember".to_string(), another_agent, false));
        for (label, victim, ok) in victims {
            let outcome = sqlx::query(&write)
                .bind(ws)
                .bind(agent)
                .bind(victim)
                .execute(&su)
                .await;
            let stored: Option<Uuid> = sqlx::query_scalar(&read)
                .bind(ws)
                .bind(agent)
                .fetch_one(&su)
                .await
                .unwrap();
            if ok {
                outcome
                    .unwrap_or_else(|e| panic!("{column} {label}: active must be accepted: {e}"));
                assert_eq!(stored, Some(victim), "{column} {label}: written");
                sqlx::query(&format!(
                    "UPDATE agent SET {column} = NULL WHERE workspace_id = $1 AND member_id = $2"
                ))
                .bind(ws)
                .bind(agent)
                .execute(&su)
                .await
                .unwrap();
            } else {
                let error = outcome.expect_err(&format!("{column} {label}: must be refused"));
                let code = error
                    .as_database_error()
                    .and_then(|e| e.code().map(|c| c.to_string()));
                assert_eq!(
                    code.as_deref(),
                    Some("23514"),
                    "{column} {label}: check_violation"
                );
                assert_eq!(stored, None, "{column} {label}: zero rows written");
            }
        }
    }
}

/// #6581 AC3: the backfill's 「함께 관리하는 주인 자격」 predicate, sampled with an owner
/// who is active / suspended / deleted / guest, and compared with the Rust verdict for
/// the same sample. Swapping the SQL predicate back to the plain workspace-human check
/// turns the three unqualified samples red; so does the Rust side.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6581)"]
async fn backfill_co_managing_owner_predicate_matches_rust_for_unqualified_owner_samples() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "bf6581").await;
    let mut samples: Vec<(OwnerState, Uuid, Uuid)> = Vec::new();
    for state in ALL_OWNER_STATES {
        // The owner is seeded active, the agent row is written, then the owner is
        // turned unqualified — the order a real tenant goes through.
        let owner = seed_human_in_state(
            &su,
            ws,
            &format!("bfo-{state:?}").to_lowercase(),
            OwnerState::Active,
        )
        .await;
        let agent = seed_legacy_agent_row(
            &su,
            ws,
            "bf-bot",
            "gpt-4o-mini",
            "https://provider.example/v1",
            Some(owner),
            INVOCATION_SCOPE_WORKSPACE,
            None,
            false,
            false,
            json!({"team_ai": true}),
        )
        .await;
        match state {
            OwnerState::Suspended => {
                sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
                    .bind(owner)
                    .execute(&su)
                    .await
                    .unwrap();
            }
            OwnerState::Deleted => {
                sqlx::query(
                    "UPDATE member SET status = 'deleted', deleted_at = now() WHERE id = $1",
                )
                .bind(owner)
                .execute(&su)
                .await
                .unwrap();
            }
            OwnerState::Guest => {
                sqlx::query(
                    "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
                )
                .bind(ws)
                .bind(owner)
                .execute(&su)
                .await
                .unwrap();
            }
            OwnerState::Active => {}
        }
        samples.push((state, owner, agent));
    }
    run_sql_backfill(&app, ws).await;
    for (state, owner, agent) in samples {
        let row = read_classification_row(&su, ws, agent).await;
        let mut evidence = base_legacy_evidence(ws, agent);
        evidence.owner_human_id = Some(owner);
        evidence.owner_is_workspace_human = true;
        evidence.owner_is_active_non_guest_human = state.qualifies();
        evidence.is_team_ai = true;
        assert_eq!(
            row,
            expected_row_from_decision(classify_legacy_agent_row(&evidence)),
            "{state:?}: SQL backfill and Rust verdict agree"
        );
        let expected_co_owner = state.qualifies().then_some(owner);
        assert_eq!(row.4, expected_co_owner, "{state:?}: co_managing_owner_id");
        assert_eq!(
            row.1, "classified",
            "{state:?}: the agent is still classified"
        );
    }
}

/// #6581 AC4: the existing-row cleanup runs on its own (a function, not a DO block):
/// unqualified co-managing owners are emptied, qualified ones stay, a second call
/// clears nothing, and the function refuses a workspace the transaction is not bound to.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6581)"]
async fn cleanup_function_clears_unqualified_co_owners_and_keeps_qualified_ones() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "cl6581").await;
    let other_ws = seed_workspace(&su, "cl6581x").await;
    let (admin, _) = seed_human(&su, ws, "admin", "관리자", "admin").await;
    let mut rows: Vec<(OwnerState, Uuid, Uuid)> = Vec::new();
    for state in ALL_OWNER_STATES {
        let co = seed_human_in_state(
            &su,
            ws,
            &format!("clo-{state:?}").to_lowercase(),
            OwnerState::Active,
        )
        .await;
        let agent = seed_classified_team_agent(&su, ws, "cl-bot", admin).await;
        sqlx::query(
            "UPDATE agent SET co_managing_owner_id = $3 WHERE workspace_id = $1 AND member_id = $2",
        )
        .bind(ws)
        .bind(agent)
        .bind(co)
        .execute(&su)
        .await
        .unwrap();
        // Turn the co-owner unqualified AFTER the trigger accepted the write: the rows
        // the cleanup exists for.
        match state {
            OwnerState::Suspended => {
                sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
                    .bind(co)
                    .execute(&su)
                    .await
                    .unwrap();
            }
            OwnerState::Deleted => {
                sqlx::query(
                    "UPDATE member SET status = 'deleted', deleted_at = now() WHERE id = $1",
                )
                .bind(co)
                .execute(&su)
                .await
                .unwrap();
            }
            OwnerState::Guest => {
                sqlx::query("UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2").bind(ws).bind(co).execute(&su).await.unwrap();
            }
            OwnerState::Active => {}
        }
        rows.push((state, co, agent));
    }
    let call = |target: Uuid| {
        let app = app.clone();
        async move {
            with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    let cleared = sqlx::query_scalar::<_, i64>(
                        "SELECT public.clear_unqualified_co_managing_owners($1)",
                    )
                    .bind(target)
                    .fetch_one(&mut *conn)
                    .await?;
                    Ok(cleared)
                })
            })
            .await
        }
    };
    let cleared = call(ws).await.expect("cleanup call");
    assert_eq!(cleared, 3, "three unqualified rows are emptied");
    for (state, co, agent) in &rows {
        let row = read_classification_row(&su, ws, *agent).await;
        assert_eq!(
            row.4,
            state.qualifies().then_some(*co),
            "{state:?}: qualified stays, unqualified is emptied"
        );
        assert_eq!(
            row.1, "classified",
            "{state:?}: classification is untouched"
        );
    }
    assert_eq!(call(ws).await.expect("second call"), 0, "idempotent");
    assert!(
        call(other_ws).await.is_err(),
        "a workspace the transaction is not bound to is refused"
    );
}

/// #6581 AC5 (static): the raw `co_managing_owner_id` column is read for authority only
/// through a qualifying predicate. Outside the four files that own it, production code
/// never names the column; inside them every `THEN a.co_managing_owner_id` projection sits
/// behind the active · non-guest · human check. A new direct read turns this red.
#[test]
fn co_managing_owner_column_is_read_only_through_the_qualifying_predicate() {
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let owners = [
        "crates/momo-agent/src/classification.rs",
        "crates/momo-agent/src/provisioning.rs",
        "crates/momo-agent/src/subscription.rs",
        "crates/momo-agent/src/team_memory_grant.rs",
    ];
    let mut stack = vec![root.join("crates"), root.join("bins")];
    let mut scanned = 0usize;
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                let name = path.file_name().unwrap().to_string_lossy().to_string();
                if name == "target" || name == "tests" {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let relative = path
                .strip_prefix(&root)
                .unwrap()
                .to_string_lossy()
                .to_string();
            let text = std::fs::read_to_string(&path).unwrap();
            // Production code only: everything from the unit-test module on is skipped.
            let production = text.split("#[cfg(test)]").next().unwrap();
            scanned += 1;
            if !production.contains("co_managing_owner_id") {
                continue;
            }
            assert!(
                owners.contains(&relative.as_str()),
                "{relative} names agent.co_managing_owner_id outside the helper owners"
            );
            let mut from = 0;
            while let Some(at) = production[from..].find("THEN a.co_managing_owner_id") {
                let at = from + at;
                let before = &production[at.saturating_sub(900)..at];
                for needle in [
                    "cm.kind = 'human'",
                    "cm.status = 'active'",
                    "cm.deleted_at IS NULL",
                    "cwm.role <> 'guest'",
                ] {
                    assert!(
                        before.contains(needle),
                        "{relative}: a co_managing_owner_id projection lost `{needle}`"
                    );
                }
                from = at + 10;
            }
        }
    }
    assert!(
        scanned > 100,
        "the scan walked the source trees ({scanned} files)"
    );
}

/// #6581 (static lockstep): each lockdown block that a migration carries is held
/// byte-for-byte equal in both bootstrap role files (the backfill block in 210, the cleanup
/// function block in 245). Loosening or dropping a revoke in one file turns this red.
#[test]
fn lockdown_blocks_in_migrations_match_the_bootstrap_role_files() {
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    for (name, migration_file, function) in [
        (
            "agent-classification-backfill-lockdown",
            "server/Migrations/210_agent_classification_hardening.sql",
            "public.backfill_workspace_agent_classifications(uuid)",
        ),
        (
            "agent-classification-cleanup-lockdown",
            "server/Migrations/245_agent_classification_cleanup_function.sql",
            "public.clear_unqualified_co_managing_owners(uuid)",
        ),
    ] {
        let extract = |relative: &str| {
            let text = std::fs::read_to_string(root.join(relative))
                .unwrap_or_else(|err| panic!("read {relative}: {err}"));
            let begin = format!("-- BEGIN {name}");
            let end = format!("-- END {name}");
            assert_eq!(
                text.matches(&begin).count(),
                1,
                "{relative}: one BEGIN {name}"
            );
            assert_eq!(text.matches(&end).count(), 1, "{relative}: one END {name}");
            text[text.find(&begin).unwrap()..text.find(&end).unwrap() + end.len()].to_string()
        };
        let migration = extract(migration_file);
        assert!(migration.contains(function), "{name}: targets {function}");
        assert!(
            migration.contains("REVOKE ALL ON FUNCTION %s FROM PUBLIC"),
            "{name}: revokes PUBLIC"
        );
        assert_eq!(
            migration,
            extract("infra/rust/sql/bootstrap_roles.sql"),
            "{name}"
        );
        assert_eq!(
            migration,
            extract("infra/rust/sql/bootstrap_runtime_roles.sql"),
            "{name}"
        );
    }
}

/// #6581 (static): the guest-safe sentences written as SQL literals in the search and
/// message-reference queries are the same text as the shared constants. Editing either
/// side alone turns this red.
#[test]
fn guest_notice_sql_literals_equal_the_shared_constants() {
    for (name, source) in [
        (
            "search.rs",
            include_str!("../../../crates/momo-messaging/src/search.rs"),
        ),
        (
            "message_ref.rs",
            include_str!("../../../crates/momo-messaging/src/message_ref.rs"),
        ),
    ] {
        for body in [
            momo_messaging::GUEST_NON_OWNER_NOTICE_BODY,
            momo_messaging::GUEST_CONNECTOR_NON_OWNER_NOTICE_BODY,
        ] {
            assert!(
                source.contains(&format!("THEN '{body}'")),
                "{name}: the SQL literal for the guest sentence drifted from the constant"
            );
        }
    }
}
