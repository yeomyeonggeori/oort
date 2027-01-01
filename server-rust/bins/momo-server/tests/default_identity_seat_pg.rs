//! #6772 — a new workspace seats the default identity (코메토 · `cometto`).
//!
//! The two places a workspace is born — the instance's first owner claiming their account
//! (`POST /v1/claim`, owner bootstrap) and the instance operator's `POST /v1/workspaces` — end
//! with exactly one team AI member, seated in the default channel, and one first-welcome job for
//! the first owner. An existing workspace, an instance that declined (`MOMO_DEFAULT_IDENTITY_SEAT`)
//! and a creator who already holds the handle are left as they were.
//!
//! | test | the line that turns it red |
//! |---|---|
//! | `claim_path_seats_one_cometto_…` | the seat call in `claim.rs`; the `team_ai_already_decided` guard (a second seat writes a handle-taken audit row); `ensure_agent_in_general_in_tx` in the seat; the static-line verdict (`asleep`); the keyless welcome not being 정해진 말 A1 with its mark (#6773 — also in `operator_path_…`) |
//! | `operator_path_seats_cometto_…` | the seat or the welcome enqueue in `workspaces.rs` |
//! | `a_creator_holding_the_handle_…` | the handle check in `seat_default_identity_in_tx` |
//! | `the_switch_off_and_on_…` | `enable_in_tx` creating a new member instead of reusing the stored one |
//! | `an_instance_that_declines_…` | the `default_identity_seat_enabled` gate in either route |
//! | `old_workspaces_are_left_as_they_were` | the `team_ai_already_decided` guard (an old helper workspace gains a second team AI) |
//! | `asleep_agrees_with_the_worker_…` | `team_key_opens` drifting from the worker's gate (static = the worker said A1); the seat-time verdict write in `claim.rs` |
//! | `the_roster_reads_the_recorded_verdict_…` | the roster deciding `asleep` from the live key row again (a member, a guest and an agent token all read the stored value); `record_team_key_opens_in_tx` writing on a workspace without a default identity |
//! | `a_failed_seat_rolls_back_the_seat_alone_…` | `?` on the seat instead of the savepoint guard (the claim / the create fails); dropping the `ROLLBACK TO SAVEPOINT` (the transaction is aborted and the claim fails) |
//! | `a_creator_holding_the_handle_…` (`Cometto`) | comparing the handle without folding case |
//! | `an_admin_seats_one_cometto_however_often_…` (#8164) | the already-seated branch of `summon_default_identity_in_tx` (a later press writes again) |
//! | `the_team_ai_already_there_becomes_cometto` (#8164) | creating a member instead of adopting the stored one; renaming a team's own name or a team AI with its own photo |
//! | `a_stopped_or_removed_team_ai_is_asked_about_first` (#8164) | dropping the `confirmed` gate (the first press brings it back) |
//! | `a_stopped_or_removed_team_ai_is_asked_about_first` (#8164 M1) | dropping `revoke_standing_grants_in_tx` (a removed team AI comes back still allowed) |
//! | `only_an_owner_or_admin_person_seats_it` (#8164) | `is_workspace_admin` in `default_identity.rs` (a member, a guest and a non-admin operator get 200) |
//! | `a_password_installed_server_seats_once_at_its_first_boot` (#8164) | seating without the marker (an old server gains one); dropping the token check in `bootstrap_owner_if_absent.sql` |
//!
//! The roster's `asleep` is a read of `workspace.settings` (the verdict recorded when the default
//! identity was seated); it opens no key row and calls no provider.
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
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_password, resolve_psql,
    role_pool, superuser_pool, test_lock,
};
use momo_workspace_actions::cometto_scripted::COMETTO_SCRIPTED_SOURCE;
use momo_workspace_actions::team_ai::{
    record_team_key_opens_in_tx, seat_default_identity_in_tx, SeatOutcome,
    AUDIT_DEFAULT_IDENTITY_ADOPTED, AUDIT_DEFAULT_IDENTITY_HANDLE_TAKEN,
    AUDIT_DEFAULT_IDENTITY_RETURNED, AUDIT_DEFAULT_IDENTITY_SEATED,
    AUDIT_DEFAULT_IDENTITY_SEAT_FAILED, DEFAULT_IDENTITY_DISPLAY_NAME, DEFAULT_IDENTITY_HANDLE,
    LEGACY_TEAM_AI_DISPLAY_NAME, SETTINGS_DEFAULT_IDENTITY_KEY, SETTINGS_FIRST_SEAT_PENDING_KEY,
    SETTINGS_KEY_OPENS_KEY, TEAM_AI_DISPLAY_NAME, TEAM_AI_HANDLE,
};
use serde_json::{json, Value};
use uuid::Uuid;

const CLAIM_PASSWORD: &str = "default-identity-claim-password";
const CONFIGURED_BEARER: &str = "sk-abcdefghijklmnopqrstuvwxyz012345";
/// The old one-line provider-required welcome. The default identity no longer says it (#6773): with
/// no key it greets from the closed list instead (ADR-0201 KM6-8 · KM6-10, 정해진 말 A1).
const PROVIDER_REQUIRED_BODY: &str = "AI 화면에서 연결하고 돌아오면 시작해요";
/// 정해진 말 A1 (the first owner's greeting) with the seated name 「코메토」, typed out by hand — not
/// rendered from the list — so a changed letter on either side turns these rounds red.
const SCRIPTED_A1_BODY: &str =
    "안녕하세요, 코메토예요. 지금은 AI가 없어서 정해진 말만 할 수 있고, AI를 붙이면 그때부터 직접 답해요.";
/// The A1 word key (`props.scripted.key`).
const SCRIPTED_A1_KEY: &str = "cometto.scripted.greetingFirstOwner";
const MASTER_KEY: &str = "default-identity-provider-master-key";
const LINK_BEARER: &str = "sk-live-default-identity-9f2c4a";

struct Server {
    seat: bool,
    operator_email: Option<String>,
    env_key: bool,
    /// Whether the worker seal door has the same test key as [`worker`].
    master_key: bool,
}

async fn start(pool: PgPool, server: Server) -> String {
    let state = state_for(pool, &server);
    // The team key is sealed by the worker's seal door since #6665; with no sealer attached the
    // save answers 503 `model_vault_sealer_unavailable`. Attached only when `master_key` is set.
    serve_state_with_connect_info(
        common::with_real_worker_sealer(state, server.master_key.then_some(MASTER_KEY)).await,
    )
    .await
}

fn state_for(pool: PgPool, server: &Server) -> AppState {
    let mut env_provider = momo_settings::ProviderConfig::default();
    if server.env_key {
        env_provider.bearer = CONFIGURED_BEARER.to_string();
    }
    AppState::new(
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
        env_provider,
        platform_admin_emails: server
            .operator_email
            .iter()
            .map(|email| email.to_ascii_lowercase())
            .collect(),
        environment: "local".to_string(),
    })
    .with_default_identity_seat_enabled(server.seat)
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

/// The old one-line welcome by `agent` — 0 since #6773.
async fn old_static_lines(su: &PgPool, workspace: Uuid, agent: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM message \
          WHERE workspace_id = $1 AND author_member_id = $2 AND body = $3",
    )
    .bind(workspace)
    .bind(agent)
    .bind(PROVIDER_REQUIRED_BODY)
    .fetch_one(su)
    .await
    .expect("count old static lines")
}

/// The keyless first welcome as the default identity now says it: `agent`'s own `text` message
/// whose body is A1 letter for letter, carrying the scripted mark (`props.source` and
/// `props.scripted` line A1 · its key · the seated name as `{self}`), addressed to `owner`.
async fn scripted_a1_lines(su: &PgPool, workspace: Uuid, agent: Uuid, owner: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM message \
          WHERE workspace_id = $1 AND author_member_id = $2 AND type = 'text' \
            AND body = $3 \
            AND props->>'source' = $4 \
            AND props->'scripted'->>'line' = 'A1' \
            AND props->'scripted'->>'key' = $5 \
            AND props->'scripted'->'params'->>'self' = $6 \
            AND props->>'author_member_id' = $7",
    )
    .bind(workspace)
    .bind(agent)
    .bind(SCRIPTED_A1_BODY)
    .bind(COMETTO_SCRIPTED_SOURCE)
    .bind(SCRIPTED_A1_KEY)
    .bind(DEFAULT_IDENTITY_DISPLAY_NAME)
    .bind(owner.to_string())
    .fetch_one(su)
    .await
    .expect("count scripted A1 lines")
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
async fn claim_path_seats_one_cometto_in_the_default_channel_and_queues_one_welcome() {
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

    assert_initial_memory_default(&su, born.workspace).await;
    // One team AI member, the default identity, owned by the first owner.
    let seated = agents(&su, born.workspace).await;
    assert_eq!(seated.len(), 1, "exactly one agent: {seated:?}");
    let cometto = &seated[0];
    assert_eq!(cometto.display_name, DEFAULT_IDENTITY_DISPLAY_NAME);
    assert_eq!(cometto.handle, DEFAULT_IDENTITY_HANDLE);
    assert_eq!(cometto.owner_human_id, Some(born.owner));
    // Found by the default-channel mark: the seeded channel is not called `general`.
    assert_eq!(
        default_channel_seats(&su, born.workspace, cometto.id).await,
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
        json!(cometto.id.to_string())
    );
    assert_eq!(
        stored[SETTINGS_DEFAULT_IDENTITY_KEY],
        json!(cometto.id.to_string())
    );
    // The first verdict, recorded after the claim committed: no key on this server.
    assert_eq!(stored[SETTINGS_KEY_OPENS_KEY], json!(false), "{stored}");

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
    // #6773: the default identity greets the first owner from the closed list (정해진 말 A1), not
    // with the old one line (ADR-0201 KM6-8 · KM6-10).
    assert_eq!(
        scripted_a1_lines(&su, born.workspace, cometto.id, born.owner).await,
        1,
        "the keyless first welcome is 정해진 말 A1, marked"
    );
    assert_eq!(
        old_static_lines(&su, born.workspace, cometto.id).await,
        0,
        "the old one-line welcome is gone"
    );

    // A plain member reads both values on the roster; nobody else carries them.
    let plain_token = common::login(&http, &base, born.workspace, &plain_email).await;
    for token in [&plain_token, &owner_token] {
        let members = roster(&http, &base, token, born.workspace).await;
        let cometto_row = row(&members, cometto.id);
        assert_eq!(cometto_row["defaultIdentity"], json!(true), "{cometto_row}");
        assert_eq!(cometto_row["asleep"], json!(true), "{cometto_row}");
        for other in members
            .iter()
            .filter(|m| m["id"] != json!(cometto.id.to_string()))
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
async fn operator_path_seats_cometto_and_adds_the_first_welcome() {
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

    assert_initial_memory_default(&su, workspace).await;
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
    // The first verdict, recorded after the create committed: no key on this server.
    assert_eq!(
        settings(&su, workspace).await[SETTINGS_KEY_OPENS_KEY],
        json!(false)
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
    // #6773: 정해진 말 A1 to the new owner, never the old one line.
    assert_eq!(
        scripted_a1_lines(&su, workspace, seated[0].id, owner).await,
        1,
        "the keyless first welcome is 정해진 말 A1, marked"
    );
    assert_eq!(old_static_lines(&su, workspace, seated[0].id).await, 0);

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
    // `Cometto` and `COMETTO` are written straight into the table (the join rule would refuse
    // them): the seat folds case, so a look-alike handle is a collision too.
    for holder_handle in [DEFAULT_IDENTITY_HANDLE, "Cometto", "COMETTO"] {
        let su = superuser_pool().await;
        clean_instance(&su).await;
        let (home, _operator, operator_email) =
            seed_existing(&su, "seat-taken", holder_handle).await;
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
            "{holder_handle}: the workspace is still made"
        );
        let created: Value = response.json().await.expect("create body");
        let workspace =
            Uuid::parse_str(created["workspaceId"].as_str().expect("id")).expect("uuid");

        assert!(
            agents(&su, workspace).await.is_empty(),
            "{holder_handle}: nobody is seated"
        );
        let owner_handle: String = sqlx::query_scalar(
            "SELECT m.handle FROM member m JOIN workspace_membership wm \
                 ON wm.member_id = m.id AND wm.workspace_id = m.workspace_id \
              WHERE m.workspace_id = $1 AND wm.role = 'owner'",
        )
        .bind(workspace)
        .fetch_one(&su)
        .await
        .expect("owner handle");
        assert_eq!(owner_handle, holder_handle, "the person keeps the handle");
        assert_eq!(
            audits(&su, workspace, AUDIT_DEFAULT_IDENTITY_HANDLE_TAKEN).await,
            1,
            "{holder_handle}"
        );
        assert_eq!(
            audits(&su, workspace, AUDIT_DEFAULT_IDENTITY_SEATED).await,
            0,
            "{holder_handle}"
        );
        let stored = settings(&su, workspace).await;
        assert!(
            stored.get(SETTINGS_DEFAULT_IDENTITY_KEY).is_none(),
            "{stored}"
        );
        assert!(stored.get("team_ai_fast_path").is_none(), "{stored}");
        assert!(stored.get(SETTINGS_KEY_OPENS_KEY).is_none(), "{stored}");
    }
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
    let cometto = before[0].id;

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
    .bind(cometto)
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
    assert_eq!(row(&members, cometto)["defaultIdentity"], json!(true));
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
    let helper = agents(&su, helper_ws).await[0].id;
    give_the_name_from_before_8097(&su, helper_ws, helper).await;
    let helper_before = agents(&su, helper_ws).await;
    let settings_before = settings(&su, helper_ws).await;
    assert_eq!(helper_before.len(), 1);
    assert_eq!(helper_before[0].display_name, LEGACY_TEAM_AI_DISPLAY_NAME);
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
        let cometto = agents(&su, born.workspace).await[0].id;
        let asleep = row(&roster(&http, &base, &token, born.workspace).await, cometto)["asleep"]
            .as_bool()
            .expect("the server could decide");

        let mock = Arc::new(MockChatProvider::echo());
        worker(mock, env_key, stored_link)
            .await
            .drain_once()
            .await
            .expect("drain the welcome");
        // Went static = the worker greeted from the closed list (정해진 말 A1, #6773) instead of
        // asking the model. The old one line is said on no round.
        let went_static = scripted_a1_lines(&su, born.workspace, cometto, born.owner).await == 1;
        assert_eq!(
            old_static_lines(&su, born.workspace, cometto).await,
            0,
            "{source:?}: the old one-line welcome is gone"
        );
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

async fn default_channel(su: &PgPool, workspace: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT id FROM channel WHERE workspace_id = $1 AND is_default")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("the default channel")
}

async fn join_channel(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member') ON CONFLICT DO NOTHING",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("join the channel");
}

/// An agent bearer for `agent` (the shape `roster_suspended_admin_view_pg` uses).
async fn agent_bearer(su: &PgPool, workspace: Uuid, agent: Uuid) -> String {
    let bearer = momo_auth::mint_agent_bearer(workspace).expect("mint agent bearer");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), \
                 ARRAY['agent:runs:callback'], 'seat-6772')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&bearer)
    .execute(su)
    .await
    .expect("seed agent bearer");
    bearer
}

async fn set_recorded_verdict(su: &PgPool, workspace: Uuid, value: Option<Value>) {
    let statement = match value {
        Some(_) => "UPDATE workspace SET settings = settings || jsonb_build_object($2::text, $3::jsonb) WHERE id = $1",
        None => "UPDATE workspace SET settings = settings - $2::text WHERE id = $1",
    };
    sqlx::query(statement)
        .bind(workspace)
        .bind(SETTINGS_KEY_OPENS_KEY)
        .bind(value.unwrap_or(Value::Null))
        .execute(su)
        .await
        .expect("set the recorded verdict");
}

/// The security review r1 of #6772: the roster reads the **recorded** verdict and never opens the
/// key row on a reader's request. After the seat records `false` (no key on this server), the
/// recorded value is flipped by hand while the real key stays absent: the owner, a member and a
/// guest who shares the default channel all read the flipped value (the default identity's own
/// agent bearer is refused before the roster query). A roster that judged the live key again would
/// still say `asleep: true` and turn this red.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_roster_reads_the_recorded_verdict_for_every_viewer() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let app_pool = momo_app_pool().await;
    let born = seed_claim_pending(&su, "seat-recorded", "recorded-owner").await;
    let (_member, member_email) =
        seed_person(&su, born.workspace, "recorded-member", "member").await;
    let (guest, guest_email) = seed_person(&su, born.workspace, "recorded-guest", "guest").await;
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
    let cometto = agents(&su, born.workspace).await[0].id;
    let channel = default_channel(&su, born.workspace).await;
    join_channel(&su, born.workspace, channel, guest).await;
    let member_token = common::login(&http, &base, born.workspace, &member_email).await;
    let guest_token = common::login(&http, &base, born.workspace, &guest_email).await;
    // The default identity's own agent bearer: refused before the roster query (the agent door's
    // allow-list), so no agent request reaches the read at all.
    let agent_token = agent_bearer(&su, born.workspace, cometto).await;
    let agent_read = http
        .get(format!("{base}/v1/workspaces/{}/roster", born.workspace))
        .bearer_auth(&agent_token)
        .send()
        .await
        .expect("roster as an agent");
    assert_eq!(
        agent_read.status().as_u16(),
        403,
        "the agent door does not reach the roster"
    );
    let viewers = [
        ("owner", owner_token.as_str()),
        ("member", member_token.as_str()),
        ("guest", guest_token.as_str()),
    ];
    let read_asleep = |viewer: &'static str, token: String| {
        let http = http.clone();
        let base = base.clone();
        async move {
            let response = http
                .get(format!("{base}/v1/workspaces/{}/roster", born.workspace))
                .bearer_auth(&token)
                .send()
                .await
                .expect("roster");
            let status = response.status().as_u16();
            let body: Value = response.json().await.unwrap_or(Value::Null);
            assert_eq!(status, 200, "{viewer}: roster read {body}");
            let members = body["members"].as_array().expect("members").clone();
            let cometto_row = row(&members, cometto).clone();
            assert_eq!(
                cometto_row["defaultIdentity"],
                json!(true),
                "the viewer sees the default identity's row: {cometto_row}"
            );
            cometto_row.get("asleep").cloned()
        }
    };

    // The seat recorded the first verdict: no key on this server.
    assert_eq!(
        settings(&su, born.workspace).await[SETTINGS_KEY_OPENS_KEY],
        json!(false)
    );
    for (viewer, token) in viewers {
        assert_eq!(
            read_asleep(viewer, token.to_string()).await,
            Some(json!(true)),
            "{viewer}: recorded false"
        );
    }

    // The recorded value moves; the real key does not (still none). Every viewer follows the record.
    set_recorded_verdict(&su, born.workspace, Some(json!(true))).await;
    for (viewer, token) in viewers {
        assert_eq!(
            read_asleep(viewer, token.to_string()).await,
            Some(json!(false)),
            "{viewer}: the roster reads the record, not the key row"
        );
    }
    // Not a boolean, or no record: no `asleep` at all.
    for value in [Some(json!("true")), Some(json!(1)), None] {
        set_recorded_verdict(&su, born.workspace, value.clone()).await;
        for (viewer, token) in viewers {
            assert_eq!(
                read_asleep(viewer, token.to_string()).await,
                None,
                "{viewer}: {value:?} is no verdict"
            );
        }
    }

    // The writer: writes on the default identity's workspace, only when the value changes.
    let ws = born.workspace;
    let write = |pool: PgPool, workspace: Uuid, opens: bool| async move {
        with_tenant_tx(&pool, workspace, move |conn| {
            Box::pin(async move { record_team_key_opens_in_tx(conn, workspace, opens).await })
        })
        .await
        .expect("record the verdict")
    };
    assert!(
        write(app_pool.clone(), ws, true).await,
        "absent -> true is a write"
    );
    assert!(
        !write(app_pool.clone(), ws, true).await,
        "the same value is not rewritten"
    );
    assert!(
        write(app_pool.clone(), ws, false).await,
        "true -> false is a write"
    );
    assert_eq!(
        settings(&su, ws).await[SETTINGS_KEY_OPENS_KEY],
        json!(false)
    );
    // A workspace without a default identity (every workspace born before #6772) gains nothing.
    let (old, _old_owner, _old_email) = seed_existing(&su, "seat-recorded-old", "old-owner").await;
    assert!(
        !write(app_pool.clone(), old, false).await,
        "no default identity, no write"
    );
    assert_eq!(settings(&su, old).await, json!({}));

    // Server-written: a settings PATCH naming the key is refused and changes nothing.
    let before = settings(&su, ws).await;
    let refused = http
        .patch(format!("{base}/v1/workspaces/{ws}/settings"))
        .bearer_auth(&owner_token)
        .json(&json!({ SETTINGS_KEY_OPENS_KEY: true }))
        .send()
        .await
        .expect("patch settings");
    assert_eq!(refused.status().as_u16(), 400, "not a writable key");
    assert_eq!(settings(&su, ws).await, before, "settings untouched");
}

const SEAT_FAILURE_SLUG_PREFIX: &str = "seat-fail-";

/// Make the seat fail late — after the member, its profile and the settings keys are written —
/// for workspaces whose slug starts with [`SEAT_FAILURE_SLUG_PREFIX`] only, so a leaked trigger
/// is inert for every other test.
async fn install_seat_failure(su: &PgPool) {
    remove_seat_failure(su).await;
    sqlx::query(&format!(
        "CREATE FUNCTION test_seat_failure() RETURNS trigger LANGUAGE plpgsql \
           SECURITY DEFINER SET search_path = pg_catalog, public AS $f$ \
         BEGIN \
           IF EXISTS (SELECT 1 FROM public.workspace w \
                       WHERE w.id = NEW.workspace_id AND w.slug LIKE '{SEAT_FAILURE_SLUG_PREFIX}%') THEN \
             RAISE EXCEPTION 'seat failure for a test' USING ERRCODE = 'P0001'; \
           END IF; \
           RETURN NEW; \
         END $f$"
    ))
    .execute(su)
    .await
    .expect("create the failure function");
    sqlx::query(
        "CREATE TRIGGER test_seat_failure_trg BEFORE INSERT ON member_handle_alias \
         FOR EACH ROW EXECUTE FUNCTION test_seat_failure()",
    )
    .execute(su)
    .await
    .expect("create the failure trigger");
}

async fn remove_seat_failure(su: &PgPool) {
    sqlx::query("DROP TRIGGER IF EXISTS test_seat_failure_trg ON member_handle_alias")
        .execute(su)
        .await
        .expect("drop the failure trigger");
    sqlx::query("DROP FUNCTION IF EXISTS test_seat_failure()")
        .execute(su)
        .await
        .expect("drop the failure function");
}

async fn aliases(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*)::bigint FROM member_handle_alias WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("count aliases")
}

/// ADR-0201 증보 #6774 P22: a database error while seating rolls back the seat alone. The first
/// owner still gets the account (the claim answers 200 and the token works) and the operator's new
/// workspace is still created; neither has a team AI, a `team_ai_*` setting or an alias, and one
/// failure audit row says why.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_failed_seat_rolls_back_the_seat_alone_and_the_account_is_still_made() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let (home, _operator, operator_email) =
        seed_existing(&su, "seat-failure-home", "failure-operator").await;
    let born = seed_claim_pending(&su, "seat-fail-claim", "failure-owner").await;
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
    let operator_token = common::login(&http, &base, home, &operator_email).await;
    let slug = format!("{SEAT_FAILURE_SLUG_PREFIX}op-{}", Uuid::new_v4().simple());

    // Both requests under the failure, then the trigger goes, then the verdicts — so a red run
    // leaves nothing behind in the database.
    install_seat_failure(&su).await;
    let claim_response = http
        .post(format!("{base}/v1/claim"))
        .json(&json!({ "token": born.token, "password": CLAIM_PASSWORD }))
        .send()
        .await
        .expect("claim");
    let claim_status = claim_response.status().as_u16();
    let claimed: Value = claim_response.json().await.unwrap_or(Value::Null);
    let create_response = operator_create(&http, &base, &operator_token, &slug).await;
    let create_status = create_response.status().as_u16();
    let created: Value = create_response.json().await.unwrap_or(Value::Null);
    remove_seat_failure(&su).await;

    // The claim path: the account is made, the seat is not.
    assert_eq!(claim_status, 200, "the claim succeeds: {claimed}");
    let owner_token = claimed["accessToken"]
        .as_str()
        .expect("access token")
        .to_string();
    roster(&http, &base, &owner_token, born.workspace).await;
    assert!(
        agents(&su, born.workspace).await.is_empty(),
        "the seat was rolled back"
    );
    assert_eq!(
        settings(&su, born.workspace).await,
        json!({}),
        "no team_ai_* setting"
    );
    assert_eq!(aliases(&su, born.workspace).await, 0);
    assert_eq!(
        audits(&su, born.workspace, "owner.claim").await,
        1,
        "the claim committed"
    );
    assert_eq!(
        audits(&su, born.workspace, AUDIT_DEFAULT_IDENTITY_SEAT_FAILED).await,
        1
    );
    assert_eq!(
        audits(&su, born.workspace, AUDIT_DEFAULT_IDENTITY_SEATED).await,
        0
    );
    let password_set: bool =
        sqlx::query_scalar("SELECT password_hash IS NOT NULL FROM human WHERE member_id = $1")
            .bind(born.owner)
            .fetch_one(&su)
            .await
            .expect("owner password");
    assert!(password_set, "the first owner has an account");

    // The operator path: the workspace is made, the seat is not.
    assert_eq!(
        create_status, 201,
        "the workspace is still created: {created}"
    );
    let workspace = Uuid::parse_str(created["workspaceId"].as_str().expect("id")).expect("uuid");
    assert!(agents(&su, workspace).await.is_empty());
    assert_eq!(settings(&su, workspace).await, json!({}));
    assert_eq!(aliases(&su, workspace).await, 0);
    assert_eq!(audits(&su, workspace, "workspace.created").await, 1);
    assert_eq!(
        audits(&su, workspace, AUDIT_DEFAULT_IDENTITY_SEAT_FAILED).await,
        1
    );
    let detail: Value =
        sqlx::query_scalar("SELECT detail FROM audit_log WHERE workspace_id = $1 AND action = $2")
            .bind(workspace)
            .bind(AUDIT_DEFAULT_IDENTITY_SEAT_FAILED)
            .fetch_one(&su)
            .await
            .expect("failure audit detail");
    assert!(
        !detail.to_string().contains("seat failure for a test"),
        "no error text in the audit row: {detail}"
    );
    // Without a seated speaker the welcome finds nobody to speak: no job, as before #6772 (the
    // same as a taken handle).
    assert_eq!(welcome_jobs(&su, workspace).await, 0);
    assert_eq!(welcome_jobs(&su, born.workspace).await, 0);
}

// ---------------------------------------------------------------------------
// #8164 — a workspace that already exists, and a server installed with a password
// ---------------------------------------------------------------------------

const NO_KEY: Server = Server {
    seat: true,
    operator_email: None,
    env_key: false,
    master_key: false,
};
/// 정해진 말 A3 (called with no AI), typed out by hand.
const SCRIPTED_A3_BODY: &str =
    "아직 AI가 없어서 답을 지어내지 않을게요. AI를 붙이면 그때 답할 수 있어요.";

async fn summon(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    workspace: Uuid,
    body: Value,
) -> (u16, Value) {
    let response = http
        .post(format!("{base}/v1/workspaces/{workspace}/default-identity"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .expect("seat the default identity");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

/// Everything a refusal must leave alone.
async fn footprint(su: &PgPool, workspace: Uuid) -> (Vec<AgentRow>, Value, i64, i64) {
    let audit_rows: i64 =
        sqlx::query_scalar("SELECT count(*)::bigint FROM audit_log WHERE workspace_id = $1")
            .bind(workspace)
            .fetch_one(su)
            .await
            .expect("count audit rows");
    (
        agents(su, workspace).await,
        settings(su, workspace).await,
        audit_rows,
        aliases(su, workspace).await,
    )
}

/// The three standing allowances an administrator can give an agent: team memory, a channel's read
/// tier, and registering its own expressions.
async fn allow_everything(su: &PgPool, workspace: Uuid, admin: Uuid, agent: Uuid) {
    momo_test_support::grant_agent_team_memory(su, workspace, agent).await;
    let channel = default_channel(su, workspace).await;
    sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4)",
    )
    .bind(workspace)
    .bind(channel)
    .bind(agent)
    .bind(admin)
    .execute(su)
    .await
    .expect("allow the channel's history");
    sqlx::query(
        "INSERT INTO expression_agent_grant \
           (workspace_id, agent_member_id, granted_by, connection_id, granted_via) \
         VALUES ($1, $2, $3, gen_random_uuid(), 'settings')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(admin)
    .execute(su)
    .await
    .expect("allow its own expressions");
}

/// Live rows of [`allow_everything`], in its order.
async fn live_grants(su: &PgPool, workspace: Uuid, agent: Uuid) -> [i64; 3] {
    let (memory, channels, expressions): (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM agent_team_memory_grant \
                  WHERE workspace_id = $1 AND agent_member_id = $2 AND revoked_at IS NULL), \
                (SELECT count(*) FROM agent_channel_read_grant \
                  WHERE workspace_id = $1 AND agent_member_id = $2 AND revoked_at IS NULL), \
                (SELECT count(*) FROM expression_agent_grant \
                  WHERE workspace_id = $1 AND agent_member_id = $2 AND revoked_at IS NULL)",
    )
    .bind(workspace)
    .bind(agent)
    .fetch_one(su)
    .await
    .expect("count live grants");
    [memory, channels, expressions]
}

/// The server's own judgement, as the api asks it.
async fn reads_team_memory(app: &PgPool, workspace: Uuid, agent: Uuid) -> bool {
    with_tenant_tx(app, workspace, move |conn| {
        Box::pin(async move {
            momo_agent::can_agent_read_team_memory_in_tx(conn, workspace, agent, true).await
        })
    })
    .await
    .expect("judge team memory")
}

async fn member_status(su: &PgPool, member: Uuid) -> String {
    sqlx::query_scalar("SELECT status::text FROM member WHERE id = $1")
        .bind(member)
        .fetch_one(su)
        .await
        .expect("member status")
}

async fn exec(su: &PgPool, sql: &str, workspace: Uuid, member: Uuid) {
    sqlx::query(sql)
        .bind(workspace)
        .bind(member)
        .execute(su)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"));
}

/// Call the team AI in the default channel and let a keyless worker answer: the fixed line A3, and
/// no model call.
async fn assert_answers_with_the_fixed_line(
    su: &PgPool,
    http: &reqwest::Client,
    base: &str,
    token: &str,
    workspace: Uuid,
    agent: Uuid,
) {
    let channel = default_channel(su, workspace).await;
    let sent = http
        .post(format!(
            "{base}/v1/workspaces/{workspace}/channels/{channel}/messages"
        ))
        .bearer_auth(token)
        .json(&json!({ "clientMsgId": Uuid::new_v4(), "body": "@oort 오늘 뭐부터 할까요?" }))
        .send()
        .await
        .expect("call the team AI");
    assert_eq!(sent.status().as_u16(), 201);
    let mock = Arc::new(MockChatProvider::echo());
    let keyless = worker(mock.clone(), false, false).await;
    // One batch takes one job per agent, and its first welcome may still be ahead of the call.
    while keyless.drain_once().await.expect("drain the call").claimed > 0 {}
    let lines: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM message \
          WHERE workspace_id = $1 AND author_member_id = $2 AND body = $3 \
            AND props->>'source' = $4 AND props->'scripted'->>'line' = 'A3'",
    )
    .bind(workspace)
    .bind(agent)
    .bind(SCRIPTED_A3_BODY)
    .bind(COMETTO_SCRIPTED_SOURCE)
    .fetch_one(su)
    .await
    .expect("count A3 lines");
    assert_eq!(lines, 1, "no key: it answers with its fixed line");
    assert!(mock.calls().is_empty(), "and calls no model");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_admin_seats_one_cometto_however_often_they_press() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let (ws, owner, _) = seed_existing(&su, "summon-new", "summon-owner").await;
    let (admin, admin_email) = seed_person(&su, ws, "summon-admin", "admin").await;
    // The switch over seating by itself is off here: a person asking is not that.
    let base = start(
        momo_app_pool().await,
        Server {
            seat: false,
            ..NO_KEY
        },
    )
    .await;
    let http = reqwest::Client::new();
    let token = common::login(&http, &base, ws, &admin_email).await;

    let presses =
        futures::future::join_all((0..4).map(|_| summon(&http, &base, &token, ws, json!({}))))
            .await;
    let mut outcomes: Vec<String> = presses
        .iter()
        .map(|(status, body)| {
            assert_eq!(*status, 200, "{body}");
            body["outcome"].as_str().expect("outcome").to_string()
        })
        .collect();
    outcomes.sort();
    assert_eq!(
        outcomes,
        [
            "already_seated",
            "already_seated",
            "already_seated",
            "seated"
        ]
    );

    let seated = agents(&su, ws).await;
    assert_eq!(seated.len(), 1, "{seated:?}");
    let cometto = &seated[0];
    assert_eq!(cometto.display_name, DEFAULT_IDENTITY_DISPLAY_NAME);
    assert_eq!(cometto.handle, DEFAULT_IDENTITY_HANDLE);
    assert_eq!(
        cometto.owner_human_id,
        Some(owner),
        "the first owner's, whoever pressed (KM2-3)"
    );
    assert_eq!(default_channel_seats(&su, ws, cometto.id).await, 1);
    let actors: Vec<Uuid> = sqlx::query_scalar(
        "SELECT actor_member_id FROM audit_log WHERE workspace_id = $1 AND action = $2",
    )
    .bind(ws)
    .bind(AUDIT_DEFAULT_IDENTITY_SEATED)
    .fetch_all(&su)
    .await
    .expect("seated audit");
    assert_eq!(actors, [admin], "one row, naming who pressed");

    // What is missing is said at once, and again on a later press.
    let (_, again) = summon(&http, &base, &token, ws, json!({})).await;
    assert_eq!(again["teamKey"], json!("missing"), "{again}");
    assert_eq!(again["agentMemberId"], json!(cometto.id.to_string()));
    assert_eq!(again["handle"], json!(DEFAULT_IDENTITY_HANDLE));
    assert!(
        presses
            .iter()
            .any(|(_, body)| body["outcome"] == "seated" && body["teamKey"] == "missing"),
        "{presses:?}"
    );
    let members = roster(&http, &base, &token, ws).await;
    assert_eq!(row(&members, cometto.id)["defaultIdentity"], json!(true));
    assert_eq!(row(&members, cometto.id)["asleep"], json!(true));

    // A later press judges the key again instead of repeating an old record: the record is turned to
    // "opens" by hand while there is still no key, and the answer and the record both say missing.
    set_recorded_verdict(&su, ws, Some(json!(true))).await;
    let (_, judged) = summon(&http, &base, &token, ws, json!({})).await;
    assert_eq!(judged["outcome"], json!("already_seated"), "{judged}");
    assert_eq!(judged["teamKey"], json!("missing"), "{judged}");
    assert_eq!(
        settings(&su, ws).await[SETTINGS_KEY_OPENS_KEY],
        json!(false)
    );

    // The first owner's first welcome, once, from the closed list.
    let channel = default_channel(&su, ws).await;
    join_channel(&su, ws, channel, admin).await;
    assert_eq!(welcome_jobs(&su, ws).await, 1);
    worker(Arc::new(MockChatProvider::echo()), false, false)
        .await
        .drain_once()
        .await
        .expect("drain the welcome");
    assert_eq!(scripted_a1_lines(&su, ws, cometto.id, owner).await, 1);
    assert_answers_with_the_fixed_line(&su, &http, &base, &token, ws, cometto.id).await;

    // A person who already goes by the handle keeps it.
    let (taken, _, taken_email) = seed_existing(&su, "summon-taken", "Cometto").await;
    let taken_token = common::login(&http, &base, taken, &taken_email).await;
    let (status, body) = summon(&http, &base, &taken_token, taken, json!({})).await;
    assert_eq!(status, 409);
    assert_eq!(
        body["error"]["code"],
        json!("default_identity_handle_taken"),
        "{body}"
    );
    assert!(agents(&su, taken).await.is_empty());
    assert_eq!(settings(&su, taken).await, json!({}));
}

/// A team AI the switch made **before** #8097: it is called 「oort 도우미」 and has no alias of that
/// name (the old default asked for none). Today's switch gives 「코메토」, so an old row is written here.
async fn give_the_name_from_before_8097(su: &PgPool, workspace: Uuid, helper: Uuid) {
    sqlx::query("UPDATE member SET display_name = $3 WHERE workspace_id = $1 AND id = $2")
        .bind(workspace)
        .bind(helper)
        .bind(LEGACY_TEAM_AI_DISPLAY_NAME)
        .execute(su)
        .await
        .expect("the name from before");
    let dropped = sqlx::query(
        "DELETE FROM member_handle_alias \
          WHERE workspace_id = $1 AND member_id = $2 AND alias_norm = '코메토'",
    )
    .bind(workspace)
    .bind(helper)
    .execute(su)
    .await
    .expect("the alias it did not have");
    assert_eq!(dropped.rows_affected(), 1, "today's switch gave it one");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_team_ai_already_there_becomes_cometto() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let base = start(momo_app_pool().await, NO_KEY).await;
    let http = reqwest::Client::new();
    // (what the team changed before, the name afterwards)
    for (case, name_after) in [
        ("untouched", DEFAULT_IDENTITY_DISPLAY_NAME),
        ("named", "봄이"),
        ("photo", LEGACY_TEAM_AI_DISPLAY_NAME),
        ("person-named-cometto", LEGACY_TEAM_AI_DISPLAY_NAME),
        // The switch made it after #8097, so it goes by the name already: nothing to rename.
        ("switched-on-since-8097", TEAM_AI_DISPLAY_NAME),
    ] {
        let (ws, owner, email) =
            seed_existing(&su, &format!("adopt-{case}"), &format!("adopt-{case}")).await;
        let token = common::login(&http, &base, ws, &email).await;
        patch_settings(&http, &base, &token, ws, json!({"team_ai_fast_path": true})).await;
        let helper = agents(&su, ws).await[0].id;
        if case != "switched-on-since-8097" {
            give_the_name_from_before_8097(&su, ws, helper).await;
        }
        let before = agents(&su, ws).await;
        assert_eq!(before.len(), 1);
        match case {
            "named" => {
                let renamed = http
                    .patch(format!("{base}/v1/workspaces/{ws}/agents/{helper}"))
                    .bearer_auth(&token)
                    .json(&json!({ "displayName": "봄이" }))
                    .send()
                    .await
                    .expect("rename the helper");
                assert_eq!(renamed.status().as_u16(), 200);
            }
            "photo" => {
                exec(
                    &su,
                    "UPDATE member SET avatar_url = 'https://example.com/our-helper.png' \
                      WHERE workspace_id = $1 AND id = $2",
                    ws,
                    helper,
                )
                .await;
            }
            "person-named-cometto" => {
                exec(
                    &su,
                    "UPDATE member SET display_name = '코메토' WHERE workspace_id = $1 AND id = $2",
                    ws,
                    owner,
                )
                .await;
            }
            _ => {}
        }

        let (status, body) = summon(&http, &base, &token, ws, json!({})).await;
        assert_eq!(status, 200, "{case}: {body}");
        assert_eq!(body["outcome"], json!("adopted"), "{case}");
        assert_eq!(body["teamKey"], json!("missing"), "{case}");
        assert_eq!(body["displayName"], json!(name_after), "{case}");

        let after = agents(&su, ws).await;
        assert_eq!(after.len(), 1, "{case}: never two");
        assert_eq!(after[0].id, helper, "{case}: the same member");
        assert_eq!(after[0].handle, TEAM_AI_HANDLE, "{case}: a handle stays");
        assert_eq!(after[0].display_name, name_after, "{case}");
        assert_eq!(after[0].owner_human_id, before[0].owner_human_id, "{case}");
        let photo: Option<String> =
            sqlx::query_scalar("SELECT avatar_url FROM member WHERE id = $1")
                .bind(helper)
                .fetch_one(&su)
                .await
                .expect("photo");
        assert_eq!(photo.is_some(), case == "photo", "{case}: the photo stays");
        assert_eq!(default_channel_seats(&su, ws, helper).await, 1, "{case}");
        assert_eq!(audits(&su, ws, AUDIT_DEFAULT_IDENTITY_ADOPTED).await, 1);
        assert_eq!(audits(&su, ws, AUDIT_DEFAULT_IDENTITY_SEATED).await, 0);
        assert_eq!(
            audits(&su, ws, "member.renamed").await,
            i64::from(case == "untouched" || case == "named"),
            "{case}: renamed once — by this, or by the team before it"
        );
        let members = roster(&http, &base, &token, ws).await;
        assert_eq!(
            row(&members, helper)["defaultIdentity"],
            json!(true),
            "{case}"
        );
        let by_name: i64 = sqlx::query_scalar(
            "SELECT count(*)::bigint FROM member_handle_alias \
              WHERE workspace_id = $1 AND member_id = $2 AND alias_norm = '코메토'",
        )
        .bind(ws)
        .bind(helper)
        .fetch_one(&su)
        .await
        .expect("alias");
        assert_eq!(
            by_name,
            i64::from(case == "untouched" || case == "switched-on-since-8097"),
            "{case}"
        );

        // The second press is quiet.
        let quiet = footprint(&su, ws).await;
        let (status, body) = summon(&http, &base, &token, ws, json!({})).await;
        assert_eq!((status, &body["outcome"]), (200, &json!("already_seated")));
        assert_eq!(footprint(&su, ws).await, quiet, "{case}: nothing written");
        assert_answers_with_the_fixed_line(&su, &http, &base, &token, ws, helper).await;
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_stopped_or_removed_team_ai_is_asked_about_first() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let app = momo_app_pool().await;
    let base = start(app.clone(), NO_KEY).await;
    let http = reqwest::Client::new();
    // (what happened to it, the code, does `confirm` bring it back)
    for (case, code, returns) in [
        ("switched-off", "default_identity_stopped", true),
        ("resting", "default_identity_stopped", true),
        ("removed", "default_identity_removed", true),
        ("cometto-removed", "default_identity_removed", true),
        ("left-channel", "default_identity_removed", true),
        ("banned", "default_identity_banned", false),
        ("suspended", "default_identity_suspended", false),
        ("archived", "team_agent_archived", false),
    ] {
        let (ws, owner, email) =
            seed_existing(&su, &format!("ask-{case}"), &format!("ask-{case}")).await;
        let token = common::login(&http, &base, ws, &email).await;
        if case == "cometto-removed" {
            let (status, body) = summon(&http, &base, &token, ws, json!({})).await;
            assert_eq!(status, 200, "{case}: {body}");
        } else {
            patch_settings(&http, &base, &token, ws, json!({"team_ai_fast_path": true})).await;
        }
        let helper = agents(&su, ws).await[0].id;
        let member_url = format!("{base}/v1/workspaces/{ws}/members/{helper}");
        allow_everything(&su, ws, owner, helper).await;
        let by_default = case == "cometto-removed";
        if by_default {
            exec(
                &su,
                "DELETE FROM agent_team_memory_grant WHERE workspace_id=$1 AND agent_member_id=$2",
                ws,
                helper,
            )
            .await;
            sqlx::query("SELECT initialize_agent_memory_default($1)")
                .bind(ws)
                .execute(&su)
                .await
                .unwrap();
        }
        assert!(reads_team_memory(&app, ws, helper).await, "{case}: allowed");
        let done = match case {
            "switched-off" => {
                patch_settings(
                    &http,
                    &base,
                    &token,
                    ws,
                    json!({"team_ai_fast_path": false}),
                )
                .await;
                200
            }
            "resting" => http
                .post(format!("{base}/v1/workspaces/{ws}/agents/{helper}/rest"))
                .bearer_auth(&token)
                .send()
                .await
                .expect("rest")
                .status()
                .as_u16(),
            "removed" | "cometto-removed" | "banned" => http
                .delete(&member_url)
                .bearer_auth(&token)
                .json(&json!({ "ban": case == "banned" }))
                .send()
                .await
                .expect("remove")
                .status()
                .as_u16(),
            "suspended" => http
                .post(format!("{member_url}/suspend"))
                .bearer_auth(&token)
                .send()
                .await
                .expect("suspend")
                .status()
                .as_u16(),
            "left-channel" => {
                let channel = default_channel(&su, ws).await;
                join_channel(&su, ws, channel, helper).await;
                exec(
                    &su,
                    "UPDATE membership SET left_at = now() \
                      WHERE workspace_id = $1 AND member_id = $2",
                    ws,
                    helper,
                )
                .await;
                200
            }
            _ => {
                exec(
                    &su,
                    "INSERT INTO team_agent_lifecycle \
                       (workspace_id, agent_member_id, state, archived_at, archived_by, updated_at) \
                     SELECT $1, $2, 'archived', now(), wm.member_id, now() \
                       FROM workspace_membership wm WHERE wm.workspace_id = $1 AND wm.role = 'owner'",
                    ws,
                    helper,
                )
                .await;
                200
            }
        };
        assert_eq!(done, 200, "{case}: set up");

        assert_eq!(
            live_grants(&su, ws, helper).await,
            [i64::from(!by_default), 1, 1],
            "{case}"
        );
        let before = footprint(&su, ws).await;
        let status_before = member_status(&su, helper).await;
        for body in [json!({}), json!({ "confirm": false })] {
            let (status, answer) = summon(&http, &base, &token, ws, body).await;
            assert_eq!(status, 409, "{case}: {answer}");
            assert_eq!(answer["error"]["code"], json!(code), "{case}");
        }
        assert_eq!(footprint(&su, ws).await, before, "{case}: nothing written");
        assert_eq!(member_status(&su, helper).await, status_before, "{case}");

        let (status, answer) = summon(&http, &base, &token, ws, json!({ "confirm": true })).await;
        if !returns {
            assert_eq!(status, 409, "{case}: confirm does not lift it: {answer}");
            assert_eq!(answer["error"]["code"], json!(code), "{case}");
            assert_eq!(footprint(&su, ws).await, before, "{case}: nothing written");
            assert_eq!(member_status(&su, helper).await, status_before, "{case}");
            continue;
        }
        assert_eq!(status, 200, "{case}: {answer}");
        assert_eq!(answer["outcome"], json!("returned"), "{case}");
        let after = agents(&su, ws).await;
        assert_eq!(after.len(), 1, "{case}: never two");
        assert_eq!(after[0].id, helper, "{case}: the same member came back");
        assert_eq!(after[0].display_name, DEFAULT_IDENTITY_DISPLAY_NAME);
        assert_eq!(member_status(&su, helper).await, "active", "{case}");
        assert_eq!(audits(&su, ws, AUDIT_DEFAULT_IDENTITY_RETURNED).await, 1);
        assert_eq!(default_channel_seats(&su, ws, helper).await, 1, "{case}");
        // Removed: what administrators had allowed it does not come back with it. Stopped: it does.
        let removed = case == "removed" || case == "cometto-removed";
        if by_default {
            let reason:String=sqlx::query_scalar("SELECT revoked_reason FROM agent_team_memory_grant WHERE workspace_id=$1 AND agent_member_id=$2")
                .bind(ws).bind(helper).fetch_one(&su).await.unwrap();
            assert_eq!(reason, "returned");
        }
        let kept = i64::from(!removed);
        assert_eq!(live_grants(&su, ws, helper).await, [kept; 3], "{case}");
        assert_eq!(
            reads_team_memory(&app, ws, helper).await,
            !removed,
            "{case}"
        );
        let detail: Value = sqlx::query_scalar(
            "SELECT detail FROM audit_log WHERE workspace_id = $1 AND action = $2",
        )
        .bind(ws)
        .bind(AUDIT_DEFAULT_IDENTITY_RETURNED)
        .fetch_one(&su)
        .await
        .expect("returned audit");
        for key in [
            "revoked_team_memory",
            "revoked_channel_reads",
            "revoked_expressions",
        ] {
            assert_eq!(detail[key], json!(i64::from(removed)), "{case}: {detail}");
        }
        let still: (bool, Option<String>) = sqlx::query_as(
            "SELECT COALESCE(p.paused, false), tal.state \
               FROM member m \
               LEFT JOIN agent_profile p ON p.agent_member_id = m.id \
               LEFT JOIN team_agent_lifecycle tal ON tal.agent_member_id = m.id \
              WHERE m.id = $1",
        )
        .bind(helper)
        .fetch_one(&su)
        .await
        .expect("pause state");
        assert!(!still.0, "{case}: running");
        assert!(
            still.1.as_deref().is_none_or(|state| state == "active"),
            "{case}: {still:?}"
        );
        let members = roster(&http, &base, &token, ws).await;
        assert_eq!(row(&members, helper)["defaultIdentity"], json!(true));
        assert_answers_with_the_fixed_line(&su, &http, &base, &token, ws, helper).await;
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn only_an_owner_or_admin_person_seats_it() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let (ws, _owner, owner_email) = seed_existing(&su, "who", "who-owner").await;
    let (_, member_email) = seed_person(&su, ws, "who-member", "member").await;
    let (_, guest_email) = seed_person(&su, ws, "who-guest", "guest").await;
    let (other, _, other_email) = seed_existing(&su, "who-other", "who-other").await;
    // The member runs the installation: that opens the settings bag, not this.
    let base = start(
        momo_app_pool().await,
        Server {
            operator_email: Some(member_email.clone()),
            ..NO_KEY
        },
    )
    .await;
    let http = reqwest::Client::new();
    let owner_token = common::login(&http, &base, ws, &owner_email).await;
    patch_settings(
        &http,
        &base,
        &owner_token,
        ws,
        json!({"team_ai_fast_path": true}),
    )
    .await;
    let helper = agents(&su, ws).await[0].id;
    let agent_token = agent_bearer(&su, ws, helper).await;
    let before = footprint(&su, ws).await;
    for (who, token) in [
        (
            "member",
            common::login(&http, &base, ws, &member_email).await,
        ),
        ("guest", common::login(&http, &base, ws, &guest_email).await),
        ("agent", agent_token),
        (
            "another workspace's owner",
            common::login(&http, &base, other, &other_email).await,
        ),
    ] {
        for body in [json!({}), json!({ "confirm": true })] {
            let (status, answer) = summon(&http, &base, &token, ws, body).await;
            assert_eq!(status, 403, "{who}: {answer}");
        }
    }
    assert_eq!(footprint(&su, ws).await, before, "nothing written");
    // Positive control: the same request from the owner is served.
    let (status, answer) = summon(&http, &base, &owner_token, ws, json!({})).await;
    assert_eq!((status, &answer["outcome"]), (200, &json!("adopted")));
}

/// The workspace and owner `002_seed.sql` creates and the bootstrap SQL adopts.
const FIRST_WORKSPACE: Uuid = Uuid::from_u128(0x0000_0000_0000_7000_8000_0000_0000_0001);
const FIRST_OWNER: Uuid = Uuid::from_u128(0x0000_0000_0000_7000_8000_0000_0000_0101);

/// `momo-migrate`'s owner bootstrap exactly as the binary runs it.
fn run_owner_bootstrap() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql/bootstrap_owner_if_absent.sql"
    );
    let status = std::process::Command::new(resolve_psql())
        .arg(database_url())
        .args([
            "-v",
            "ON_ERROR_STOP=1",
            "--no-psqlrc",
            "--quiet",
            "-f",
            path,
        ])
        .env("MOMO_INITIAL_OWNER_EMAIL", "first-owner@seat.test")
        .env("MOMO_INITIAL_OWNER_PASSWORD", TEST_PASSWORD)
        .status()
        .expect("spawn psql for bootstrap_owner_if_absent.sql");
    assert!(status.success(), "bootstrap_owner_if_absent.sql applies");
}

/// Put the seeded workspace back to "migrated, nobody has a password, nobody ever came in".
async fn reset_first_workspace(su: &PgPool) {
    for sql in [
        "DELETE FROM workspace_agent_memory_default WHERE workspace_id=$1 AND $2::uuid IS NOT NULL",
        "DELETE FROM audit_log WHERE workspace_id=$1 AND action='memory.agent_default.changed' AND $2::uuid IS NOT NULL",
        "UPDATE human SET password_hash = NULL WHERE workspace_id = $1 AND member_id = $2",
        "DELETE FROM token WHERE workspace_id = $1 AND actor_member_id = $2",
        "DELETE FROM member_handle_alias WHERE workspace_id = $1 AND member_id <> $2",
        "UPDATE workspace SET settings = '{}'::jsonb WHERE id = $1 AND $2::uuid IS NOT NULL",
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE workspace_id = $1 AND $2::uuid IS NOT NULL AND status IN ('pending', 'processing')",
        "UPDATE member SET handle = 'gone-' || replace(id::text, '-', ''), status = 'deleted' \
          WHERE workspace_id = $1 AND id <> $2 AND kind = 'agent' AND handle = 'cometto'",
    ] {
        exec(su, sql, FIRST_WORKSPACE, FIRST_OWNER).await;
    }
}

async fn live_comettos(su: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*)::bigint FROM member \
          WHERE workspace_id = $1 AND kind = 'agent' AND handle = $2 AND status = 'active'",
    )
    .bind(FIRST_WORKSPACE)
    .bind(DEFAULT_IDENTITY_HANDLE)
    .fetch_one(su)
    .await
    .expect("count")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_password_installed_server_seats_once_at_its_first_boot() {
    use momo_server::routes::default_identity::seat_password_installed_workspace as boot;

    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    clean_instance(&su).await;
    let app = momo_app_pool().await;
    let on = state_for(app.clone(), &NO_KEY);
    let off = state_for(
        app.clone(),
        &Server {
            seat: false,
            ..NO_KEY
        },
    );
    let pending = |stored: &Value| stored.get(SETTINGS_FIRST_SEAT_PENDING_KEY).is_some();

    // A new install: the SQL leaves the note, the first boot seats, two boots at once seat one.
    reset_first_workspace(&su).await;
    let jobs = welcome_jobs(&su, FIRST_WORKSPACE).await;
    run_owner_bootstrap();
    assert_initial_memory_default(&su, FIRST_WORKSPACE).await;
    assert!(pending(&settings(&su, FIRST_WORKSPACE).await));
    assert_eq!(live_comettos(&su).await, 0, "the SQL makes no member");
    tokio::join!(boot(&on), boot(&on));
    assert_eq!(live_comettos(&su).await, 1);
    let stored = settings(&su, FIRST_WORKSPACE).await;
    assert!(!pending(&stored), "{stored}");
    assert!(stored.get(SETTINGS_DEFAULT_IDENTITY_KEY).is_some());
    assert_eq!(stored[SETTINGS_KEY_OPENS_KEY], json!(false));
    assert_eq!(welcome_jobs(&su, FIRST_WORKSPACE).await, jobs + 1);
    // Every later `up -d`: the SQL and the boot run again, nothing moves.
    run_owner_bootstrap();
    boot(&on).await;
    assert_eq!(settings(&su, FIRST_WORKSPACE).await, stored);
    assert_eq!(live_comettos(&su).await, 1);

    // A server installed before this change: a password, no note, no team AI.
    reset_first_workspace(&su).await;
    run_owner_bootstrap();
    exec(
        &su,
        "UPDATE workspace SET settings = '{}'::jsonb WHERE id = $1 AND $2::uuid IS NOT NULL",
        FIRST_WORKSPACE,
        FIRST_OWNER,
    )
    .await;
    run_owner_bootstrap();
    boot(&on).await;
    assert_eq!(settings(&su, FIRST_WORKSPACE).await, json!({}));
    assert_eq!(live_comettos(&su).await, 0, "never without asking");

    // An older server whose owner gains a password now: somebody has been in, so it is not new.
    reset_first_workspace(&su).await;
    exec(
        &su,
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label, revoked_at) \
         SELECT workspace_id, 'session', id, digest(gen_random_uuid()::text, 'sha256'), \
                ARRAY['messages:write'], 'seat-8164', now() \
           FROM member WHERE workspace_id = $1 AND id = $2",
        FIRST_WORKSPACE,
        FIRST_OWNER,
    )
    .await;
    run_owner_bootstrap();
    assert!(!pending(&settings(&su, FIRST_WORKSPACE).await));

    assert_eq!(
        audits(&su, FIRST_WORKSPACE, "memory.agent_default.changed").await,
        0
    );
    // An instance that declined spends the note, so turning it on later seats nothing.
    reset_first_workspace(&su).await;
    run_owner_bootstrap();
    boot(&off).await;
    assert!(!pending(&settings(&su, FIRST_WORKSPACE).await));
    boot(&on).await;
    assert_eq!(live_comettos(&su).await, 0);
    reset_first_workspace(&su).await;
}

async fn assert_initial_memory_default(su: &PgPool, ws: Uuid) {
    let row:(bool,i64,String,Option<Uuid>)=sqlx::query_as(
        "SELECT default_on,seq,set_place,set_by_member_id FROM workspace_agent_memory_default WHERE workspace_id=$1")
        .bind(ws).fetch_one(su).await.unwrap();
    assert_eq!(row, (true, 1, "creation".to_string(), None));
    assert_eq!(audits(su, ws, "memory.agent_default.changed").await, 1);
}

#[tokio::test]
#[ignore = "isolated PG18 (#8120)"]
async fn claim_never_initializes_memory_after_a_human_session_or_team_ai_decision() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let base = start(
        momo_app_pool().await,
        Server {
            seat: false,
            operator_email: None,
            env_key: false,
            master_key: false,
        },
    )
    .await;
    let http = reqwest::Client::new();
    for key in [
        None,
        Some("team_ai_fast_path"),
        Some("team_ai_agent_member_id"),
        Some("team_ai_default_identity_member_id"),
    ] {
        let born = seed_claim_pending(&su, "existing", "first-owner").await;
        if let Some(key) = key {
            sqlx::query(
                "UPDATE workspace SET settings=jsonb_build_object($2::text,null) WHERE id=$1",
            )
            .bind(born.workspace)
            .bind(key)
            .execute(&su)
            .await
            .unwrap();
        } else {
            let (other, _) = seed_person(&su, born.workspace, "other", "member").await;
            exec(&su, "INSERT INTO token (workspace_id,kind,actor_member_id,token_hash,scopes,label,revoked_at)
                  VALUES ($1,'session',$2,digest(gen_random_uuid()::text,'sha256'),ARRAY['messages:write'],'old',now())",
                  born.workspace,other).await;
        }
        assert!(claim(&http, &base, &born.token).await["accessToken"].is_string());
        let defaults: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM workspace_agent_memory_default WHERE workspace_id=$1",
        )
        .bind(born.workspace)
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(defaults, 0, "{key:?}");
        assert_eq!(
            audits(&su, born.workspace, "memory.agent_default.changed").await,
            0
        );
    }
}
