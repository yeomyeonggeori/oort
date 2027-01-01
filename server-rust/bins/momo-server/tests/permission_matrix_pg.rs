//! #6645 (ADR-0229 D2 권1) — real-endpoint permission matrix conformance tests
//! against an isolated PostgreSQL 18 (`momo_app` NOBYPASSRLS runtime role).
//!
//! Each test reads its expected 7-role verdicts directly from the single-source matrix file
//! `docs/api/permission-matrix.golden.json`, drives all 7 roles against the real Axum router:
//!   - `○` (allow): positive allow assertion on the real route;
//!   - `×` (deny): negative refusal assertion with zero unintended state mutation;
//!   - `◐` (conditional): positive allow when all conditions hold AND negative refusal
//!     when each required condition is dropped one at a time.
//!
//! Covered `verified` rows (21 rows):
//!   - `R16` (`r16_co_owner_transfer_and_revert_matrix`, #7787)
//!   - `R19` (`r19_channel_archive_and_unarchive_matrix`)
//!   - `R20` (`r20_archived_channel_read_and_search_matrix`, #7680)
//!   - `R21` (`r21_archived_channel_agent_read_matrix`, #7680)
//!   - `R22` (`r22_archived_channel_new_post_matrix`)
//!   - `R35` (`r35_server_default_key_management_matrix`)
//!   - `R42` (`r42_legacy_assigned_key_issue_and_list_matrix`)
//!   - `R47` (`r47_workspace_app_install_toggle_uninstall_matrix`)
//!   - `R55` (`r55_agent_team_memory_grant_list_and_write_matrix`, #7381)
//!   - `R59` (`r59_work_item_read_matrix`)
//!   - `R60` (`r60_work_item_create_matrix`)
//!   - `R61` (`r61_open_work_item_reassign_and_close_matrix`)
//!   - `R71` (`r71_departure_handoff_reassignment_matrix`)
//!   - `R84` (`r84_signal_execution_matrix`, #7755)
//!   - `R87` (`r87_member_registration_switch_matrix`)
//!   - `R88` (`r88_personal_external_registration_matrix`)
//!   - `R125` (`r125_reporting_matrix`, #8175)
//!   - `R126` (`r126_reports_desk_matrix`, #8175)
//!   - `R127` (`r127_reported_message_matrix`, #8175)
//!   - `R128` (`r128_blocking_matrix`, #8175)
//!   - `R136` (`r136_word_filter_matrix`, #8175)
//!
//! Measured but still `unverified` (other paths of the row are not built yet):
//!   - `R57` automatic loading only (`r57_team_memory_serving_follows_the_agent_grant`, #7353)
//!
//! `#[ignore]` — requires an isolated PostgreSQL 18 (superuser `DATABASE_URL`). Run with:
//!   DATABASE_URL=postgres://momo:momo@127.0.0.1:26645/momo \
//!     cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!     --test permission_matrix_pg -- --ignored --test-threads=1

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};
use common::{
    login, serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD,
};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_drive::{DriveArchive, StubDriveArchive};
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, SettingsConfig,
};
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool_with_max, superuser_pool_with_max, test_lock,
};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

const MATRIX_JSON: &str = include_str!("../../../../docs/api/permission-matrix.golden.json");
const TEST_PROVIDER_MASTER_KEY: &str = "permission-matrix-6645-provider-master-key";
const OPERATOR_GATEWAY_BASE: &str = "https://operator-gateway.example/v1";
const GITHUB_PLUGIN: &str = "com.momo.plugins.github";

const ALL_SEVEN_ROLES: [&str; 7] = [
    "workspace_admin",
    "channel_admin",
    "member",
    "guest",
    "owner",
    "self_agent",
    "operator",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MatrixDoc {
    rows: Vec<MatrixRow>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MatrixRow {
    id: String,
    roles: BTreeMap<String, String>,
    status: String,
    ledger: MatrixLedger,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MatrixLedger {
    #[serde(default)]
    tests: Vec<String>,
}

/// One row of the matrix file whatever its ledger status (a row whose other paths are not built
/// yet can still have one path measured against its verdicts).
fn load_matrix_row(row_id: &str) -> MatrixRow {
    let doc: MatrixDoc =
        serde_json::from_str(MATRIX_JSON).expect("docs/api/permission-matrix.golden.json parses");
    doc.rows
        .into_iter()
        .find(|r| r.id == row_id)
        .unwrap_or_else(|| panic!("row {row_id} must exist in permission-matrix.golden.json"))
}

fn load_verified_row(row_id: &str, test_fn: &str) -> MatrixRow {
    let doc: MatrixDoc =
        serde_json::from_str(MATRIX_JSON).expect("docs/api/permission-matrix.golden.json parses");
    let row = doc
        .rows
        .into_iter()
        .find(|r| r.id == row_id)
        .unwrap_or_else(|| panic!("row {row_id} must exist in permission-matrix.golden.json"));
    assert_eq!(
        row.status, "verified",
        "row {row_id} must be marked verified in permission-matrix.golden.json"
    );
    let expected_selector =
        format!("server-rust/bins/momo-server/tests/permission_matrix_pg.rs#{test_fn}");
    assert!(
        row.ledger.tests.iter().any(|sel| sel == &expected_selector),
        "row {row_id} ledger must reference {expected_selector}, got {:?}",
        row.ledger.tests
    );
    row
}

fn expect_verdict(
    row: &MatrixRow,
    role: &'static str,
    want: &str,
    tested: &mut BTreeSet<&'static str>,
) {
    let got = row
        .roles
        .get(role)
        .unwrap_or_else(|| panic!("row {} missing role {role}", row.id));
    assert_eq!(
        got, want,
        "matrix verdict mismatch on {}.{} (table={}, test expected={})",
        row.id, role, got, want
    );
    tested.insert(role);
}

fn assert_all_seven_roles_measured(row_id: &str, tested: &BTreeSet<&'static str>) {
    let expected: BTreeSet<&'static str> = ALL_SEVEN_ROLES.into_iter().collect();
    assert_eq!(
        tested,
        &expected,
        "{row_id} must measure all 7 roles; missing={:?}",
        expected.difference(tested).collect::<Vec<_>>()
    );
}

struct Human {
    id: Uuid,
    email: String,
}

struct SevenActors {
    workspace: Uuid,
    workspace_admin: (Human, String),
    channel_admin: (Human, String),
    member: (Human, String),
    guest: (Human, String),
    owner: (Human, String),
    self_agent: (Uuid, String),
    /// Pure installation operator in a separate operator workspace (`op_ws` owner +
    /// `PLATFORM_ADMIN_EMAILS`, zero membership in target `workspace`).
    operator: (Human, String),
    /// Regular `member` of target `workspace` carrying BOTH installation-operator credentials
    /// (`PLATFORM_ADMIN_EMAILS` + `platform:read` `FullPersonSession` token). Used on
    /// `operator = ×` rows so any regression leaking operator status into workspace authorization
    /// is caught inside the target workspace instead of failing early at `workspace_scope`.
    ws_member_operator: (Human, String),
    /// `guest` of target `workspace` carrying BOTH installation-operator credentials
    /// (`PLATFORM_ADMIN_EMAILS` + `platform:read` `FullPersonSession` token), used where a regular
    /// `member` is conditionally allowed (R60) to verify operator status never overrides guest
    /// refusal.
    ws_guest_operator: (Human, String),
}

impl SevenActors {
    fn token(&self, role: &str) -> &str {
        match role {
            "workspace_admin" => &self.workspace_admin.1,
            "channel_admin" => &self.channel_admin.1,
            "member" => &self.member.1,
            "guest" => &self.guest.1,
            "owner" => &self.owner.1,
            "self_agent" => &self.self_agent.1,
            "operator" => &self.operator.1,
            other => panic!("unknown role {other}"),
        }
    }
}

struct Rig {
    su: PgPool,
    base: String,
    http: reqwest::Client,
    actors: SevenActors,
}

async fn seed_workspace(su: &PgPool, hint: &str) -> Uuid {
    let id = Uuid::new_v4();
    let slug = format!("pm-{hint}-{id}");
    sqlx::query("INSERT INTO workspace (id, slug, name, ai_consent_mode) VALUES ($1, $2, $3, $4)")
        .bind(id)
        .bind(&slug)
        .bind(format!("Permission Matrix {hint}"))
        .bind(if hint == "consent" { "off" } else { "on" })
        .execute(su)
        .await
        .expect("seed workspace");
    id
}

async fn seed_human(su: &PgPool, workspace: Uuid, role: &str, label: &str) -> Human {
    let id = Uuid::new_v4();
    let suffix = &id.simple().to_string()[..8];
    let email = format!("{label}-{suffix}@matrix.test");
    let handle = format!("{label}-{suffix}");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(label)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(id)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human");
    sqlx::query(&format!(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, '{role}')"
    ))
    .bind(workspace)
    .bind(id)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    Human { id, email }
}

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $4)",
    )
    .bind(agent)
    .bind(workspace)
    .bind("matrix-agent")
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent workspace_membership");
    agent
}

async fn bearer_for_agent(su: &PgPool, workspace: Uuid, agent: Uuid) -> String {
    let token = format!(
        "momo_agent_v1.{}.{}{}",
        workspace.hyphenated(),
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    assert_eq!(
        momo_auth::agent_bearer_workspace_id(&token),
        Some(workspace),
        "agent bearer parses as valid momo_agent_v1"
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'matrix-test')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent token");
    token
}

async fn seed_channel(
    su: &PgPool,
    workspace: Uuid,
    kind: &str,
    name: &str,
    archived: bool,
    creator: Uuid,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by, archived_at, browse_listed) \
         VALUES ($1, $2, $3::channel_kind, $4, NULL, $5, \
                 CASE WHEN $6 THEN now() ELSE NULL END, \
                 ($3::channel_kind = 'public'))",
    )
    .bind(id)
    .bind(workspace)
    .bind(kind)
    .bind(name)
    .bind(creator)
    .bind(archived)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    id
}

async fn join_channel(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role) \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET role = EXCLUDED.role, left_at = NULL",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("seed channel membership");
}

async fn mint_operator_session_token(su: &PgPool, workspace: Uuid, member: Uuid) -> String {
    let scopes = vec!["platform:read".to_string()];
    let jwt = momo_auth::sign_access(member, workspace, &scopes, TEST_JWT_SECRET)
        .expect("sign operator session access token")
        .token;
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'session', $2, digest($3::text, 'sha256'), $4, 'matrix-operator-session')",
    )
    .bind(workspace)
    .bind(member)
    .bind(&jwt)
    .bind(&scopes)
    .execute(su)
    .await
    .expect("record operator session token");
    jwt
}

async fn seat_channel_admin_in_workspace(
    su: &PgPool,
    workspace: Uuid,
    creator: Uuid,
    channel_admin: Uuid,
    name: &str,
) -> Uuid {
    let ch = seed_channel(su, workspace, "public", name, false, creator).await;
    join_channel(su, workspace, ch, creator, "owner").await;
    join_channel(su, workspace, ch, channel_admin, "admin").await;
    ch
}

async fn boot_rig(hint: &str) -> Rig {
    ensure_schema_and_roles();
    let su = superuser_pool_with_max(8).await;
    let app = momo_app_pool_with_max(8).await;

    let consent = if hint == "consent" {
        momo_server::config::AiConsentSettings::at_start(&app, true)
            .await
            .unwrap()
    } else {
        Default::default()
    };
    let ws = seed_workspace(&su, hint).await;
    let op_ws = seed_workspace(&su, &format!("{hint}-op")).await;

    let workspace_admin = seed_human(&su, ws, "owner", "ws-admin").await;
    let channel_admin = seed_human(&su, ws, "member", "ch-admin").await;
    let member = seed_human(&su, ws, "member", "member").await;
    let guest = seed_human(&su, ws, "guest", "guest").await;
    let owner = seed_human(&su, ws, "member", "agent-owner").await;
    let agent = seed_agent(&su, ws, owner.id).await;
    let agent_token = bearer_for_agent(&su, ws, agent).await;
    // Pure installation operator: verified owner of a separate operator workspace listed in
    // PLATFORM_ADMIN_EMAILS, holding ZERO membership/role inside target workspace `ws`.
    let operator = seed_human(&su, op_ws, "owner", "inst-op").await;
    // In-workspace regular member & guest carrying BOTH installation-operator credentials
    // (`PLATFORM_ADMIN_EMAILS` + `platform:read` full session) so `operator = ×` rows test
    // target-workspace authorization directly rather than only cross-workspace rejection.
    let ws_member_operator = seed_human(&su, ws, "member", "ws-mem-op").await;
    let ws_guest_operator = seed_human(&su, ws, "guest", "ws-guest-op").await;

    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_channel_archive_enabled(true)
    .with_ai_consent(consent)
    .with_agent_promotion_enabled(true)
    .with_work_item_handoff_notifications_enabled(true)
    .with_settings(SettingsConfig {
        env_provider: momo_settings::ProviderConfig {
            base_url: if hint == "consent" {
                "https://api.openai.com/v1"
            } else {
                OPERATOR_GATEWAY_BASE
            }
            .to_string(),
            bearer: if hint == "consent" {
                "fixture-key".to_string()
            } else {
                momo_settings::ProviderConfig::default().bearer
            },
            ..momo_settings::ProviderConfig::default()
        },
        platform_admin_emails: vec![
            operator.email.to_ascii_lowercase(),
            ws_member_operator.email.to_ascii_lowercase(),
            ws_guest_operator.email.to_ascii_lowercase(),
        ],
        environment: "local".to_string(),
    });
    let base = serve_state_with_connect_info(
        common::with_real_worker_sealer(state, Some(TEST_PROVIDER_MASTER_KEY)).await,
    )
    .await;
    let http = reqwest::Client::new();

    let ws_admin_jwt = login(&http, &base, ws, &workspace_admin.email).await;
    let ch_admin_jwt = login(&http, &base, ws, &channel_admin.email).await;
    let member_jwt = login(&http, &base, ws, &member.email).await;
    let guest_jwt = login(&http, &base, ws, &guest.email).await;
    let owner_jwt = login(&http, &base, ws, &owner.email).await;
    let operator_jwt = login(&http, &base, op_ws, &operator.email).await;
    let ws_member_operator_jwt = mint_operator_session_token(&su, ws, ws_member_operator.id).await;
    let ws_guest_operator_jwt = mint_operator_session_token(&su, ws, ws_guest_operator.id).await;

    Rig {
        su,
        base,
        http,
        actors: SevenActors {
            workspace: ws,
            workspace_admin: (workspace_admin, ws_admin_jwt),
            channel_admin: (channel_admin, ch_admin_jwt),
            member: (member, member_jwt),
            guest: (guest, guest_jwt),
            owner: (owner, owner_jwt),
            self_agent: (agent, agent_token),
            operator: (operator, operator_jwt),
            ws_member_operator: (ws_member_operator, ws_member_operator_jwt),
            ws_guest_operator: (ws_guest_operator, ws_guest_operator_jwt),
        },
    }
}

async fn call_json(
    http: &reqwest::Client,
    method: Method,
    url: String,
    token: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let mut req = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        req = req.json(&body);
    }
    let resp = req.send().await.expect("http send");
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let parsed = serde_json::from_str(&text).unwrap_or(Value::String(text));
    (status, parsed)
}

async fn create_work_item(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    token: &str,
    home_channel_id: Uuid,
    title: &str,
) -> i64 {
    let (status, body) = call_json(
        http,
        Method::POST,
        format!("{base}/v1/workspaces/{ws}/work-items"),
        token,
        Some(json!({
            "title": title,
            "homeChannelId": home_channel_id.to_string(),
        })),
    )
    .await;
    assert_eq!(status, 201, "create work item {title}: {body}");
    body["workItem"]["number"]
        .as_i64()
        .expect("workItem.number")
}

// ===========================================================================
// R19: 채널 보관·되살리기 (◐ ○ × × × × ×)
// ===========================================================================

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r19_channel_archive_and_unarchive_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R19", "r19_channel_archive_and_unarchive_matrix");
    let rig = boot_rig("r19").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();

    let pub_ch = seed_channel(
        &rig.su,
        ws,
        "public",
        "r19-public",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let priv_in_ch = seed_channel(
        &rig.su,
        ws,
        "private",
        "r19-priv-in",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let priv_out_ch = seed_channel(
        &rig.su,
        ws,
        "private",
        "r19-priv-out",
        false,
        rig.actors.channel_admin.0.id,
    )
    .await;

    // Seat actors in public + priv_in_ch; omit workspace_admin from priv_out_ch.
    for ch in [pub_ch, priv_in_ch] {
        join_channel(&rig.su, ws, ch, rig.actors.workspace_admin.0.id, "owner").await;
        join_channel(&rig.su, ws, ch, rig.actors.channel_admin.0.id, "admin").await;
        join_channel(&rig.su, ws, ch, rig.actors.member.0.id, "member").await;
        join_channel(&rig.su, ws, ch, rig.actors.guest.0.id, "member").await;
        join_channel(&rig.su, ws, ch, rig.actors.owner.0.id, "member").await;
        join_channel(&rig.su, ws, ch, rig.actors.self_agent.0, "member").await;
        join_channel(
            &rig.su,
            ws,
            ch,
            rig.actors.ws_member_operator.0.id,
            "member",
        )
        .await;
    }
    join_channel(
        &rig.su,
        ws,
        priv_out_ch,
        rig.actors.channel_admin.0.id,
        "admin",
    )
    .await;

    let archive_url = |ch: Uuid| format!("{}/v1/workspaces/{ws}/channels/{ch}/archive", rig.base);
    let unarchive_url =
        |ch: Uuid| format!("{}/v1/workspaces/{ws}/channels/{ch}/unarchive", rig.base);

    // workspace_admin (◐): public OK, private-inside OK, private-outside 404 on both archive & unarchive.
    expect_verdict(&row, "workspace_admin", "◐", &mut tested);
    for ch in [pub_ch, priv_in_ch] {
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            archive_url(ch),
            rig.actors.token("workspace_admin"),
            None,
        )
        .await;
        assert_eq!(st, 200, "R19 ws_admin archive {ch}: {body}");
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            unarchive_url(ch),
            rig.actors.token("workspace_admin"),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, 200, "R19 ws_admin unarchive {ch}: {body}");
    }
    let (st, _) = call_json(
        &rig.http,
        Method::POST,
        archive_url(priv_out_ch),
        rig.actors.token("workspace_admin"),
        None,
    )
    .await;
    assert_eq!(
        st, 404,
        "R19 ws_admin outside private channel must be refused (404)"
    );

    // channel_admin (○): archives & unarchives both public and private target channels.
    expect_verdict(&row, "channel_admin", "○", &mut tested);
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        archive_url(priv_out_ch),
        rig.actors.token("channel_admin"),
        None,
    )
    .await;
    assert_eq!(st, 200, "R19 channel_admin archive private: {body}");
    // Missing condition for workspace_admin on unarchive as well (outside archived private channel).
    let (st, _) = call_json(
        &rig.http,
        Method::POST,
        unarchive_url(priv_out_ch),
        rig.actors.token("workspace_admin"),
        Some(json!({})),
    )
    .await;
    assert_eq!(
        st, 404,
        "R19 ws_admin outside archived private channel unarchive must be refused (404)"
    );
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        unarchive_url(priv_out_ch),
        rig.actors.token("channel_admin"),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, 200, "R19 channel_admin unarchive private: {body}");

    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        archive_url(pub_ch),
        rig.actors.token("channel_admin"),
        None,
    )
    .await;
    assert_eq!(st, 200, "R19 channel_admin archive public: {body}");
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        unarchive_url(pub_ch),
        rig.actors.token("channel_admin"),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, 200, "R19 channel_admin unarchive public: {body}");

    // × roles: refused on archive of live public channel AND on unarchive of archived public channel.
    // For `operator`, verify BOTH an in-workspace regular member carrying operator credentials
    // (catches operator privilege leakage inside `ws`) and a pure outside-workspace operator.
    for deny_role in ["member", "guest", "owner", "self_agent", "operator"] {
        expect_verdict(&row, deny_role, "×", &mut tested);
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            archive_url(pub_ch),
            rig.actors.token(deny_role),
            None,
        )
        .await;
        assert_eq!(st, 403, "R19 {deny_role} archive must be 403: {body}");
    }
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        archive_url(pub_ch),
        &rig.actors.ws_member_operator.1,
        None,
    )
    .await;
    assert_eq!(
        st, 403,
        "R19 in-workspace member with operator credentials archive must be 403: {body}"
    );
    let (st, _) = call_json(
        &rig.http,
        Method::POST,
        archive_url(pub_ch),
        rig.actors.token("workspace_admin"),
        None,
    )
    .await;
    assert_eq!(st, 200);
    for deny_role in ["member", "guest", "owner", "self_agent", "operator"] {
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            unarchive_url(pub_ch),
            rig.actors.token(deny_role),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, 403, "R19 {deny_role} unarchive must be 403: {body}");
    }
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        unarchive_url(pub_ch),
        &rig.actors.ws_member_operator.1,
        Some(json!({})),
    )
    .await;
    assert_eq!(
        st, 403,
        "R19 in-workspace member with operator credentials unarchive must be 403: {body}"
    );

    assert_all_seven_roles_measured("R19", &tested);
}

// ===========================================================================
// R20: 보관한 채널의 글 읽기·검색 (◐ ◐ ◐ ◐ ◐ × ×) — #7680
// ===========================================================================

const R20_R21_GATEWAY_SECRET: &str = "permission-matrix-7680-gateway-secret";
const R21_MCP_VERSION: &str = "2026-07-28";
const R21_AGENT_PORT_PATH: &str = "/v1/mcp/agent-port";

async fn seed_timed_message(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    author: Uuid,
    body: &str,
    created_at: DateTime<Utc>,
    root: Option<Uuid>,
) -> Uuid {
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO message (workspace_id, channel_id, author_member_id, seq, body, \
            client_msg_id, hlc_ts, hlc_count, created_at, root_id, props) \
         SELECT $1, $2, $3, COALESCE(max(seq), 0) + 1, $4, gen_random_uuid(), 1, 0, \
                $5, $6, '{}'::jsonb \
           FROM message WHERE channel_id = $2 RETURNING id",
    )
    .bind(ws)
    .bind(ch)
    .bind(author)
    .bind(body)
    .bind(created_at)
    .bind(root)
    .fetch_one(su)
    .await
    .expect("seed timed message");
    sqlx::query(
        "UPDATE channel_seq SET last_seq = GREATEST(last_seq, \
            (SELECT COALESCE(max(seq), 0) FROM message m WHERE m.channel_id = channel_seq.channel_id)) \
          WHERE channel_id = $1",
    )
    .bind(ch)
    .execute(su)
    .await
    .expect("sync channel_seq");
    id
}

async fn storage_fingerprint(su: &PgPool, ws: Uuid) -> (i64, i64, i64, i64, i64) {
    let runs: i64 = sqlx::query_scalar("SELECT count(*) FROM agent_run WHERE workspace_id = $1")
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("count runs");
    let outbox: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("count outbox");
    let messages: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id = $1")
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("count messages");
    let reactions: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM reaction r JOIN message m ON m.id = r.message_id \
          WHERE m.workspace_id = $1",
    )
    .bind(ws)
    .fetch_one(su)
    .await
    .expect("count reactions");
    let inbox: i64 = sqlx::query_scalar("SELECT count(*) FROM inbox_item WHERE workspace_id = $1")
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("count inbox_item");
    (runs, outbox, messages, reactions, inbox)
}

async fn seed_completed_attachment(
    rig: &Rig,
    drive: &StubDriveArchive,
    ch: Uuid,
    uploader: Uuid,
    message_id: Uuid,
    name: &str,
    payload: &[u8],
) -> Uuid {
    let session = drive
        .create_resumable_upload(ch, name, "text/plain", payload.len() as i64)
        .await
        .expect("create stub upload");
    let put = rig
        .http
        .put(&session.upload_url)
        .body(payload.to_vec())
        .send()
        .await
        .expect("upload stub bytes");
    assert!(put.status().is_success(), "stub upload: {}", put.status());
    sqlx::query_scalar(
        "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, \
                                 drive_file_id, name, mime, size_bytes, status) \
         VALUES ($1, $2, $3, $4, $5, $6, 'text/plain', $7, 'complete') RETURNING id",
    )
    .bind(rig.actors.workspace)
    .bind(ch)
    .bind(uploader)
    .bind(message_id)
    .bind(&session.drive_file_id)
    .bind(name)
    .bind(payload.len() as i64)
    .fetch_one(&rig.su)
    .await
    .expect("seed attachment row")
}

async fn call_bytes(http: &reqwest::Client, url: String, token: &str) -> (u16, Vec<u8>) {
    let resp = http
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .expect("http get bytes");
    let status = resp.status().as_u16();
    let bytes = resp.bytes().await.expect("read bytes").to_vec();
    (status, bytes)
}

async fn issue_dev_token(
    app: &PgPool,
    ws: Uuid,
    member: Uuid,
    scopes: &[&str],
    channel_ids: Option<Vec<Uuid>>,
) -> String {
    let card = momo_auth::NewDevCard {
        label: "matrix-r20".to_string(),
        tool: momo_auth::DevTool::Cli,
        scopes: scopes.iter().map(|s| (*s).to_string()).collect(),
        channel_ids,
        expires_in_days: 7,
    };
    let policy = momo_auth::WorkspaceDevAccessPolicy::default_unconfigured();
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            momo_auth::issue_dev_card_with_policy_in_tx(conn, ws, member, &card, &policy)
                .await
                .map_err(DbError::from)?
                .map_err(|e| DbError::from(sqlx::Error::Protocol(format!("{e:?}"))))
        })
    })
    .await
    .expect("issue dev token")
    .secret
}

async fn serve_archive_variant(
    app: PgPool,
    drive: Arc<dyn DriveArchive>,
    platform_admin_emails: Vec<String>,
    archive_enabled: bool,
    access_layer_enabled: bool,
) -> String {
    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_drive(drive)
    .with_channel_archive_enabled(archive_enabled)
    .with_channel_access_layer_enabled(access_layer_enabled)
    .with_settings(SettingsConfig {
        platform_admin_emails,
        environment: "local".to_string(),
        ..SettingsConfig::default()
    })
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        ..AgentPortConfig::default()
    })
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: R20_R21_GATEWAY_SECRET.to_string(),
        allow_legacy_secret: true,
    });
    serve_state_with_connect_info(common::with_real_worker_sealer(state, None).await).await
}

fn channel_ids_in_list(body: &Value) -> BTreeSet<Uuid> {
    body["channels"]
        .as_array()
        .unwrap_or_else(|| panic!("channels array missing: {body}"))
        .iter()
        .map(|c| Uuid::parse_str(c["id"].as_str().expect("channel id")).expect("uuid"))
        .collect()
}

fn message_ids_in_page(body: &Value) -> BTreeSet<Uuid> {
    body["messages"]
        .as_array()
        .unwrap_or_else(|| panic!("messages array missing: {body}"))
        .iter()
        .map(|m| Uuid::parse_str(m["id"].as_str().expect("message id")).expect("uuid"))
        .collect()
}

fn search_hit_channel_ids(body: &Value) -> Vec<Uuid> {
    body["hits"]
        .as_array()
        .unwrap_or_else(|| panic!("hits array missing: {body}"))
        .iter()
        .map(|h| Uuid::parse_str(h["channelId"].as_str().expect("hit channelId")).expect("uuid"))
        .collect()
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#7680 R20 archived channel list/read/search)"]
async fn r20_archived_channel_read_and_search_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R20", "r20_archived_channel_read_and_search_matrix");
    let rig = boot_rig("r20").await;
    let ws = rig.actors.workspace;
    let app = momo_app_pool_with_max(8).await;
    let mut tested = BTreeSet::new();

    // Serve two instances sharing one StubDriveArchive: switch ON (for archive/unarchive +
    // attachment download) and switch OFF (AC 11 read parity on already-archived channels).
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind r20 drive server");
    let drive_addr = listener.local_addr().expect("addr");
    let base_on = format!("http://{drive_addr}");
    let drive = Arc::new(StubDriveArchive::new(&base_on));
    let operator_emails = vec![
        rig.actors.operator.0.email.to_ascii_lowercase(),
        rig.actors.ws_member_operator.0.email.to_ascii_lowercase(),
        rig.actors.ws_guest_operator.0.email.to_ascii_lowercase(),
    ];
    let on_state = AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_drive(drive.clone())
    .with_channel_archive_enabled(true)
    .with_channel_access_layer_enabled(true)
    .with_settings(SettingsConfig {
        platform_admin_emails: operator_emails.clone(),
        environment: "local".to_string(),
        ..SettingsConfig::default()
    });
    let on_app = momo_server::build_app(common::with_real_worker_sealer(on_state, None).await);
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            on_app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await;
    });
    let base_off =
        serve_archive_variant(app.clone(), drive.clone(), operator_emails, false, true).await;

    // Extra actors: a member who leaves before archive, and a private-channel owner so
    // none of the 5 tested human roles sit in `hidden_priv_arch`.
    let left_member = seed_human(&rig.su, ws, "member", "r20-left").await;
    let left_jwt = login(&rig.http, &base_on, ws, &left_member.email).await;
    let hidden_owner = seed_human(&rig.su, ws, "member", "r20-hidden-owner").await;

    // Names are ordered alphabetically: aaa-pub < bbb-priv < ccc-hidden < zzz-live so
    // `limit=1` proves hidden/archived channels are excluded BEFORE slicing.
    let pub_arch = seed_channel(
        &rig.su,
        ws,
        "public",
        "aaa-r20-pub",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let priv_arch = seed_channel(
        &rig.su,
        ws,
        "private",
        "bbb-r20-priv",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let hidden_priv_arch = seed_channel(
        &rig.su,
        ws,
        "private",
        "ccc-r20-hidden",
        false,
        hidden_owner.id,
    )
    .await;
    let live_ch = seed_channel(
        &rig.su,
        ws,
        "public",
        "zzz-r20-live",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;

    let human_roles = [
        ("workspace_admin", rig.actors.workspace_admin.0.id),
        ("channel_admin", rig.actors.channel_admin.0.id),
        ("member", rig.actors.member.0.id),
        ("guest", rig.actors.guest.0.id),
        ("owner", rig.actors.owner.0.id),
    ];
    for &(role_name, member_id) in &human_roles {
        let ch_role = if role_name == "channel_admin" {
            "admin"
        } else {
            "member"
        };
        join_channel(&rig.su, ws, pub_arch, member_id, ch_role).await;
        join_channel(&rig.su, ws, priv_arch, member_id, ch_role).await;
        join_channel(&rig.su, ws, live_ch, member_id, "member").await;
    }
    join_channel(&rig.su, ws, pub_arch, rig.actors.self_agent.0, "member").await;
    join_channel(
        &rig.su,
        ws,
        live_ch,
        rig.actors.ws_member_operator.0.id,
        "member",
    )
    .await;
    join_channel(&rig.su, ws, live_ch, left_member.id, "member").await;
    join_channel(&rig.su, ws, pub_arch, left_member.id, "member").await;
    join_channel(&rig.su, ws, priv_arch, left_member.id, "member").await;
    join_channel(&rig.su, ws, hidden_priv_arch, hidden_owner.id, "owner").await;

    // `left_member` leaves both `pub_arch` and `priv_arch` BEFORE they are archived.
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND member_id = $2 AND channel_id = ANY($3)",
    )
    .bind(ws)
    .bind(left_member.id)
    .bind(vec![pub_arch, priv_arch])
    .execute(&rig.su)
    .await
    .expect("mark left_member left");

    let t0 = Utc::now() - Duration::minutes(10);
    // Live message is OLDER than archived messages with the shared needle so search's
    // newest-first ordering places the hidden archived rows ahead of `live_ch`.
    let _live_msg = seed_timed_message(
        &rig.su,
        ws,
        live_ch,
        rig.actors.member.0.id,
        "SHARED7680 live baseline",
        t0,
        None,
    )
    .await;
    let pub_root = seed_timed_message(
        &rig.su,
        ws,
        pub_arch,
        rig.actors.member.0.id,
        "PUB7680NEEDLE SHARED7680 archived public root",
        t0 + Duration::seconds(10),
        None,
    )
    .await;
    let _pub_reply = seed_timed_message(
        &rig.su,
        ws,
        pub_arch,
        rig.actors.member.0.id,
        "archived public reply",
        t0 + Duration::seconds(15),
        Some(pub_root),
    )
    .await;
    let priv_root = seed_timed_message(
        &rig.su,
        ws,
        priv_arch,
        rig.actors.member.0.id,
        "PRIV7680NEEDLE SHARED7680 archived private root",
        t0 + Duration::seconds(20),
        None,
    )
    .await;
    let _priv_reply = seed_timed_message(
        &rig.su,
        ws,
        priv_arch,
        rig.actors.member.0.id,
        "archived private reply",
        t0 + Duration::seconds(25),
        Some(priv_root),
    )
    .await;
    let hidden_root = seed_timed_message(
        &rig.su,
        ws,
        hidden_priv_arch,
        hidden_owner.id,
        "HIDDEN7680NEEDLE SHARED7680 secret",
        t0 + Duration::seconds(30),
        None,
    )
    .await;
    let _hidden_reply = seed_timed_message(
        &rig.su,
        ws,
        hidden_priv_arch,
        hidden_owner.id,
        "hidden reply",
        t0 + Duration::seconds(35),
        Some(hidden_root),
    )
    .await;

    let pub_att = seed_completed_attachment(
        &rig,
        &drive,
        pub_arch,
        rig.actors.member.0.id,
        pub_root,
        "archive-note.txt",
        b"archived-bytes-7680",
    )
    .await;

    // Pre-archive snapshots for exact comparison (AC 2, AC 7, AC 10).
    let pre_left_pub_hist = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages"),
        &left_jwt,
        None,
    )
    .await;
    let pre_left_pub_rep = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages/{pub_root}/replies"),
        &left_jwt,
        None,
    )
    .await;
    let pre_nonmember_hidden_hist = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{hidden_priv_arch}/messages"),
        rig.actors.token("member"),
        None,
    )
    .await;
    let pre_nonmember_hidden_rep = call_json(
        &rig.http,
        Method::GET,
        format!(
            "{base_on}/v1/workspaces/{ws}/channels/{hidden_priv_arch}/messages/{hidden_root}/replies"
        ),
        rig.actors.token("member"),
        None,
    )
    .await;
    let pre_member_pub_hist = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages"),
        rig.actors.token("member"),
        None,
    )
    .await;
    let pre_member_pub_rep = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages/{pub_root}/replies"),
        rig.actors.token("member"),
        None,
    )
    .await;
    let att_path = format!("/v1/workspaces/{ws}/channels/{pub_arch}/attachments/{pub_att}/content");
    let att_url = format!("{base_on}{att_path}");
    let pre_att_member = call_bytes(&rig.http, att_url.clone(), rig.actors.token("member")).await;
    let pre_att_left = call_bytes(&rig.http, att_url.clone(), &left_jwt).await;
    let pre_att_agent =
        call_bytes(&rig.http, att_url.clone(), rig.actors.token("self_agent")).await;
    assert_eq!(pre_att_member, (200, b"archived-bytes-7680".to_vec()));
    assert_eq!(pre_att_left.0, 403);
    assert!(
        String::from_utf8_lossy(&pre_att_left.1).contains("active channel membership required"),
        "left member attachment refusal: {}",
        String::from_utf8_lossy(&pre_att_left.1)
    );
    assert_eq!(pre_att_agent.0, 403);

    // Issue developer tokens BEFORE archiving (ADR-0229 권1 「사람의 개발자 연결」 · R20).
    let member_dev_full = issue_dev_token(
        &app,
        ws,
        rig.actors.member.0.id,
        &[
            "dev:channels:read",
            "dev:messages:read",
            "dev:inbox:read",
            "dev:search",
        ],
        None,
    )
    .await;
    let member_dev_narrow = issue_dev_token(
        &app,
        ws,
        rig.actors.member.0.id,
        &[
            "dev:channels:read",
            "dev:messages:read",
            "dev:inbox:read",
            "dev:search",
        ],
        Some(vec![live_ch]),
    )
    .await;
    let guest_dev = issue_dev_token(
        &app,
        ws,
        rig.actors.guest.0.id,
        &["dev:channels:read", "dev:messages:read", "dev:inbox:read"],
        None,
    )
    .await;

    // Archive all three channels.
    for (target, actor_jwt) in [
        (pub_arch, rig.actors.token("workspace_admin")),
        (priv_arch, rig.actors.token("workspace_admin")),
    ] {
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            format!("{base_on}/v1/workspaces/{ws}/channels/{target}/archive"),
            actor_jwt,
            None,
        )
        .await;
        assert_eq!(st, 200, "archive {target}: {body}");
    }
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(hidden_priv_arch)
        .execute(&rig.su)
        .await
        .expect("archive hidden private channel");

    // Snapshot storage right after archive (AC 9: reads must produce 0 storage changes).
    let fp_after_archive = storage_fingerprint(&rig.su, ws).await;

    // ---- AC 1: channel list (default 0 archived; include_archived=true -> 2 with archivedAtMs;
    //      left_member & non-member -> 0; limit counts visible channels only) ----
    let (st, def_list) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels"),
        rig.actors.token("member"),
        None,
    )
    .await;
    assert_eq!(st, 200, "{def_list}");
    let def_ids = channel_ids_in_list(&def_list);
    assert!(
        !def_ids.contains(&pub_arch) && !def_ids.contains(&priv_arch),
        "default channel list excludes archived channels: {def_list}"
    );
    let (st, def_lim1) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels?limit=1"),
        rig.actors.token("member"),
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        channel_ids_in_list(&def_lim1),
        BTreeSet::from([live_ch]),
        "default limit=1 skips excluded archived channels"
    );

    let (st, arch_list) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels?include_archived=true"),
        rig.actors.token("member"),
        None,
    )
    .await;
    assert_eq!(st, 200, "{arch_list}");
    let arch_items = arch_list["channels"].as_array().expect("channels");
    let archived_visible: Vec<&Value> = arch_items
        .iter()
        .filter(|c| c["archivedAtMs"].is_i64())
        .collect();
    assert_eq!(
        archived_visible.len(),
        2,
        "current member sees exactly 2 archived channels with archivedAtMs: {arch_list}"
    );
    let arch_ids = channel_ids_in_list(&arch_list);
    assert!(arch_ids.contains(&pub_arch) && arch_ids.contains(&priv_arch));
    assert!(!arch_ids.contains(&hidden_priv_arch));

    let (st, left_list) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels?include_archived=true&limit=1"),
        &left_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200, "{left_list}");
    assert_eq!(
        channel_ids_in_list(&left_list),
        BTreeSet::from([live_ch]),
        "left member sees 0 archived channels and limit=1 counts only visible channels: {left_list}"
    );

    // ---- R20 5 conditional human roles (◐): positive seated + negative non-member ----
    for &(role_name, _) in &human_roles {
        expect_verdict(&row, role_name, "◐", &mut tested);
        let tok = rig.actors.token(role_name);
        // Positive: history + replies + search in archived pub & priv channels where seated.
        for (ch, root, needle) in [
            (pub_arch, pub_root, "PUB7680NEEDLE"),
            (priv_arch, priv_root, "PRIV7680NEEDLE"),
        ] {
            let (st, h) = call_json(
                &rig.http,
                Method::GET,
                format!("{base_on}/v1/workspaces/{ws}/channels/{ch}/messages"),
                tok,
                None,
            )
            .await;
            assert_eq!(st, 200, "R20 {role_name} history {ch}: {h}");
            assert!(message_ids_in_page(&h).contains(&root));

            let (st, rep) = call_json(
                &rig.http,
                Method::GET,
                format!("{base_on}/v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies"),
                tok,
                None,
            )
            .await;
            assert_eq!(st, 200, "R20 {role_name} replies {ch}: {rep}");
            assert_eq!(rep["messages"].as_array().unwrap().len(), 1);

            let (st, srch) = call_json(
                &rig.http,
                Method::GET,
                format!("{base_on}/v1/workspaces/{ws}/search/messages?q={needle}"),
                tok,
                None,
            )
            .await;
            assert_eq!(st, 200, "R20 {role_name} search {needle}: {srch}");
            assert_eq!(
                search_hit_channel_ids(&srch),
                vec![ch],
                "R20 {role_name} search returns 1 archived hit: {srch}"
            );
        }
        // Negative (missing membership): hidden_priv_arch -> 403 history/replies, 0 hits search.
        let (st, nh) = call_json(
            &rig.http,
            Method::GET,
            format!("{base_on}/v1/workspaces/{ws}/channels/{hidden_priv_arch}/messages"),
            tok,
            None,
        )
        .await;
        assert_eq!(
            (st, nh),
            pre_nonmember_hidden_hist.clone(),
            "R20 {role_name} non-member history refusal matches pre-archive"
        );
        let (st, nr) = call_json(
            &rig.http,
            Method::GET,
            format!(
                "{base_on}/v1/workspaces/{ws}/channels/{hidden_priv_arch}/messages/{hidden_root}/replies"
            ),
            tok,
            None,
        )
        .await;
        assert_eq!(
            (st, nr),
            pre_nonmember_hidden_rep.clone(),
            "R20 {role_name} non-member replies refusal matches pre-archive"
        );
        let (st, ns) = call_json(
            &rig.http,
            Method::GET,
            format!("{base_on}/v1/workspaces/{ws}/search/messages?q=HIDDEN7680NEEDLE"),
            tok,
            None,
        )
        .await;
        assert_eq!(st, 200, "R20 {role_name} hidden search: {ns}");
        assert!(search_hit_channel_ids(&ns).is_empty());
        assert!(ns.get("nextCursor").is_none() || ns["nextCursor"].is_null());
        let (st, _) = call_json(
            &rig.http,
            Method::GET,
            format!(
                "{base_on}/v1/workspaces/{ws}/search/messages?q=HIDDEN7680NEEDLE&channel={hidden_priv_arch}"
            ),
            tok,
            None,
        )
        .await;
        assert_eq!(
            st, 404,
            "R20 {role_name} channel-scoped hidden search is 404"
        );
    }

    // ---- AC 2 & AC 3: left_member history/replies exact pre-archive refusal + search 0 hits
    //      + pagination counts visible hits only ----
    let post_left_pub_hist = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages"),
        &left_jwt,
        None,
    )
    .await;
    assert_eq!(
        post_left_pub_hist, pre_left_pub_hist,
        "left member history unchanged"
    );
    let post_left_pub_rep = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages/{pub_root}/replies"),
        &left_jwt,
        None,
    )
    .await;
    assert_eq!(
        post_left_pub_rep, pre_left_pub_rep,
        "left member replies unchanged"
    );
    for needle in ["PUB7680NEEDLE", "PRIV7680NEEDLE"] {
        let (st, srch) = call_json(
            &rig.http,
            Method::GET,
            format!("{base_on}/v1/workspaces/{ws}/search/messages?q={needle}"),
            &left_jwt,
            None,
        )
        .await;
        assert_eq!(st, 200);
        assert!(
            search_hit_channel_ids(&srch).is_empty(),
            "left member must get 0 hits for archived channel ({needle}): {srch}"
        );
        assert!(srch.get("nextCursor").is_none() || srch["nextCursor"].is_null());
    }
    let (st, left_paged) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/search/messages?q=SHARED7680&limit=1"),
        &left_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200, "{left_paged}");
    assert_eq!(
        search_hit_channel_ids(&left_paged),
        vec![live_ch],
        "left member search limit=1 returns only live hit, filtering hidden archived rows before paging: {left_paged}"
    );
    assert!(
        left_paged.get("nextCursor").is_none() || left_paged["nextCursor"].is_null(),
        "no nextCursor when only hidden archived rows exist: {left_paged}"
    );
    let (st, _) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/search/messages?q=PUB7680NEEDLE&channel={pub_arch}"),
        &left_jwt,
        None,
    )
    .await;
    assert_eq!(st, 404, "left member channel-scoped archived search is 404");

    // ---- R20 × roles: self_agent (search closed -> 403) and operator (pure + in-ws non-member) ----
    expect_verdict(&row, "self_agent", "×", &mut tested);
    let (st, body) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/search/messages?q=PUB7680NEEDLE"),
        rig.actors.token("self_agent"),
        None,
    )
    .await;
    assert_eq!(st, 403, "R20 self_agent cannot search: {body}");

    expect_verdict(&row, "operator", "×", &mut tested);
    let (st, body) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages"),
        rig.actors.token("operator"),
        None,
    )
    .await;
    assert_eq!(
        st, 403,
        "R20 pure installation operator cannot read: {body}"
    );
    let (st, body) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages"),
        &rig.actors.ws_member_operator.1,
        None,
    )
    .await;
    assert_eq!(
        st, 403,
        "R20 ws_member_operator outside archived channel cannot read: {body}"
    );
    let (st, op_srch) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/search/messages?q=PUB7680NEEDLE"),
        &rig.actors.ws_member_operator.1,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert!(search_hit_channel_ids(&op_srch).is_empty());

    // ---- ADR-0229 권1 「사람의 개발자 연결」 (R20): member dev token passes list/read/search;
    //      restricted dev token narrows; guest dev token passes list/read and refuses search ----
    let (st, mdev_list) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels?include_archived=true"),
        &member_dev_full,
        None,
    )
    .await;
    assert_eq!(st, 200, "member dev list: {mdev_list}");
    assert!(channel_ids_in_list(&mdev_list).contains(&pub_arch));
    let (st, mdev_hist) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages"),
        &member_dev_full,
        None,
    )
    .await;
    assert_eq!(st, 200, "member dev history: {mdev_hist}");
    let (st, mdev_srch) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/search/messages?q=PUB7680NEEDLE"),
        &member_dev_full,
        None,
    )
    .await;
    assert_eq!(st, 200, "member dev search: {mdev_srch}");
    assert_eq!(search_hit_channel_ids(&mdev_srch), vec![pub_arch]);

    let (st, narrow_hist) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages"),
        &member_dev_narrow,
        None,
    )
    .await;
    assert_eq!(
        st, 403,
        "narrow member dev token cannot read outside channel list: {narrow_hist}"
    );
    let (st, narrow_srch) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/search/messages?q=PUB7680NEEDLE"),
        &member_dev_narrow,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert!(search_hit_channel_ids(&narrow_srch).is_empty());

    let (st, gdev_list) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels?include_archived=true"),
        &guest_dev,
        None,
    )
    .await;
    assert_eq!(st, 200, "guest dev list: {gdev_list}");
    assert!(channel_ids_in_list(&gdev_list).contains(&pub_arch));
    let (st, gdev_hist) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages"),
        &guest_dev,
        None,
    )
    .await;
    assert_eq!(st, 200, "guest dev reads archived history: {gdev_hist}");
    let (st, gdev_rep) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages/{pub_root}/replies"),
        &guest_dev,
        None,
    )
    .await;
    assert_eq!(st, 200, "guest dev reads archived replies: {gdev_rep}");
    let (st, gdev_srch) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/search/messages?q=PUB7680NEEDLE"),
        &guest_dev,
        None,
    )
    .await;
    assert_eq!(
        st, 403,
        "guest dev token must be refused on R20 search: {gdev_srch}"
    );

    // ---- AC 7: attachment content read is NOT widened on archived channels ----
    // ADR-0151 증보 11 (VF3 · VD3 1 · VA4) and `is_attachment_channel_member` (`c.archived_at IS NULL`)
    // close attachment content on archived channels with the exact same 403 active-membership
    // refusal as a left member; ADR-0229 D3 forbids widening attachment reads here.
    let post_att_member = call_bytes(&rig.http, att_url.clone(), rig.actors.token("member")).await;
    assert_eq!(
        post_att_member, pre_att_left,
        "archived channel attachment content stays closed with the existing active-membership 403"
    );
    assert_eq!(
        call_bytes(&rig.http, att_url.clone(), &left_jwt).await,
        pre_att_left
    );
    assert_eq!(
        call_bytes(&rig.http, att_url.clone(), rig.actors.token("self_agent")).await,
        pre_att_agent
    );

    // ---- AC 11: MOMO_CHANNEL_ARCHIVE_ENABLED=false gives identical list/read/search ----
    for (path, tok) in [
        (
            format!("/v1/workspaces/{ws}/channels"),
            rig.actors.token("member"),
        ),
        (
            format!("/v1/workspaces/{ws}/channels?include_archived=true"),
            rig.actors.token("member"),
        ),
        (
            format!("/v1/workspaces/{ws}/channels/{pub_arch}/messages"),
            rig.actors.token("member"),
        ),
        (
            format!("/v1/workspaces/{ws}/channels/{pub_arch}/messages/{pub_root}/replies"),
            rig.actors.token("member"),
        ),
        (
            format!("/v1/workspaces/{ws}/search/messages?q=PUB7680NEEDLE"),
            rig.actors.token("member"),
        ),
        (
            format!("/v1/workspaces/{ws}/search/messages?q=PUB7680NEEDLE"),
            left_jwt.as_str(),
        ),
    ] {
        let on_res = call_json(
            &rig.http,
            Method::GET,
            format!("{base_on}{path}"),
            tok,
            None,
        )
        .await;
        let off_res = call_json(
            &rig.http,
            Method::GET,
            format!("{base_off}{path}"),
            tok,
            None,
        )
        .await;
        assert_eq!(off_res, on_res, "switch-off read parity mismatch on {path}");
    }
    assert_eq!(
        call_bytes(
            &rig.http,
            format!("{base_off}{att_path}"),
            rig.actors.token("member"),
        )
        .await,
        post_att_member,
        "switch-off attachment content parity mismatch on archived channel"
    );

    // ---- AC 9: zero new runs, outbox/notifications, messages, reactions, inbox items ----
    assert_eq!(
        storage_fingerprint(&rig.su, ws).await,
        fp_after_archive,
        "reading archived channels must leave zero stored mutations"
    );

    // ---- AC 10: after unarchive, default list & read & search match pre-archive ----
    for target in [pub_arch, priv_arch] {
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            format!("{base_on}/v1/workspaces/{ws}/channels/{target}/unarchive"),
            rig.actors.token("workspace_admin"),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, 200, "unarchive {target}: {body}");
    }
    let (st, restored_list) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/channels"),
        rig.actors.token("member"),
        None,
    )
    .await;
    assert_eq!(st, 200);
    let restored_ids = channel_ids_in_list(&restored_list);
    assert!(restored_ids.contains(&pub_arch) && restored_ids.contains(&priv_arch));
    assert_eq!(
        call_json(
            &rig.http,
            Method::GET,
            format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages"),
            rig.actors.token("member"),
            None,
        )
        .await,
        pre_member_pub_hist
    );
    assert_eq!(
        call_json(
            &rig.http,
            Method::GET,
            format!("{base_on}/v1/workspaces/{ws}/channels/{pub_arch}/messages/{pub_root}/replies"),
            rig.actors.token("member"),
            None,
        )
        .await,
        pre_member_pub_rep
    );
    let (st, restored_srch) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}/v1/workspaces/{ws}/search/messages?q=PUB7680NEEDLE"),
        rig.actors.token("member"),
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(search_hit_channel_ids(&restored_srch), vec![pub_arch]);
    assert_eq!(
        call_bytes(&rig.http, att_url, rig.actors.token("member")).await,
        pre_att_member,
        "unarchived channel restores current member attachment content read"
    );

    assert_all_seven_roles_measured("R20", &tested);
}

// ===========================================================================
// R21: 보관한 채널에서 에이전트가 읽기 (× × × × × ◐ ×) — #7680
// ===========================================================================

async fn seed_hosted_agent_for_r21(
    su: &PgPool,
    ws: Uuid,
    owner: Uuid,
    approved: &[Uuid],
) -> (Uuid, Uuid, String) {
    let agent = Uuid::new_v4();
    let handle = format!("r21h-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $4)",
    )
    .bind(agent)
    .bind(ws)
    .bind(&handle)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed hosted agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, \
                            classification, classification_status, classification_source, classified_at) \
         VALUES ($1, $2, 'hosted-agent', 'https://hosted-agent.invalid/disabled', $3, \
                 '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb, \
                 'team', 'classified', 'legacy_team_hosted', now())",
    )
    .bind(agent)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed hosted agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed hosted workspace_membership");
    sqlx::query(
        "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
         VALUES ($1, $2, $3, false)",
    )
    .bind(agent)
    .bind(ws)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed hosted agent_profile");

    let conn_id = Uuid::new_v4();
    let scopes: Vec<String> = [
        "agent:port:connect",
        "agent:inbox:read",
        "messages:read",
        "messages:write",
        "agent:jobs:read",
    ]
    .iter()
    .map(|s| (*s).to_string())
    .collect();
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, \
            detected_by, confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, \
            created_by) \
         VALUES ($1, $2, $3, 'detected', now(), now(), $4, $4, now(), $5, $6, $4)",
    )
    .bind(conn_id)
    .bind(ws)
    .bind(agent)
    .bind(owner)
    .bind(approved.to_vec())
    .bind(&scopes)
    .execute(su)
    .await
    .expect("seed hosted connection");
    let bearer = format!(
        "momo_agent_v1.{}.{}{}",
        ws.hyphenated(),
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let token_id: Uuid = sqlx::query_scalar(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                            credential_class, hosted_connection_id, audience, created_by) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), $4, 'r21-hosted', \
                 'hosted_active', $5, '/v1/mcp/agent-port', $6) RETURNING id",
    )
    .bind(ws)
    .bind(agent)
    .bind(&bearer)
    .bind(&scopes)
    .bind(conn_id)
    .bind(owner)
    .fetch_one(su)
    .await
    .expect("seed hosted token");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status = 'active', active_token_id = $3, \
           proved_at = now(), proved_by = $4 WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(conn_id)
    .bind(token_id)
    .bind(agent)
    .execute(su)
    .await
    .expect("activate hosted connection");
    (agent, conn_id, bearer)
}

async fn call_agent_port(
    http: &reqwest::Client,
    base: &str,
    bearer: &str,
    tool_name: &str,
    arguments: Value,
) -> (u16, Value) {
    let body = json!({
        "jsonrpc": "2.0",
        "id": "r21",
        "method": "tools/call",
        "params": {
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": R21_MCP_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {}
            },
            "name": tool_name,
            "arguments": arguments,
        }
    });
    let resp = http
        .post(format!("{base}{R21_AGENT_PORT_PATH}"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", R21_MCP_VERSION)
        .header("mcp-method", "tools/call")
        .header("mcp-name", tool_name)
        .bearer_auth(bearer)
        .json(&body)
        .send()
        .await
        .expect("agent-port call");
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let parsed = serde_json::from_str(&text).unwrap_or(Value::String(text));
    (status, parsed)
}

async fn set_read_tier_r21(
    su: &PgPool,
    ws: Uuid,
    ch: Uuid,
    agent: Uuid,
    approver: Uuid,
    tier: Option<&str>,
    approved_at: DateTime<Utc>,
) {
    sqlx::query(
        "DELETE FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(agent)
    .execute(su)
    .await
    .expect("clear grant");
    if let Some(tier) = tier {
        sqlx::query(
            "INSERT INTO agent_channel_read_grant \
               (workspace_id, channel_id, agent_member_id, tier, grant_source, \
                approved_by_member_id, approved_at) \
             VALUES ($1, $2, $3, $4, 'direct_channel_add', $5, $6)",
        )
        .bind(ws)
        .bind(ch)
        .bind(agent)
        .bind(tier)
        .bind(approver)
        .bind(approved_at)
        .execute(su)
        .await
        .expect("insert grant");
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#7680 R21 archived channel agent reads)"]
async fn r21_archived_channel_agent_read_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R21", "r21_archived_channel_agent_read_matrix");
    let rig = boot_rig("r21").await;
    let ws = rig.actors.workspace;
    let app = momo_app_pool_with_max(8).await;
    let mut tested = BTreeSet::new();

    let operator_emails = vec![
        rig.actors.operator.0.email.to_ascii_lowercase(),
        rig.actors.ws_member_operator.0.email.to_ascii_lowercase(),
        rig.actors.ws_guest_operator.0.email.to_ascii_lowercase(),
    ];
    let drive = Arc::new(StubDriveArchive::new("http://127.0.0.1"));
    let base_on = serve_archive_variant(
        app.clone(),
        drive.clone(),
        operator_emails.clone(),
        true,
        true,
    )
    .await;
    let base_off = serve_archive_variant(app.clone(), drive, operator_emails, false, true).await;

    let agent_main = rig.actors.self_agent.0;
    let agent_main_bearer = rig.actors.self_agent.1.clone();
    let agent_main_handle: String = sqlx::query_scalar("SELECT handle FROM member WHERE id = $1")
        .bind(agent_main)
        .fetch_one(&rig.su)
        .await
        .expect("agent_main handle");

    // Unseated generic agent (same workspace, valid bearer, no channel membership).
    let agent_outside = seed_agent(&rig.su, ws, rig.actors.owner.0.id).await;
    let agent_outside_bearer = bearer_for_agent(&rig.su, ws, agent_outside).await;

    let ch_main = seed_channel(
        &rig.su,
        ws,
        "public",
        "r21-main",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let ch_quiet = seed_channel(
        &rig.su,
        ws,
        "public",
        "r21-quiet",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let ch_jobs = seed_channel(
        &rig.su,
        ws,
        "public",
        "r21-jobs",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let ch_live = seed_channel(
        &rig.su,
        ws,
        "public",
        "r21-live",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;

    // Two hosted agents: `hosted_main` seated in all channels; `hosted_outside` approved for
    // `ch_main` but NOT seated in `ch_main`.
    let (hosted_main, _hosted_conn, hosted_main_bearer) = seed_hosted_agent_for_r21(
        &rig.su,
        ws,
        rig.actors.owner.0.id,
        &[ch_main, ch_quiet, ch_jobs, ch_live],
    )
    .await;
    let (_hosted_outside, _conn_out, hosted_outside_bearer) =
        seed_hosted_agent_for_r21(&rig.su, ws, rig.actors.owner.0.id, &[ch_main]).await;

    for ch in [ch_main, ch_quiet, ch_jobs, ch_live] {
        join_channel(&rig.su, ws, ch, rig.actors.workspace_admin.0.id, "owner").await;
        join_channel(&rig.su, ws, ch, rig.actors.channel_admin.0.id, "admin").await;
        join_channel(&rig.su, ws, ch, rig.actors.member.0.id, "member").await;
        join_channel(&rig.su, ws, ch, rig.actors.owner.0.id, "member").await;
        join_channel(&rig.su, ws, ch, agent_main, "member").await;
        join_channel(&rig.su, ws, ch, hosted_main, "member").await;
    }

    let approved_at = Utc::now() - Duration::minutes(10);
    let at_ms = |delta_ms: i64| approved_at + Duration::milliseconds(delta_ms);

    // Seed ch_main messages: 1ms before / 1ms after approval, uncalled thread, called thread.
    let before_plain = seed_timed_message(
        &rig.su,
        ws,
        ch_main,
        rig.actors.owner.0.id,
        "R21-BEFORE-1MS",
        at_ms(-1),
        None,
    )
    .await;
    let before_att: Uuid = sqlx::query_scalar(
        "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, \
                                 drive_file_id, name, mime, size_bytes, status) \
         VALUES ($1, $2, $3, $4, 'stub:r21-att', 'r21.txt', 'text/plain', 8, 'complete') \
         RETURNING id",
    )
    .bind(ws)
    .bind(ch_main)
    .bind(rig.actors.owner.0.id)
    .bind(before_plain)
    .fetch_one(&rig.su)
    .await
    .expect("seed r21 attachment");
    let other_root = seed_timed_message(
        &rig.su,
        ws,
        ch_main,
        rig.actors.owner.0.id,
        "R21-OTHER-ROOT",
        at_ms(-3_000),
        None,
    )
    .await;
    let other_reply_before = seed_timed_message(
        &rig.su,
        ws,
        ch_main,
        rig.actors.owner.0.id,
        "R21-OTHER-REPLY-BEFORE",
        at_ms(-2_000),
        Some(other_root),
    )
    .await;
    let other_reply_after = seed_timed_message(
        &rig.su,
        ws,
        ch_main,
        rig.actors.owner.0.id,
        "R21-OTHER-REPLY-AFTER",
        at_ms(1_000),
        Some(other_root),
    )
    .await;
    let called_root = seed_timed_message(
        &rig.su,
        ws,
        ch_main,
        rig.actors.owner.0.id,
        "R21-CALLED-ROOT",
        at_ms(-4_000),
        None,
    )
    .await;
    // Mark `called_root` as mentioning both agents and having a valid call run for each.
    sqlx::query("UPDATE message SET props = $2 WHERE id = $1")
        .bind(called_root)
        .bind(json!({
            "mention_member_ids": [
                agent_main.to_string().to_uppercase(),
                hosted_main.to_string().to_uppercase()
            ]
        }))
        .execute(&rig.su)
        .await
        .expect("set mention_member_ids");
    for ag in [agent_main, hosted_main] {
        sqlx::query(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, \
                trigger_message_id, status) VALUES ($1, $2, $3, $4, 'succeeded')",
        )
        .bind(ws)
        .bind(ag)
        .bind(ch_main)
        .bind(called_root)
        .execute(&rig.su)
        .await
        .expect("seed call run");
    }
    let called_reply = seed_timed_message(
        &rig.su,
        ws,
        ch_main,
        rig.actors.owner.0.id,
        "R21-CALLED-REPLY",
        at_ms(-3_500),
        Some(called_root),
    )
    .await;
    let after_plain = seed_timed_message(
        &rig.su,
        ws,
        ch_main,
        rig.actors.owner.0.id,
        "R21-AFTER-1MS",
        at_ms(1),
        None,
    )
    .await;
    let _quiet_msg = seed_timed_message(
        &rig.su,
        ws,
        ch_quiet,
        rig.actors.owner.0.id,
        "R21-QUIET-PLAIN",
        at_ms(-5_000),
        None,
    )
    .await;

    let all_main = BTreeSet::from([
        before_plain,
        other_root,
        other_reply_before,
        other_reply_after,
        called_root,
        called_reply,
        after_plain,
    ]);
    let tier2_main = BTreeSet::from([called_root, called_reply, other_reply_after, after_plain]);
    let tier1_main = BTreeSet::from([called_root, called_reply]);

    // Queue real gateway jobs + hosted inbox events through the live message-send spine:
    //   1. `ch_jobs` (will be archived) mentions BOTH agents -> leading archived gateway job +
    //      leading archived hosted inbox `message` & `agent_job` rows.
    //   2. `ch_live` (stays live) mentions `agent_main` only -> 1 live gateway job + 1 visible
    //      live hosted inbox `message` row (`live_msg`).
    //   3. `ch_jobs` (will be archived) mentions `hosted_main` -> trailing archived hosted inbox
    //      `message` & `agent_job` rows (must NOT set `hasMore = true`).
    let hosted_main_handle: String = sqlx::query_scalar("SELECT handle FROM member WHERE id = $1")
        .bind(hosted_main)
        .fetch_one(&rig.su)
        .await
        .expect("hosted_main handle");
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        format!("{base_on}/v1/workspaces/{ws}/channels/{ch_jobs}/messages"),
        rig.actors.token("owner"),
        Some(json!({
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{agent_main_handle} @{hosted_main_handle} leading archived job"),
        })),
    )
    .await;
    assert_eq!(st, 201, "queue leading archived job: {body}");
    let (st, live_sent) = call_json(
        &rig.http,
        Method::POST,
        format!("{base_on}/v1/workspaces/{ws}/channels/{ch_live}/messages"),
        rig.actors.token("owner"),
        Some(json!({
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{agent_main_handle} queued live job"),
        })),
    )
    .await;
    assert_eq!(st, 201, "queue live job: {live_sent}");
    let live_msg: Uuid = live_sent["id"]
        .as_str()
        .expect("live_msg id")
        .parse()
        .expect("live_msg uuid");
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        format!("{base_on}/v1/workspaces/{ws}/channels/{ch_jobs}/messages"),
        rig.actors.token("owner"),
        Some(json!({
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{hosted_main_handle} trailing archived job"),
        })),
    )
    .await;
    assert_eq!(st, 201, "queue trailing archived job: {body}");

    let hist_path = format!("/v1/workspaces/{ws}/channels/{ch_main}/messages?limit=100");
    let quiet_path = format!("/v1/workspaces/{ws}/channels/{ch_quiet}/messages?limit=100");
    let called_rep_path =
        format!("/v1/workspaces/{ws}/channels/{ch_main}/messages/{called_root}/replies?limit=100");
    let other_rep_path =
        format!("/v1/workspaces/{ws}/channels/{ch_main}/messages/{other_root}/replies?limit=100");
    let att_path =
        format!("/v1/workspaces/{ws}/channels/{ch_main}/attachments/{before_att}/content");

    // Pre-archive snapshots for unseated agents & attachment content (AC 4, 5, 7).
    let pre_unseated_hist = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{hist_path}"),
        &agent_outside_bearer,
        None,
    )
    .await;
    let pre_unseated_rep = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{called_rep_path}"),
        &agent_outside_bearer,
        None,
    )
    .await;
    let pre_unseated_mcp = call_agent_port(
        &rig.http,
        &base_on,
        &hosted_outside_bearer,
        "oort_conversation_read",
        json!({ "channelId": ch_main, "limit": 100 }),
    )
    .await;
    let pre_agent_att = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{att_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(pre_unseated_hist.0, 403);
    assert_eq!(pre_unseated_rep.0, 403);
    assert_eq!(
        pre_unseated_mcp.0, 409,
        "unseated mcp status: {pre_unseated_mcp:?}"
    );
    assert_eq!(
        pre_unseated_mcp.1["error"]["code"],
        json!(-32004),
        "unseated mcp error: {pre_unseated_mcp:?}"
    );
    assert!(
        pre_unseated_mcp.1.get("result").is_none(),
        "unseated mcp must not carry result: {pre_unseated_mcp:?}"
    );
    assert_eq!(pre_agent_att.0, 403);

    // Archive ch_main, ch_quiet, ch_jobs via the real archive endpoint.
    for target in [ch_main, ch_quiet, ch_jobs] {
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            format!("{base_on}/v1/workspaces/{ws}/channels/{target}/archive"),
            rig.actors.token("workspace_admin"),
            None,
        )
        .await;
        assert_eq!(st, 200, "archive {target}: {body}");
    }

    // ---- R21 × roles: non-agent roles cannot use agent-port or gateway pending jobs ----
    for deny_role in [
        "workspace_admin",
        "channel_admin",
        "member",
        "guest",
        "owner",
        "operator",
    ] {
        expect_verdict(&row, deny_role, "×", &mut tested);
        let tok = rig.actors.token(deny_role);
        let (st_mcp, _) = call_agent_port(
            &rig.http,
            &base_on,
            tok,
            "oort_conversation_read",
            json!({ "channelId": ch_main, "limit": 10 }),
        )
        .await;
        assert!(
            st_mcp == 401 || st_mcp == 403,
            "R21 {deny_role} refused on agent-port: {st_mcp}"
        );
        let (st_gw, _) = call_json(
            &rig.http,
            Method::GET,
            format!("{base_on}/v1/workspaces/{ws}/agents/{agent_main}/gateway/jobs/pending"),
            tok,
            None,
        )
        .await;
        assert!(
            st_gw == 401 || st_gw == 403,
            "R21 {deny_role} refused on gateway jobs: {st_gw}"
        );
    }

    // ---- R21 self_agent (◐) — AC 4 (REST history & replies) & AC 5 (oort_conversation_read) ----
    expect_verdict(&row, "self_agent", "◐", &mut tested);
    let fp_before_reads = storage_fingerprint(&rig.su, ws).await;

    // Case ① (no grant row, access layer ON): called thread only; quiet archived channel 0건.
    for ag in [agent_main, hosted_main] {
        set_read_tier_r21(
            &rig.su,
            ws,
            ch_main,
            ag,
            rig.actors.owner.0.id,
            None,
            approved_at,
        )
        .await;
        set_read_tier_r21(
            &rig.su,
            ws,
            ch_quiet,
            ag,
            rig.actors.owner.0.id,
            None,
            approved_at,
        )
        .await;
    }
    let (st, h1) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{hist_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        message_ids_in_page(&h1),
        tier1_main,
        "① archived history: called thread only"
    );
    let (st, q1) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{quiet_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert!(
        message_ids_in_page(&q1).is_empty(),
        "① archived quiet history: 0건"
    );
    let (st, cr1) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{called_rep_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        message_ids_in_page(&cr1),
        BTreeSet::from([called_reply]),
        "① called replies"
    );
    let (st, or1) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{other_rep_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert!(
        message_ids_in_page(&or1).is_empty(),
        "① uncalled replies: 0건"
    );

    let (st, mcp1) = call_agent_port(
        &rig.http,
        &base_on,
        &hosted_main_bearer,
        "oort_conversation_read",
        json!({ "channelId": ch_main, "limit": 100 }),
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        message_ids_in_page(&mcp1["result"]["structuredContent"]),
        tier1_main,
        "① archived oort_conversation_read"
    );
    let (st, mcp_q1) = call_agent_port(
        &rig.http,
        &base_on,
        &hosted_main_bearer,
        "oort_conversation_read",
        json!({ "channelId": ch_quiet, "limit": 100 }),
    )
    .await;
    assert_eq!(st, 200);
    assert!(message_ids_in_page(&mcp_q1["result"]["structuredContent"]).is_empty());

    // Case ② (since_approved at approved_at): 1ms before 0건, 1ms after 1건.
    for ag in [agent_main, hosted_main] {
        set_read_tier_r21(
            &rig.su,
            ws,
            ch_main,
            ag,
            rig.actors.owner.0.id,
            Some("since_approved"),
            approved_at,
        )
        .await;
    }
    let (st, h2) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{hist_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(message_ids_in_page(&h2), tier2_main, "② archived history");
    let (st, or2) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{other_rep_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        message_ids_in_page(&or2),
        BTreeSet::from([other_reply_after]),
        "② archived replies: before 0, after 1"
    );
    let (st, mcp2) = call_agent_port(
        &rig.http,
        &base_on,
        &hosted_main_bearer,
        "oort_conversation_read",
        json!({ "channelId": ch_main, "limit": 100 }),
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        message_ids_in_page(&mcp2["result"]["structuredContent"]),
        tier2_main,
        "② archived oort_conversation_read"
    );

    // AC 11: MOMO_CHANNEL_ARCHIVE_ENABLED=false gives identical ② agent reads.
    let (st, h2_off) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_off}{hist_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(message_ids_in_page(&h2_off), tier2_main);
    let (st, or2_off) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_off}{other_rep_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        message_ids_in_page(&or2_off),
        BTreeSet::from([other_reply_after])
    );
    let (st, mcp2_off) = call_agent_port(
        &rig.http,
        &base_off,
        &hosted_main_bearer,
        "oort_conversation_read",
        json!({ "channelId": ch_main, "limit": 100 }),
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        message_ids_in_page(&mcp2_off["result"]["structuredContent"]),
        tier2_main
    );

    // Case ③ (history): past messages readable across history, replies, and oort_conversation_read.
    for ag in [agent_main, hosted_main] {
        set_read_tier_r21(
            &rig.su,
            ws,
            ch_main,
            ag,
            rig.actors.owner.0.id,
            Some("history"),
            approved_at,
        )
        .await;
    }
    let (st, h3) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{hist_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(message_ids_in_page(&h3), all_main, "③ archived history");
    let (st, or3) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{other_rep_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        message_ids_in_page(&or3),
        BTreeSet::from([other_reply_before, other_reply_after]),
        "③ archived replies"
    );
    let (st, mcp3) = call_agent_port(
        &rig.http,
        &base_on,
        &hosted_main_bearer,
        "oort_conversation_read",
        json!({ "channelId": ch_main, "limit": 100 }),
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        message_ids_in_page(&mcp3["result"]["structuredContent"]),
        all_main,
        "③ archived oort_conversation_read"
    );

    // Unseated agent: exact same refusal as before archive across all three doors.
    assert_eq!(
        call_json(
            &rig.http,
            Method::GET,
            format!("{base_on}{hist_path}"),
            &agent_outside_bearer,
            None
        )
        .await,
        pre_unseated_hist
    );
    assert_eq!(
        call_json(
            &rig.http,
            Method::GET,
            format!("{base_on}{called_rep_path}"),
            &agent_outside_bearer,
            None
        )
        .await,
        pre_unseated_rep
    );
    assert_eq!(
        call_agent_port(
            &rig.http,
            &base_on,
            &hosted_outside_bearer,
            "oort_conversation_read",
            json!({ "channelId": ch_main, "limit": 100 }),
        )
        .await,
        pre_unseated_mcp
    );

    // AC 7: attachment content remains refused identically to agent bearer even under ③.
    assert_eq!(
        call_json(
            &rig.http,
            Method::GET,
            format!("{base_on}{att_path}"),
            &agent_main_bearer,
            None
        )
        .await,
        pre_agent_att
    );

    // AC 9: pure reads created 0 runs, 0 outbox/notifications, 0 messages/reactions/inbox items.
    assert_eq!(
        storage_fingerprint(&rig.su, ws).await,
        fp_before_reads,
        "agent reads on archived channels must leave zero stored mutations"
    );

    // ---- AC 6: gateway pending_jobs & hosted oort_inbox_read hide archived jobs and exclude
    //      hidden rows from page size (`limit=1`) and `hasMore` ----
    let gw_resp = rig
        .http
        .get(format!(
            "{base_on}/v1/workspaces/{ws}/agents/{agent_main}/gateway/jobs/pending?limit=1"
        ))
        .header(
            momo_server::auth::GATEWAY_SECRET_HEADER,
            R20_R21_GATEWAY_SECRET,
        )
        .send()
        .await
        .expect("gateway pending");
    assert_eq!(gw_resp.status().as_u16(), 200);
    let gw_json: Value = gw_resp.json().await.expect("gateway json");
    let gw_jobs = gw_json["jobs"].as_array().expect("jobs array");
    assert_eq!(
        gw_jobs.len(),
        1,
        "gateway limit=1 returns only live job: {gw_json}"
    );
    let claimed_ch = gw_jobs[0]["payload"]["channel_id"]
        .as_str()
        .and_then(|raw| Uuid::parse_str(raw).ok());
    assert_eq!(
        claimed_ch,
        Some(ch_live),
        "archived channel job must not appear in gateway pending_jobs: {gw_json}"
    );

    // Set `ch_quiet`, `ch_jobs` & `ch_live` to ③ (with `ch_main` already ③) so `channel_floors`
    // is empty, directly testing that hidden archived rows still do not consume `limit=1` or flip
    // `hasMore` to true.
    for ch in [ch_quiet, ch_jobs, ch_live] {
        set_read_tier_r21(
            &rig.su,
            ws,
            ch,
            hosted_main,
            rig.actors.owner.0.id,
            Some("history"),
            approved_at,
        )
        .await;
    }
    let (st, inbox_res) = call_agent_port(
        &rig.http,
        &base_on,
        &hosted_main_bearer,
        "oort_inbox_read",
        json!({ "limit": 1 }),
    )
    .await;
    assert_eq!(st, 200, "hosted inbox: {inbox_res}");
    let inbox_sc = &inbox_res["result"]["structuredContent"];
    let inbox_events = inbox_sc["events"].as_array().expect("inbox events");
    assert_eq!(
        inbox_events.len(),
        1,
        "hosted inbox limit=1 must return live event without counting hidden archived rows: {inbox_sc}"
    );
    assert_eq!(inbox_events[0]["channelId"], json!(ch_live.to_string()));
    assert_eq!(inbox_events[0]["messageId"], json!(live_msg.to_string()));
    assert_eq!(
        inbox_sc["hasMore"],
        json!(false),
        "trailing archived job must not set hasMore=true: {inbox_sc}"
    );

    // ---- AC 10: unarchive restores pre-archive parity under ② ----
    for ag in [agent_main, hosted_main] {
        set_read_tier_r21(
            &rig.su,
            ws,
            ch_main,
            ag,
            rig.actors.owner.0.id,
            Some("since_approved"),
            approved_at,
        )
        .await;
    }
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        format!("{base_on}/v1/workspaces/{ws}/channels/{ch_main}/unarchive"),
        rig.actors.token("workspace_admin"),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, 200, "unarchive ch_main: {body}");
    let (st, h2_restored) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{hist_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(message_ids_in_page(&h2_restored), tier2_main);
    let (st, or2_restored) = call_json(
        &rig.http,
        Method::GET,
        format!("{base_on}{other_rep_path}"),
        &agent_main_bearer,
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        message_ids_in_page(&or2_restored),
        BTreeSet::from([other_reply_after])
    );
    let (st, mcp2_restored) = call_agent_port(
        &rig.http,
        &base_on,
        &hosted_main_bearer,
        "oort_conversation_read",
        json!({ "channelId": ch_main, "limit": 100 }),
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(
        message_ids_in_page(&mcp2_restored["result"]["structuredContent"]),
        tier2_main
    );

    assert_all_seven_roles_measured("R21", &tested);
}

// ===========================================================================
// R22: 보관한 채널에 새 글·알림·호출 보내기 (× × × × × × ×) — ADR-0229 권1: 일곱 거절과
// 보관 해제 뒤 권한 있는 멤버의 쓰기 성공을 짝짓는다 (#6666).
// ===========================================================================

async fn r22_message_count(su: &PgPool, channel: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id = $1")
        .bind(channel)
        .fetch_one(su)
        .await
        .expect("count messages")
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6666 archived channel writes)"]
async fn r22_archived_channel_new_post_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R22", "r22_archived_channel_new_post_matrix");
    let rig = boot_rig("r22").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();

    let ch = seed_channel(
        &rig.su,
        ws,
        "public",
        "r22-public",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    join_channel(&rig.su, ws, ch, rig.actors.workspace_admin.0.id, "owner").await;
    join_channel(&rig.su, ws, ch, rig.actors.channel_admin.0.id, "admin").await;
    join_channel(&rig.su, ws, ch, rig.actors.member.0.id, "member").await;
    join_channel(&rig.su, ws, ch, rig.actors.guest.0.id, "member").await;
    join_channel(&rig.su, ws, ch, rig.actors.owner.0.id, "member").await;
    join_channel(&rig.su, ws, ch, rig.actors.self_agent.0, "member").await;
    join_channel(
        &rig.su,
        ws,
        ch,
        rig.actors.ws_member_operator.0.id,
        "member",
    )
    .await;
    // A private channel the plain member does not sit in: its answer must not change.
    let hidden = seed_channel(
        &rig.su,
        ws,
        "private",
        "r22-hidden",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    join_channel(
        &rig.su,
        ws,
        hidden,
        rig.actors.workspace_admin.0.id,
        "owner",
    )
    .await;

    let send_url = |ch: Uuid| format!("{}/v1/workspaces/{ws}/channels/{ch}/messages", rig.base);
    let history_url = format!("{}/v1/workspaces/{ws}/channels/{ch}/messages", rig.base);
    let send_body = |label: &str| json!({ "clientMsgId": Uuid::new_v4(), "body": label });
    let in_channel = [
        "workspace_admin",
        "channel_admin",
        "member",
        "guest",
        "owner",
        "self_agent",
    ];

    // Positive control BEFORE the archive: every seated role can post here, so each refusal
    // below is the archive's and nothing else's.
    for role in in_channel {
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            send_url(ch),
            rig.actors.token(role),
            Some(send_body("before")),
        )
        .await;
        assert_eq!(st, 201, "R22 {role} posts before archive: {body}");
    }
    let (hidden_before_status, hidden_before_body) = call_json(
        &rig.http,
        Method::POST,
        send_url(hidden),
        rig.actors.token("member"),
        Some(send_body("hidden")),
    )
    .await;
    let (st, history_before) = call_json(
        &rig.http,
        Method::GET,
        history_url.clone(),
        rig.actors.token("member"),
        None,
    )
    .await;
    assert_eq!(st, 200);

    for target in [ch, hidden] {
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            format!("{}/v1/workspaces/{ws}/channels/{target}/archive", rig.base),
            rig.actors.token("workspace_admin"),
            None,
        )
        .await;
        assert_eq!(st, 200, "R22 archive {target}: {body}");
    }
    let stored = r22_message_count(&rig.su, ch).await;

    // × for all seven: 409 channel_archived and zero rows written.
    for role in in_channel {
        expect_verdict(&row, role, "×", &mut tested);
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            send_url(ch),
            rig.actors.token(role),
            Some(send_body("after")),
        )
        .await;
        assert_eq!(
            st, 409,
            "R22 {role} must be refused in an archived channel: {body}"
        );
        assert_eq!(
            body["error"]["code"], "channel_archived",
            "R22 {role}: {body}"
        );
    }
    expect_verdict(&row, "operator", "×", &mut tested);
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        send_url(ch),
        rig.actors.token("operator"),
        Some(send_body("operator")),
    )
    .await;
    assert!(
        (400..500).contains(&st),
        "R22 an installation operator posts nothing: {st} {body}"
    );
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        send_url(ch),
        &rig.actors.ws_member_operator.1,
        Some(send_body("ws operator")),
    )
    .await;
    assert_eq!(
        st, 409,
        "R22 in-workspace member with operator credentials: {body}"
    );
    assert_eq!(
        r22_message_count(&rig.su, ch).await,
        stored,
        "R22 refused posts store nothing"
    );

    // A private channel's non-member gets the same answer before and after the archive.
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        send_url(hidden),
        rig.actors.token("member"),
        Some(send_body("hidden")),
    )
    .await;
    assert_eq!(
        (st, body),
        (hidden_before_status, hidden_before_body),
        "R22 a non-member must not learn that the private channel is archived"
    );

    // Reading is unchanged by the archive.
    let (st, history_after) = call_json(
        &rig.http,
        Method::GET,
        history_url,
        rig.actors.token("member"),
        None,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(history_after, history_before, "R22 reads are unchanged");

    // Restored: the same member's same request succeeds.
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        format!("{}/v1/workspaces/{ws}/channels/{ch}/unarchive", rig.base),
        rig.actors.token("workspace_admin"),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, 200, "R22 unarchive: {body}");
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        send_url(ch),
        rig.actors.token("member"),
        Some(send_body("restored")),
    )
    .await;
    assert_eq!(st, 201, "R22 member posts after unarchive: {body}");
    assert_eq!(r22_message_count(&rig.su, ch).await, stored + 1);

    assert_all_seven_roles_measured("R22", &tested);
}

// ===========================================================================
// R35: 서버 전체 기본 키 관리 (× × × × × × ○)
// ===========================================================================

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r35_server_default_key_management_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R35", "r35_server_default_key_management_matrix");
    let rig = boot_rig("r35").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();

    // Seat `channel_admin` as a real channel admin in `ws` before measuring `channel_admin = ×`.
    let _ch = seat_channel_admin_in_workspace(
        &rig.su,
        ws,
        rig.actors.workspace_admin.0.id,
        rig.actors.channel_admin.0.id,
        "r35-ch-admin",
    )
    .await;

    let url = format!("{}/v1/provider/link", rig.base);
    let put_body = json!({
        "baseUrl": "https://api.example.com/v1",
        "bearer": "sk-live-matrix-r35-9f2c4a",
        "mode": "external-hermes",
    });

    // Clean start via operator
    let _ = call_json(
        &rig.http,
        Method::DELETE,
        url.clone(),
        rig.actors.token("operator"),
        None,
    )
    .await;

    // 6 non-operator roles (including workspace_admin, explicitly called out by ADR-0229 권1): 403.
    for deny_role in [
        "workspace_admin",
        "channel_admin",
        "member",
        "guest",
        "owner",
        "self_agent",
    ] {
        expect_verdict(&row, deny_role, "×", &mut tested);
        let (st_get, body_get) = call_json(
            &rig.http,
            Method::GET,
            url.clone(),
            rig.actors.token(deny_role),
            None,
        )
        .await;
        assert_eq!(st_get, 403, "R35 {deny_role} GET must be 403: {body_get}");

        let (st_put, body_put) = call_json(
            &rig.http,
            Method::PUT,
            url.clone(),
            rig.actors.token(deny_role),
            Some(put_body.clone()),
        )
        .await;
        assert_eq!(st_put, 403, "R35 {deny_role} PUT must be 403: {body_put}");

        let (st_del, body_del) = call_json(
            &rig.http,
            Method::DELETE,
            url.clone(),
            rig.actors.token(deny_role),
            None,
        )
        .await;
        assert_eq!(
            st_del, 403,
            "R35 {deny_role} DELETE must be 403: {body_del}"
        );
    }

    // operator (○): GET, PUT, GET, DELETE all succeed.
    // Also prove `ws_member_operator` carries live operator credentials on `require_instance_operator`.
    expect_verdict(&row, "operator", "○", &mut tested);
    let (st, body) = call_json(
        &rig.http,
        Method::GET,
        url.clone(),
        &rig.actors.ws_member_operator.1,
        None,
    )
    .await;
    assert_eq!(
        st, 200,
        "R35 ws_member_operator live operator credential positive control GET: {body}"
    );
    let (st, body) = call_json(
        &rig.http,
        Method::GET,
        url.clone(),
        rig.actors.token("operator"),
        None,
    )
    .await;
    assert_eq!(st, 200, "R35 operator GET before put: {body}");

    let (st, body) = call_json(
        &rig.http,
        Method::PUT,
        url.clone(),
        rig.actors.token("operator"),
        Some(put_body),
    )
    .await;
    assert_eq!(st, 200, "R35 operator PUT: {body}");
    assert_eq!(body["source"], "database");
    assert_eq!(body["configured"], json!(true));

    let (st, body) = call_json(
        &rig.http,
        Method::DELETE,
        url,
        rig.actors.token("operator"),
        None,
    )
    .await;
    assert_eq!(st, 200, "R35 operator DELETE cleanup: {body}");

    assert_all_seven_roles_measured("R35", &tested);
}

// ===========================================================================
// R42: 종전 배정 키의 발급·배정 목록 열람 (○ × × × × × ×)
// ===========================================================================

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r42_legacy_assigned_key_issue_and_list_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R42", "r42_legacy_assigned_key_issue_and_list_matrix");
    let rig = boot_rig("r42").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();

    // Seat `channel_admin` as a real channel admin in `ws` before measuring `channel_admin = ×`.
    let _ch = seat_channel_admin_in_workspace(
        &rig.su,
        ws,
        rig.actors.workspace_admin.0.id,
        rig.actors.channel_admin.0.id,
        "r42-ch-admin",
    )
    .await;

    let url = format!("{}/v1/workspaces/{ws}/personal-keys", rig.base);
    let unique_key = format!("sk-live-r42-{}", Uuid::new_v4().simple());
    let issue_body = json!({
        "ownerMemberId": rig.actors.member.0.id,
        "apiKey": unique_key,
        "baseUrl": "https://api.provider-r42.example/v1",
        "label": "R42 matrix key",
    });

    // 6 denied roles: refused on both issue (POST) and list (GET).
    for deny_role in [
        "channel_admin",
        "member",
        "guest",
        "owner",
        "self_agent",
        "operator",
    ] {
        expect_verdict(&row, deny_role, "×", &mut tested);
        let (st_post, body_post) = call_json(
            &rig.http,
            Method::POST,
            url.clone(),
            rig.actors.token(deny_role),
            Some(issue_body.clone()),
        )
        .await;
        assert_eq!(
            st_post, 403,
            "R42 {deny_role} POST personal-keys must be 403: {body_post}"
        );
        let (st_get, body_get) = call_json(
            &rig.http,
            Method::GET,
            url.clone(),
            rig.actors.token(deny_role),
            None,
        )
        .await;
        assert_eq!(
            st_get, 403,
            "R42 {deny_role} GET personal-keys must be 403: {body_get}"
        );
    }
    // In-workspace regular member with operator credentials must also be 403 on POST and GET.
    let (st_post, body_post) = call_json(
        &rig.http,
        Method::POST,
        url.clone(),
        &rig.actors.ws_member_operator.1,
        Some(issue_body.clone()),
    )
    .await;
    assert_eq!(
        st_post, 403,
        "R42 in-workspace member with operator credentials POST personal-keys must be 403: {body_post}"
    );
    let (st_get, body_get) = call_json(
        &rig.http,
        Method::GET,
        url.clone(),
        &rig.actors.ws_member_operator.1,
        None,
    )
    .await;
    assert_eq!(
        st_get, 403,
        "R42 in-workspace member with operator credentials GET personal-keys must be 403: {body_get}"
    );

    // workspace_admin (○): POST issues key (201) and GET lists it (200).
    expect_verdict(&row, "workspace_admin", "○", &mut tested);
    let (st_post, issued) = call_json(
        &rig.http,
        Method::POST,
        url.clone(),
        rig.actors.token("workspace_admin"),
        Some(issue_body),
    )
    .await;
    assert_eq!(st_post, 201, "R42 workspace_admin POST: {issued}");
    let key_id = issued["id"].as_str().expect("issued key id").to_string();

    let (st_get, listed) = call_json(
        &rig.http,
        Method::GET,
        url,
        rig.actors.token("workspace_admin"),
        None,
    )
    .await;
    assert_eq!(st_get, 200, "R42 workspace_admin GET: {listed}");
    let keys = listed["keys"].as_array().expect("keys array");
    assert!(
        keys.iter().any(|k| k["id"].as_str() == Some(&key_id)),
        "R42 listed keys must contain newly issued key {key_id}: {listed}"
    );

    assert_all_seven_roles_measured("R42", &tested);
}

// ===========================================================================
// R47: 공간 앱 설치·켜기·끄기·제거 (○ × × × × × ×)
// ===========================================================================

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r47_workspace_app_install_toggle_uninstall_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R47", "r47_workspace_app_install_toggle_uninstall_matrix");
    let rig = boot_rig("r47").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();

    // Seat `channel_admin` as a real channel admin in `ws` before measuring `channel_admin = ×`.
    let _ch = seat_channel_admin_in_workspace(
        &rig.su,
        ws,
        rig.actors.workspace_admin.0.id,
        rig.actors.channel_admin.0.id,
        "r47-ch-admin",
    )
    .await;

    let install_url = format!(
        "{}/v1/workspaces/{ws}/plugins/{GITHUB_PLUGIN}/install",
        rig.base
    );

    // 6 denied roles cannot install.
    for deny_role in [
        "channel_admin",
        "member",
        "guest",
        "owner",
        "self_agent",
        "operator",
    ] {
        expect_verdict(&row, deny_role, "×", &mut tested);
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            install_url.clone(),
            rig.actors.token(deny_role),
            Some(json!({ "enabled": true })),
        )
        .await;
        assert_eq!(st, 403, "R47 {deny_role} install must be 403: {body}");
    }
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        install_url.clone(),
        &rig.actors.ws_member_operator.1,
        Some(json!({ "enabled": true })),
    )
    .await;
    assert_eq!(
        st, 403,
        "R47 in-workspace member with operator credentials install must be 403: {body}"
    );

    // workspace_admin (○): install (enabled=true) -> 201.
    expect_verdict(&row, "workspace_admin", "○", &mut tested);
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        install_url.clone(),
        rig.actors.token("workspace_admin"),
        Some(json!({ "enabled": true })),
    )
    .await;
    assert_eq!(st, 201, "R47 workspace_admin install: {body}");
    assert_eq!(body["enabled"], json!(true));

    // 6 denied roles cannot disable or uninstall an installed app either.
    for deny_role in [
        "channel_admin",
        "member",
        "guest",
        "owner",
        "self_agent",
        "operator",
    ] {
        let (st_off, body_off) = call_json(
            &rig.http,
            Method::POST,
            install_url.clone(),
            rig.actors.token(deny_role),
            Some(json!({ "enabled": false })),
        )
        .await;
        assert_eq!(
            st_off, 403,
            "R47 {deny_role} disable must be 403: {body_off}"
        );
        let (st_del, body_del) = call_json(
            &rig.http,
            Method::DELETE,
            install_url.clone(),
            rig.actors.token(deny_role),
            None,
        )
        .await;
        assert_eq!(
            st_del, 403,
            "R47 {deny_role} uninstall must be 403: {body_del}"
        );
    }
    let (st_off, body_off) = call_json(
        &rig.http,
        Method::POST,
        install_url.clone(),
        &rig.actors.ws_member_operator.1,
        Some(json!({ "enabled": false })),
    )
    .await;
    assert_eq!(
        st_off, 403,
        "R47 in-workspace member with operator credentials disable must be 403: {body_off}"
    );
    let (st_del, body_del) = call_json(
        &rig.http,
        Method::DELETE,
        install_url.clone(),
        &rig.actors.ws_member_operator.1,
        None,
    )
    .await;
    assert_eq!(
        st_del, 403,
        "R47 in-workspace member with operator credentials uninstall must be 403: {body_del}"
    );

    // workspace_admin (○): disable -> re-enable -> uninstall.
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        install_url.clone(),
        rig.actors.token("workspace_admin"),
        Some(json!({ "enabled": false })),
    )
    .await;
    assert_eq!(st, 200, "R47 workspace_admin disable: {body}");
    assert_eq!(body["enabled"], json!(false));

    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        install_url.clone(),
        rig.actors.token("workspace_admin"),
        Some(json!({ "enabled": true })),
    )
    .await;
    assert_eq!(st, 200, "R47 workspace_admin re-enable: {body}");
    assert_eq!(body["enabled"], json!(true));

    let (st, body) = call_json(
        &rig.http,
        Method::DELETE,
        install_url,
        rig.actors.token("workspace_admin"),
        None,
    )
    .await;
    assert_eq!(st, 200, "R47 workspace_admin uninstall: {body}");
    assert_eq!(body["status"], "revoked");

    assert_all_seven_roles_measured("R47", &tested);
}

// ===========================================================================
// R59: 업무 읽기 (◐ ◐ ◐ ◐ ◐ × ×)
// ===========================================================================

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r59_work_item_read_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R59", "r59_work_item_read_matrix");
    let rig = boot_rig("r59").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();

    let outsider_maker = seed_human(&rig.su, ws, "member", "r59-maker").await;
    let outsider_maker_jwt = login(&rig.http, &rig.base, ws, &outsider_maker.email).await;

    let live_in_ch = seed_channel(
        &rig.su,
        ws,
        "private",
        "r59-live-in",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let archived_ch = seed_channel(
        &rig.su,
        ws,
        "private",
        "r59-archived",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let outside_ch = seed_channel(
        &rig.su,
        ws,
        "private",
        "r59-outside",
        false,
        outsider_maker.id,
    )
    .await;

    for ch in [live_in_ch, archived_ch] {
        join_channel(&rig.su, ws, ch, rig.actors.workspace_admin.0.id, "owner").await;
        join_channel(&rig.su, ws, ch, rig.actors.channel_admin.0.id, "admin").await;
        join_channel(&rig.su, ws, ch, rig.actors.member.0.id, "member").await;
        join_channel(&rig.su, ws, ch, rig.actors.guest.0.id, "member").await;
        join_channel(&rig.su, ws, ch, rig.actors.owner.0.id, "member").await;
        join_channel(&rig.su, ws, ch, rig.actors.self_agent.0, "member").await;
    }
    join_channel(&rig.su, ws, outside_ch, outsider_maker.id, "owner").await;
    // Seat `ws_member_operator` ONLY in `archived_ch` (NOT in `live_in_ch` or `outside_ch`) so
    // any operator-credential leakage bypassing channel membership or archive check is caught.
    join_channel(
        &rig.su,
        ws,
        archived_ch,
        rig.actors.ws_member_operator.0.id,
        "member",
    )
    .await;

    let item_live = create_work_item(
        &rig.http,
        &rig.base,
        ws,
        rig.actors.token("member"),
        live_in_ch,
        "R59 Live Item",
    )
    .await;
    let item_archived = create_work_item(
        &rig.http,
        &rig.base,
        ws,
        rig.actors.token("member"),
        archived_ch,
        "R59 Archived Home Item",
    )
    .await;
    let item_outside = create_work_item(
        &rig.http,
        &rig.base,
        ws,
        &outsider_maker_jwt,
        outside_ch,
        "R59 Outside Item",
    )
    .await;

    // Archive `archived_ch` after item creation while keeping every member seated.
    let (st_arch, _) = call_json(
        &rig.http,
        Method::POST,
        format!(
            "{}/v1/workspaces/{ws}/channels/{archived_ch}/archive",
            rig.base
        ),
        rig.actors.token("workspace_admin"),
        None,
    )
    .await;
    assert_eq!(st_arch, 200);

    // 5 human roles (◐):
    //   - both conditions met (unarchived + current member) -> 200 + present in list
    //   - drop condition 1 (archived home channel, still seated) -> 404 + absent from list
    //   - drop condition 2 (not seated in unarchived home channel, incl. ws_admin) -> 404 + absent from list
    for cond_role in [
        "workspace_admin",
        "channel_admin",
        "member",
        "guest",
        "owner",
    ] {
        expect_verdict(&row, cond_role, "◐", &mut tested);
        let tok = rig.actors.token(cond_role);

        let (st_ok, body_ok) = call_json(
            &rig.http,
            Method::GET,
            format!("{}/v1/workspaces/{ws}/work-items/{item_live}", rig.base),
            tok,
            None,
        )
        .await;
        assert_eq!(st_ok, 200, "R59 {cond_role} live item read: {body_ok}");

        let (st_arch_read, _) = call_json(
            &rig.http,
            Method::GET,
            format!("{}/v1/workspaces/{ws}/work-items/{item_archived}", rig.base),
            tok,
            None,
        )
        .await;
        assert_eq!(
            st_arch_read, 404,
            "R59 {cond_role} archived home channel item must be 404"
        );

        let (st_out_read, _) = call_json(
            &rig.http,
            Method::GET,
            format!("{}/v1/workspaces/{ws}/work-items/{item_outside}", rig.base),
            tok,
            None,
        )
        .await;
        assert_eq!(
            st_out_read, 404,
            "R59 {cond_role} outside home channel item must be 404"
        );

        let (st_list, body_list) = call_json(
            &rig.http,
            Method::GET,
            format!("{}/v1/workspaces/{ws}/work-items", rig.base),
            tok,
            None,
        )
        .await;
        assert_eq!(st_list, 200, "R59 {cond_role} list: {body_list}");
        let nums: BTreeSet<i64> = body_list["workItems"]
            .as_array()
            .expect("workItems array")
            .iter()
            .filter_map(|it| it["number"].as_i64())
            .collect();
        assert!(nums.contains(&item_live), "R59 {cond_role} sees live item");
        assert!(
            !nums.contains(&item_archived),
            "R59 {cond_role} hides archived home channel item"
        );
        assert!(
            !nums.contains(&item_outside),
            "R59 {cond_role} hides outside home channel item"
        );
    }

    // self_agent & operator (×):
    //   - self_agent & pure outside-workspace operator -> 403 on single-item read and list
    //   - in-workspace regular member carrying operator credentials (outside `live_in_ch`, seated
    //     only in `archived_ch`) -> 404 on both items and 0 items in list (operator credentials
    //     grant zero work-item visibility beyond own unarchived channel membership)
    for deny_role in ["self_agent", "operator"] {
        expect_verdict(&row, deny_role, "×", &mut tested);
        let tok = rig.actors.token(deny_role);
        let (st_one, body_one) = call_json(
            &rig.http,
            Method::GET,
            format!("{}/v1/workspaces/{ws}/work-items/{item_live}", rig.base),
            tok,
            None,
        )
        .await;
        assert_eq!(
            st_one, 403,
            "R59 {deny_role} get_one must be 403: {body_one}"
        );
        let (st_list, body_list) = call_json(
            &rig.http,
            Method::GET,
            format!("{}/v1/workspaces/{ws}/work-items", rig.base),
            tok,
            None,
        )
        .await;
        assert_eq!(
            st_list, 403,
            "R59 {deny_role} list must be 403: {body_list}"
        );
    }
    let ws_op_tok = &rig.actors.ws_member_operator.1;
    let (st_live, body_live) = call_json(
        &rig.http,
        Method::GET,
        format!("{}/v1/workspaces/{ws}/work-items/{item_live}", rig.base),
        ws_op_tok,
        None,
    )
    .await;
    assert_eq!(
        st_live, 404,
        "R59 ws_member_operator outside live_in_ch must be 404: {body_live}"
    );
    let (st_arch, body_arch) = call_json(
        &rig.http,
        Method::GET,
        format!("{}/v1/workspaces/{ws}/work-items/{item_archived}", rig.base),
        ws_op_tok,
        None,
    )
    .await;
    assert_eq!(
        st_arch, 404,
        "R59 ws_member_operator in archived_ch must be 404: {body_arch}"
    );
    let (st_list, body_list) = call_json(
        &rig.http,
        Method::GET,
        format!("{}/v1/workspaces/{ws}/work-items", rig.base),
        ws_op_tok,
        None,
    )
    .await;
    assert_eq!(
        st_list, 200,
        "R59 ws_member_operator list returns own-channel view: {body_list}"
    );
    let ws_op_nums: BTreeSet<i64> = body_list["workItems"]
        .as_array()
        .expect("workItems array")
        .iter()
        .filter_map(|it| it["number"].as_i64())
        .collect();
    assert!(
        ws_op_nums.is_empty(),
        "R59 ws_member_operator must see 0 items outside own unarchived channels, got {ws_op_nums:?}"
    );

    assert_all_seven_roles_measured("R59", &tested);
}

// ===========================================================================
// R60: 사람 본인이 담당할 일감 만들기 (◐ ◐ ◐ × ◐ × ×)
// ===========================================================================

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r60_work_item_create_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R60", "r60_work_item_create_matrix");
    let rig = boot_rig("r60").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();

    let outsider_maker = seed_human(&rig.su, ws, "member", "r60-maker").await;
    let live_in_ch = seed_channel(
        &rig.su,
        ws,
        "private",
        "r60-live-in",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let archived_ch = seed_channel(
        &rig.su,
        ws,
        "private",
        "r60-archived",
        true,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let outside_ch = seed_channel(
        &rig.su,
        ws,
        "private",
        "r60-outside",
        false,
        outsider_maker.id,
    )
    .await;

    for ch in [live_in_ch, archived_ch] {
        join_channel(&rig.su, ws, ch, rig.actors.workspace_admin.0.id, "owner").await;
        join_channel(&rig.su, ws, ch, rig.actors.channel_admin.0.id, "admin").await;
        join_channel(&rig.su, ws, ch, rig.actors.member.0.id, "member").await;
        join_channel(&rig.su, ws, ch, rig.actors.guest.0.id, "member").await;
        join_channel(&rig.su, ws, ch, rig.actors.owner.0.id, "member").await;
        join_channel(&rig.su, ws, ch, rig.actors.self_agent.0, "member").await;
    }
    join_channel(&rig.su, ws, outside_ch, outsider_maker.id, "owner").await;
    // Seat `ws_member_operator` ONLY in `archived_ch` (NOT in `live_in_ch`), and seat
    // `ws_guest_operator` in `live_in_ch` so operator credentials are tested inside `ws`
    // against both channel-visibility/archive checks (404) and guest refusal (403).
    join_channel(
        &rig.su,
        ws,
        archived_ch,
        rig.actors.ws_member_operator.0.id,
        "member",
    )
    .await;
    join_channel(
        &rig.su,
        ws,
        live_in_ch,
        rig.actors.ws_guest_operator.0.id,
        "member",
    )
    .await;

    let url = format!("{}/v1/workspaces/{ws}/work-items", rig.base);

    // Non-guest human roles (◐): live seated -> 201, outside -> 404, archived -> 404.
    for cond_role in ["workspace_admin", "channel_admin", "member", "owner"] {
        expect_verdict(&row, cond_role, "◐", &mut tested);
        let tok = rig.actors.token(cond_role);

        let (st_ok, body_ok) = call_json(
            &rig.http,
            Method::POST,
            url.clone(),
            tok,
            Some(json!({ "title": format!("R60 {cond_role}"), "homeChannelId": live_in_ch })),
        )
        .await;
        assert_eq!(
            st_ok, 201,
            "R60 {cond_role} create in live_in_ch: {body_ok}"
        );

        let (st_out, _) = call_json(
            &rig.http,
            Method::POST,
            url.clone(),
            tok,
            Some(json!({ "title": "R60 outside", "homeChannelId": outside_ch })),
        )
        .await;
        assert_eq!(
            st_out, 404,
            "R60 {cond_role} create outside channel must be 404"
        );

        let (st_arch, _) = call_json(
            &rig.http,
            Method::POST,
            url.clone(),
            tok,
            Some(json!({ "title": "R60 archived", "homeChannelId": archived_ch })),
        )
        .await;
        assert_eq!(
            st_arch, 404,
            "R60 {cond_role} create in archived channel must be 404"
        );
    }

    // guest, self_agent, operator (×):
    //   - guest, self_agent, outside-workspace operator -> 403
    //   - in-workspace guest with operator credentials seated in `live_in_ch` -> 403
    //   - in-workspace regular member with operator credentials outside `live_in_ch` / in `archived_ch` -> 404
    for deny_role in ["guest", "self_agent", "operator"] {
        expect_verdict(&row, deny_role, "×", &mut tested);
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            url.clone(),
            rig.actors.token(deny_role),
            Some(json!({ "title": format!("R60 {deny_role}"), "homeChannelId": live_in_ch })),
        )
        .await;
        assert_eq!(st, 403, "R60 {deny_role} create must be 403: {body}");
    }
    let (st_guest_op, body_guest_op) = call_json(
        &rig.http,
        Method::POST,
        url.clone(),
        &rig.actors.ws_guest_operator.1,
        Some(json!({ "title": "R60 ws_guest_operator", "homeChannelId": live_in_ch })),
    )
    .await;
    assert_eq!(
        st_guest_op, 403,
        "R60 in-workspace guest with operator credentials must be 403: {body_guest_op}"
    );
    let (st_mem_op_out, body_mem_op_out) = call_json(
        &rig.http,
        Method::POST,
        url.clone(),
        &rig.actors.ws_member_operator.1,
        Some(json!({ "title": "R60 ws_member_operator outside", "homeChannelId": live_in_ch })),
    )
    .await;
    assert_eq!(
        st_mem_op_out, 404,
        "R60 ws_member_operator outside live_in_ch must be 404: {body_mem_op_out}"
    );
    let (st_mem_op_arch, body_mem_op_arch) = call_json(
        &rig.http,
        Method::POST,
        url,
        &rig.actors.ws_member_operator.1,
        Some(json!({ "title": "R60 ws_member_operator archived", "homeChannelId": archived_ch })),
    )
    .await;
    assert_eq!(
        st_mem_op_arch, 404,
        "R60 ws_member_operator in archived_ch must be 404: {body_mem_op_arch}"
    );

    assert_all_seven_roles_measured("R60", &tested);
}

// ===========================================================================
// R61: 열린 일감 재배정·완료·취소 (◐ ◐ ◐ × ◐ × ×)
// ===========================================================================

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r61_open_work_item_reassign_and_close_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R61", "r61_open_work_item_reassign_and_close_matrix");
    let rig = boot_rig("r61").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();

    let peer = seed_human(&rig.su, ws, "member", "r61-peer").await;
    let peer_jwt = login(&rig.http, &rig.base, ws, &peer.email).await;
    let outside_maker = seed_human(&rig.su, ws, "member", "r61-out-maker").await;
    let outside_maker_jwt = login(&rig.http, &rig.base, ws, &outside_maker.email).await;
    // Assignee later demoted to guest to verify guest refusal even for an existing assignee.
    let demoted = seed_human(&rig.su, ws, "member", "r61-demoted").await;
    let demoted_jwt = login(&rig.http, &rig.base, ws, &demoted.email).await;

    let home_ch = seed_channel(
        &rig.su,
        ws,
        "private",
        "r61-home",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let outside_ch = seed_channel(
        &rig.su,
        ws,
        "private",
        "r61-outside",
        false,
        outside_maker.id,
    )
    .await;

    join_channel(
        &rig.su,
        ws,
        home_ch,
        rig.actors.workspace_admin.0.id,
        "owner",
    )
    .await;
    join_channel(&rig.su, ws, home_ch, rig.actors.channel_admin.0.id, "admin").await;
    join_channel(&rig.su, ws, home_ch, rig.actors.member.0.id, "member").await;
    join_channel(&rig.su, ws, home_ch, rig.actors.guest.0.id, "member").await;
    join_channel(&rig.su, ws, home_ch, rig.actors.owner.0.id, "member").await;
    join_channel(&rig.su, ws, home_ch, rig.actors.self_agent.0, "member").await;
    join_channel(&rig.su, ws, home_ch, peer.id, "member").await;
    join_channel(&rig.su, ws, home_ch, demoted.id, "member").await;
    join_channel(
        &rig.su,
        ws,
        home_ch,
        rig.actors.ws_member_operator.0.id,
        "member",
    )
    .await;
    join_channel(&rig.su, ws, outside_ch, outside_maker.id, "owner").await;
    join_channel(&rig.su, ws, outside_ch, peer.id, "member").await;

    let outside_item = create_work_item(
        &rig.http,
        &rig.base,
        ws,
        &outside_maker_jwt,
        outside_ch,
        "R61 Outside Item",
    )
    .await;
    let peer_item = create_work_item(
        &rig.http,
        &rig.base,
        ws,
        &peer_jwt,
        home_ch,
        "R61 Peer Open Item (No Handoff)",
    )
    .await;
    let demoted_item = create_work_item(
        &rig.http,
        &rig.base,
        ws,
        &demoted_jwt,
        home_ch,
        "R61 Demoted Assignee Item",
    )
    .await;
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(demoted.id)
    .execute(&rig.su)
    .await
    .expect("demote assignee to guest");

    let close_url = |n: i64| format!("{}/v1/workspaces/{ws}/work-items/{n}/close", rig.base);
    let assignee_url = |n: i64| format!("{}/v1/workspaces/{ws}/work-items/{n}/assignee", rig.base);

    // workspace_admin (◐):
    //   - inside home channel (even when not assignee): reassign, done, cancelled all 200
    //   - outside home channel: 404
    //   - already closed item: 409
    expect_verdict(&row, "workspace_admin", "◐", &mut tested);
    let ws_item_1 = create_work_item(&rig.http, &rig.base, ws, &peer_jwt, home_ch, "R61 ws1").await;
    let ws_item_2 = create_work_item(&rig.http, &rig.base, ws, &peer_jwt, home_ch, "R61 ws2").await;
    let (st, body) = call_json(
        &rig.http,
        Method::PUT,
        assignee_url(ws_item_1),
        rig.actors.token("workspace_admin"),
        Some(json!({ "memberId": rig.actors.member.0.id })),
    )
    .await;
    assert_eq!(st, 200, "R61 ws_admin reassign: {body}");
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        close_url(ws_item_1),
        rig.actors.token("workspace_admin"),
        Some(json!({ "state": "done" })),
    )
    .await;
    assert_eq!(st, 200, "R61 ws_admin close done: {body}");
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        close_url(ws_item_2),
        rig.actors.token("workspace_admin"),
        Some(json!({ "state": "cancelled" })),
    )
    .await;
    assert_eq!(st, 200, "R61 ws_admin close cancelled: {body}");
    // Drop condition: outside home channel -> 404.
    let (st, _) = call_json(
        &rig.http,
        Method::POST,
        close_url(outside_item),
        rig.actors.token("workspace_admin"),
        Some(json!({ "state": "done" })),
    )
    .await;
    assert_eq!(st, 404, "R61 ws_admin outside home channel must be 404");
    // Drop condition: already closed item -> 409.
    let (st, _) = call_json(
        &rig.http,
        Method::PUT,
        assignee_url(ws_item_1),
        rig.actors.token("workspace_admin"),
        Some(json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(st, 409, "R61 ws_admin reassign closed item must be 409");

    // channel_admin, member, owner (each ◐):
    //   - when current non-guest assignee in home channel: reassign, done, cancelled all 200
    //   - when NOT assignee (no pending handoff — explicitly called out for channel_admin in ADR-0229 권1): 403
    //   - when already closed: 409
    for cond_role in ["channel_admin", "member", "owner"] {
        expect_verdict(&row, cond_role, "◐", &mut tested);
        let tok = rig.actors.token(cond_role);

        let own_1 = create_work_item(
            &rig.http,
            &rig.base,
            ws,
            tok,
            home_ch,
            &format!("R61 {cond_role} reassign"),
        )
        .await;
        let own_2 = create_work_item(
            &rig.http,
            &rig.base,
            ws,
            tok,
            home_ch,
            &format!("R61 {cond_role} done"),
        )
        .await;
        let own_3 = create_work_item(
            &rig.http,
            &rig.base,
            ws,
            tok,
            home_ch,
            &format!("R61 {cond_role} cancel"),
        )
        .await;

        let (st, body) = call_json(
            &rig.http,
            Method::PUT,
            assignee_url(own_1),
            tok,
            Some(json!({ "memberId": peer.id })),
        )
        .await;
        assert_eq!(st, 200, "R61 {cond_role} assignee reassign: {body}");

        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            close_url(own_2),
            tok,
            Some(json!({ "state": "done" })),
        )
        .await;
        assert_eq!(st, 200, "R61 {cond_role} assignee done: {body}");

        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            close_url(own_3),
            tok,
            Some(json!({ "state": "cancelled" })),
        )
        .await;
        assert_eq!(st, 200, "R61 {cond_role} assignee cancelled: {body}");

        // Drop condition: not current assignee (no pending handoff) -> 403 on reassign & close.
        let (st_ra, body_ra) = call_json(
            &rig.http,
            Method::PUT,
            assignee_url(peer_item),
            tok,
            Some(json!({ "memberId": rig.actors.member.0.id })),
        )
        .await;
        assert_eq!(
            st_ra, 403,
            "R61 non-assignee {cond_role} reassign without handoff must be 403: {body_ra}"
        );
        let (st_cl, body_cl) = call_json(
            &rig.http,
            Method::POST,
            close_url(peer_item),
            tok,
            Some(json!({ "state": "done" })),
        )
        .await;
        assert_eq!(
            st_cl, 403,
            "R61 non-assignee {cond_role} close must be 403: {body_cl}"
        );

        // Drop condition: closed item -> 409.
        let (st_closed, _) = call_json(
            &rig.http,
            Method::POST,
            close_url(own_2),
            tok,
            Some(json!({ "state": "cancelled" })),
        )
        .await;
        assert_eq!(
            st_closed, 409,
            "R61 {cond_role} close already closed item must be 409"
        );
    }

    // guest (×): both regular guest AND an assignee demoted to guest are 403.
    expect_verdict(&row, "guest", "×", &mut tested);
    for (label, tok, item_num) in [
        ("guest", rig.actors.token("guest"), peer_item),
        ("demoted_assignee_guest", demoted_jwt.as_str(), demoted_item),
    ] {
        let (st_ra, _) = call_json(
            &rig.http,
            Method::PUT,
            assignee_url(item_num),
            tok,
            Some(json!({ "memberId": peer.id })),
        )
        .await;
        assert_eq!(st_ra, 403, "R61 {label} reassign must be 403");
        let (st_cl, _) = call_json(
            &rig.http,
            Method::POST,
            close_url(item_num),
            tok,
            Some(json!({ "state": "done" })),
        )
        .await;
        assert_eq!(st_cl, 403, "R61 {label} close must be 403");
    }

    // self_agent & operator (×):
    //   - self_agent & pure outside-workspace operator -> 403
    //   - in-workspace regular member carrying operator credentials (seated in `home_ch`, NOT
    //     assignee) -> 403 on reassign & close of `peer_item`, 404 on `outside_item`
    for deny_role in ["self_agent", "operator"] {
        expect_verdict(&row, deny_role, "×", &mut tested);
        let tok = rig.actors.token(deny_role);
        let (st_ra, _) = call_json(
            &rig.http,
            Method::PUT,
            assignee_url(peer_item),
            tok,
            Some(json!({ "memberId": peer.id })),
        )
        .await;
        assert_eq!(st_ra, 403, "R61 {deny_role} reassign must be 403");
        let (st_cl, _) = call_json(
            &rig.http,
            Method::POST,
            close_url(peer_item),
            tok,
            Some(json!({ "state": "done" })),
        )
        .await;
        assert_eq!(st_cl, 403, "R61 {deny_role} close must be 403");
    }
    let ws_op_tok = &rig.actors.ws_member_operator.1;
    let (st_ra, body_ra) = call_json(
        &rig.http,
        Method::PUT,
        assignee_url(peer_item),
        ws_op_tok,
        Some(json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(
        st_ra, 403,
        "R61 ws_member_operator non-assignee reassign must be 403: {body_ra}"
    );
    let (st_cl, body_cl) = call_json(
        &rig.http,
        Method::POST,
        close_url(peer_item),
        ws_op_tok,
        Some(json!({ "state": "done" })),
    )
    .await;
    assert_eq!(
        st_cl, 403,
        "R61 ws_member_operator non-assignee close must be 403: {body_cl}"
    );
    let (st_out, body_out) = call_json(
        &rig.http,
        Method::POST,
        close_url(outside_item),
        ws_op_tok,
        Some(json!({ "state": "done" })),
    )
    .await;
    assert_eq!(
        st_out, 404,
        "R61 ws_member_operator outside home channel close must be 404: {body_out}"
    );

    assert_all_seven_roles_measured("R61", &tested);
}

// ===========================================================================
// R71: 담당자 퇴장으로 인계 대기 중인 열린 일감 재배정 (◐ ◐ × × × × ×)
// ===========================================================================

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r71_departure_handoff_reassignment_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R71", "r71_departure_handoff_reassignment_matrix");
    let rig = boot_rig("r71").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();

    let leaver = seed_human(&rig.su, ws, "member", "r71-leaver").await;
    let leaver_jwt = login(&rig.http, &rig.base, ws, &leaver.email).await;
    let peer = seed_human(&rig.su, ws, "member", "r71-peer").await;
    let peer_jwt = login(&rig.http, &rig.base, ws, &peer.email).await;
    let outsider = seed_human(&rig.su, ws, "member", "r71-outsider").await;

    let home_ch = seed_channel(
        &rig.su,
        ws,
        "private",
        "r71-home",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let other_ch = seed_channel(&rig.su, ws, "private", "r71-other", false, outsider.id).await;

    join_channel(
        &rig.su,
        ws,
        home_ch,
        rig.actors.workspace_admin.0.id,
        "owner",
    )
    .await;
    join_channel(&rig.su, ws, home_ch, rig.actors.channel_admin.0.id, "admin").await;
    join_channel(&rig.su, ws, home_ch, rig.actors.member.0.id, "member").await;
    join_channel(&rig.su, ws, home_ch, rig.actors.guest.0.id, "member").await;
    join_channel(&rig.su, ws, home_ch, rig.actors.owner.0.id, "member").await;
    join_channel(&rig.su, ws, home_ch, rig.actors.self_agent.0, "member").await;
    join_channel(&rig.su, ws, home_ch, leaver.id, "member").await;
    join_channel(&rig.su, ws, home_ch, peer.id, "member").await;
    join_channel(
        &rig.su,
        ws,
        home_ch,
        rig.actors.ws_member_operator.0.id,
        "member",
    )
    .await;

    // other_ch has outsider + leaver ONLY (neither workspace_admin nor channel_admin sits in it).
    join_channel(&rig.su, ws, other_ch, outsider.id, "owner").await;
    join_channel(&rig.su, ws, other_ch, leaver.id, "member").await;

    let item_for_ch_admin = create_work_item(
        &rig.http,
        &rig.base,
        ws,
        &leaver_jwt,
        home_ch,
        "R71 Handoff For Channel Admin",
    )
    .await;
    let item_for_ws_admin = create_work_item(
        &rig.http,
        &rig.base,
        ws,
        &leaver_jwt,
        home_ch,
        "R71 Handoff For Workspace Admin",
    )
    .await;
    let item_other_ch = create_work_item(
        &rig.http,
        &rig.base,
        ws,
        &leaver_jwt,
        other_ch,
        "R71 Handoff In Other Channel",
    )
    .await;
    let item_no_handoff = create_work_item(
        &rig.http,
        &rig.base,
        ws,
        &peer_jwt,
        home_ch,
        "R71 Active Non-Handoff Item",
    )
    .await;

    // Trigger real workspace departure -> creates pending handoffs for leaver's open items.
    let (st_leave, body_leave) = call_json(
        &rig.http,
        Method::DELETE,
        format!("{}/v1/workspaces/{ws}/members/me", rig.base),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(st_leave, 200, "R71 leaver departure: {body_leave}");

    let assignee_url = |n: i64| format!("{}/v1/workspaces/{ws}/work-items/{n}/assignee", rig.base);

    // 5 denied roles (member, guest, owner, self_agent, operator): 403 even on pending handoff.
    for deny_role in ["member", "guest", "owner", "self_agent", "operator"] {
        expect_verdict(&row, deny_role, "×", &mut tested);
        let (st, body) = call_json(
            &rig.http,
            Method::PUT,
            assignee_url(item_for_ch_admin),
            rig.actors.token(deny_role),
            Some(json!({ "memberId": peer.id })),
        )
        .await;
        assert_eq!(
            st, 403,
            "R71 {deny_role} reassigning pending handoff must be 403: {body}"
        );
    }
    let (st, body) = call_json(
        &rig.http,
        Method::PUT,
        assignee_url(item_for_ch_admin),
        &rig.actors.ws_member_operator.1,
        Some(json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(
        st, 403,
        "R71 in-workspace member with operator credentials reassigning pending handoff must be 403: {body}"
    );

    // channel_admin (◐):
    //   - drop condition 1 (no pending handoff) -> 403
    //   - drop condition 2 (outside home channel) -> 404
    //   - drop condition 3 (ineligible target: guest, channel outsider, agent) -> 400
    //   - all conditions met (pending handoff in own home channel -> active non-guest human in same channel) -> 200
    expect_verdict(&row, "channel_admin", "◐", &mut tested);
    let ch_tok = rig.actors.token("channel_admin");
    let (st, _) = call_json(
        &rig.http,
        Method::PUT,
        assignee_url(item_no_handoff),
        ch_tok,
        Some(json!({ "memberId": rig.actors.member.0.id })),
    )
    .await;
    assert_eq!(
        st, 403,
        "R71 channel_admin without pending handoff must be 403"
    );
    let (st, _) = call_json(
        &rig.http,
        Method::PUT,
        assignee_url(item_other_ch),
        ch_tok,
        Some(json!({ "memberId": outsider.id })),
    )
    .await;
    assert_eq!(
        st, 404,
        "R71 channel_admin outside home channel must be 404"
    );
    for (bad_label, bad_id) in [
        ("guest", rig.actors.guest.0.id),
        ("outsider", outsider.id),
        ("agent", rig.actors.self_agent.0),
    ] {
        let (st, body) = call_json(
            &rig.http,
            Method::PUT,
            assignee_url(item_for_ch_admin),
            ch_tok,
            Some(json!({ "memberId": bad_id })),
        )
        .await;
        assert_eq!(
            st, 400,
            "R71 channel_admin ineligible target ({bad_label}) must be 400: {body}"
        );
    }
    let (st, body) = call_json(
        &rig.http,
        Method::PUT,
        assignee_url(item_for_ch_admin),
        ch_tok,
        Some(json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(st, 200, "R71 channel_admin valid handoff reassign: {body}");
    assert_eq!(body["workItem"]["assigneeMemberId"], peer.id.to_string());
    assert!(body["workItem"]["pendingHandoff"].is_null());

    // workspace_admin (◐):
    //   - drop condition 1 (outside home channel) -> 404
    //   - drop condition 2 (ineligible target: guest) -> 400
    //   - all conditions met -> 200
    expect_verdict(&row, "workspace_admin", "◐", &mut tested);
    let ws_tok = rig.actors.token("workspace_admin");
    let (st, _) = call_json(
        &rig.http,
        Method::PUT,
        assignee_url(item_other_ch),
        ws_tok,
        Some(json!({ "memberId": outsider.id })),
    )
    .await;
    assert_eq!(st, 404, "R71 ws_admin outside home channel must be 404");
    let (st, body) = call_json(
        &rig.http,
        Method::PUT,
        assignee_url(item_for_ws_admin),
        ws_tok,
        Some(json!({ "memberId": rig.actors.guest.0.id })),
    )
    .await;
    assert_eq!(
        st, 400,
        "R71 ws_admin ineligible target guest must be 400: {body}"
    );
    let (st, body) = call_json(
        &rig.http,
        Method::PUT,
        assignee_url(item_for_ws_admin),
        ws_tok,
        Some(json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(st, 200, "R71 ws_admin valid handoff reassign: {body}");
    assert_eq!(body["workItem"]["assigneeMemberId"], peer.id.to_string());
    assert!(body["workItem"]["pendingHandoff"].is_null());

    assert_all_seven_roles_measured("R71", &tested);
}

// ===========================================================================
// R88: 바깥 연결을 자기 것(개인)으로 만들기 (◐ ◐ ◐ × ◐ × ×)
// ===========================================================================

fn personal_connection_body(handle: &str) -> Value {
    json!({
        "displayName": format!("personal {handle}"),
        "handle": handle,
        "invocationScope": "owner_channels",
    })
}

fn fresh_personal_handle(tag: &str) -> String {
    format!("{tag}{}", &Uuid::new_v4().simple().to_string()[..10])
}

/// The personal external connections a member owns (`agent.personal_external_owner_id`).
async fn personal_connections_owned_by(su: &PgPool, workspace: Uuid, owner: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM agent WHERE workspace_id = $1 AND personal_external_owner_id = $2",
    )
    .bind(workspace)
    .bind(owner)
    .fetch_one(su)
    .await
    .expect("count personal connections")
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r88_personal_external_registration_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R88", "r88_personal_external_registration_matrix");
    let rig = boot_rig("r88").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();
    let _ch = seat_channel_admin_in_workspace(
        &rig.su,
        ws,
        rig.actors.workspace_admin.0.id,
        rig.actors.channel_admin.0.id,
        "r88-ch-admin",
    )
    .await;
    let url = format!("{}/v1/workspaces/{ws}/hosted-agent-connections", rig.base);
    let human_id = |role: &str| -> Uuid {
        match role {
            "workspace_admin" => rig.actors.workspace_admin.0.id,
            "channel_admin" => rig.actors.channel_admin.0.id,
            "member" => rig.actors.member.0.id,
            "guest" => rig.actors.guest.0.id,
            "owner" => rig.actors.owner.0.id,
            other => panic!("no human for {other}"),
        }
    };
    let conditional = ["workspace_admin", "channel_admin", "member", "owner"];

    // Condition 1 dropped — the workspace switch (R87) is off: every ◐ role is refused, nothing written.
    for role in conditional {
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            url.clone(),
            rig.actors.token(role),
            Some(personal_connection_body(&fresh_personal_handle("r88off"))),
        )
        .await;
        assert_eq!(
            st, 403,
            "R88 {role} with the switch off must be 403: {body}"
        );
        assert_eq!(
            body["error"]["code"], "personal_external_connections_disabled",
            "R88 {role} switch-off code: {body}"
        );
        assert_eq!(
            personal_connections_owned_by(&rig.su, ws, human_id(role)).await,
            0
        );
    }

    let (st, body) = call_json(
        &rig.http,
        Method::PATCH,
        format!("{}/v1/workspaces/{ws}/settings", rig.base),
        rig.actors.token("workspace_admin"),
        Some(json!({ "member_personal_hosted_connections": true })),
    )
    .await;
    assert_eq!(st, 200, "R88 turning R87 on: {body}");

    // × roles stay refused with the switch on: a guest, the agent itself, an installation
    // operator outside the workspace, and a guest of the workspace holding operator credentials.
    for (deny_role, token) in [
        ("guest", rig.actors.token("guest").to_string()),
        ("self_agent", rig.actors.token("self_agent").to_string()),
        ("operator", rig.actors.token("operator").to_string()),
        ("guest+operator", rig.actors.ws_guest_operator.1.clone()),
    ] {
        if let Some(role) = ALL_SEVEN_ROLES.iter().find(|role| **role == deny_role) {
            expect_verdict(&row, role, "×", &mut tested);
        }
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            url.clone(),
            &token,
            Some(personal_connection_body(&fresh_personal_handle("r88no"))),
        )
        .await;
        assert_eq!(st, 403, "R88 {deny_role} must be 403: {body}");
    }
    assert_eq!(
        personal_connections_owned_by(&rig.su, ws, human_id("guest")).await,
        0
    );
    assert_eq!(
        personal_connections_owned_by(&rig.su, ws, rig.actors.ws_guest_operator.0.id).await,
        0
    );

    // Condition 2 dropped — registering in someone else's name: the body has no owner field,
    // so naming another member is refused and nothing is written for either of them.
    let mut named = personal_connection_body(&fresh_personal_handle("r88name"));
    named["ownerMemberId"] = json!(rig.actors.owner.0.id.to_string());
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        url.clone(),
        rig.actors.token("workspace_admin"),
        Some(named),
    )
    .await;
    assert!(
        (400..500).contains(&st) && st != 404,
        "R88 an owner field must be refused: {st} {body}"
    );
    assert_eq!(
        personal_connections_owned_by(&rig.su, ws, human_id("owner")).await,
        0
    );
    assert_eq!(
        personal_connections_owned_by(&rig.su, ws, human_id("workspace_admin")).await,
        0
    );

    // Condition 3 — the OAuth arm: this server registers personal connections by static value
    // only, so an OAuth personal registration is refused (narrower than the row allows).
    let mut oauth = personal_connection_body(&fresh_personal_handle("r88oa"));
    oauth["authMode"] = json!("oauth");
    let (st, body) = call_json(
        &rig.http,
        Method::POST,
        url.clone(),
        rig.actors.token("member"),
        Some(oauth),
    )
    .await;
    assert_eq!(
        st, 400,
        "R88 an OAuth personal registration must be refused: {body}"
    );
    assert_eq!(
        personal_connections_owned_by(&rig.su, ws, human_id("member")).await,
        0
    );

    // ◐ roles with every condition held: each registers one connection, owned by the caller.
    for role in conditional {
        expect_verdict(&row, role, "◐", &mut tested);
        let (st, body) = call_json(
            &rig.http,
            Method::POST,
            url.clone(),
            rig.actors.token(role),
            Some(personal_connection_body(&fresh_personal_handle("r88ok"))),
        )
        .await;
        assert_eq!(st, 201, "R88 {role} registers its own: {body}");
        assert_eq!(
            body["connection"]["invocationScope"], "owner_channels",
            "{body}"
        );
        assert_eq!(body["connection"]["classification"], "personal", "{body}");
        let agent: Uuid = body["connection"]["agentMemberId"]
            .as_str()
            .and_then(|id| id.parse().ok())
            .unwrap_or_else(|| panic!("R88 {role} agentMemberId: {body}"));
        let (owner, human_owner): (Option<Uuid>, Option<Uuid>) = sqlx::query_as(
            "SELECT personal_external_owner_id, owner_human_id FROM agent \
              WHERE workspace_id = $1 AND member_id = $2",
        )
        .bind(ws)
        .bind(agent)
        .fetch_one(&rig.su)
        .await
        .expect("read the registered agent");
        assert_eq!(owner, Some(human_id(role)), "R88 {role} is the owner");
        assert_eq!(
            human_owner,
            Some(human_id(role)),
            "R88 {role} owner_human_id"
        );
    }

    assert_all_seven_roles_measured("R88", &tested);
}

// ===========================================================================
// R87: 멤버의 개인 바깥 연결 등록 허용 켜기·끄기 (○ × × × × × ×) — #7092
// ===========================================================================

/// The stored R87 switch (`null` when the key is absent — the first value, off).
async fn r87_switch(su: &PgPool, workspace: Uuid) -> Value {
    sqlx::query_scalar(
        "SELECT COALESCE(settings -> 'member_personal_hosted_connections', 'null'::jsonb) \
           FROM workspace WHERE id = $1",
    )
    .bind(workspace)
    .fetch_one(su)
    .await
    .expect("read the R87 switch")
}

/// Settings audit rows naming the R87 key — all of them, or one actor's.
async fn r87_audit_rows(su: &PgPool, workspace: Uuid, actor: Option<Uuid>) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND ($2::uuid IS NULL OR actor_member_id = $2) \
            AND action = 'workspace_setting.updated' \
            AND detail -> 'keys' @> '[\"member_personal_hosted_connections\"]'::jsonb",
    )
    .bind(workspace)
    .bind(actor)
    .fetch_one(su)
    .await
    .expect("count R87 audit rows")
}

async fn r87_patch(rig: &Rig, token: &str, on: bool) -> (u16, Value) {
    let url = format!(
        "{}/v1/workspaces/{}/settings",
        rig.base, rig.actors.workspace
    );
    let body = json!({ "member_personal_hosted_connections": on });
    call_json(&rig.http, Method::PATCH, url, token, Some(body)).await
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r87_member_registration_switch_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R87", "r87_member_registration_switch_matrix");
    let rig = boot_rig("r87").await;
    let (ws, su) = (rig.actors.workspace, &rig.su);
    let mut tested = BTreeSet::new();
    let admin_id = rig.actors.workspace_admin.0.id;
    let _ch =
        seat_channel_admin_in_workspace(su, ws, admin_id, rig.actors.channel_admin.0.id, "r87-ch")
            .await;
    // Every × cell, plus a member and a guest of this workspace holding operator credentials.
    let mut deny: Vec<(&str, String)> = [
        "channel_admin",
        "member",
        "guest",
        "owner",
        "self_agent",
        "operator",
    ]
    .into_iter()
    .map(|role| (role, rig.actors.token(role).to_string()))
    .collect();
    deny.push(("member+operator", rig.actors.ws_member_operator.1.clone()));
    deny.push(("guest+operator", rig.actors.ws_guest_operator.1.clone()));

    // Off (the first value) → on → off: no × role moves it either way, and nothing is audited.
    for (stored, attempt) in [(Value::Null, true), (json!(true), false)] {
        if !attempt {
            // ○ the workspace owner turns it on: stored literal true, one audit row by that person.
            let (st, body) = r87_patch(&rig, rig.actors.token("workspace_admin"), true).await;
            assert_eq!(st, 200, "R87 workspace owner turns it on: {body}");
            assert_eq!(r87_audit_rows(su, ws, Some(admin_id)).await, 1);
        }
        assert_eq!(r87_switch(su, ws).await, stored);
        for (deny_role, token) in &deny {
            if let Some(role) = ALL_SEVEN_ROLES.iter().find(|role| **role == *deny_role) {
                expect_verdict(&row, role, "×", &mut tested);
            }
            let (st, body) = r87_patch(&rig, token, attempt).await;
            assert_eq!(
                st, 403,
                "R87 {deny_role} setting {attempt} must be 403: {body}"
            );
            assert_eq!(
                r87_switch(su, ws).await,
                stored,
                "R87 {deny_role}: unchanged"
            );
        }
        assert_eq!(r87_audit_rows(su, ws, None).await, i64::from(!attempt));
    }
    expect_verdict(&row, "workspace_admin", "○", &mut tested);

    // ○ a workspace admin (role `admin`, not owner) is the same cell: turns it off, audited.
    let admin = seed_human(su, ws, "admin", "r87-admin").await;
    let admin_jwt = login(&rig.http, &rig.base, ws, &admin.email).await;
    let (st, body) = r87_patch(&rig, &admin_jwt, false).await;
    assert_eq!(st, 200, "R87 workspace admin turns it off: {body}");
    assert_eq!(r87_switch(su, ws).await, json!(false));
    assert_eq!(r87_audit_rows(su, ws, Some(admin.id)).await, 1);
    assert_eq!(r87_audit_rows(su, ws, None).await, 2);

    assert_all_seven_roles_measured("R87", &tested);
}

// ===========================================================================
// #7092: 멤버가 「내가 등록할 수 있는가」 한 값만 읽기 (ADR-0162 증보 14 EN5)
// ===========================================================================

async fn registration_read(rig: &Rig, workspace: Uuid, token: &str) -> (u16, Value) {
    let url = format!(
        "{}/v1/workspaces/{workspace}/members/me/personal-external-registration",
        rig.base
    );
    call_json(&rig.http, Method::GET, url, token, None).await
}

/// A personal connection's agent, member and connection rows as one text, to compare.
async fn connection_rows(su: &PgPool, workspace: Uuid, agent: Uuid) -> String {
    sqlx::query_scalar(
        "SELECT row_to_json(a)::text || row_to_json(m)::text || row_to_json(h)::text \
           FROM agent a JOIN member m ON m.id = a.member_id \
           JOIN hosted_agent_connection h ON h.agent_member_id = a.member_id \
          WHERE a.workspace_id = $1 AND a.member_id = $2",
    )
    .bind(workspace)
    .bind(agent)
    .fetch_one(su)
    .await
    .expect("read the connection rows")
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn personal_registration_read_is_one_boolean_for_non_guests() {
    let _guard = test_lock().await;
    let rig = boot_rig("r87read").await;
    let (ws, su) = (rig.actors.workspace, &rig.su);
    let admin = rig.actors.token("workspace_admin");
    // A guest, the agent's own bearer, a person of another workspace, a guest holding operator
    // credentials: refused, no value.
    let mut refused: Vec<(&str, String)> = ["guest", "self_agent", "operator"]
        .into_iter()
        .map(|role| (role, rig.actors.token(role).to_string()))
        .collect();
    refused.push(("guest+operator", rig.actors.ws_guest_operator.1.clone()));
    let op_ws: Uuid = sqlx::query_scalar("SELECT workspace_id FROM member WHERE id = $1")
        .bind(rig.actors.operator.0.id)
        .fetch_one(su)
        .await
        .expect("the operator's own workspace");

    for open in [false, true] {
        if open {
            assert_eq!(r87_patch(&rig, admin, true).await.0, 200);
        }
        for role in ["workspace_admin", "channel_admin", "member", "owner"] {
            let (st, body) = registration_read(&rig, ws, rig.actors.token(role)).await;
            assert_eq!(
                (st, body),
                (200, json!({ "canRegister": open })),
                "{role} open={open}"
            );
        }
        for (who, token) in &refused {
            let (st, body) = registration_read(&rig, ws, token).await;
            assert_eq!(st, 403, "{who} open={open} must be refused: {body}");
            assert!(body.get("canRegister").is_none(), "{who}: {body}");
        }
        // Positive control for the scope refusal: that person's own workspace answers, and its
        // switch was never turned on.
        let (st, body) = registration_read(&rig, op_ws, rig.actors.token("operator")).await;
        assert_eq!(
            (st, body),
            (200, json!({ "canRegister": false })),
            "own workspace"
        );
    }

    // Turning it off leaves a connection already made as it is (ADR-0162 증보 13 「되돌리기」:
    // no new one; the owner disconnects it or an admin pauses it), and the read says false.
    let member = rig.actors.token("member");
    let url = format!("{}/v1/workspaces/{ws}/hosted-agent-connections", rig.base);
    let keep = personal_connection_body(&fresh_personal_handle("r87keep"));
    let (st, body) = call_json(&rig.http, Method::POST, url.clone(), member, Some(keep)).await;
    assert_eq!(st, 201, "the member registers one while on: {body}");
    let agent: Uuid = body["connection"]["agentMemberId"]
        .as_str()
        .and_then(|id| id.parse().ok())
        .expect("agentMemberId");
    let before = connection_rows(su, ws, agent).await;
    assert_eq!(r87_patch(&rig, admin, false).await.0, 200);
    assert_eq!(
        connection_rows(su, ws, agent).await,
        before,
        "switching off changes no made connection"
    );
    let fresh = personal_connection_body(&fresh_personal_handle("r87new"));
    let (st, body) = call_json(&rig.http, Method::POST, url, member, Some(fresh)).await;
    assert_eq!(st, 403, "no new one while off: {body}");
    assert_eq!(
        body["error"]["code"],
        "personal_external_connections_disabled"
    );
    assert_eq!(
        personal_connections_owned_by(su, ws, rig.actors.member.0.id).await,
        1
    );
    let (st, body) = registration_read(&rig, ws, member).await;
    assert_eq!((st, body), (200, json!({ "canRegister": false })));
}

// ===========================================================================
// R57: 사람이 부른 답에 팀 기억 싣기 (× × × × × ◐ ×) — #7353 서빙 입구의 에이전트별 허용
// ===========================================================================

/// What the worker's memory role (`momo_memory`) gets for `run` from the gated serving entries:
/// (summary candidate rows, the item gate's query, topic rows, the receipt's SQLSTATE if refused).
async fn r57_served(
    su: &PgPool,
    ws: Uuid,
    run: Uuid,
    requester: Uuid,
    digest: Uuid,
) -> (usize, Option<String>, usize, Option<String>) {
    let mut tx = su.begin().await.expect("r57 tx");
    sqlx::query("SET LOCAL ROLE momo_memory")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let candidates: Vec<Option<Uuid>> =
        sqlx::query_scalar("SELECT digest_id FROM mem_serve_candidates($1, NULL, 50, 3000)")
            .bind(run)
            .fetch_all(&mut *tx)
            .await
            .expect("mem_serve_candidates");
    let query: Option<String> = sqlx::query_scalar("SELECT mem_serve_query($1)")
        .bind(run)
        .fetch_one(&mut *tx)
        .await
        .expect("mem_serve_query");
    let topics: Vec<Uuid> = sqlx::query_scalar("SELECT topic_id FROM mem_serve_topics($1, 10)")
        .bind(run)
        .fetch_all(&mut *tx)
        .await
        .expect("mem_serve_topics");
    let recorded =
        sqlx::query_scalar::<_, Uuid>("SELECT mem_record_serving($1, $2, $3, '{}', 0, 1000, 10)")
            .bind(run)
            .bind(requester)
            .bind(vec![digest])
            .fetch_one(&mut *tx)
            .await;
    let refused = recorded.err().map(|e| {
        e.as_database_error()
            .and_then(|d| d.code().map(|c| c.to_string()))
            .unwrap_or_default()
    });
    tx.rollback().await.ok();
    (candidates.len(), query, topics.len(), refused)
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r57_team_memory_serving_follows_the_agent_grant() {
    let _guard = test_lock().await;
    // R57 stays unverified in the ledger (the memory tools and off-server delivery it also
    // covers come in later slices); this test measures its automatic-loading path.
    let row = load_matrix_row("R57");
    let rig = boot_rig("r57").await;
    let su = &rig.su;
    let ws = rig.actors.workspace;
    let (admin, owner, caller, agent) = (
        rig.actors.workspace_admin.0.id,
        rig.actors.owner.0.id,
        rig.actors.member.0.id,
        rig.actors.self_agent.0,
    );
    let mut tested = BTreeSet::new();

    // A room where the member calls the agent, with a summary of its talk.
    let ch = seed_channel(su, ws, "private", "r57-room", false, admin).await;
    join_channel(su, ws, ch, caller, "member").await;
    join_channel(su, ws, ch, agent, "member").await;
    let app = momo_app_pool_with_max(2).await;
    let wp = momo_test_support::momo_worker_pool().await;
    let mut evidence = Vec::new();
    for n in 0..3 {
        let body = format!("r57 배포 근거 {n}");
        let sent = momo_db::with_tenant_tx(&app, ws, move |conn| {
            Box::pin(async move {
                momo_messaging::send_message_in_tx(
                    conn,
                    ws,
                    momo_messaging::NewMessage::text(ch, caller, body),
                )
                .await
            })
        })
        .await
        .expect("r57 evidence message");
        evidence.push(momo_agent::memory::EvidenceRef {
            message_id: sent.message.id,
            seq: sent.message.seq,
            edited_at: None,
        });
    }
    let item_evidence: Vec<Uuid> = evidence[..2].iter().map(|e| e.message_id).collect();
    let read_at = momo_db::with_tenant_tx(&wp, ws, |conn| {
        Box::pin(async move { momo_agent::memory::read_clock(conn).await })
    })
    .await
    .expect("r57 clock");
    let (from, to) = (evidence[0].seq, evidence[2].seq);
    let digest = momo_agent::memory::with_memory_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            momo_agent::memory::apply_digest(
                conn,
                &momo_agent::memory::NewDigest {
                    channel_id: ch,
                    thread_root_id: None,
                    level: "window",
                    from_seq: from,
                    to_seq: to,
                    body: "r57 요약: 배포는 금요일",
                    source_digest_ids: &[],
                    model: "test-model",
                    model_source: "instance_default",
                    evidence: &evidence,
                    read_at,
                },
            )
            .await
        })
    })
    .await
    .expect("r57 digest");
    // A topic holding an item that rests on the same talk, so the topic list has something to show.
    let item = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_item \
         (id, workspace_id, space_kind, channel_id, kind, origin, body, valid_from, recorded_at, \
          content_hash, extractor_version, source_count) \
         VALUES ($1, $2, 'channel', $3, 'decision', 'extracted', 'r57 배포는 금요일로 정했다', \
                 now(), now(), $4, 'items-v1', 2)",
    )
    .bind(item)
    .bind(ws)
    .bind(ch)
    .bind(format!("r57-{}", item.simple()))
    .execute(su)
    .await
    .expect("r57 item");
    for message in &item_evidence {
        sqlx::query(
            "INSERT INTO mem_evidence (workspace_id, item_id, message_id, channel_id) \
             VALUES ($1, $2, $3, $4)",
        )
        .bind(ws)
        .bind(item)
        .bind(message)
        .bind(ch)
        .execute(su)
        .await
        .expect("r57 item evidence");
    }
    let topic = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_topic (id, workspace_id, channel_id, depth, label, label_key, created_by_item_id) \
         VALUES ($1, $2, $3, 0, 'r57 배포 일정', $4, $5)",
    )
    .bind(topic)
    .bind(ws)
    .bind(ch)
    .bind(format!("r57-{}", &topic.simple().to_string()[..8]))
    .bind(item)
    .execute(su)
    .await
    .expect("r57 topic");
    sqlx::query("UPDATE mem_item SET topic_id = $1 WHERE id = $2")
        .bind(topic)
        .bind(item)
        .execute(su)
        .await
        .expect("r57 topic item");
    sqlx::query(
        "INSERT INTO mem_topic_summary \
         (topic_id, workspace_id, channel_id, body, item_ids, item_hash, prompt_version) \
         VALUES ($1, $2, $3, 'r57 배포는 금요일', $4, $5, 'topic-v1')",
    )
    .bind(topic)
    .bind(ws)
    .bind(ch)
    .bind(vec![item])
    .bind(format!("r57-sum-{}", topic.simple()))
    .execute(su)
    .await
    .expect("r57 topic summary");
    let trigger = momo_db::with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            momo_messaging::send_message_in_tx(
                conn,
                ws,
                momo_messaging::NewMessage::text(ch, caller, "@agent 배포 일정 알려줘".to_string()),
            )
            .await
        })
    })
    .await
    .expect("r57 trigger")
    .message
    .id;
    let run: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id) \
         VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(ws)
    .bind(agent)
    .bind(ch)
    .bind(trigger)
    .fetch_one(su)
    .await
    .expect("r57 run");
    let nothing = (0, None, 0, Some("42501".to_string()));

    // self_agent ◐ — condition 1 dropped: no grant row yet (the default for every agent).
    expect_verdict(&row, "self_agent", "◐", &mut tested);
    assert_eq!(
        r57_served(su, ws, run, caller, digest).await,
        nothing,
        "no grant row"
    );
    // Both conditions hold: the admin allows this agent, the owner has not turned it off.
    sqlx::query(
        "INSERT INTO agent_team_memory_grant (workspace_id, agent_member_id, granted_by_member_id, granted_at) \
         VALUES ($1, $2, $3, clock_timestamp())",
    )
    .bind(ws)
    .bind(agent)
    .bind(admin)
    .execute(su)
    .await
    .expect("r57 grant");
    let (rows, query, topics, refused) = r57_served(su, ws, run, caller, digest).await;
    assert_eq!(
        (rows, topics, refused),
        (1, 1, None),
        "granted: the summary rides, the topic is listed and the receipt is written"
    );
    assert!(query.is_some(), "granted: the item gate opens");
    // Condition 1 dropped: the admin revokes.
    sqlx::query(
        "UPDATE agent_team_memory_grant SET revoked_by_member_id = $3, revoked_at = clock_timestamp() \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .bind(admin)
    .execute(su)
    .await
    .expect("r57 revoke");
    assert_eq!(
        r57_served(su, ws, run, caller, digest).await,
        nothing,
        "revoked"
    );
    // Condition 1 dropped the other way: re-granted, then the owner turns it off.
    sqlx::query(
        "UPDATE agent_team_memory_grant SET granted_by_member_id = $3, granted_at = clock_timestamp(), \
                revoked_by_member_id = NULL, revoked_at = NULL \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .bind(admin)
    .execute(su)
    .await
    .expect("r57 re-grant");
    assert_eq!(
        r57_served(su, ws, run, caller, digest).await.0,
        1,
        "re-granted: served again"
    );
    sqlx::query(
        "UPDATE agent_team_memory_grant SET owner_opted_out = true, owner_opted_out_by = $3, \
                owner_opted_out_at = clock_timestamp() \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .bind(owner)
    .execute(su)
    .await
    .expect("r57 owner off");
    assert_eq!(
        r57_served(su, ws, run, caller, digest).await,
        nothing,
        "owner turned it off"
    );
    // Condition 2 dropped with condition 1 holding: the owner resumes, the caller leaves the room.
    sqlx::query(
        "UPDATE agent_team_memory_grant SET owner_opted_out = false, owner_opted_out_by = NULL, \
                owner_opted_out_at = NULL \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .execute(su)
    .await
    .expect("r57 owner resumes");
    assert_eq!(
        r57_served(su, ws, run, caller, digest).await.0,
        1,
        "resumed: served again"
    );
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(ch)
        .bind(caller)
        .execute(su)
        .await
        .expect("r57 caller leaves");
    let (rows, query, topics, _) = r57_served(su, ws, run, caller, digest).await;
    assert_eq!(
        (rows, query, topics),
        (0, None, 0),
        "the caller's scope still bounds a granted agent"
    );

    // × for every person and the operator: requests run as the API role, which cannot run any
    // serving entry (the agent's answer is assembled by the worker alone).
    for (role, person) in [
        ("workspace_admin", admin),
        ("channel_admin", rig.actors.channel_admin.0.id),
        ("member", caller),
        ("guest", rig.actors.guest.0.id),
        ("owner", owner),
        ("operator", rig.actors.operator.0.id),
    ] {
        expect_verdict(&row, role, "×", &mut tested);
        for call in [
            "SELECT count(*) FROM mem_serve_candidates($1, NULL, 50, 3000)",
            "SELECT count(*) FROM mem_serve_topics($1, 10)",
            "SELECT count(*) FROM mem_serve_items($1, 20, 600)",
        ] {
            let mut tx = app.begin().await.expect("r57 app tx");
            sqlx::query("SELECT set_config('app.workspace_id', $1, true), set_config('app.member_id', $2, true)")
                .bind(ws.to_string())
                .bind(person.to_string())
                .execute(&mut *tx)
                .await
                .unwrap();
            let got = sqlx::query_scalar::<_, i64>(call)
                .bind(run)
                .fetch_one(&mut *tx)
                .await;
            let code = got.err().and_then(|e| {
                e.as_database_error()
                    .and_then(|d| d.code().map(|c| c.to_string()))
            });
            assert_eq!(code.as_deref(), Some("42501"), "{role}: {call}");
            tx.rollback().await.ok();
        }
    }
    assert_all_seven_roles_measured("R57", &tested);
}

// ===========================================================================
// R55: 에이전트별 팀 기억 읽기 허용·회수 (○ × × × × × ×) — #7381 목록 읽기 + 허용·회수
// ===========================================================================

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r55_agent_team_memory_grant_list_and_write_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R55", "r55_agent_team_memory_grant_list_and_write_matrix");
    let rig = boot_rig("r55").await;
    let ws = rig.actors.workspace;
    let agent = rig.actors.self_agent.0;
    let mut tested = BTreeSet::new();

    // Seat channel_admin in a channel so their channel-admin role is real.
    let _ch = seat_channel_admin_in_workspace(
        &rig.su,
        ws,
        rig.actors.workspace_admin.0.id,
        rig.actors.channel_admin.0.id,
        "r55-room",
    )
    .await;

    let list_url = format!("{}/v1/workspaces/{ws}/memory/agent-grants", rig.base);
    let grant_url = format!(
        "{}/v1/workspaces/{ws}/agents/{agent}/team-memory-grant",
        rig.base
    );

    // × for all 6 non-workspace-admin roles (plus workspace-member operator and guest operator):
    // list GET, grant PUT, and revoke DELETE are all 403 with 0 grant/audit writes.
    for (role, token) in [
        ("channel_admin", &rig.actors.channel_admin.1),
        ("member", &rig.actors.member.1),
        ("guest", &rig.actors.guest.1),
        ("owner", &rig.actors.owner.1),
        ("self_agent", &rig.actors.self_agent.1),
        ("operator", &rig.actors.operator.1),
    ] {
        expect_verdict(&row, role, "×", &mut tested);
        for (method, url) in [
            (Method::GET, list_url.clone()),
            (Method::PUT, grant_url.clone()),
            (Method::DELETE, grant_url.clone()),
        ] {
            let (st, body) = call_json(&rig.http, method.clone(), url, token, None).await;
            assert_eq!(st, 403, "R55 {role} {method} must be 403: {body}");
            assert!(
                body.get("agents").is_none(),
                "R55 refused {role} must not receive agent rows"
            );
        }
    }
    for (label, token) in [
        ("ws_member_operator", &rig.actors.ws_member_operator.1),
        ("ws_guest_operator", &rig.actors.ws_guest_operator.1),
    ] {
        for (method, url) in [
            (Method::GET, list_url.clone()),
            (Method::PUT, grant_url.clone()),
            (Method::DELETE, grant_url.clone()),
        ] {
            let (st, body) = call_json(&rig.http, method.clone(), url, token, None).await;
            assert_eq!(st, 403, "R55 {label} {method} must be 403: {body}");
        }
    }
    let grant_rows_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM agent_team_memory_grant WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&rig.su)
            .await
            .expect("count grants before");
    assert_eq!(
        grant_rows_before, 0,
        "refused roles must write 0 grant rows"
    );

    // ○ for workspace_admin: list -> grant -> revoke all succeed 200 and reflect exact states.
    expect_verdict(&row, "workspace_admin", "○", &mut tested);
    let (st_list0, body_list0) = call_json(
        &rig.http,
        Method::GET,
        list_url.clone(),
        &rig.actors.workspace_admin.1,
        None,
    )
    .await;
    assert_eq!(st_list0, 200, "R55 admin list before grant: {body_list0}");
    let agents0 = body_list0["agents"].as_array().expect("agents array");
    let before_entry = agents0
        .iter()
        .find(|item| item["agentId"] == agent.to_string())
        .expect("agent present in list");
    assert_eq!(before_entry["grantState"], "not_granted");

    let (st_grant, body_grant) = call_json(
        &rig.http,
        Method::PUT,
        grant_url.clone(),
        &rig.actors.workspace_admin.1,
        None,
    )
    .await;
    assert_eq!(st_grant, 200, "R55 admin grant: {body_grant}");
    assert_eq!(body_grant["changed"], true);
    assert_eq!(body_grant["grant"]["grantState"], "granted");
    assert_eq!(body_grant["grant"]["canReadTeamMemory"], true);

    let (st_revoke, body_revoke) = call_json(
        &rig.http,
        Method::DELETE,
        grant_url,
        &rig.actors.workspace_admin.1,
        None,
    )
    .await;
    assert_eq!(st_revoke, 200, "R55 admin revoke: {body_revoke}");
    assert_eq!(body_revoke["changed"], true);
    assert_eq!(body_revoke["grant"]["grantState"], "revoked");
    assert_eq!(body_revoke["grant"]["canReadTeamMemory"], false);

    assert_all_seven_roles_measured("R55", &tested);
}

// ===========================================================================
// R84: 신호 일감 받기 · 신호와 그 스레드 읽기 · 그 스레드에 보고 (× × × × × ◐ ×) — #7755
// ===========================================================================

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#7755 R84 signal execution matrix)"]
async fn r84_signal_execution_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R84", "r84_signal_execution_matrix");
    let rig = boot_rig("r84").await;
    let ws = rig.actors.workspace;
    let app = momo_app_pool_with_max(8).await;
    let mut tested = BTreeSet::new();

    let operator_emails = vec![
        rig.actors.operator.0.email.to_ascii_lowercase(),
        rig.actors.ws_member_operator.0.email.to_ascii_lowercase(),
        rig.actors.ws_guest_operator.0.email.to_ascii_lowercase(),
    ];
    let base = serve_archive_variant(
        app.clone(),
        Arc::new(StubDriveArchive::new("http://127.0.0.1")),
        operator_emails,
        true,
        true,
    )
    .await;

    let ch_sig = seed_channel(
        &rig.su,
        ws,
        "public",
        "r84-sig",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;
    let ch_other = seed_channel(
        &rig.su,
        ws,
        "public",
        "r84-other",
        false,
        rig.actors.workspace_admin.0.id,
    )
    .await;

    let (assigned_agent, assigned_conn, assigned_bearer) =
        seed_hosted_agent_for_r21(&rig.su, ws, rig.actors.owner.0.id, &[ch_sig, ch_other]).await;
    let (other_agent, _other_conn, other_bearer) =
        seed_hosted_agent_for_r21(&rig.su, ws, rig.actors.owner.0.id, &[ch_sig]).await;

    for ch in [ch_sig, ch_other] {
        join_channel(&rig.su, ws, ch, rig.actors.workspace_admin.0.id, "owner").await;
        join_channel(&rig.su, ws, ch, rig.actors.channel_admin.0.id, "admin").await;
        join_channel(&rig.su, ws, ch, rig.actors.member.0.id, "member").await;
        join_channel(&rig.su, ws, ch, rig.actors.owner.0.id, "member").await;
        join_channel(&rig.su, ws, ch, assigned_agent, "member").await;
    }
    join_channel(&rig.su, ws, ch_sig, other_agent, "member").await;

    // Seed webhook installation assigned to `assigned_agent` + dispatch one signal job.
    let [hook_author, audit_id, plug_id, addr_id, signal_id] = [(); 5].map(|_| Uuid::new_v4());
    let tag = &ws.simple().to_string()[..8];
    sqlx::raw_sql(&format!(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
           VALUES ('{hook_author}', '{ws}', 'agent', 'QA 피드백', 'r84-hook-{tag}'); \
         INSERT INTO membership (workspace_id, channel_id, member_id) \
           VALUES ('{ws}', '{ch_sig}', '{hook_author}'); \
         INSERT INTO audit_log (id, workspace_id, actor_member_id, action) \
           VALUES ('{audit_id}', '{ws}', '{}', 'webhook.issued'); \
         INSERT INTO workspace_plugin_install (id, workspace_id, plugin_id, installed_by, installed_audit_id) \
           VALUES ('{plug_id}', '{ws}', 'external_webhook', '{}', '{audit_id}'); \
         INSERT INTO webhook_installation \
           (id, workspace_id, channel_id, plugin_install_id, author_member_id, mode, label, \
            assigned_agent_id, automation_stage, created_by, created_audit_id) \
           VALUES ('{addr_id}', '{ws}', '{ch_sig}', '{plug_id}', '{hook_author}', 'raw_json', \
                   'R84 QA 주소', '{assigned_agent}', 'open_work', '{}', '{audit_id}');",
        rig.actors.workspace_admin.0.id,
        rig.actors.workspace_admin.0.id,
        rig.actors.workspace_admin.0.id,
    ))
    .execute(&rig.su)
    .await
    .expect("seed r84 webhook installation");

    let (sig_msg_id, sig_run_id) = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            let sent = momo_messaging::send_message_in_tx(
                conn,
                ws,
                momo_messaging::NewMessage {
                    channel_id: ch_sig,
                    author_member_id: hook_author,
                    message_type: momo_messaging::MessageType::Text,
                    body: Some("R84 신호 요약".into()),
                    props: json!({"source": "external_webhook"}),
                    root_id: None,
                    reply_to_id: None,
                    client_msg_id: None,
                    run_id: None,
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;
            let dispatch = momo_server::routes::webhook_ingress::signal_run_in_tx(
                conn,
                momo_webhook::SignalAddress {
                    workspace_id: ws,
                    address_id: addr_id,
                    channel_id: ch_sig,
                },
                momo_server::routes::webhook_ingress::SignalMessageContext {
                    signal_id,
                    message_id: sent.message.id,
                    message_seq: sent.message.seq,
                    author_member_id: hook_author,
                    body: "R84 신호 요약",
                    hlc_ts: sent.message.hlc_ts,
                    group_key: "r84-gk-1",
                    self_reentry: false,
                },
                &momo_webhook::AddressGateState {
                    ingress_status: momo_webhook::IngressStatus::Active,
                    automation_paused: false,
                    assigned_agent_id: Some(assigned_agent),
                    automation_stage: momo_webhook::AutomationStage::OpenWork,
                },
                momo_webhook::RemainingChecks {
                    assignee_person_valid: true,
                    execution_site_confirmed: true,
                    switches_on: true,
                    group_idle: true,
                },
                &momo_server::routes::webhook_ingress::SignalDispatchRuntime {
                    gateway_enabled: false,
                    hosted_delivery_enabled: true,
                    context_max_messages: 20,
                    instance_id: Some("r84-inst".into()),
                },
            )
            .await?;
            let momo_webhook::SignalDispatch::CreateRun { .. } = dispatch else {
                panic!("expected signal dispatch CreateRun, got {dispatch:?}");
            };
            let run_id: Uuid = sqlx::query_scalar(
                "SELECT id FROM agent_run WHERE workspace_id = $1 AND trigger_message_id = $2",
            )
            .bind(ws)
            .bind(sent.message.id)
            .fetch_one(&mut *conn)
            .await?;
            Ok((sent.message.id, run_id))
        })
    })
    .await
    .expect("dispatch r84 signal");

    // × for all 6 non-agent roles (+ ws_member_operator / ws_guest_operator): refused at Agent Port.
    for (role, token) in [
        ("workspace_admin", &rig.actors.workspace_admin.1),
        ("channel_admin", &rig.actors.channel_admin.1),
        ("member", &rig.actors.member.1),
        ("guest", &rig.actors.guest.1),
        ("owner", &rig.actors.owner.1),
        ("operator", &rig.actors.operator.1),
    ] {
        expect_verdict(&row, role, "×", &mut tested);
        let (st, _) = call_agent_port(&rig.http, &base, token, "oort_jobs_claim", json!({})).await;
        assert!(
            matches!(st, 401 | 403),
            "R84 {role} must be refused at Agent Port, got {st}"
        );
    }
    for (label, token) in [
        ("ws_member_operator", &rig.actors.ws_member_operator.1),
        ("ws_guest_operator", &rig.actors.ws_guest_operator.1),
    ] {
        let (st, _) = call_agent_port(&rig.http, &base, token, "oort_jobs_claim", json!({})).await;
        assert!(
            matches!(st, 401 | 403),
            "R84 {label} must be refused at Agent Port, got {st}"
        );
    }

    // ◐ for self_agent:
    expect_verdict(&row, "self_agent", "◐", &mut tested);

    // Negative condition 1: non-assigned agent receives 0 jobs.
    let (st_other, body_other) = call_agent_port(
        &rig.http,
        &base,
        &other_bearer,
        "oort_jobs_claim",
        json!({}),
    )
    .await;
    assert_eq!(st_other, 200, "{body_other}");
    assert!(
        body_other["result"]["structuredContent"]["jobs"]
            .as_array()
            .expect("jobs")
            .is_empty(),
        "non-assigned agent must claim 0 signal jobs"
    );

    // Positive control: assigned active agent claims signal job, reads signal thread, posts in thread.
    let (st_claim, body_claim) = call_agent_port(
        &rig.http,
        &base,
        &assigned_bearer,
        "oort_jobs_claim",
        json!({}),
    )
    .await;
    assert_eq!(st_claim, 200, "{body_claim}");
    let jobs = body_claim["result"]["structuredContent"]["jobs"]
        .as_array()
        .expect("jobs");
    assert_eq!(jobs.len(), 1, "assigned agent claims the signal job");
    assert_eq!(jobs[0]["work"]["wakeReason"], json!("signal"));
    let lease_handle = jobs[0]["leaseHandle"]
        .as_str()
        .expect("leaseHandle")
        .to_string();

    // Non-assigned agent presenting the stolen handle is refused.
    let (_, stolen_read) = call_agent_port(
        &rig.http,
        &base,
        &other_bearer,
        "oort_conversation_read",
        json!({"channelId": ch_sig, "leaseHandle": lease_handle}),
    )
    .await;
    assert!(
        stolen_read.get("error").is_some(),
        "non-assigned agent using signal handle must be refused: {stolen_read}"
    );

    // Assigned agent reads the signal thread.
    let (st_read, body_read) = call_agent_port(
        &rig.http,
        &base,
        &assigned_bearer,
        "oort_conversation_read",
        json!({"channelId": ch_sig, "leaseHandle": lease_handle}),
    )
    .await;
    assert_eq!(st_read, 200, "{body_read}");
    let read_ids: BTreeSet<String> = body_read["result"]["structuredContent"]["messages"]
        .as_array()
        .expect("messages")
        .iter()
        .filter_map(|m| m["id"].as_str().map(str::to_string))
        .collect();
    assert!(
        read_ids.contains(&sig_msg_id.to_string()),
        "assigned agent reads its signal message: {read_ids:?}"
    );

    // Assigned agent posts in the signal thread (allowed), while top-level / other channel are refused.
    let (st_post, body_post) = call_agent_port(
        &rig.http,
        &base,
        &assigned_bearer,
        "oort_message_post",
        json!({
            "channelId": ch_sig,
            "clientMsgId": Uuid::new_v4(),
            "body": "신호 확인 보고",
            "rootId": sig_msg_id,
            "leaseHandle": lease_handle,
        }),
    )
    .await;
    assert_eq!(st_post, 200, "{body_post}");
    assert!(body_post.get("error").is_none(), "{body_post}");

    let (_, top_post) = call_agent_port(
        &rig.http,
        &base,
        &assigned_bearer,
        "oort_message_post",
        json!({
            "channelId": ch_sig,
            "clientMsgId": Uuid::new_v4(),
            "body": "맨 위 줄 시도",
            "leaseHandle": lease_handle,
        }),
    )
    .await;
    assert!(
        top_post.get("error").is_some(),
        "top-level post with signal lease must be refused: {top_post}"
    );

    // Negative condition 2: expired lease handle is refused on both read and write.
    let expired_rows = sqlx::query(
        "UPDATE outbox \
            SET lease_acquired_at = now() - interval '2 minutes', \
                lease_expires_at = now() - interval '1 minute' \
          WHERE workspace_id = $1 AND kind = 'agent_job' AND lower(payload->>'run_id') = lower($2)",
    )
    .bind(ws)
    .bind(sig_run_id.to_string())
    .execute(&rig.su)
    .await
    .expect("expire signal lease")
    .rows_affected();
    assert_eq!(expired_rows, 1, "signal agent_job row must exist to expire");
    let (_, expired_read) = call_agent_port(
        &rig.http,
        &base,
        &assigned_bearer,
        "oort_conversation_read",
        json!({"channelId": ch_sig, "leaseHandle": lease_handle}),
    )
    .await;
    assert!(
        expired_read.get("error").is_some(),
        "expired signal lease must be refused on read: {expired_read}"
    );
    let (_, expired_post) = call_agent_port(
        &rig.http,
        &base,
        &assigned_bearer,
        "oort_message_post",
        json!({
            "channelId": ch_sig,
            "clientMsgId": Uuid::new_v4(),
            "body": "만료 뒤 보고",
            "rootId": sig_msg_id,
            "leaseHandle": lease_handle,
        }),
    )
    .await;
    assert!(
        expired_post.get("error").is_some(),
        "expired signal lease must be refused on post: {expired_post}"
    );

    // Restore lease expiry, then drop approval / archive channel -> refused.
    let restored_rows = sqlx::query(
        "UPDATE outbox SET lease_expires_at = now() + interval '5 minutes' \
          WHERE workspace_id = $1 AND kind = 'agent_job' AND lower(payload->>'run_id') = lower($2)",
    )
    .bind(ws)
    .bind(sig_run_id.to_string())
    .execute(&rig.su)
    .await
    .expect("restore lease")
    .rows_affected();
    assert_eq!(
        restored_rows, 1,
        "signal agent_job row must exist to restore"
    );

    // Negative condition 3: channel removed from hosted connection's approved channels -> refused.
    sqlx::query(
        "UPDATE hosted_agent_connection SET approved_channel_ids = ARRAY[$2]::uuid[] \
          WHERE workspace_id = $1 AND id = $3",
    )
    .bind(ws)
    .bind(ch_other)
    .bind(assigned_conn)
    .execute(&rig.su)
    .await
    .expect("narrow approved channels");
    let (_, unapproved_read) = call_agent_port(
        &rig.http,
        &base,
        &assigned_bearer,
        "oort_conversation_read",
        json!({"channelId": ch_sig, "leaseHandle": lease_handle}),
    )
    .await;
    assert!(
        unapproved_read.get("error").is_some(),
        "unapproved channel must be refused: {unapproved_read}"
    );
    sqlx::query(
        "UPDATE hosted_agent_connection SET approved_channel_ids = ARRAY[$2, $3]::uuid[] \
          WHERE workspace_id = $1 AND id = $4",
    )
    .bind(ws)
    .bind(ch_sig)
    .bind(ch_other)
    .bind(assigned_conn)
    .execute(&rig.su)
    .await
    .expect("restore approved channels");

    // Negative condition 4: archived channel -> refused.
    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(ch_sig)
        .execute(&rig.su)
        .await
        .expect("archive channel");
    let (_, archived_read) = call_agent_port(
        &rig.http,
        &base,
        &assigned_bearer,
        "oort_conversation_read",
        json!({"channelId": ch_sig, "leaseHandle": lease_handle}),
    )
    .await;
    assert!(
        archived_read.get("error").is_some(),
        "archived channel must be refused on read: {archived_read}"
    );
    let (_, archived_post) = call_agent_port(
        &rig.http,
        &base,
        &assigned_bearer,
        "oort_message_post",
        json!({
            "channelId": ch_sig,
            "clientMsgId": Uuid::new_v4(),
            "body": "보관 뒤 보고",
            "rootId": sig_msg_id,
            "leaseHandle": lease_handle,
        }),
    )
    .await;
    assert!(
        archived_post.get("error").is_some(),
        "archived channel must be refused on post: {archived_post}"
    );

    assert_all_seven_roles_measured("R84", &tested);
}

// ---------------------------------------------------------------------------
// R16 — Co-managing owner transfer to team & revert promoted team agent (#7787)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (DATABASE_URL)"]
async fn r16_co_owner_transfer_and_revert_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R16", "r16_co_owner_transfer_and_revert_matrix");
    let rig = boot_rig("r16").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();

    // Seed two promoted team agents co-managed by `owner` (one for transfer, one for revert)
    // and one team-created agent co-managed by `owner` (no promotion history -> revert refused).
    let make_promoted_team = |su: PgPool, ws: Uuid, owner_id: Uuid, admin_id: Uuid, tag: &str| {
        let tag = tag.to_string();
        async move {
            let agent = Uuid::new_v4();
            let handle = format!("r16-{tag}-{}", &agent.simple().to_string()[..6]);
            sqlx::query(
                "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
                 VALUES ($1, $2, 'agent', 'active', $3, $3)",
            )
            .bind(agent)
            .bind(ws)
            .bind(&handle)
            .execute(&su)
            .await
            .expect("seed promoted agent member");
            sqlx::query(
                "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                                    co_managing_owner_id, classification, classification_status, \
                                    classification_source, registered_by_member_id, classified_at) \
                 VALUES ($1, $2, 'gpt-4o-mini', 'https://api.example.invalid/v1', $3, $3, \
                         'team', 'classified', 'promoted_from_personal', $3, now())",
            )
            .bind(agent)
            .bind(ws)
            .bind(owner_id)
            .execute(&su)
            .await
            .expect("seed promoted team agent");

            let prop_id: Uuid = sqlx::query_scalar(
                "INSERT INTO agent_promotion_proposal \
                   (workspace_id, agent_member_id, owner_member_id, proposed_by_member_id, proposed_role) \
                 VALUES ($1, $2, $3, $3, 'owner') RETURNING id",
            )
            .bind(ws)
            .bind(agent)
            .bind(owner_id)
            .fetch_one(&su)
            .await
            .expect("seed promotion proposal");
            sqlx::query(
                "INSERT INTO agent_promotion_decision \
                   (workspace_id, proposal_id, decision_role, decided_by_member_id, decision) \
                 VALUES ($1, $2, 'owner', $3, 'approve'), ($1, $2, 'workspace_admin', $4, 'approve')",
            )
            .bind(ws)
            .bind(prop_id)
            .bind(owner_id)
            .bind(admin_id)
            .execute(&su)
            .await
            .expect("seed promotion decisions");
            sqlx::query(
                "UPDATE agent_promotion_proposal \
                    SET status = 'promoted', settled_at = now(), \
                        personal_subscription_state = 'none', \
                        personal_key_state = 'none', \
                        personal_app_state = 'none' \
                  WHERE workspace_id = $1 AND id = $2",
            )
            .bind(ws)
            .bind(prop_id)
            .execute(&su)
            .await
            .expect("settle promotion proposal");
            agent
        }
    };

    let transfer_agent = make_promoted_team(
        rig.su.clone(),
        ws,
        rig.actors.owner.0.id,
        rig.actors.workspace_admin.0.id,
        "tr",
    )
    .await;
    let revert_agent = make_promoted_team(
        rig.su.clone(),
        ws,
        rig.actors.owner.0.id,
        rig.actors.workspace_admin.0.id,
        "rv",
    )
    .await;

    // Team-registered agent with `owner` as co_managing_owner_id (no promotion history).
    let team_created_agent = Uuid::new_v4();
    let tc_handle = format!("r16-tc-{}", &team_created_agent.simple().to_string()[..6]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent', 'active', $3, $3)",
    )
    .bind(team_created_agent)
    .bind(ws)
    .bind(&tc_handle)
    .execute(&rig.su)
    .await
    .expect("seed team-created member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            co_managing_owner_id, classification, classification_status, \
                            classification_source, registered_by_member_id, classified_at) \
         VALUES ($1, $2, 'gpt-4o-mini', 'https://api.example.invalid/v1', $3, $4, \
                 'team', 'classified', 'team_registration', $3, now())",
    )
    .bind(team_created_agent)
    .bind(ws)
    .bind(rig.actors.workspace_admin.0.id)
    .bind(rig.actors.owner.0.id)
    .execute(&rig.su)
    .await
    .expect("seed team-created agent");

    // 1. All six denied roles (`×`) are refused on BOTH transfer-to-team and revert-to-personal.
    for role in [
        "workspace_admin",
        "channel_admin",
        "member",
        "guest",
        "self_agent",
        "operator",
    ] {
        expect_verdict(&row, role, "×", &mut tested);
        let tok = rig.actors.token(role);
        for path in [
            format!(
                "{}/v1/workspaces/{ws}/agents/{transfer_agent}/transfer-to-team",
                rig.base
            ),
            format!(
                "{}/v1/workspaces/{ws}/agents/{revert_agent}/revert-to-personal",
                rig.base
            ),
        ] {
            let resp = rig
                .http
                .post(&path)
                .bearer_auth(tok)
                .json(&json!({}))
                .send()
                .await
                .expect("send denied role request");
            assert_eq!(
                resp.status().as_u16(),
                403,
                "R16 role {role} must be refused (403) at {path}"
            );
        }
    }
    // In-workspace member holding installation-operator credentials is also refused (403).
    for path in [
        format!(
            "{}/v1/workspaces/{ws}/agents/{transfer_agent}/transfer-to-team",
            rig.base
        ),
        format!(
            "{}/v1/workspaces/{ws}/agents/{revert_agent}/revert-to-personal",
            rig.base
        ),
    ] {
        let resp = rig
            .http
            .post(&path)
            .bearer_auth(&rig.actors.ws_member_operator.1)
            .json(&json!({}))
            .send()
            .await
            .expect("send in-ws operator request");
        assert_eq!(
            resp.status().as_u16(),
            403,
            "R16 in-workspace operator must be refused (403) at {path}"
        );
    }

    // 2. `owner` (`◐`): condition drops refused, all conditions satisfied -> 200.
    expect_verdict(&row, "owner", "◐", &mut tested);
    let owner_tok = rig.actors.token("owner");

    // Condition drop A: team-created agent without promotion history cannot revert (409).
    let resp = rig
        .http
        .post(format!(
            "{}/v1/workspaces/{ws}/agents/{team_created_agent}/revert-to-personal",
            rig.base
        ))
        .bearer_auth(owner_tok)
        .json(&json!({}))
        .send()
        .await
        .expect("revert team-created");
    assert_eq!(resp.status().as_u16(), 409);

    // Condition drop B: suspended / guest owner cannot transfer or revert (403).
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(rig.actors.owner.0.id)
    .execute(&rig.su)
    .await
    .expect("demote owner to guest");
    let resp = rig
        .http
        .post(format!(
            "{}/v1/workspaces/{ws}/agents/{transfer_agent}/transfer-to-team",
            rig.base
        ))
        .bearer_auth(owner_tok)
        .json(&json!({}))
        .send()
        .await
        .expect("guest owner transfer");
    assert_eq!(resp.status().as_u16(), 403);
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(rig.actors.owner.0.id)
    .execute(&rig.su)
    .await
    .expect("restore owner role");

    // Positive 1: active co-managing owner transfers `transfer_agent` -> 200.
    let resp = rig
        .http
        .post(format!(
            "{}/v1/workspaces/{ws}/agents/{transfer_agent}/transfer-to-team",
            rig.base
        ))
        .bearer_auth(owner_tok)
        .json(&json!({}))
        .send()
        .await
        .expect("owner transfer");
    assert_eq!(resp.status().as_u16(), 200);

    // Condition drop C: former owner after transfer is refused on BOTH re-transfer & revert (403).
    for suffix in ["transfer-to-team", "revert-to-personal"] {
        let resp = rig
            .http
            .post(format!(
                "{}/v1/workspaces/{ws}/agents/{transfer_agent}/{suffix}",
                rig.base
            ))
            .bearer_auth(owner_tok)
            .json(&json!({}))
            .send()
            .await
            .expect("former owner retry");
        assert_eq!(
            resp.status().as_u16(),
            403,
            "former owner after transfer must be refused on {suffix}"
        );
    }

    // Positive 2: active co-managing owner reverts promoted `revert_agent` -> 200.
    let resp = rig
        .http
        .post(format!(
            "{}/v1/workspaces/{ws}/agents/{revert_agent}/revert-to-personal",
            rig.base
        ))
        .bearer_auth(owner_tok)
        .json(&json!({}))
        .send()
        .await
        .expect("owner revert");
    assert_eq!(resp.status().as_u16(), 200);

    assert_all_seven_roles_measured("R16", &tested);
}

/// #7794 (ADR-0228 D3/D4 발1 · ADR-0229 R36) — workspace team provider keys:
/// register (with required billingOrg), list, toggle 3 usage flags, reorder fallback, and revoke.
/// Strictly `workspace_admin = ○`; all other 6 roles (including installation `operator` alone) = `×`.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (DATABASE_URL)"]
async fn r36_workspace_team_keys_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R36", "r36_workspace_team_keys_matrix");
    let rig = boot_rig("r36").await;
    let ws = rig.actors.workspace;
    let mut tested = BTreeSet::new();

    // Seat `channel_admin` as a real channel admin in `ws` before measuring `channel_admin = ×`.
    let _ch = seat_channel_admin_in_workspace(
        &rig.su,
        ws,
        rig.actors.workspace_admin.0.id,
        rig.actors.channel_admin.0.id,
        "r36-ch-admin",
    )
    .await;

    let base_url = format!("{}/v1/workspaces/{ws}/team-keys", rig.base);
    let create_body = json!({
        "slotKind": "primary",
        "provider": "openai",
        "baseUrl": "https://api.openai.com/v1",
        "billingOrg": "org-r36",
        "apiKey": "oort-r36-matrix-sample-0001",
    });

    // 1. Positive allow (`workspace_admin = ○`): register, list, toggle usage flags, revoke.
    expect_verdict(&row, "workspace_admin", "○", &mut tested);
    // R36 condition: missing/blank billingOrg is refused (400).
    let (st_missing_org, _) = call_json(
        &rig.http,
        Method::POST,
        base_url.clone(),
        rig.actors.token("workspace_admin"),
        Some(json!({
            "slotKind": "primary",
            "provider": "openai",
            "baseUrl": "https://api.openai.com/v1",
            "billingOrg": "   ",
            "apiKey": "oort-r36-matrix-sample-0001",
        })),
    )
    .await;
    assert_eq!(st_missing_org, 400, "blank billingOrg must be refused");

    let (st_create, created) = call_json(
        &rig.http,
        Method::POST,
        base_url.clone(),
        rig.actors.token("workspace_admin"),
        Some(create_body.clone()),
    )
    .await;
    assert_eq!(st_create, 201, "workspace_admin create: {created}");
    let key_id = created["id"].as_str().expect("created key id").to_string();
    assert_eq!(created["usageFlags"]["teamAgentReply"], json!(true));
    assert_eq!(created["usageFlags"]["automatedWork"], json!(true));
    assert_eq!(created["usageFlags"]["voiceTranscription"], json!(true));

    let (st_list, listed) = call_json(
        &rig.http,
        Method::GET,
        base_url.clone(),
        rig.actors.token("workspace_admin"),
        None,
    )
    .await;
    assert_eq!(st_list, 200, "workspace_admin list: {listed}");
    assert_eq!(listed["keys"].as_array().map(Vec::len), Some(1));

    let key_url = format!("{base_url}/{key_id}");
    let revoke_url = format!("{key_url}/revoke");

    let (st_patch, patched) = call_json(
        &rig.http,
        Method::PATCH,
        key_url.clone(),
        rig.actors.token("workspace_admin"),
        Some(json!({
            "usageFlags": { "teamAgentReply": false },
        })),
    )
    .await;
    assert_eq!(st_patch, 200, "workspace_admin patch: {patched}");
    assert_eq!(patched["usageFlags"]["teamAgentReply"], json!(false));
    assert_eq!(patched["usageFlags"]["automatedWork"], json!(true));
    assert_eq!(patched["usageFlags"]["voiceTranscription"], json!(true));

    // 2. All 6 non-workspace-admin roles (including installation `operator` alone): 403 on every op.
    for deny_role in [
        "channel_admin",
        "member",
        "guest",
        "owner",
        "self_agent",
        "operator",
    ] {
        expect_verdict(&row, deny_role, "×", &mut tested);
        let tok = rig.actors.token(deny_role);

        let (st_g, _) = call_json(&rig.http, Method::GET, base_url.clone(), tok, None).await;
        assert_eq!(st_g, 403, "{deny_role} GET must be 403");

        let (st_c, _) = call_json(
            &rig.http,
            Method::POST,
            base_url.clone(),
            tok,
            Some(json!({
                "slotKind": "fallback",
                "position": 1,
                "provider": "openai",
                "baseUrl": "https://api.openai.com/v1",
                "billingOrg": "org-denied",
                "apiKey": "oort-r36-denied-sample-0002",
            })),
        )
        .await;
        assert_eq!(st_c, 403, "{deny_role} POST must be 403");

        let (st_p, _) = call_json(
            &rig.http,
            Method::PATCH,
            key_url.clone(),
            tok,
            Some(json!({ "usageFlags": { "automatedWork": false } })),
        )
        .await;
        assert_eq!(st_p, 403, "{deny_role} PATCH must be 403");

        let (st_r, _) = call_json(&rig.http, Method::POST, revoke_url.clone(), tok, None).await;
        assert_eq!(st_r, 403, "{deny_role} revoke must be 403");
    }

    // Verify 0 mutations from the 6 refused roles, then workspace_admin revokes cleanly.
    let (st_rev, revoked) = call_json(
        &rig.http,
        Method::POST,
        revoke_url,
        rig.actors.token("workspace_admin"),
        None,
    )
    .await;
    assert_eq!(st_rev, 200, "workspace_admin revoke: {revoked}");
    assert_eq!(revoked["status"], json!("revoked"));

    assert_all_seven_roles_measured("R36", &tested);
}

// ===========================================================================
// R125: 글이나 멤버 신고하기 (◐ ◐ ◐ ◐ ◐ × ×) — #8175, ADR-0241 D1
// ===========================================================================

/// Asks first and then reports, with one token.
async fn r125_ask_and_report(rig: &Rig, token: &str, target: &Value) -> [(u16, Value); 2] {
    let url = format!(
        "{}/v1/workspaces/{}/moderation/reports",
        rig.base, rig.actors.workspace
    );
    let ask = Some(json!({ "target": target }));
    let report = Some(json!({ "target": target, "reason": "spam" }));
    [
        call_json(&rig.http, Method::POST, format!("{url}/check"), token, ask).await,
        call_json(&rig.http, Method::POST, url, token, report).await,
    ]
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r125_reporting_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R125", "r125_reporting_matrix");
    let rig = boot_rig("r125").await;
    let (ws, su, actors) = (rig.actors.workspace, &rig.su, &rig.actors);
    let mut tested = BTreeSet::new();
    let people = [
        ("workspace_admin", actors.workspace_admin.0.id),
        ("channel_admin", actors.channel_admin.0.id),
        ("member", actors.member.0.id),
        ("guest", actors.guest.0.id),
        ("owner", actors.owner.0.id),
    ];

    // Somebody who writes in a room everyone sits in and in one that nobody else does, and somebody the guest shares no
    // channel with.
    let author = seed_human(su, ws, "member", "r125-author").await.id;
    let stranger = seed_human(su, ws, "member", "r125-stranger").await.id;
    let room = seed_channel(su, ws, "private", "r125-room", false, author).await;
    let closed = seed_channel(su, ws, "private", "r125-closed", false, author).await;
    join_channel(su, ws, closed, author, "member").await;
    let seated = people.iter().map(|(_, id)| *id);
    for id in seated.chain([author, actors.self_agent.0]) {
        join_channel(su, ws, room, id, "member").await;
    }
    let say = |channel, by| seed_timed_message(su, ws, channel, by, "words", Utc::now(), None);
    let said = say(room, author).await;
    let unreadable = say(closed, author).await;
    let deleted = say(room, author).await;
    sqlx::query(
        "UPDATE message SET state = 'deleted', deleted_at = now(), body = NULL WHERE id = $1",
    )
    .bind(deleted)
    .execute(su)
    .await
    .expect("delete a message");
    let message = |id: Uuid| json!({ "kind": "message", "id": id });
    let member = |id: Uuid| json!({ "kind": "member", "id": id });

    // ◐ the five people: with every condition met it goes through, and with one of them dropped it does not.
    let missing = r125_ask_and_report(&rig, actors.token("member"), &message(Uuid::new_v4())).await;
    assert_eq!((missing[0].0, &missing[0]), (404, &missing[1]));
    for (role, id) in people {
        expect_verdict(&row, role, "◐", &mut tested);
        let token = actors.token(role);
        for target in [message(said), member(author)] {
            let [asked, sent] = r125_ask_and_report(&rig, token, &target).await;
            assert_eq!(asked, (200, json!({ "nameHidden": false })), "R125 {role}");
            assert_eq!(
                (sent.0, &sent.1["sent"]),
                (200, &json!(true)),
                "R125 {role} {target}: {}",
                sent.1
            );
        }
        for target in [
            message(unreadable),
            message(deleted),
            message(Uuid::new_v4()),
            member(Uuid::new_v4()),
        ] {
            let refused = r125_ask_and_report(&rig, token, &target).await;
            assert_eq!(refused, missing, "R125 {role} {target}");
        }
        for target in [message(say(room, id).await), member(id)] {
            for (status, body) in r125_ask_and_report(&rig, token, &target).await {
                let code = &body["error"]["code"];
                assert_eq!(
                    (status, code),
                    (422, &json!("report_target_is_yours")),
                    "R125 {role} reports their own: {body}"
                );
            }
        }
        // The roster of a guest is the people of their channels.
        let of_the_roster = r125_ask_and_report(&rig, token, &member(stranger)).await;
        if role == "guest" {
            assert_eq!(of_the_roster, missing, "R125 {role}");
        } else {
            assert_eq!(of_the_roster[1].0, 200, "R125 {role}: {of_the_roster:?}");
        }
        let lines: i64 =
            sqlx::query_scalar("SELECT count(*) FROM moderation_reporter WHERE reporter_id = $1")
                .bind(id)
                .fetch_one(su)
                .await
                .expect("count the lines of a reporter");
        let accepted = if role == "guest" { 2 } else { 3 };
        assert_eq!(lines, accepted, "R125 {role}: a refusal leaves no line");
    }

    // × an agent of the workspace, and an installation operator from outside it.
    let mut deny = vec![];
    for role in ["self_agent", "operator"] {
        expect_verdict(&row, role, "×", &mut tested);
        deny.push((role, actors.token(role), 403));
    }
    // A member who also runs the installation reads no more than a member: they are not in the room.
    deny.push(("member+operator", &actors.ws_member_operator.1, 404));
    for (role, token, refusal) in deny {
        for (status, body) in r125_ask_and_report(&rig, token, &message(said)).await {
            assert_eq!(status, refusal, "R125 {role}: {body}");
        }
    }
    let (lines, refused): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE target_id <> ALL ($2)) FROM moderation_reporter WHERE workspace_id = $1",
    )
    .bind(ws)
    .bind(vec![said, author, stranger])
    .fetch_one(su)
    .await
    .expect("count the lines of the workspace");
    assert_eq!(
        (lines, refused),
        (14, 0),
        "R125 every line is an accepted report"
    );

    assert_all_seven_roles_measured("R125", &tested);
}

// ===========================================================================
// R126 · R127: 처리함 보고 그대로 두기 · 신고된 글 지우기와 이모티콘 되살리기 (◐ × × × × × ×) — #8175, ADR-0241 D3 · D7
// ===========================================================================

/// A room everybody of the rig sits in, somebody who writes in it, and another administrator.
struct Desk {
    room: Uuid,
    author: Uuid,
    other_admin: Uuid,
}

impl Desk {
    async fn new(rig: &Rig) -> Desk {
        let (su, ws, actors) = (&rig.su, rig.actors.workspace, &rig.actors);
        let author = seed_human(su, ws, "member", "desk-author").await.id;
        let other_admin = seed_human(su, ws, "admin", "desk-admin").await.id;
        let room = seed_channel(su, ws, "private", "desk-room", false, author).await;
        for id in [
            author,
            other_admin,
            actors.workspace_admin.0.id,
            actors.channel_admin.0.id,
            actors.member.0.id,
            actors.guest.0.id,
            actors.owner.0.id,
            actors.self_agent.0,
        ] {
            join_channel(su, ws, room, id, "member").await;
        }
        Desk {
            room,
            author,
            other_admin,
        }
    }

    /// A line by `by`, reported by the actor `reporter`, and the case about it.
    async fn reported(&self, rig: &Rig, by: Uuid, reporter: &str) -> (Uuid, Uuid) {
        let (su, ws) = (&rig.su, rig.actors.workspace);
        let line = seed_timed_message(su, ws, self.room, by, "words", Utc::now(), None).await;
        let target = json!({ "kind": "message", "id": line });
        let [_, sent] = r125_ask_and_report(rig, rig.actors.token(reporter), &target).await;
        assert_eq!(sent.1["sent"], json!(true), "{}", sent.1);
        (line, case_about(su, line).await)
    }
}

async fn case_about(su: &PgPool, target: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT id FROM moderation_case WHERE target_id = $1")
        .bind(target)
        .fetch_one(su)
        .await
        .expect("the case")
}

async fn desk_press(rig: &Rig, token: &str, case: Uuid, action: &str) -> (u16, Value) {
    let url = format!(
        "{}/v1/workspaces/{}/moderation/cases/{case}/actions",
        rig.base, rig.actors.workspace
    );
    let body = json!({ "action": action, "seen": "open" });
    call_json(&rig.http, Method::POST, url, token, Some(body)).await
}

/// The list, and the case itself.
async fn desk_read(rig: &Rig, token: &str, case: Uuid) -> [(u16, Value); 2] {
    let url = format!(
        "{}/v1/workspaces/{}/moderation/cases",
        rig.base, rig.actors.workspace
    );
    [
        call_json(&rig.http, Method::GET, url.clone(), token, None).await,
        call_json(&rig.http, Method::GET, format!("{url}/{case}"), token, None).await,
    ]
}

/// Everybody the two rows refuse, and what a case is to them.
fn refused_at_the_desk<'a>(
    rig: &'a Rig,
    row: &MatrixRow,
    tested: &mut BTreeSet<&'static str>,
) -> Vec<(&'static str, &'a str, u16)> {
    let mut refused = Vec::new();
    for (role, status) in [
        ("channel_admin", 404),
        ("member", 404),
        ("guest", 404),
        ("owner", 404),
        ("self_agent", 403),
        ("operator", 403),
    ] {
        expect_verdict(row, role, "×", tested);
        refused.push((role, rig.actors.token(role), status));
    }
    let both = rig.actors.ws_member_operator.1.as_str();
    refused.push(("member+operator", both, 404));
    refused
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r126_reports_desk_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R126", "r126_reports_desk_matrix");
    let rig = boot_rig("r126").await;
    let desk = Desk::new(&rig).await;
    let mut tested = BTreeSet::new();
    let admin = rig.actors.token("workspace_admin");
    let (_, case) = desk.reported(&rig, desk.author, "member").await;
    let about_me = rig.actors.workspace_admin.0.id;
    let (_, hidden) = desk.reported(&rig, about_me, "member").await;
    let nowhere = Uuid::new_v4();

    for (role, token, status) in refused_at_the_desk(&rig, &row, &mut tested) {
        let [list, one] = desk_read(&rig, token, case).await;
        assert_eq!((list.0, one.0), (403, status), "R126 {role}: {}", one.1);
        assert_eq!(one, desk_read(&rig, token, nowhere).await[1], "R126 {role}");
        let pressed = desk_press(&rig, token, case, "keep").await;
        assert_eq!(pressed.0, status, "R126 {role}: {}", pressed.1);
        let missing = desk_press(&rig, token, nowhere, "keep").await;
        assert_eq!(pressed, missing, "R126 {role}");
    }
    let left: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action LIKE 'moderation.%') \
              + (SELECT count(*) FROM moderation_action WHERE workspace_id = $1)",
    )
    .bind(rig.actors.workspace)
    .fetch_one(&rig.su)
    .await
    .expect("count");
    assert_eq!(left, 0, "R126 a refusal opens and does nothing");

    // ◐ whoever runs the workspace reads and keeps what has nothing to do with them, and does not find the rest.
    expect_verdict(&row, "workspace_admin", "◐", &mut tested);
    let missing = desk_read(&rig, admin, nowhere).await[1].clone();
    assert_eq!(missing.0, 404);
    let [list, one] = desk_read(&rig, admin, hidden).await;
    assert_eq!(one, missing, "R126 the reported administrator");
    assert_eq!(desk_press(&rig, admin, hidden, "keep").await, missing);
    assert_eq!((list.0, &list.1["openCount"]), (200, &json!(1)));
    assert_eq!(list.1["cases"][0]["id"], json!(case), "{}", list.1);
    let [_, one] = desk_read(&rig, admin, case).await;
    assert_eq!((one.0, &one.1["id"]), (200, &json!(case)), "{}", one.1);
    let kept = desk_press(&rig, admin, case, "keep").await;
    assert_eq!(kept, (200, json!({ "outcome": "kept" })));

    assert_all_seven_roles_measured("R126", &tested);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r127_reported_message_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R127", "r127_reported_message_matrix");
    let rig = boot_rig("r127").await;
    let (su, ws) = (&rig.su, rig.actors.workspace);
    let desk = Desk::new(&rig).await;
    let mut tested = BTreeSet::new();
    let admin = rig.actors.token("workspace_admin");

    let mut faces = Vec::new();
    for (name, reason) in [("r127_other", "other"), ("r127_face", "face")] {
        let id = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "INSERT INTO expression (workspace_id, id, name, display_name, tags, origin, created_by, version) \
               VALUES ('{ws}', '{id}', '{name}', 'a face', '[]', '{{\"kind\":\"upload\"}}', '{}', 1); \
             INSERT INTO expression_image (workspace_id, expression_id, variant, mime, bytes, sha256, width, height, frame_count, duration_ms) \
               SELECT '{ws}', '{id}', v, 'image/png', b, encode(sha256(b), 'hex'), 8, 8, 1, 0 \
                 FROM (VALUES ('small', 'one'::bytea), ('large', 'two'::bytea), ('thumb', 'three'::bytea)) AS p(v, b);",
            desk.author
        ))
        .execute(su)
        .await
        .expect("a face");
        let url = format!("{}/v1/workspaces/{ws}/expressions/{id}/report", rig.base);
        let body = Some(json!({ "reason": reason }));
        let sent = call_json(
            &rig.http,
            Method::POST,
            url,
            rig.actors.token("member"),
            body,
        )
        .await;
        assert_eq!(sent.0, 200, "{}", sent.1);
        faces.push((id, case_about(su, id).await));
    }
    let (line, case) = desk.reported(&rig, desk.author, "member").await;
    let about_me = rig.actors.workspace_admin.0.id;
    let (mine, hidden) = desk.reported(&rig, about_me, "member").await;
    let (by_me, own) = desk.reported(&rig, desk.author, "workspace_admin").await;
    let standing = async || {
        let state: String = sqlx::query_scalar(
            "SELECT concat_ws(' ', (SELECT string_agg(state::text, ',') FROM message WHERE id = ANY ($1)), \
                                   (SELECT string_agg(status::text, ',') FROM expression WHERE id = ANY ($2)))",
        )
        .bind(vec![line, mine, by_me])
        .bind(vec![faces[0].0, faces[1].0])
        .fetch_one(su)
        .await
        .expect("what stands");
        state
    };
    let before = standing().await;

    let buttons = [(case, "delete_message"), (faces[0].1, "restore_expression")];
    for (role, token, status) in refused_at_the_desk(&rig, &row, &mut tested) {
        for (case, action) in buttons {
            let pressed = desk_press(&rig, token, case, action).await;
            assert_eq!(pressed.0, status, "R127 {role} {action}: {}", pressed.1);
            let missing = desk_press(&rig, token, Uuid::new_v4(), action).await;
            assert_eq!(pressed, missing, "R127 {role} {action}");
        }
    }

    // ◐ one condition dropped at a time: it is about them, they reported it and are not alone, it was a face.
    expect_verdict(&row, "workspace_admin", "◐", &mut tested);
    for (case, action, status) in [
        (hidden, "delete_message", 404),
        (own, "delete_message", 403),
        (faces[1].1, "restore_expression", 422),
    ] {
        let refused = desk_press(&rig, admin, case, action).await;
        assert_eq!(refused.0, status, "R127 {action}: {}", refused.1);
    }
    assert_eq!(standing().await, before, "R127 a refusal changes nothing");
    for (case, action) in buttons {
        let done = desk_press(&rig, admin, case, action).await;
        assert_eq!(done.0, 200, "R127 {action}: {}", done.1);
        let again = desk_press(&rig, admin, case, action).await;
        assert_eq!(again.0, 409, "R127 it is not open any more: {}", again.1);
    }
    let (gone, back): (bool, bool) = sqlx::query_as(
        "SELECT (SELECT state = 'deleted' AND body IS NULL FROM message WHERE id = $1), \
                (SELECT status = 'active' FROM expression WHERE id = $2)",
    )
    .bind(line)
    .bind(faces[0].0)
    .fetch_one(su)
    .await
    .expect("what stands");
    assert!(
        gone && back,
        "R127 the message is gone and the face is back"
    );
    // Alone with their own report, and nobody above them in it.
    sqlx::query("UPDATE workspace_membership SET role = 'member' WHERE workspace_id = $1 AND member_id = $2")
        .bind(ws)
        .bind(desk.other_admin)
        .execute(su)
        .await
        .expect("lower the other administrator");
    let done = desk_press(&rig, admin, own, "delete_message").await;
    assert_eq!(done.0, 200, "R127 alone with it: {}", done.1);

    assert_all_seven_roles_measured("R127", &tested);
}

// ===========================================================================
// R128: 사람 차단하기 · 풀기 · 내 차단 목록 보기 (◐ ◐ ◐ ◐ ◐ × ×) — #8175, ADR-0241 D6
// ===========================================================================

/// The three requests about one's own list, with one token: put somebody on it, read it, take them off it.
async fn r128_block_read_unblock(rig: &Rig, token: &str, target: Uuid) -> [(u16, Value); 3] {
    let list = format!(
        "{}/v1/workspaces/{}/members/me/blocks",
        rig.base, rig.actors.workspace
    );
    let one = format!("{list}/{target}");
    [
        call_json(&rig.http, Method::PUT, one.clone(), token, None).await,
        call_json(&rig.http, Method::GET, list, token, None).await,
        call_json(&rig.http, Method::DELETE, one, token, None).await,
    ]
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#6645 permission matrix)"]
async fn r128_blocking_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R128", "r128_blocking_matrix");
    let rig = boot_rig("r128").await;
    let (ws, su, actors) = (rig.actors.workspace, &rig.su, &rig.actors);
    let mut tested = BTreeSet::new();
    let people = [
        ("workspace_admin", actors.workspace_admin.0.id),
        ("channel_admin", actors.channel_admin.0.id),
        ("member", actors.member.0.id),
        ("guest", actors.guest.0.id),
        ("owner", actors.owner.0.id),
    ];

    // Somebody everyone shares a room with, somebody the guest does not, and somebody who left.
    let other = seed_human(su, ws, "member", "r128-other").await.id;
    let stranger = seed_human(su, ws, "member", "r128-stranger").await.id;
    let left = seed_human(su, ws, "member", "r128-left").await.id;
    let room = seed_channel(su, ws, "private", "r128-room", false, other).await;
    let seated = people.iter().map(|(_, id)| *id);
    for id in seated.chain([other, left, actors.self_agent.0]) {
        join_channel(su, ws, room, id, "member").await;
    }
    with_tenant_tx(su, ws, move |conn| {
        Box::pin(async move {
            momo_settings::terminate_workspace_membership_in_tx(conn, ws, left).await
        })
    })
    .await
    .expect("somebody leaves");

    // ◐ the five people: with every condition met it goes through, and with one of them dropped it does not.
    let mut missing = None;
    for (role, id) in people {
        expect_verdict(&row, role, "◐", &mut tested);
        let token = actors.token(role);
        let [put, list, gone] = r128_block_read_unblock(&rig, token, other).await;
        assert_eq!(
            (put.0, &put.1["memberId"]),
            (200, &json!(other)),
            "R128 {role}: {}",
            put.1
        );
        // Everybody before them blocked the same person and took it back, and nobody sees another's list.
        assert_eq!(list, (200, json!({ "blocks": [put.1] })), "R128 {role}");
        assert_eq!(gone.0, 204, "R128 {role}: {}", gone.1);

        let mut nobody = vec![Uuid::new_v4(), left];
        if role == "guest" {
            // The roster of a guest is the people of their channels.
            nobody.push(stranger);
        }
        for target in nobody {
            let refused = r128_block_read_unblock(&rig, token, target).await[0].clone();
            assert_eq!(refused.0, 404, "R128 {role}: {}", refused.1);
            assert_eq!(
                &refused,
                missing.get_or_insert(refused.clone()),
                "R128 {role}"
            );
        }
        for (target, code) in [
            (id, "block_target_is_you"),
            (actors.self_agent.0, "block_target_is_agent"),
        ] {
            let refused = r128_block_read_unblock(&rig, token, target).await[0].clone();
            assert_eq!(
                (refused.0, &refused.1["error"]["code"]),
                (422, &json!(code)),
                "R128 {role}: {}",
                refused.1
            );
        }
    }

    // A person's own developer connection is not the app.
    let member = actors.member.0.id;
    let mut deny = vec![(
        "developer connection",
        issue_dev_token(su, ws, member, &momo_auth::DEV_SCOPES, None).await,
    )];
    // × an agent of the workspace, and an installation operator from outside it.
    for role in ["self_agent", "operator"] {
        expect_verdict(&row, role, "×", &mut tested);
        deny.push((role, actors.token(role).to_string()));
    }
    let admin = actors.token("workspace_admin");
    let kept = r128_block_read_unblock(&rig, admin, other).await[0].0;
    assert_eq!(kept, 200);
    for (who, token) in &deny {
        for (status, body) in r128_block_read_unblock(&rig, token, other).await {
            assert_eq!(status, 403, "R128 {who}: {body}");
        }
    }
    let lines: i64 =
        sqlx::query_scalar("SELECT count(*) FROM member_block WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(su)
            .await
            .expect("count the lines");
    assert_eq!(
        lines, 0,
        "R128 a refusal leaves no line, and what was taken back is gone"
    );

    assert_all_seven_roles_measured("R128", &tested);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL 18 (#8120)"]
async fn r130_agent_memory_default_matrix() {
    let _guard = test_lock().await;
    let row = load_matrix_row("R130");
    let rig = boot_rig("r130").await;
    let ws = rig.actors.workspace;
    let admin = &rig.actors.workspace_admin;
    let _ch = seat_channel_admin_in_workspace(
        &rig.su,
        ws,
        admin.0.id,
        rig.actors.channel_admin.0.id,
        "r130-room",
    )
    .await;
    let dev = issue_dev_token(&rig.su, ws, admin.0.id, &momo_auth::DEV_SCOPES, None).await;
    let url = format!("{}/v1/workspaces/{ws}/memory/agent-default", rig.base);
    let mut tested = BTreeSet::new();
    for (role, token) in [
        ("channel_admin", &rig.actors.channel_admin.1),
        ("member", &rig.actors.member.1),
        ("guest", &rig.actors.guest.1),
        ("owner", &rig.actors.owner.1),
        ("self_agent", &rig.actors.self_agent.1),
        ("operator", &rig.actors.operator.1),
        ("developer", &dev),
        ("operator_member", &rig.actors.ws_member_operator.1),
        ("workspace_admin", &admin.1),
    ] {
        let allowed = role == "workspace_admin";
        if !matches!(role, "developer" | "operator_member") {
            expect_verdict(&row, role, if allowed { "○" } else { "×" }, &mut tested);
        }
        let expected = if allowed { 200 } else { 403 };
        let (status, body) = call_json(
            &rig.http,
            Method::POST,
            format!("{url}/ask/later"),
            token,
            None,
        )
        .await;
        assert_eq!(status, expected, "{role}: {body}");
        let (status, body) = call_json(
            &rig.http,
            Method::PUT,
            url.clone(),
            token,
            Some(json!({"choice":"one_by_one","expectedSeq":0})),
        )
        .await;
        assert_eq!(status, expected, "{role}: {body}");
        let counts:(i64,i64)=sqlx::query_as("SELECT
            (SELECT count(*) FROM workspace_agent_memory_default WHERE workspace_id=$1),
            (SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action='memory.agent_default.changed')")
            .bind(ws).fetch_one(&rig.su).await.unwrap();
        assert_eq!(counts, if allowed { (1, 1) } else { (0, 0) });
    }
    assert_all_seven_roles_measured("R130", &tested);
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn r136_word_filter_matrix() {
    let _guard = test_lock().await;
    let row = load_verified_row("R136", "r136_word_filter_matrix");
    let rig = boot_rig("words").await;
    let ws = rig.actors.workspace;
    let admin = &rig.actors.workspace_admin;
    seat_channel_admin_in_workspace(
        &rig.su,
        ws,
        admin.0.id,
        rig.actors.channel_admin.0.id,
        "words-room",
    )
    .await;
    let dev = issue_dev_token(&rig.su, ws, admin.0.id, &momo_auth::DEV_SCOPES, None).await;
    let url = format!("{}/v1/workspaces/{ws}/settings", rig.base);
    let mut tested = BTreeSet::new();
    // 공간 관리자가 먼저 정해서, 나머지가 읽을 것이 있어요.
    for (role, token) in [
        ("workspace_admin", &admin.1),
        ("channel_admin", &rig.actors.channel_admin.1),
        ("member", &rig.actors.member.1),
        ("guest", &rig.actors.guest.1),
        ("owner", &rig.actors.owner.1),
        ("self_agent", &rig.actors.self_agent.1),
        ("operator", &rig.actors.operator.1),
        ("developer", &dev),
        ("operator_member", &rig.actors.ws_member_operator.1),
    ] {
        let allowed = role == "workspace_admin";
        if !matches!(role, "developer" | "operator_member") {
            expect_verdict(&row, role, if allowed { "○" } else { "×" }, &mut tested);
        }
        let words = json!({"message_word_filter": [if allowed { "숨길낱말" } else { "다른낱말" }]});
        let (status, body) =
            call_json(&rig.http, Method::PATCH, url.clone(), token, Some(words)).await;
        assert_eq!(status, if allowed { 200 } else { 403 }, "{role}: {body}");
        assert_eq!(
            body.to_string().contains("숨길낱말"),
            allowed,
            "{role}: {body}"
        );
        // 개발자 연결은 공간 관리자의 것이라 읽기는 그 사람의 몫이고, 나머지 답에는 낱말이 없어요.
        let (status, body) = call_json(&rig.http, Method::GET, url.clone(), token, None).await;
        let reads = allowed || role == "developer";
        let shown = body.to_string().contains("숨길낱말");
        assert!(!shown || (status == 200 && reads), "{role}: {body}");
        assert!(shown || !allowed, "{role}: {body}");
        let kept: serde_json::Value = sqlx::query_scalar(
            "SELECT settings -> 'message_word_filter' FROM workspace WHERE id = $1",
        )
        .bind(ws)
        .fetch_one(&rig.su)
        .await
        .unwrap();
        assert_eq!(kept, json!(["숨길낱말"]), "{role}");
    }
    assert_all_seven_roles_measured("R134", &tested);
}

#[tokio::test]
#[ignore = "격리한 PostgreSQL에서 확인해요."]
async fn r132_r133_ai_consent_matrix() {
    let _guard = test_lock().await;
    let own = load_verified_row("R132", "r132_r133_ai_consent_matrix");
    let schedule = load_verified_row("R133", "r132_r133_ai_consent_matrix");
    let rig = boot_rig("consent").await;
    let ws = rig.actors.workspace;
    let admin = &rig.actors.workspace_admin;
    seat_channel_admin_in_workspace(
        &rig.su,
        ws,
        admin.0.id,
        rig.actors.channel_admin.0.id,
        "consent-room",
    )
    .await;
    let dev = issue_dev_token(&rig.su, ws, admin.0.id, &momo_auth::DEV_SCOPES, None).await;
    let base = format!("{}/v1/workspaces/{ws}", rig.base);
    let url = format!("{base}/members/me/ai-consents");
    let mut readers = BTreeSet::new();
    let mut admins = BTreeSet::new();
    for (role, token) in [
        ("workspace_admin", &admin.1),
        ("channel_admin", &rig.actors.channel_admin.1),
        ("member", &rig.actors.member.1),
        ("guest", &rig.actors.guest.1),
        ("owner", &rig.actors.owner.1),
        ("self_agent", &rig.actors.self_agent.1),
        ("operator", &rig.actors.operator.1),
        ("developer", &dev),
    ] {
        let person = !matches!(role, "self_agent" | "operator" | "developer");
        let manager = role == "workspace_admin";
        if role != "developer" {
            expect_verdict(&own, role, if person { "◐" } else { "×" }, &mut readers);
            expect_verdict(
                &schedule,
                role,
                if manager { "○" } else { "×" },
                &mut admins,
            );
        }
        let (status, _) = call_json(
            &rig.http,
            Method::PUT,
            format!("{base}/ai-consents/schedule"),
            token,
            Some(json!({"onAt": (Utc::now() + Duration::days(7)).to_rfc3339()})),
        )
        .await;
        assert_eq!(status, if manager { 200 } else { 403 }, "{role}");
        let (status, read) = call_json(&rig.http, Method::GET, url.clone(), token, None).await;
        assert_eq!(status, if person { 200 } else { 403 }, "{role} {read}");
        assert_eq!(read.get("answeredCount").is_some(), manager);
        let choice =
            json!({"key":"company:openai","noticeVersion":1,"allowed":true,"expectedAt":null});
        let (status, body) = call_json(
            &rig.http,
            Method::PUT,
            url.clone(),
            token,
            Some(json!({"locale":"ko","surface":"settings","choices":[choice]})),
        )
        .await;
        assert_eq!(status, if person { 200 } else { 403 }, "{role} {body}");
    }
    assert_all_seven_roles_measured("R132", &readers);
    assert_all_seven_roles_measured("R133", &admins);
}
