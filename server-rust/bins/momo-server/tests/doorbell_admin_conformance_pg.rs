//! ADR-0171 WD-1 doorbell admin REST — red proofs against a real PG + router.
//!
//! ```text
//! DATABASE_URL=postgres://momo:change-me-postgres@localhost:23202/momo \
//!   cargo test -p momo-server --test doorbell_admin_conformance_pg -- --ignored --nocapture
//! ```

mod common;

use common::{serve_state, DEFAULT_REALTIME_URL};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::WebhookSettings;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "doorbell-admin-conformance-jwt";
const TEST_OUTBOUND_MASTER_KEY: &str = "doorbell-admin-conformance-outbound-key";
/// #2066: distinct from the outbound key AND from `TEST_JWT_SECRET`, so a
/// derivation that silently fell back to either one fails these tests.
const TEST_INGRESS_MASTER_KEY: &str = "doorbell-admin-conformance-ingress-key";
const DOORBELL_SECRET: &str = "crsr_live_doorbell_admin_secret_value";

const HOSTED_SCOPES: [&str; 6] = [
    "agent:port:connect",
    "agent:inbox:read",
    "messages:read",
    "messages:write",
    "agent:jobs:read",
    "agent:runs:callback",
];

struct Fixture {
    workspace: Uuid,
    connection: Uuid,
    human_jwt: String,
}

async fn seed(pool: &PgPool) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1,$2,$2)")
        .bind(workspace)
        .bind(format!("dbell-{}", workspace.simple()))
        .execute(pool)
        .await
        .expect("workspace");
    let human = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'human','Owner',$3)",
    )
    .bind(human)
    .bind(workspace)
    .bind(format!("owner-{}", human.simple()))
    .execute(pool)
    .await
    .expect("human");
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) VALUES($1,$2,$3,true)",
    )
    .bind(human)
    .bind(workspace)
    .bind(format!("{human}@doorbell.test"))
    .execute(pool)
    .await
    .expect("human identity");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1,$2,'owner')",
    )
    .bind(workspace)
    .bind(human)
    .execute(pool)
    .await
    .expect("membership");
    let jwt = momo_auth::sign_access(human, workspace, &[], TEST_JWT_SECRET)
        .expect("jwt")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1,'session',$2,digest($3::text,'sha256'),ARRAY[]::text[],'doorbell-admin')",
    )
    .bind(workspace)
    .bind(human)
    .bind(&jwt)
    .execute(pool)
    .await
    .expect("session token");

    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'agent','hosted',$3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(format!("hosted-{}", agent.simple()))
    .execute(pool)
    .await
    .expect("agent member");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config) \
         VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(human)
    .execute(pool)
    .await
    .expect("agent");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(pool)
    .await
    .expect("agent membership");
    sqlx::query(
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1,$2,$3,false)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(human)
    .execute(pool)
    .await
    .expect("profile");

    let channel = Uuid::new_v4();
    sqlx::query("INSERT INTO channel(id, workspace_id, kind, name) VALUES($1,$2,'public','room')")
        .bind(channel)
        .bind(workspace)
        .execute(pool)
        .await
        .expect("channel");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
        .bind(channel)
        .bind(workspace)
        .execute(pool)
        .await
        .expect("channel_seq");
    for member in [human, agent] {
        sqlx::query("INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)")
            .bind(workspace)
            .bind(channel)
            .bind(member)
            .execute(pool)
            .await
            .expect("channel member");
    }

    let connection = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection( \
           id,workspace_id,agent_member_id,status,pairing_consumed_at,detected_at,detected_by, \
           confirmed_by,confirmed_at,approved_channel_ids,approved_scopes,created_by) \
         VALUES($1,$2,$3,'detected',now(),now(),$4,$4,now(),$5, \
           ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write', \
                 'agent:jobs:read','agent:runs:callback']::text[],$4)",
    )
    .bind(connection)
    .bind(workspace)
    .bind(agent)
    .bind(human)
    .bind(vec![channel])
    .execute(pool)
    .await
    .expect("connection");
    let bearer = format!(
        "momo_agent_v1.{workspace}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let scopes: Vec<String> = HOSTED_SCOPES.iter().map(|s| (*s).to_string()).collect();
    let token: Uuid = sqlx::query_scalar(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                           credential_class, hosted_connection_id, audience, created_by) \
         VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'),$4,'hosted', \
                'hosted_active',$5,'/v1/mcp/agent-port',$6) RETURNING id",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&bearer)
    .bind(scopes)
    .bind(connection)
    .bind(human)
    .fetch_one(pool)
    .await
    .expect("hosted token");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status='active', active_token_id=$3, \
           proved_at=now(), proved_by=$4 WHERE workspace_id=$1 AND id=$2",
    )
    .bind(workspace)
    .bind(connection)
    .bind(token)
    .bind(agent)
    .execute(pool)
    .await
    .expect("activate");

    Fixture {
        workspace,
        connection,
        human_jwt: jwt,
    }
}

async fn start_server(pool: PgPool, doorbell_enabled: bool) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_webhook(WebhookSettings {
        ingress_master_key: TEST_INGRESS_MASTER_KEY.to_string(),
        outbound_master_key: TEST_OUTBOUND_MASTER_KEY.to_string(),
        allow_development_http: false,
        doorbell_enabled,
        per_installation_limit: 60,
    })
    // No sender runs here. What it makes of the first ring is in `doorbell_dispatch_conformance_pg`.
    .with_doorbell_first_ring_wait(std::time::Duration::from_millis(300));
    serve_state(state).await
}

fn doorbell_url(base: &str, fixture: &Fixture) -> String {
    format!(
        "{base}/v1/workspaces/{}/hosted-agent-connections/{}/doorbell",
        fixture.workspace, fixture.connection
    )
}

/// AC1: secret never appears in REST body, audit, or stored plaintext.
/// RED: putting `secret` on the response would fail the contains() assertion.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_doorbell_secret_never_appears_in_rest_or_logs() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let http = reqwest::Client::new();

    let response = http
        .put(doorbell_url(&base, &fixture))
        .bearer_auth(&fixture.human_jwt)
        .json(&json!({
            "url": "https://example.com/automations/webhook/test",
            "secret": DOORBELL_SECRET,
        }))
        .send()
        .await
        .expect("register");
    assert_eq!(response.status(), 200, "{}", response.text().await.unwrap());
    let body: Value = response.json().await.expect("body");
    let rendered = body.to_string();
    assert!(
        !rendered.contains(DOORBELL_SECRET),
        "AC1 red: echoing the Bearer would fail here: {rendered}"
    );
    assert_eq!(body["secretMasked"], "••••alue");

    let get: Value = http
        .get(format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections/{}",
            fixture.workspace, fixture.connection
        ))
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .expect("get")
        .json()
        .await
        .expect("get body");
    let get_rendered = get.to_string();
    assert!(!get_rendered.contains(DOORBELL_SECRET), "{get_rendered}");
    assert_eq!(get["connection"]["doorbellSecretMasked"], "••••alue");

    let stored: String = sqlx::query_scalar(
        "SELECT convert_from(secret_sealed, 'UTF8') FROM hosted_agent_doorbell \
          WHERE connection_id = $1",
    )
    .bind(fixture.connection)
    .fetch_optional(&su)
    .await
    .ok()
    .flatten()
    .unwrap_or_default();
    assert!(
        !stored.contains(DOORBELL_SECRET),
        "AC1 red: storing plaintext would fail here"
    );
    let audit_hit: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log \
          WHERE workspace_id = $1 AND detail::text LIKE $2",
    )
    .bind(fixture.workspace)
    .bind(format!("%{DOORBELL_SECRET}%"))
    .fetch_one(&su)
    .await
    .expect("audit scan");
    assert_eq!(
        audit_hit, 0,
        "AC1 red: audit carrying the secret would fail"
    );
}

/// AC2: private/loopback/link-local URLs are refused at register.
/// RED: skipping validated_url would 200 these.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn outbound_http_policy_refuses_private_doorbell_urls() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let http = reqwest::Client::new();
    for url in [
        "https://127.0.0.1/hook",
        "https://localhost/hook",
        "https://10.1.2.3/hook",
        "https://169.254.169.254/latest/meta-data",
        "https://192.168.1.1/hook",
        "http://example.com/hook",
    ] {
        let response = http
            .put(doorbell_url(&base, &fixture))
            .bearer_auth(&fixture.human_jwt)
            .json(&json!({"url": url, "secret": DOORBELL_SECRET}))
            .send()
            .await
            .expect("register");
        assert_eq!(
            response.status(),
            400,
            "AC2 red: skipping OutboundHTTPPolicy would accept {url}: {}",
            response.text().await.unwrap_or_default()
        );
    }
}

/// AC6: flag off is empty 404 and writes nothing.
/// RED: mounting a working handler without the gate would 200.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn flag_off_doorbell_route_is_empty_404_and_writes_nothing() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    let base = start_server(momo_app_pool().await, false).await;
    let http = reqwest::Client::new();
    let response = http
        .put(doorbell_url(&base, &fixture))
        .bearer_auth(&fixture.human_jwt)
        .json(&json!({
            "url": "https://example.com/automations/webhook/test",
            "secret": DOORBELL_SECRET,
        }))
        .send()
        .await
        .expect("register");
    assert_eq!(response.status(), 404);
    let bytes = response.bytes().await.expect("body");
    assert!(
        bytes.is_empty(),
        "AC6 red: a JSON 404 would leak that the route exists: {:?}",
        String::from_utf8_lossy(&bytes)
    );
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM hosted_agent_doorbell WHERE connection_id = $1",
    )
    .bind(fixture.connection)
    .fetch_one(&su)
    .await
    .expect("count");
    assert_eq!(rows, 0);

    let get = http
        .get(format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections/{}",
            fixture.workspace, fixture.connection
        ))
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .expect("get")
        .json::<Value>()
        .await
        .expect("get body");
    assert!(
        get["connection"].get("doorbellUrl").is_none(),
        "flag off GET must omit doorbell fields: {get}"
    );
}

/// Register then unregister writes one audit row each; GET drops the fields.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn register_and_unregister_each_write_one_audit_row() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let http = reqwest::Client::new();
    let url = doorbell_url(&base, &fixture);
    let put = http
        .put(&url)
        .bearer_auth(&fixture.human_jwt)
        .json(&json!({
            "url": "https://example.com/automations/webhook/test",
            "secret": DOORBELL_SECRET,
        }))
        .send()
        .await
        .expect("put");
    assert_eq!(put.status(), 200);
    let delete = http
        .delete(&url)
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .expect("delete");
    assert_eq!(delete.status(), 200);
    let registered: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log \
          WHERE workspace_id=$1 AND action='hosted_agent.doorbell.registered'",
    )
    .bind(fixture.workspace)
    .fetch_one(&su)
    .await
    .expect("registered audit");
    let unregistered: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM audit_log \
          WHERE workspace_id=$1 AND action='hosted_agent.doorbell.unregistered'",
    )
    .bind(fixture.workspace)
    .fetch_one(&su)
    .await
    .expect("unregistered audit");
    assert_eq!(registered, 1);
    assert_eq!(unregistered, 1);
}

// ---------------------------------------------------------------------------
// (#3743 S4, ADR-0200 D4) 「다시 깨우기」
// ---------------------------------------------------------------------------

fn ring_url(base: &str, fixture: &Fixture) -> String {
    format!("{}/ring", doorbell_url(base, fixture))
}

/// A workspace member who is neither an admin nor the connection's creator.
async fn plain_member_3743(pool: &PgPool, fixture: &Fixture) -> (Uuid, String) {
    let member = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'human','Plain',$3)",
    )
    .bind(member)
    .bind(fixture.workspace)
    .bind(format!("plain-{}", member.simple()))
    .execute(pool)
    .await
    .expect("plain member");
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) VALUES($1,$2,$3,true)",
    )
    .bind(member)
    .bind(fixture.workspace)
    .bind(format!("{member}@doorbell.test"))
    .execute(pool)
    .await
    .expect("plain identity");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
    )
    .bind(fixture.workspace)
    .bind(member)
    .execute(pool)
    .await
    .expect("plain workspace membership");
    let jwt = momo_auth::sign_access(member, fixture.workspace, &[], TEST_JWT_SECRET)
        .expect("jwt")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1,'session',$2,digest($3::text,'sha256'),ARRAY[]::text[],'doorbell-ring')",
    )
    .bind(fixture.workspace)
    .bind(member)
    .bind(&jwt)
    .execute(pool)
    .await
    .expect("plain session");
    (member, jwt)
}

async fn register_3743(http: &reqwest::Client, base: &str, fixture: &Fixture) {
    let put = http
        .put(doorbell_url(base, fixture))
        .bearer_auth(&fixture.human_jwt)
        .json(&json!({
            "url": "https://example.com/automations/webhook/test",
            "secret": DOORBELL_SECRET,
        }))
        .send()
        .await
        .expect("register");
    assert_eq!(put.status(), 200);
}

async fn ring_rows_3743(pool: &PgPool, fixture: &Fixture) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM hosted_agent_doorbell_ring WHERE workspace_id=$1 AND connection_id=$2",
    )
    .bind(fixture.workspace)
    .bind(fixture.connection)
    .fetch_one(pool)
    .await
    .expect("ring rows")
}

/// RED PROOF (ADR-0200 D4, S4 — 소유자·관리자 허용, 60초 쿨다운, 시간당 5회 상한). A manual ring
/// is a REQUEST: 202, the existing doorbell row re-armed (pending_trailing, window
/// cleared), one ledger row and one audit row, nothing sent from the route. It is
/// bounded per connection (one per 60 s, five per hour → 429 + Retry-After), closed to
/// a plain member (404, writes nothing), open to the connection's creator, and answers
/// 409 for an inactive connection or an unregistered doorbell.
///
/// Tamper table:
///   * drop the cooldown check                         -> the immediate second ring is 202
///   * drop the hourly count                           -> the sixth ring in the hour is 202
///   * allow any workspace member                      -> the plain member gets 202
///   * do not clear `window_started_at`                -> the re-arm assertion fails
///   * write no audit row                              -> the audit count fails
///   * ignore the doorbell flag                        -> the flag-off request is not an empty 404
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn a_manual_ring_is_a_bounded_request_for_admins_and_the_connections_owner() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let http = reqwest::Client::new();
    let (plain, plain_jwt) = plain_member_3743(&su, &fixture).await;

    // no doorbell registered yet: 409, and nothing was written
    let response = http
        .post(ring_url(&base, &fixture))
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 409);
    assert_eq!(ring_rows_3743(&su, &fixture).await, 0);

    register_3743(&http, &base, &fixture).await;
    // its first ring counts (#8092); what follows is about the ones people ask for
    assert_eq!(ring_rows_3743(&su, &fixture).await, 1);
    sqlx::query("DELETE FROM hosted_agent_doorbell_ring WHERE connection_id = $1")
        .bind(fixture.connection)
        .execute(&su)
        .await
        .unwrap();
    // an open cooldown window from an earlier real ring, to prove the re-arm clears it
    sqlx::query(
        "UPDATE hosted_agent_doorbell SET window_started_at = now(), pending_trailing = false \
          WHERE connection_id = $1",
    )
    .bind(fixture.connection)
    .execute(&su)
    .await
    .unwrap();

    // a plain member is not allowed: the same 404 an unknown connection gets, no row
    let response = http
        .post(ring_url(&base, &fixture))
        .bearer_auth(&plain_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
    assert_eq!(ring_rows_3743(&su, &fixture).await, 0);

    // the admin: 202, re-armed, one ledger row, one audit row
    let response = http
        .post(ring_url(&base, &fixture))
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 202);
    let body: Value = response.json().await.unwrap();
    assert!(body["requestedAtMs"].as_i64().unwrap() > 0);
    assert!(
        body["nextAllowedAtMs"].as_i64().unwrap() - body["requestedAtMs"].as_i64().unwrap()
            >= 59_000
    );
    let (pending, window): (bool, Option<chrono::DateTime<chrono::Utc>>) = sqlx::query_as(
        "SELECT pending_trailing, window_started_at FROM hosted_agent_doorbell WHERE connection_id=$1",
    )
    .bind(fixture.connection)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        pending && window.is_none(),
        "the ring re-arms the existing row"
    );
    assert_eq!(ring_rows_3743(&su, &fixture).await, 1);
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action='hosted_agent.doorbell.ring_requested'",
    )
    .bind(fixture.workspace)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(audits, 1);

    // immediately again: cooldown
    let response = http
        .post(ring_url(&base, &fixture))
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 429);
    let retry: i64 = response
        .headers()
        .get("retry-after")
        .expect("Retry-After")
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((1..=60).contains(&retry), "{retry}");
    assert_eq!(
        ring_rows_3743(&su, &fixture).await,
        1,
        "a refused ring writes nothing"
    );

    // the connection's creator who is not an admin may ring (the agent's owner)
    sqlx::query(
        "UPDATE hosted_agent_doorbell_ring SET requested_at = now() - interval '2 minutes'",
    )
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("UPDATE hosted_agent_connection SET created_by=$3 WHERE workspace_id=$1 AND id=$2")
        .bind(fixture.workspace)
        .bind(fixture.connection)
        .bind(plain)
        .execute(&su)
        .await
        .unwrap();
    let response = http
        .post(ring_url(&base, &fixture))
        .bearer_auth(&plain_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 202, "the creator may ring");
    sqlx::query("UPDATE hosted_agent_connection SET created_by=$3 WHERE workspace_id=$1 AND id=$2")
        .bind(fixture.workspace)
        .bind(fixture.connection)
        .bind(
            sqlx::query_scalar::<_, Uuid>(
                "SELECT actor_member_id FROM token WHERE workspace_id=$1 AND label='doorbell-admin'",
            )
            .bind(fixture.workspace)
            .fetch_one(&su)
            .await
            .unwrap(),
        )
        .execute(&su)
        .await
        .unwrap();

    // five in the last hour (spaced past the cooldown) -> the hourly limit
    sqlx::query(
        "UPDATE hosted_agent_doorbell_ring SET requested_at = now() - interval '2 minutes'",
    )
    .execute(&su)
    .await
    .unwrap();
    for minutes in [10, 20, 30] {
        sqlx::query(
            "INSERT INTO hosted_agent_doorbell_ring (workspace_id, connection_id, requested_by, requested_at) \
             VALUES ($1,$2,$3, now() - make_interval(mins => $4))",
        )
        .bind(fixture.workspace)
        .bind(fixture.connection)
        .bind(plain)
        .bind(minutes)
        .execute(&su)
        .await
        .unwrap();
    }
    // 2 rows so far (admin's + creator's, both backdated to 2 min) + 3 inserted = 5
    assert_eq!(ring_rows_3743(&su, &fixture).await, 5);
    let response = http
        .post(ring_url(&base, &fixture))
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 429);
    let retry: i64 = response
        .headers()
        .get("retry-after")
        .unwrap()
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(
        retry > 60,
        "the hourly wait is minutes, not the cooldown: {retry}"
    );
    assert_eq!(ring_rows_3743(&su, &fixture).await, 5);

    // an inactive connection and an unknown one
    sqlx::query(
        "UPDATE hosted_agent_connection SET status='expired' WHERE workspace_id=$1 AND id=$2",
    )
    .bind(fixture.workspace)
    .bind(fixture.connection)
    .execute(&su)
    .await
    .unwrap();
    let response = http
        .post(ring_url(&base, &fixture))
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 409);
    let response = http
        .post(format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections/{}/doorbell/ring",
            fixture.workspace,
            Uuid::new_v4()
        ))
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);

    // the closed gate: an empty 404, the same as an unknown path, and no row
    let closed_base = start_server(momo_app_pool().await, false).await;
    let before = ring_rows_3743(&su, &fixture).await;
    let response = http
        .post(ring_url(&closed_base, &fixture))
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
    assert!(response.bytes().await.unwrap().is_empty());
    assert_eq!(ring_rows_3743(&su, &fixture).await, before);
}

/// RED PROOF (S4 security review M1 + the cap's own claim). (a) Six simultaneous rings
/// on one connection: exactly ONE is accepted — the doorbell-row lock is what makes the
/// 60-second cooldown a fact rather than a race. (b) The lock ORDER is the disconnect's
/// (connection, then doorbell): a disconnect holding the connection while it removes the
/// doorbell must never deadlock with a ring that arrives meanwhile; the ring sees a
/// settled state and answers, it is never aborted with 40P01. (c) The agent's recorded
/// owner may ring, and a member who has left the workspace may not.
///
/// Tamper table:
///   * drop `FOR UPDATE` on the doorbell row                      -> (a) more than one 202
///   * lock the doorbell before the connection (drop KEY SHARE)   -> (b) deadlock: the ring errors
///   * drop the `owner_human_id` branch                            -> (c) the owner gets 404
///   * skip the active-membership check                            -> (c) the departed member gets 202
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn manual_rings_are_serialized_follow_the_disconnect_lock_order_and_need_active_membership() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    let app = momo_app_pool().await;
    let base = start_server(app.clone(), true).await;
    let http = reqwest::Client::new();
    register_3743(&http, &base, &fixture).await;
    // the registration's own ring is not one of those counted here
    sqlx::query("DELETE FROM hosted_agent_doorbell_ring WHERE connection_id = $1")
        .bind(fixture.connection)
        .execute(&su)
        .await
        .unwrap();

    // (a) six at once
    let mut handles = Vec::new();
    for _ in 0..6 {
        let http = http.clone();
        let url = ring_url(&base, &fixture);
        let jwt = fixture.human_jwt.clone();
        handles.push(tokio::spawn(async move {
            http.post(url)
                .bearer_auth(jwt)
                .send()
                .await
                .unwrap()
                .status()
                .as_u16()
        }));
    }
    let mut statuses = Vec::new();
    for handle in handles {
        statuses.push(handle.await.unwrap());
    }
    assert_eq!(
        statuses.iter().filter(|status| **status == 202).count(),
        1,
        "exactly one ring is accepted: {statuses:?}"
    );
    assert!(
        statuses.iter().all(|status| matches!(*status, 202 | 429)),
        "{statuses:?}"
    );
    assert_eq!(ring_rows_3743(&su, &fixture).await, 1);

    // (b) a disconnect-shaped transaction holds the connection, then removes the doorbell,
    // while a ring starts in between
    sqlx::query("DELETE FROM hosted_agent_doorbell_ring")
        .execute(&su)
        .await
        .unwrap();
    let mut disconnect = su.begin().await.unwrap();
    sqlx::query(
        "SELECT id FROM hosted_agent_connection WHERE workspace_id=$1 AND id=$2 FOR UPDATE",
    )
    .bind(fixture.workspace)
    .bind(fixture.connection)
    .execute(&mut *disconnect)
    .await
    .unwrap();
    let ring = {
        let app = app.clone();
        let (workspace, connection, actor) = (
            fixture.workspace,
            fixture.connection,
            sqlx::query_scalar::<_, Uuid>(
                "SELECT actor_member_id FROM token WHERE workspace_id=$1 AND label='doorbell-admin'",
            )
            .bind(fixture.workspace)
            .fetch_one(&su)
            .await
            .unwrap(),
        );
        tokio::spawn(async move {
            momo_db::with_tenant_tx(&app, workspace, move |conn| {
                Box::pin(async move {
                    momo_webhook::request_manual_ring_in_tx(
                        conn, workspace, connection, actor, true,
                    )
                    .await
                })
            })
            .await
        })
    };
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        sqlx::query("DELETE FROM hosted_agent_doorbell WHERE workspace_id=$1 AND connection_id=$2")
            .bind(fixture.workspace)
            .bind(fixture.connection)
            .execute(&mut *disconnect),
    )
    .await
    .expect("the disconnect is never blocked by a ring that arrived meanwhile")
    .unwrap();
    disconnect.commit().await.unwrap();
    let outcome = ring
        .await
        .unwrap()
        .expect("the ring is answered, not aborted by a deadlock");
    assert_eq!(
        outcome,
        momo_webhook::RingOutcome::NotRegistered,
        "it saw the settled state after the disconnect"
    );

    // (c) the agent's recorded owner, and a member who left
    register_3743(&http, &base, &fixture).await;
    let (member, jwt) = plain_member_3743(&su, &fixture).await;
    sqlx::query(
        "UPDATE agent SET owner_human_id=$2 WHERE workspace_id=$1 AND member_id IN \
                 (SELECT agent_member_id FROM hosted_agent_connection WHERE id=$3)",
    )
    .bind(fixture.workspace)
    .bind(member)
    .bind(fixture.connection)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("DELETE FROM hosted_agent_doorbell_ring")
        .execute(&su)
        .await
        .unwrap();
    let response = http
        .post(ring_url(&base, &fixture))
        .bearer_auth(&jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.status(),
        202,
        "the agent's recorded owner may ring"
    );
    sqlx::query("DELETE FROM hosted_agent_doorbell_ring")
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("DELETE FROM workspace_membership WHERE workspace_id=$1 AND member_id=$2")
        .bind(fixture.workspace)
        .bind(member)
        .execute(&su)
        .await
        .unwrap();
    let response = http
        .post(ring_url(&base, &fixture))
        .bearer_auth(&jwt)
        .send()
        .await
        .unwrap();
    println!("departed member answered {}", response.status());
    assert_eq!(
        response.status(),
        404,
        "a member who left cannot ring (the route's own active-membership check answers, \
         not an earlier layer)"
    );
    assert_eq!(ring_rows_3743(&su, &fixture).await, 0);
}

/// ADR-0171 증보 (#8092): a registration asks for one ring and counts it with the rings people ask for. Registering again and again
/// registers every time and rings no more often than once a minute and five times an hour, and the answer says from when. Without
/// word from the sender the ring is `pending`; the sealed or plain key is in no answer.
///
/// RED: `record_ring_in_tx` taken out of `ask_first_ring_in_tx` (every registration rings); its `next_allowed_at` check.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn registering_again_and_again_does_not_ring_again_and_again() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let fixture = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let http = reqwest::Client::new();
    let register = || {
        let (http, base, fixture) = (&http, &base, &fixture);
        async move {
            let key = Uuid::new_v4().to_string();
            let response = http
                .put(doorbell_url(base, fixture))
                .bearer_auth(&fixture.human_jwt)
                .json(
                    &json!({"url": "https://example.com/automations/webhook/test", "secret": key}),
                )
                .send()
                .await
                .expect("register");
            assert_eq!(response.status(), 200);
            let body: Value = response.json().await.expect("body");
            assert!(!body.to_string().contains(&key), "{body}");
            let shown = format!("••••{}", &key[key.len() - 4..]);
            assert_eq!(body["secretMasked"], shown);
            body
        }
    };
    let armed = || async {
        sqlx::query_scalar::<_, bool>(
            "SELECT pending_trailing AND window_started_at IS NULL FROM hosted_agent_doorbell WHERE connection_id = $1",
        )
        .bind(fixture.connection)
        .fetch_one(&su)
        .await
        .expect("the doorbell")
    };
    let first = register().await;
    assert_eq!(first["ring"], json!({"result": "pending"}), "{first}");
    assert!(armed().await, "the sender's next drain rings it");

    let second = register().await;
    assert!(second["registeredAtMs"].as_i64() > first["registeredAtMs"].as_i64());
    assert_eq!(second["ring"]["result"], "limited", "{second}");
    let wait = second["ring"]["nextAllowedAtMs"].as_i64().expect("when")
        - chrono::Utc::now().timestamp_millis();
    assert!((50_000..=61_000).contains(&wait), "{wait}");
    assert!(!armed().await, "registered, and not rung");
    assert_eq!(ring_rows_3743(&su, &fixture).await, 1);

    // Nor does taking it away first.
    let gone = http
        .delete(doorbell_url(&base, &fixture))
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .expect("unregister");
    assert_eq!(gone.status(), 200);
    assert!(gone
        .json::<Value>()
        .await
        .expect("body")
        .get("ring")
        .is_none());
    assert_eq!(register().await["ring"]["result"], "limited");

    // And the button waits for the registration.
    let pressed = http
        .post(ring_url(&base, &fixture))
        .bearer_auth(&fixture.human_jwt)
        .send()
        .await
        .expect("ring");
    assert_eq!(pressed.status(), 429);
    sqlx::query(
        "UPDATE hosted_agent_doorbell_ring SET requested_at = now() - interval '61 seconds' WHERE connection_id = $1",
    )
    .bind(fixture.connection)
    .execute(&su)
    .await
    .unwrap();
    assert_eq!(register().await["ring"]["result"], "pending");
    assert!(armed().await);
}
