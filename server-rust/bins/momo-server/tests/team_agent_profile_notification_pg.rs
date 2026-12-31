//! Conformance suite for #7681 (아21 · 팀 에이전트 변경 알림 — 관리자가 팀 프로필을
//! 고치면 함께 관리하는 활성 주인에게 한 줄과 감사 한 건).
//!
//! Covers ADR-0186 증보 2026-12-03(v11) Q2, ADR-0229 R10 · D3, and acceptance
//! 「아21 · 팀 관리」.
//!
//! | test | acceptance covered | sabotage that makes it red |
//! |---|---|---|
//! | `openapi_action_enum_matches_server_owner_notice_action_closed_list` | AC #1 (static) | drop `profile_changed` from `docs/api/openapi.yaml` or `OwnerNoticeAction::ALL` |
//! | `admin_direct_rename_and_profile_edit_notify_co_owner_and_hide_secrets` (`#[ignore]`) | AC #2 · #4 · #6 · #10 | skip team notice on `agents::rename` or `agents::put_profile`, leak instructions/sample strings into summary/audit/outbox, or notify on no-op repeat save |
//! | `admin_approved_rename_and_profile_update_cards_notify_co_owner_while_reject_cancel_retry_do_not` (`#[ignore]`) | AC #5 · #6 · #10 | skip team notice on `execute_agent_rename` or `execute_agent_profile_update`, or emit notices on reject/cancel/idempotent retry |
//! | `absent_departed_and_transferred_co_owner_record_audit_without_notification` (`#[ignore]`) | AC #2 · #3 · #7 | fall back to `owner_human_id` when `co_managing_owner_id` is NULL, notify departed/guest co-owner, or omit `owner_absent_or_inactive` from audit |
//! | `self_edit_by_admin_owner_or_member_owner_emits_zero_notifications_and_non_owner_member_refused` (`#[ignore]`) | AC #8 · #9 · #14 | emit self-notification when actor == co-managing owner, or allow non-owner member edit |
//! | `notification_or_audit_write_failure_rolls_back_profile_and_rename_changes` (`#[ignore]`) | AC #11 | write profile/rename outside the same transaction as audit and `agent_owner_notification` |
//! | `read_endpoint_returns_only_recipient_notifications_and_blocks_teammate_admin_and_other_workspace` (`#[ignore]`) | AC #2 · #12 | drop `AND recipient_member_id = $2` in `agent_owner_notifications::list` |

mod common;

use common::{login, TEST_PASSWORD};
use momo_agent::actions::{action_by_id, ACTION_AGENT_PROFILE_UPDATE, ACTION_AGENT_RENAME};
use momo_db::sqlx::{self, Row};
use momo_db::tenant::with_tenant_tx;
use momo_db::PgPool;
use momo_messaging::read_state_channel;
use momo_server::config::{AgentPortConfig, RateLimitConfig};
use momo_server::routes::agent_owner_notifications::{
    OwnerNoticeAction, AGENT_OWNER_NOTIFIED_EVENT, MAX_OWNER_NOTICE_SUMMARY_BYTES,
};
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_password, role_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Offline static contract check (AC #1)
// ---------------------------------------------------------------------------

#[test]
fn openapi_action_enum_matches_server_owner_notice_action_closed_list() {
    let spec = include_str!("../../../../docs/api/openapi.yaml");
    let schema_pos = spec
        .find("    AgentOwnerNotification:\n")
        .expect("AgentOwnerNotification schema must exist in docs/api/openapi.yaml");
    let action_pos = spec[schema_pos..]
        .find("        action:\n")
        .expect("action property must exist on AgentOwnerNotification");
    let enum_line = spec[schema_pos + action_pos..]
        .lines()
        .take(5)
        .find(|line| line.trim_start().starts_with("enum:"))
        .expect("enum line under AgentOwnerNotification.action");
    let raw_list = enum_line
        .split_once('[')
        .and_then(|(_, rest)| rest.rsplit_once(']'))
        .map(|(inside, _)| inside)
        .expect("inline enum list");
    let openapi_values: Vec<&str> = raw_list
        .split(',')
        .map(|entry| entry.trim().trim_matches('"').trim_matches('\''))
        .filter(|entry| !entry.is_empty())
        .collect();
    let server_values: Vec<&str> = OwnerNoticeAction::ALL
        .iter()
        .map(|action| action.as_db_label())
        .collect();
    assert_eq!(
        openapi_values, server_values,
        "OpenAPI AgentOwnerNotification.action enum must match OwnerNoticeAction::ALL"
    );
    // The CHECK's latest definition: 321 (#8079) replaced 281's with the two invite notices added.
    let migration = include_str!("../../../../server/Migrations/321_agent_invites.sql");
    let check_pos = migration
        .find("CHECK (action IN (")
        .expect("321 migration must define CHECK (action IN (...))");
    let after_check = &migration[check_pos + "CHECK (action IN (".len()..];
    let inside_check = after_check
        .split_once(')')
        .map(|(inside, _)| inside)
        .expect("closing parenthesis on CHECK (action IN (...))");
    let migration_values: Vec<&str> = inside_check
        .split(',')
        .map(|entry| entry.trim().trim_matches('\''))
        .filter(|entry| !entry.is_empty())
        .collect();
    assert_eq!(
        migration_values, server_values,
        "321 migration CHECK (action IN (...)) must match OwnerNoticeAction::ALL"
    );
    assert_eq!(
        server_values,
        vec![
            "paused",
            "resumed",
            "archived",
            "restored",
            "suspended",
            "removed",
            "profile_changed",
            "invite_entered",
            "invite_reused",
        ],
        "closed action list must preserve all 6 upstream actions, profile_changed and the two invite notices"
    );
}

// ---------------------------------------------------------------------------
// Isolated PG helpers
// ---------------------------------------------------------------------------

async fn start_test_server(app_pool: PgPool) -> String {
    let state = AppState::new(
        app_pool,
        common::TEST_JWT_SECRET.to_string(),
        common::DEFAULT_REALTIME_URL.to_string(),
    )
    .with_rate_limit(RateLimitConfig {
        per_ip_limit: 0,
        claim_per_ip_limit: 0,
        ..RateLimitConfig::default()
    })
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        ..AgentPortConfig::default()
    });
    common::serve_state_with_connect_info(state).await
}

async fn seed_workspace(su: &PgPool, tag: &str) -> Uuid {
    let ws = Uuid::new_v4();
    let slug = format!("p7681-{tag}-{}", &ws.simple().to_string()[..8]);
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
    let email = format!("{handle}@p7681.test");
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
    .expect("seed human");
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

async fn seed_channel(su: &PgPool, ws: Uuid, name: &str, created_by: Uuid) -> Uuid {
    let ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public'::channel_kind, $3, $4)",
    )
    .bind(ch)
    .bind(ws)
    .bind(name)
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

const DEFAULT_MODEL: &str = "claude-sonnet-4-6";
const DEFAULT_BASE_URL: &str = "https://provider.example/v1";

async fn seed_team_agent(
    su: &PgPool,
    ws: Uuid,
    handle_prefix: &str,
    display_name: &str,
    owner_human_id: Option<Uuid>,
    co_managing_owner_id: Option<Uuid>,
) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let handle = format!("{handle_prefix}-{}", &id.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(display_name)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed team agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, owner_human_id, config, \
            invocation_scope, classification, classification_status, \
            classification_source, co_managing_owner_id, classified_at) \
         VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, \
                 'workspace', 'team', 'classified', \
                 'team_registration', $6, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(DEFAULT_MODEL)
    .bind(DEFAULT_BASE_URL)
    .bind(owner_human_id)
    .bind(co_managing_owner_id)
    .execute(su)
    .await
    .expect("seed team agent row");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member'::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .execute(su)
    .await
    .expect("seed team agent workspace_membership");
    (id, handle)
}

async fn seed_profile(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
    updated_by: Uuid,
    instructions: &str,
    model_pref: Option<&str>,
) {
    sqlx::query(
        "INSERT INTO agent_profile \
           (agent_member_id, workspace_id, instructions, model_pref, updated_by) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(agent)
    .bind(ws)
    .bind(instructions)
    .bind(model_pref)
    .bind(updated_by)
    .execute(su)
    .await
    .expect("seed agent_profile");
}

async fn seed_card(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    action_id: &str,
    args: Value,
) -> Uuid {
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run \
           (id, workspace_id, channel_id, agent_member_id, status, input, deadline_at) \
         VALUES ($1, $2, $3, $4, 'awaiting_approval'::run_status, '{}'::jsonb, now() + interval '1 hour')",
    )
    .bind(run_id)
    .bind(ws)
    .bind(channel)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed run");

    let (normalized_args, pins) = with_tenant_tx(su, ws, move |conn| {
        let action_id = action_id.to_string();
        let args = args.clone();
        Box::pin(async move {
            let action = action_by_id(&action_id).expect("registered action");
            let now_ms = chrono::Utc::now().timestamp_millis();
            let resolved = momo_workspace_actions::action_resolve::resolve_action_in_tx(
                conn,
                ws,
                agent,
                Some(run_id),
                action,
                &args,
                now_ms,
            )
            .await?
            .expect("resolve action");
            Ok((resolved.validated.normalized, resolved.pins))
        })
    })
    .await
    .expect("resolve action in tx");

    let payload = json!({
        "action": {
            "id": action_id,
            "args": normalized_args,
            "pins": pins,
        }
    });
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 \
          WHERE workspace_id = $1 AND channel_id = $2 RETURNING last_seq",
    )
    .bind(ws)
    .bind(channel)
    .fetch_one(su)
    .await
    .expect("bump channel_seq");
    let msg_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props, run_id) \
         VALUES ($1, $2, $3, $4, $5, $6, 'approval_request'::message_type, '카드', '{}'::jsonb, $7)",
    )
    .bind(msg_id)
    .bind(ws)
    .bind(channel)
    .bind(seq)
    .bind(1_700_000_000_000i64 + seq)
    .bind(agent)
    .bind(run_id)
    .execute(su)
    .await
    .expect("insert card message");

    let approval_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO approval \
           (id, workspace_id, run_id, channel_id, request_message_id, requested_by, \
            action_type, payload, status, expires_at) \
         VALUES ($1, $2, $3, $4, $5, $6, 'workspace_action', $7, 'pending', now() + interval '1 hour')",
    )
    .bind(approval_id)
    .bind(ws)
    .bind(run_id)
    .bind(channel)
    .bind(msg_id)
    .bind(agent)
    .bind(&payload)
    .execute(su)
    .await
    .expect("insert approval");
    approval_id
}

async fn decide_card(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    approval_id: Uuid,
    jwt: &str,
    approve: bool,
    client_decision_id: Uuid,
) -> (u16, Value) {
    let resp = http
        .post(format!(
            "{base}/v1/workspaces/{ws}/approvals/{approval_id}/decision"
        ))
        .bearer_auth(jwt)
        .json(&json!({
            "approvalId": approval_id.to_string(),
            "approve": approve,
            "clientDecisionId": client_decision_id.to_string(),
        }))
        .send()
        .await
        .expect("decide card");
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    (status, body)
}

async fn count_notifications(su: &PgPool, ws: Uuid, agent: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM agent_owner_notification \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .fetch_one(su)
    .await
    .expect("count notifications")
}

async fn latest_notification(su: &PgPool, ws: Uuid, agent: Uuid) -> (Uuid, Uuid, String, String) {
    let row = sqlx::query(
        "SELECT recipient_member_id, audit_log_id, action, summary_line \
           FROM agent_owner_notification \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
          ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(ws)
    .bind(agent)
    .fetch_one(su)
    .await
    .expect("latest notification");
    (
        row.try_get("recipient_member_id").unwrap(),
        row.try_get("audit_log_id").unwrap(),
        row.try_get("action").unwrap(),
        row.try_get("summary_line").unwrap(),
    )
}

async fn latest_audit(su: &PgPool, ws: Uuid, agent: Uuid, action: &str) -> (Uuid, Value) {
    let row = sqlx::query(
        "SELECT id, detail FROM audit_log \
          WHERE workspace_id = $1 AND subject_member_id = $2 AND action = $3 \
          ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .bind(ws)
    .bind(agent)
    .bind(action)
    .fetch_one(su)
    .await
    .expect("latest audit");
    (row.try_get("id").unwrap(), row.try_get("detail").unwrap())
}

async fn owner_notice_outbox_payloads(su: &PgPool, ws: Uuid, recipient: Uuid) -> Vec<Value> {
    let expected_channel = read_state_channel(recipient);
    let rows: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->>'channel' = $2 \
            AND payload->'data'->>'type' = $3 \
          ORDER BY id ASC",
    )
    .bind(ws)
    .bind(&expected_channel)
    .bind(AGENT_OWNER_NOTIFIED_EVENT)
    .fetch_all(su)
    .await
    .expect("outbox payloads");
    rows
}

// ---------------------------------------------------------------------------
// AC #2 · #4 · #6 · #10: Direct rename & profile edit + secret non-leak + no-op
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#7681)"]
async fn admin_direct_rename_and_profile_edit_notify_co_owner_and_hide_secrets() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "direct").await;
    let (admin_id, admin_email) = seed_human(&su, ws, "admin", "관리자", "adm").await;
    let (co_owner_id, _co_owner_email) = seed_human(&su, ws, "member", "함께주인", "coown").await;
    let (teammate_id, _) = seed_human(&su, ws, "member", "동료", "mate").await;

    let (agent_id, _) = seed_team_agent(
        &su,
        ws,
        "teambot",
        "옛팀봇",
        Some(co_owner_id),
        Some(co_owner_id),
    )
    .await;
    seed_profile(&su, ws, agent_id, co_owner_id, "초기 지시", None).await;
    let admin_jwt = login(&http, &base, ws, &admin_email).await;

    // 1) Direct rename by admin -> 1 audit + 1 notification + 1 realtime frame.
    let resp = http
        .patch(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}"))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "displayName": "새팀봇" }))
        .send()
        .await
        .expect("direct rename");
    assert_eq!(resp.status().as_u16(), 200);

    assert_eq!(count_notifications(&su, ws, agent_id).await, 1);
    let (recipient, audit_id, action, summary) = latest_notification(&su, ws, agent_id).await;
    let (latest_audit_id, audit_detail) = latest_audit(&su, ws, agent_id, "member.renamed").await;
    assert_eq!(recipient, co_owner_id);
    assert_eq!(audit_id, latest_audit_id);
    assert_eq!(action, "profile_changed");
    assert!(
        summary.contains("옛팀봇") && summary.contains("새팀봇"),
        "{summary}"
    );
    assert!(summary.len() <= MAX_OWNER_NOTICE_SUMMARY_BYTES);
    assert_eq!(audit_detail["owner_notified"], true);
    assert_eq!(audit_detail["owner_member_id"], co_owner_id.to_string());

    let frames = owner_notice_outbox_payloads(&su, ws, co_owner_id).await;
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0]["data"]["payload"]["action"], "profile_changed");
    assert!(owner_notice_outbox_payloads(&su, ws, teammate_id)
        .await
        .is_empty());
    assert!(owner_notice_outbox_payloads(&su, ws, admin_id)
        .await
        .is_empty());

    // 2) Same-name repeat rename -> 0 additional notifications (AC #10).
    let same_name = http
        .patch(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}"))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "displayName": "새팀봇" }))
        .send()
        .await
        .expect("same-name rename");
    assert_eq!(same_name.status().as_u16(), 200);
    assert_eq!(count_notifications(&su, ws, agent_id).await, 1);

    // 3) Direct profile edit with sensitive-sample instruction, model, and connection change.
    let sample_instruction = "내부지시원문-alpha-9182";
    let sample_cred = "연결자격표본-beta-7364";
    let sample_marker = "키표본-gamma-5521";
    let full_prompt = format!("{sample_instruction} / {sample_cred} / {sample_marker}");
    let put_body = json!({
        "instructions": full_prompt,
        "modelPref": DEFAULT_MODEL,
        "modelSource": "instance_default",
    });
    let put_resp = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_id}/profile"
        ))
        .bearer_auth(&admin_jwt)
        .json(&put_body)
        .send()
        .await
        .expect("direct put profile");
    assert_eq!(put_resp.status().as_u16(), 200);

    assert_eq!(count_notifications(&su, ws, agent_id).await, 2);
    let (recipient2, audit_id2, action2, summary2) = latest_notification(&su, ws, agent_id).await;
    let (prof_audit_id, prof_detail) =
        latest_audit(&su, ws, agent_id, "agent.profile.updated").await;
    assert_eq!(recipient2, co_owner_id);
    assert_eq!(audit_id2, prof_audit_id);
    assert_eq!(action2, "profile_changed");
    assert_eq!(prof_detail["owner_notified"], true);
    assert!(summary2.len() <= MAX_OWNER_NOTICE_SUMMARY_BYTES);
    for expected in ["지시", "모델", "연결"] {
        assert!(
            summary2.contains(expected),
            "{expected} missing in {summary2}"
        );
    }

    let frames2 = owner_notice_outbox_payloads(&su, ws, co_owner_id).await;
    assert_eq!(frames2.len(), 2);
    let audit_str = prof_detail.to_string();
    let frame_str = frames2[1].to_string();
    for forbidden in [
        sample_instruction,
        sample_cred,
        sample_marker,
        DEFAULT_MODEL,
    ] {
        assert!(
            !summary2.contains(forbidden),
            "leaked {forbidden} in summary: {summary2}"
        );
        assert!(
            !audit_str.contains(forbidden),
            "leaked {forbidden} in audit: {audit_str}"
        );
        assert!(
            !frame_str.contains(forbidden),
            "leaked {forbidden} in frame: {frame_str}"
        );
    }

    // 4) Same-value profile save -> 0 additional notifications (AC #10).
    let repeat_put = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_id}/profile"
        ))
        .bearer_auth(&admin_jwt)
        .json(&put_body)
        .send()
        .await
        .expect("repeat put profile");
    assert_eq!(repeat_put.status().as_u16(), 200);
    assert_eq!(count_notifications(&su, ws, agent_id).await, 2);
}

// ---------------------------------------------------------------------------
// AC #5 · #6 · #10: Approved rename & profile cards + reject/cancel/retry 0
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#7681)"]
async fn admin_approved_rename_and_profile_update_cards_notify_co_owner_while_reject_cancel_retry_do_not(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "cards").await;
    let (admin_id, admin_email) = seed_human(&su, ws, "admin", "관리자", "adm").await;
    let (co_owner_id, _) = seed_human(&su, ws, "member", "함께주인", "coown").await;
    let ch = seed_channel(&su, ws, "general", admin_id).await;
    join_channel(&su, ws, ch, admin_id, "admin").await;
    join_channel(&su, ws, ch, co_owner_id, "member").await;

    let (agent_id, _) = seed_team_agent(
        &su,
        ws,
        "cardbot",
        "카드봇원래",
        Some(co_owner_id),
        Some(co_owner_id),
    )
    .await;
    join_channel(&su, ws, ch, agent_id, "member").await;
    let admin_jwt = login(&http, &base, ws, &admin_email).await;

    // 1) Approve `agent.rename` card.
    let rename_card = seed_card(
        &su,
        ws,
        ch,
        agent_id,
        ACTION_AGENT_RENAME,
        json!({ "displayName": "카드봇바뀜" }),
    )
    .await;
    let decision_id_1 = Uuid::new_v4();
    let (st, body) = decide_card(
        &http,
        &base,
        ws,
        rename_card,
        &admin_jwt,
        true,
        decision_id_1,
    )
    .await;
    assert_eq!(st, 200, "{body}");
    assert_eq!(count_notifications(&su, ws, agent_id).await, 1);
    let (recipient, audit_id, action, summary) = latest_notification(&su, ws, agent_id).await;
    let (rename_audit_id, rename_detail) = latest_audit(&su, ws, agent_id, "member.renamed").await;
    assert_eq!(recipient, co_owner_id);
    assert_eq!(audit_id, rename_audit_id);
    assert_eq!(action, "profile_changed");
    assert_eq!(rename_detail["owner_notified"], true);
    assert!(
        summary.contains("카드봇원래") && summary.contains("카드봇바뀜"),
        "{summary}"
    );

    // Same decision retry -> 0 additional notifications (AC #10).
    let (st_retry, _) = decide_card(
        &http,
        &base,
        ws,
        rename_card,
        &admin_jwt,
        true,
        decision_id_1,
    )
    .await;
    assert_eq!(st_retry, 200);
    assert_eq!(count_notifications(&su, ws, agent_id).await, 1);

    // 2) Approve `agent.profile.update` card (name + tagline + avatar preset).
    let sample_bio = "소개표본비노출-delta-3319";
    let profile_card = seed_card(
        &su,
        ws,
        ch,
        agent_id,
        ACTION_AGENT_PROFILE_UPDATE,
        json!({
            "displayName": "카드봇최종",
            "tagline": sample_bio,
            "avatar": { "source": "preset", "presetId": "sky" },
        }),
    )
    .await;
    let decision_id_2 = Uuid::new_v4();
    let (st2, body2) = decide_card(
        &http,
        &base,
        ws,
        profile_card,
        &admin_jwt,
        true,
        decision_id_2,
    )
    .await;
    assert_eq!(st2, 200, "{body2}");
    assert_eq!(count_notifications(&su, ws, agent_id).await, 2);
    let (recipient2, audit_id2, action2, summary2) = latest_notification(&su, ws, agent_id).await;
    let (prof_audit_id, prof_detail) =
        latest_audit(&su, ws, agent_id, "agent.profile.updated").await;
    assert_eq!(recipient2, co_owner_id);
    assert_eq!(audit_id2, prof_audit_id);
    assert_eq!(action2, "profile_changed");
    assert_eq!(prof_detail["owner_notified"], true);
    assert!(
        summary2.contains("카드봇바뀜") && summary2.contains("카드봇최종"),
        "{summary2}"
    );
    assert!(
        summary2.contains("소개") && summary2.contains("프로필 사진"),
        "{summary2}"
    );
    assert!(
        !summary2.contains(sample_bio),
        "tagline leaked into summary: {summary2}"
    );
    assert!(!prof_detail.to_string().contains(sample_bio));
    assert!(summary2.len() <= MAX_OWNER_NOTICE_SUMMARY_BYTES);

    // 3) Rejected card -> 0 additional notifications (AC #10).
    let reject_card = seed_card(
        &su,
        ws,
        ch,
        agent_id,
        ACTION_AGENT_RENAME,
        json!({ "displayName": "거절될이름" }),
    )
    .await;
    let (st_rej, _) = decide_card(
        &http,
        &base,
        ws,
        reject_card,
        &admin_jwt,
        false,
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(st_rej, 200);
    assert_eq!(count_notifications(&su, ws, agent_id).await, 2);

    // 4) Cancelled/expired card -> 0 additional notifications (AC #10).
    let cancelled_card = seed_card(
        &su,
        ws,
        ch,
        agent_id,
        ACTION_AGENT_RENAME,
        json!({ "displayName": "취소될이름" }),
    )
    .await;
    sqlx::query("UPDATE approval SET status = 'expired' WHERE id = $1")
        .bind(cancelled_card)
        .execute(&su)
        .await
        .expect("mark card expired");
    let (st_cancel, _) = decide_card(
        &http,
        &base,
        ws,
        cancelled_card,
        &admin_jwt,
        true,
        Uuid::new_v4(),
    )
    .await;
    assert_ne!(st_cancel, 200);
    assert_eq!(count_notifications(&su, ws, agent_id).await, 2);
}

// ---------------------------------------------------------------------------
// AC #2 · #3 · #7: Absent / departed / transferred co-owner (3 cases)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#7681)"]
async fn absent_departed_and_transferred_co_owner_record_audit_without_notification() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "absent").await;
    let (_, admin_email) = seed_human(&su, ws, "admin", "관리자", "adm").await;
    let (departed_owner_id, _) = seed_human(&su, ws, "member", "퇴장주인", "gone").await;
    let (former_owner_id, _) = seed_human(&su, ws, "member", "양도옛주인", "former").await;
    let admin_jwt = login(&http, &base, ws, &admin_email).await;

    // Case 1: an existing team agent lost its only co-manager. Both owners are now absent.
    let (agent_empty, _) =
        seed_team_agent(&su, ws, "empty", "빈주인봇", None, Some(former_owner_id)).await;
    sqlx::query(
        "UPDATE agent SET co_managing_owner_id = NULL WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent_empty)
    .execute(&su)
    .await
    .expect("clear the last co-manager");
    let r1 = http
        .patch(format!("{base}/v1/workspaces/{ws}/agents/{agent_empty}"))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "displayName": "빈주인봇수정" }))
        .send()
        .await
        .expect("rename empty-owner team agent");
    assert_eq!(r1.status().as_u16(), 200);
    assert_eq!(count_notifications(&su, ws, agent_empty).await, 0);
    let (_, d1) = latest_audit(&su, ws, agent_empty, "member.renamed").await;
    assert_eq!(d1["owner_notified"], false);
    assert_eq!(d1["owner_notification_reason"], "owner_absent_or_inactive");

    // Case 2: co_managing_owner_id departed (deleted_at set, status suspended).
    let (agent_departed, _) = seed_team_agent(
        &su,
        ws,
        "gone",
        "퇴장봇",
        Some(departed_owner_id),
        Some(departed_owner_id),
    )
    .await;
    sqlx::query(
        "UPDATE member SET status = 'suspended', deleted_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(departed_owner_id)
    .execute(&su)
    .await
    .expect("depart co-owner");
    let r2 = http
        .patch(format!("{base}/v1/workspaces/{ws}/agents/{agent_departed}"))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "displayName": "퇴장봇수정" }))
        .send()
        .await
        .expect("rename departed-owner team agent");
    assert_eq!(r2.status().as_u16(), 200);
    assert_eq!(count_notifications(&su, ws, agent_departed).await, 0);
    let (_, d2) = latest_audit(&su, ws, agent_departed, "member.renamed").await;
    assert_eq!(d2["owner_notified"], false);
    assert_eq!(d2["owner_notification_reason"], "owner_absent_or_inactive");

    // Case 3: Transferred team agent — `co_managing_owner_id` is NULL while
    // legacy `owner_human_id` still points to active `former_owner_id` (AC #3 · #7).
    let (agent_transferred, _) =
        seed_team_agent(&su, ws, "xfer", "양도봇", Some(former_owner_id), None).await;
    let r3 = http
        .patch(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_transferred}"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "displayName": "양도봇수정" }))
        .send()
        .await
        .expect("rename transferred team agent");
    assert_eq!(r3.status().as_u16(), 200);
    assert_eq!(
        count_notifications(&su, ws, agent_transferred).await,
        0,
        "transferred team agent must NOT fall back to legacy owner_human_id"
    );
    let (_, d3) = latest_audit(&su, ws, agent_transferred, "member.renamed").await;
    assert_eq!(d3["owner_notified"], false);
    assert_eq!(d3["owner_notification_reason"], "owner_absent_or_inactive");
    assert!(owner_notice_outbox_payloads(&su, ws, former_owner_id)
        .await
        .is_empty());
}

// ---------------------------------------------------------------------------
// AC #8 · #9 · #14: Self-edit (admin-owner / member-owner) 0 + non-owner refused
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#7681)"]
async fn self_edit_by_admin_owner_or_member_owner_emits_zero_notifications_and_non_owner_member_refused(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "self").await;
    let (admin_id, admin_email) = seed_human(&su, ws, "admin", "관리자주인", "adm").await;
    let (owner_id, owner_email) = seed_human(&su, ws, "member", "일반주인", "own").await;
    let (_, teammate_email) = seed_human(&su, ws, "member", "일반팀원", "mate").await;

    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let owner_jwt = login(&http, &base, ws, &owner_email).await;
    let teammate_jwt = login(&http, &base, ws, &teammate_email).await;

    // AC #8: Admin is the co-managing owner -> 0 notifications, 1 audit (self_action).
    let (admin_owned_agent, _) = seed_team_agent(
        &su,
        ws,
        "admown",
        "관리자팀봇",
        Some(admin_id),
        Some(admin_id),
    )
    .await;
    let r_adm = http
        .patch(format!(
            "{base}/v1/workspaces/{ws}/agents/{admin_owned_agent}"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "displayName": "관리자팀봇수정" }))
        .send()
        .await
        .expect("admin self rename");
    assert_eq!(r_adm.status().as_u16(), 200);
    assert_eq!(count_notifications(&su, ws, admin_owned_agent).await, 0);
    let (_, d_adm) = latest_audit(&su, ws, admin_owned_agent, "member.renamed").await;
    assert_eq!(d_adm["owner_notified"], false);
    assert_eq!(d_adm["owner_notification_reason"], "self_action");

    // AC #9: Co-managing owner (member role) edits directly -> 0 notifications.
    let (member_owned_agent, _) = seed_team_agent(
        &su,
        ws,
        "memown",
        "주인팀봇",
        Some(owner_id),
        Some(owner_id),
    )
    .await;
    let r_own = http
        .patch(format!(
            "{base}/v1/workspaces/{ws}/agents/{member_owned_agent}"
        ))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "displayName": "주인팀봇수정" }))
        .send()
        .await
        .expect("owner self rename");
    assert_eq!(r_own.status().as_u16(), 200);
    assert_eq!(count_notifications(&su, ws, member_owned_agent).await, 0);
    let (_, d_own) = latest_audit(&su, ws, member_owned_agent, "member.renamed").await;
    assert_eq!(d_own["owner_notified"], false);
    assert_eq!(d_own["owner_notification_reason"], "self_action");

    // AC #14: Regular teammate (neither admin nor owner) is refused with 0 audits/notifications.
    let audits_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND subject_member_id = $2",
    )
    .bind(ws)
    .bind(member_owned_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    let r_mate_rename = http
        .patch(format!(
            "{base}/v1/workspaces/{ws}/agents/{member_owned_agent}"
        ))
        .bearer_auth(&teammate_jwt)
        .json(&json!({ "displayName": "무단수정" }))
        .send()
        .await
        .expect("teammate rename");
    assert_eq!(r_mate_rename.status().as_u16(), 403);
    let r_mate_prof = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{member_owned_agent}/profile"
        ))
        .bearer_auth(&teammate_jwt)
        .json(&json!({ "instructions": "무단 지시" }))
        .send()
        .await
        .expect("teammate put profile");
    assert_eq!(r_mate_prof.status().as_u16(), 403);
    let audits_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND subject_member_id = $2",
    )
    .bind(ws)
    .bind(member_owned_agent)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(audits_after, audits_before);
    assert_eq!(count_notifications(&su, ws, member_owned_agent).await, 0);
}

// ---------------------------------------------------------------------------
// AC #11: Notification or audit write failure rolls back all changes
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#7681)"]
async fn notification_or_audit_write_failure_rolls_back_profile_and_rename_changes() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "rollback").await;
    let (_, admin_email) = seed_human(&su, ws, "admin", "관리자", "adm").await;
    let (co_owner_id, _) = seed_human(&su, ws, "member", "함께주인", "coown").await;
    let (agent_id, _) = seed_team_agent(
        &su,
        ws,
        "rollbot",
        "롤백원본",
        Some(co_owner_id),
        Some(co_owner_id),
    )
    .await;
    seed_profile(&su, ws, agent_id, co_owner_id, "원본지시", None).await;
    let admin_jwt = login(&http, &base, ws, &admin_email).await;

    // 1) Inject failure into `agent_owner_notification` INSERT for this specific agent only.
    let fn_notice = format!("fail_notice_{}", agent_id.simple());
    let trg_notice = format!("trg_fail_notice_{}", agent_id.simple());
    sqlx::query(&format!(
        "CREATE OR REPLACE FUNCTION {fn_notice}() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN \
           IF NEW.agent_member_id = '{agent_id}'::uuid THEN \
             RAISE EXCEPTION 'injected owner notification failure (#7681)'; \
           END IF; \
           RETURN NEW; \
         END $$"
    ))
    .execute(&su)
    .await
    .expect("create fail_notice function");
    sqlx::query(&format!(
        "CREATE TRIGGER {trg_notice} BEFORE INSERT ON agent_owner_notification \
         FOR EACH ROW EXECUTE FUNCTION {fn_notice}()"
    ))
    .execute(&su)
    .await
    .expect("create fail_notice trigger");

    let rename_resp = http
        .patch(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}"))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "displayName": "저장되면안됨" }))
        .send()
        .await
        .expect("rename under injected notice failure");
    let profile_resp = http
        .put(format!(
            "{base}/v1/workspaces/{ws}/agents/{agent_id}/profile"
        ))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "instructions": "저장되면안되는지시" }))
        .send()
        .await
        .expect("profile under injected notice failure");

    // Clean up trigger before asserting so subsequent tests stay unaffected.
    let _ = sqlx::query(&format!(
        "DROP TRIGGER IF EXISTS {trg_notice} ON agent_owner_notification"
    ))
    .execute(&su)
    .await;
    let _ = sqlx::query(&format!("DROP FUNCTION IF EXISTS {fn_notice}()"))
        .execute(&su)
        .await;

    assert!(rename_resp.status().is_server_error());
    assert!(profile_resp.status().is_server_error());

    let name_after: String = sqlx::query_scalar("SELECT display_name FROM member WHERE id = $1")
        .bind(agent_id)
        .fetch_one(&su)
        .await
        .unwrap();
    let inst_after: String =
        sqlx::query_scalar("SELECT instructions FROM agent_profile WHERE agent_member_id = $1")
            .bind(agent_id)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(name_after, "롤백원본");
    assert_eq!(inst_after, "원본지시");
    assert_eq!(count_notifications(&su, ws, agent_id).await, 0);

    // 2) Inject failure into `audit_log` INSERT for this specific agent only.
    let fn_audit = format!("fail_audit_{}", agent_id.simple());
    let trg_audit = format!("trg_fail_audit_{}", agent_id.simple());
    sqlx::query(&format!(
        "CREATE OR REPLACE FUNCTION {fn_audit}() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN \
           IF NEW.subject_member_id = '{agent_id}'::uuid THEN \
             RAISE EXCEPTION 'injected audit failure (#7681)'; \
           END IF; \
           RETURN NEW; \
         END $$"
    ))
    .execute(&su)
    .await
    .expect("create fail_audit function");
    sqlx::query(&format!(
        "CREATE TRIGGER {trg_audit} BEFORE INSERT ON audit_log \
         FOR EACH ROW EXECUTE FUNCTION {fn_audit}()"
    ))
    .execute(&su)
    .await
    .expect("create fail_audit trigger");

    let rename_audit_fail = http
        .patch(format!("{base}/v1/workspaces/{ws}/agents/{agent_id}"))
        .bearer_auth(&admin_jwt)
        .json(&json!({ "displayName": "감사실패저장금지" }))
        .send()
        .await
        .expect("rename under injected audit failure");

    let _ = sqlx::query(&format!("DROP TRIGGER IF EXISTS {trg_audit} ON audit_log"))
        .execute(&su)
        .await;
    let _ = sqlx::query(&format!("DROP FUNCTION IF EXISTS {fn_audit}()"))
        .execute(&su)
        .await;

    assert!(rename_audit_fail.status().is_server_error());
    let name_after_audit_fail: String =
        sqlx::query_scalar("SELECT display_name FROM member WHERE id = $1")
            .bind(agent_id)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(name_after_audit_fail, "롤백원본");
    assert_eq!(count_notifications(&su, ws, agent_id).await, 0);
}

// ---------------------------------------------------------------------------
// AC #2 · #12: Read path recipient-only (teammate / other admin / other ws = 0)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (#7681)"]
async fn read_endpoint_returns_only_recipient_notifications_and_blocks_teammate_admin_and_other_workspace(
) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = role_pool("momo_app", &momo_app_password()).await;
    let base = start_test_server(app).await;
    let http = reqwest::Client::new();

    let ws_a = seed_workspace(&su, "read-a").await;
    let ws_b = seed_workspace(&su, "read-b").await;
    let (_, admin_a_email) = seed_human(&su, ws_a, "admin", "관리자A", "adma").await;
    let (_, other_admin_a_email) = seed_human(&su, ws_a, "owner", "다른관리자A", "owna").await;
    let (co_owner_id, co_owner_email) = seed_human(&su, ws_a, "member", "함께주인", "coown").await;
    let (_, teammate_email) = seed_human(&su, ws_a, "member", "동료", "mate").await;
    let (_, admin_b_email) = seed_human(&su, ws_b, "admin", "타공간관리자", "admb").await;

    let (agent_id, _) = seed_team_agent(
        &su,
        ws_a,
        "readbot",
        "읽기팀봇",
        Some(co_owner_id),
        Some(co_owner_id),
    )
    .await;

    let admin_a_jwt = login(&http, &base, ws_a, &admin_a_email).await;
    let other_admin_a_jwt = login(&http, &base, ws_a, &other_admin_a_email).await;
    let co_owner_jwt = login(&http, &base, ws_a, &co_owner_email).await;
    let teammate_jwt = login(&http, &base, ws_a, &teammate_email).await;
    let admin_b_jwt = login(&http, &base, ws_b, &admin_b_email).await;

    let resp = http
        .patch(format!("{base}/v1/workspaces/{ws_a}/agents/{agent_id}"))
        .bearer_auth(&admin_a_jwt)
        .json(&json!({ "displayName": "읽기팀봇새이름" }))
        .send()
        .await
        .expect("admin rename");
    assert_eq!(resp.status().as_u16(), 200);

    // Positive: co-managing owner sees the 1 notification (both unfiltered and agentMemberId-filtered).
    for url in [
        format!("{base}/v1/workspaces/{ws_a}/agent-owner-notifications"),
        format!("{base}/v1/workspaces/{ws_a}/agent-owner-notifications?agentMemberId={agent_id}"),
    ] {
        let r = http
            .get(&url)
            .bearer_auth(&co_owner_jwt)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 200);
        let body: Value = r.json().await.unwrap();
        let list = body["notifications"]
            .as_array()
            .expect("notifications array");
        assert_eq!(list.len(), 1, "owner must see 1 notice at {url}: {body}");
        assert_eq!(list[0]["action"], "profile_changed");
        assert_eq!(list[0]["agentMemberId"], agent_id.to_string());
    }

    // Negative 1 & 2: teammate, acting admin, and another workspace admin see 0 rows —
    // including with explicit `?agentMemberId={agent_id}`, which directly guards
    // `AND recipient_member_id = $2` in `agent_owner_notifications::list`.
    for (who, jwt) in [
        ("teammate", &teammate_jwt),
        ("acting_admin", &admin_a_jwt),
        ("other_admin", &other_admin_a_jwt),
    ] {
        for url in [
            format!("{base}/v1/workspaces/{ws_a}/agent-owner-notifications"),
            format!(
                "{base}/v1/workspaces/{ws_a}/agent-owner-notifications?agentMemberId={agent_id}"
            ),
        ] {
            let r = http.get(&url).bearer_auth(jwt).send().await.unwrap();
            assert_eq!(r.status().as_u16(), 200, "{who} at {url}");
            let body: Value = r.json().await.unwrap();
            let list = body["notifications"]
                .as_array()
                .expect("notifications array");
            assert_eq!(
                list.len(),
                0,
                "{who} must receive 0 notifications at {url}: {body}"
            );
        }
    }

    // Negative 3: other-workspace admin is refused on ws_a (403) and sees 0 on ws_b.
    let cross = http
        .get(format!(
            "{base}/v1/workspaces/{ws_a}/agent-owner-notifications?agentMemberId={agent_id}"
        ))
        .bearer_auth(&admin_b_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(cross.status().as_u16(), 403);

    let own_ws_b = http
        .get(format!(
            "{base}/v1/workspaces/{ws_b}/agent-owner-notifications?agentMemberId={agent_id}"
        ))
        .bearer_auth(&admin_b_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(own_ws_b.status().as_u16(), 200);
    let body_b: Value = own_ws_b.json().await.unwrap();
    assert_eq!(body_b["notifications"].as_array().unwrap().len(), 0);
}
