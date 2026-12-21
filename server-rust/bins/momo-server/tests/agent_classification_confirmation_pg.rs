//! Conformance suite for #7659 (아10 ② — 보류된 기존 에이전트의 공간 관리자 · 관리할 사람 공동 분류 확인).
//!
//! Covers ADR-0229 D1-2 · R01 · R02 · 「아10 · 분류 이관」 보류 줄 and ADR-0198 증보 3 D8.
//!
//! | test | acceptance covered | sabotage that makes it red |
//! |---|---|---|
//! | `bootstrap_lockdown_blocks_and_openapi_contract_stay_in_lockstep` | AC10 · AC11 (offline) | drift lockdown block across bootstrap role files or drop either OpenAPI route/schema |
//! | `list_and_confirm_enforce_five_negative_and_two_positive_callers_with_closed_reasons` (`#[ignore]`) | AC1 · AC7 | open pending list or confirm to other-ws admin, ordinary member, guest, agent bearer, or pure installation operator; or emit non-closed pending reason |
//! | `single_confirmation_and_mismatch_leave_agent_unchanged_and_matching_second_settles_once` (`#[ignore]`) | AC2 · AC3 · AC4 · AC5 | remove second-confirmation check in `evaluate_classification_settlement`, settle on mismatch, alter owner/billing/read snapshot while pending, or omit durable confirmation records |
//! | `ownerless_refuses_personal_and_team_without_promotion_history_refuses_revert` (`#[ignore]`) | AC6 | allow `personal` on `owner_human_id IS NULL` or allow `personal` confirmation on an already-settled `team` row |
//! | `duplicate_and_concurrent_confirmations_record_once_and_audit_once` (`#[ignore]`) | AC8 | drop idempotency check, drop `FOR UPDATE` / `AND classification_status = 'pending'`, or write >1 `agent.classification.settled` audit |
//! | `settlement_preserves_ids_and_invocation_scope_and_opens_mention_run_and_approval_guards` (`#[ignore]`) | AC9 | alter member/connection/message/DM/work_item IDs or `invocation_scope`, or fail to open mention/run/approval/personal-key guards after settlement |
//! | `confirmation_table_rls_returns_zero_rows_across_workspaces_and_adds_no_bypassrls_role` (`#[ignore]`) | AC10 | drop ENABLE/FORCE RLS or `ws_isolation` policy on `agent_classification_confirmation`, or add a new BYPASSRLS role |

mod common;

use common::{login, serve_state_with_connect_info, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent::{
    load_agent_read_facts_in_tx, ClassificationEvidence, ClassificationPendingReason,
    AUDIT_ACTION_AGENT_CLASSIFICATION_SETTLED, CODE_CLASSIFICATION_ALREADY_SETTLED,
    CODE_CLASSIFICATION_EVIDENCE_MISMATCH, CODE_CLASSIFICATION_OWNER_REQUIRED,
    CODE_CLASSIFICATION_PENDING, CODE_CLASSIFICATION_REVERT_NOT_ALLOWED,
    INVOCATION_SCOPE_OWNER_ONLY, INVOCATION_SCOPE_WORKSPACE,
};
use momo_db::sqlx;
use momo_db::tenant::with_tenant_tx;
use momo_db::PgPool;
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, SettingsConfig,
};
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_password, role_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Offline static contract tests (no DB required)
// ---------------------------------------------------------------------------

#[test]
fn bootstrap_lockdown_blocks_and_openapi_contract_stay_in_lockstep() {
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");

    let extract = |relative: &str| {
        let text = std::fs::read_to_string(root.join(relative))
            .unwrap_or_else(|err| panic!("read {relative}: {err}"));
        let begin = "-- BEGIN agent-classification-confirmation-lockdown";
        let end = "-- END agent-classification-confirmation-lockdown";
        assert_eq!(text.matches(begin).count(), 1, "{relative}: one BEGIN");
        assert_eq!(text.matches(end).count(), 1, "{relative}: one END");
        text[text.find(begin).unwrap()..text.find(end).unwrap() + end.len()].to_string()
    };

    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "bootstrap_roles.sql and bootstrap_runtime_roles.sql lockdown blocks must match"
    );
    assert!(dev.contains("agent_classification_confirmation"));
    assert!(
        dev.contains("REVOKE ALL ON TABLE public.agent_classification_confirmation FROM PUBLIC")
    );
    assert!(dev.contains("GRANT SELECT, INSERT, UPDATE ON TABLE public.agent_classification_confirmation TO momo_app"));

    let lockdown_spec = std::fs::read_to_string(root.join(
        "server-rust/bins/momo-notifier/tests/lockdown_tables.d/agent-classification-confirmation-lockdown.txt",
    ))
    .expect("read lockdown spec");
    assert!(lockdown_spec.contains("agent_classification_confirmation"));
    assert!(lockdown_spec
        .contains("allow agent_classification_confirmation momo_app SELECT,INSERT,UPDATE"));

    let openapi =
        std::fs::read_to_string(root.join("docs/api/openapi.yaml")).expect("read openapi");
    for needle in [
        "/v1/workspaces/{workspaceId}/agents/pending-classifications:",
        "operationId: listPendingAgentClassifications",
        "/v1/workspaces/{workspaceId}/agents/{agentId}/classification-confirmations:",
        "operationId: confirmAgentClassification",
        "PendingClassificationReason:",
        "ClassificationConfirmationEvidence:",
        "PendingClassificationListResponse:",
        "ConfirmAgentClassificationRequest:",
        "ConfirmAgentClassificationResponse:",
    ] {
        assert!(openapi.contains(needle), "openapi.yaml missing `{needle}`");
    }
    for reason in ClassificationPendingReason::ALL {
        assert!(
            openapi.contains(reason.as_str()),
            "openapi.yaml missing pending reason `{}`",
            reason.as_str()
        );
    }
    for ev in ClassificationEvidence::ALL {
        assert!(
            openapi.contains(ev.as_str()),
            "openapi.yaml missing evidence `{}`",
            ev.as_str()
        );
    }
}

// ---------------------------------------------------------------------------
// PG test helpers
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
    let email = format!("{handle}@cls7659.test");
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
    sqlx::query(
        "UPDATE channel_seq SET last_seq = GREATEST(last_seq, $3) \
          WHERE workspace_id = $1 AND channel_id = $2",
    )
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
    .bind(1_766_000_000_000i64 + seq)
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
) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO work_item \
           (workspace_id, number, home_channel_id, title, assignee_member_id, \
            doer_member_id, requested_by_member_id, on_behalf_of_member_id, created_by_member_id) \
         VALUES ($1, 1, $2, $3, $4, $5, $4, $4, $4) \
         RETURNING id",
    )
    .bind(ws)
    .bind(channel)
    .bind(title)
    .bind(assignee)
    .bind(doer_agent)
    .fetch_one(su)
    .await
    .expect("seed work_item")
}

#[allow(clippy::too_many_arguments)]
async fn seed_pending_agent(
    su: &PgPool,
    ws: Uuid,
    handle: &str,
    owner: Option<Uuid>,
    invocation_scope: &str,
    uses_owner_key: bool,
    pending_reason: Option<&str>,
    config: Value,
) -> (Uuid, String) {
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
    let (model, base_url) =
        if config.get("execution_mode").and_then(Value::as_str) == Some("hosted_dial_in") {
            ("hosted-agent", "https://hosted-agent.invalid/disabled")
        } else {
            ("gpt-4o-mini", "https://api.openai.com/v1")
        };
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, owner_human_id, config, \
            invocation_scope, uses_owner_key, classification_status, classification_pending_reason) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)",
    )
    .bind(id)
    .bind(ws)
    .bind(model)
    .bind(base_url)
    .bind(owner)
    .bind(config)
    .bind(invocation_scope)
    .bind(uses_owner_key)
    .bind(pending_reason)
    .execute(su)
    .await
    .expect("seed pending agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed agent workspace_membership");
    (id, full_handle)
}

async fn seed_classified_team_agent(su: &PgPool, ws: Uuid, handle: &str, owner: Uuid) -> Uuid {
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
    .expect("seed classified team member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, owner_human_id, config, \
            invocation_scope, classification, classification_status, classification_source, \
            co_managing_owner_id, classified_at) \
         VALUES ($1, $2, 'gpt-4o-mini', 'https://api.openai.com/v1', $3, '{}'::jsonb, \
                 'workspace', 'team', 'classified', 'team_registration', $3, NOW())",
    )
    .bind(id)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed classified team agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed classified team workspace_membership");
    id
}

async fn bearer_for_agent(su: &PgPool, ws: Uuid, agent: Uuid) -> String {
    let token = format!(
        "momo_agent_v1.{}.{}{}",
        ws.hyphenated(),
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'cls7659-test')",
    )
    .bind(ws)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

async fn seed_personal_key(su: &PgPool, ws: Uuid, owner: Uuid, issued_by: Uuid) {
    // 64 lowercase hex chars matching `personal_provider_link_fp_ck` and unique across
    // repeated runs against the same DB (`personal_provider_link_fp_active_uk`).
    let fingerprint = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO personal_provider_link \
           (workspace_id, owner_member_id, format, base_url, bearer_ciphertext, \
            key_fingerprint, issued_by) \
         VALUES ($1, $2, 'openai', 'https://api.openai.com/v1', $3, $4, $5)",
    )
    .bind(ws)
    .bind(owner)
    .bind(vec![1u8, 2, 3, 4])
    .bind(&fingerprint)
    .bind(issued_by)
    .execute(su)
    .await
    .expect("seed personal_provider_link");
}

async fn start_test_server(app: PgPool, operator_emails: Vec<String>) -> String {
    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_settings(SettingsConfig {
        platform_admin_emails: operator_emails,
        environment: "local".to_string(),
        ..SettingsConfig::default()
    })
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: "cls7659-gateway-secret".to_string(),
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
    serve_state_with_connect_info(state).await
}

// ---------------------------------------------------------------------------
// AC1 · AC7: List visibility, closed reasons, 5 negative + 2 positive callers
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires PostgreSQL; run with --ignored"]
async fn list_and_confirm_enforce_five_negative_and_two_positive_callers_with_closed_reasons() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;

    let ws_a = seed_workspace(&su, "cls7659-a").await;
    let ws_b = seed_workspace(&su, "cls7659-b").await;

    let (_admin_a, admin_a_email) = seed_human(&su, ws_a, "owner", "관리자A", "admin-a").await;
    let (manager_a, manager_a_email) = seed_human(&su, ws_a, "member", "담당자A", "mgr-a").await;
    let (_plain_member, plain_member_email) =
        seed_human(&su, ws_a, "member", "일반멤버", "plain").await;
    let (guest_a, guest_a_email) = seed_human(&su, ws_a, "guest", "게스트", "guest").await;
    let (_other_ws_admin, other_ws_admin_email) =
        seed_human(&su, ws_b, "owner", "타공간관리자", "admin-b").await;
    let (_pure_op_other_ws, pure_op_other_ws_email) =
        seed_human(&su, ws_b, "owner", "운영자타공간", "op-b").await;
    let (_pure_op_member, pure_op_member_email) =
        seed_human(&su, ws_a, "member", "운영자일반멤버", "op-mem").await;

    // Pending row 1: designated manager = manager_a, NULL pending reason in DB (must project closed `missing_evidence`).
    let (agent_mgr, _) = seed_pending_agent(
        &su,
        ws_a,
        "pend-mgr",
        Some(manager_a),
        INVOCATION_SCOPE_OWNER_ONLY,
        true,
        None,
        json!({}),
    )
    .await;
    // Pending row 2: ownerless with `missing_owner`.
    let (agent_ownerless, _) = seed_pending_agent(
        &su,
        ws_a,
        "pend-noowner",
        None,
        INVOCATION_SCOPE_WORKSPACE,
        false,
        Some("missing_owner"),
        json!({}),
    )
    .await;
    // Pending row 3: owner_human_id points to a guest (must NOT allow guest to view or confirm!).
    let (agent_guest_owner, _) = seed_pending_agent(
        &su,
        ws_a,
        "pend-guest",
        Some(guest_a),
        INVOCATION_SCOPE_OWNER_ONLY,
        true,
        Some("owner_mismatch"),
        json!({}),
    )
    .await;

    let agent_bearer = bearer_for_agent(&su, ws_a, agent_mgr).await;

    let base = start_test_server(
        app.clone(),
        vec![
            pure_op_other_ws_email.to_ascii_lowercase(),
            pure_op_member_email.to_ascii_lowercase(),
        ],
    )
    .await;
    let http = reqwest::Client::new();

    let admin_jwt = login(&http, &base, ws_a, &admin_a_email).await;
    let manager_jwt = login(&http, &base, ws_a, &manager_a_email).await;
    let plain_jwt = login(&http, &base, ws_a, &plain_member_email).await;
    let guest_jwt = login(&http, &base, ws_a, &guest_a_email).await;
    let other_ws_admin_jwt = login(&http, &base, ws_b, &other_ws_admin_email).await;
    let pure_op_other_ws_jwt = login(&http, &base, ws_b, &pure_op_other_ws_email).await;
    let pure_op_member_jwt = login(&http, &base, ws_a, &pure_op_member_email).await;

    let list_url = format!("{base}/v1/workspaces/{ws_a}/agents/pending-classifications");
    let confirm_mgr_url =
        format!("{base}/v1/workspaces/{ws_a}/agents/{agent_mgr}/classification-confirmations");

    // --- Five negative callers (plus both operator-only shapes): ALL refused with 403 and 0 writes ---
    for (label, token) in [
        ("1. other workspace admin", &other_ws_admin_jwt),
        ("2. ordinary non-designated member", &plain_jwt),
        ("3. guest (even if owner_human_id)", &guest_jwt),
        ("4. agent itself", &agent_bearer),
        (
            "5a. installation operator (other ws)",
            &pure_op_other_ws_jwt,
        ),
        (
            "5b. installation operator (plain member in ws)",
            &pure_op_member_jwt,
        ),
    ] {
        let list_resp = http.get(&list_url).bearer_auth(token).send().await.unwrap();
        assert_eq!(
            list_resp.status().as_u16(),
            403,
            "negative caller `{label}` GET list must be 403"
        );
        let confirm_resp = http
            .post(&confirm_mgr_url)
            .bearer_auth(token)
            .json(&json!({
                "classification": "personal",
                "evidence": "legacy_assigned_key"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            confirm_resp.status().as_u16(),
            403,
            "negative caller `{label}` POST confirm must be 403"
        );
    }

    // Zero confirmation rows written by any of the refused callers.
    let conf_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_classification_confirmation WHERE workspace_id = $1",
    )
    .bind(ws_a)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(conf_count, 0, "0 confirmations written by refused callers");

    // --- Positive caller 1: workspace admin sees all 3 pending rows with closed reasons ---
    let admin_list_resp = http
        .get(&list_url)
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(admin_list_resp.status().as_u16(), 200);
    assert_eq!(
        admin_list_resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let admin_list: Value = admin_list_resp.json().await.unwrap();
    let admin_items = admin_list["items"].as_array().unwrap();
    assert_eq!(admin_items.len(), 3);
    for item in admin_items {
        let reason = item["pendingReason"]
            .as_str()
            .expect("closed pendingReason");
        assert!(
            ClassificationPendingReason::parse(reason).is_some(),
            "pendingReason must be closed: got `{reason}`"
        );
    }
    let mgr_item = admin_items
        .iter()
        .find(|i| i["agentId"] == agent_mgr.to_string())
        .unwrap();
    assert_eq!(mgr_item["pendingReason"], "missing_evidence");
    assert_eq!(mgr_item["canSetPersonal"], true);
    let ownerless_item = admin_items
        .iter()
        .find(|i| i["agentId"] == agent_ownerless.to_string())
        .unwrap();
    assert_eq!(ownerless_item["pendingReason"], "missing_owner");
    assert_eq!(ownerless_item["canSetPersonal"], false);
    let guest_owned_item = admin_items
        .iter()
        .find(|i| i["agentId"] == agent_guest_owner.to_string())
        .unwrap();
    assert_eq!(guest_owned_item["canSetPersonal"], false);

    // --- Positive caller 2: designated manager sees ONLY their own pending row (0 others) ---
    let mgr_list_resp = http
        .get(&list_url)
        .bearer_auth(&manager_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(mgr_list_resp.status().as_u16(), 200);
    let mgr_list: Value = mgr_list_resp.json().await.unwrap();
    let mgr_items = mgr_list["items"].as_array().unwrap();
    assert_eq!(mgr_items.len(), 1);
    assert_eq!(mgr_items[0]["agentId"], agent_mgr.to_string());

    // Designated manager cannot confirm an agent they are NOT designated for.
    let other_confirm = http
        .post(format!(
            "{base}/v1/workspaces/{ws_a}/agents/{agent_ownerless}/classification-confirmations"
        ))
        .bearer_auth(&manager_jwt)
        .json(&json!({
            "classification": "team",
            "evidence": "legacy_team_registration"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(other_confirm.status().as_u16(), 403);
}

// ---------------------------------------------------------------------------
// AC2 · AC3 · AC4 · AC5: 1-person 0-change, mismatch stays pending,
// before/after read identity, matching 2nd settles once
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires PostgreSQL; run with --ignored"]
async fn single_confirmation_and_mismatch_leave_agent_unchanged_and_matching_second_settles_once() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "cls7659-flow").await;

    let (admin, admin_email) = seed_human(&su, ws, "owner", "관리자", "admin").await;
    let (manager, manager_email) = seed_human(&su, ws, "member", "담당자", "mgr").await;
    let room = seed_channel(&su, ws, "public", Some("flow-room"), None, admin).await;
    join_channel(&su, ws, room, admin, "owner").await;
    join_channel(&su, ws, room, manager, "member").await;

    let (agent_id, _) = seed_pending_agent(
        &su,
        ws,
        "pend-flow",
        Some(manager),
        INVOCATION_SCOPE_OWNER_ONLY,
        true,
        Some("proxy_registration"),
        json!({}),
    )
    .await;
    join_channel(&su, ws, room, agent_id, "member").await;
    seed_personal_key(&su, ws, manager, manager).await;

    let base = start_test_server(app.clone(), vec![]).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let manager_jwt = login(&http, &base, ws, &manager_email).await;

    // Baseline read snapshot before any confirmation (AC5).
    let roster_url = format!("{base}/v1/workspaces/{ws}/roster");
    let roster_before: Value = http
        .get(&roster_url)
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let facts_before = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { load_agent_read_facts_in_tx(conn, ws, &[agent_id]).await })
    })
    .await
    .unwrap();
    let xmin_before: String = sqlx::query_scalar(
        "SELECT xmin::text FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();

    let confirm_url =
        format!("{base}/v1/workspaces/{ws}/agents/{agent_id}/classification-confirmations");

    // Smuggling ownerHumanId must fail closed (AC5: 0 new owner assignment).
    let smuggle = http
        .post(&confirm_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "classification": "personal",
            "evidence": "legacy_assigned_key",
            "ownerHumanId": admin,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(smuggle.status().as_u16(), 422);

    // Mismatched (classification, evidence) pair -> 400 closed code.
    let bad_pair = http
        .post(&confirm_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "classification": "personal",
            "evidence": "legacy_team_registration",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_pair.status().as_u16(), 400);
    let bad_pair_body: Value = bad_pair.json().await.unwrap();
    assert_eq!(
        bad_pair_body["error"]["code"],
        CODE_CLASSIFICATION_EVIDENCE_MISMATCH
    );

    // 1) Admin submits FIRST confirmation alone (AC3: 0 changes to agent, 0 audits, billing still blocked).
    let first_resp = http
        .post(&confirm_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "classification": "personal",
            "evidence": "legacy_assigned_key",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(first_resp.status().as_u16(), 200);
    let first_body: Value = first_resp.json().await.unwrap();
    assert_eq!(first_body["settled"], false);
    assert_eq!(first_body["changed"], true);
    assert_eq!(first_body["classificationStatus"], "pending");
    assert_eq!(first_body["classification"], Value::Null);
    assert_eq!(first_body["confirmationState"], "awaiting_second");
    assert_eq!(first_body["confirmations"].as_array().unwrap().len(), 1);

    // Agent row xmin & fields completely untouched after 1st confirmation!
    let xmin_after_first: String = sqlx::query_scalar(
        "SELECT xmin::text FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        xmin_after_first, xmin_before,
        "agent row MUST NOT be updated after a single confirmation"
    );
    let settled_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(ws)
    .bind(AUDIT_ACTION_AGENT_CLASSIFICATION_SETTLED)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        settled_audits, 0,
        "0 settlement audits after 1st confirmation"
    );

    // Personal billing door still blocked while pending (AC5).
    let run_while_pending = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/channels/{room}/agent-runs"
        ))
        .bearer_auth(&manager_jwt)
        .json(&json!({
            "agent_member_id": agent_id,
            "client_run_id": Uuid::new_v4(),
            "input": {"type": "work", "title": "t", "brief": "b"},
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(run_while_pending.status().as_u16(), 409);
    let run_err: Value = run_while_pending.json().await.unwrap();
    assert_eq!(run_err["error"]["code"], CODE_CLASSIFICATION_PENDING);

    // Read results before vs after 1st confirmation are identical (AC5).
    let roster_after_first: Value = http
        .get(&roster_url)
        .bearer_auth(&admin_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(roster_after_first, roster_before);
    let facts_after_first = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { load_agent_read_facts_in_tx(conn, ws, &[agent_id]).await })
    })
    .await
    .unwrap();
    assert_eq!(facts_after_first, facts_before);

    // 2) Designated manager submits a DIFFERENT classification -> stays pending, 0 changes (AC4).
    let conflict_resp = http
        .post(&confirm_url)
        .bearer_auth(&manager_jwt)
        .json(&json!({
            "classification": "team",
            "evidence": "legacy_team_registration",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(conflict_resp.status().as_u16(), 200);
    let conflict_body: Value = conflict_resp.json().await.unwrap();
    assert_eq!(conflict_body["settled"], false);
    assert_eq!(conflict_body["classificationStatus"], "pending");
    assert_eq!(conflict_body["confirmationState"], "conflicting");
    assert_eq!(conflict_body["confirmations"].as_array().unwrap().len(), 2);

    // Also test same classification (`personal`), DIFFERENT evidence (`legacy_personal_alias`) -> still conflicting!
    let ev_conflict_resp = http
        .post(&confirm_url)
        .bearer_auth(&manager_jwt)
        .json(&json!({
            "classification": "personal",
            "evidence": "legacy_personal_alias",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_conflict_resp.status().as_u16(), 200);
    let ev_conflict_body: Value = ev_conflict_resp.json().await.unwrap();
    assert_eq!(ev_conflict_body["settled"], false);
    assert_eq!(ev_conflict_body["classificationStatus"], "pending");
    assert_eq!(ev_conflict_body["confirmationState"], "conflicting");

    let xmin_after_conflict: String = sqlx::query_scalar(
        "SELECT xmin::text FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        xmin_after_conflict, xmin_before,
        "agent row MUST NOT be updated while confirmations conflict"
    );

    // 3) Designated manager aligns on the exact same (personal, legacy_assigned_key) -> settles ONCE! (AC2 · AC3)
    let settle_resp = http
        .post(&confirm_url)
        .bearer_auth(&manager_jwt)
        .json(&json!({
            "classification": "personal",
            "evidence": "legacy_assigned_key",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(settle_resp.status().as_u16(), 200);
    let settle_body: Value = settle_resp.json().await.unwrap();
    assert_eq!(settle_body["settled"], true);
    assert_eq!(settle_body["changed"], true);
    assert_eq!(settle_body["classification"], "personal");
    assert_eq!(settle_body["classificationStatus"], "classified");
    assert_eq!(settle_body["classificationSource"], "legacy_assigned_key");
    assert_eq!(settle_body["pendingReason"], Value::Null);
    assert_eq!(settle_body["coManagingOwnerId"], Value::Null);
    assert_eq!(settle_body["confirmationState"], "settled");
    let confs = settle_body["confirmations"].as_array().unwrap();
    assert_eq!(confs.len(), 2);
    assert!(confs.iter().any(|c| {
        c["role"] == "workspace_admin"
            && c["confirmedByMemberId"] == admin.to_string()
            && c["evidence"] == "legacy_assigned_key"
            && c["confirmedAtMs"].as_i64().unwrap() > 0
    }));
    assert!(confs.iter().any(|c| {
        c["role"] == "designated_manager"
            && c["confirmedByMemberId"] == manager.to_string()
            && c["evidence"] == "legacy_assigned_key"
            && c["confirmedAtMs"].as_i64().unwrap() > 0
    }));

    // Exactly 1 settlement audit row written.
    let settled_audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2 AND subject_member_id = $3",
    )
    .bind(ws)
    .bind(AUDIT_ACTION_AGENT_CLASSIFICATION_SETTLED)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(settled_audits, 1);

    // Reverse order test (manager first -> admin second) settling as Team with co_managing_owner_id = manager!
    let (team_agent, _) = seed_pending_agent(
        &su,
        ws,
        "pend-team-rev",
        Some(manager),
        INVOCATION_SCOPE_WORKSPACE,
        false,
        Some("non_admin_team_evidence"),
        json!({}),
    )
    .await;
    let rev_url =
        format!("{base}/v1/workspaces/{ws}/agents/{team_agent}/classification-confirmations");
    let m_first: Value = http
        .post(&rev_url)
        .bearer_auth(&manager_jwt)
        .json(&json!({
            "classification": "team",
            "evidence": "legacy_team_registration",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(m_first["settled"], false);
    let a_second: Value = http
        .post(&rev_url)
        .bearer_auth(&admin_jwt)
        .json(&json!({
            "classification": "team",
            "evidence": "legacy_team_registration",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(a_second["settled"], true);
    assert_eq!(a_second["classification"], "team");
    assert_eq!(a_second["coManagingOwnerId"], manager.to_string());
}

// ---------------------------------------------------------------------------
// AC6: Ownerless refuses personal; team without promotion history refuses revert
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires PostgreSQL; run with --ignored"]
async fn ownerless_refuses_personal_and_team_without_promotion_history_refuses_revert() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "cls7659-ac6").await;

    let (admin_a, admin_a_email) = seed_human(&su, ws, "owner", "관리자1", "adm1").await;
    let (_admin_b, admin_b_email) = seed_human(&su, ws, "admin", "관리자2", "adm2").await;

    let (ownerless_agent, _) = seed_pending_agent(
        &su,
        ws,
        "pend-no-owner",
        None,
        INVOCATION_SCOPE_WORKSPACE,
        false,
        Some("missing_owner"),
        json!({}),
    )
    .await;
    let settled_team_agent = seed_classified_team_agent(&su, ws, "team-direct", admin_a).await;

    let base = start_test_server(app.clone(), vec![]).await;
    let http = reqwest::Client::new();
    let admin_a_jwt = login(&http, &base, ws, &admin_a_email).await;
    let admin_b_jwt = login(&http, &base, ws, &admin_b_email).await;

    // 1) Ownerless pending row refuses `personal` with 409 classification_owner_required & 0 writes.
    let ownerless_url =
        format!("{base}/v1/workspaces/{ws}/agents/{ownerless_agent}/classification-confirmations");
    let resp = http
        .post(&ownerless_url)
        .bearer_auth(&admin_a_jwt)
        .json(&json!({
            "classification": "personal",
            "evidence": "legacy_personal_alias",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 409);
    let err_body: Value = resp.json().await.unwrap();
    assert_eq!(
        err_body["error"]["code"],
        CODE_CLASSIFICATION_OWNER_REQUIRED
    );

    let confs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_classification_confirmation \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(ownerless_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(confs, 0);

    // Ownerless pending row CAN settle as `team` via 2 distinct admins (1 admin alone stays pending).
    let t1: Value = http
        .post(&ownerless_url)
        .bearer_auth(&admin_a_jwt)
        .json(&json!({
            "classification": "team",
            "evidence": "legacy_cohosted_hermes",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(t1["settled"], false);
    let t2: Value = http
        .post(&ownerless_url)
        .bearer_auth(&admin_b_jwt)
        .json(&json!({
            "classification": "team",
            "evidence": "legacy_cohosted_hermes",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(t2["settled"], true);
    assert_eq!(t2["classification"], "team");
    assert_eq!(t2["coManagingOwnerId"], Value::Null);

    // 2) Already-classified `team` agent without promotion history refuses `personal` revert (409).
    let team_url = format!(
        "{base}/v1/workspaces/{ws}/agents/{settled_team_agent}/classification-confirmations"
    );
    let revert_resp = http
        .post(&team_url)
        .bearer_auth(&admin_a_jwt)
        .json(&json!({
            "classification": "personal",
            "evidence": "legacy_assigned_key",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(revert_resp.status().as_u16(), 409);
    let revert_body: Value = revert_resp.json().await.unwrap();
    assert_eq!(
        revert_body["error"]["code"],
        CODE_CLASSIFICATION_REVERT_NOT_ALLOWED
    );

    // Also attempting another `team` confirmation on an already-settled row without prior replay returns 409 already_settled.
    let dup_team = http
        .post(&team_url)
        .bearer_auth(&admin_a_jwt)
        .json(&json!({
            "classification": "team",
            "evidence": "legacy_team_registration",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(dup_team.status().as_u16(), 409);
    let dup_body: Value = dup_team.json().await.unwrap();
    assert_eq!(
        dup_body["error"]["code"],
        CODE_CLASSIFICATION_ALREADY_SETTLED
    );

    let (cls, status): (Option<String>, String) = sqlx::query_as(
        "SELECT classification, classification_status FROM agent \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(settled_team_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(cls.as_deref(), Some("team"));
    assert_eq!(status, "classified");
}

// ---------------------------------------------------------------------------
// AC8: Duplicate send -> 1 record; concurrent confirmations -> settled once, 1 audit
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires PostgreSQL; run with --ignored"]
async fn duplicate_and_concurrent_confirmations_record_once_and_audit_once() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "cls7659-ac8").await;

    let (_admin, admin_email) = seed_human(&su, ws, "owner", "관리자", "adm").await;
    let (manager, manager_email) = seed_human(&su, ws, "member", "담당자", "mgr").await;

    let (agent_id, _) = seed_pending_agent(
        &su,
        ws,
        "pend-race",
        Some(manager),
        INVOCATION_SCOPE_WORKSPACE,
        false,
        Some("missing_evidence"),
        json!({}),
    )
    .await;

    let base = start_test_server(app.clone(), vec![]).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let manager_jwt = login(&http, &base, ws, &manager_email).await;
    let url = format!("{base}/v1/workspaces/{ws}/agents/{agent_id}/classification-confirmations");
    let body = json!({
        "classification": "team",
        "evidence": "legacy_team_registration",
    });

    // Duplicate sequential send by admin -> 1 record, 2nd returns changed=false.
    let a1: Value = http
        .post(&url)
        .bearer_auth(&admin_jwt)
        .json(&body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let a2: Value = http
        .post(&url)
        .bearer_auth(&admin_jwt)
        .json(&body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(a1["changed"], true);
    assert_eq!(a2["changed"], false);
    assert_eq!(a2["settled"], false);
    let conf_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_classification_confirmation \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(conf_count, 1, "duplicate confirmation must leave 1 record");

    // Two concurrent identical requests from the second confirmer race to settle.
    let (r1, r2) = tokio::join!(
        http.post(&url).bearer_auth(&manager_jwt).json(&body).send(),
        http.post(&url).bearer_auth(&manager_jwt).json(&body).send(),
    );
    let r1 = r1.unwrap();
    let r2 = r2.unwrap();
    assert_eq!(r1.status().as_u16(), 200);
    assert_eq!(r2.status().as_u16(), 200);
    let b1: Value = r1.json().await.unwrap();
    let b2: Value = r2.json().await.unwrap();
    assert_eq!(b1["settled"], true);
    assert_eq!(b2["settled"], true);
    // Exactly one of the two concurrent requests transitioned the row.
    assert_ne!(
        b1["changed"].as_bool().unwrap(),
        b2["changed"].as_bool().unwrap(),
        "exactly one concurrent request must report changed=true"
    );

    // Exactly 2 confirmation records and 1 settlement audit.
    let conf_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_classification_confirmation \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(conf_count, 2);

    let audit_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 AND subject_member_id = $3",
    )
    .bind(ws)
    .bind(AUDIT_ACTION_AGENT_CLASSIFICATION_SETTLED)
    .bind(agent_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(audit_count, 1, "settlement writes exactly 1 audit entry");

    // Simultaneous admin + manager race on a second pending agent also settles once with 1 audit.
    let (agent_2, _) = seed_pending_agent(
        &su,
        ws,
        "pend-race2",
        Some(manager),
        INVOCATION_SCOPE_WORKSPACE,
        false,
        Some("conflicting_signals"),
        json!({}),
    )
    .await;
    let url2 = format!("{base}/v1/workspaces/{ws}/agents/{agent_2}/classification-confirmations");
    let (s1, s2) = tokio::join!(
        http.post(&url2).bearer_auth(&admin_jwt).json(&body).send(),
        http.post(&url2)
            .bearer_auth(&manager_jwt)
            .json(&body)
            .send(),
    );
    assert_eq!(s1.unwrap().status().as_u16(), 200);
    assert_eq!(s2.unwrap().status().as_u16(), 200);

    let audit_count_2: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = $2 AND subject_member_id = $3",
    )
    .bind(ws)
    .bind(AUDIT_ACTION_AGENT_CLASSIFICATION_SETTLED)
    .bind(agent_2)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(audit_count_2, 1);
}

// ---------------------------------------------------------------------------
// AC9: IDs + invocation_scope preserved; mention, run, approval guards open
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires PostgreSQL; run with --ignored"]
async fn settlement_preserves_ids_and_invocation_scope_and_opens_mention_run_and_approval_guards() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let ws = seed_workspace(&su, "cls7659-ac9").await;

    let (admin, admin_email) = seed_human(&su, ws, "owner", "관리자", "adm").await;
    let (manager, manager_email) = seed_human(&su, ws, "member", "담당자", "mgr").await;
    let (teammate, _) = seed_human(&su, ws, "member", "동료", "mate").await;
    let room = seed_channel(&su, ws, "public", Some("ac9-room"), None, admin).await;
    join_channel(&su, ws, room, admin, "owner").await;
    join_channel(&su, ws, room, manager, "member").await;
    join_channel(&su, ws, room, teammate, "member").await;

    // A) Pending `owner_only` + `uses_owner_key` agent (tests mention + work run + personal key guards).
    let (key_agent, key_handle) = seed_pending_agent(
        &su,
        ws,
        "ac9-keybot",
        Some(manager),
        INVOCATION_SCOPE_OWNER_ONLY,
        true,
        Some("missing_evidence"),
        json!({}),
    )
    .await;
    join_channel(&su, ws, room, key_agent, "member").await;
    seed_personal_key(&su, ws, manager, manager).await;
    let old_msg_id = seed_message(&su, ws, room, 1, key_agent, "이전 글").await;
    let key_dm_id = seed_channel(
        &su,
        ws,
        "dm",
        None,
        Some(&format!("dm7659-k-{}", Uuid::new_v4().simple())),
        manager,
    )
    .await;
    join_channel(&su, ws, key_dm_id, manager, "member").await;
    join_channel(&su, ws, key_dm_id, key_agent, "member").await;
    let work_item_id = seed_work_item(&su, ws, room, manager, key_agent, "기존 일감").await;

    // B) Pending `workspace` hosted agent (tests DM approval guard).
    let (hosted_agent, _) = seed_pending_agent(
        &su,
        ws,
        "ac9-hosted",
        Some(manager),
        INVOCATION_SCOPE_WORKSPACE,
        false,
        Some("non_admin_team_evidence"),
        json!({"execution_mode": "hosted_dial_in"}),
    )
    .await;
    let conn_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, created_by, confirmed_by, confirmed_at, \
            pairing_challenge_hash, pairing_expires_at, pairing_consumed_at, detected_at, detected_by) \
         VALUES ($1, $2, $3, 'detected', $4, $4, now(), \
                 digest('pair-7659', 'sha256'), now() + interval '1 hour', now(), now(), $4)",
    )
    .bind(conn_id)
    .bind(ws)
    .bind(hosted_agent)
    .bind(manager)
    .execute(&su)
    .await
    .unwrap();
    let hosted_dm_id = seed_channel(
        &su,
        ws,
        "dm",
        None,
        Some(&format!("dm7659-h-{}", Uuid::new_v4().simple())),
        teammate,
    )
    .await;
    join_channel(&su, ws, hosted_dm_id, teammate, "member").await;
    join_channel(&su, ws, hosted_dm_id, hosted_agent, "member").await;

    let base = start_test_server(app.clone(), vec![]).await;
    let http = reqwest::Client::new();
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let manager_jwt = login(&http, &base, ws, &manager_email).await;

    // --- Before settlement: mention, run, and approval are ALL blocked by CODE_CLASSIFICATION_PENDING ---
    let dm_approval_url = format!(
        "{base}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/dm-approvals/{hosted_dm_id}"
    );
    let pre_dm = http
        .put(&dm_approval_url)
        .bearer_auth(&manager_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(pre_dm.status().as_u16(), 409);
    assert_eq!(
        pre_dm.json::<Value>().await.unwrap()["error"]["code"],
        CODE_CLASSIFICATION_PENDING
    );

    let worker = momo_test_support::momo_worker_pool().await;
    let pre_key = with_tenant_tx(&worker, ws, move |conn| {
        Box::pin(async move { momo_settings::read_owner_key_for_agent(conn, ws, key_agent).await })
    })
    .await
    .unwrap();
    assert!(
        pre_key.is_none(),
        "pending row must never read owner personal API key"
    );

    let runs_url = format!("{base}/v1/workspaces/{ws}/channels/{room}/agent-runs");
    let pre_run = http
        .post(&runs_url)
        .bearer_auth(&manager_jwt)
        .json(&json!({
            "agent_member_id": key_agent,
            "client_run_id": Uuid::new_v4(),
            "input": {"type": "work", "title": "전", "brief": "보류 중 거절"},
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(pre_run.status().as_u16(), 409);
    assert_eq!(
        pre_run.json::<Value>().await.unwrap()["error"]["code"],
        CODE_CLASSIFICATION_PENDING
    );

    let send_url = format!("{base}/v1/workspaces/{ws}/channels/{room}/messages");
    let pre_mention = http
        .post(&send_url)
        .bearer_auth(&manager_jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{key_handle} 보류중"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(pre_mention.status().as_u16(), 201);
    let pre_runs_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM agent_run WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(pre_runs_count, 0, "pending mention must create 0 runs");

    // --- Jointly confirm BOTH agents through the new API ---
    for (agent, cls, ev) in [
        (key_agent, "personal", "legacy_assigned_key"),
        (hosted_agent, "team", "legacy_team_hosted"),
    ] {
        let confirm_url =
            format!("{base}/v1/workspaces/{ws}/agents/{agent}/classification-confirmations");
        let payload = json!({ "classification": cls, "evidence": ev });
        let r1 = http
            .post(&confirm_url)
            .bearer_auth(&admin_jwt)
            .json(&payload)
            .send()
            .await
            .unwrap();
        assert_eq!(r1.status().as_u16(), 200);
        let r2: Value = http
            .post(&confirm_url)
            .bearer_auth(&manager_jwt)
            .json(&payload)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r2["settled"], true);
    }

    // --- Verify member, connection, message, DM, work_item IDs & invocation_scope are unchanged ---
    let (key_scope, key_owner): (String, Option<Uuid>) = sqlx::query_as(
        "SELECT invocation_scope, owner_human_id FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(key_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(key_scope, INVOCATION_SCOPE_OWNER_ONLY);
    assert_eq!(key_owner, Some(manager));

    let hosted_scope: String = sqlx::query_scalar(
        "SELECT invocation_scope FROM agent WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(hosted_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(hosted_scope, INVOCATION_SCOPE_WORKSPACE);

    assert_eq!(
        sqlx::query_scalar::<_, Uuid>(
            "SELECT agent_member_id FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws)
        .bind(conn_id)
        .fetch_one(&su)
        .await
        .unwrap(),
        hosted_agent
    );
    assert_eq!(
        sqlx::query_scalar::<_, Uuid>(
            "SELECT author_member_id FROM message WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws)
        .bind(old_msg_id)
        .fetch_one(&su)
        .await
        .unwrap(),
        key_agent
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM membership WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
        )
        .bind(ws)
        .bind(key_dm_id)
        .bind(key_agent)
        .fetch_one(&su)
        .await
        .unwrap(),
        1
    );
    assert_eq!(
        sqlx::query_scalar::<_, Uuid>(
            "SELECT doer_member_id FROM work_item WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws)
        .bind(work_item_id)
        .fetch_one(&su)
        .await
        .unwrap(),
        key_agent
    );

    // --- After settlement: approval, personal key, run, and mention ALL open (positive controls!) ---
    let post_dm = http
        .put(&dm_approval_url)
        .bearer_auth(&manager_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(post_dm.status().as_u16(), 200, "approval guard must open");

    let post_key = with_tenant_tx(&worker, ws, move |conn| {
        Box::pin(async move { momo_settings::read_owner_key_for_agent(conn, ws, key_agent).await })
    })
    .await
    .unwrap();
    assert!(
        post_key.is_some(),
        "settled personal agent must read owner personal API key"
    );

    let post_run = http
        .post(&runs_url)
        .bearer_auth(&manager_jwt)
        .json(&json!({
            "agent_member_id": key_agent,
            "client_run_id": Uuid::new_v4(),
            "input": {"type": "work", "title": "후", "brief": "분류 확정 뒤 허용"},
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_run.status().as_u16(), 201, "run guard must open");

    let post_mention = http
        .post(&send_url)
        .bearer_auth(&manager_jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{key_handle} 확정됨"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_mention.status().as_u16(), 201);
    let post_runs_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM agent_run WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(
        post_runs_count >= 2,
        "both work run and mention must create runs after settlement (got {post_runs_count})"
    );
}

// ---------------------------------------------------------------------------
// AC10: RLS cross-workspace returns 0 rows and zero new BYPASSRLS roles
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires PostgreSQL; run with --ignored"]
async fn confirmation_table_rls_returns_zero_rows_across_workspaces_and_adds_no_bypassrls_role() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;

    let ws_a = seed_workspace(&su, "cls7659-rls-a").await;
    let ws_b = seed_workspace(&su, "cls7659-rls-b").await;

    let (admin_a, _) = seed_human(&su, ws_a, "owner", "관리자A", "adm-a").await;
    let (agent_a, _) = seed_pending_agent(
        &su,
        ws_a,
        "rls-agent",
        Some(admin_a),
        INVOCATION_SCOPE_WORKSPACE,
        false,
        Some("missing_evidence"),
        json!({}),
    )
    .await;

    // Seed one confirmation row in workspace A.
    sqlx::query(
        "INSERT INTO agent_classification_confirmation \
           (workspace_id, agent_member_id, confirmation_role, confirmed_by_member_id, \
            proposed_classification, evidence_code) \
         VALUES ($1, $2, 'workspace_admin', $3, 'team', 'legacy_team_registration')",
    )
    .bind(ws_a)
    .bind(agent_a)
    .bind(admin_a)
    .execute(&su)
    .await
    .unwrap();

    // Positive control: momo_app with app.workspace_id = ws_a sees 1 row.
    let count_a: i64 = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar(
                "SELECT count(*) FROM agent_classification_confirmation WHERE agent_member_id = $1",
            )
            .bind(agent_a)
            .fetch_one(&mut *conn)
            .await
            .map_err(Into::into)
        })
    })
    .await
    .unwrap();
    assert_eq!(count_a, 1);

    // Negative control: momo_app with app.workspace_id = ws_b sees 0 rows.
    let count_b: i64 = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar(
                "SELECT count(*) FROM agent_classification_confirmation WHERE agent_member_id = $1",
            )
            .bind(agent_a)
            .fetch_one(&mut *conn)
            .await
            .map_err(Into::into)
        })
    })
    .await
    .unwrap();
    assert_eq!(count_b, 0, "other workspace session must read 0 rows");

    // Negative control: cross-workspace INSERT fails under RLS WITH CHECK.
    let cross_insert = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO agent_classification_confirmation \
                   (workspace_id, agent_member_id, confirmation_role, confirmed_by_member_id, \
                    proposed_classification, evidence_code) \
                 VALUES ($1, $2, 'designated_manager', $3, 'team', 'legacy_team_registration')",
            )
            .bind(ws_a)
            .bind(agent_a)
            .bind(admin_a)
            .execute(&mut *conn)
            .await
            .map_err(Into::into)
        })
    })
    .await;
    assert!(
        cross_insert.is_err(),
        "cross-workspace INSERT must fail under RLS WITH CHECK"
    );

    // Zero new BYPASSRLS roles beyond the documented allowlist.
    let extra_bypass: Vec<String> = sqlx::query_scalar(
        "SELECT rolname FROM pg_roles \
          WHERE rolbypassrls \
            AND NOT rolsuper \
            AND rolname NOT IN ('momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin')",
    )
    .fetch_all(&su)
    .await
    .unwrap();
    assert!(
        extra_bypass.is_empty(),
        "no new BYPASSRLS roles allowed: {extra_bypass:?}"
    );
}
