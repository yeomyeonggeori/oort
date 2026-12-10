//! #6772 — a new workspace seats the default identity (코메토 · `kometto`).
//!
//! The two places a workspace is born — the instance's first owner claiming their account
//! (`POST /v1/claim`, owner bootstrap) and the instance operator's `POST /v1/workspaces` — end
//! with exactly one team AI member, seated in the default channel, and one first-welcome job for
//! the first owner. An existing workspace, an instance that declined (`MOMO_DEFAULT_IDENTITY_SEAT`)
//! and a creator who already holds the handle are left as they were.
//!
//! | test | the line that turns it red |
//! |---|---|
//! | `claim_path_seats_one_kometto_…` | the seat call in `claim.rs`; the `team_ai_already_decided` guard (a second seat writes a handle-taken audit row); `ensure_agent_in_general_in_tx` in the seat; the static-line verdict (`asleep`) |
//! | `operator_path_seats_kometto_…` | the seat or the welcome enqueue in `workspaces.rs` |
//! | `a_creator_holding_the_handle_…` | the handle check in `seat_default_identity_in_tx` |
//! | `the_switch_off_and_on_…` | `enable_in_tx` creating a new member instead of reusing the stored one |
//! | `an_instance_that_declines_…` | the `default_identity_seat_enabled` gate in either route |
//! | `old_workspaces_are_left_as_they_were` | the `team_ai_already_decided` guard (an old helper workspace gains a second team AI) |
//! | `asleep_agrees_with_the_worker_…` | `team_key_opens` drifting from the worker's gate |
//!
//! The roster's `asleep` read calls no provider by construction (a `provider_link` read and a pure
//! function); nothing here counts it.
//!
//! `#[ignore]` — needs a real Postgres:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:15432/momo \
//!   cargo test -p momo-server --test default_identity_seat_pg -- --ignored --test-threads=1
//! ```

mod common;

use std::sync::Arc;

use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent_worker::provider::{ChatProvider, MockChatProvider};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_auth::mint_owner_claim_token;
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_server::config::{RateLimitConfig, SettingsConfig};
use momo_server::AppState;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_password, role_pool,
    superuser_pool, test_lock,
};
use momo_workspace_actions::team_ai::{
    seat_default_identity_in_tx, SeatOutcome, AUDIT_DEFAULT_IDENTITY_HANDLE_TAKEN,
    AUDIT_DEFAULT_IDENTITY_SEATED, DEFAULT_IDENTITY_DISPLAY_NAME, DEFAULT_IDENTITY_HANDLE,
    SETTINGS_DEFAULT_IDENTITY_KEY, TEAM_AI_DISPLAY_NAME, TEAM_AI_HANDLE,
};
use serde_json::{json, Value};
use uuid::Uuid;

const CLAIM_PASSWORD: &str = "default-identity-claim-password";
const CONFIGURED_BEARER: &str = "sk-abcdefghijklmnopqrstuvwxyz012345";
const PROVIDER_REQUIRED_BODY: &str = "AI 화면에서 연결하고 돌아오면 시작해요";
const MASTER_KEY: &str = "default-identity-provider-master-key";
const LINK_BEARER: &str = "sk-live-default-identity-9f2c4a";

struct Server {
    seat: bool,
    operator_email: Option<String>,
    env_key: bool,
    /// The provider-link master key, the same one the worker is given in [`worker`].
    master_key: bool,
}

async fn start(pool: PgPool, server: Server) -> String {
    let mut env_provider = momo_settings::ProviderConfig::default();
    if server.env_key {
        env_provider.bearer = CONFIGURED_BEARER.to_string();
    }
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_rate_limit(RateLimitConfig {
        per_ip_limit: 0,
        claim_per_ip_limit: 0,
        ..RateLimitConfig::default()
    })
    .with_settings(SettingsConfig {
        provider_link_master_key: server.master_key.then(|| MASTER_KEY.to_string()),
        env_provider,
        platform_admin_emails: server
            .operator_email
            .iter()
            .map(|email| email.to_ascii_lowercase())
            .collect(),
        environment: "local".to_string(),
    })
    .with_default_identity_seat_enabled(server.seat);
    serve_state_with_connect_info(state).await
}

/// The instance-global key rows and any worker job another test left behind: this suite judges
/// "no team key" and drains the worker queue.
async fn clean_instance(su: &PgPool) {
    for table in ["provider_link_chain", "provider_link"] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("clear the instance key rows");
    }
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND method = ANY($1) \
            AND status IN ('pending', 'processing')",
    )
    .bind(momo_outbox::WORKER_JOB_METHODS.map(str::to_string).to_vec())
    .execute(su)
    .await
    .expect("sweep residual worker agent_jobs");
}

struct Born {
    workspace: Uuid,
    owner: Uuid,
    token: String,
}

/// A workspace as the migrate binary leaves it before the first owner claims it: an owner with
/// no password, a default channel (`is_default`, deliberately not named `general`), a pending
/// owner-bootstrap claim.
async fn seed_claim_pending(su: &PgPool, hint: &str, owner_handle: &str) -> Born {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    let owner = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(owner)
    .bind(workspace)
    .bind(owner_handle)
    .execute(su)
    .await
    .expect("seed owner");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'owner')",
    )
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed owner role");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, NULL)",
    )
    .bind(owner)
    .bind(workspace)
    .bind(format!("{owner}@seat.test"))
    .execute(su)
    .await
    .expect("seed owner human");
    seed_default_channel(su, workspace, owner, "모두").await;
    let token = mint_owner_claim_token().expect("entropy");
    sqlx::query(
        "INSERT INTO credential_claim (workspace_id, member_id, token_hash, expires_at, kind) \
         VALUES ($1, $2, digest($3::text, 'sha256'), now() + interval '1 hour', 'owner_bootstrap')",
    )
    .bind(workspace)
    .bind(owner)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed owner claim");
    Born {
        workspace,
        owner,
        token,
    }
}

async fn seed_default_channel(su: &PgPool, workspace: Uuid, owner: Uuid, name: &str) -> Uuid {
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, created_by, is_default, \
                              browse_listed) \
         VALUES ($1, $2, 'public', $3, 'default', $4, true, true)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(name)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed default channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'owner')",
    )
    .bind(workspace)
    .bind(channel)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed owner channel membership");
    channel
}

/// A person with a password and the given workspace role (`owner` or `member`).
async fn seed_person(su: &PgPool, workspace: Uuid, handle: &str, role: &str) -> (Uuid, String) {
    let member = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(member)
    .bind(workspace)
    .bind(handle)
    .execute(su)
    .await
    .expect("seed person");
    sqlx::query(&format!(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, '{role}')"
    ))
    .bind(workspace)
    .bind(member)
    .execute(su)
    .await
    .expect("seed person role");
    let email = format!("{member}@seat.test");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(member)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed person human");
    (member, email)
}

/// An existing workspace: an owner who can sign in and a default channel.
async fn seed_existing(su: &PgPool, hint: &str, owner_handle: &str) -> (Uuid, Uuid, String) {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    let (owner, email) = seed_person(su, workspace, owner_handle, "owner").await;
    seed_default_channel(su, workspace, owner, "general").await;
    (workspace, owner, email)
}

async fn claim(http: &reqwest::Client, base: &str, token: &str) -> Value {
    let response = http
        .post(format!("{base}/v1/claim"))
        .json(&json!({ "token": token, "password": CLAIM_PASSWORD }))
        .send()
        .await
        .expect("claim");
    assert_eq!(response.status().as_u16(), 200, "the claim succeeds");
    response.json().await.expect("claim body")
}

#[derive(Debug, PartialEq, Eq)]
struct AgentRow {
    id: Uuid,
    display_name: String,
    handle: String,
    owner_human_id: Option<Uuid>,
}

async fn agents(su: &PgPool, workspace: Uuid) -> Vec<AgentRow> {
    let rows: Vec<(Uuid, String, String, Option<Uuid>)> = sqlx::query_as(
        "SELECT m.id, m.display_name, m.handle, a.owner_human_id \
           FROM member m JOIN agent a ON a.member_id = m.id AND a.workspace_id = m.workspace_id \
          WHERE m.workspace_id = $1 AND m.kind = 'agent' \
          ORDER BY m.created_at, m.id",
    )
    .bind(workspace)
    .fetch_all(su)
    .await
    .expect("read agents");
    rows.into_iter()
        .map(|(id, display_name, handle, owner_human_id)| AgentRow {
            id,
            display_name,
            handle,
            owner_human_id,
        })
        .collect()
}

async fn default_channel_seats(su: &PgPool, workspace: Uuid, member: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM membership ms \
           JOIN channel c ON c.id = ms.channel_id AND c.workspace_id = ms.workspace_id \
          WHERE ms.workspace_id = $1 AND ms.member_id = $2 AND c.is_default AND ms.left_at IS NULL",
    )
    .bind(workspace)
    .bind(member)
    .fetch_one(su)
    .await
    .expect("count default channel seats")
}

async fn welcome_jobs(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM outbox \
          WHERE workspace_id = $1 AND kind = 'agent_job' \
            AND payload->>'created_from' = 'server.welcome.kickoff.v1'",
    )
    .bind(workspace)
    .fetch_one(su)
    .await
    .expect("count welcome jobs")
}

async fn audits(su: &PgPool, workspace: Uuid, action: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(workspace)
    .bind(action)
    .fetch_one(su)
    .await
    .expect("count audit rows")
}

async fn settings(su: &PgPool, workspace: Uuid) -> Value {
    sqlx::query_scalar("SELECT settings FROM workspace WHERE id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("read settings")
}

async fn ledger_rows(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*)::bigint FROM usage_ledger WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("count usage_ledger")
}

async fn static_lines(su: &PgPool, workspace: Uuid, agent: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM message \
          WHERE workspace_id = $1 AND author_member_id = $2 AND body = $3",
    )
    .bind(workspace)
    .bind(agent)
    .bind(PROVIDER_REQUIRED_BODY)
    .fetch_one(su)
    .await
    .expect("count static lines")
}

async fn worker(
    provider: Arc<dyn ChatProvider>,
    configured: bool,
    master_key: bool,
) -> AgentWorker {
    let mut config = WorkerConfig::for_target(database_url());
    if configured {
        config.provider.bearer = CONFIGURED_BEARER.to_string();
    }
    if master_key {
        config.provider_link_master_key = Some(MASTER_KEY.to_string());
    }
    AgentWorker::new(
        role_pool("momo_worker", &momo_worker_password()).await,
        provider,
        config,
    )
}

async fn roster(http: &reqwest::Client, base: &str, token: &str, workspace: Uuid) -> Vec<Value> {
    let response = http
        .get(format!("{base}/v1/workspaces/{workspace}/roster"))
        .bearer_auth(token)
        .send()
        .await
        .expect("roster");
    assert_eq!(response.status().as_u16(), 200, "roster read");
    let body: Value = response.json().await.expect("roster body");
    body["members"].as_array().expect("members").clone()
}

fn row(members: &[Value], id: Uuid) -> &Value {
    members
        .iter()
        .find(|member| member["id"] == json!(id.to_string()))
        .expect("the member is on the roster")
}

async fn seat_directly(pool: &PgPool, workspace: Uuid, owner: Uuid) -> SeatOutcome {
    with_tenant_tx(pool, workspace, move |conn| {
        Box::pin(async move { seat_default_identity_in_tx(conn, workspace, owner).await })
    })
    .await
    .expect("seat transaction")
}

async fn operator_create(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    slug: &str,
) -> reqwest::Response {
    http.post(format!("{base}/v1/workspaces"))
        .bearer_auth(token)
        .json(&json!({ "slug": slug, "name": "새 팀" }))
        .send()
        .await
        .expect("create workspace")
}

async fn patch_settings(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    workspace: Uuid,
    body: Value,
) {
    let response = http
        .patch(format!("{base}/v1/workspaces/{workspace}/settings"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("patch settings");
    assert_eq!(response.status().as_u16(), 200, "settings patch");
}

// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn claim_path_seats_one_kometto_in_the_default_channel_and_queues_one_welcome() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let app_pool = momo_app_pool().await;
    let born = seed_claim_pending(&su, "seat-claim", "first-owner").await;
    let (_plain, plain_email) = seed_person(&su, born.workspace, "plain-member", "member").await;
    let base = start(
        app_pool.clone(),
        Server {
            seat: true,
            operator_email: None,
            env_key: false,
            master_key: false,
        },
    )
    .await;
    let http = reqwest::Client::new();
    let claimed = claim(&http, &base, &born.token).await;
    let owner_token = claimed["accessToken"]
        .as_str()
        .expect("access token")
        .to_string();

    // One team AI member, the default identity, owned by the first owner.
    let seated = agents(&su, born.workspace).await;
    assert_eq!(seated.len(), 1, "exactly one agent: {seated:?}");
    let kometto = &seated[0];
    assert_eq!(kometto.display_name, DEFAULT_IDENTITY_DISPLAY_NAME);
    assert_eq!(kometto.handle, DEFAULT_IDENTITY_HANDLE);
    assert_eq!(kometto.owner_human_id, Some(born.owner));
    // Found by the default-channel mark: the seeded channel is not called `general`.
    assert_eq!(
        default_channel_seats(&su, born.workspace, kometto.id).await,
        1
    );
    assert_eq!(
        welcome_jobs(&su, born.workspace).await,
        1,
        "one first welcome"
    );
    assert_eq!(
        audits(&su, born.workspace, AUDIT_DEFAULT_IDENTITY_SEATED).await,
        1
    );
    let stored = settings(&su, born.workspace).await;
    assert_eq!(stored["team_ai_fast_path"], json!(true), "{stored}");
    assert_eq!(
        stored["team_ai_agent_member_id"],
        json!(kometto.id.to_string())
    );
    assert_eq!(
        stored[SETTINGS_DEFAULT_IDENTITY_KEY],
        json!(kometto.id.to_string())
    );

    // The same seat again (a retry): nothing changes, and it is not mistaken for a collision.
    assert_eq!(
        seat_directly(&app_pool, born.workspace, born.owner).await,
        SeatOutcome::AlreadyPresent
    );
    assert_eq!(agents(&su, born.workspace).await.len(), 1);
    assert_eq!(
        audits(&su, born.workspace, AUDIT_DEFAULT_IDENTITY_SEATED).await,
        1
    );
    assert_eq!(
        audits(&su, born.workspace, AUDIT_DEFAULT_IDENTITY_HANDLE_TAKEN).await,
        0,
        "a retried seat is a no-op, not a handle collision"
    );
    assert_eq!(
        settings(&su, born.workspace).await,
        stored,
        "settings untouched"
    );
    assert_eq!(welcome_jobs(&su, born.workspace).await, 1);

    // No team key: the first welcome is the static line — no model call, no usage row.
    let mock = Arc::new(MockChatProvider::echo());
    worker(mock.clone(), false, false)
        .await
        .drain_once()
        .await
        .expect("drain the welcome");
    assert!(mock.calls().is_empty(), "no model call without a team key");
    assert_eq!(ledger_rows(&su, born.workspace).await, 0);
    assert_eq!(static_lines(&su, born.workspace, kometto.id).await, 1);

    // A plain member reads both values on the roster; nobody else carries them.
    let plain_token = common::login(&http, &base, born.workspace, &plain_email).await;
    for token in [&plain_token, &owner_token] {
        let members = roster(&http, &base, token, born.workspace).await;
        let kometto_row = row(&members, kometto.id);
        assert_eq!(kometto_row["defaultIdentity"], json!(true), "{kometto_row}");
        assert_eq!(kometto_row["asleep"], json!(true), "{kometto_row}");
        for other in members
            .iter()
            .filter(|m| m["id"] != json!(kometto.id.to_string()))
        {
            assert!(other.get("defaultIdentity").is_none(), "{other}");
            assert!(other.get("asleep").is_none(), "{other}");
        }
    }

    // The default-identity key is server-written: a settings PATCH naming it is refused.
    let refused = http
        .patch(format!("{base}/v1/workspaces/{}/settings", born.workspace))
        .bearer_auth(&owner_token)
        .json(&json!({ SETTINGS_DEFAULT_IDENTITY_KEY: Uuid::new_v4().to_string() }))
        .send()
        .await
        .expect("patch settings");
    assert_eq!(refused.status().as_u16(), 400, "not a writable key");
    assert_eq!(
        settings(&su, born.workspace).await,
        stored,
        "settings untouched"
    );

    // Tenant boundary: read from another workspace's scope, the member is not there.
    let elsewhere = seed_claim_pending(&su, "seat-other", "other-owner").await;
    let seen_elsewhere: i64 = with_tenant_tx(&app_pool, elsewhere.workspace, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*)::bigint FROM member WHERE handle = $1 AND workspace_id = $2",
            )
            .bind(DEFAULT_IDENTITY_HANDLE)
            .bind(born.workspace)
            .fetch_one(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("cross-tenant read");
    assert_eq!(seen_elsewhere, 0, "RLS: another tenant sees no row");
    let seen_home: i64 = with_tenant_tx(&app_pool, born.workspace, move |conn| {
        Box::pin(async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*)::bigint FROM member WHERE handle = $1 AND workspace_id = $2",
            )
            .bind(DEFAULT_IDENTITY_HANDLE)
            .bind(born.workspace)
            .fetch_one(&mut *conn)
            .await
            .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("home-tenant read");
    assert_eq!(seen_home, 1, "positive control: its own tenant sees it");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn operator_path_seats_kometto_and_adds_the_first_welcome() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let (home, _operator, operator_email) = seed_existing(&su, "seat-op", "operator-one").await;
    let base = start(
        momo_app_pool().await,
        Server {
            seat: true,
            operator_email: Some(operator_email.clone()),
            env_key: false,
            master_key: false,
        },
    )
    .await;
    let http = reqwest::Client::new();
    let token = common::login(&http, &base, home, &operator_email).await;
    let slug = format!("seat-new-{}", Uuid::new_v4().simple());
    let response = operator_create(&http, &base, &token, &slug).await;
    assert_eq!(response.status().as_u16(), 201);
    let created: Value = response.json().await.expect("create body");
    let workspace = Uuid::parse_str(created["workspaceId"].as_str().expect("id")).expect("uuid");
    let owner: Uuid = sqlx::query_scalar(
        "SELECT member_id FROM workspace_membership WHERE workspace_id = $1 AND role = 'owner'",
    )
    .bind(workspace)
    .fetch_one(&su)
    .await
    .expect("new owner");

    let seated = agents(&su, workspace).await;
    assert_eq!(seated.len(), 1, "{seated:?}");
    assert_eq!(seated[0].display_name, DEFAULT_IDENTITY_DISPLAY_NAME);
    assert_eq!(seated[0].handle, DEFAULT_IDENTITY_HANDLE);
    assert_eq!(seated[0].owner_human_id, Some(owner));
    assert_eq!(default_channel_seats(&su, workspace, seated[0].id).await, 1);
    assert_eq!(
        welcome_jobs(&su, workspace).await,
        1,
        "the trigger this path lacked"
    );
    assert_eq!(
        audits(&su, workspace, AUDIT_DEFAULT_IDENTITY_SEATED).await,
        1
    );

    // No team key: the new owner's first welcome costs no model call and no usage row.
    let mock = Arc::new(MockChatProvider::echo());
    worker(mock.clone(), false, false)
        .await
        .drain_once()
        .await
        .expect("drain the welcome");
    assert!(mock.calls().is_empty());
    assert_eq!(ledger_rows(&su, workspace).await, 0);
    assert_eq!(static_lines(&su, workspace, seated[0].id).await, 1);

    // The same request twice: the slug is taken, and the workspace still has one member.
    let again = operator_create(&http, &base, &token, &slug).await;
    assert_eq!(again.status().as_u16(), 409);
    assert_eq!(agents(&su, workspace).await.len(), 1);
    assert_eq!(welcome_jobs(&su, workspace).await, 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_creator_holding_the_handle_keeps_it_and_nothing_is_seated() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let (home, _operator, operator_email) =
        seed_existing(&su, "seat-taken", DEFAULT_IDENTITY_HANDLE).await;
    let base = start(
        momo_app_pool().await,
        Server {
            seat: true,
            operator_email: Some(operator_email.clone()),
            env_key: false,
            master_key: false,
        },
    )
    .await;
    let http = reqwest::Client::new();
    let token = common::login(&http, &base, home, &operator_email).await;
    let response = operator_create(
        &http,
        &base,
        &token,
        &format!("seat-taken-{}", Uuid::new_v4().simple()),
    )
    .await;
    assert_eq!(
        response.status().as_u16(),
        201,
        "the workspace is still made"
    );
    let created: Value = response.json().await.expect("create body");
    let workspace = Uuid::parse_str(created["workspaceId"].as_str().expect("id")).expect("uuid");

    assert!(agents(&su, workspace).await.is_empty(), "nobody is seated");
    let owner_handle: String = sqlx::query_scalar(
        "SELECT m.handle FROM member m JOIN workspace_membership wm \
             ON wm.member_id = m.id AND wm.workspace_id = m.workspace_id \
          WHERE m.workspace_id = $1 AND wm.role = 'owner'",
    )
    .bind(workspace)
    .fetch_one(&su)
    .await
    .expect("owner handle");
    assert_eq!(
        owner_handle, DEFAULT_IDENTITY_HANDLE,
        "the person keeps the handle"
    );
    assert_eq!(
        audits(&su, workspace, AUDIT_DEFAULT_IDENTITY_HANDLE_TAKEN).await,
        1
    );
    assert_eq!(
        audits(&su, workspace, AUDIT_DEFAULT_IDENTITY_SEATED).await,
        0
    );
    let stored = settings(&su, workspace).await;
    assert!(
        stored.get(SETTINGS_DEFAULT_IDENTITY_KEY).is_none(),
        "{stored}"
    );
    assert!(stored.get("team_ai_fast_path").is_none(), "{stored}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_switch_off_and_on_brings_back_the_same_member() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let born = seed_claim_pending(&su, "seat-switch", "switch-owner").await;
    let base = start(
        momo_app_pool().await,
        Server {
            seat: true,
            operator_email: None,
            env_key: false,
            master_key: false,
        },
    )
    .await;
    let http = reqwest::Client::new();
    let claimed = claim(&http, &base, &born.token).await;
    let token = claimed["accessToken"]
        .as_str()
        .expect("access token")
        .to_string();
    let before = agents(&su, born.workspace).await;
    assert_eq!(before.len(), 1);
    let kometto = before[0].id;

    patch_settings(
        &http,
        &base,
        &token,
        born.workspace,
        json!({"team_ai_fast_path": false}),
    )
    .await;
    let paused: bool = sqlx::query_scalar(
        "SELECT COALESCE(paused, false) FROM agent_profile \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(born.workspace)
    .bind(kometto)
    .fetch_one(&su)
    .await
    .expect("paused flag");
    assert!(paused, "off stops it");

    patch_settings(
        &http,
        &base,
        &token,
        born.workspace,
        json!({"team_ai_fast_path": true}),
    )
    .await;
    let after = agents(&su, born.workspace).await;
    assert_eq!(after, before, "on brings back the same member, no new one");
    let members = roster(&http, &base, &token, born.workspace).await;
    assert_eq!(row(&members, kometto)["defaultIdentity"], json!(true));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_instance_that_declines_seats_nobody_and_behaves_as_before() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let born = seed_claim_pending(&su, "seat-off", "off-owner").await;
    let (home, _operator, operator_email) = seed_existing(&su, "seat-off-op", "operator-off").await;
    let base = start(
        momo_app_pool().await,
        Server {
            seat: false,
            operator_email: Some(operator_email.clone()),
            env_key: false,
            master_key: false,
        },
    )
    .await;
    let http = reqwest::Client::new();
    claim(&http, &base, &born.token).await;
    assert!(agents(&su, born.workspace).await.is_empty());
    assert_eq!(welcome_jobs(&su, born.workspace).await, 0);
    assert_eq!(
        audits(&su, born.workspace, AUDIT_DEFAULT_IDENTITY_SEATED).await,
        0
    );
    assert_eq!(settings(&su, born.workspace).await, json!({}));

    let token = common::login(&http, &base, home, &operator_email).await;
    let response = operator_create(
        &http,
        &base,
        &token,
        &format!("seat-off-{}", Uuid::new_v4().simple()),
    )
    .await;
    assert_eq!(response.status().as_u16(), 201);
    let created: Value = response.json().await.expect("create body");
    let workspace = Uuid::parse_str(created["workspaceId"].as_str().expect("id")).expect("uuid");
    assert!(agents(&su, workspace).await.is_empty());
    assert_eq!(
        welcome_jobs(&su, workspace).await,
        0,
        "no trigger, as before"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn old_workspaces_are_left_as_they_were() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let app_pool = momo_app_pool().await;
    let (plain, plain_owner, _plain_email) = seed_existing(&su, "seat-old-a", "old-a-owner").await;
    let (helper_ws, helper_owner, helper_email) =
        seed_existing(&su, "seat-old-b", "old-b-owner").await;
    let base = start(
        app_pool.clone(),
        Server {
            seat: true,
            operator_email: None,
            env_key: false,
            master_key: false,
        },
    )
    .await;
    let http = reqwest::Client::new();

    // B turned the helper on before this change.
    let helper_token = common::login(&http, &base, helper_ws, &helper_email).await;
    patch_settings(
        &http,
        &base,
        &helper_token,
        helper_ws,
        json!({"team_ai_fast_path": true}),
    )
    .await;
    let helper_before = agents(&su, helper_ws).await;
    let settings_before = settings(&su, helper_ws).await;
    assert_eq!(helper_before.len(), 1);
    assert_eq!(helper_before[0].display_name, TEAM_AI_DISPLAY_NAME);
    assert_eq!(helper_before[0].handle, TEAM_AI_HANDLE);

    // Whatever reaches the seat for an old workspace leaves it alone.
    assert_eq!(
        seat_directly(&app_pool, helper_ws, helper_owner).await,
        SeatOutcome::AlreadyPresent
    );
    assert_eq!(
        agents(&su, helper_ws).await,
        helper_before,
        "member count and name unchanged"
    );
    assert_eq!(
        settings(&su, helper_ws).await,
        settings_before,
        "settings unchanged"
    );
    let members = roster(&http, &base, &helper_token, helper_ws).await;
    assert!(
        members.iter().all(|m| m.get("defaultIdentity").is_none()),
        "a switch-made helper is not the default identity"
    );

    // A: its owner goes through the changed claim handler (a password reset, not a bootstrap)
    // and reads the roster: nobody is seated, nothing is queued, the settings stay empty.
    let reset = mint_owner_claim_token().expect("entropy");
    sqlx::query(
        "INSERT INTO credential_claim (workspace_id, member_id, token_hash, expires_at, kind) \
         VALUES ($1, $2, digest($3::text, 'sha256'), now() + interval '1 hour', 'password_reset')",
    )
    .bind(plain)
    .bind(plain_owner)
    .bind(&reset)
    .execute(&su)
    .await
    .expect("seed a reset claim");
    let reset_claim = claim(&http, &base, &reset).await;
    let plain_token = reset_claim["accessToken"]
        .as_str()
        .expect("access token")
        .to_string();
    roster(&http, &base, &plain_token, plain).await;
    assert!(
        agents(&su, plain).await.is_empty(),
        "no member appears on an old workspace"
    );
    assert_eq!(settings(&su, plain).await, json!({}));
    assert_eq!(welcome_jobs(&su, plain).await, 0);
    // The switch still makes today's helper.
    patch_settings(
        &http,
        &base,
        &plain_token,
        plain,
        json!({"team_ai_fast_path": true}),
    )
    .await;
    let switched = agents(&su, plain).await;
    assert_eq!(switched.len(), 1);
    assert_eq!(
        switched[0].display_name, TEAM_AI_DISPLAY_NAME,
        "today's name"
    );
    assert_eq!(switched[0].handle, TEAM_AI_HANDLE, "today's handle");
    assert_eq!(switched[0].owner_human_id, Some(plain_owner));
    assert_eq!(audits(&su, plain, AUDIT_DEFAULT_IDENTITY_SEATED).await, 0);
}

/// Where the team key comes from in one round of [`asleep_agrees_with_the_workers_static_line_verdict`].
#[derive(Debug, Clone, Copy)]
enum KeySource {
    None,
    Env,
    StoredLink,
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn asleep_agrees_with_the_workers_static_line_verdict() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    for source in [KeySource::None, KeySource::Env, KeySource::StoredLink] {
        let su = superuser_pool().await;
        clean_instance(&su).await;
        let stored_link = matches!(source, KeySource::StoredLink);
        let env_key = matches!(source, KeySource::Env);
        let (home, _operator, operator_email) =
            seed_existing(&su, "seat-verdict-op", "verdict-operator").await;
        let born = seed_claim_pending(&su, "seat-verdict", "verdict-owner").await;
        let base = start(
            momo_app_pool().await,
            Server {
                seat: true,
                operator_email: Some(operator_email.clone()),
                env_key,
                master_key: stored_link,
            },
        )
        .await;
        let http = reqwest::Client::new();
        if stored_link {
            // The operator saves the team key, as the AI screen does.
            let operator_token = common::login(&http, &base, home, &operator_email).await;
            let response = http
                .put(format!("{base}/v1/provider/link"))
                .bearer_auth(&operator_token)
                .json(&json!({
                    "baseUrl": "https://api.example.com/v1",
                    "bearer": LINK_BEARER,
                    "mode": "external-hermes",
                }))
                .send()
                .await
                .expect("store the team key");
            assert_eq!(response.status().as_u16(), 200, "{source:?}: key stored");
        }
        let claimed = claim(&http, &base, &born.token).await;
        let token = claimed["accessToken"]
            .as_str()
            .expect("access token")
            .to_string();
        let kometto = agents(&su, born.workspace).await[0].id;
        let asleep = row(&roster(&http, &base, &token, born.workspace).await, kometto)["asleep"]
            .as_bool()
            .expect("the server could decide");

        let mock = Arc::new(MockChatProvider::echo());
        worker(mock, env_key, stored_link)
            .await
            .drain_once()
            .await
            .expect("drain the welcome");
        let went_static = static_lines(&su, born.workspace, kometto).await == 1;
        assert_eq!(
            asleep, went_static,
            "{source:?}: the roster and the worker's welcome gate disagree"
        );
        assert_eq!(
            asleep,
            matches!(source, KeySource::None),
            "{source:?}: only the round with no key at all is asleep"
        );
        // The stored key is instance-global: take it away before the next round (and test).
        clean_instance(&su).await;
    }
}
