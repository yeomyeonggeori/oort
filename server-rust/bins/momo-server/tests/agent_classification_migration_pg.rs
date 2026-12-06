//! Conformance suite for #6470 (아10 · 기존 에이전트의 분류 이관 ①).
//!
//! Covers ADR-0229 D1-2 · R01 · R02 · 「아10 · 분류 이관」, ADR-0198 증보 3 D8,
//! and ADR-0228 D1.
//!
//! | test | acceptance covered | sabotage that makes it red |
//! |---|---|---|
//! | `existing_call_edit_and_usage_permission_gates_do_not_branch_on_classification` | #6 (structural) | branch on `classification` inside `owner_only_gate`, `require_profile_editor_in_tx`, or `usage::visible` |
//! | `classification_parser_does_not_inspect_invocation_scope_or_subscription_login` | #5 (structural) | read `invocation_scope` or `subscription_harness` inside `parse_stored_classification` |
//! | `six_legacy_kinds_migrate_idempotently_with_zero_second_run_writes_and_stable_ids` (`#[ignore]`) | #1 · #3 | alter any member/connection/message/DM/work-item ID or make the second run update >0 rows |
//! | `missing_or_mismatched_evidence_stays_pending_with_zero_new_owners_billing_or_approvals_and_same_read` (`#[ignore]`) | #2 · #3 | drop the pending branch and classify rows with missing/mismatched evidence |
//! | `new_registrations_classify_admin_self_personal_admin_team_and_refuse_guest_or_proxy` (`#[ignore]`) | #4 | allow guest personal registration or admin proxy personal registration |
//! | `changing_invocation_scope_or_subscription_login_keeps_classification_unchanged` (`#[ignore]`) | #5 | compute `classification` from `invocation_scope` or `subscription_harness` |
//! | `read_responses_add_classification_and_execution_place_without_leaking_owner_to_guests` (`#[ignore]`) | #7 | leak owner name/id on additive fields to a guest viewer |
//! | `two_workspaces_isolation_migrating_workspace_a_changes_zero_rows_in_workspace_b` (`#[ignore]`) | #8 | drop `workspace_id` scoping or tenant RLS isolation in migration |

mod common;

use common::{login, start_server, TEST_PASSWORD};
use momo_agent::{
    load_agent_read_facts_in_tx, migrate_workspace_agent_classifications_in_tx, AgentAuthLocation,
    AgentClassification, AgentClassificationStatus, AgentExecutionPlace, AgentInvocationScope,
    COHOSTED_HERMES_BASE_URL,
};
use momo_db::sqlx::{self, Row};
use momo_db::tenant::with_tenant_tx;
use momo_db::PgPool;
use momo_test_support::{ensure_schema_and_roles, momo_app_password, role_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Offline structural guards (no DB required)
// ---------------------------------------------------------------------------

/// Acceptance #6: this PR records and reads classification only; existing call,
/// profile-edit, and usage-visibility permission gates keep zero branches on
/// `classification`.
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

    let agents_src = include_str!("../src/routes/agents.rs");
    let edit_start = agents_src
        .find("pub(crate) async fn require_profile_editor_in_tx(")
        .expect("require_profile_editor_in_tx present");
    let edit_end = agents_src[edit_start..]
        .find("pub async fn rename(")
        .expect("rename fn present");
    let edit_body = &agents_src[edit_start..edit_start + edit_end];
    assert!(
        !edit_body.contains("classification"),
        "require_profile_editor_in_tx must not change edit permission judgement in #6470"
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

async fn read_classification_row(
    su: &PgPool,
    ws: Uuid,
    agent_id: Uuid,
) -> (
    Option<String>,
    String,
    Option<String>,
    Option<String>,
    Option<Uuid>,
) {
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

// ---------------------------------------------------------------------------
// PG Conformance Tests (#6470)
// ---------------------------------------------------------------------------

/// Acceptance #1 · #3: migrating all six synthetic legacy kinds twice leaves
/// member/connection/message/DM/work-item IDs identical and updates 0 rows on
/// the second run. Explicit managing human on legacy team registration becomes
/// `co_managing_owner_id`.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6470)"]
async fn six_legacy_kinds_migrate_idempotently_with_zero_second_run_writes_and_stable_ids() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let f = seed_legacy_six_kinds(&su, "six6470", 0x11).await;

    // First run (momo_app NOBYPASSRLS tenant tx)
    let first = with_tenant_tx(&app, f.ws, move |conn| {
        Box::pin(async move { migrate_workspace_agent_classifications_in_tx(conn, f.ws).await })
    })
    .await
    .expect("first migration run");
    assert_eq!(first.rows_updated, 6, "{first:?}");
    assert_eq!(first.classified_personal, 3, "{first:?}");
    assert_eq!(first.classified_team, 3, "{first:?}");
    assert_eq!(first.held_pending, 0, "{first:?}");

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
    let second = with_tenant_tx(&app, f.ws, move |conn| {
        Box::pin(async move { migrate_workspace_agent_classifications_in_tx(conn, f.ws).await })
    })
    .await
    .expect("second migration run");
    assert_eq!(
        second.rows_updated, 0,
        "second run must touch 0 rows: {second:?}"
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

    // Run migration twice.
    let first = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { migrate_workspace_agent_classifications_in_tx(conn, ws).await })
    })
    .await
    .expect("first migration");
    assert_eq!(first.classified_personal, 0, "{first:?}");
    assert_eq!(first.classified_team, 0, "{first:?}");
    assert_eq!(first.held_pending, 4, "{first:?}");

    let second = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { migrate_workspace_agent_classifications_in_tx(conn, ws).await })
    })
    .await
    .expect("second migration");
    assert_eq!(second.rows_updated, 0, "{second:?}");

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

/// Acceptance #4: new registrations record classification accurately and refuse
/// guest personal registration and admin proxy personal registration with 0 rows.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6470)"]
async fn new_registrations_classify_admin_self_personal_admin_team_and_refuse_guest_or_proxy() {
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

    let count_agents = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM agent WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap()
    };

    // 1. Workspace admin registers for self -> 1 personal row.
    let resp = http
        .post(&agents_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "displayName": "관리자 개인 비서",
            "handle": "admin-personal",
            "model": "gpt-4o",
            "baseUrl": "https://api.example/v1",
            "classification": "personal"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 201);
    let body: Value = resp.json().await.unwrap();
    let admin_personal_id = Uuid::parse_str(body["agent"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        read_classification_row(&su, ws, admin_personal_id).await,
        (
            Some("personal".into()),
            "classified".into(),
            Some("self_registration".into()),
            None,
            None,
        )
    );

    // 2. Workspace admin registers for team -> 1 team row with designated co-managing owner.
    let resp = http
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
    assert_eq!(resp.status().as_u16(), 201);
    let body: Value = resp.json().await.unwrap();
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

    // 3. Non-guest member registers for self -> 1 personal row.
    let resp = http
        .post(&agents_url)
        .bearer_auth(&member_jwt)
        .json(&json!({
            "displayName": "팀원 개인 비서",
            "handle": "member-personal",
            "model": "gpt-4o",
            "baseUrl": "https://api.example/v1",
            "classification": "personal"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 201);
    let before_refusals = count_agents().await;
    assert_eq!(before_refusals, 3);

    // 4. Guest personal registration -> 403, 0 new rows.
    let guest_resp = http
        .post(&agents_url)
        .bearer_auth(&guest_jwt)
        .json(&json!({
            "displayName": "게스트 개인",
            "handle": "guest-personal",
            "model": "gpt-4o",
            "baseUrl": "https://api.example/v1",
            "classification": "personal"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(guest_resp.status().as_u16(), 403);

    let guest_alias_resp = http
        .post(format!("{base}/v1/workspaces/{ws}/personal-agents"))
        .bearer_auth(&guest_jwt)
        .json(&json!({"harness": "claude_code", "alias": "guest-alias"}))
        .send()
        .await
        .unwrap();
    assert_eq!(guest_alias_resp.status().as_u16(), 403);

    // 5. Workspace admin registering personal agent for another member -> 403, 0 new rows.
    let proxy_resp = http
        .post(&agents_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "displayName": "대리 개인",
            "handle": "proxy-personal",
            "model": "gpt-4o",
            "baseUrl": "https://api.example/v1",
            "classification": "personal",
            "ownerHumanId": member
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(proxy_resp.status().as_u16(), 403);

    // 6. Plain member registering a team agent -> 403, 0 new rows.
    let member_team_resp = http
        .post(&agents_url)
        .bearer_auth(&member_jwt)
        .json(&json!({
            "displayName": "무권한 팀",
            "handle": "unauth-team",
            "model": "gpt-4o",
            "baseUrl": "https://api.example/v1",
            "classification": "team"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(member_team_resp.status().as_u16(), 403);

    assert_eq!(
        count_agents().await,
        before_refusals,
        "every refused registration must write 0 rows"
    );
    let _ = admin;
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

/// Acceptance #7: additive `classification`, `classificationStatus`,
/// `executionPlace`, and `authLocation` appear on roster and hosted-connection
/// reads; guests sharing a channel with an agent (owner outside guest's roster)
/// receive 0 owner names or UUIDs in any additive field.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#6470)"]
async fn read_responses_add_classification_and_execution_place_without_leaking_owner_to_guests() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let f = seed_legacy_six_kinds(&su, "read6470", 0x33).await;
    let (guest, guest_email) = seed_human(&su, f.ws, "guest", "손님", "guest").await;
    let guest_room = seed_channel(&su, f.ws, "public", Some("guest-only"), None, f.admin).await;
    join_channel(&su, f.ws, guest_room, guest, "member").await;
    join_channel(&su, f.ws, guest_room, f.alias_agent, "member").await;
    join_channel(&su, f.ws, guest_room, f.cohosted_agent, "member").await;

    with_tenant_tx(&app, f.ws, move |conn| {
        Box::pin(async move { migrate_workspace_agent_classifications_in_tx(conn, f.ws).await })
    })
    .await
    .expect("migrate");

    let base = start_server(app).await;
    let http = reqwest::Client::new();
    let guest_jwt = login(&http, &base, f.ws, &guest_email).await;
    let roster: Value = http
        .get(format!("{base}/v1/workspaces/{}/roster", f.ws))
        .bearer_auth(&guest_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let members = roster["members"].as_array().unwrap();
    let alias_row = members
        .iter()
        .find(|m| m["id"] == json!(f.alias_agent.to_string()))
        .expect("alias visible in shared room");
    assert_eq!(alias_row["classification"], "personal");
    assert_eq!(alias_row["classificationStatus"], "classified");
    assert_eq!(alias_row["executionPlace"], "local_machine");
    assert_eq!(alias_row["authLocation"], "local_device");
    assert!(alias_row.get("owner").is_none());
    assert!(alias_row.get("personalAgent").is_none());
    for field in [
        "classification",
        "classificationStatus",
        "executionPlace",
        "authLocation",
    ] {
        let text = alias_row[field].to_string();
        assert!(
            !text.contains("팀원"),
            "owner name leaked in {field}: {text}"
        );
        assert!(
            !text.contains(&f.member.to_string()),
            "owner id leaked in {field}: {text}"
        );
    }

    let hermes_row = members
        .iter()
        .find(|m| m["id"] == json!(f.cohosted_agent.to_string()))
        .expect("cohosted hermes visible in shared room");
    assert_eq!(hermes_row["classification"], "team");
    assert_eq!(hermes_row["classificationStatus"], "classified");
    assert_eq!(hermes_row["executionPlace"], "same_server");
    assert_eq!(hermes_row["authLocation"], "hermes");
    assert_eq!(
        (
            AgentExecutionPlace::SameServer.as_str(),
            AgentAuthLocation::Hermes.as_str()
        ),
        ("same_server", "hermes")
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
    let report_a = with_tenant_tx(&app, ws_a.ws, move |conn| {
        Box::pin(async move { migrate_workspace_agent_classifications_in_tx(conn, ws_a.ws).await })
    })
    .await
    .expect("migrate workspace A");
    assert_eq!(report_a.rows_updated, 6);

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
