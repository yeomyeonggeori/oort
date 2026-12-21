//! Isolated PG conformance tests for #7760 (ADR-0235 D2 · D4 · D9 · S2, ADR-0229 R79 · R80 · R81):
//! inbound webhook assignee person designation, self-only acceptance, proxy refusal,
//! agent-owner auto-nomination & creator fallback, disqualification/decline/withdrawal auto-pause
//! with channel-workspace-admin-only notifications, zero jobs/credits while paused, and FORCE RLS.

mod common;

use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx::{self, Row};
use momo_db::PgPool;
use momo_server::config::WebhookSettings;
use momo_server::routes::webhook_ingress::{
    address_gate_state, remaining_checks_for_ingress_in_tx, signal_run_in_tx,
    SignalDispatchRuntime, SignalMessageContext,
};
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use momo_webhook::{
    decide_signal_job_in_tx, load_url_token_ingress, pause_webhooks_for_ineligible_member_in_tx,
    token_hash, AssigneePauseReason, PostOnlyReason, RemainingChecks, SignalAddress, SignalCheck,
    SignalDispatch, COHOSTED_HERMES_BASE_URL, WEBHOOK_AUTOMATION_PAUSED_EVENT,
};
use serde_json::{json, Value};
use uuid::Uuid;

const FIXTURE_INGRESS_ROOT: &str = "wh-assignee-in";
const FIXTURE_OUTBOUND_ROOT: &str = "wh-assignee-out";

async fn seed_workspace(su: &PgPool, tag: &str) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(ws)
        .bind(format!("{tag}-{ws}"))
        .execute(su)
        .await
        .expect("workspace");
    ws
}

async fn seed_human(su: &PgPool, ws: Uuid, ws_role: &str, status: &str) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let email = format!("{id}@wh-assignee.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'human', $3::member_status, $4, $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(status)
    .bind(id.to_string())
    .execute(su)
    .await
    .expect("human member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(ws)
    .bind(id)
    .bind(ws_role)
    .execute(su)
    .await
    .expect("workspace_membership");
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
    .expect("human");
    (id, email)
}

async fn seed_agent(su: &PgPool, ws: Uuid, owner_human_id: Option<Uuid>) -> Uuid {
    let id = Uuid::new_v4();
    let handle = format!("ag-{}", id.simple());
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $3)",
    )
    .bind(id)
    .bind(ws)
    .bind(&handle)
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config) \
         VALUES ($1, $2, 'test-model', 'http://127.0.0.1:9/v1', $3, '{}'::jsonb)",
    )
    .bind(id)
    .bind(ws)
    .bind(owner_human_id)
    .execute(su)
    .await
    .expect("agent");
    id
}

async fn seed_channel(su: &PgPool, ws: Uuid, kind: &str, creator: Uuid) -> Uuid {
    let ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by) \
         VALUES ($1, $2, $3::channel_kind, $4, 'signal', $5)",
    )
    .bind(ch)
    .bind(ws)
    .bind(kind)
    .bind(format!("ch-{}", ch.simple()))
    .bind(creator)
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(ch)
        .bind(ws)
        .execute(su)
        .await
        .expect("channel_seq");
    ch
}

async fn seat(su: &PgPool, ws: Uuid, ch: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET role = EXCLUDED.role, left_at = NULL",
    )
    .bind(ws)
    .bind(ch)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("seat");
}

async fn start_server(operator_email: &str) -> String {
    let state = AppState::new(
        momo_app_pool().await,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(momo_server::config::SettingsConfig {
        env_provider: Default::default(),
        platform_admin_emails: vec![operator_email.to_ascii_lowercase()],
        environment: "local".to_string(),
    })
    .with_channel_archive_enabled(true)
    .with_webhook(WebhookSettings {
        ingress_master_key: FIXTURE_INGRESS_ROOT.into(),
        outbound_master_key: FIXTURE_OUTBOUND_ROOT.into(),
        allow_development_http: false,
        doorbell_enabled: false,
        per_installation_limit: 60,
    });
    serve_state(state).await
}

async fn db_assignee_state(su: &PgPool, id: &str) -> (Option<Uuid>, Option<Uuid>, bool) {
    let r = sqlx::query(
        "SELECT assignee_member_id, pending_assignee_member_id, automation_paused \
           FROM webhook_installation WHERE id = $1::uuid",
    )
    .bind(id)
    .fetch_one(su)
    .await
    .expect("load webhook state");
    (r.get(0), r.get(1), r.get(2))
}

async fn pause_notice_recipients(su: &PgPool, ws: Uuid, inst_id: &str) -> Vec<Uuid> {
    let rows = sqlx::query(
        "SELECT partition_key, payload->>'channel' AS channel FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = $2 \
            AND payload->'data'->'payload'->>'installation_id' = $3 \
          ORDER BY id",
    )
    .bind(ws)
    .bind(WEBHOOK_AUTOMATION_PAUSED_EVENT)
    .bind(inst_id)
    .fetch_all(su)
    .await
    .expect("pause notices");
    rows.into_iter()
        .map(|row| {
            let member_id: Uuid = row
                .try_get::<Option<Uuid>, _>("partition_key")
                .expect("partition_key")
                .expect("pause notice partition_key must be recipient member_id");
            let channel: String = row.get("channel");
            assert_eq!(
                channel,
                format!("user:read-state#{}", member_id.to_string().to_uppercase()),
                "pause notice channel must target recipient's personal channel"
            );
            member_id
        })
        .collect()
}

/// AC-1, AC-2, AC-3, AC-6, 검수:
/// - Owner/admin-only update, 5 refused roles (403), private-channel outside admin (404, 0 changes)
/// - Eligible active non-guest channel member only; agent-owner auto-nomination & fallback to creator
/// - Creator self-accepted at creation; nominating another keeps interim creator until self-accept;
///   admin proxy accept refused (403, 0 transitions) — sabotaging the self-check turns this RED
/// - Webhook body cannot alter assignee or forge props
/// - DB CHECK/FK + FORCE RLS cross-workspace read/update = 0 rows
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn webhook_assignee_designation_acceptance_proxy_refusal_and_rls() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "wh-asgn").await;
    let other_ws = seed_workspace(&su, "wh-asgn-other").await;

    let (owner_id, owner_email) = seed_human(&su, ws, "owner", "active").await;
    let (admin_id, admin_email) = seed_human(&su, ws, "admin", "active").await;
    let (out_admin_id, out_admin_email) = seed_human(&su, ws, "admin", "active").await;
    let (ch_admin_id, ch_admin_email) = seed_human(&su, ws, "member", "active").await;
    let (member_id, member_email) = seed_human(&su, ws, "member", "active").await;
    let (owner_cand_id, owner_cand_email) = seed_human(&su, ws, "member", "active").await;
    let (outside_member_id, _) = seed_human(&su, ws, "member", "active").await;
    let (susp_member_id, _) = seed_human(&su, ws, "member", "suspended").await;
    let (ws_guest_id, ws_guest_email) = seed_human(&su, ws, "guest", "active").await;
    let (ch_guest_id, _) = seed_human(&su, ws, "member", "active").await;
    let (op_id, op_email) = seed_human(&su, ws, "member", "active").await;
    let (foreign_human_id, _) = seed_human(&su, other_ws, "owner", "active").await;

    let pub_ch = seed_channel(&su, ws, "public", owner_id).await;
    let priv_ch = seed_channel(&su, ws, "private", owner_id).await;
    for (m, role) in [
        (owner_id, "member"),
        (admin_id, "member"),
        (ch_admin_id, "admin"),
        (member_id, "member"),
        (owner_cand_id, "member"),
        (susp_member_id, "member"),
        (ws_guest_id, "member"),
        (ch_guest_id, "guest"),
        (op_id, "member"),
    ] {
        seat(&su, ws, pub_ch, m, role).await;
    }
    seat(&su, ws, priv_ch, owner_id, "member").await;
    seat(&su, ws, priv_ch, member_id, "member").await;

    let ag_with_eligible_owner = seed_agent(&su, ws, Some(owner_cand_id)).await;
    let ag_owned_by_creator = seed_agent(&su, ws, Some(owner_id)).await;
    let ag_with_outside_owner = seed_agent(&su, ws, Some(outside_member_id)).await;
    let ag_with_guest_owner = seed_agent(&su, ws, Some(ws_guest_id)).await;
    let ag_with_susp_owner = seed_agent(&su, ws, Some(susp_member_id)).await;
    let ag_no_owner = seed_agent(&su, ws, None).await;
    for ag in [
        ag_with_eligible_owner,
        ag_owned_by_creator,
        ag_with_outside_owner,
        ag_with_guest_owner,
        ag_with_susp_owner,
        ag_no_owner,
    ] {
        seat(&su, ws, pub_ch, ag, "member").await;
    }

    let ag_bearer = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), ARRAY['messages:write']::text[], 'ag')",
    )
    .bind(ws)
    .bind(ag_no_owner)
    .bind(&ag_bearer)
    .execute(&su)
    .await
    .expect("agent bearer");

    let base = start_server(&op_email).await;
    let http = reqwest::Client::new();
    let owner_jwt = login(&http, &base, ws, &owner_email).await;
    let admin_jwt = login(&http, &base, ws, &admin_email).await;
    let out_admin_jwt = login(&http, &base, ws, &out_admin_email).await;
    let ch_admin_jwt = login(&http, &base, ws, &ch_admin_email).await;
    let member_jwt = login(&http, &base, ws, &member_email).await;
    let owner_cand_jwt = login(&http, &base, ws, &owner_cand_email).await;
    let guest_jwt = login(&http, &base, ws, &ws_guest_email).await;
    let op_jwt = login(&http, &base, ws, &op_email).await;
    let coll = format!("{base}/v1/workspaces/{ws}/webhooks");

    // Create public & private installations -> creator is self-accepted at creation (AC-3).
    let pub_created: Value = http
        .post(&coll)
        .bearer_auth(&owner_jwt)
        .json(&json!({"channelId": pub_ch, "mode": "raw_json", "label": "pub"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let pub_id = pub_created["installation"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let pub_url = format!("{base}{}", pub_created["url"].as_str().unwrap());
    assert_eq!(
        pub_created["installation"]["assigneeMemberId"],
        owner_id.to_string()
    );
    assert!(pub_created["installation"]["assigneeAcceptedAtMs"].is_i64());
    assert!(pub_created["installation"]
        .get("pendingAssigneeMemberId")
        .is_none());

    let priv_created: Value = http
        .post(&coll)
        .bearer_auth(&owner_jwt)
        .json(&json!({"channelId": priv_ch, "mode": "raw_json", "label": "priv"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let priv_id = priv_created["installation"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // AC-1: 5 non-admin roles refused (403); outside admin on private channel gets 404 + 0 changes.
    for (who, jwt) in [
        ("ch_admin", &ch_admin_jwt),
        ("member", &member_jwt),
        ("guest", &guest_jwt),
        ("agent", &ag_bearer),
        ("operator", &op_jwt),
    ] {
        let r = http
            .patch(format!("{coll}/{pub_id}"))
            .bearer_auth(jwt)
            .json(&json!({"assigneeMemberId": member_id}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403, "{who}");
    }
    let out_priv = http
        .patch(format!("{coll}/{priv_id}"))
        .bearer_auth(&admin_jwt)
        .json(&json!({"assigneeMemberId": member_id}))
        .send()
        .await
        .unwrap();
    assert_eq!(out_priv.status(), 404);
    assert_eq!(
        db_assignee_state(&su, &priv_id).await,
        (Some(owner_id), None, false)
    );

    // AC-2: ineligible assignees & multi-person payloads rejected (4xx, 0 DB changes).
    for (why, body) in [
        (
            "outside channel",
            json!({"assigneeMemberId": outside_member_id}),
        ),
        ("suspended", json!({"assigneeMemberId": susp_member_id})),
        ("workspace guest", json!({"assigneeMemberId": ws_guest_id})),
        ("channel guest", json!({"assigneeMemberId": ch_guest_id})),
        ("agent member", json!({"assigneeMemberId": ag_no_owner})),
        (
            "foreign workspace human",
            json!({"assigneeMemberId": foreign_human_id}),
        ),
        (
            "array of two",
            json!({"assigneeMemberId": [member_id, admin_id]}),
        ),
        (
            "comma list",
            json!({"assigneeMemberId": format!("{member_id},{admin_id}")}),
        ),
    ] {
        let st = http
            .patch(format!("{coll}/{pub_id}"))
            .bearer_auth(&owner_jwt)
            .json(&body)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16();
        assert!((400..500).contains(&st), "{why} got {st}");
    }
    assert_eq!(
        db_assignee_state(&su, &pub_id).await,
        (Some(owner_id), None, false)
    );

    // AC-2: agent owner absent/outside/suspended/guest -> falls back to creating admin (no pending).
    for ag in [
        ag_no_owner,
        ag_with_outside_owner,
        ag_with_susp_owner,
        ag_with_guest_owner,
    ] {
        let r = http
            .patch(format!("{coll}/{pub_id}"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"assignedAgentId": ag, "automationStage": "notify_only"}))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        assert_eq!(
            db_assignee_state(&su, &pub_id).await,
            (Some(owner_id), None, false)
        );
    }

    // AC-2 & AC-3: agent whose owner is eligible in channel -> auto-nominated (owner_cand_id),
    // interim creator stays active until owner_cand_id accepts.
    let auto_r: Value = http
        .patch(format!("{coll}/{pub_id}"))
        .bearer_auth(&owner_jwt)
        .json(&json!({"assignedAgentId": ag_with_eligible_owner, "automationStage": "notify_only"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        auto_r["installation"]["assigneeMemberId"],
        owner_id.to_string()
    );
    assert_eq!(
        auto_r["installation"]["pendingAssigneeMemberId"],
        owner_cand_id.to_string()
    );

    // AC-3: admin proxy acceptance fails (403 assignee_self_decision_required), 0 transition.
    let proxy = http
        .post(format!("{coll}/{pub_id}/assignee-decision"))
        .bearer_auth(&owner_jwt)
        .json(&json!({"decision": "accept"}))
        .send()
        .await
        .unwrap();
    assert_eq!(proxy.status(), 403);
    assert_eq!(
        db_assignee_state(&su, &pub_id).await,
        (Some(owner_id), Some(owner_cand_id), false)
    );

    // Outside admin calling assignee-decision on private channel -> 404 (existence hidden).
    let priv_out_dec = http
        .post(format!("{coll}/{priv_id}/assignee-decision"))
        .bearer_auth(&admin_jwt)
        .json(&json!({"decision": "accept"}))
        .send()
        .await
        .unwrap();
    assert_eq!(priv_out_dec.status(), 404);

    // Nominee accepts themselves -> assignee transitions to owner_cand_id, pending clears (AC-3).
    let accepted: Value = http
        .post(format!("{coll}/{pub_id}/assignee-decision"))
        .bearer_auth(&owner_cand_jwt)
        .json(&json!({"decision": "accept"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(accepted["assigneeMemberId"], owner_cand_id.to_string());
    assert!(accepted.get("pendingAssigneeMemberId").is_none());
    assert_eq!(
        db_assignee_state(&su, &pub_id).await,
        (Some(owner_cand_id), None, false)
    );

    // Explicit nomination of another eligible member keeps owner_cand_id until member_id accepts.
    let nom = http
        .patch(format!("{coll}/{pub_id}"))
        .bearer_auth(&admin_jwt)
        .json(&json!({"assigneeMemberId": member_id}))
        .send()
        .await
        .unwrap();
    assert_eq!(nom.status(), 200);
    assert_eq!(
        db_assignee_state(&su, &pub_id).await,
        (Some(owner_cand_id), Some(member_id), false)
    );
    // Proxy accept by nominating admin fails (403), 0 transition.
    assert_eq!(
        http.post(format!("{coll}/{pub_id}/assignee-decision"))
            .bearer_auth(&admin_jwt)
            .json(&json!({"decision": "accept"}))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        db_assignee_state(&su, &pub_id).await,
        (Some(owner_cand_id), Some(member_id), false)
    );
    // Self-accept by member_id succeeds.
    assert_eq!(
        http.post(format!("{coll}/{pub_id}/assignee-decision"))
            .bearer_auth(&member_jwt)
            .json(&json!({"decision": "accept"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        db_assignee_state(&su, &pub_id).await,
        (Some(member_id), None, false)
    );

    // 검수: inbound webhook request body carrying assignee fields cannot alter DB or props.
    let deliver = http
        .post(&pub_url)
        .json(&json!({
            "text": "external signal",
            "assigneeMemberId": admin_id,
            "assignee_member_id": admin_id,
            "pendingAssigneeMemberId": owner_id,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(deliver.status(), 201);
    assert_eq!(
        db_assignee_state(&su, &pub_id).await,
        (Some(member_id), None, false)
    );

    // H-2 (part 2): workspace admin outside a public channel creates with NULL assignee and cannot
    // open automation without an eligible accepted assignee.
    let out_pub_created: Value = http
        .post(&coll)
        .bearer_auth(&out_admin_jwt)
        .json(&json!({"channelId": pub_ch, "mode": "raw_json", "label": "out-pub"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let out_pub_id = out_pub_created["installation"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(out_pub_created["installation"]
        .get("assigneeMemberId")
        .is_none());
    assert!(out_pub_created["installation"]
        .get("assigneeAcceptedAtMs")
        .is_none());
    assert_eq!(
        db_assignee_state(&su, &out_pub_id).await,
        (None, None, false)
    );
    assert_eq!(
        http.patch(format!("{coll}/{out_pub_id}"))
            .bearer_auth(&out_admin_jwt)
            .json(&json!({"assignedAgentId": ag_no_owner}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(
        db_assignee_state(&su, &out_pub_id).await,
        (None, None, false)
    );
    let _ = out_admin_id;

    // H-1: another admin sending `assigneeMemberId: null` must never proxy-accept `created_by`
    // (neither as fallback nor as agent owner) after creator is no longer the active assignee.
    sqlx::query(
        "UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1::uuid",
    )
    .bind(&pub_id)
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(
        http.patch(format!("{coll}/{pub_id}"))
            .bearer_auth(&admin_jwt)
            .json(&json!({"assigneeMemberId": null}))
            .send()
            .await
            .unwrap()
            .status(),
        400,
        "clearing assignee to null by another admin while active automation runs must be refused"
    );
    assert_eq!(
        db_assignee_state(&su, &pub_id).await,
        (Some(member_id), None, false)
    );
    // Creator creates a fresh hook, assigns creator-owned agent, then withdraws -> paused & NULL.
    let h_null_created: Value = http
        .post(&coll)
        .bearer_auth(&owner_jwt)
        .json(&json!({"channelId": pub_ch, "mode": "raw_json", "label": "null-guard"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let h_null_id = h_null_created["installation"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        http.patch(format!("{coll}/{h_null_id}"))
            .bearer_auth(&owner_jwt)
            .json(
                &json!({"assignedAgentId": ag_owned_by_creator, "automationStage": "notify_only"})
            )
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        http.post(format!("{coll}/{h_null_id}/assignee-decision"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"decision": "withdraw"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(db_assignee_state(&su, &h_null_id).await, (None, None, true));
    // Another admin tries `assigneeMemberId: null` + `automationPaused: false` -> 400, 0 change.
    assert_eq!(
        http.patch(format!("{coll}/{h_null_id}"))
            .bearer_auth(&admin_jwt)
            .json(&json!({"assigneeMemberId": null, "automationPaused": false}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(db_assignee_state(&su, &h_null_id).await, (None, None, true));
    // Another admin sending `assigneeMemberId: null` while paused only nominates creator as pending.
    assert_eq!(
        http.patch(format!("{coll}/{h_null_id}"))
            .bearer_auth(&admin_jwt)
            .json(&json!({"assigneeMemberId": null}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        db_assignee_state(&su, &h_null_id).await,
        (None, Some(owner_id), true)
    );

    // AC-6 & H-3: DB CHECK/FK constraints (NO ACTION, not SET NULL) + FORCE RLS foreign-workspace
    // read/update = 0 rows.
    for fk_name in [
        "webhook_installation_assignee_member_fk",
        "webhook_installation_pending_assignee_fk",
        "webhook_installation_pending_nominated_by_fk",
    ] {
        let confdeltype: String = sqlx::query_scalar(
            "SELECT confdeltype::text FROM pg_constraint \
              WHERE conrelid = 'webhook_installation'::regclass AND conname = $1",
        )
        .bind(fk_name)
        .fetch_one(&su)
        .await
        .expect("fk constraint must exist");
        assert_eq!(
            confdeltype, "a",
            "{fk_name} must be NO ACTION ('a') so it never contradicts paired CHECK constraints"
        );
    }
    let ck_err = sqlx::query(
        "UPDATE webhook_installation SET assignee_accepted_at = NULL WHERE id = $1::uuid",
    )
    .bind(&pub_id)
    .execute(&su)
    .await
    .unwrap_err();
    assert_eq!(
        ck_err.as_database_error().and_then(|e| e.code()).as_deref(),
        Some("23514")
    );
    let fk_err =
        sqlx::query("UPDATE webhook_installation SET assignee_member_id = $2 WHERE id = $1::uuid")
            .bind(&pub_id)
            .bind(foreign_human_id)
            .execute(&su)
            .await
            .unwrap_err();
    assert_eq!(
        fk_err.as_database_error().and_then(|e| e.code()).as_deref(),
        Some("23503")
    );

    let app = momo_app_pool().await;
    let pid_rls = pub_id.clone();
    let (foreign_read, foreign_updated): (i64, u64) =
        momo_db::with_tenant_tx(&app, other_ws, move |conn| {
            Box::pin(async move {
                let cnt: i64 = sqlx::query_scalar(
                    "SELECT count(*)::bigint FROM webhook_installation WHERE id = $1::uuid",
                )
                .bind(&pid_rls)
                .fetch_one(&mut *conn)
                .await?;
                let upd = sqlx::query(
                    "UPDATE webhook_installation SET automation_paused = true WHERE id = $1::uuid",
                )
                .bind(&pid_rls)
                .execute(&mut *conn)
                .await?
                .rows_affected();
                Ok((cnt, upd))
            })
        })
        .await
        .expect("foreign tenant tx");
    assert_eq!(foreign_read, 0);
    assert_eq!(foreign_updated, 0);
}

/// AC-4, AC-5, 검수:
/// - Accept-time eligibility re-check refuses a nominee who left or became guest before accepting
/// - Swapping both interim creator and accepted assignee through channel leave, channel remove,
///   workspace leave, workspace remove, suspend, workspace guest, channel guest, decline, and
///   withdraw immediately sets `automation_paused = true` and notifies ONLY active workspace
///   admins inside the signal channel (0 to outside admin, 0 to non-admin)
/// - While paused: receiving stays 201, `agent_run` = 0, `agent_job` = 0, credit reservations = 0,
///   and reinstating/rejoining/restoring role does NOT auto-unpause until a human re-enables it
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn webhook_assignee_loss_decline_withdraw_pause_notify_and_zero_jobs() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = seed_workspace(&su, "wh-loss").await;

    let (owner_id, owner_email) = seed_human(&su, ws, "owner", "active").await;
    let (in_admin_id, in_admin_email) = seed_human(&su, ws, "admin", "active").await;
    let (out_admin_id, _) = seed_human(&su, ws, "admin", "active").await;
    let (m1_id, m1_email) = seed_human(&su, ws, "member", "active").await;
    let (m2_id, m2_email) = seed_human(&su, ws, "member", "active").await;
    let (m3_id, m3_email) = seed_human(&su, ws, "member", "active").await;
    let (m4_id, m4_email) = seed_human(&su, ws, "member", "active").await;
    let (m5_id, m5_email) = seed_human(&su, ws, "member", "active").await;
    let (_, op_email) = seed_human(&su, ws, "member", "active").await;

    let ch = seed_channel(&su, ws, "private", owner_id).await;
    for m in [owner_id, in_admin_id, m1_id, m2_id, m3_id, m4_id, m5_id] {
        seat(&su, ws, ch, m, "member").await;
    }
    let ag = seed_agent(&su, ws, None).await;
    seat(&su, ws, ch, ag, "member").await;

    let base = start_server(&op_email).await;
    let http = reqwest::Client::new();
    let owner_jwt = login(&http, &base, ws, &owner_email).await;
    let in_admin_jwt = login(&http, &base, ws, &in_admin_email).await;
    let m1_jwt = login(&http, &base, ws, &m1_email).await;
    let m2_jwt = login(&http, &base, ws, &m2_email).await;
    let m3_jwt = login(&http, &base, ws, &m3_email).await;
    let m4_jwt = login(&http, &base, ws, &m4_email).await;
    let m5_jwt = login(&http, &base, ws, &m5_email).await;
    let coll = format!("{base}/v1/workspaces/{ws}/webhooks");

    let mk_hook = |jwt: &str, label: &str| {
        let http = http.clone();
        let coll = coll.clone();
        let su = su.clone();
        let jwt = jwt.to_string();
        let label = label.to_string();
        async move {
            let c: Value = http
                .post(&coll)
                .bearer_auth(&jwt)
                .json(&json!({"channelId": ch, "mode": "raw_json", "label": label}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let id = c["installation"]["id"].as_str().unwrap().to_string();
            let url = c["url"].as_str().unwrap().to_string();
            assert_eq!(
                http.patch(format!("{coll}/{id}"))
                    .bearer_auth(&jwt)
                    .json(&json!({"assignedAgentId": ag, "automationStage": "notify_only"}))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                200
            );
            sqlx::query(
                "UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1::uuid",
            )
            .bind(&id)
            .execute(&su)
            .await
            .unwrap();
            (id, url)
        }
    };

    let (h_main, h_main_url) = mk_hook(&owner_jwt, "main").await;
    let (h_interim, _) = mk_hook(&in_admin_jwt, "interim").await;

    // 1) Accept-time eligibility re-check: nominate m1, then make m1 ineligible in DB (simulating
    //    stale pending state) -> accept refused (403 assignee_not_eligible), 0 transition.
    assert_eq!(
        http.patch(format!("{coll}/{h_main}"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"assigneeMemberId": m1_id}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    sqlx::query("UPDATE membership SET role = 'guest'::membership_role WHERE channel_id = $1 AND member_id = $2")
        .bind(ch)
        .bind(m1_id)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        http.post(format!("{coll}/{h_main}/assignee-decision"))
            .bearer_auth(&m1_jwt)
            .json(&json!({"decision": "accept"}))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        db_assignee_state(&su, &h_main).await,
        (Some(owner_id), Some(m1_id), false)
    );
    sqlx::query("UPDATE membership SET role = 'member'::membership_role WHERE channel_id = $1 AND member_id = $2")
        .bind(ch)
        .bind(m1_id)
        .execute(&su)
        .await
        .unwrap();

    // 2) Nominee declines -> immediately paused + channel workspace admins notified (0 outside/non-admin).
    assert_eq!(
        http.post(format!("{coll}/{h_main}/assignee-decision"))
            .bearer_auth(&m1_jwt)
            .json(&json!({"decision": "decline"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        db_assignee_state(&su, &h_main).await,
        (Some(owner_id), None, true)
    );
    let recips = pause_notice_recipients(&su, ws, &h_main).await;
    assert!(recips.contains(&owner_id) && recips.contains(&in_admin_id));
    assert!(!recips.contains(&out_admin_id) && !recips.contains(&m1_id));

    // AC-5: while paused, inbound delivery still succeeds (201) with 0 agent_run, 0 agent_job,
    // 0 credit reservations — even when signal_run_in_tx is invoked with all RemainingChecks open.
    assert_eq!(
        http.post(format!("{base}{h_main_url}"))
            .json(&json!({"text": "signal while paused"}))
            .send()
            .await
            .unwrap()
            .status(),
        201
    );
    let token_raw = h_main_url.strip_prefix("/hooks/").unwrap();
    let app = momo_app_pool().await;
    let tok_hash = momo_webhook::token_hash(token_raw);
    let dispatch = momo_db::with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let target = load_url_token_ingress(conn, ws, &tok_hash)
                .await?
                .expect("target");
            let gate = address_gate_state(&target);
            let runtime = SignalDispatchRuntime {
                gateway_enabled: true,
                hosted_delivery_enabled: true,
                context_max_messages: 20,
                instance_id: None,
            };
            signal_run_in_tx(
                conn,
                SignalAddress {
                    workspace_id: ws,
                    address_id: target.installation_id,
                    channel_id: target.channel_id,
                },
                SignalMessageContext {
                    signal_id: Uuid::new_v4(),
                    message_id: Uuid::new_v4(),
                    message_seq: 1,
                    author_member_id: target.author_member_id,
                    body: "paused",
                    hlc_ts: 1,
                    group_key: "g1",
                    self_reentry: false,
                },
                &gate,
                RemainingChecks {
                    assignee_person_valid: true,
                    execution_site_confirmed: true,
                    switches_on: true,
                    group_idle: true,
                },
                &runtime,
            )
            .await
        })
    })
    .await
    .unwrap();
    assert_eq!(
        dispatch,
        SignalDispatch::PostOnly(PostOnlyReason::AutomationPaused)
    );
    for table_sql in [
        "SELECT count(*)::bigint FROM agent_run WHERE workspace_id = $1",
        "SELECT count(*)::bigint FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'",
        "SELECT count(*)::bigint FROM model_key_attempt WHERE workspace_id = $1",
        "SELECT count(*)::bigint FROM credit_entry WHERE workspace_id = $1",
    ] {
        let n: i64 = sqlx::query_scalar(table_sql)
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
        assert_eq!(n, 0, "{table_sql}");
    }

    // #7987: manual resume over PATCH is refused (400 webhook_automation_unavailable);
    // nominate m1, unpause pre-existing row in DB, m1 accepts -> m1 leaves channel -> paused!
    assert_eq!(
        http.patch(format!("{coll}/{h_main}"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"automationPaused": false, "assigneeMemberId": m1_id}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(
        http.patch(format!("{coll}/{h_main}"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"assigneeMemberId": m1_id}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    sqlx::query("UPDATE webhook_installation SET automation_paused = false WHERE id = $1::uuid")
        .bind(&h_main)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        http.post(format!("{coll}/{h_main}/assignee-decision"))
            .bearer_auth(&m1_jwt)
            .json(&json!({"decision": "accept"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        http.delete(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/members/me"
        ))
        .bearer_auth(&m1_jwt)
        .send()
        .await
        .unwrap()
        .status(),
        200
    );
    assert_eq!(db_assignee_state(&su, &h_main).await, (None, None, true));

    // Trying to resume without an eligible assignee (and #7987 resume/stage cut) is refused (400).
    for bad in [
        json!({"automationPaused": false}),
        json!({"assignedAgentId": null, "automationPaused": false}),
        json!({"automationStage": "notify_only", "automationPaused": false}),
        json!({"automationStage": "open_work"}),
        json!({"automationStage": "open_work", "automationPaused": true}),
    ] {
        assert_eq!(
            http.patch(format!("{coll}/{h_main}"))
                .bearer_auth(&owner_jwt)
                .json(&bad)
                .send()
                .await
                .unwrap()
                .status(),
            400,
            "must refuse {bad}"
        );
    }
    assert_eq!(db_assignee_state(&su, &h_main).await, (None, None, true));

    // 3) Accepted assignee m2 suspended -> paused; reinstating does NOT auto-unpause (AC-4, AC-5).
    assert_eq!(
        http.patch(format!("{coll}/{h_main}"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"assigneeMemberId": m2_id}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        http.post(format!("{coll}/{h_main}/assignee-decision"))
            .bearer_auth(&m2_jwt)
            .json(&json!({"decision": "accept"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    // Accepting alone does NOT auto-unpause (AC-5); PATCH resume refused (#7987); SQL-unpause to test trigger.
    assert_eq!(
        db_assignee_state(&su, &h_main).await,
        (Some(m2_id), None, true)
    );
    assert_eq!(
        http.patch(format!("{coll}/{h_main}"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"automationPaused": false}))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    sqlx::query("UPDATE webhook_installation SET automation_paused = false WHERE id = $1::uuid")
        .bind(&h_main)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        http.post(format!("{base}/v1/workspaces/{ws}/members/{m2_id}/suspend"))
            .bearer_auth(&owner_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(db_assignee_state(&su, &h_main).await, (None, None, true));
    assert_eq!(
        http.post(format!(
            "{base}/v1/workspaces/{ws}/members/{m2_id}/reinstate"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .status(),
        200
    );
    assert_eq!(db_assignee_state(&su, &h_main).await, (None, None, true));

    // 4) Accepted assignee m3 converted to workspace guest -> paused; restoring role keeps paused.
    assert_eq!(
        http.patch(format!("{coll}/{h_main}"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"assigneeMemberId": m3_id}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        http.post(format!("{coll}/{h_main}/assignee-decision"))
            .bearer_auth(&m3_jwt)
            .json(&json!({"decision": "accept"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    sqlx::query("UPDATE webhook_installation SET automation_paused = false WHERE id = $1::uuid")
        .bind(&h_main)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        http.patch(format!("{base}/v1/workspaces/{ws}/members/{m3_id}/role"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"role": "guest"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(db_assignee_state(&su, &h_main).await, (None, None, true));
    assert_eq!(
        http.patch(format!("{base}/v1/workspaces/{ws}/members/{m3_id}/role"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"role": "member"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(db_assignee_state(&su, &h_main).await, (None, None, true));

    // 5) Accepted assignee m4: channel guest -> paused; re-accept after restore -> withdraw -> paused;
    //    re-accept -> workspace leave -> paused.
    assert_eq!(
        http.patch(format!("{coll}/{h_main}"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"assigneeMemberId": m4_id}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        http.post(format!("{coll}/{h_main}/assignee-decision"))
            .bearer_auth(&m4_jwt)
            .json(&json!({"decision": "accept"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    sqlx::query("UPDATE webhook_installation SET automation_paused = false WHERE id = $1::uuid")
        .bind(&h_main)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        http.patch(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/members/{m4_id}/role"
        ))
        .bearer_auth(&owner_jwt)
        .json(&json!({"role": "guest"}))
        .send()
        .await
        .unwrap()
        .status(),
        200
    );
    assert_eq!(db_assignee_state(&su, &h_main).await, (None, None, true));
    // Restore m4, re-assign, accept, SQL-unpause, then withdraw.
    assert_eq!(
        http.patch(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/members/{m4_id}/role"
        ))
        .bearer_auth(&owner_jwt)
        .json(&json!({"role": "member"}))
        .send()
        .await
        .unwrap()
        .status(),
        200
    );
    assert_eq!(
        http.patch(format!("{coll}/{h_main}"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"assigneeMemberId": m4_id}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        http.post(format!("{coll}/{h_main}/assignee-decision"))
            .bearer_auth(&m4_jwt)
            .json(&json!({"decision": "accept"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    sqlx::query("UPDATE webhook_installation SET automation_paused = false WHERE id = $1::uuid")
        .bind(&h_main)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        http.post(format!("{coll}/{h_main}/assignee-decision"))
            .bearer_auth(&m4_jwt)
            .json(&json!({"decision": "withdraw"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(db_assignee_state(&su, &h_main).await, (None, None, true));

    // 6) Accepted assignee m5 leaves workspace -> paused.
    assert_eq!(
        http.patch(format!("{coll}/{h_main}"))
            .bearer_auth(&owner_jwt)
            .json(&json!({"assigneeMemberId": m5_id}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        http.post(format!("{coll}/{h_main}/assignee-decision"))
            .bearer_auth(&m5_jwt)
            .json(&json!({"decision": "accept"}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    sqlx::query("UPDATE webhook_installation SET automation_paused = false WHERE id = $1::uuid")
        .bind(&h_main)
        .execute(&su)
        .await
        .unwrap();
    assert_eq!(
        http.delete(format!("{base}/v1/workspaces/{ws}/members/me"))
            .bearer_auth(&m5_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(db_assignee_state(&su, &h_main).await, (None, None, true));

    // 7) Interim creator (in_admin_id) on h_interim removed from channel -> paused + owner_id
    //    notified (and out_admin_id still receives 0 notices).
    assert_eq!(
        http.delete(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/members/{in_admin_id}"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .status(),
        200
    );
    assert_eq!(db_assignee_state(&su, &h_interim).await, (None, None, true));
    let interim_recips = pause_notice_recipients(&su, ws, &h_interim).await;
    assert_eq!(interim_recips, vec![owner_id]);
    assert!(!interim_recips.contains(&out_admin_id));
}

/// #7832 (ADR-0235 D2 · D4 · D5 · D9, ADR-0229 R80): live `assignee_person_valid` check at
/// ingress (interim creator & accepted assignee pass; nominated-only, body spoofing, withdraw,
/// decline, suspend, guest, archive, private-channel leave + stale re-check, foreign workspace,
/// revocation-first HTTP race all yield 0 runs/jobs/credits; dedupe 0 dup posts; switches_on off).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn webhook_ingress_assignee_recheck_race_and_dedupe() {
    ensure_schema_and_roles();
    let (su, app) = (superuser_pool().await, momo_app_pool().await);
    let ws = seed_workspace(&su, "wh-ing").await;
    let other_ws = seed_workspace(&su, "wh-ing-o").await;
    let (owner_id, owner_em) = seed_human(&su, ws, "owner", "active").await;
    let (_, op_em) = seed_human(&su, ws, "member", "active").await;
    let (foreign_id, _) = seed_human(&su, other_ws, "owner", "active").await;
    let priv_ch = seed_channel(&su, ws, "private", owner_id).await;
    let arch_ch = seed_channel(&su, ws, "public", owner_id).await;
    let ag_ok = seed_agent(&su, ws, None).await;
    let ag_hm = seed_agent(&su, ws, None).await;
    sqlx::query("UPDATE agent SET base_url=$2 WHERE member_id=$1")
        .bind(ag_hm)
        .bind(COHOSTED_HERMES_BASE_URL)
        .execute(&su)
        .await
        .unwrap();
    for m in [owner_id, ag_ok, ag_hm] {
        seat(&su, ws, priv_ch, m, "member").await;
    }
    for m in [owner_id, ag_ok] {
        seat(&su, ws, arch_ch, m, "member").await;
    }
    let (base, http) = (start_server(&op_em).await, reqwest::Client::new());
    let owner_jwt = login(&http, &base, ws, &owner_em).await;
    let mut mems = Vec::new();
    for _ in 0..4 {
        let (id, em) = seed_human(&su, ws, "member", "active").await;
        seat(&su, ws, priv_ch, id, "member").await;
        mems.push((id, login(&http, &base, ws, &em).await));
    }
    let [(m_ok, m_ok_jwt), (m_leave, m_leave_jwt), (m_susp, m_susp_jwt), (m_guest, m_guest_jwt)] =
        mems.try_into().unwrap();
    let ws_api = format!("{base}/v1/workspaces/{ws}");
    let coll = format!("{ws_api}/webhooks");

    async fn hit(req: reqwest::RequestBuilder, want: u16) {
        assert_eq!(req.send().await.unwrap().status().as_u16(), want);
    }
    async fn eval_t(
        app: &PgPool,
        ws: Uuid,
        t: momo_webhook::IngressTarget,
        unpause: bool,
    ) -> (RemainingChecks, SignalDispatch) {
        momo_db::with_tenant_tx(app, ws, move |conn| {
            Box::pin(async move {
                let c = remaining_checks_for_ingress_in_tx(conn, ws, &t, None).await?;
                let mut g = address_gate_state(&t);
                g.automation_paused &= !unpause;
                let at = SignalAddress {
                    workspace_id: ws,
                    address_id: t.installation_id,
                    channel_id: t.channel_id,
                };
                Ok((c, decide_signal_job_in_tx(conn, at, &g, c).await?))
            })
        })
        .await
        .unwrap()
    }
    async fn load_t(app: &PgPool, ws: Uuid, h: &str) -> momo_webhook::IngressTarget {
        let h = h.to_string();
        momo_db::with_tenant_tx(app, ws, move |conn| {
            Box::pin(async move { Ok(load_url_token_ingress(conn, ws, &h).await?.unwrap()) })
        })
        .await
        .unwrap()
    }
    async fn zero_jobs(su: &PgPool, ws: Uuid, other_ws: Uuid) {
        for q in [
            "SELECT count(*)::bigint FROM agent_run WHERE workspace_id IN ($1,$2)",
            "SELECT count(*)::bigint FROM outbox WHERE workspace_id IN ($1,$2) AND kind='agent_job'",
            "SELECT count(*)::bigint FROM credit_entry WHERE workspace_id IN ($1,$2)",
        ] {
            let n: i64 = sqlx::query_scalar(q).bind(ws).bind(other_ws).fetch_one(su).await.unwrap();
            assert_eq!(n, 0, "{q}");
        }
    }

    let mut hooks = Vec::new();
    for (ch, lbl) in [(priv_ch, "priv-ing"), (arch_ch, "arch-ing")] {
        let b = json!({"channelId": ch, "mode": "raw_json", "label": lbl});
        let req = http.post(&coll).bearer_auth(&owner_jwt).json(&b);
        let c: Value = req.send().await.unwrap().json().await.unwrap();
        let id = c["installation"]["id"].as_str().unwrap().to_string();
        let url = c["url"].as_str().unwrap().to_string();
        let h = token_hash(url.strip_prefix("/hooks/").unwrap());
        let p = http.patch(format!("{coll}/{id}")).bearer_auth(&owner_jwt);
        hit(
            p.json(&json!({"assignedAgentId": ag_ok, "automationStage": "notify_only"})),
            200,
        )
        .await;
        sqlx::query(
            "UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1::uuid",
        )
        .bind(&id)
        .execute(&su)
        .await
        .unwrap();
        hooks.push((id, url, h));
    }
    let [(h_priv, h_priv_url, h_priv_h), (_, h_arch_url, h_arch_h)] = hooks.try_into().unwrap();
    let (h_priv_api, h_priv_in) = (format!("{coll}/{h_priv}"), format!("{base}{h_priv_url}"));
    let h_priv_dec = format!("{h_priv_api}/assignee-decision");
    let patch_p = |b: Value| http.patch(&h_priv_api).bearer_auth(&owner_jwt).json(&b);
    let dec_p = |jwt: &str, d: &str| {
        http.post(&h_priv_dec)
            .bearer_auth(jwt)
            .json(&json!({"decision": d}))
    };
    let post_p = |b: Value| http.post(&h_priv_in).json(&b);
    let (d_sw, d_asgn, d_paused) = (
        SignalDispatch::Blocked(SignalCheck::Switches),
        SignalDispatch::Blocked(SignalCheck::AssigneePerson),
        SignalDispatch::PostOnly(PostOnlyReason::AutomationPaused),
    );

    // AC-1: interim creator while nominee pending passes; switches_on closed; 0 jobs.
    hit(patch_p(json!({"assigneeMemberId": m_ok})), 200).await;
    let (ic, idisp) = eval_t(&app, ws, load_t(&app, ws, &h_priv_h).await, false).await;
    assert!(
        ic.assignee_person_valid
            && ic.execution_site_confirmed
            && !ic.switches_on
            && !ic.group_idle
    );
    assert_eq!(idisp, d_sw);
    hit(post_p(json!({"title": "interim"})), 201).await;
    zero_jobs(&su, ws, other_ws).await;

    // AC-1 (accepted) + AC-3 (dedupe 0 dup posts + execution site preserved + 0 jobs).
    hit(dec_p(&m_ok_jwt, "accept"), 200).await;
    let (ac, adisp) = eval_t(&app, ws, load_t(&app, ws, &h_priv_h).await, false).await;
    assert!(
        ac.assignee_person_valid && ac.execution_site_confirmed && !ac.switches_on && adisp == d_sw
    );
    let q_msg = "SELECT count(*)::bigint FROM message WHERE workspace_id=$1 AND channel_id=$2 AND type='text'";
    let cnt = || async {
        sqlx::query_scalar::<_, i64>(q_msg)
            .bind(ws)
            .bind(priv_ch)
            .fetch_one(&su)
            .await
            .unwrap()
    };
    let before = cnt().await;
    let d1 = post_p(json!({"title": "dedupe"})).send().await.unwrap();
    let d2 = post_p(json!({"title": "dedupe"})).send().await.unwrap();
    assert_eq!((d1.status().as_u16(), d2.status().as_u16()), (201, 200));
    let (d1b, d2b): (Value, Value) = (d1.json().await.unwrap(), d2.json().await.unwrap());
    assert!(d2b["duplicate"] == json!(true) && d2b["messageId"] == d1b["messageId"]);
    assert_eq!(cnt().await, before + 1);
    hit(
        patch_p(json!({"assignedAgentId": ag_hm, "automationStage": "notify_only"})),
        200,
    )
    .await;
    sqlx::query(
        "UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1::uuid",
    )
    .bind(&h_priv)
    .execute(&su)
    .await
    .unwrap();
    let (hc, hd) = eval_t(&app, ws, load_t(&app, ws, &h_priv_h).await, false).await;
    assert!(hc.assignee_person_valid && !hc.execution_site_confirmed && !hc.switches_on);
    assert_eq!(hd, SignalDispatch::Blocked(SignalCheck::ExecutionSite));
    hit(
        patch_p(json!({"assignedAgentId": ag_ok, "automationStage": "notify_only"})),
        200,
    )
    .await;
    sqlx::query(
        "UPDATE webhook_installation SET automation_stage = 'open_work' WHERE id = $1::uuid",
    )
    .bind(&h_priv)
    .execute(&su)
    .await
    .unwrap();
    zero_jobs(&su, ws, other_ws).await;

    // AC-1 & AC-2: withdraw -> nominated-only + body spoofing never pass; decline -> paused.
    hit(dec_p(&m_ok_jwt, "withdraw"), 200).await;
    hit(patch_p(json!({"assigneeMemberId": m_leave})), 200).await;
    let nom_t = load_t(&app, ws, &h_priv_h).await;
    let (nom_c, nom_d) = eval_t(&app, ws, nom_t.clone(), false).await;
    assert!(!nom_c.assignee_person_valid && nom_d == d_paused);
    assert_eq!(eval_t(&app, ws, nom_t, true).await.1, d_asgn);
    let sp = json!({"title": "spoof", "assigneeMemberId": m_leave, "assignee_member_id": m_leave});
    hit(post_p(sp), 201).await;
    let (sp_c, _) = eval_t(&app, ws, load_t(&app, ws, &h_priv_h).await, false).await;
    assert!(!sp_c.assignee_person_valid);
    hit(dec_p(&m_leave_jwt, "decline"), 200).await;
    let (_, dec_d) = eval_t(&app, ws, load_t(&app, ws, &h_priv_h).await, false).await;
    assert_eq!(dec_d, d_paused);
    hit(post_p(json!({"title": "declined"})), 201).await;

    // AC-2: private-channel leave (fresh + stale: dropping member check fails red), suspend, guest.
    let r0 = http
        .delete(format!("{ws_api}/channels/{priv_ch}/members/me"))
        .bearer_auth(&m_leave_jwt);
    let r1 = http
        .post(format!("{ws_api}/members/{m_susp}/suspend"))
        .bearer_auth(&owner_jwt);
    let r2 = http
        .patch(format!("{ws_api}/members/{m_guest}/role"))
        .bearer_auth(&owner_jwt)
        .json(&json!({"role": "guest"}));
    for (uid, jwt, tag, rev) in [
        (m_leave, &m_leave_jwt, "leave", r0),
        (m_susp, &m_susp_jwt, "suspend", r1),
        (m_guest, &m_guest_jwt, "guest", r2),
    ] {
        hit(patch_p(json!({"assigneeMemberId": uid})), 200).await;
        hit(dec_p(jwt, "accept"), 200).await;
        hit(patch_p(json!({"automationPaused": false})), 400).await;
        sqlx::query(
            "UPDATE webhook_installation SET automation_paused = false WHERE id = $1::uuid",
        )
        .bind(&h_priv)
        .execute(&su)
        .await
        .unwrap();
        let stale_t = load_t(&app, ws, &h_priv_h).await;
        let (pre_c, _) = eval_t(&app, ws, stale_t.clone(), false).await;
        assert!(pre_c.assignee_person_valid, "{tag} pre");
        hit(rev, 200).await;
        let (fc, _) = eval_t(&app, ws, load_t(&app, ws, &h_priv_h).await, false).await;
        assert!(!fc.assignee_person_valid, "{tag} fresh");
        let (sc, sd) = eval_t(&app, ws, stale_t, true).await;
        assert!(!sc.assignee_person_valid && sd == d_asgn, "{tag} stale");
        hit(post_p(json!({"title": tag})), 201).await;
    }

    // AC-2: channel archive -> 404 on ingress + assignee_person_valid false on live re-check.
    let pre_arch_t = load_t(&app, ws, &h_arch_h).await;
    let (pre_ac, _) = eval_t(&app, ws, pre_arch_t.clone(), false).await;
    assert!(pre_ac.assignee_person_valid);
    let u_arch = format!("{ws_api}/channels/{arch_ch}/archive");
    hit(http.post(&u_arch).bearer_auth(&owner_jwt), 200).await;
    let (arch_c, _) = eval_t(&app, ws, pre_arch_t, true).await;
    assert!(!arch_c.assignee_person_valid);
    let arch_in = format!("{base}{h_arch_url}");
    hit(http.post(&arch_in).json(&json!({"title": "arch"})), 404).await;

    // AC-2: foreign workspace (foreign tenant tx & foreign member id) -> false.
    hit(patch_p(json!({"assigneeMemberId": m_ok})), 200).await;
    hit(dec_p(&m_ok_jwt, "accept"), 200).await;
    hit(patch_p(json!({"automationPaused": false})), 400).await;
    sqlx::query("UPDATE webhook_installation SET automation_paused = false WHERE id = $1::uuid")
        .bind(&h_priv)
        .execute(&su)
        .await
        .unwrap();
    let mut valid_t = load_t(&app, ws, &h_priv_h).await;
    let (vc, _) = eval_t(&app, ws, valid_t.clone(), false).await;
    assert!(vc.assignee_person_valid);
    let (oc, _) = eval_t(&app, other_ws, valid_t.clone(), true).await;
    assert!(!oc.assignee_person_valid && !oc.execution_site_confirmed);
    valid_t.assignee_member_id = Some(foreign_id);
    let (fc, _) = eval_t(&app, ws, valid_t, true).await;
    assert!(!fc.assignee_person_valid);

    // AC-2: revocation-first concurrency race (FOR UPDATE vs live HTTP FOR SHARE) -> 0 jobs/credits.
    let (locked_tx, locked_rx) = tokio::sync::oneshot::channel::<i32>();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
    let app_rev = app.clone();
    let revoker = tokio::spawn(async move {
        momo_db::with_tenant_tx(&app_rev, ws, move |conn| {
            Box::pin(async move {
                let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()").fetch_one(&mut *conn).await?;
                let q = "UPDATE membership SET left_at=now() WHERE workspace_id=$1 AND channel_id=$2 AND member_id=$3";
                sqlx::query(q).bind(ws).bind(priv_ch).bind(m_ok).execute(&mut *conn).await?;
                pause_webhooks_for_ineligible_member_in_tx(
                    conn, ws, Some(priv_ch), m_ok, AssigneePauseReason::ChannelLeft, m_ok, None,
                ).await?;
                let _ = locked_tx.send(pid);
                let _ = release_rx.await;
                Ok::<_, momo_db::DbError>(())
            })
        }).await.unwrap()
    });
    let revoker_pid = locked_rx.await.unwrap();
    let (http_r, url_r) = (http.clone(), h_priv_in.clone());
    let racer = tokio::spawn(async move {
        hit(http_r.post(&url_r).json(&json!({"title": "race"})), 201).await;
    });
    let q_blk =
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))";
    for _ in 0..500 {
        if sqlx::query_scalar::<_, bool>(q_blk)
            .bind(revoker_pid)
            .fetch_one(&su)
            .await
            .unwrap()
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let _ = release_tx.send(());
    revoker.await.unwrap();
    racer.await.unwrap();
    let (rc, rd) = eval_t(&app, ws, load_t(&app, ws, &h_priv_h).await, false).await;
    assert!(!rc.assignee_person_valid && rd == d_paused);
    zero_jobs(&su, ws, other_ws).await;
}
