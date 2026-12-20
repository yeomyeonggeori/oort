//! #6667 (ADR-0174 증보 2026-11-30 S1 ~ S4 · 증보 A S9 2) — isolated PostgreSQL 18
//! conformance suite for `GET | PUT | DELETE /v1/workspaces/{ws}/members/me/appearance`.
//!
//! | test | Acceptance | goes red if |
//! |---|---|---|
//! | `acc1_non_human_dev_token_and_signed_host_are_refused_while_human_session_succeeds` | #1 | any of agent bearer / developer token / signed work host is allowed on GET/PUT/DELETE, or human app session fails |
//! | `acc2_other_members_admins_operators_and_foreign_workspace_cannot_read_or_write` | #2 | admin/operator/other member reads target doc, `/members/{id}/appearance` exists, or FORCE RLS fails on foreign workspace / wrong requester / empty GUC `''` |
//! | `acc3_forbidden_doc_shapes_and_over_16kb_return_400_while_exact_16kb_succeeds` | #3 | any of 5 forbidden inputs succeeds, writes a row, or exact 16,384-byte doc fails, or DB CHECK fails to reject 16,385 bytes |
//! | `acc4_two_stop_gradients_and_button_radius_boundaries_round_trip_and_reject_invalid` | #4 | right/down gradients on wallpaper/mine.bg/primary button or radius 0/24 fail round-trip, or angle/3rd-stop/-1/25 succeed |
//! | `acc5_stale_base_rev_and_concurrent_same_base_rev_writes_preserve_both_fields` | #5 (mutation pin) | `AND rev = $4` or `ON CONFLICT DO NOTHING` is removed (stale/concurrent PUT overwrites instead of 409) |
//! | `acc6_acc8_delete_returns_empty_member_delete_cascades_and_untouched_workspace_has_zero_rows` | #6 · #8 | GET auto-creates a row, DELETE leaves row behind, or `DELETE FROM member` leaves orphan `member_appearance` row |
//! | `acc7_canary_never_appears_in_audit_outbox_logs_usage_or_admin_responses` | #7 | any appearance canary leaks to `audit_log`, `outbox`, `tracing`, `usage/summary`, `roster`, `members`, `workspaces`, or `settings` |
//! | `acc9_rls_force_zero_new_bypassrls_and_zero_privileges_for_relay_notifier_worker_admin` | #9 | RLS/FORCE missing, new BYPASSRLS role added, or relay/worker/notifier/platform_admin/helper_read/memory holds any privilege on `member_appearance` |
//!
//! `#[ignore]` — needs an isolated PostgreSQL 18 + pgvector superuser `DATABASE_URL` with the
//! `member_appearance` migration and `infra/rust/sql/bootstrap_roles.sql` applied:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:<port>/momo_test \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!   --test member_appearance_pg -- --ignored --test-threads=1 --nocapture
//! ```

mod common;

use std::sync::{Arc, Mutex};

use base64::Engine as _;
use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_auth::dev_token::{issue_dev_card_in_tx, DevTool, NewDevCard, DEV_SCOPES, FIXED_POLICY};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::MAX_APPEARANCE_DOC_BYTES;
use momo_server::config::SettingsConfig;
use momo_server::routes::member_appearance::CODE_REV_CONFLICT;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use reqwest::Method;
use serde_json::{json, Value};
use tracing_subscriber::fmt::MakeWriter;
use uuid::Uuid;

struct Human {
    id: Uuid,
    email: String,
}

struct Fixture {
    workspace: Uuid,
    owner: Human,
    admin: Human,
    member: Human,
    operator: Human,
    agent: Uuid,
}

#[derive(Clone, Default)]
struct SharedLogBuffer(Arc<Mutex<Vec<u8>>>);

struct BufferWriter(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for BufferWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("log lock").extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for SharedLogBuffer {
    type Writer = BufferWriter;

    fn make_writer(&'a self) -> Self::Writer {
        BufferWriter(self.0.clone())
    }
}

impl SharedLogBuffer {
    fn contents(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().expect("log lock")).into_owned()
    }
}

async fn seed_workspace(su: &PgPool, hint: &str) -> Uuid {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    workspace
}

async fn seed_human_with_role(su: &PgPool, workspace: Uuid, prefix: &str, role: &str) -> Human {
    let id = Uuid::new_v4();
    let short = &id.simple().to_string()[..8];
    let handle = format!("{prefix}-{short}");
    let email = format!("{prefix}-{id}@appearance.test");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(&handle)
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
    .expect("seed human auth");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace membership");
    Human { id, email }
}

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    // Workspace-scoped agent satisfies `agent_owner_only_shape` (invocation_scope default = 'workspace').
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
    .expect("seed agent membership");
    agent
}

async fn seed_fixture(su: &PgPool, hint: &str) -> Fixture {
    let workspace = seed_workspace(su, hint).await;
    let owner = seed_human_with_role(su, workspace, "own", "owner").await;
    let admin = seed_human_with_role(su, workspace, "adm", "admin").await;
    let member = seed_human_with_role(su, workspace, "mem", "member").await;
    // Listed instance operator (`PLATFORM_ADMIN_EMAILS`) requires an active admin role as well.
    let operator = seed_human_with_role(su, workspace, "ops", "admin").await;
    let agent = seed_agent(su, workspace, owner.id).await;
    Fixture {
        workspace,
        owner,
        admin,
        member,
        operator,
        agent,
    }
}

async fn start_server_with_operator(pool: PgPool, operator_email: &str) -> String {
    let settings = SettingsConfig {
        platform_admin_emails: vec![operator_email.to_ascii_lowercase()],
        ..SettingsConfig::default()
    };
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(settings);
    serve_state(state).await
}

async fn seed_agent_bearer(su: &PgPool, workspace: Uuid, agent: Uuid) -> String {
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let token = format!("momo_agent_v1.{workspace}.{secret}");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write', 'messages:read']::text[], 'appearance-pg')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

async fn issue_dev_token(app: &PgPool, workspace: Uuid, owner_id: Uuid) -> String {
    let card = NewDevCard {
        label: "appearance-pg-dev".to_string(),
        tool: DevTool::Cli,
        scopes: DEV_SCOPES.iter().map(|s| s.to_string()).collect(),
        channel_ids: None,
        expires_in_days: 30,
    };
    with_tenant_tx(app, workspace, move |conn| {
        Box::pin(async move {
            issue_dev_card_in_tx(conn, workspace, owner_id, &card, FIXED_POLICY)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("dev card tx")
    .expect("owner issues dev card")
    .secret
}

struct SignedHostCred {
    id: Uuid,
    seed: [u8; 32],
}

async fn register_work_host(
    http: &reqwest::Client,
    base: &str,
    owner_token: &str,
    workspace: Uuid,
) -> SignedHostCred {
    let mut seed = [0u8; 32];
    seed[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    seed[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    let public = ed25519_dalek::SigningKey::from_bytes(&seed)
        .verifying_key()
        .to_bytes();
    let response = http
        .post(format!("{base}/v1/workspaces/{workspace}/work-hosts"))
        .bearer_auth(owner_token)
        .json(&json!({
            "scope": "workspace",
            "type": "workd",
            "displayName": "appearance-pg-host",
            "publicKey": base64::engine::general_purpose::STANDARD.encode(public),
            "capabilities": { "terminal_attach": false },
        }))
        .send()
        .await
        .expect("register work host");
    assert_eq!(response.status(), 201, "work host registered");
    let body: Value = response.json().await.expect("work host body");
    let id = Uuid::parse_str(body["workHost"]["id"].as_str().expect("workHost.id")).unwrap();
    SignedHostCred { id, seed }
}

async fn signed_host_request(
    http: &reqwest::Client,
    base: &str,
    method: Method,
    path: &str,
    workspace: Uuid,
    host: &SignedHostCred,
    body_bytes: &[u8],
) -> reqwest::Response {
    let digest = momo_wire::signing::sha256_hex(body_bytes);
    let request_id = Uuid::new_v4();
    let sent_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64;
    let payload = momo_wire::signing::request_payload(
        method.as_str(),
        path,
        workspace,
        host.id,
        sent_at_ms,
        &digest,
        request_id,
    );
    let signature = momo_wire::signing::sign_base64(&host.seed, &payload).expect("sign");
    let mut req = http
        .request(method, format!("{base}{path}"))
        .header("Authorization", format!("MomoHost {}", host.id))
        .header("X-Momo-Work-Host-Sent-At", sent_at_ms.to_string())
        .header("X-Momo-Work-Host-Signature", signature)
        .header("X-Momo-Work-Host-Request-ID", request_id.to_string());
    if !body_bytes.is_empty() {
        req = req
            .header("Content-Type", "application/json")
            .body(body_bytes.to_vec());
    }
    req.send().await.expect("signed host request")
}

fn appearance_path(workspace: Uuid) -> String {
    format!("/v1/workspaces/{workspace}/members/me/appearance")
}

fn appearance_url(base: &str, workspace: Uuid) -> String {
    format!("{base}{}", appearance_path(workspace))
}

async fn row_count_for_workspace(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM member_appearance WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("count member_appearance")
}

// ---------------------------------------------------------------------------
// Acceptance #1: agent bearer, developer token, signed work host refused; human session succeeds
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + member_appearance migration + bootstrap_roles.sql"]
async fn acc1_non_human_dev_token_and_signed_host_are_refused_while_human_session_succeeds() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed_fixture(&su, "acc1").await;
    let base = start_server_with_operator(app.clone(), &fx.operator.email).await;
    let http = reqwest::Client::new();

    let owner_token = login(&http, &base, fx.workspace, &fx.owner.email).await;
    let agent_token = seed_agent_bearer(&su, fx.workspace, fx.agent).await;
    let dev_token = issue_dev_token(&app, fx.workspace, fx.owner.id).await;
    let host = register_work_host(&http, &base, &owner_token, fx.workspace).await;

    // Positive controls proving each credential is live on its own allowed endpoint.
    let agent_expr = http
        .get(format!("{base}/v1/workspaces/{}/expressions", fx.workspace))
        .bearer_auth(&agent_token)
        .send()
        .await
        .expect("agent expressions");
    assert_eq!(agent_expr.status(), 200, "control: agent bearer is live");

    let dev_self = http
        .get(format!(
            "{base}/v1/workspaces/{}/dev-access/self",
            fx.workspace
        ))
        .bearer_auth(&dev_token)
        .send()
        .await
        .expect("dev whoami");
    assert_eq!(dev_self.status(), 200, "control: dev token is live");

    let host_profiles = signed_host_request(
        &http,
        &base,
        Method::GET,
        &format!("/v1/workspaces/{}/work-tool-profiles", fx.workspace),
        fx.workspace,
        &host,
        b"",
    )
    .await;
    assert_eq!(host_profiles.status(), 200, "control: signed host is live");

    let put_bytes = br#"{"doc":{"theme":"dawnsky","scheme":"dark"},"baseRev":0}"#;
    let url = appearance_url(&base, fx.workspace);
    let path = appearance_path(fx.workspace);

    // 1) Agent bearer: GET, PUT, DELETE all 403.
    assert_eq!(
        http.get(&url)
            .bearer_auth(&agent_token)
            .send()
            .await
            .unwrap()
            .status(),
        403,
        "agent GET must be 403"
    );
    assert_eq!(
        http.put(&url)
            .bearer_auth(&agent_token)
            .header("Content-Type", "application/json")
            .body(put_bytes.to_vec())
            .send()
            .await
            .unwrap()
            .status(),
        403,
        "agent PUT must be 403"
    );
    assert_eq!(
        http.delete(&url)
            .bearer_auth(&agent_token)
            .send()
            .await
            .unwrap()
            .status(),
        403,
        "agent DELETE must be 403"
    );

    // 2) Developer token: GET, PUT, DELETE all 403.
    assert_eq!(
        http.get(&url)
            .bearer_auth(&dev_token)
            .send()
            .await
            .unwrap()
            .status(),
        403,
        "dev token GET must be 403"
    );
    assert_eq!(
        http.put(&url)
            .bearer_auth(&dev_token)
            .header("Content-Type", "application/json")
            .body(put_bytes.to_vec())
            .send()
            .await
            .unwrap()
            .status(),
        403,
        "dev token PUT must be 403"
    );
    assert_eq!(
        http.delete(&url)
            .bearer_auth(&dev_token)
            .send()
            .await
            .unwrap()
            .status(),
        403,
        "dev token DELETE must be 403"
    );

    // 3) Signed work host: GET, PUT, DELETE all refused (401 from signed-path allowlist).
    for (method, body) in [
        (Method::GET, &b""[..]),
        (Method::PUT, &put_bytes[..]),
        (Method::DELETE, &b""[..]),
    ] {
        let resp = signed_host_request(
            &http,
            &base,
            method.clone(),
            &path,
            fx.workspace,
            &host,
            body,
        )
        .await;
        assert!(
            resp.status() == 401 || resp.status() == 403,
            "signed work host {method} must be refused, got {}",
            resp.status()
        );
    }

    assert_eq!(
        row_count_for_workspace(&su, fx.workspace).await,
        0,
        "refused credentials must write 0 rows"
    );

    // 4) Human full app session: GET, PUT, DELETE all succeed.
    let g0 = http
        .get(&url)
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(g0.status(), 200);
    let g0_body: Value = g0.json().await.unwrap();
    assert_eq!(g0_body, json!({ "rev": 0 }));

    let p1 = http
        .put(&url)
        .bearer_auth(&owner_token)
        .header("Content-Type", "application/json")
        .body(put_bytes.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(p1.status(), 200);
    let p1_body: Value = p1.json().await.unwrap();
    assert_eq!(p1_body["rev"], 1);
    assert_eq!(p1_body["doc"]["theme"], "dawnsky");

    let d1 = http
        .delete(&url)
        .bearer_auth(&owner_token)
        .send()
        .await
        .unwrap();
    assert_eq!(d1.status(), 204);
}

// ---------------------------------------------------------------------------
// Acceptance #2: self-only isolation (owner/admin/operator included) + RLS
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + member_appearance migration + bootstrap_roles.sql"]
async fn acc2_other_members_admins_operators_and_foreign_workspace_cannot_read_or_write() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed_fixture(&su, "acc2").await;
    let base = start_server_with_operator(app.clone(), &fx.operator.email).await;
    let http = reqwest::Client::new();

    let member_token = login(&http, &base, fx.workspace, &fx.member.email).await;
    let owner_token = login(&http, &base, fx.workspace, &fx.owner.email).await;
    let admin_token = login(&http, &base, fx.workspace, &fx.admin.email).await;
    let operator_token = login(&http, &base, fx.workspace, &fx.operator.email).await;

    let canary_theme = "catalog:private-member-canary-6667";
    let save = http
        .put(appearance_url(&base, fx.workspace))
        .bearer_auth(&member_token)
        .json(&json!({
            "doc": { "theme": canary_theme, "scheme": "dark" },
            "baseRev": 0
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(save.status(), 200);

    // Owner, admin, and installation operator all see ONLY their own empty answer on /me,
    // and get 404 when trying to spell another member's id in the path.
    for (label, token) in [
        ("workspace owner", &owner_token),
        ("workspace admin", &admin_token),
        ("installation operator", &operator_token),
    ] {
        let own_get = http
            .get(appearance_url(&base, fx.workspace))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(own_get.status(), 200, "{label} GET /me");
        let text = own_get.text().await.unwrap();
        assert!(
            !text.contains(canary_theme),
            "{label} must never read target member's value: {text}"
        );
        let parsed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed, json!({ "rev": 0 }), "{label} own doc is empty");

        let by_id_url = format!(
            "{base}/v1/workspaces/{}/members/{}/appearance",
            fx.workspace, fx.member.id
        );
        let by_id_get = http
            .get(&by_id_url)
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(
            by_id_get.status(),
            404,
            "{label} GET /members/{{id}}/appearance must be 404"
        );
        assert!(!by_id_get.text().await.unwrap().contains(canary_theme));

        let by_id_put = http
            .put(&by_id_url)
            .bearer_auth(token)
            .json(&json!({ "doc": { "scheme": "light" }, "baseRev": 1 }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            by_id_put.status(),
            404,
            "{label} PUT /members/{{id}}/appearance must be 404"
        );
    }

    // Target member's doc is untouched.
    let still_mine: Value = http
        .get(appearance_url(&base, fx.workspace))
        .bearer_auth(&member_token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(still_mine["doc"]["theme"], canary_theme);
    assert_eq!(still_mine["rev"], 1);

    // Direct Postgres RLS checks under NOBYPASSRLS `momo_app`:
    // 1) Foreign workspace context -> 0 rows.
    let foreign_ws = seed_workspace(&su, "acc2-foreign").await;
    let target_member = fx.member.id;
    let foreign_count: i64 = momo_db::tenant::REQUEST_HUMAN_MEMBER
        .scope(target_member, async {
            with_tenant_tx(&app, foreign_ws, move |conn| {
                Box::pin(async move {
                    sqlx::query_scalar::<_, i64>(
                        "SELECT count(*) FROM member_appearance WHERE member_id = $1",
                    )
                    .bind(target_member)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(momo_db::DbError::from)
                })
            })
            .await
        })
        .await
        .expect("foreign workspace RLS read");
    assert_eq!(foreign_count, 0, "foreign workspace must see 0 rows");

    // 2) Same workspace, DIFFERENT requester_member_id (admin's id) -> 0 rows.
    let admin_id = fx.admin.id;
    let same_ws_other_member: i64 = momo_db::tenant::REQUEST_HUMAN_MEMBER
        .scope(admin_id, async {
            with_tenant_tx(&app, fx.workspace, move |conn| {
                Box::pin(async move {
                    sqlx::query_scalar::<_, i64>(
                        "SELECT count(*) FROM member_appearance WHERE member_id = $1",
                    )
                    .bind(target_member)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(momo_db::DbError::from)
                })
            })
            .await
        })
        .await
        .expect("other member RLS read");
    assert_eq!(
        same_ws_other_member, 0,
        "another member in same workspace must see 0 rows under RLS"
    );

    // 3) Empty-string GUCs (`''`) must return 0 rows, NOT a UUID cast error.
    let mut tx = app.begin().await.expect("begin tx");
    sqlx::query("SELECT set_config('app.workspace_id', '', true), set_config('app.requester_member_id', '', true)")
        .execute(&mut *tx)
        .await
        .expect("set empty GUCs");
    let empty_guc_count: i64 = sqlx::query_scalar("SELECT count(*) FROM member_appearance")
        .fetch_one(&mut *tx)
        .await
        .expect("empty GUC query must return 0 rows without error");
    tx.rollback().await.ok();
    assert_eq!(empty_guc_count, 0);

    // 4) Positive control: owning workspace + owning requester_member_id sees 1 row.
    let own_count: i64 = momo_db::tenant::REQUEST_HUMAN_MEMBER
        .scope(target_member, async {
            with_tenant_tx(&app, fx.workspace, move |conn| {
                Box::pin(async move {
                    sqlx::query_scalar::<_, i64>(
                        "SELECT count(*) FROM member_appearance WHERE member_id = $1",
                    )
                    .bind(target_member)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(momo_db::DbError::from)
                })
            })
            .await
        })
        .await
        .expect("owning RLS read");
    assert_eq!(
        own_count, 1,
        "control: owning (workspace, member) sees 1 row"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #3: 5 bad shapes -> 400 + 0 writes; exact 16KB -> 200; DB CHECK -> 23514
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + member_appearance migration + bootstrap_roles.sql"]
async fn acc3_forbidden_doc_shapes_and_over_16kb_return_400_while_exact_16kb_succeeds() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed_fixture(&su, "acc3").await;
    let base = start_server_with_operator(app.clone(), &fx.operator.email).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fx.workspace, &fx.member.email).await;
    let url = appearance_url(&base, fx.workspace);

    let over_16kb_body = {
        let prefix = r#"{"theme":"dawnsky""#;
        let pad = " ".repeat(MAX_APPEARANCE_DOC_BYTES - prefix.len());
        format!(r#"{{"doc":{prefix}{pad}}},"baseRev":0}}"#)
    };
    let exact_16kb_body = {
        let prefix = r#"{"theme":"dawnsky","scheme":"dark""#;
        let pad = " ".repeat(MAX_APPEARANCE_DOC_BYTES - prefix.len() - 1);
        let raw_doc = format!("{prefix}{pad}}}");
        assert_eq!(raw_doc.len(), MAX_APPEARANCE_DOC_BYTES);
        format!(r#"{{"doc":{raw_doc},"baseRev":0}}"#)
    };

    let five_bad = [
        (
            "unknown key",
            json!({"doc": {"outsideClosedKey": true}, "baseRev": 0}).to_string(),
        ),
        (
            "photo wallpaper kind",
            json!({"doc": {"wallpaper": {"kind": "image", "rev": 1}}, "baseRev": 0}).to_string(),
        ),
        (
            "user theme reference",
            json!({"doc": {"theme": "user:mine"}, "baseRev": 0}).to_string(),
        ),
        (
            "font name",
            json!({"doc": {"fontSans": "Pretendard"}, "baseRev": 0}).to_string(),
        ),
        ("over 16KB document", over_16kb_body),
    ];

    for (label, raw) in five_bad {
        let resp = http
            .put(&url)
            .bearer_auth(&token)
            .header("Content-Type", "application/json")
            .body(raw)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 400, "{label} must be 400");
        let body: Value = resp.json().await.unwrap();
        assert!(
            body["error"]["code"].as_str().is_some(),
            "{label} must return error.code"
        );
    }
    assert_eq!(
        row_count_for_workspace(&su, fx.workspace).await,
        0,
        "all 5 refused PUTs must leave 0 rows"
    );

    // Exact 16,384-byte document succeeds and reads back cleanly.
    let ok = http
        .put(&url)
        .bearer_auth(&token)
        .header("Content-Type", "application/json")
        .body(exact_16kb_body)
        .send()
        .await
        .unwrap();
    assert_eq!(ok.status(), 200, "exact 16KB doc must succeed");
    let ok_body: Value = ok.json().await.unwrap();
    assert_eq!(ok_body["rev"], 1);
    assert_eq!(ok_body["doc"]["theme"], "dawnsky");
    assert_eq!(ok_body["doc"]["scheme"], "dark");

    // Defense in depth: direct SQL insert > 16384 bytes hits `member_appearance_doc_size_ck` (23514).
    let oversized_json = json!({ "theme": "a".repeat(16_400) });
    let check_err = sqlx::query(
        "INSERT INTO member_appearance (workspace_id, member_id, doc, rev) VALUES ($1, $2, $3, 1)",
    )
    .bind(fx.workspace)
    .bind(fx.owner.id)
    .bind(oversized_json)
    .execute(&su)
    .await
    .expect_err("DB size CHECK must reject > 16384 bytes");
    let db_err = check_err.as_database_error().expect("pg error");
    assert_eq!(db_err.code().as_deref(), Some("23514"));
    assert_eq!(db_err.constraint(), Some("member_appearance_doc_size_ck"));
}

// ---------------------------------------------------------------------------
// Acceptance #4: gradients (right/down) + button radius (0/24) round-trip & invalid 400
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + member_appearance migration + bootstrap_roles.sql"]
async fn acc4_two_stop_gradients_and_button_radius_boundaries_round_trip_and_reject_invalid() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed_fixture(&su, "acc4").await;
    let base = start_server_with_operator(app.clone(), &fx.operator.email).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fx.workspace, &fx.member.email).await;
    let url = appearance_url(&base, fx.workspace);

    // Invalid inputs -> 400 and 0 writes.
    for (label, doc) in [
        (
            "wallpaper arbitrary angle",
            json!({"wallpaper": {"kind": "gradient", "value": "linear:#112233:#445566:45deg"}}),
        ),
        (
            "wallpaper 3rd stop",
            json!({"wallpaper": {"kind": "gradient", "value": "linear:#112233:#445566:#778899:right"}}),
        ),
        (
            "bubble mine arbitrary angle",
            json!({"bubble": {"mine": {"bg": "linear:#112233:#445566:135deg"}}}),
        ),
        (
            "bubble mine 3rd stop",
            json!({"bubble": {"mine": {"bg": "linear:#112233:#445566:#778899:down"}}}),
        ),
        (
            "primary button arbitrary angle",
            json!({"button": {"primary": {"light": "linear:#112233:#445566:90deg"}}}),
        ),
        (
            "primary button 3rd stop",
            json!({"button": {"primary": {"dark": "linear:#112233:#445566:#778899:right"}}}),
        ),
        ("button radius -1", json!({"button": {"radius": -1}})),
        ("button radius 25", json!({"button": {"radius": 25}})),
    ] {
        let resp = http
            .put(&url)
            .bearer_auth(&token)
            .json(&json!({ "doc": doc, "baseRev": 0 }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 400, "{label} must be 400");
    }
    assert_eq!(row_count_for_workspace(&su, fx.workspace).await, 0);

    // Valid round-trip #1: `right` on all 3 gradient slots + button radius 0.
    let doc_right_0 = json!({
        "wallpaper": { "kind": "gradient", "value": "linear:#112233:#445566:right", "behindConversation": true },
        "bubble": { "mine": { "bg": "linear:#223344:#556677:right" } },
        "button": {
            "primary": {
                "light": "linear:#334455:#667788:right",
                "dark": "linear:#445566:#778899:right"
            },
            "radius": 0
        }
    });
    let put1 = http
        .put(&url)
        .bearer_auth(&token)
        .json(&json!({ "doc": doc_right_0, "baseRev": 0 }))
        .send()
        .await
        .unwrap();
    assert_eq!(put1.status(), 200);
    let get1: Value = http
        .get(&url)
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(get1["doc"], doc_right_0);
    assert_eq!(get1["rev"], 1);

    // Valid round-trip #2: `down` on all 3 gradient slots + button radius 24.
    let doc_down_24 = json!({
        "wallpaper": { "kind": "gradient", "value": "linear:#abcdef:#123456:down" },
        "bubble": { "mine": { "bg": "linear:#fedcba:#654321:down" } },
        "button": {
            "primary": {
                "light": "linear:#102030:#405060:down",
                "dark": "linear:#708090:#a0b0c0:down"
            },
            "radius": 24
        }
    });
    let put2 = http
        .put(&url)
        .bearer_auth(&token)
        .json(&json!({ "doc": doc_down_24, "baseRev": 1 }))
        .send()
        .await
        .unwrap();
    assert_eq!(put2.status(), 200);
    let get2: Value = http
        .get(&url)
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(get2["doc"], doc_down_24);
    assert_eq!(get2["rev"], 2);
}

// ---------------------------------------------------------------------------
// Acceptance #5: stale baseRev 409 + concurrent same-baseRev race & retry (0 lost fields)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + member_appearance migration + bootstrap_roles.sql"]
async fn acc5_stale_base_rev_and_concurrent_same_base_rev_writes_preserve_both_fields() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed_fixture(&su, "acc5").await;
    let base = start_server_with_operator(app.clone(), &fx.operator.email).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fx.workspace, &fx.member.email).await;
    let url = appearance_url(&base, fx.workspace);

    // Seed rev 1.
    let init = http
        .put(&url)
        .bearer_auth(&token)
        .json(&json!({
            "doc": { "theme": "dawnsky" },
            "baseRev": 0
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(init.status(), 200);

    // Stale baseRev (0 instead of 1) -> 409 with current doc and rev 1; stored doc unchanged.
    let stale = http
        .put(&url)
        .bearer_auth(&token)
        .json(&json!({
            "doc": { "theme": "graphite" },
            "baseRev": 0
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), 409, "stale baseRev must be 409");
    let stale_body: Value = stale.json().await.unwrap();
    assert_eq!(stale_body["error"]["code"], CODE_REV_CONFLICT);
    assert_eq!(stale_body["rev"], 1);
    assert_eq!(stale_body["doc"], json!({ "theme": "dawnsky" }));

    // Two concurrent PUTs at baseRev = 1 changing two DIFFERENT keys (`scheme` vs `density`).
    let doc_a = json!({ "theme": "dawnsky", "scheme": "dark" });
    let doc_b = json!({ "theme": "dawnsky", "density": "compact" });

    let req_a = http
        .put(&url)
        .bearer_auth(&token)
        .json(&json!({ "doc": doc_a, "baseRev": 1 }))
        .send();
    let req_b = http
        .put(&url)
        .bearer_auth(&token)
        .json(&json!({ "doc": doc_b, "baseRev": 1 }))
        .send();
    let (resp_a, resp_b) = tokio::join!(req_a, req_b);
    let resp_a = resp_a.expect("req A");
    let resp_b = resp_b.expect("req B");
    let status_a = resp_a.status().as_u16();
    let status_b = resp_b.status().as_u16();
    let body_a: Value = resp_a.json().await.unwrap();
    let body_b: Value = resp_b.json().await.unwrap();

    // Exactly one wins (200, rev 2) and one conflicts (409, carries winner's doc & rev 2).
    let (loser_key, loser_val, conflict_body) = match (status_a, status_b) {
        (200, 409) => ("density", json!("compact"), body_b),
        (409, 200) => ("scheme", json!("dark"), body_a),
        other => {
            panic!("expected one 200 and one 409 on concurrent same-baseRev PUT, got {other:?}")
        }
    };
    assert_eq!(conflict_body["error"]["code"], CODE_REV_CONFLICT);
    assert_eq!(conflict_body["rev"], 2);

    // Loser overlays its own field onto the 409 server doc and retries with baseRev = 2.
    let mut merged = conflict_body["doc"]
        .as_object()
        .expect("409 doc object")
        .clone();
    merged.insert(loser_key.to_string(), loser_val);
    let retry = http
        .put(&url)
        .bearer_auth(&token)
        .json(&json!({ "doc": Value::Object(merged), "baseRev": 2 }))
        .send()
        .await
        .unwrap();
    assert_eq!(retry.status(), 200, "merged retry must succeed");

    // Both fields survive (0 lost fields).
    let final_state: Value = http
        .get(&url)
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(final_state["rev"], 3);
    assert_eq!(final_state["doc"]["theme"], "dawnsky");
    assert_eq!(final_state["doc"]["scheme"], "dark");
    assert_eq!(final_state["doc"]["density"], "compact");
}

// ---------------------------------------------------------------------------
// Acceptance #6 & #8: DELETE -> empty GET, member DELETE cascades, untouched ws = 0 rows
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + member_appearance migration + bootstrap_roles.sql"]
async fn acc6_acc8_delete_returns_empty_member_delete_cascades_and_untouched_workspace_has_zero_rows(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed_fixture(&su, "acc6-8").await;
    let base = start_server_with_operator(app.clone(), &fx.operator.email).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, fx.workspace, &fx.member.email).await;
    let url = appearance_url(&base, fx.workspace);

    // Acceptance #8: untouched workspace has 0 rows even after repeated GETs.
    assert_eq!(row_count_for_workspace(&su, fx.workspace).await, 0);
    for _ in 0..2 {
        let g = http.get(&url).bearer_auth(&token).send().await.unwrap();
        assert_eq!(g.status(), 200);
        assert_eq!(g.json::<Value>().await.unwrap(), json!({ "rev": 0 }));
    }
    assert_eq!(
        row_count_for_workspace(&su, fx.workspace).await,
        0,
        "GET must never auto-create a member_appearance row"
    );

    // Save -> DELETE -> GET is empty again.
    let save = http
        .put(&url)
        .bearer_auth(&token)
        .json(&json!({ "doc": { "scheme": "dark" }, "baseRev": 0 }))
        .send()
        .await
        .unwrap();
    assert_eq!(save.status(), 200);
    assert_eq!(row_count_for_workspace(&su, fx.workspace).await, 1);

    let del = http.delete(&url).bearer_auth(&token).send().await.unwrap();
    assert_eq!(del.status(), 204);
    assert_eq!(row_count_for_workspace(&su, fx.workspace).await, 0);

    let after_del: Value = http
        .get(&url)
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after_del, json!({ "rev": 0 }));

    // Re-save, then delete the member row directly -> FK ON DELETE CASCADE removes appearance row.
    let resave = http
        .put(&url)
        .bearer_auth(&token)
        .json(&json!({ "doc": { "theme": "noeul" }, "baseRev": 0 }))
        .send()
        .await
        .unwrap();
    assert_eq!(resave.status(), 200);
    assert_eq!(row_count_for_workspace(&su, fx.workspace).await, 1);

    sqlx::query("DELETE FROM member WHERE workspace_id = $1 AND id = $2")
        .bind(fx.workspace)
        .bind(fx.member.id)
        .execute(&su)
        .await
        .expect("delete member row");

    let after_member_delete: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM member_appearance WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(fx.workspace)
    .bind(fx.member.id)
    .fetch_one(&su)
    .await
    .expect("count after member delete");
    assert_eq!(
        after_member_delete, 0,
        "deleting member must cascade-delete member_appearance row"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #7: zero appearance canary in audit, outbox, tracing logs, usage, admin responses
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + member_appearance migration + bootstrap_roles.sql"]
async fn acc7_canary_never_appears_in_audit_outbox_logs_usage_or_admin_responses() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let fx = seed_fixture(&su, "acc7").await;
    let base = start_server_with_operator(app.clone(), &fx.operator.email).await;
    let http = reqwest::Client::new();

    let member_token = login(&http, &base, fx.workspace, &fx.member.email).await;
    let owner_token = login(&http, &base, fx.workspace, &fx.owner.email).await;
    let operator_token = login(&http, &base, fx.workspace, &fx.operator.email).await;
    let url = appearance_url(&base, fx.workspace);

    let canary_theme = "catalog:canary-sync-marker-6667";
    let canary_hex = "#c0ffee";

    let audit_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
            .bind(fx.workspace)
            .fetch_one(&su)
            .await
            .expect("audit count before");
    let outbox_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
            .bind(fx.workspace)
            .fetch_one(&su)
            .await
            .expect("outbox count before");

    let log_buf = SharedLogBuffer::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(log_buf.clone())
        .with_ansi(false)
        .with_max_level(tracing::Level::TRACE)
        .finish();
    let _log_guard = tracing::subscriber::set_default(subscriber);

    // Valid PUT + GET + invalid PUT + conflict PUT.
    let put_ok = http
        .put(&url)
        .bearer_auth(&member_token)
        .json(&json!({
            "doc": {
                "theme": canary_theme,
                "signal": { "custom": canary_hex },
                "overrides": { "dark": { "band": canary_hex } }
            },
            "baseRev": 0
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_ok.status(), 200);

    let _ = http
        .get(&url)
        .bearer_auth(&member_token)
        .send()
        .await
        .unwrap();

    let bad_put = http
        .put(&url)
        .bearer_auth(&member_token)
        .json(&json!({
            "doc": { "fontSans": canary_theme },
            "baseRev": 1
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_put.status(), 400);
    let bad_text = bad_put.text().await.unwrap();
    assert!(!bad_text.contains(canary_theme));

    // Zero new audit rows and zero new outbox rows.
    let audit_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
            .bind(fx.workspace)
            .fetch_one(&su)
            .await
            .expect("audit count after");
    assert_eq!(
        audit_after, audit_before,
        "appearance writes emit 0 audit rows"
    );

    let audit_hits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 \
            AND (detail::text ILIKE $2 OR detail::text ILIKE $3)",
    )
    .bind(fx.workspace)
    .bind(format!("%{canary_theme}%"))
    .bind(format!("%{canary_hex}%"))
    .fetch_one(&su)
    .await
    .expect("audit canary scan");
    assert_eq!(audit_hits, 0, "audit_log must hold 0 canary matches");

    let outbox_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
            .bind(fx.workspace)
            .fetch_one(&su)
            .await
            .expect("outbox count after");
    assert_eq!(
        outbox_after, outbox_before,
        "appearance writes emit 0 outbox rows"
    );

    // Admin, operator, roster, settings, and usage summary responses hold 0 canary matches.
    for (label, token, endpoint) in [
        (
            "owner usage/summary",
            &owner_token,
            format!("{base}/v1/workspaces/{}/usage/summary", fx.workspace),
        ),
        (
            "owner roster",
            &owner_token,
            format!("{base}/v1/workspaces/{}/roster", fx.workspace),
        ),
        (
            "owner members",
            &owner_token,
            format!("{base}/v1/workspaces/{}/members", fx.workspace),
        ),
        (
            "owner workspace",
            &owner_token,
            format!("{base}/v1/workspaces/{}", fx.workspace),
        ),
        (
            "owner settings",
            &owner_token,
            format!("{base}/v1/workspaces/{}/settings", fx.workspace),
        ),
        (
            "operator settings",
            &operator_token,
            format!("{base}/v1/workspaces/{}/settings", fx.workspace),
        ),
        (
            "operator roster",
            &operator_token,
            format!("{base}/v1/workspaces/{}/roster", fx.workspace),
        ),
    ] {
        let resp = http.get(&endpoint).bearer_auth(token).send().await.unwrap();
        assert_eq!(resp.status(), 200, "{label} should return 200");
        let text = resp.text().await.unwrap();
        assert!(
            !text
                .to_ascii_lowercase()
                .contains(&canary_theme.to_ascii_lowercase())
                && !text.to_ascii_lowercase().contains(canary_hex),
            "{label} leaked appearance canary: {text}"
        );
    }

    // Tracing logs hold 0 canary matches.
    let captured_logs = log_buf.contents().to_ascii_lowercase();
    assert!(
        !captured_logs.contains(&canary_theme.to_ascii_lowercase())
            && !captured_logs.contains(canary_hex),
        "tracing logs leaked appearance canary"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #9: FORCE RLS + 0 new BYPASSRLS roles + 0 privileges for relay/worker/notifier/admin
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + member_appearance migration + bootstrap_roles.sql"]
async fn acc9_rls_force_zero_new_bypassrls_and_zero_privileges_for_relay_notifier_worker_admin() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    // 1) `member_appearance` has RLS enabled AND forced.
    let (rls_enabled, rls_forced): (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity \
           FROM pg_class \
          WHERE oid = 'public.member_appearance'::regclass",
    )
    .fetch_one(&su)
    .await
    .expect("query pg_class for member_appearance");
    assert!(
        rls_enabled,
        "member_appearance must have ENABLE ROW LEVEL SECURITY"
    );
    assert!(
        rls_forced,
        "member_appearance must have FORCE ROW LEVEL SECURITY"
    );

    // 2) No new BYPASSRLS roles beyond the known runtime set.
    let unexpected_bypass: Vec<String> = sqlx::query_scalar(
        "SELECT rolname FROM pg_roles \
          WHERE rolbypassrls AND NOT rolsuper \
            AND rolname NOT IN ('momo_relay', 'momo_worker', 'momo_notifier', 'momo_platform_admin') \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("scan BYPASSRLS roles");
    assert!(
        unexpected_bypass.is_empty(),
        "unexpected BYPASSRLS roles found: {unexpected_bypass:?}"
    );

    // 3) Privilege matrix: only `momo_app` holds SELECT/INSERT/UPDATE/DELETE;
    //    `momo_relay`, `momo_worker`, `momo_notifier`, `momo_platform_admin`, `momo_helper_read`,
    //    and `momo_memory` hold ZERO privileges on `member_appearance`.
    let drift: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s has=%s', r.rolname, p.priv, \
                       has_table_privilege(r.rolname, 'public.member_appearance', p.priv)) \
           FROM (SELECT rolname FROM pg_roles WHERE rolname IN ( \
                   'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', \
                   'momo_platform_admin', 'momo_helper_read', 'momo_memory')) AS r \
           CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), \
                              ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv) \
          WHERE has_table_privilege(r.rolname, 'public.member_appearance', p.priv) \
                IS DISTINCT FROM (r.rolname = 'momo_app' AND p.priv IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("privilege matrix check");
    assert!(
        drift.is_empty(),
        "member_appearance privilege matrix drifted: {drift:?}"
    );
}
