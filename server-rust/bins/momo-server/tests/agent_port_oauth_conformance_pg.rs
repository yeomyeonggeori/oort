//! ADR-0162 증보 1 / #1368 HAP-E7 — the MCP OAuth 2.1 authorization server, end
//! to end against PostgreSQL 18.
//!
//! The real Axum router runs against a `momo_app` (NOBYPASSRLS) pool, so every
//! answer below is produced by the same path a generic OAuth client reaches over
//! HTTP. `DATABASE_URL` is a superuser URL used only for migrations and
//! fixtures. Run it through `scripts/verify_agent_port_oauth.sh` so the database
//! is isolated, owned and reclaimed.
//!
//! ## The spine
//!
//! The title constraint of #1368 is "without bearer downgrade", and three tests
//! here are that constraint rather than a feature of it:
//!
//! * [`the_static_bearer_path_is_byte_identical_with_the_flag_on_and_off`] runs
//!   the same four static-bearer requests against two servers that differ only
//!   in the OAuth flag and compares the responses byte for byte — the 401
//!   challenges differ by exactly what ADR-0162 has the enabled server tell an
//!   OAuth-only host: the `resource_metadata` pointer (증보 11 OA2) and every
//!   scope a connection can hold (증보 21 DP1) — and pins both servers'
//!   challenges to frozen literals so a change on both sides cannot pass
//!   silently;
//! * [`the_three_credential_families_do_not_substitute_for_each_other`] takes
//!   each credential's secret and re-labels it as every other envelope;
//! * [`the_database_refuses_a_credential_class_its_connection_did_not_choose`]
//!   proves the invariant is in PostgreSQL, not only in Rust.

mod common;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use common::serve_state_with_connect_info;
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::{AgentPortConfig, AgentPortOauthConfig, RegisteredOauthClient};
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles_pg_env as ensure_schema_and_roles, momo_app_pool_with_max,
    superuser_pool,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "agent-port-oauth-pg-conformance-signing-secret";
const MODERN_VERSION: &str = "2026-07-28";
const PORT_PATH: &str = "/v1/mcp/agent-port";
const AUDIENCE: &str = "/v1/mcp/agent-port";
const ISSUER: &str = "https://oort.conformance.test";
const CONSENT_URL: &str = "https://app.oort.conformance.test/oauth/consent";
const CLIENT_ID: &str = "oort-conformance-client";
const REDIRECT_URI: &str = "https://client.conformance.test/callback";
const OTHER_REDIRECT_URI: &str = "https://client.conformance.test/second";
const PRM_PATH: &str = "/.well-known/oauth-protected-resource/v1/mcp/agent-port";
/// ADR-0162 증보 11 OA2: the path-less address, the same one document as [`PRM_PATH`].
const PRM_PATHLESS: &str = "/.well-known/oauth-protected-resource";
const ASM_PATH: &str = "/.well-known/oauth-authorization-server";
/// ADR-0162 증보 21 DP1: what an enabled server's 401 has a client ask for, spelled out.
const EVERY_SCOPE: &str = "agent:port:connect agent:inbox:read messages:read messages:write \
    agent:jobs:read agent:runs:callback workspace:propose workspace:initiate";

/// PKCE pair, fixed so the test is a byte-level canary rather than a
/// probabilistic one. Recomputed in [`challenge_for`] so a typo fails loudly.
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

fn challenge_for(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn resource() -> String {
    format!("{ISSUER}{AUDIENCE}")
}

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

async fn momo_app_pool() -> PgPool {
    momo_app_pool_with_max(16).await
}

fn oauth_config() -> AgentPortOauthConfig {
    AgentPortOauthConfig::for_tests(
        ISSUER,
        CONSENT_URL,
        vec![RegisteredOauthClient {
            client_id: CLIENT_ID.to_string(),
            redirect_uris: vec![REDIRECT_URI.to_string(), OTHER_REDIRECT_URI.to_string()],
        }],
    )
}

async fn start_server(pool: PgPool, oauth_enabled: bool) -> String {
    start_server_with(
        pool,
        if oauth_enabled {
            oauth_config()
        } else {
            AgentPortOauthConfig::default()
        },
    )
    .await
}

async fn start_server_with(pool: PgPool, oauth: AgentPortOauthConfig) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_agent_port(AgentPortConfig {
        external_origin: None,
        window_seconds: 60,
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: false,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: false,
        oauth,
    });
    serve_state_with_connect_info(state).await
}

/// A client that never follows a redirect: every `Location` this suite asserts
/// on is part of the contract, so following one would hide it.
fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("build a non-following HTTP client")
}

// ---------------------------------------------------------------------------
// fixture
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Fixture {
    workspace: Uuid,
    owner: Uuid,
    owner_jwt: String,
    member_jwt: String,
    oauth_agent: Uuid,
    oauth_connection: Uuid,
    static_agent: Uuid,
    static_connection: Uuid,
    static_bearer: String,
    connect_only_bearer: String,
    channel: Uuid,
}

fn raw_static_credential(workspace: Uuid) -> String {
    format!(
        "momo_agent_v1.{workspace}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    )
}

async fn seed_human(pool: &PgPool, workspace: Uuid, role: &str, label: &str) -> (Uuid, String) {
    let human = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'human',$3,$4)",
    )
    .bind(human)
    .bind(workspace)
    .bind(label)
    .bind(format!("{label}-{}", human.simple()))
    .execute(pool)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) VALUES($1,$2,$3,true)",
    )
    .bind(human)
    .bind(workspace)
    .bind(format!("{human}@oauth.test"))
    .execute(pool)
    .await
    .expect("seed human identity");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) \
         VALUES($1,$2,$3::membership_role)",
    )
    .bind(workspace)
    .bind(human)
    .bind(role)
    .execute(pool)
    .await
    .expect("seed human membership");
    let jwt = momo_auth::sign_access(human, workspace, &[], TEST_JWT_SECRET)
        .expect("sign a human App JWT")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1,'session',$2,digest($3::text,'sha256'),ARRAY[]::text[],'oauth-conformance')",
    )
    .bind(workspace)
    .bind(human)
    .bind(&jwt)
    .execute(pool)
    .await
    .expect("record the human session token");
    (human, jwt)
}

async fn seed_sentinel_agent(pool: &PgPool, workspace: Uuid, owner: Uuid, label: &str) -> Uuid {
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'agent',$3,$4)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(label)
    .bind(format!("{label}-{}", agent.simple()))
    .execute(pool)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config, \
                           classification, classification_status, classification_source, \
                           classified_at) \
         VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb, \
                'team','classified','legacy_team_hosted',now())",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(pool)
    .await
    .expect("seed sentinel agent row");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(pool)
    .await
    .expect("seed agent membership");
    // Paused: ADR-0162 D6 says only a successful activation may unpause, and the
    // OAuth arm's activation is the token exchange.
    sqlx::query(
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1,$2,$3,true)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(pool)
    .await
    .expect("seed agent profile");
    agent
}

async fn seed(pool: &PgPool) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1,$2,$2)")
        .bind(workspace)
        .bind(format!("oauth-{}", workspace.simple()))
        .execute(pool)
        .await
        .expect("seed workspace");

    let (owner, owner_jwt) = seed_human(pool, workspace, "owner", "Owner").await;
    let (_member, member_jwt) = seed_human(pool, workspace, "member", "Member").await;

    let oauth_agent = seed_sentinel_agent(pool, workspace, owner, "oauthagent").await;
    let static_agent = seed_sentinel_agent(pool, workspace, owner, "staticagent").await;

    let channel = Uuid::new_v4();
    // Listed in channel browse, as a new public channel is (ADR-0224 D2): open to people (D13).
    sqlx::query(
        "INSERT INTO channel(id, workspace_id, kind, name, browse_listed) \
         VALUES($1,$2,'public',$3,true)",
    )
    .bind(channel)
    .bind(workspace)
    .bind(format!("general-{}", channel.simple()))
    .execute(pool)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
        .bind(channel)
        .bind(workspace)
        .execute(pool)
        .await
        .expect("seed channel_seq");
    for member in [owner, static_agent] {
        sqlx::query("INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)")
            .bind(workspace)
            .bind(channel)
            .bind(member)
            .execute(pool)
            .await
            .expect("seed membership");
    }

    // The OAuth arm's starting point: `pairing_pending`, `auth_mode='oauth'`,
    // and — per migration 074 — no pairing challenge at all. The consent
    // deadline is the one ADR-0162 증보 11 OA1 gives every waiting connection.
    let oauth_connection = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection( \
           id,workspace_id,agent_member_id,status,auth_mode,pairing_expires_at,created_by) \
         VALUES($1,$2,$3,'pairing_pending','oauth',now() + interval '15 minutes',$4)",
    )
    .bind(oauth_connection)
    .bind(workspace)
    .bind(oauth_agent)
    .bind(owner)
    .execute(pool)
    .await
    .expect("seed oauth connection");

    // The static arm, fully active, so the no-downgrade comparison exercises a
    // real credential rather than only the unauthenticated challenges.
    let static_connection = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection( \
           id,workspace_id,agent_member_id,status,auth_mode,pairing_consumed_at,detected_at, \
           detected_by,confirmed_by,confirmed_at,approved_channel_ids,approved_scopes,created_by) \
         VALUES($1,$2,$3,'detected','static_bearer',now(),now(),$4,$5,now(),$6, \
           ARRAY['agent:port:connect','messages:read']::text[],$5)",
    )
    .bind(static_connection)
    .bind(workspace)
    .bind(static_agent)
    .bind(static_agent)
    .bind(owner)
    .bind(vec![channel])
    .execute(pool)
    .await
    .expect("seed static connection");
    let static_bearer = raw_static_credential(workspace);
    let static_token: Uuid = sqlx::query_scalar(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                           credential_class, hosted_connection_id, audience, created_by) \
         VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'), \
                ARRAY['agent:port:connect','messages:read']::text[],'hosted agent port', \
                'hosted_active',$4,$5,$6) RETURNING id",
    )
    .bind(workspace)
    .bind(static_agent)
    .bind(&static_bearer)
    .bind(static_connection)
    .bind(AUDIENCE)
    .bind(owner)
    .fetch_one(pool)
    .await
    .expect("seed static hosted bearer");
    sqlx::query(
        "UPDATE hosted_agent_connection SET status='active', active_token_id=$3, \
           proved_at=now(), proved_by=$4 WHERE workspace_id=$1 AND id=$2",
    )
    .bind(workspace)
    .bind(static_connection)
    .bind(static_token)
    .bind(static_agent)
    .execute(pool)
    .await
    .expect("activate static connection");
    sqlx::query(
        "UPDATE agent_profile SET paused=false WHERE workspace_id=$1 AND agent_member_id=$2",
    )
    .bind(workspace)
    .bind(static_agent)
    .execute(pool)
    .await
    .expect("unpause the static sentinel");

    // A generic agent bearer with no hosted binding, used as the "wrong scope"
    // arm of the byte-identity comparison.
    let connect_only_bearer = raw_static_credential(workspace);
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'), \
                ARRAY['messages:read']::text[],'generic')",
    )
    .bind(workspace)
    .bind(static_agent)
    .bind(&connect_only_bearer)
    .execute(pool)
    .await
    .expect("seed a scopeless generic bearer");

    Fixture {
        workspace,
        owner,
        owner_jwt,
        member_jwt,
        oauth_agent,
        oauth_connection,
        static_agent,
        static_connection,
        static_bearer,
        connect_only_bearer,
        channel,
    }
}

// ---------------------------------------------------------------------------
// wire helpers
// ---------------------------------------------------------------------------

fn authorize_url(base: &str, overrides: &[(&str, &str)]) -> String {
    let resource = resource();
    let mut params: Vec<(String, String)> = vec![
        ("response_type".into(), "code".into()),
        ("client_id".into(), CLIENT_ID.into()),
        ("redirect_uri".into(), REDIRECT_URI.into()),
        ("scope".into(), "agent:port:connect messages:read".into()),
        ("state".into(), "opaque-client-state".into()),
        ("code_challenge".into(), CHALLENGE.into()),
        ("code_challenge_method".into(), "S256".into()),
        ("resource".into(), resource),
    ];
    for (key, value) in overrides {
        params.retain(|(existing, _)| existing != key);
        if !value.is_empty() {
            params.push(((*key).to_string(), (*value).to_string()));
        }
    }
    let query = params
        .iter()
        .map(|(key, value)| {
            format!(
                "{}={}",
                momo_mcp::oauth::percent_encode_query_value(key),
                momo_mcp::oauth::percent_encode_query_value(value)
            )
        })
        .collect::<Vec<_>>()
        .join("&");
    format!("{base}/v1/oauth/authorize?{query}")
}

async fn authorize(
    client: &reqwest::Client,
    base: &str,
    overrides: &[(&str, &str)],
) -> (u16, String) {
    let response = client
        .get(authorize_url(base, overrides))
        .send()
        .await
        .expect("authorize responds");
    let status = response.status().as_u16();
    let location = response
        .headers()
        .get("location")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    (status, location)
}

/// Pull the `request=` envelope out of the consent redirect.
fn request_envelope(location: &str) -> String {
    let (_, query) = location
        .split_once("request=")
        .expect("consent carries a request id");
    percent_decode(query)
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).expect("ascii hex");
            out.push(u8::from_str_radix(hex, 16).expect("valid percent escape"));
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).expect("decoded query value is utf-8")
}

fn query_param(location: &str, key: &str) -> Option<String> {
    let (_, query) = location.split_once('?')?;
    query.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        (name == key).then(|| percent_decode(value))
    })
}

async fn decide(
    client: &reqwest::Client,
    base: &str,
    fixture: &Fixture,
    jwt: &str,
    verb: &str,
    body: Value,
) -> (u16, Value) {
    let response = client
        .post(format!(
            "{base}/v1/workspaces/{}/oauth/authorization-requests/{verb}",
            fixture.workspace
        ))
        .bearer_auth(jwt)
        .json(&body)
        .send()
        .await
        .expect("decision responds");
    let status = response.status().as_u16();
    let value = response.json::<Value>().await.unwrap_or(Value::Null);
    (status, value)
}

async fn post_token(
    client: &reqwest::Client,
    base: &str,
    form: &[(&str, &str)],
) -> (u16, Value, Option<String>) {
    let response = client
        .post(format!("{base}/v1/oauth/token"))
        .form(form)
        .send()
        .await
        .expect("token endpoint responds");
    let status = response.status().as_u16();
    let cache = response
        .headers()
        .get("cache-control")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let value = response.json::<Value>().await.unwrap_or(Value::Null);
    (status, value, cache)
}

fn modern_body(method: &str, extra: Value) -> Value {
    let mut params = json!({
        "_meta": {
            "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {}
        }
    });
    for (key, value) in extra.as_object().expect("extra params are an object") {
        params
            .as_object_mut()
            .expect("params object")
            .insert(key.clone(), value.clone());
    }
    json!({"jsonrpc": "2.0", "id": "fixed-request-id", "method": method, "params": params})
}

/// One Agent Port POST reduced to the bytes that make up its contract.
///
/// `date` and `content-length` are excluded because they are not decisions; the
/// challenge header, the status and the whole body are.
async fn port_call(
    client: &reqwest::Client,
    base: &str,
    bearer: Option<&str>,
    method: &str,
    extra: Value,
) -> (u16, String, String, Vec<u8>) {
    let body = modern_body(method, extra);
    let mut request = client
        .post(format!("{base}{PORT_PATH}"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MODERN_VERSION)
        .header("mcp-method", method);
    if let Some(bearer) = bearer {
        request = request.bearer_auth(bearer);
    }
    let response = request
        .json(&body)
        .send()
        .await
        .expect("agent port responds");
    let status = response.status().as_u16();
    let challenge = response
        .headers()
        .get("www-authenticate")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let cache = response
        .headers()
        .get("cache-control")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let bytes = response.bytes().await.expect("body bytes").to_vec();
    (status, challenge, cache, bytes)
}

// ---------------------------------------------------------------------------
// full-loop helper
// ---------------------------------------------------------------------------

/// Metadata → authorize → consent → code → token. Returns the issuance body.
async fn complete_flow(
    client: &reqwest::Client,
    base: &str,
    fixture: &Fixture,
    scopes: &[&str],
) -> Value {
    let (status, location) = authorize(client, base, &[]).await;
    assert_eq!(status, 302, "authorize redirects to the consent surface");
    let envelope = request_envelope(&location);
    let (status, decision) = decide(
        client,
        base,
        fixture,
        &fixture.owner_jwt,
        "approve",
        json!({
            "request": envelope,
            "connectionId": fixture.oauth_connection,
            "approvedScopes": scopes,
            "approvedChannelIds": [fixture.channel],
        }),
    )
    .await;
    assert_eq!(status, 200, "owner approval succeeds: {decision}");
    let redirect = decision["redirectTo"]
        .as_str()
        .expect("redirectTo")
        .to_string();
    let code = query_param(&redirect, "code").expect("approval returns a code");
    let (status, body, cache) = post_token(
        client,
        base,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT_ID),
            ("code", &code),
            ("code_verifier", VERIFIER),
            ("redirect_uri", REDIRECT_URI),
            ("resource", &resource()),
        ],
    )
    .await;
    assert_eq!(status, 200, "token exchange succeeds: {body}");
    assert_eq!(cache.as_deref(), Some("no-store"));
    body
}

/// One fresh, approved, unconsumed authorization code.
async fn mint_code(client: &reqwest::Client, base: &str, fixture: &Fixture) -> String {
    let (_, location) = authorize(client, base, &[]).await;
    let envelope = request_envelope(&location);
    let (status, decision) = decide(
        client,
        base,
        fixture,
        &fixture.owner_jwt,
        "approve",
        json!({
            "request": envelope,
            "connectionId": fixture.oauth_connection,
            "approvedScopes": ["agent:port:connect"],
            "approvedChannelIds": [],
        }),
    )
    .await;
    assert_eq!(status, 200, "{decision}");
    query_param(decision["redirectTo"].as_str().expect("redirectTo"), "code").expect("a code")
}

// ---------------------------------------------------------------------------
// 1. disabled is indistinguishable from unimplemented
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn every_oauth_surface_is_absent_while_the_flag_is_off() {
    ensure_schema_and_roles();
    let pool = momo_app_pool().await;
    let base = start_server(pool, false).await;
    let client = client();

    for path in [PRM_PATH, PRM_PATHLESS, ASM_PATH] {
        let response = client
            .get(format!("{base}{path}"))
            .send()
            .await
            .expect("well-known responds");
        assert_eq!(
            response.status().as_u16(),
            404,
            "{path} must not be advertised"
        );
        assert!(
            response.bytes().await.expect("body").is_empty(),
            "{path} must not answer with a document"
        );
    }
    let (status, location) = authorize(&client, &base, &[]).await;
    assert_eq!(status, 404);
    assert!(location.is_empty(), "a disabled server redirects nowhere");
    let (status, _, _) = post_token(
        &client,
        &base,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT_ID),
        ],
    )
    .await;
    assert_eq!(status, 404);
    let response = client
        .post(format!("{base}/v1/oauth/revoke"))
        .form(&[("token", "x"), ("client_id", CLIENT_ID)])
        .send()
        .await
        .expect("revoke responds");
    assert_eq!(response.status().as_u16(), 404);
}

// ---------------------------------------------------------------------------
// 2. the no-downgrade spine
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_static_bearer_path_is_byte_identical_with_the_flag_on_and_off() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let disabled = start_server(momo_app_pool().await, false).await;
    let enabled = start_server(momo_app_pool().await, true).await;

    // Four requests that between them cover the whole static admission ladder:
    // no credential, a live credential missing the connect scope, an
    // unrecognised string, and a real hosted static bearer doing real work.
    let scenarios: Vec<(&str, Option<&str>, &str, Value)> = vec![
        ("missing", None, "server/discover", json!({})),
        (
            "insufficient",
            Some(fixture.connect_only_bearer.as_str()),
            "server/discover",
            json!({}),
        ),
        (
            "unknown",
            Some("momo_agent_v1.00000000-0000-7000-8000-000000000001.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            "server/discover",
            json!({}),
        ),
        (
            "live",
            Some(fixture.static_bearer.as_str()),
            "tools/list",
            json!({}),
        ),
    ];

    // ADR-0162 증보 11 OA2 and 증보 21 DP1 narrow "byte identical" to two sentences: ① the disabled
    // server's answers are what they always were (pinned to frozen literals below), and ② on the
    // enabled server the ONLY difference is the 401's `WWW-Authenticate`: its `scope` names every
    // scope a connection can hold, and it gains
    // `, resource_metadata="<the configured metadata address>"`. Status, Cache-Control and body
    // stay byte-compared for all four; the 403 and the live call compare their challenge too.
    let hinted = |challenge: &str| {
        let scopes = challenge.replace("agent:port:connect", EVERY_SCOPE);
        format!("{scopes}, resource_metadata=\"{ISSUER}{PRM_PATH}\"")
    };
    for (label, bearer, method, extra) in &scenarios {
        let off = port_call(&client, &disabled, *bearer, method, extra.clone()).await;
        let on = port_call(&client, &enabled, *bearer, method, extra.clone()).await;
        assert_eq!(off.0, on.0, "{label}: status differs with the OAuth flag");
        if off.0 == 401 {
            assert_eq!(
                on.1,
                hinted(&off.1),
                "{label}: the enabled 401 adds what a host asks with and nothing else"
            );
        } else {
            assert_eq!(off.1, on.1, "{label}: WWW-Authenticate differs");
        }
        assert_eq!(off.2, on.2, "{label}: Cache-Control differs");
        assert_eq!(
            off.3, on.3,
            "{label}: response body differs with the OAuth flag"
        );
    }

    // Frozen literals, so a change applied to BOTH servers still fails here.
    // The disabled server keeps the exact bytes HAP-E2 sealed (sentence ①).
    let (status, challenge, cache, _) =
        port_call(&client, &disabled, None, "server/discover", json!({})).await;
    assert_eq!(status, 401);
    assert_eq!(challenge, "Bearer scope=\"agent:port:connect\"");
    assert_eq!(cache, "private, no-store");
    let (status, challenge, _, _) = port_call(
        &client,
        &disabled,
        Some("not-a-credential"),
        "server/discover",
        json!({}),
    )
    .await;
    assert_eq!(status, 401);
    assert_eq!(
        challenge,
        "Bearer error=\"invalid_token\", scope=\"agent:port:connect\""
    );
    // And the enabled server's two 401s, spelled out (sentence ②).
    let (status, challenge, cache, _) =
        port_call(&client, &enabled, None, "server/discover", json!({})).await;
    assert_eq!(status, 401);
    assert_eq!(
        challenge,
        "Bearer scope=\"agent:port:connect agent:inbox:read messages:read messages:write agent:jobs:read agent:runs:callback workspace:propose workspace:initiate\", resource_metadata=\"https://oort.conformance.test/.well-known/oauth-protected-resource/v1/mcp/agent-port\""
    );
    assert_eq!(cache, "private, no-store");
    let (status, challenge, _, _) = port_call(
        &client,
        &enabled,
        Some("not-a-credential"),
        "server/discover",
        json!({}),
    )
    .await;
    assert_eq!(status, 401);
    assert_eq!(
        challenge,
        "Bearer error=\"invalid_token\", scope=\"agent:port:connect agent:inbox:read messages:read messages:write agent:jobs:read agent:runs:callback workspace:propose workspace:initiate\", resource_metadata=\"https://oort.conformance.test/.well-known/oauth-protected-resource/v1/mcp/agent-port\""
    );
    let (status, challenge, _, _) = port_call(
        &client,
        &enabled,
        Some(fixture.connect_only_bearer.as_str()),
        "server/discover",
        json!({}),
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(
        challenge,
        "Bearer error=\"insufficient_scope\", scope=\"agent:port:connect\""
    );

    // And the static connection is untouched by the flag being on.
    let (status, auth_mode): (String, String) = sqlx::query_as(
        "SELECT status::text, auth_mode FROM hosted_agent_connection WHERE workspace_id=$1 AND id=$2",
    )
    .bind(fixture.workspace)
    .bind(fixture.static_connection)
    .fetch_one(&super_pool)
    .await
    .expect("read the static connection");
    assert_eq!(
        (status.as_str(), auth_mode.as_str()),
        ("active", "static_bearer")
    );
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_three_credential_families_do_not_substitute_for_each_other() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    let issuance = complete_flow(
        &client,
        &base,
        &fixture,
        &["agent:port:connect", "messages:read"],
    )
    .await;
    let access = issuance["access_token"]
        .as_str()
        .expect("access token")
        .to_string();
    let refresh = issuance["refresh_token"]
        .as_str()
        .expect("refresh token")
        .to_string();

    let secret_of = |envelope: &str| envelope.rsplit('.').next().unwrap_or_default().to_string();
    let relabel = |envelope: &str, prefix: &str| {
        format!("{prefix}.{}.{}", fixture.workspace, secret_of(envelope))
    };

    // The stored digest covers the whole envelope, so every re-label below
    // hashes to a value no row carries. Each of these is a distinct promotion
    // attempt: static→oauth, oauth→static, refresh→access, code→access.
    for (label, presented) in [
        (
            "static as oauth",
            relabel(&fixture.static_bearer, "momo_oauth_at_v1"),
        ),
        ("oauth as static", relabel(&access, "momo_agent_v1")),
        ("refresh as access", relabel(&refresh, "momo_oauth_at_v1")),
        ("refresh presented raw", refresh.clone()),
        ("oauth as pairing", relabel(&access, "momo_pair_v1")),
    ] {
        let (status, _, _, _) = port_call(
            &client,
            &base,
            Some(&presented),
            "server/discover",
            json!({}),
        )
        .await;
        assert_eq!(
            status, 401,
            "{label} must not authenticate at the Agent Port"
        );
    }

    // The genuine access credential does work, so the refusals above are about
    // the labels rather than about the surface being broken.
    let (status, _, _, _) = port_call(&client, &base, Some(&access), "tools/list", json!({})).await;
    assert_eq!(
        status, 200,
        "the real OAuth access credential is a principal"
    );
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_database_refuses_a_credential_class_its_connection_did_not_choose() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;

    // A static credential on the OAuth connection.
    let error = sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                           credential_class, hosted_connection_id, audience) \
         VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'), \
                ARRAY['agent:port:connect']::text[],'x','hosted_active',$4,$5)",
    )
    .bind(fixture.workspace)
    .bind(fixture.oauth_agent)
    .bind(raw_static_credential(fixture.workspace))
    .bind(fixture.oauth_connection)
    .bind(AUDIENCE)
    .execute(&super_pool)
    .await
    .expect_err("a static credential on an oauth connection must be refused");
    assert!(
        error
            .to_string()
            .contains("static hosted credential on a oauth connection"),
        "unexpected refusal: {error}"
    );

    // And an OAuth credential on the static connection.
    let error = sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                           credential_class, hosted_connection_id, audience, expires_at, \
                           oauth_client_id, oauth_request_id) \
         VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'), \
                ARRAY['agent:port:connect']::text[],'x','hosted_oauth_access',$4,$5, \
                now() + interval '1 hour',$6,$7)",
    )
    .bind(fixture.workspace)
    .bind(fixture.static_agent)
    .bind(raw_static_credential(fixture.workspace))
    .bind(fixture.static_connection)
    .bind(AUDIENCE)
    .bind(CLIENT_ID)
    .bind(Uuid::new_v4())
    .execute(&super_pool)
    .await
    .expect_err("an oauth credential on a static connection must be refused");
    assert!(
        error
            .to_string()
            .contains("oauth hosted credential on a static_bearer connection"),
        "unexpected refusal: {error}"
    );
}

// ---------------------------------------------------------------------------
// 3. metadata truthfulness and issuer/resource stability
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn metadata_names_the_configured_issuer_and_no_unimplemented_capability() {
    ensure_schema_and_roles();
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    // Every header a proxy or a caller could use to move the identity.
    let prm: Value = client
        .get(format!("{base}{PRM_PATH}"))
        .header("host", "evil.example")
        .header("x-forwarded-host", "evil.example")
        .header("x-forwarded-proto", "http")
        .header("forwarded", "host=evil.example;proto=http")
        .send()
        .await
        .expect("protected resource metadata responds")
        .json()
        .await
        .expect("PRM is JSON");
    assert_eq!(prm["resource"], json!(resource()));
    assert_eq!(prm["authorization_servers"], json!([ISSUER]));
    assert_eq!(prm["bearer_methods_supported"], json!(["header"]));
    assert_eq!(
        prm["scopes_supported"],
        json!(momo_auth::HOSTED_AGENT_SCOPES)
    );

    let asm: Value = client
        .get(format!("{base}{ASM_PATH}"))
        .header("host", "evil.example")
        .header("x-forwarded-host", "evil.example")
        .send()
        .await
        .expect("authorization server metadata responds")
        .json()
        .await
        .expect("ASM is JSON");
    assert_eq!(asm["issuer"], json!(ISSUER));
    assert_eq!(
        asm["authorization_endpoint"],
        json!(format!("{ISSUER}/v1/oauth/authorize"))
    );
    assert_eq!(
        asm["token_endpoint"],
        json!(format!("{ISSUER}/v1/oauth/token"))
    );
    assert_eq!(
        asm["revocation_endpoint"],
        json!(format!("{ISSUER}/v1/oauth/revoke"))
    );
    assert_eq!(asm["code_challenge_methods_supported"], json!(["S256"]));
    assert_eq!(
        asm["grant_types_supported"],
        json!(["authorization_code", "refresh_token"])
    );
    assert_eq!(
        asm["token_endpoint_auth_methods_supported"],
        json!(["none"])
    );
    assert_eq!(
        asm["authorization_response_iss_parameter_supported"],
        json!(true)
    );
    let rendered = asm.to_string();
    for absent in [
        "registration_endpoint",
        "client_id_metadata_document",
        "client_secret",
        "introspection_endpoint",
        "\"plain\"",
    ] {
        assert!(
            !rendered.contains(absent),
            "{absent} must not be advertised"
        );
    }
    assert_eq!(CHALLENGE, challenge_for(VERIFIER), "PKCE fixture drifted");
}

// ---------------------------------------------------------------------------
// 3b. ADR-0162 증보 11 (#6793): an OAuth-only host finds the door
// ---------------------------------------------------------------------------

/// A server with only the human-subject arm (`oort login`) open: same issuer, hosted arm closed.
async fn start_dev_login_only_server(pool: PgPool) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_agent_port(AgentPortConfig {
        external_origin: None,
        window_seconds: 60,
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: false,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: false,
        oauth: AgentPortOauthConfig::for_tests_dev_login(
            ISSUER,
            "https://app.oort.conformance.test/oauth/cli",
        ),
    });
    serve_state_with_connect_info(state).await
}

/// One Agent Port POST with extra request headers; the challenge only.
async fn challenge_with_headers(
    client: &reqwest::Client,
    base: &str,
    bearer: Option<&str>,
    headers: &[(&str, &str)],
) -> (u16, String) {
    let mut request = client
        .post(format!("{base}{PORT_PATH}"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MODERN_VERSION)
        .header("mcp-method", "server/discover");
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    if let Some(bearer) = bearer {
        request = request.bearer_auth(bearer);
    }
    let response = request
        .json(&modern_body("server/discover", json!({})))
        .send()
        .await
        .expect("agent port responds");
    let status = response.status().as_u16();
    let challenge = response
        .headers()
        .get("www-authenticate")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    (status, challenge)
}

/// The value of one parameter of a challenge: `name="…"`.
fn challenge_param(challenge: &str, name: &str) -> Option<String> {
    let opening = format!("{name}=\"");
    let rest = &challenge[challenge.find(&opening)? + opening.len()..];
    Some(rest[..rest.find('"')?].to_string())
}

/// The `resource_metadata="…"` of a challenge.
fn pointed_metadata(challenge: &str) -> Option<String> {
    challenge_param(challenge, "resource_metadata")
}

/// OA-T6 · P3 · invariant 4: on an enabled server both 401s (no credential, a wrong one) point at
/// the configured metadata address, and no `Host` / `Forwarded` / `X-Forwarded-*` moves it. The
/// 403 is unchanged. A server whose hosted arm is closed but whose `oort login` arm is open shares
/// the issuer and still points at nothing (negative control: the pointer follows the hosted arm).
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn an_enabled_401_points_at_the_configured_metadata_and_no_header_moves_it() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let enabled = start_server(momo_app_pool().await, true).await;
    let expected = format!("{ISSUER}{PRM_PATH}");
    let spoofed: &[(&str, &str)] = &[
        ("host", "evil.example"),
        ("x-forwarded-host", "evil.example"),
        ("x-forwarded-proto", "http"),
        ("forwarded", "host=evil.example;proto=http"),
    ];
    for headers in [&[][..], spoofed] {
        for bearer in [None, Some("not-a-credential")] {
            let (status, challenge) =
                challenge_with_headers(&client, &enabled, bearer, headers).await;
            assert_eq!(status, 401, "{bearer:?} {headers:?}");
            assert_eq!(
                pointed_metadata(&challenge).as_deref(),
                Some(expected.as_str()),
                "{bearer:?} {headers:?}: {challenge}"
            );
            assert!(!challenge.contains("evil.example"), "{challenge}");
        }
    }
    let (status, challenge) = challenge_with_headers(
        &client,
        &enabled,
        Some(fixture.connect_only_bearer.as_str()),
        &[],
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(
        challenge,
        "Bearer error=\"insufficient_scope\", scope=\"agent:port:connect\""
    );

    let dev_only = start_dev_login_only_server(momo_app_pool().await).await;
    let (status, challenge) = challenge_with_headers(&client, &dev_only, None, &[]).await;
    assert_eq!(status, 401);
    assert_eq!(challenge, "Bearer scope=\"agent:port:connect\"");
    for path in [PRM_PATH, PRM_PATHLESS] {
        let response = client
            .get(format!("{dev_only}{path}"))
            .send()
            .await
            .expect("well-known responds");
        assert_eq!(
            response.status().as_u16(),
            404,
            "{path} on a dev-login-only server"
        );
    }
    let response = client
        .get(format!("{dev_only}{ASM_PATH}"))
        .send()
        .await
        .expect("authorization server metadata responds");
    assert_eq!(
        response.status().as_u16(),
        200,
        "the oort login arm keeps its own metadata (positive control)"
    );
}

/// OA-T7: the path-less address serves the very bytes of the path-ful one (one canonical resource,
/// from configuration even under a spoofed `Host`), and neither advertises self-registration, a
/// client metadata document or a client secret.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_pathless_metadata_is_the_pathful_document() {
    ensure_schema_and_roles();
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let mut documents = Vec::new();
    for path in [PRM_PATH, PRM_PATHLESS] {
        let response = client
            .get(format!("{base}{path}"))
            .header("host", "evil.example")
            .header("x-forwarded-host", "evil.example")
            .send()
            .await
            .expect("metadata responds");
        assert_eq!(response.status().as_u16(), 200, "{path}");
        documents.push(response.bytes().await.expect("body").to_vec());
    }
    assert_eq!(documents[0], documents[1], "one document at both addresses");
    let document: Value = serde_json::from_slice(&documents[0]).expect("JSON");
    assert_eq!(document["resource"], json!(resource()));
    assert_eq!(document["authorization_servers"], json!([ISSUER]));
    let rendered = document.to_string();
    for absent in [
        "registration_endpoint",
        "client_id_metadata_document",
        "client_secret",
        "evil.example",
    ] {
        assert!(
            !rendered.contains(absent),
            "{absent} must not appear: {rendered}"
        );
    }
}

/// Ask for the scopes `asked`, approve the fixture's OAuth connection for `scopes` and exchange the
/// code; the issuance body.
async fn oauth_grant_for(
    client: &reqwest::Client,
    base: &str,
    fixture: &Fixture,
    resource_value: &str,
    asked: &str,
    scopes: &[&str],
) -> Value {
    let (status, location) = authorize(
        client,
        base,
        &[("scope", asked), ("resource", resource_value)],
    )
    .await;
    assert_eq!(status, 302, "authorize redirects to the consent surface");
    let (status, decision) = decide(
        client,
        base,
        fixture,
        &fixture.owner_jwt,
        "approve",
        json!({
            "request": request_envelope(&location),
            "connectionId": fixture.oauth_connection,
            "approvedScopes": scopes,
            "approvedChannelIds": [fixture.channel],
        }),
    )
    .await;
    assert_eq!(status, 200, "owner approval succeeds: {decision}");
    let code = query_param(decision["redirectTo"].as_str().expect("redirectTo"), "code")
        .expect("approval returns a code");
    let (status, body, _) = post_token(
        client,
        base,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT_ID),
            ("code", &code),
            ("code_verifier", VERIFIER),
            ("redirect_uri", REDIRECT_URI),
            ("resource", resource_value),
        ],
    )
    .await;
    assert_eq!(status, 200, "token exchange succeeds: {body}");
    body
}

/// `tools/list` as `(name, annotations)` pairs, and the raw body.
async fn listed_tools(
    client: &reqwest::Client,
    base: &str,
    bearer: &str,
) -> (Vec<(String, Option<Value>)>, String) {
    let (status, _, _, bytes) =
        port_call(client, base, Some(bearer), "tools/list", json!({})).await;
    assert_eq!(status, 200);
    let body: Value = serde_json::from_slice(&bytes).expect("JSON");
    let tools = body["result"]["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .map(|tool| {
            (
                tool["name"].as_str().expect("name").to_string(),
                tool.get("annotations").cloned(),
            )
        })
        .collect();
    (tools, String::from_utf8(bytes).expect("utf-8"))
}

/// The whole road an OAuth-only host walks (ADR-0162 증보 11, MCP authorization order), on one
/// enabled server and with nothing but what each answer says: call without a credential → read the
/// 401's pointer and the scopes it names → that metadata (and the path-less twin) → the authorization
/// server metadata it names → authorize for those scopes → the person's consent → code exchange →
/// `tools/list`. 증보 21 DP1: the 401 has the host ask for every scope, and the person approves fewer;
/// the grant and its renewals hold what the person approved. Then OA-T8 on the list: every tool
/// carries `annotations` with `readOnlyHint` alone, true for exactly the reading tools, while the
/// static connection's list on the same server carries no `annotations` key. RED: a 401 that names the
/// connect scope alone (the host asks for that one, and the approval below is refused).
///
/// The connection is the fixture's seeded waiting OAuth connection: making one over HTTP is
/// #3524's road, outside this issue.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn an_oauth_only_host_walks_from_an_anonymous_call_to_a_hinted_tool_list() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    // 1 · 2: no credential, and the 401 names the metadata by the configured issuer.
    let (status, challenge, _, _) =
        port_call(&client, &base, None, "server/discover", json!({})).await;
    assert_eq!(status, 401);
    let asked = challenge_param(&challenge, "scope").expect("the 401 names the scopes");
    assert_eq!(asked, EVERY_SCOPE);
    let pointed = pointed_metadata(&challenge).expect("the 401 points at the metadata");
    let path = pointed
        .strip_prefix(ISSUER)
        .expect("the pointer is on the configured issuer")
        .to_string();
    assert_eq!(path, PRM_PATH);

    // 3: the metadata at that path, and the path-less twin a client tries next, agree.
    let prm: Value = client
        .get(format!("{base}{path}"))
        .send()
        .await
        .expect("metadata responds")
        .json()
        .await
        .expect("metadata JSON");
    let twin: Value = client
        .get(format!("{base}{PRM_PATHLESS}"))
        .send()
        .await
        .expect("path-less metadata responds")
        .json()
        .await
        .expect("path-less metadata JSON");
    assert_eq!(prm, twin);
    let resource_value = prm["resource"].as_str().expect("resource").to_string();
    assert_eq!(resource_value, resource());
    let issuer = prm["authorization_servers"][0]
        .as_str()
        .expect("an authorization server")
        .to_string();
    assert_eq!(issuer, ISSUER);

    // 4: the authorization server's own metadata, at the RFC 8414 address of that issuer.
    let asm: Value = client
        .get(format!("{base}{ASM_PATH}"))
        .send()
        .await
        .expect("authorization server metadata responds")
        .json()
        .await
        .expect("ASM JSON");
    assert_eq!(asm["issuer"], json!(issuer));
    assert_eq!(asm["code_challenge_methods_supported"], json!(["S256"]));
    assert!(asm.get("registration_endpoint").is_none());

    // 5 · 6 · 7: authorize → consent → exchange → the tool list. The host asks for all the 401 named;
    // the person leaves the reading scopes and one writing scope, so both answers of the hint are on
    // the wire.
    let approved = [
        "agent:port:connect",
        "agent:inbox:read",
        "messages:read",
        "messages:write",
    ];
    let first = oauth_grant_for(&client, &base, &fixture, &resource_value, &asked, &approved).await;
    let (status, renewed) = post_refresh(&client, &base, &token_of(&first, "refresh_token")).await;
    assert_eq!(status, 200, "{renewed}");
    for grant in [&first, &renewed] {
        assert_eq!(
            grant["scope"],
            json!(approved.join(" ")),
            "the grant says what the person left of what was asked"
        );
    }
    let access = token_of(&renewed, "access_token");
    let (tools, _) = listed_tools(&client, &base, &access).await;
    let names: Vec<&str> = tools.iter().map(|(name, _)| name.as_str()).collect();
    for must in [
        "oort_inbox_read",
        "oort_conversation_read",
        "oort_message_post",
        "oort_ping",
    ] {
        assert!(names.contains(&must), "{must} is listed: {names:?}");
    }
    let reading = [
        "oort_inbox_read",
        "oort_conversation_read",
        "oort_expression_names",
    ];
    for (name, annotations) in &tools {
        let annotations = annotations
            .as_ref()
            .unwrap_or_else(|| panic!("{name}: an OAuth listing carries annotations"));
        assert_eq!(
            annotations,
            &json!({ "readOnlyHint": reading.contains(&name.as_str()) }),
            "{name}"
        );
    }

    // P-A: the static connection on the very same enabled server lists no annotations at all.
    let (static_tools, raw) = listed_tools(&client, &base, &fixture.static_bearer).await;
    assert!(
        !static_tools.is_empty(),
        "the static connection lists tools"
    );
    assert!(!raw.contains("annotations"), "{raw}");
}

/// 증보 21 DP4: a client that is publicly known by an `https` URL signs in under that URL once the
/// operator wrote it down, and the document it names is never read: here the URL is a live listener
/// that nobody but this test ever dials. The metadata says such ids are taken, which is what a host
/// that has one looks for, and still offers no registration. A URL nobody wrote down, another
/// spelling of the written one and a made-up name get one and the same refusal, and what was given to
/// one client is worth nothing in the name of another. RED: comparing ids any other way than byte for
/// byte, taking an unlisted URL, or fetching a listed one.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_client_registered_under_its_url_signs_in_and_nothing_reads_that_url() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind the document's host");
    let host = listener.local_addr().expect("address");
    let dials = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = dials.clone();
    tokio::spawn(async move {
        while listener.accept().await.is_ok() {
            seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    });
    let id = format!("https://{host}/oauth/client.json");
    let registered = |client_id: &str| RegisteredOauthClient {
        client_id: client_id.to_string(),
        redirect_uris: vec![REDIRECT_URI.to_string()],
    };
    let base = start_server_with(
        momo_app_pool().await,
        AgentPortOauthConfig::for_tests(
            ISSUER,
            CONSENT_URL,
            vec![registered(CLIENT_ID), registered(&id)],
        ),
    )
    .await;

    let asm: Value = client
        .get(format!("{base}{ASM_PATH}"))
        .send()
        .await
        .expect("metadata responds")
        .json()
        .await
        .expect("JSON");
    assert_eq!(asm["client_id_metadata_document_supported"], json!(true));
    assert!(asm.get("registration_endpoint").is_none());
    let prm = client
        .get(format!("{base}{PRM_PATH}"))
        .send()
        .await
        .expect("metadata responds")
        .text()
        .await
        .expect("body");
    assert!(!prm.contains("client_id_metadata_document"), "{prm}");

    let exchange = |as_client: String, fields: Vec<(&'static str, String)>| {
        let client = client.clone();
        let base = base.clone();
        async move {
            let resource = resource();
            let mut form = vec![
                ("client_id", as_client.as_str()),
                ("resource", resource.as_str()),
            ];
            form.extend(fields.iter().map(|(name, value)| (*name, value.as_str())));
            let (status, body, _) = post_token(&client, &base, &form).await;
            (status, body)
        }
    };
    let (status, location) = authorize(&client, &base, &[("client_id", &id)]).await;
    assert_eq!(status, 302);
    assert!(location.starts_with(CONSENT_URL), "{location}");
    let (status, decision) = decide(
        &client,
        &base,
        &fixture,
        &fixture.owner_jwt,
        "approve",
        json!({
            "request": request_envelope(&location),
            "connectionId": fixture.oauth_connection,
            "approvedScopes": ["agent:port:connect", "messages:read"],
            "approvedChannelIds": [fixture.channel],
        }),
    )
    .await;
    assert_eq!(status, 200, "{decision}");
    let code =
        query_param(decision["redirectTo"].as_str().expect("redirectTo"), "code").expect("a code");
    let code_form = || {
        vec![
            ("grant_type", "authorization_code".to_string()),
            ("code", code.clone()),
            ("code_verifier", VERIFIER.to_string()),
            ("redirect_uri", REDIRECT_URI.to_string()),
        ]
    };
    let (status, body) = exchange(CLIENT_ID.to_string(), code_form()).await;
    assert_eq!(
        (status, &body["error"]),
        (400, &json!("invalid_grant")),
        "another registered client cannot spend its code"
    );
    let (status, first) = exchange(id.clone(), code_form()).await;
    assert_eq!(status, 200, "{first}");
    let (status, second) = exchange(
        id.clone(),
        vec![
            ("grant_type", "refresh_token".to_string()),
            ("refresh_token", token_of(&first, "refresh_token")),
        ],
    )
    .await;
    assert_eq!(status, 200, "{second}");
    let access = token_of(&second, "access_token");
    let (status, _, _, _) = port_call(&client, &base, Some(&access), "tools/list", json!({})).await;
    assert_eq!(status, 200);

    let mut refusals = Vec::new();
    for unlisted in [
        "a-name-nobody-registered".to_string(),
        format!("https://{host}/oauth/other.json"),
        format!("https://{host}/oauth/client.json/"),
        format!("https://{host}/oauth/client.json?v=1"),
        format!("HTTPS://{host}/oauth/client.json"),
    ] {
        let answer = client
            .get(authorize_url(&base, &[("client_id", &unlisted)]))
            .send()
            .await
            .expect("authorize responds");
        assert!(answer.headers().get("location").is_none(), "{unlisted}");
        refusals.push((
            answer.status().as_u16(),
            answer.text().await.expect("body"),
            exchange(unlisted, code_form()).await,
        ));
    }
    assert_eq!(refusals[0].0, 400);
    assert_eq!(refusals[0].2 .0, 401);
    assert!(refusals.iter().all(|refusal| *refusal == refusals[0]));

    assert_eq!(dials.load(std::sync::atomic::Ordering::SeqCst), 0);
    drop(tokio::net::TcpStream::connect(host).await.expect("dial"));
    for _ in 0..100 {
        if dials.load(std::sync::atomic::Ordering::SeqCst) == 1 {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("control: a dial is counted");
}

/// One `tools/list` written by hand, for the header a client library always fills in: the status
/// and the body.
async fn list_accepting(base: &str, bearer: &str, accept: Option<&str>) -> (u16, String) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let address = base.strip_prefix("http://").expect("a plain address");
    let body = modern_body("tools/list", json!({})).to_string();
    let accept = accept.map_or(String::new(), |accept| format!("accept: {accept}\r\n"));
    let request = format!(
        "POST {PORT_PATH} HTTP/1.1\r\nhost: {address}\r\nconnection: close\r\n\
         authorization: Bearer {bearer}\r\ncontent-type: application/json\r\n{accept}\
         mcp-protocol-version: {MODERN_VERSION}\r\nmcp-method: tools/list\r\n\
         content-length: {}\r\n\r\n{body}",
        body.len()
    );
    let mut stream = tokio::net::TcpStream::connect(address)
        .await
        .expect("connect");
    stream.write_all(request.as_bytes()).await.expect("write");
    let mut answer = String::new();
    stream.read_to_string(&mut answer).await.expect("read");
    let (head, body) = answer.split_once("\r\n\r\n").expect("head and body");
    let status = head
        .split(' ')
        .nth(1)
        .expect("status")
        .parse()
        .expect("status");
    (status, body.to_string())
}

/// 증보 21 DP5: whatever a client says it reads, it gets the one answer this server has as long as
/// that covers JSON. A client that says nothing, that reads anything, or that reads JSON alone (the
/// first two are what general HTTP libraries send by themselves) gets the bytes the pair MCP asks for
/// gets. One that leaves JSON out is told `406`. The sign-in switch has no part in it. RED: asking for
/// `text/event-stream` again.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_client_that_reads_json_is_answered_whatever_else_it_names() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let bearer = fixture.static_bearer.as_str();
    for sign_in in [true, false] {
        let base = start_server(momo_app_pool().await, sign_in).await;
        let (status, expected) =
            list_accepting(&base, bearer, Some("application/json, text/event-stream")).await;
        assert_eq!(status, 200, "{expected}");
        for accept in [
            None,
            Some("*/*"),
            Some("application/json"),
            Some("application/*;q=0.5"),
            Some("text/html, */*;q=0.1"),
        ] {
            assert_eq!(
                list_accepting(&base, bearer, accept).await,
                (200, expected.clone()),
                "{accept:?}"
            );
        }
        for accept in [
            "text/event-stream",
            "application/json;q=0, */*",
            "text/html",
        ] {
            let (status, body) = list_accepting(&base, bearer, Some(accept)).await;
            assert_eq!(status, 406, "{accept}: {body}");
            let body: Value = serde_json::from_str(&body).expect("a JSON-RPC refusal");
            assert_eq!(body["error"]["code"], json!(-32600), "{accept}");
        }
    }
}

// ---------------------------------------------------------------------------
// 4. the authorization request
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn authorize_refuses_an_unregistered_client_or_redirect_without_redirecting() {
    ensure_schema_and_roles();
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    for overrides in [
        vec![("client_id", "not-registered")],
        vec![("client_id", "")],
        vec![("redirect_uri", "https://attacker.example/steal")],
        vec![("redirect_uri", "https://client.conformance.test/callback/")],
        vec![(
            "redirect_uri",
            "https://client.conformance.test/callback?x=1",
        )],
        vec![("redirect_uri", "")],
    ] {
        let (status, location) = authorize(&client, &base, &overrides).await;
        assert_eq!(status, 400, "{overrides:?} must be a plain refusal");
        assert!(
            location.is_empty(),
            "{overrides:?} must not send the browser anywhere"
        );
    }
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn authorize_fails_closed_on_every_downgrade_shaped_parameter() {
    ensure_schema_and_roles();
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    for (overrides, expected) in [
        (vec![("code_challenge_method", "plain")], "invalid_request"),
        (vec![("code_challenge_method", "")], "invalid_request"),
        (vec![("code_challenge", "short")], "invalid_request"),
        (
            vec![("response_type", "token")],
            "unsupported_response_type",
        ),
        (vec![("resource", "")], "invalid_target"),
        (
            vec![("resource", "https://evil.example/v1/mcp/agent-port")],
            "invalid_target",
        ),
        (
            vec![(
                "resource",
                "https://oort.conformance.test/v1/mcp/agent-port/",
            )],
            "invalid_target",
        ),
        (
            vec![("scope", "agent:port:connect work:control")],
            "invalid_scope",
        ),
        (
            vec![("scope", "agent:port:connect realtime:subscribe")],
            "invalid_scope",
        ),
        (
            vec![("scope", "agent:port:connect provider:quota:write")],
            "invalid_scope",
        ),
        (vec![("scope", "messages:read")], "invalid_scope"),
        (vec![("scope", "")], "invalid_scope"),
    ] {
        let (status, location) = authorize(&client, &base, &overrides).await;
        assert_eq!(status, 302, "{overrides:?} answers as an error redirect");
        assert!(
            location.starts_with(&format!("{REDIRECT_URI}?")),
            "{overrides:?} must redirect only to the registered URI: {location}"
        );
        assert_eq!(
            query_param(&location, "error").as_deref(),
            Some(expected),
            "{overrides:?} error code"
        );
        assert_eq!(query_param(&location, "iss").as_deref(), Some(ISSUER));
        assert!(query_param(&location, "code").is_none());
    }
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn authorize_hands_the_browser_only_a_server_minted_request_id() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    let (status, location) = authorize(&client, &base, &[]).await;
    assert_eq!(status, 302);
    assert!(
        location.starts_with(&format!("{CONSENT_URL}?request=")),
        "unexpected consent redirect: {location}"
    );
    for forbidden in [
        "code_verifier",
        "access_token",
        "refresh_token",
        "client_secret",
        "momo_agent_v1",
        "momo_oauth_at_v1",
        "momo_oauth_code_v1",
    ] {
        assert!(
            !location.contains(forbidden),
            "{forbidden} leaked into the consent URL"
        );
    }
    // Nothing was written: an unauthenticated endpoint must not be able to grow
    // the ledger.
    let pending: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM hosted_oauth_authorization_request WHERE workspace_id = $1",
    )
    .bind(fixture.workspace)
    .fetch_one(&super_pool)
    .await
    .expect("count authorization requests");
    assert_eq!(pending, 0, "authorize must write nothing");

    let envelope = request_envelope(&location);
    let claims = momo_auth::verify_authorization_request(
        &momo_auth::hosted_oauth_request_key(TEST_JWT_SECRET),
        &envelope,
    )
    .expect("the envelope verifies under the derived key");
    assert_eq!(claims.cid, CLIENT_ID);
    assert_eq!(claims.ru, REDIRECT_URI);
    assert_eq!(claims.res, resource());
    assert_eq!(claims.cc, CHALLENGE);
    assert_eq!(claims.ccm, "S256");
    assert_eq!(claims.st.as_deref(), Some("opaque-client-state"));
}

// ---------------------------------------------------------------------------
// 5. resource-owner consent
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn only_a_logged_in_owner_or_admin_can_decide_and_the_rest_is_non_enumerable() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let (_, location) = authorize(&client, &base, &[]).await;
    let envelope = request_envelope(&location);
    let body = json!({
        "request": envelope,
        "connectionId": fixture.oauth_connection,
        "approvedScopes": ["agent:port:connect"],
        "approvedChannelIds": [],
    });

    // An ordinary member gets the same answer as a nonexistent request.
    let (status, _) = decide(
        &client,
        &base,
        &fixture,
        &fixture.member_jwt,
        "approve",
        body.clone(),
    )
    .await;
    assert_eq!(status, 404, "an ordinary member must not consent");

    // A hosted agent bearer is not a human at all.
    let response = client
        .post(format!(
            "{base}/v1/workspaces/{}/oauth/authorization-requests/approve",
            fixture.workspace
        ))
        .bearer_auth(&fixture.static_bearer)
        .json(&body)
        .send()
        .await
        .expect("agent decision responds");
    assert!(
        matches!(response.status().as_u16(), 401 | 403),
        "a hosted agent bearer must not reach the consent surface"
    );

    // A cross-workspace path is refused before anything is read.
    let response = client
        .post(format!(
            "{base}/v1/workspaces/{}/oauth/authorization-requests/approve",
            Uuid::new_v4()
        ))
        .bearer_auth(&fixture.owner_jwt)
        .json(&body)
        .send()
        .await
        .expect("cross-workspace decision responds");
    assert!(matches!(response.status().as_u16(), 403 | 404));

    let decided: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM hosted_oauth_authorization_request WHERE workspace_id = $1",
    )
    .bind(fixture.workspace)
    .fetch_one(&super_pool)
    .await
    .expect("count decisions");
    assert_eq!(decided, 0, "no refused decision may leave a row");
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn exactly_one_terminal_decision_survives_duplicate_submission() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let (_, location) = authorize(&client, &base, &[]).await;
    let envelope = request_envelope(&location);
    let body = json!({
        "request": envelope,
        "connectionId": fixture.oauth_connection,
        "approvedScopes": ["agent:port:connect", "messages:read"],
        "approvedChannelIds": [fixture.channel],
    });

    let (status, first) = decide(
        &client,
        &base,
        &fixture,
        &fixture.owner_jwt,
        "approve",
        body.clone(),
    )
    .await;
    assert_eq!(status, 200, "{first}");
    let (status, _) = decide(
        &client,
        &base,
        &fixture,
        &fixture.owner_jwt,
        "approve",
        body.clone(),
    )
    .await;
    assert_eq!(status, 409, "a duplicate approve is inert");
    let (status, _) = decide(
        &client,
        &base,
        &fixture,
        &fixture.owner_jwt,
        "deny",
        body.clone(),
    )
    .await;
    assert_eq!(status, 409, "a late deny cannot undo a terminal approval");

    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM hosted_oauth_authorization_request WHERE workspace_id=$1",
    )
    .bind(fixture.workspace)
    .fetch_one(&super_pool)
    .await
    .expect("count decisions");
    assert_eq!(rows, 1, "exactly one terminal decision");

    // The connection advanced to `detected` with the human recorded, and the
    // sentinel is still paused: consent is not activation.
    let (status, confirmed_by, paused): (String, Uuid, bool) = sqlx::query_as(
        "SELECT hc.status::text, hc.confirmed_by, ap.paused \
           FROM hosted_agent_connection hc \
           JOIN agent_profile ap ON ap.workspace_id=hc.workspace_id \
                                AND ap.agent_member_id=hc.agent_member_id \
          WHERE hc.workspace_id=$1 AND hc.id=$2",
    )
    .bind(fixture.workspace)
    .bind(fixture.oauth_connection)
    .fetch_one(&super_pool)
    .await
    .expect("read the oauth connection");
    assert_eq!(status, "detected");
    assert_eq!(confirmed_by, fixture.owner);
    assert!(
        paused,
        "the dedicated agent stays paused until the exchange"
    );
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_denial_opens_no_authority_and_returns_a_standard_error_redirect() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let (_, location) = authorize(&client, &base, &[]).await;
    let envelope = request_envelope(&location);

    let (status, decision) = decide(
        &client,
        &base,
        &fixture,
        &fixture.owner_jwt,
        "deny",
        json!({"request": envelope, "connectionId": fixture.oauth_connection}),
    )
    .await;
    assert_eq!(status, 200, "{decision}");
    let redirect = decision["redirectTo"].as_str().expect("redirectTo");
    assert!(redirect.starts_with(&format!("{REDIRECT_URI}?")));
    assert_eq!(
        query_param(redirect, "error").as_deref(),
        Some("access_denied")
    );
    assert_eq!(
        query_param(redirect, "state").as_deref(),
        Some("opaque-client-state")
    );
    assert_eq!(query_param(redirect, "iss").as_deref(), Some(ISSUER));
    assert!(query_param(redirect, "code").is_none());

    let (status, credentials): (String, i64) = sqlx::query_as(
        "SELECT hc.status::text, \
                (SELECT count(*) FROM token t WHERE t.workspace_id=hc.workspace_id \
                   AND t.hosted_connection_id=hc.id) \
           FROM hosted_agent_connection hc WHERE hc.workspace_id=$1 AND hc.id=$2",
    )
    .bind(fixture.workspace)
    .bind(fixture.oauth_connection)
    .fetch_one(&super_pool)
    .await
    .expect("read the denied connection");
    assert_eq!(
        status, "pairing_pending",
        "a denial leaves the connection alone"
    );
    assert_eq!(credentials, 0, "a denial mints nothing");
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn an_approval_outside_the_hosted_ceiling_is_refused_and_audited_before_any_code() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let (_, location) = authorize(&client, &base, &[]).await;
    let envelope = request_envelope(&location);

    for scopes in [
        json!(["agent:port:connect", "work:control"]),
        json!(["agent:port:connect", "realtime:subscribe"]),
        json!(["agent:port:connect", "provider:quota:write"]),
        // Inside the ceiling but never requested: consent cannot widen a grant.
        json!(["agent:port:connect", "messages:write"]),
    ] {
        let (status, _) = decide(
            &client,
            &base,
            &fixture,
            &fixture.owner_jwt,
            "approve",
            json!({
                "request": envelope,
                "connectionId": fixture.oauth_connection,
                "approvedScopes": scopes,
                "approvedChannelIds": [fixture.channel],
            }),
        )
        .await;
        assert_eq!(status, 400, "{scopes} must be refused");
    }
    // Missing the mandatory reachability scope is refused too.
    let (status, _) = decide(
        &client,
        &base,
        &fixture,
        &fixture.owner_jwt,
        "approve",
        json!({
            "request": envelope,
            "connectionId": fixture.oauth_connection,
            "approvedScopes": ["messages:read"],
            "approvedChannelIds": [fixture.channel],
        }),
    )
    .await;
    assert_eq!(status, 400, "agent:port:connect is mandatory");

    let denials: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id=$1 \
           AND action='hosted_agent.oauth.scope_denied'",
    )
    .bind(fixture.workspace)
    .fetch_one(&super_pool)
    .await
    .expect("count scope denials");
    assert_eq!(
        denials, 4,
        "every approval outside the ceiling OR outside the request leaves one bounded audit"
    );

    let leaked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id=$1 \
           AND action LIKE 'hosted_agent.oauth.%' \
           AND (detail::text LIKE '%momo_oauth%' OR detail::text LIKE '%verifier%' \
                OR detail::text LIKE '%hash%')",
    )
    .bind(fixture.workspace)
    .fetch_one(&super_pool)
    .await
    .expect("scan audits for secrets");
    assert_eq!(leaked, 0, "no OAuth audit may carry a secret or a digest");

    let codes: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM hosted_oauth_authorization_request \
           WHERE workspace_id = $1 AND code_hash IS NOT NULL",
    )
    .bind(fixture.workspace)
    .fetch_one(&super_pool)
    .await
    .expect("count issued codes");
    assert_eq!(codes, 0, "a refused approval mints no code");
}

// ---------------------------------------------------------------------------
// 6. the token exchange and its attack matrix
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_exchange_activates_the_connection_and_binds_the_credential() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    let issuance = complete_flow(
        &client,
        &base,
        &fixture,
        &["agent:port:connect", "messages:read"],
    )
    .await;
    assert_eq!(issuance["token_type"], json!("Bearer"));
    assert_eq!(issuance["scope"], json!("agent:port:connect messages:read"));
    assert_eq!(issuance["expires_in"], json!(1800));
    let access = issuance["access_token"].as_str().expect("access token");
    assert!(access.starts_with("momo_oauth_at_v1."));
    assert!(issuance["refresh_token"]
        .as_str()
        .expect("refresh token")
        .starts_with("momo_oauth_rt_v1."));

    let (status, paused, class, audience, scopes): (String, bool, String, String, Vec<String>) =
        sqlx::query_as(
            "SELECT hc.status::text, ap.paused, t.credential_class, t.audience, t.scopes \
               FROM hosted_agent_connection hc \
               JOIN token t ON t.workspace_id=hc.workspace_id AND t.id=hc.active_token_id \
               JOIN agent_profile ap ON ap.workspace_id=hc.workspace_id \
                                    AND ap.agent_member_id=hc.agent_member_id \
              WHERE hc.workspace_id=$1 AND hc.id=$2",
        )
        .bind(fixture.workspace)
        .bind(fixture.oauth_connection)
        .fetch_one(&super_pool)
        .await
        .expect("read the activated connection");
    assert_eq!(status, "active");
    assert!(
        !paused,
        "the exchange unpauses the sentinel in the same transaction"
    );
    assert_eq!(class, "hosted_oauth_access");
    assert_eq!(audience, AUDIENCE);
    assert_eq!(scopes, vec!["agent:port:connect", "messages:read"]);

    // Only digests at rest.
    let raw: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM token WHERE workspace_id=$1 AND encode(token_hash,'escape') LIKE '%momo_oauth%'",
    )
    .bind(fixture.workspace)
    .fetch_one(&super_pool)
    .await
    .expect("scan token rows");
    assert_eq!(raw, 0, "no raw credential is stored");
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_exchange_attack_matrix_fails_closed() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    let resource = resource();
    let code = mint_code(&client, &base, &fixture).await;
    let matrix: Vec<(&str, Vec<(&str, String)>)> = vec![
        (
            "wrong verifier",
            vec![(
                "code_verifier",
                "Zm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFy".to_string(),
            )],
        ),
        ("empty verifier", vec![("code_verifier", String::new())]),
        (
            "plain verifier equals challenge",
            vec![("code_verifier", CHALLENGE.to_string())],
        ),
        (
            "wrong redirect",
            vec![("redirect_uri", OTHER_REDIRECT_URI.to_string())],
        ),
        (
            "unregistered redirect",
            vec![("redirect_uri", "https://attacker.example/cb".to_string())],
        ),
        (
            "wrong resource",
            vec![(
                "resource",
                "https://evil.example/v1/mcp/agent-port".to_string(),
            )],
        ),
        ("absent resource", vec![("resource", String::new())]),
        (
            "unregistered client",
            vec![("client_id", "not-registered".to_string())],
        ),
        (
            "cross workspace code",
            vec![(
                "code",
                format!("momo_oauth_code_v1.{}.{}", Uuid::new_v4(), "a".repeat(43)),
            )],
        ),
        (
            "unknown grant type",
            vec![("grant_type", "password".to_string())],
        ),
    ];

    for (label, overrides) in matrix {
        let mut form: Vec<(String, String)> = vec![
            ("grant_type".into(), "authorization_code".into()),
            ("client_id".into(), CLIENT_ID.into()),
            ("code".into(), code.clone()),
            ("code_verifier".into(), VERIFIER.into()),
            ("redirect_uri".into(), REDIRECT_URI.into()),
            ("resource".into(), resource.clone()),
        ];
        for (key, value) in overrides {
            form.retain(|(existing, _)| existing != key);
            if !value.is_empty() {
                form.push((key.to_string(), value));
            }
        }
        let borrowed: Vec<(&str, &str)> = form
            .iter()
            .map(|(key, value)| (key.as_str(), value.as_str()))
            .collect();
        let (status, body, _) = post_token(&client, &base, &borrowed).await;
        assert!(
            (400..=401).contains(&status),
            "{label} must be refused, got {status} {body}"
        );
        assert!(
            body.get("error").is_some(),
            "{label} answers a standard OAuth error: {body}"
        );
        assert_eq!(
            body.as_object().map(|object| object.len()),
            Some(1),
            "{label} error body carries only a code: {body}"
        );
    }

    // Nothing above consumed the code, so the honest exchange still works.
    let (status, body, _) = post_token(
        &client,
        &base,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT_ID),
            ("code", &code),
            ("code_verifier", VERIFIER),
            ("redirect_uri", REDIRECT_URI),
            ("resource", &resource),
        ],
    )
    .await;
    assert_eq!(status, 200, "the honest exchange still succeeds: {body}");

    // And replaying it revokes the family it minted.
    let (status, body, _) = post_token(
        &client,
        &base,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT_ID),
            ("code", &code),
            ("code_verifier", VERIFIER),
            ("redirect_uri", REDIRECT_URI),
            ("resource", &resource),
        ],
    )
    .await;
    assert_eq!(status, 400, "a replayed code is refused: {body}");
    let live: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM token WHERE workspace_id=$1 AND hosted_connection_id=$2 \
           AND credential_class IN ('hosted_oauth_access','hosted_oauth_refresh') \
           AND revoked_at IS NULL",
    )
    .bind(fixture.workspace)
    .bind(fixture.oauth_connection)
    .fetch_one(&super_pool)
    .await
    .expect("count live credentials");
    assert_eq!(live, 0, "a code replay revokes the whole family");
    let replays: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id=$1 \
           AND action='hosted_agent.oauth.credential_replayed'",
    )
    .bind(fixture.workspace)
    .fetch_one(&super_pool)
    .await
    .expect("count replay audits");
    assert_eq!(replays, 1);
}

/// ADR-0162 증보 21 DP9: a desktop host receives the code only when the person presses the button
/// in the browser that opens its app, so nine minutes after the approval is still in time and
/// eleven is not. Shortening the lifetime back to a minute turns the first half red.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_code_waits_ten_minutes_for_the_person_who_opens_the_app() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    for (minutes, expected) in [(9, 200_u16), (11, 400)] {
        let fixture = seed(&super_pool).await;
        let (_, location) = authorize(&client, &base, &[]).await;
        let envelope = request_envelope(&location);
        let (_, decision) = decide(
            &client,
            &base,
            &fixture,
            &fixture.owner_jwt,
            "approve",
            json!({
                "request": envelope,
                "connectionId": fixture.oauth_connection,
                "approvedScopes": ["agent:port:connect"],
                "approvedChannelIds": [],
            }),
        )
        .await;
        let code = query_param(decision["redirectTo"].as_str().expect("redirectTo"), "code")
            .expect("a code");
        // The person comes back this many minutes after approving.
        sqlx::query(
            "UPDATE hosted_oauth_authorization_request \
                SET code_expires_at = code_expires_at - make_interval(mins => $2) \
              WHERE workspace_id = $1",
        )
        .bind(fixture.workspace)
        .bind(minutes)
        .execute(&super_pool)
        .await
        .expect("let the minutes pass");
        let (status, body, _) = post_token(
            &client,
            &base,
            &[
                ("grant_type", "authorization_code"),
                ("client_id", CLIENT_ID),
                ("code", &code),
                ("code_verifier", VERIFIER),
                ("redirect_uri", REDIRECT_URI),
                ("resource", &resource()),
            ],
        )
        .await;
        assert_eq!(
            status, expected,
            "{minutes} minutes after the approval: {body}"
        );
        if expected == 400 {
            assert_eq!(body["error"], json!("invalid_grant"), "{minutes} minutes");
        }
    }
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn an_expired_authorization_code_is_refused() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let (_, location) = authorize(&client, &base, &[]).await;
    let envelope = request_envelope(&location);
    let (_, decision) = decide(
        &client,
        &base,
        &fixture,
        &fixture.owner_jwt,
        "approve",
        json!({
            "request": envelope,
            "connectionId": fixture.oauth_connection,
            "approvedScopes": ["agent:port:connect"],
            "approvedChannelIds": [],
        }),
    )
    .await;
    let code =
        query_param(decision["redirectTo"].as_str().expect("redirectTo"), "code").expect("a code");
    sqlx::query(
        "UPDATE hosted_oauth_authorization_request SET code_expires_at = now() - interval '1 second' \
          WHERE workspace_id = $1",
    )
    .bind(fixture.workspace)
    .execute(&super_pool)
    .await
    .expect("age the code");

    let (status, body, _) = post_token(
        &client,
        &base,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT_ID),
            ("code", &code),
            ("code_verifier", VERIFIER),
            ("redirect_uri", REDIRECT_URI),
            ("resource", &resource()),
        ],
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"], json!("invalid_grant"));
    let status: String = sqlx::query_scalar(
        "SELECT status::text FROM hosted_agent_connection WHERE workspace_id=$1 AND id=$2",
    )
    .bind(fixture.workspace)
    .bind(fixture.oauth_connection)
    .fetch_one(&super_pool)
    .await
    .expect("read connection");
    assert_eq!(status, "detected", "an expired code does not activate");
    // #6964: consent was given, so the row reports no consent deadline.
    let (status, list, text) =
        list_hosted(&client, &base, fixture.workspace, Some(&fixture.owner_jwt)).await;
    assert_eq!(status, 200, "{text}");
    let row = list["connections"]
        .as_array()
        .expect("rows")
        .iter()
        .find(|row| row["id"] == json!(fixture.oauth_connection.to_string()))
        .expect("the connection is listed")
        .clone();
    assert_eq!(row["status"], json!("detected"), "{text}");
    assert!(row.get("authorizationExpiresAtMs").is_none(), "{text}");
}

// ---------------------------------------------------------------------------
// 7. refresh rotation, reuse detection, revocation
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn refresh_rotates_and_reuse_retires_the_family() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let first = complete_flow(&client, &base, &fixture, &["agent:port:connect"]).await;
    let first_access = first["access_token"].as_str().expect("access").to_string();
    let first_refresh = first["refresh_token"]
        .as_str()
        .expect("refresh")
        .to_string();

    let (status, second, cache) = post_token(
        &client,
        &base,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", CLIENT_ID),
            ("refresh_token", &first_refresh),
            ("resource", &resource()),
        ],
    )
    .await;
    assert_eq!(status, 200, "{second}");
    assert_eq!(cache.as_deref(), Some("no-store"));
    let second_access = second["access_token"].as_str().expect("access").to_string();
    let second_refresh = second["refresh_token"]
        .as_str()
        .expect("refresh")
        .to_string();
    assert_ne!(
        first_access, second_access,
        "rotation mints a new access credential"
    );
    assert_ne!(
        first_refresh, second_refresh,
        "rotation mints a new refresh credential"
    );

    // The superseded access credential stops working immediately.
    let (status, _, _, _) = port_call(
        &client,
        &base,
        Some(&first_access),
        "server/discover",
        json!({}),
    )
    .await;
    assert_eq!(status, 401, "the rotated-away access credential is dead");
    let (status, _, _, _) = port_call(
        &client,
        &base,
        Some(&second_access),
        "tools/list",
        json!({}),
    )
    .await;
    assert_eq!(status, 200, "the current access credential works");

    // Reuse of the rotated-away refresh credential is a compromise signal.
    let (status, body, _) = post_token(
        &client,
        &base,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", CLIENT_ID),
            ("refresh_token", &first_refresh),
            ("resource", &resource()),
        ],
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"], json!("invalid_grant"));
    let live: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM token WHERE workspace_id=$1 AND hosted_connection_id=$2 \
           AND credential_class IN ('hosted_oauth_access','hosted_oauth_refresh') \
           AND revoked_at IS NULL",
    )
    .bind(fixture.workspace)
    .bind(fixture.oauth_connection)
    .fetch_one(&super_pool)
    .await
    .expect("count live credentials");
    assert_eq!(live, 0, "refresh reuse retires every live credential");
    // The reuse replay audit names the same subject/target the code-replay
    // audit does — the dedicated member and its connection — so both replay
    // rows are queryable the same way (HAP-E7 L2). Still secret-free.
    let (replay_member, replay_target, replay_target_type): (
        Option<Uuid>,
        Option<Uuid>,
        Option<String>,
    ) = sqlx::query_as(
        "SELECT subject_member_id, target_id, target_type FROM audit_log \
              WHERE workspace_id=$1 AND action='hosted_agent.oauth.credential_replayed' \
                AND detail->>'credential'='refresh_token' \
              ORDER BY id DESC LIMIT 1",
    )
    .bind(fixture.workspace)
    .fetch_one(&super_pool)
    .await
    .expect("read the refresh reuse replay audit");
    assert_eq!(
        replay_member,
        Some(fixture.oauth_agent),
        "reuse audit names the member"
    );
    assert_eq!(
        replay_target,
        Some(fixture.oauth_connection),
        "reuse audit targets the connection"
    );
    assert_eq!(
        replay_target_type.as_deref(),
        Some("hosted_agent_connection")
    );
    let (status, _, _, _) = port_call(
        &client,
        &base,
        Some(&second_access),
        "server/discover",
        json!({}),
    )
    .await;
    assert_eq!(
        status, 401,
        "the surviving access credential is retired too"
    );

    // A refresh credential from another client id is not an existence oracle.
    let (status, body, _) = post_token(
        &client,
        &base,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", "not-registered"),
            ("refresh_token", &second_refresh),
            ("resource", &resource()),
        ],
    )
    .await;
    assert_eq!(status, 401, "{body}");
    assert_eq!(body["error"], json!("invalid_client"));
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn revocation_retires_both_halves_and_is_never_an_existence_oracle() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let issuance = complete_flow(&client, &base, &fixture, &["agent:port:connect"]).await;
    let access = issuance["access_token"]
        .as_str()
        .expect("access")
        .to_string();
    let refresh = issuance["refresh_token"]
        .as_str()
        .expect("refresh")
        .to_string();

    let revoke = |token: String| {
        let client = client.clone();
        let base = base.clone();
        async move {
            client
                .post(format!("{base}/v1/oauth/revoke"))
                .form(&[("token", token.as_str()), ("client_id", CLIENT_ID)])
                .send()
                .await
                .expect("revoke responds")
                .status()
                .as_u16()
        }
    };

    // An unknown token, a foreign-shaped token and a real one all answer 200.
    assert_eq!(revoke("not-a-credential".to_string()).await, 200);
    assert_eq!(
        revoke(format!(
            "momo_oauth_at_v1.{}.{}",
            Uuid::new_v4(),
            "a".repeat(43)
        ))
        .await,
        200
    );
    assert_eq!(revoke(access.clone()).await, 200);

    let live: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM token WHERE workspace_id=$1 AND hosted_connection_id=$2 \
           AND revoked_at IS NULL",
    )
    .bind(fixture.workspace)
    .bind(fixture.oauth_connection)
    .fetch_one(&super_pool)
    .await
    .expect("count live credentials");
    assert_eq!(live, 0, "revoking access retires the refresh half too");

    let (status, _, _, _) =
        port_call(&client, &base, Some(&access), "server/discover", json!({})).await;
    assert_eq!(status, 401);
    let (status, body, _) = post_token(
        &client,
        &base,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", CLIENT_ID),
            ("refresh_token", &refresh),
            ("resource", &resource()),
        ],
    )
    .await;
    assert_eq!(status, 400, "{body}");
}

// ---------------------------------------------------------------------------
// 7b. ADR-0162 증보 21 DP2 · DP3: an access token past its end is not an ended connection
// ---------------------------------------------------------------------------

/// The credentials of `classes` on the OAuth connection are a minute past their end, as if the
/// clock had been turned: 31 minutes for the access token, 30 days for the refresh token.
async fn pass_the_end(pool: &PgPool, fixture: &Fixture, classes: &[&str]) {
    let classes: Vec<String> = classes.iter().map(|class| class.to_string()).collect();
    let moved = sqlx::query(
        "UPDATE token SET expires_at = now() - interval '1 minute' \
          WHERE workspace_id=$1 AND hosted_connection_id = ANY($2) \
            AND credential_class = ANY($3) AND revoked_at IS NULL",
    )
    .bind(fixture.workspace)
    .bind(vec![fixture.oauth_connection, fixture.static_connection])
    .bind(&classes)
    .execute(pool)
    .await
    .expect("turn the clock")
    .rows_affected();
    assert_eq!(moved, classes.len() as u64, "{classes:?}");
}

async fn post_refresh(client: &reqwest::Client, base: &str, refresh: &str) -> (u16, Value) {
    let (status, body, _) = post_token(
        client,
        base,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", CLIENT_ID),
            ("refresh_token", refresh),
            ("resource", &resource()),
        ],
    )
    .await;
    (status, body)
}

fn token_of(issuance: &Value, half: &str) -> String {
    issuance[half].as_str().expect("a credential").to_string()
}

/// (status, audit rows of the reconciliation) of a connection, and whether its agent is paused.
async fn standing(pool: &PgPool, fixture: &Fixture, connection: Uuid) -> (String, i64, bool) {
    let (status, _, _, _) = connection_row(pool, fixture.workspace, connection).await;
    let agent = if connection == fixture.oauth_connection {
        fixture.oauth_agent
    } else {
        fixture.static_agent
    };
    (
        status,
        audit_count(
            pool,
            fixture.workspace,
            "hosted_agent.connection.disconnect_started",
            connection,
        )
        .await,
        agent_paused(pool, fixture.workspace, agent).await,
    )
}

/// DP3: a call with an access token past its 30 minutes is refused, and nothing else happens: the
/// connection, the agent and the refresh token are as they were, and the renewal carries on. After
/// that renewal the refresh token that was spent is worth nothing but the end of everything, as
/// before. RED: reconciling on the access token's own end (the connection is `cleanup_pending` and
/// the renewal answers `invalid_grant`), or a reuse that spares the new pair.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn an_access_token_past_its_end_is_refused_and_the_connection_waits_for_the_renewal() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let first = complete_flow(&client, &base, &fixture, &["agent:port:connect"]).await;

    pass_the_end(&super_pool, &fixture, &["hosted_oauth_access"]).await;
    let untouched = ("active".to_string(), 0, false);
    for _ in 0..2 {
        let (status, challenge, _, _) = port_call(
            &client,
            &base,
            Some(&token_of(&first, "access_token")),
            "tools/list",
            json!({}),
        )
        .await;
        assert_eq!(status, 401);
        assert!(
            challenge.starts_with("Bearer error=\"invalid_token\""),
            "{challenge}"
        );
        assert_eq!(
            standing(&super_pool, &fixture, fixture.oauth_connection).await,
            untouched
        );
    }

    let (status, second) = post_refresh(&client, &base, &token_of(&first, "refresh_token")).await;
    assert_eq!(status, 200, "{second}");
    let access = token_of(&second, "access_token");
    let (status, _, _, _) = port_call(&client, &base, Some(&access), "tools/list", json!({})).await;
    assert_eq!(status, 200, "the renewed connection carries on");

    // The spent refresh token a second time: all of it ends, also while the access token of the
    // new pair is itself past its end.
    pass_the_end(&super_pool, &fixture, &["hosted_oauth_access"]).await;
    let (status, body) = post_refresh(&client, &base, &token_of(&first, "refresh_token")).await;
    assert_eq!((status, &body["error"]), (400, &json!("invalid_grant")));
    let (status, body) = post_refresh(&client, &base, &token_of(&second, "refresh_token")).await;
    assert_eq!((status, &body["error"]), (400, &json!("invalid_grant")));
    let (status, _, _, _) = port_call(&client, &base, Some(&access), "tools/list", json!({})).await;
    assert_eq!(status, 401);
    assert_eq!(
        standing(&super_pool, &fixture, fixture.oauth_connection).await,
        ("cleanup_pending".to_string(), 1, true),
        "a stolen refresh token still ends the connection"
    );
}

/// DP3, the other side: with nothing left to renew the first refused call ends the connection, as
/// it always did. A sign-in connection whose refresh token is past its end too, and a connection
/// with one long-lived key past its end. RED: a reconciliation that asks for a revoked credential
/// only.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_connection_with_nothing_left_to_renew_is_ended_by_the_first_refused_call() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    let fixture = seed(&super_pool).await;
    let issuance = complete_flow(&client, &base, &fixture, &["agent:port:connect"]).await;
    pass_the_end(
        &super_pool,
        &fixture,
        &["hosted_oauth_access", "hosted_oauth_refresh"],
    )
    .await;
    pass_the_end(&super_pool, &fixture, &["hosted_active"]).await;
    for (bearer, connection) in [
        (
            token_of(&issuance, "access_token"),
            fixture.oauth_connection,
        ),
        (fixture.static_bearer.clone(), fixture.static_connection),
    ] {
        let (status, _, _, _) =
            port_call(&client, &base, Some(&bearer), "tools/list", json!({})).await;
        assert_eq!(status, 401);
        assert_eq!(
            standing(&super_pool, &fixture, connection).await,
            ("cleanup_pending".to_string(), 1, true)
        );
    }
}

/// What every question asked without a bearer says about `agent` right now, by name.
async fn attached_answers(
    app: &PgPool,
    fixture: &Fixture,
    agent: Uuid,
    connection: Uuid,
) -> Vec<(&'static str, bool)> {
    let (ws, channel, owner) = (fixture.workspace, fixture.channel, fixture.owner);
    momo_db::with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            let called = momo_agent::load_mention_candidates_in_tx(conn, ws, channel)
                .await?
                .into_iter()
                .find(|candidate| candidate.member_id == agent)
                .expect("the agent is a candidate");
            let asked = momo_agent::load_eligible_agent_in_tx(conn, ws, channel, agent)
                .await?
                .expect("the agent sits in the channel");
            let told =
                momo_messaging::hosted_inbox_recipients_in_tx(conn, ws, channel, owner, true, true)
                    .await?;
            let acted_for = momo_auth::active_hosted_connection_in_tx(conn, ws, agent)
                .await
                .map_err(momo_db::DbError::from)?;
            let assignable =
                momo_webhook::agent_eligible_for_webhook_channel(conn, ws, channel, agent).await?;
            Ok(vec![
                (
                    "a call",
                    called.hosted_active_connection_id == Some(connection),
                ),
                ("a call, the channel", called.hosted_channel_approved),
                (
                    "a work request",
                    asked.hosted_active_connection_id == Some(connection),
                ),
                ("a work request, the channel", asked.hosted_channel_approved),
                ("the inbox", told.contains(&(agent, connection))),
                ("a decision on its proposal", acted_for == Some(connection)),
                ("an inbound address", assignable),
            ])
        })
    })
    .await
    .expect("ask")
}

/// DP2: the four roads that reach an agent (a call, its inbox, a work request, a 1:1, which reads
/// the call's facts) and whoever else asks without a bearer give one answer, whatever state the
/// credentials are in. RED: a copy of the old condition (`t.expires_at > now()` alone) back in any
/// one of them flips that name in the first row after the control.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn every_question_without_a_bearer_reads_one_condition() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let app = momo_app_pool().await;
    let client = client();
    let base = start_server(app.clone(), true).await;
    let scopes = ["agent:port:connect", "agent:inbox:read", "messages:read"];
    let asked = scopes.join(" ");

    const ACCESS: &str = "hosted_oauth_access";
    const REFRESH: &str = "hosted_oauth_refresh";
    // (state, past their end, revoked, attached). Each half alone, so that no fact of one covers for a
    // missing question about the other.
    let oauth: &[(&str, &[&str], &[&str], bool)] = &[
        ("both live", &[], &[], true),
        ("access past its end", &[ACCESS], &[], true),
        ("refresh past its end", &[REFRESH], &[], true),
        ("both past their end", &[ACCESS, REFRESH], &[], false),
        ("both revoked", &[], &[ACCESS, REFRESH], false),
        ("access revoked", &[], &[ACCESS], false),
        (
            "access past its end, refresh revoked",
            &[ACCESS],
            &[REFRESH],
            false,
        ),
    ];
    for (label, ended, revoked, attached) in oauth {
        let fixture = seed(&super_pool).await;
        oauth_grant_for(&client, &base, &fixture, &resource(), &asked, &scopes).await;
        pass_the_end(&super_pool, &fixture, ended).await;
        sqlx::query(
            "UPDATE token SET revoked_at=now() \
              WHERE workspace_id=$1 AND hosted_connection_id=$2 AND credential_class=ANY($3)",
        )
        .bind(fixture.workspace)
        .bind(fixture.oauth_connection)
        .bind(revoked.iter().map(ToString::to_string).collect::<Vec<_>>())
        .execute(&super_pool)
        .await
        .expect("revoke");
        for (question, answer) in attached_answers(
            &app,
            &fixture,
            fixture.oauth_agent,
            fixture.oauth_connection,
        )
        .await
        {
            assert_eq!(answer, *attached, "{label}: {question}");
        }
    }

    // One long-lived key: its own end is the end. A refresh token of another connection in the
    // same workspace renews nothing here.
    let fixture = seed(&super_pool).await;
    oauth_grant_for(&client, &base, &fixture, &resource(), &asked, &scopes).await;
    sqlx::query(
        "UPDATE hosted_agent_connection SET approved_scopes=$3 WHERE workspace_id=$1 AND id=$2",
    )
    .bind(fixture.workspace)
    .bind(fixture.static_connection)
    .bind(scopes.map(String::from).to_vec())
    .execute(&super_pool)
    .await
    .expect("scopes");
    sqlx::query("UPDATE token SET scopes=$3 WHERE workspace_id=$1 AND hosted_connection_id=$2")
        .bind(fixture.workspace)
        .bind(fixture.static_connection)
        .bind(scopes.map(String::from).to_vec())
        .execute(&super_pool)
        .await
        .expect("token scopes");
    for attached in [true, false] {
        for (question, answer) in attached_answers(
            &app,
            &fixture,
            fixture.static_agent,
            fixture.static_connection,
        )
        .await
        {
            assert_eq!(answer, attached, "one long-lived key: {question}");
        }
        if attached {
            pass_the_end(&super_pool, &fixture, &["hosted_active"]).await;
        }
    }
}

// ---------------------------------------------------------------------------
// 8. the credential is a principal only at the Agent Port
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn an_oauth_credential_is_not_a_principal_on_any_generic_rest_route() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let issuance = complete_flow(
        &client,
        &base,
        &fixture,
        &["agent:port:connect", "messages:read"],
    )
    .await;
    let access = issuance["access_token"]
        .as_str()
        .expect("access")
        .to_string();

    let before: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id=$1")
        .bind(fixture.workspace)
        .fetch_one(&super_pool)
        .await
        .expect("count messages");

    let workspace = fixture.workspace;
    let agent = fixture.oauth_agent;
    let channel = fixture.channel;
    let attempts: Vec<(&str, String, Option<Value>)> = vec![
        (
            "POST",
            format!("{base}/v1/workspaces/{workspace}/channels/{channel}/messages"),
            Some(json!({"body": "hello", "idempotencyKey": Uuid::new_v4().to_string()})),
        ),
        (
            "GET",
            format!("{base}/v1/workspaces/{workspace}/agents/{agent}/gateway/jobs/pending"),
            None,
        ),
        (
            "POST",
            format!(
                "{base}/v1/workspaces/{workspace}/agents/{agent}/gateway/jobs/{}/lease/renew",
                Uuid::new_v4()
            ),
            Some(json!({})),
        ),
        (
            "POST",
            format!(
                "{base}/v1/workspaces/{workspace}/agent-runs/{}/gateway/complete",
                Uuid::new_v4()
            ),
            Some(json!({"status": "completed"})),
        ),
        (
            "POST",
            format!("{base}/v1/auth/realtime-token"),
            Some(json!({})),
        ),
    ];
    for (method, url, body) in attempts {
        let mut request = match method {
            "GET" => client.get(&url),
            _ => client.post(&url),
        };
        request = request.bearer_auth(&access);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.expect("generic REST responds");
        assert!(
            matches!(response.status().as_u16(), 401 | 403),
            "{method} {url} admitted an OAuth credential with {}",
            response.status()
        );
    }

    let after: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE workspace_id=$1")
        .bind(fixture.workspace)
        .fetch_one(&super_pool)
        .await
        .expect("count messages");
    assert_eq!(before, after, "no generic REST attempt may mutate anything");

    // The same credential is a full principal at the canonical resource.
    let (status, _, _, body) =
        port_call(&client, &base, Some(&access), "tools/list", json!({})).await;
    assert_eq!(status, 200);
    let listed: Value = serde_json::from_slice(&body).expect("tools/list JSON");
    let names: Vec<String> = listed["result"]["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .map(|tool| tool["name"].as_str().unwrap_or_default().to_string())
        .collect();
    assert!(
        names.contains(&"oort_conversation_read".to_string()),
        "the approved messages:read scope opens exactly its tool: {names:?}"
    );
    assert!(
        !names.contains(&"oort_message_post".to_string()),
        "an unapproved scope opens nothing: {names:?}"
    );
}

// ---------------------------------------------------------------------------
// 9. ADR-0162 증보 11 OA1 — the waiting OAuth connection's starting point
// ---------------------------------------------------------------------------
//
// Test names carry the OA-T row of the amendment's acceptance table they close.
// What each one turns red on is written above it.

/// The one sentence a disabled server refuses every non-static mode with. It is
/// the sentence the create route answered before the OAuth arm existed.
const STATIC_ONLY_SENTENCE: &str = "authMode must equal static_bearer";

/// The prefixes of every secret the hosted arms mint. None may appear in a
/// create answer for an OAuth connection, nor in any audit row.
const SECRET_PREFIXES: [&str; 5] = [
    "momo_pair_v1",
    "momo_agent_v1",
    "momo_oauth_code_v1",
    "momo_oauth_at_v1",
    "momo_oauth_rt_v1",
];

fn create_body(auth_mode: &str) -> Value {
    json!({
        "displayName": "Hosted",
        "handle": fresh_handle(),
        "authMode": auth_mode,
    })
}

/// A handle inside the join rule (2-32 of a-z, 0-9, `_`, `-`), unique per call.
fn fresh_handle() -> String {
    format!("h{}", &Uuid::new_v4().simple().to_string()[..12])
}

/// `POST …/hosted-agent-connections` → (status, body, Cache-Control, raw text).
async fn create_hosted(
    client: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    jwt: &str,
    body: Value,
) -> (u16, Value, String, String) {
    let response = client
        .post(format!(
            "{base}/v1/workspaces/{workspace}/hosted-agent-connections"
        ))
        .bearer_auth(jwt)
        .json(&body)
        .send()
        .await
        .expect("create responds");
    let status = response.status().as_u16();
    let cache = response
        .headers()
        .get("cache-control")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let text = response.text().await.expect("create body");
    let value = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, value, cache, text)
}

/// A created waiting OAuth connection's (connection id, dedicated agent id).
async fn create_oauth_connection(
    client: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    jwt: &str,
) -> (Uuid, Uuid) {
    let (status, value, _, text) =
        create_hosted(client, base, workspace, jwt, create_body("oauth")).await;
    assert_eq!(status, 201, "the OAuth create succeeds: {text}");
    let id = |key: &str| {
        Uuid::parse_str(value["connection"][key].as_str().expect("an id")).expect("a uuid")
    };
    (id("id"), id("agentMemberId"))
}

/// One call on the workspace API → (status, body, raw text).
async fn workspace_call(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: String,
    jwt: Option<&str>,
    body: Option<Value>,
) -> (u16, Value, String) {
    let mut request = client.request(method, url);
    if let Some(jwt) = jwt {
        request = request.bearer_auth(jwt);
    }
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.expect("workspace route responds");
    let status = response.status().as_u16();
    let text = response.text().await.expect("body");
    let value = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, value, text)
}

async fn list_hosted(
    client: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    jwt: Option<&str>,
) -> (u16, Value, String) {
    workspace_call(
        client,
        reqwest::Method::GET,
        format!("{base}/v1/workspaces/{workspace}/hosted-agent-connections"),
        jwt,
        None,
    )
    .await
}

/// The consent preview's candidate connection ids for one request envelope.
async fn preview_candidates(
    client: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    jwt: &str,
    envelope: &str,
) -> (u16, Vec<Uuid>) {
    let (status, value, _) = workspace_call(
        client,
        reqwest::Method::GET,
        format!(
            "{base}/v1/workspaces/{workspace}/oauth/authorization-requests/preview?request={}",
            momo_mcp::oauth::percent_encode_query_value(envelope)
        ),
        Some(jwt),
        None,
    )
    .await;
    let candidates = value["candidates"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item["connectionId"].as_str())
                .filter_map(|id| Uuid::parse_str(id).ok())
                .collect()
        })
        .unwrap_or_default();
    (status, candidates)
}

/// Rows a create could have written: connections, agents, credentials.
async fn hosted_rows(pool: &PgPool, workspace: Uuid) -> (i64, i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT count(*) FROM hosted_agent_connection WHERE workspace_id=$1), \
                (SELECT count(*) FROM agent WHERE workspace_id=$1), \
                (SELECT count(*) FROM token WHERE workspace_id=$1)",
    )
    .bind(workspace)
    .fetch_one(pool)
    .await
    .expect("count hosted rows")
}

/// (status, auth_mode, challenge hash is NULL, updated_at in µs) of one connection.
async fn connection_row(pool: &PgPool, workspace: Uuid, id: Uuid) -> (String, String, bool, i64) {
    sqlx::query_as(
        "SELECT status::text, auth_mode, pairing_challenge_hash IS NULL, \
                (EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint \
           FROM hosted_agent_connection WHERE workspace_id=$1 AND id=$2",
    )
    .bind(workspace)
    .bind(id)
    .fetch_one(pool)
    .await
    .expect("read the connection")
}

/// Every credential ever minted for one connection, by class.
async fn connection_tokens(pool: &PgPool, workspace: Uuid, id: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT credential_class FROM token WHERE workspace_id=$1 AND hosted_connection_id=$2 \
          ORDER BY credential_class",
    )
    .bind(workspace)
    .bind(id)
    .fetch_all(pool)
    .await
    .expect("read the connection's credentials")
}

async fn audit_count(pool: &PgPool, workspace: Uuid, action: &str, target: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND action=$2 AND target_id=$3",
    )
    .bind(workspace)
    .bind(action)
    .bind(target)
    .fetch_one(pool)
    .await
    .expect("count audit rows")
}

/// Audit rows of the workspace whose detail contains any of `needles`.
async fn audit_rows_naming(pool: &PgPool, workspace: Uuid, needles: &[&str]) -> i64 {
    let needles: Vec<String> = needles.iter().map(|needle| needle.to_string()).collect();
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_log a WHERE a.workspace_id=$1 \
           AND EXISTS (SELECT 1 FROM unnest($2::text[]) n WHERE strpos(a.detail::text, n) > 0)",
    )
    .bind(workspace)
    .bind(needles)
    .fetch_one(pool)
    .await
    .expect("scan audit rows")
}

async fn agent_paused(pool: &PgPool, workspace: Uuid, agent: Uuid) -> bool {
    sqlx::query_scalar(
        "SELECT paused FROM agent_profile WHERE workspace_id=$1 AND agent_member_id=$2",
    )
    .bind(workspace)
    .bind(agent)
    .fetch_one(pool)
    .await
    .expect("read the profile")
}

async fn move_deadline_past(pool: &PgPool, workspace: Uuid, id: Uuid) {
    sqlx::query(
        "UPDATE hosted_agent_connection SET pairing_expires_at = now() - interval '1 second' \
          WHERE workspace_id=$1 AND id=$2",
    )
    .bind(workspace)
    .bind(id)
    .execute(pool)
    .await
    .expect("move the deadline");
}

/// A response with the values that differ per call (ids, times, the one-time
/// secret) replaced, so two answers can be compared for everything else.
fn volatile_free(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, item)| {
                    let item = if key.ends_with("AtMs") {
                        json!(0)
                    } else if key == "pairingCredential" {
                        json!("<secret>")
                    } else {
                        volatile_free(item)
                    };
                    (key.clone(), item)
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(volatile_free).collect()),
        Value::String(text) if Uuid::parse_str(text).is_ok() => json!("<uuid>"),
        other => other.clone(),
    }
}

fn signed_claims(scopes: &[&str]) -> momo_auth::HostedOauthRequestClaims {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock after the epoch")
        .as_secs() as usize;
    momo_auth::HostedOauthRequestClaims {
        jti: Uuid::new_v4().to_string(),
        cid: CLIENT_ID.to_string(),
        ru: REDIRECT_URI.to_string(),
        res: resource(),
        scp: scopes.iter().map(|scope| scope.to_string()).collect(),
        cc: CHALLENGE.to_string(),
        ccm: "S256".to_string(),
        st: None,
        iat: now,
        exp: now + 600,
        typ: momo_auth::HOSTED_OAUTH_REQUEST_TYP.to_string(),
    }
}

/// An Agent Port `tools/call` with the modern wire's routing headers.
async fn port_tool_call(
    client: &reqwest::Client,
    base: &str,
    bearer: &str,
    name: &str,
    arguments: Value,
) -> (u16, Value) {
    let body = modern_body("tools/call", json!({"name": name, "arguments": arguments}));
    let response = client
        .post(format!("{base}{PORT_PATH}"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MODERN_VERSION)
        .header("mcp-method", "tools/call")
        .header("mcp-name", name)
        .bearer_auth(bearer)
        .json(&body)
        .send()
        .await
        .expect("agent port responds");
    let status = response.status().as_u16();
    (
        status,
        response.json::<Value>().await.unwrap_or(Value::Null),
    )
}

/// OA-T1 — a disabled server: `oauth` is refused with the bytes any unknown mode
/// gets, and nothing is written. Red if the switch check in
/// `requested_oauth_mode` goes (a 201 and three new rows), or if the disabled
/// sentence or its position moves (the byte comparison).
///
/// Before ADR-0162 증보 11 this test also refused `oauth` on an **enabled**
/// server; that half is what the amendment reverses, and the enabled server's
/// refusals of the malformed modes moved to the OA-T2 test below.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn oa_t1_a_disabled_server_refuses_oauth_create_byte_for_byte_and_writes_nothing() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let disabled = start_server(momo_app_pool().await, false).await;

    let before = hosted_rows(&super_pool, fixture.workspace).await;
    let mut bodies = Vec::new();
    for auth_mode in ["oauth", "OAUTH", "oauth ", "static_bearer_or_oauth"] {
        let (status, value, _, text) = create_hosted(
            &client,
            &disabled,
            fixture.workspace,
            &fixture.owner_jwt,
            create_body(auth_mode),
        )
        .await;
        assert_eq!(status, 400, "authMode {auth_mode:?} must be refused");
        // #6958: the sentence is unchanged and the refusal names itself, so the web
        // can tell "no address connection on this server" from a name/handle 400.
        assert_eq!(
            value,
            json!({"error": {"message": STATIC_ONLY_SENTENCE, "code": "hosted_oauth_disabled"}}),
            "{auth_mode:?}"
        );
        bodies.push(text);
    }
    assert!(
        bodies.iter().all(|body| body == &bodies[0]),
        "oauth is refused with exactly the bytes of a mode that never existed: {bodies:?}"
    );
    assert_eq!(
        hosted_rows(&super_pool, fixture.workspace).await,
        before,
        "a refused create leaves no connection, agent or credential behind"
    );

    // OA2 ①: a disabled server's list carries no `oauthAvailable` cell at all.
    let (status, list, text) = list_hosted(
        &client,
        &disabled,
        fixture.workspace,
        Some(&fixture.owner_jwt),
    )
    .await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(
        list.as_object().map(|object| object.len()),
        Some(1),
        "only `connections`: {text}"
    );
}

/// #6958 — the create's three 400s a client branches on, each with its own code
/// and its old sentence, on a disabled and an enabled server alike: a name
/// outside the join rule (`display_name_invalid`), a handle outside it
/// (`handle_invalid`, also on the member's own `owner_channels` arm), and — on
/// the disabled server only — `oauth` (`hosted_oauth_disabled`, pinned byte for
/// byte in OA-T1 above). A taken handle stays the code-less 409. Nothing is
/// written by any refusal.
///
/// Red if either create site drops its name/handle code or swaps the two, if a
/// name check answers with the switch code, or if the 409 gains a code.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn create_refusals_name_themselves_with_stable_codes() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let disabled = start_server(momo_app_pool().await, false).await;
    let enabled = start_server(momo_app_pool().await, true).await;

    let before = hosted_rows(&super_pool, fixture.workspace).await;
    let name_sentence = "displayName is required";
    let handle_sentence = "handle must be 2-32 chars of a-z, 0-9, _ or -";
    for (server, modes) in [
        (&disabled, &["static_bearer"][..]),
        (&enabled, &["static_bearer", "oauth"][..]),
    ] {
        for &auth_mode in modes {
            for display_name in ["", "   "] {
                let (status, value, _, text) = create_hosted(
                    &client,
                    server,
                    fixture.workspace,
                    &fixture.owner_jwt,
                    json!({"displayName": display_name, "handle": fresh_handle(), "authMode": auth_mode}),
                )
                .await;
                assert_eq!(status, 400, "{text}");
                assert_eq!(
                    value,
                    json!({"error": {"message": name_sentence, "code": "display_name_invalid"}}),
                    "{auth_mode}: {text}"
                );
            }
            for handle in ["H!", "a", ""] {
                let (status, value, _, text) = create_hosted(
                    &client,
                    server,
                    fixture.workspace,
                    &fixture.owner_jwt,
                    json!({"displayName": "Hosted", "handle": handle, "authMode": auth_mode}),
                )
                .await;
                assert_eq!(status, 400, "{text}");
                assert_eq!(
                    value,
                    json!({"error": {"message": handle_sentence, "code": "handle_invalid"}}),
                    "{auth_mode}: {text}"
                );
            }
        }
        // The member's own (`owner_channels`) arm checks the same two fields with
        // the same codes.
        let (status, value, _, text) = create_hosted(
            &client,
            server,
            fixture.workspace,
            &fixture.member_jwt,
            json!({"displayName": "Mine", "handle": "H!", "invocationScope": "owner_channels"}),
        )
        .await;
        assert_eq!(status, 400, "{text}");
        assert_eq!(value["error"]["code"], json!("handle_invalid"), "{text}");
        let (status, value, _, text) = create_hosted(
            &client,
            server,
            fixture.workspace,
            &fixture.member_jwt,
            json!({"displayName": " ", "handle": fresh_handle(), "invocationScope": "owner_channels"}),
        )
        .await;
        assert_eq!(status, 400, "{text}");
        assert_eq!(
            value["error"]["code"],
            json!("display_name_invalid"),
            "{text}"
        );
    }
    // On the disabled server the mode is read before the name and handle, so an
    // `oauth` body with a bad name is still the switch refusal (one answer for
    // one cause, the order the route has always had).
    let (status, value, _, text) = create_hosted(
        &client,
        &disabled,
        fixture.workspace,
        &fixture.owner_jwt,
        json!({"displayName": "", "handle": "H!", "authMode": "oauth"}),
    )
    .await;
    assert_eq!(status, 400, "{text}");
    assert_eq!(
        value["error"]["code"],
        json!("hosted_oauth_disabled"),
        "{text}"
    );
    assert_eq!(
        hosted_rows(&super_pool, fixture.workspace).await,
        before,
        "every refusal above wrote nothing"
    );

    // A taken handle is still the code-less 409 the web already reads.
    let handle = fresh_handle();
    let body = json!({"displayName": "Hosted", "handle": handle, "authMode": "static_bearer"});
    let (status, _, _, text) = create_hosted(
        &client,
        &disabled,
        fixture.workspace,
        &fixture.owner_jwt,
        body.clone(),
    )
    .await;
    assert_eq!(status, 201, "{text}");
    let (status, value, _, text) = create_hosted(
        &client,
        &disabled,
        fixture.workspace,
        &fixture.owner_jwt,
        body,
    )
    .await;
    assert_eq!(status, 409, "{text}");
    assert_eq!(
        value,
        json!({"error": {"message": "agent handle already exists"}}),
        "{text}"
    );
}

/// OA-T1 (the static half) — a static create answers the same with the switch
/// on and off: status, `no-store`, and every key and value but ids, times and
/// the one-time challenge. Red if the OAuth arm leaks into the static answer.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn oa_t1_a_static_create_answers_the_same_with_the_switch_on_and_off() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let disabled = start_server(momo_app_pool().await, false).await;
    let enabled = start_server(momo_app_pool().await, true).await;

    let mut answers = Vec::new();
    for base in [&disabled, &enabled] {
        for body in [
            create_body("static_bearer"),
            // `authMode` omitted defaults to the static arm on both servers.
            json!({"displayName": "Hosted", "handle": fresh_handle()}),
        ] {
            let (status, value, cache, text) =
                create_hosted(&client, base, fixture.workspace, &fixture.owner_jwt, body).await;
            assert_eq!(status, 201, "{text}");
            assert_eq!(cache, "no-store");
            assert!(value["pairingCredential"]
                .as_str()
                .expect("a pairing challenge")
                .starts_with("momo_pair_v1."));
            assert_eq!(value["connection"]["authMode"], json!("static_bearer"));
            answers.push(volatile_free(&value));
        }
    }
    assert!(
        answers.iter().all(|answer| answer == &answers[0]),
        "the static answer does not depend on the OAuth switch: {answers:?}"
    );
}

/// OA-T2 — an enabled server makes a waiting `oauth` connection: `pairing_pending`,
/// no challenge hash, a deadline, a paused agent, zero credentials, a `created`
/// audit naming the mode, and an answer with no secret in it. The creator's
/// rule (workspace admin) and the closed modes are the static arm's.
///
/// Red if the create mints a pairing challenge (hash, `pairingCredential`), if
/// the deadline is not P1's fifteen minutes, if the agent is unpaused, if the
/// admin check is skipped, or if the audit names the wrong mode.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn oa_t2_an_enabled_server_creates_a_waiting_oauth_connection_with_no_secret() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    let before = hosted_rows(&super_pool, fixture.workspace).await;
    // The creator's rule is the static arm's: a workspace admin. Permission comes
    // before input: a member learns neither the body rules nor the OAuth switch.
    // A valid body, a malformed mode and a malformed handle all get the same
    // 403 bytes from an enabled and a disabled server. Red if any input check
    // (or the switch-dependent mode sentence) answers before the admin check.
    let disabled = start_server(momo_app_pool().await, false).await;
    let mut member_answers = Vec::new();
    for server in [&base, &disabled] {
        for body in [
            create_body("oauth"),
            create_body("OAUTH"),
            json!({"displayName": "Hosted", "handle": "H!", "authMode": "oauth"}),
        ] {
            let (status, value, _, text) = create_hosted(
                &client,
                server,
                fixture.workspace,
                &fixture.member_jwt,
                body,
            )
            .await;
            assert_eq!(status, 403, "a member who is not an admin: {text}");
            assert_eq!(
                value["error"]["message"],
                json!("workspace admin required"),
                "{text}"
            );
            member_answers.push(text);
        }
    }
    assert!(
        member_answers
            .iter()
            .all(|answer| answer == &member_answers[0]),
        "a member's refusal does not depend on the body or the switch: {member_answers:?}"
    );
    // Malformed modes stay refused on an enabled server — and are not told the
    // switch is off (#6958: no `hosted_oauth_disabled` on an enabled server).
    for auth_mode in ["OAUTH", "oauth ", "static_bearer_or_oauth", ""] {
        let (status, value, _, text) = create_hosted(
            &client,
            &base,
            fixture.workspace,
            &fixture.owner_jwt,
            create_body(auth_mode),
        )
        .await;
        assert_eq!(status, 400, "authMode {auth_mode:?}: {text}");
        assert_eq!(
            value["error"].get("code"),
            None,
            "authMode {auth_mode:?}: {text}"
        );
    }
    // The OAuth arm is the team connection's: no subscription (`owner_only`) shape.
    let (status, value, _, text) = create_hosted(
        &client,
        &base,
        fixture.workspace,
        &fixture.owner_jwt,
        json!({
            "displayName": "Hosted",
            "handle": fresh_handle(),
            "authMode": "oauth",
            "invocationScope": "owner_only",
            "subscriptionHarness": "codex",
        }),
    )
    .await;
    assert_eq!(status, 400, "{text}");
    assert_eq!(
        value["error"]["code"],
        json!("oauth_requires_workspace_scope")
    );
    assert_eq!(
        hosted_rows(&super_pool, fixture.workspace).await,
        before,
        "every refusal above wrote nothing"
    );

    let mut dots = create_body("oauth");
    dots["product"] = json!("dots");
    let (status, value, cache, text) =
        create_hosted(&client, &base, fixture.workspace, &fixture.owner_jwt, dots).await;
    assert_eq!(status, 201, "{text}");
    assert_eq!(cache, "no-store");
    let keys: std::collections::BTreeSet<&str> = value
        .as_object()
        .expect("an object")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        std::collections::BTreeSet::from(["authorizationExpiresAtMs", "connection"]),
        "no credential of any kind in the answer: {text}"
    );
    for prefix in SECRET_PREFIXES {
        assert!(!text.contains(prefix), "{prefix} in {text}");
    }
    let connection = &value["connection"];
    assert_eq!(connection["authMode"], json!("oauth"));
    assert_eq!(connection["status"], json!("pairing_pending"));
    assert_eq!(connection["activeCredentialId"], Value::Null);
    assert_eq!(connection["approvedScopes"], json!([]));
    assert_eq!(connection["invocationScope"], json!("workspace"));
    assert_eq!(connection["classification"], json!("team"));
    assert_eq!(
        value["authorizationExpiresAtMs"].as_i64(),
        connection["createdAtMs"]
            .as_i64()
            .map(|created| created + 15 * 60 * 1000),
        "the consent deadline is P1's fifteen minutes from creation"
    );
    let connection_id = Uuid::parse_str(connection["id"].as_str().expect("id")).expect("uuid");
    let agent =
        Uuid::parse_str(connection["agentMemberId"].as_str().expect("agent")).expect("uuid");

    let product: Option<String> = sqlx::query_scalar(
        "SELECT product FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2",
    )
    .bind(fixture.workspace)
    .bind(connection_id)
    .fetch_one(&super_pool)
    .await
    .unwrap();
    assert_eq!(product.as_deref(), Some("dots"));

    // The consent deadline is read back on the waiting connection itself: the
    // create's own row, the admin list and the detail all carry the same value.
    let deadline = value["authorizationExpiresAtMs"].clone();
    assert!(deadline.is_i64(), "{text}");
    assert_eq!(connection["authorizationExpiresAtMs"], deadline, "{text}");
    let (status, list, list_text) =
        list_hosted(&client, &base, fixture.workspace, Some(&fixture.owner_jwt)).await;
    assert_eq!(status, 200, "{list_text}");
    let listed = list["connections"]
        .as_array()
        .expect("rows")
        .iter()
        .find(|row| row["id"] == connection["id"])
        .expect("the new connection is listed");
    assert_eq!(listed["authorizationExpiresAtMs"], deadline, "{list_text}");
    let (status, detail, detail_text) = workspace_call(
        &client,
        reqwest::Method::GET,
        format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections/{connection_id}",
            fixture.workspace
        ),
        Some(&fixture.owner_jwt),
        None,
    )
    .await;
    assert_eq!(status, 200, "{detail_text}");
    assert_eq!(
        detail["connection"]["authorizationExpiresAtMs"], deadline,
        "{detail_text}"
    );

    let (hash_null, ttl_seconds): (bool, i64) = sqlx::query_as(
        "SELECT pairing_challenge_hash IS NULL, \
                EXTRACT(EPOCH FROM pairing_expires_at - created_at)::bigint \
           FROM hosted_agent_connection WHERE workspace_id=$1 AND id=$2",
    )
    .bind(fixture.workspace)
    .bind(connection_id)
    .fetch_one(&super_pool)
    .await
    .expect("read the stored connection");
    assert!(hash_null, "no pairing challenge is stored");
    assert_eq!(ttl_seconds, 15 * 60);
    assert!(
        agent_paused(&super_pool, fixture.workspace, agent).await,
        "the dedicated agent waits paused"
    );
    let minted: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM token WHERE workspace_id=$1 \
           AND (actor_member_id=$2 OR hosted_connection_id=$3)",
    )
    .bind(fixture.workspace)
    .bind(agent)
    .bind(connection_id)
    .fetch_one(&super_pool)
    .await
    .expect("count credentials");
    assert_eq!(minted, 0, "a waiting OAuth connection has no credential");

    let created: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log WHERE workspace_id=$1 \
           AND action='hosted_agent.connection.created' AND target_id=$2",
    )
    .bind(fixture.workspace)
    .bind(connection_id)
    .fetch_all(&super_pool)
    .await
    .expect("read the created audit");
    assert_eq!(created.len(), 1, "{created:?}");
    assert_eq!(created[0]["auth_mode"], json!("oauth"));
    assert_eq!(created[0]["status"], json!("pairing_pending"));
    assert_eq!(
        audit_rows_naming(&super_pool, fixture.workspace, &SECRET_PREFIXES).await,
        0
    );

    // It is a consent candidate.
    let (_, location) = authorize(&client, &base, &[]).await;
    let envelope = request_envelope(&location);
    let (status, candidates) = preview_candidates(
        &client,
        &base,
        fixture.workspace,
        &fixture.owner_jwt,
        &envelope,
    )
    .await;
    assert_eq!(status, 200);
    assert!(candidates.contains(&connection_id), "{candidates:?}");

    // A waiting static connection has a pairing deadline too, but the consent
    // deadline cell is the OAuth row's only: absent on create, list and detail.
    let (status, static_value, _, text) = create_hosted(
        &client,
        &base,
        fixture.workspace,
        &fixture.owner_jwt,
        create_body("static_bearer"),
    )
    .await;
    assert_eq!(status, 201, "{text}");
    let static_connection = &static_value["connection"];
    assert_eq!(static_connection["status"], json!("pairing_pending"));
    assert!(
        static_connection.get("authorizationExpiresAtMs").is_none(),
        "{text}"
    );
    let (_, list, list_text) =
        list_hosted(&client, &base, fixture.workspace, Some(&fixture.owner_jwt)).await;
    let static_row = list["connections"]
        .as_array()
        .expect("rows")
        .iter()
        .find(|row| row["id"] == static_connection["id"])
        .expect("the static connection is listed");
    assert!(
        static_row.get("authorizationExpiresAtMs").is_none(),
        "{list_text}"
    );
    let (status, detail, detail_text) = workspace_call(
        &client,
        reqwest::Method::GET,
        format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections/{}",
            fixture.workspace,
            static_connection["id"].as_str().expect("id")
        ),
        Some(&fixture.owner_jwt),
        None,
    )
    .await;
    assert_eq!(status, 200, "{detail_text}");
    assert!(
        detail["connection"]
            .get("authorizationExpiresAtMs")
            .is_none(),
        "{detail_text}"
    );
}

/// OA-T2 · the issue's end-to-end walk — create over HTTP → the consent preview
/// lists it → approve → code exchange → `tools/list` and the first `tools/call`
/// → disconnect on the static arm's route. Red wherever the chain breaks: a
/// create that is not a candidate, a consent that does not bind it, an exchange
/// that does not activate it, or a disconnect that leaves its credential live.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn oa_t2_a_created_oauth_connection_walks_from_create_to_its_first_tool_call() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    let (connection_id, agent) =
        create_oauth_connection(&client, &base, fixture.workspace, &fixture.owner_jwt).await;

    let scopes = ["agent:port:connect", "agent:inbox:read", "messages:read"];
    let scope_param = scopes.join(" ");
    let (status, location) = authorize(&client, &base, &[("scope", &scope_param)]).await;
    assert_eq!(status, 302, "{location}");
    let envelope = request_envelope(&location);
    let (status, candidates) = preview_candidates(
        &client,
        &base,
        fixture.workspace,
        &fixture.owner_jwt,
        &envelope,
    )
    .await;
    assert_eq!(status, 200);
    assert!(candidates.contains(&connection_id), "{candidates:?}");
    let (status, decision) = decide(
        &client,
        &base,
        &fixture,
        &fixture.owner_jwt,
        "approve",
        json!({
            "request": envelope,
            "connectionId": connection_id,
            "approvedScopes": scopes,
            "approvedChannelIds": [fixture.channel],
        }),
    )
    .await;
    assert_eq!(status, 200, "{decision}");
    let code = query_param(decision["redirectTo"].as_str().expect("redirectTo"), "code")
        .expect("approval returns a code");
    let (status, issuance, _) = post_token(
        &client,
        &base,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT_ID),
            ("code", &code),
            ("code_verifier", VERIFIER),
            ("redirect_uri", REDIRECT_URI),
            ("resource", &resource()),
        ],
    )
    .await;
    assert_eq!(status, 200, "{issuance}");
    let access = issuance["access_token"]
        .as_str()
        .expect("access")
        .to_string();

    let (status, _, _, _) = connection_row(&super_pool, fixture.workspace, connection_id).await;
    assert_eq!(status, "active");
    assert!(
        !agent_paused(&super_pool, fixture.workspace, agent).await,
        "the exchange unpaused the dedicated agent"
    );
    // Past consent there is no consent deadline to report.
    let (status, list, list_text) =
        list_hosted(&client, &base, fixture.workspace, Some(&fixture.owner_jwt)).await;
    assert_eq!(status, 200, "{list_text}");
    let row = list["connections"]
        .as_array()
        .expect("rows")
        .iter()
        .find(|row| row["id"] == json!(connection_id.to_string()))
        .expect("the connection is listed");
    assert_eq!(row["status"], json!("active"), "{list_text}");
    assert!(row.get("authorizationExpiresAtMs").is_none(), "{list_text}");

    let (status, _, _, listing) =
        port_call(&client, &base, Some(&access), "tools/list", json!({})).await;
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&listing));
    let (status, ping) = port_tool_call(
        &client,
        &base,
        &access,
        "oort_ping",
        json!({"state": "idle"}),
    )
    .await;
    assert_eq!(status, 200, "{ping}");
    assert!(ping["result"].is_object(), "a JSON-RPC result: {ping}");
    assert!(ping.get("error").is_none(), "{ping}");
    assert_ne!(ping["result"]["isError"], json!(true), "{ping}");

    // Disconnect takes the static arm's route and transition.
    let (status, value, text) = workspace_call(
        &client,
        reqwest::Method::POST,
        format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections/{connection_id}/disconnect",
            fixture.workspace
        ),
        Some(&fixture.owner_jwt),
        Some(json!({"artifacts": []})),
    )
    .await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(value["connection"]["status"], json!("cleanup_pending"));
    let live: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM token WHERE workspace_id=$1 AND hosted_connection_id=$2 \
           AND revoked_at IS NULL",
    )
    .bind(fixture.workspace)
    .bind(connection_id)
    .fetch_one(&super_pool)
    .await
    .expect("count live credentials");
    assert_eq!(live, 0, "access and refresh are both revoked");
    assert!(agent_paused(&super_pool, fixture.workspace, agent).await);
    let (status, _, _, _) = port_call(&client, &base, Some(&access), "tools/list", json!({})).await;
    assert_eq!(status, 401, "the disconnected credential opens nothing");
    assert_eq!(
        audit_rows_naming(
            &super_pool,
            fixture.workspace,
            &[code.as_str(), access.as_str(), VERIFIER]
        )
        .await,
        0,
        "no code, token or verifier in any audit row"
    );
}

/// OA-T3 — a waiting OAuth connection past its deadline is `expired`: no
/// candidate, no late approval or denial, one `expired` audit row however
/// often it is looked at.
///
/// Two guards, each with its own red: the ledger predicate (direct ledger calls
/// on an un-swept past-deadline row — red if `pairing_expires_at > now()` leaves
/// `list_oauth_candidates_in_tx` or the `in_time` check leaves approve/deny),
/// and the sweep (red if the preview or the list stops calling it: the status
/// stays `pairing_pending` and no audit row appears).
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn oa_t3_a_waiting_oauth_connection_expires_by_itself_and_takes_no_late_consent() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;

    let (late, late_agent) =
        create_oauth_connection(&client, &base, fixture.workspace, &fixture.owner_jwt).await;
    let (listed, _) =
        create_oauth_connection(&client, &base, fixture.workspace, &fixture.owner_jwt).await;
    move_deadline_past(&super_pool, fixture.workspace, late).await;

    // The ledger predicate, with no sweep in front of it.
    {
        let mut tx = super_pool.begin().await.expect("begin");
        let ids: Vec<Uuid> = momo_auth::list_oauth_candidates_in_tx(&mut tx, fixture.workspace)
            .await
            .expect("list candidates")
            .iter()
            .map(|candidate| candidate.connection_id)
            .collect();
        assert!(!ids.contains(&late), "past its deadline: {ids:?}");
        assert!(
            ids.contains(&listed),
            "control, inside its deadline: {ids:?}"
        );
        let approved = momo_auth::approve_hosted_oauth_request_in_tx(
            &mut tx,
            fixture.workspace,
            late,
            fixture.owner,
            &signed_claims(&["agent:port:connect"]),
            &["agent:port:connect".to_string()],
            &[],
        )
        .await
        .expect("approve runs");
        assert_eq!(
            approved.map(|_| ()),
            Err(momo_auth::HostedOauthRefusal::DeadlinePassed)
        );
        let denied = momo_auth::deny_hosted_oauth_request_in_tx(
            &mut tx,
            fixture.workspace,
            late,
            fixture.owner,
            &signed_claims(&["agent:port:connect"]),
        )
        .await
        .expect("deny runs");
        assert_eq!(
            denied.map(|_| ()),
            Err(momo_auth::HostedOauthRefusal::DeadlinePassed)
        );
        tx.rollback().await.expect("rollback");
    }
    let (status, _, _, _) = connection_row(&super_pool, fixture.workspace, late).await;
    assert_eq!(
        status, "pairing_pending",
        "the ledger refusal moves nothing"
    );

    // The sweep: the consent preview expires it, once.
    let (_, location) = authorize(&client, &base, &[]).await;
    let envelope = request_envelope(&location);
    for _ in 0..2 {
        let (status, candidates) = preview_candidates(
            &client,
            &base,
            fixture.workspace,
            &fixture.owner_jwt,
            &envelope,
        )
        .await;
        assert_eq!(status, 200);
        assert!(!candidates.contains(&late), "{candidates:?}");
        assert!(candidates.contains(&listed), "{candidates:?}");
    }
    let (status, _, _, _) = connection_row(&super_pool, fixture.workspace, late).await;
    assert_eq!(status, "expired");
    assert_eq!(
        audit_count(
            &super_pool,
            fixture.workspace,
            "hosted_agent.connection.expired",
            late
        )
        .await,
        1,
        "expired once, audited once"
    );
    assert!(agent_paused(&super_pool, fixture.workspace, late_agent).await);

    // A late approval and a late denial are refused and write nothing.
    let requests = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM hosted_oauth_authorization_request WHERE workspace_id=$1",
        )
        .bind(fixture.workspace)
        .fetch_one(&super_pool)
        .await
        .expect("count authorization requests")
    };
    let before = requests().await;
    for verb in ["approve", "deny"] {
        let (status, body) = decide(
            &client,
            &base,
            &fixture,
            &fixture.owner_jwt,
            verb,
            json!({
                "request": envelope,
                "connectionId": late,
                "approvedScopes": ["agent:port:connect"],
                "approvedChannelIds": [],
            }),
        )
        .await;
        assert_eq!(status, 409, "{verb}: {body}");
    }
    assert_eq!(requests().await, before);
    assert!(connection_tokens(&super_pool, fixture.workspace, late)
        .await
        .is_empty());

    // The admin list sweeps too.
    move_deadline_past(&super_pool, fixture.workspace, listed).await;
    let (status, list, text) =
        list_hosted(&client, &base, fixture.workspace, Some(&fixture.owner_jwt)).await;
    assert_eq!(status, 200, "{text}");
    let shown = list["connections"]
        .as_array()
        .expect("connections")
        .iter()
        .find(|row| row["id"] == json!(listed.to_string()))
        .expect("the connection is listed")
        .clone();
    assert_eq!(shown["status"], json!("expired"), "{shown}");
    assert_eq!(
        audit_count(
            &super_pool,
            fixture.workspace,
            "hosted_agent.connection.expired",
            listed
        )
        .await,
        1
    );
    assert_eq!(
        audit_rows_naming(&super_pool, fixture.workspace, &SECRET_PREFIXES).await,
        0
    );
}

/// OA-T4 — the mode is chosen once. On an `oauth` connection: regenerating a
/// pairing challenge is refused with the closed code and changes nothing; a
/// static confirm mints nothing and changes nothing (also after consent and
/// past the deadline — the static arm's `detected` expiry must not touch it);
/// a failed exchange leaves no static path; the generic credential API refuses
/// the dedicated member. And the reverse: a static connection is never an OAuth
/// consent target.
///
/// Red if the route's mode check goes (the ledger answers a code-less 409),
/// if the ledger's goes (the direct `regenerate_pairing_in_tx` call below
/// revokes and then trips migration 074's CHECK), or if
/// `expire_stale_detected_in_tx` loses its `auth_mode` predicate (the consented
/// row turns `expired`).
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn oa_t4_an_oauth_connection_has_no_static_path_and_no_mode_change() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let (connection_id, agent) =
        create_oauth_connection(&client, &base, fixture.workspace, &fixture.owner_jwt).await;
    let connection_url = |tail: &str| {
        format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections/{connection_id}{tail}",
            fixture.workspace
        )
    };
    let regenerate_url = connection_url("/pairing-challenge/regenerate");
    let confirm_url = connection_url("/confirm");
    let confirm_body = |auth_mode: &str| {
        json!({
            "agentMemberId": agent,
            "audience": AUDIENCE,
            "approvedChannelIds": [],
            "approvedScopes": ["agent:port:connect"],
            "authMode": auth_mode,
        })
    };
    let post = |url: &str, body: Option<Value>| {
        workspace_call(
            &client,
            reqwest::Method::POST,
            url.to_string(),
            Some(fixture.owner_jwt.as_str()),
            body,
        )
    };

    let waiting = connection_row(&super_pool, fixture.workspace, connection_id).await;
    let (status, value, text) = post(&regenerate_url, None).await;
    assert_eq!(status, 409, "{text}");
    assert_eq!(value["error"]["code"], json!("hosted_oauth_no_pairing"));
    let (status, _, text) = post(&confirm_url, Some(confirm_body("static_bearer"))).await;
    assert_eq!(status, 409, "{text}");
    let (status, _, text) = post(&confirm_url, Some(confirm_body("oauth"))).await;
    assert_eq!(status, 400, "the confirm route has no oauth arm: {text}");
    assert_eq!(
        connection_row(&super_pool, fixture.workspace, connection_id).await,
        waiting,
        "nothing about the waiting connection moved"
    );
    assert!(
        connection_tokens(&super_pool, fixture.workspace, connection_id)
            .await
            .is_empty()
    );

    // The ledger refuses on its own too, before its revoke: the other two
    // callers of `regenerate_pairing_in_tx` do not pass through the route.
    {
        let mut tx = super_pool.begin().await.expect("begin");
        let outcome =
            momo_auth::regenerate_pairing_in_tx(&mut tx, fixture.workspace, connection_id)
                .await
                .expect("regenerate runs without tripping the shape CHECK");
        assert!(
            matches!(outcome, momo_auth::HostedMutation::WrongState),
            "{outcome:?}"
        );
        tx.rollback().await.expect("rollback");
    }

    // Consent (→ detected), then the deadline passes: a static confirm must
    // neither expire nor credential the consented connection.
    let (_, location) = authorize(&client, &base, &[]).await;
    let (status, decision) = decide(
        &client,
        &base,
        &fixture,
        &fixture.owner_jwt,
        "approve",
        json!({
            "request": request_envelope(&location),
            "connectionId": connection_id,
            "approvedScopes": ["agent:port:connect"],
            "approvedChannelIds": [],
        }),
    )
    .await;
    assert_eq!(status, 200, "{decision}");
    let code =
        query_param(decision["redirectTo"].as_str().expect("redirectTo"), "code").expect("a code");
    move_deadline_past(&super_pool, fixture.workspace, connection_id).await;
    let consented = connection_row(&super_pool, fixture.workspace, connection_id).await;
    assert_eq!(consented.0, "detected");
    let (status, _, text) = post(&confirm_url, Some(confirm_body("static_bearer"))).await;
    assert_eq!(status, 409, "{text}");
    assert_eq!(
        connection_row(&super_pool, fixture.workspace, connection_id).await,
        consented,
        "a static confirm leaves a consented OAuth connection as it found it"
    );

    // A failed exchange has nowhere to fall back to.
    let (status, body, _) = post_token(
        &client,
        &base,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT_ID),
            ("code", &code),
            (
                "code_verifier",
                "not-the-verifier-the-challenge-names-0123456789abcdef",
            ),
            ("redirect_uri", REDIRECT_URI),
            ("resource", &resource()),
        ],
    )
    .await;
    assert_eq!(status, 400, "{body}");
    let (status, value, text) = post(&regenerate_url, None).await;
    assert_eq!(status, 409, "{text}");
    assert_eq!(value["error"]["code"], json!("hosted_oauth_no_pairing"));
    assert!(
        connection_tokens(&super_pool, fixture.workspace, connection_id)
            .await
            .iter()
            .all(|class| class != "hosted_active"),
        "no static credential on an oauth connection"
    );

    // The generic credential API does not mint for the dedicated member (D4).
    let (status, value, text) = post(
        &format!(
            "{base}/v1/workspaces/{}/agents/{agent}/credentials",
            fixture.workspace
        ),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, 409, "{text}");
    // openapi documents this 409 without an `error.code` (its code list does not
    // name one); the string rides in `error.message`, as hosted_disconnect pins too.
    assert_eq!(
        value["error"]["message"],
        json!("hosted_connection_managed")
    );

    // The mode itself never moved.
    let (_, mode, _, _) = connection_row(&super_pool, fixture.workspace, connection_id).await;
    assert_eq!(mode, "oauth");

    // The reverse: a static connection is no OAuth consent target.
    let before = connection_row(&super_pool, fixture.workspace, fixture.static_connection).await;
    let (_, location) = authorize(&client, &base, &[]).await;
    let (status, body) = decide(
        &client,
        &base,
        &fixture,
        &fixture.owner_jwt,
        "approve",
        json!({
            "request": request_envelope(&location),
            "connectionId": fixture.static_connection,
            "approvedScopes": ["agent:port:connect"],
            "approvedChannelIds": [],
        }),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(
        connection_row(&super_pool, fixture.workspace, fixture.static_connection).await,
        before
    );
}

/// A personal hosted agent owned by `owner` — classified the way
/// self-registration classifies one (owner-only scope), active, paused until a
/// connection activates it.
async fn seed_personal_hosted_agent(
    pool: &PgPool,
    workspace: Uuid,
    owner: Uuid,
    label: &str,
) -> Uuid {
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, status, display_name, handle) \
         VALUES($1,$2,'agent','active',$3,$4)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(label)
    .bind(format!("{label}-{}", &agent.simple().to_string()[..8]))
    .execute(pool)
    .await
    .expect("seed personal agent member");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config, \
                           invocation_scope, subscription_harness, uses_owner_key, \
                           classification, classification_status, classification_source, \
                           classified_at) \
         VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb,'owner_only','codex',false, \
                'personal','classified','self_registration',now())",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(pool)
    .await
    .expect("seed personal agent row");
    sqlx::query(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(pool)
    .await
    .expect("seed personal agent membership");
    sqlx::query(
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1,$2,$3,true)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(pool)
    .await
    .expect("seed personal agent profile");
    agent
}

/// A waiting connection inside its deadline: `static_bearer` with a pairing
/// challenge, or `oauth` with none (migration 074).
async fn seed_waiting_connection(
    pool: &PgPool,
    workspace: Uuid,
    agent: Uuid,
    created_by: Uuid,
    auth_mode: &str,
) -> Uuid {
    let id = Uuid::new_v4();
    let sql = if auth_mode == "oauth" {
        "INSERT INTO hosted_agent_connection( \
           id,workspace_id,agent_member_id,status,auth_mode,pairing_expires_at,created_by) \
         VALUES($1,$2,$3,'pairing_pending','oauth',now() + interval '15 minutes',$4)"
    } else {
        "INSERT INTO hosted_agent_connection( \
           id,workspace_id,agent_member_id,status,auth_mode,audience,pairing_challenge_hash, \
           pairing_expires_at,approved_channel_ids,approved_scopes,created_by) \
         VALUES($1,$2,$3,'pairing_pending','static_bearer','/v1/mcp/agent-port', \
           digest('pair-' || $1::text,'sha256'),now() + interval '10 minutes', \
           '{}'::uuid[],ARRAY['agent:port:connect']::text[],$4)"
    };
    sqlx::query(sql)
        .bind(id)
        .bind(workspace)
        .bind(agent)
        .bind(created_by)
        .execute(pool)
        .await
        .expect("seed waiting connection");
    id
}

/// The connection ids of a list answer.
fn listed_ids(list: &Value) -> Vec<Uuid> {
    list["connections"]
        .as_array()
        .expect("connections")
        .iter()
        .filter_map(|row| row["id"].as_str())
        .filter_map(|id| Uuid::parse_str(id).ok())
        .collect()
}

/// OA-T5 — `oauthAvailable` is a server setting: a logged-in workspace admin
/// reads it, and nobody else does. Since #6651 (ADR-0229 R04) an active
/// non-admin member also gets 200 from the list — with exactly their own
/// personal connections, no other person's or team connection, and no
/// top-level cell but `connections`. A disabled server omits the cell for the
/// admin too. Red if the cell is attached for a non-admin, if the list stops
/// filtering rows by manager, or if the cell is written while the switch is
/// off.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn oa_t5_oauth_available_is_read_by_a_logged_in_admin_only() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let enabled = start_server(momo_app_pool().await, true).await;
    let disabled = start_server(momo_app_pool().await, false).await;

    // A non-admin member who owns one personal connection.
    let (mine_owner, mine_jwt) = seed_human(&super_pool, fixture.workspace, "member", "Mine").await;
    let mine_agent =
        seed_personal_hosted_agent(&super_pool, fixture.workspace, mine_owner, "mineagent").await;
    let mine = seed_waiting_connection(
        &super_pool,
        fixture.workspace,
        mine_agent,
        mine_owner,
        "static_bearer",
    )
    .await;

    // Positive control: the admin reads the cell and the fixture's connections,
    // and not the member's personal one.
    let (status, list, text) = list_hosted(
        &client,
        &enabled,
        fixture.workspace,
        Some(&fixture.owner_jwt),
    )
    .await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(list["oauthAvailable"], json!(true), "{text}");
    let ids = listed_ids(&list);
    assert!(ids.contains(&fixture.oauth_connection), "{text}");
    assert!(ids.contains(&fixture.static_connection), "{text}");
    assert!(
        !ids.contains(&mine),
        "another person's personal connection: {text}"
    );

    for (label, jwt, own) in [
        ("member", fixture.member_jwt.as_str(), Vec::new()),
        ("personal owner", mine_jwt.as_str(), vec![mine]),
    ] {
        let (status, list, text) =
            list_hosted(&client, &enabled, fixture.workspace, Some(jwt)).await;
        assert_eq!(status, 200, "{label}: {text}");
        let keys: Vec<&String> = list.as_object().expect("an object").keys().collect();
        assert_eq!(keys, vec!["connections"], "{label}: {text}");
        assert!(!text.contains("oauthAvailable"), "{label}: {text}");
        assert_eq!(listed_ids(&list), own, "{label}: only their own: {text}");
    }

    for (label, jwt) in [
        ("no credential", None),
        ("not a credential", Some("not-a-token")),
    ] {
        let (status, _, text) = list_hosted(&client, &enabled, fixture.workspace, jwt).await;
        assert!(status == 401 || status == 403, "{label}: {status} {text}");
        assert!(!text.contains("oauthAvailable"), "{label}: {text}");
    }

    let (status, list, text) = list_hosted(
        &client,
        &disabled,
        fixture.workspace,
        Some(&fixture.owner_jwt),
    )
    .await;
    assert_eq!(status, 200, "{text}");
    assert!(list.get("oauthAvailable").is_none(), "{text}");
}

/// `GET …/members/me/personal-external-registration` for one caller.
async fn registration_read(
    client: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    jwt: Option<&str>,
) -> (u16, Value, String) {
    let url = format!("{base}/v1/workspaces/{workspace}/members/me/personal-external-registration");
    workspace_call(client, reqwest::Method::GET, url, jwt, None).await
}

/// #7247 (ADR-0162 증보 11 P2 · 증보 14 EN3) — the conversation's connect door decides from the
/// caller's own registration read, not from the admin list. For an owner, an admin and a member,
/// on a server with OAuth on and off, with the workspace's member registration on and off: 200,
/// `canRegister` is the switch, and `oauthAvailable` is there exactly when OAuth is on, the
/// switch is on and the personal create takes OAuth. A guest and a request without credentials
/// read neither. The admin list does not widen: an admin still reads its cell (positive
/// control), a member's list is `connections` only, a guest is refused. Red if the read drops
/// the registration or switch term, or if the list attaches its cell for a non-admin.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_connect_door_reads_the_callers_own_registration_not_the_admin_list() {
    use momo_server::routes::hosted_agent_connections::PERSONAL_OAUTH_CREATE_OPEN;
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let enabled = start_server(momo_app_pool().await, true).await;
    let disabled = start_server(momo_app_pool().await, false).await;
    let (_, admin_jwt) = seed_human(&super_pool, fixture.workspace, "admin", "Admin").await;
    let (_, guest_jwt) = seed_human(&super_pool, fixture.workspace, "guest", "Guest").await;

    for switch_on in [false, true] {
        sqlx::query(
            "UPDATE workspace SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), \
               '{member_personal_hosted_connections}', to_jsonb($2::boolean)) WHERE id = $1",
        )
        .bind(fixture.workspace)
        .bind(switch_on)
        .execute(&super_pool)
        .await
        .expect("member registration switch");
        if switch_on {
            // The constant names what the personal create does: while it is closed the personal
            // arm refuses `oauth` with the static-only sentence, once open it does not. Red when
            // one is turned without the other.
            let mut body = create_body("oauth");
            body["invocationScope"] = json!("owner_channels");
            let (status, _, _, text) = create_hosted(
                &client,
                &enabled,
                fixture.workspace,
                &fixture.member_jwt,
                body,
            )
            .await;
            assert_eq!(
                status == 400 && text.contains(STATIC_ONLY_SENTENCE),
                !PERSONAL_OAUTH_CREATE_OPEN,
                "personal oauth create vs PERSONAL_OAUTH_CREATE_OPEN: {status} {text}"
            );
        }
        for (server, base, oauth_on) in
            [("enabled", &enabled, true), ("disabled", &disabled, false)]
        {
            let door = switch_on && oauth_on && PERSONAL_OAUTH_CREATE_OPEN;
            for (who, jwt) in [
                ("owner", fixture.owner_jwt.as_str()),
                ("admin", admin_jwt.as_str()),
                ("member", fixture.member_jwt.as_str()),
            ] {
                let (status, body, text) =
                    registration_read(&client, base, fixture.workspace, Some(jwt)).await;
                let label = format!("{server} {who} switch={switch_on}");
                assert_eq!(status, 200, "{label}: {text}");
                let mut want = json!({ "canRegister": switch_on });
                if door {
                    want["oauthAvailable"] = json!(true);
                }
                assert_eq!(body, want, "{label}: {text}");
            }
            for (who, jwt) in [("guest", Some(guest_jwt.as_str())), ("no credential", None)] {
                let (status, _, text) =
                    registration_read(&client, base, fixture.workspace, jwt).await;
                assert!(
                    status == 401 || status == 403,
                    "{server} {who}: {status} {text}"
                );
                assert!(!text.contains("oauthAvailable"), "{server} {who}: {text}");
                assert!(!text.contains("canRegister"), "{server} {who}: {text}");
            }
        }

        // The admin list is what it was. Positive control: an admin reads the cell.
        for (who, jwt) in [("owner", &fixture.owner_jwt), ("admin", &admin_jwt)] {
            let (status, list, text) =
                list_hosted(&client, &enabled, fixture.workspace, Some(jwt)).await;
            assert_eq!(status, 200, "{who}: {text}");
            assert_eq!(list["oauthAvailable"], json!(true), "{who}: {text}");
        }
        let (status, list, text) = list_hosted(
            &client,
            &enabled,
            fixture.workspace,
            Some(&fixture.member_jwt),
        )
        .await;
        assert_eq!(status, 200, "member: {text}");
        let keys: Vec<&String> = list.as_object().expect("an object").keys().collect();
        assert_eq!(
            keys,
            vec!["connections"],
            "member switch={switch_on}: {text}"
        );
        let (status, _, text) =
            list_hosted(&client, &enabled, fixture.workspace, Some(&guest_jwt)).await;
        assert_eq!(status, 403, "guest: {text}");
        assert!(!text.contains("oauthAvailable"), "guest: {text}");
    }
}

/// #6964 (ADR-0162 증보 11 OA1) — the consent deadline is read back, not
/// guessed. The value a waiting OAuth connection's create answer carries is
/// the value its detail and its list row carry; the cell is on that row only
/// (a waiting or active static row and the same OAuth row once `expired` have
/// none); the readers are exactly the ones the row already had (a plain member
/// and a guest are refused the detail and read no deadline from the list); and
/// a server with the switch off lists the same rows with the same values as
/// one with it on. Red if `dto()` stops copying the deadline, drops its
/// `pairing_pending` or `oauth` guard, or if the read gate widens.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn the_consent_deadline_is_read_back_by_the_rows_readers_only() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let enabled = start_server(momo_app_pool().await, true).await;
    let disabled = start_server(momo_app_pool().await, false).await;
    let (_, guest_jwt) = seed_human(&super_pool, fixture.workspace, "guest", "Guest").await;

    let (status, created, _, text) = create_hosted(
        &client,
        &enabled,
        fixture.workspace,
        &fixture.owner_jwt,
        create_body("oauth"),
    )
    .await;
    assert_eq!(status, 201, "{text}");
    let deadline = created["authorizationExpiresAtMs"].clone();
    assert!(deadline.is_i64(), "{text}");
    let waiting = created["connection"]["id"]
        .as_str()
        .expect("id")
        .to_string();
    let detail = |base: &str, id: &str, jwt: &str| {
        let url = format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections/{id}",
            fixture.workspace
        );
        let jwt = jwt.to_string();
        let client = client.clone();
        async move { workspace_call(&client, reqwest::Method::GET, url, Some(&jwt), None).await }
    };
    let row_of = |list: &Value, id: &str| -> Value {
        list["connections"]
            .as_array()
            .expect("rows")
            .iter()
            .find(|row| row["id"] == json!(id))
            .cloned()
            .unwrap_or(Value::Null)
    };

    // A waiting static row, made on the disabled server: it has a pairing
    // deadline of its own but no consent-deadline cell, on either server.
    let (status, waiting_static, _, text) = create_hosted(
        &client,
        &disabled,
        fixture.workspace,
        &fixture.owner_jwt,
        create_body("static_bearer"),
    )
    .await;
    assert_eq!(status, 201, "{text}");
    let waiting_static = waiting_static["connection"]["id"]
        .as_str()
        .expect("id")
        .to_string();
    for base in [&enabled, &disabled] {
        let (status, shown, text) = detail(base, &waiting_static, &fixture.owner_jwt).await;
        assert_eq!(status, 200, "{text}");
        assert_eq!(
            shown["connection"]["status"],
            json!("pairing_pending"),
            "{text}"
        );
        assert!(!text.contains("authorizationExpiresAtMs"), "{text}");
    }

    // Positive control: the admin reads the created value back, on both reads.
    let (status, shown, text) = detail(&enabled, &waiting, &fixture.owner_jwt).await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(
        shown["connection"]["authorizationExpiresAtMs"], deadline,
        "{text}"
    );
    let (status, list_on, list_on_text) = list_hosted(
        &client,
        &enabled,
        fixture.workspace,
        Some(&fixture.owner_jwt),
    )
    .await;
    assert_eq!(status, 200, "{list_on_text}");
    assert_eq!(
        row_of(&list_on, &waiting)["authorizationExpiresAtMs"],
        deadline,
        "{list_on_text}"
    );

    // The readers did not change: a plain member and a guest are refused the
    // detail, and neither reads a deadline off the list (the member's list is
    // their own rows — none here; the guest's list is refused).
    for (label, jwt, list_status) in [
        ("member", fixture.member_jwt.as_str(), 200),
        ("guest", guest_jwt.as_str(), 403),
    ] {
        let (status, _, text) = detail(&enabled, &waiting, jwt).await;
        assert_eq!(status, 403, "{label}: {text}");
        assert!(
            !text.contains("authorizationExpiresAtMs"),
            "{label}: {text}"
        );
        let (status, list, text) =
            list_hosted(&client, &enabled, fixture.workspace, Some(jwt)).await;
        assert_eq!(status, list_status, "{label}: {text}");
        assert!(
            !text.contains("authorizationExpiresAtMs"),
            "{label}: {text}"
        );
        if status == 200 {
            assert_eq!(listed_ids(&list), Vec::<Uuid>::new(), "{label}: {text}");
        }
    }

    // A finished row carries no deadline: the fixture's active static row.
    let static_id = fixture.static_connection.to_string();
    let (status, shown, text) = detail(&enabled, &static_id, &fixture.owner_jwt).await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(shown["connection"]["status"], json!("active"), "{text}");
    assert!(
        shown["connection"]
            .get("authorizationExpiresAtMs")
            .is_none(),
        "{text}"
    );

    // The switch does not change a row: the disabled server lists the same rows,
    // the same bytes, and its static row has no deadline cell.
    let (status, list_off, list_off_text) = list_hosted(
        &client,
        &disabled,
        fixture.workspace,
        Some(&fixture.owner_jwt),
    )
    .await;
    assert_eq!(status, 200, "{list_off_text}");
    assert_eq!(
        list_off["connections"], list_on["connections"],
        "on: {list_on_text}\noff: {list_off_text}"
    );
    for list in [&list_on, &list_off] {
        for id in [&static_id, &waiting_static] {
            let row = row_of(list, id);
            assert!(row.is_object(), "{id} listed: {list}");
            assert!(row.get("authorizationExpiresAtMs").is_none(), "{row}");
        }
    }

    // Past its deadline the same row is `expired` and the cell is gone, on the
    // list (the admin's list sweeps it) and on the detail.
    move_deadline_past(
        &super_pool,
        fixture.workspace,
        Uuid::parse_str(&waiting).expect("uuid"),
    )
    .await;
    let (status, list, text) = list_hosted(
        &client,
        &enabled,
        fixture.workspace,
        Some(&fixture.owner_jwt),
    )
    .await;
    assert_eq!(status, 200, "{text}");
    let row = row_of(&list, &waiting);
    assert_eq!(row["status"], json!("expired"), "{text}");
    assert!(row.get("authorizationExpiresAtMs").is_none(), "{text}");
    let (status, shown, text) = detail(&enabled, &waiting, &fixture.owner_jwt).await;
    assert_eq!(status, 200, "{text}");
    assert_eq!(shown["connection"]["status"], json!("expired"), "{text}");
    assert!(
        shown["connection"]
            .get("authorizationExpiresAtMs")
            .is_none(),
        "{text}"
    );
}

/// OA-T3b (#6651) — the deadline sweep is a write, so it runs only on a request
/// that passed the workspace-admin check (the track's original place). A
/// non-admin member's list and refused (404) preview and decision, and a
/// non-admin personal owner's list, detail, 200 preview and own decision, leave
/// a waiting connection that is past its deadline exactly as it was: same row,
/// no `expired` audit row, no audit row at all from the reads and refusals.
/// Then an admin's list moves it, once. Red if any of those surfaces sweeps
/// before or without the admin check.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn oa_t3_a_non_admin_request_never_runs_the_deadline_sweep() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let workspace = fixture.workspace;

    // A non-admin personal owner with one static and one in-time OAuth connection.
    let (mine_owner, mine_jwt) = seed_human(&super_pool, workspace, "member", "Mine").await;
    let static_agent =
        seed_personal_hosted_agent(&super_pool, workspace, mine_owner, "minestatic").await;
    let mine_static = seed_waiting_connection(
        &super_pool,
        workspace,
        static_agent,
        mine_owner,
        "static_bearer",
    )
    .await;
    let oauth_agent =
        seed_personal_hosted_agent(&super_pool, workspace, mine_owner, "mineoauth").await;
    let mine_oauth =
        seed_waiting_connection(&super_pool, workspace, oauth_agent, mine_owner, "oauth").await;

    // The stale one: the fixture's waiting OAuth connection, past its deadline.
    let stale = fixture.oauth_connection;
    move_deadline_past(&super_pool, workspace, stale).await;
    let workspace_audit = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM audit_log WHERE workspace_id=$1")
            .bind(workspace)
            .fetch_one(&super_pool)
            .await
            .expect("count audit rows")
    };
    let stale_before = connection_row(&super_pool, workspace, stale).await;
    assert_eq!(stale_before.0, "pairing_pending");
    let audit_before = workspace_audit().await;
    let (_, location) = authorize(&client, &base, &[]).await;
    let envelope = request_envelope(&location);
    let stale_body = json!({
        "request": envelope,
        "connectionId": stale,
        "approvedScopes": ["agent:port:connect"],
        "approvedChannelIds": [],
    });

    // A member who manages nothing: list 200, preview and decisions refused.
    let (status, _, text) = list_hosted(&client, &base, workspace, Some(&fixture.member_jwt)).await;
    assert_eq!(status, 200, "member list: {text}");
    let (status, _) =
        preview_candidates(&client, &base, workspace, &fixture.member_jwt, &envelope).await;
    assert_eq!(status, 404, "member preview");
    for verb in ["approve", "deny"] {
        let (status, body) = decide(
            &client,
            &base,
            &fixture,
            &fixture.member_jwt,
            verb,
            stale_body.clone(),
        )
        .await;
        assert_eq!(status, 404, "member {verb}: {body}");
    }

    // The personal owner: list, detail and preview of their own, and a refused
    // decision on the stale team-side connection.
    let (status, list, text) = list_hosted(&client, &base, workspace, Some(&mine_jwt)).await;
    assert_eq!(status, 200, "owner list: {text}");
    let mut ids = listed_ids(&list);
    ids.sort();
    let mut own = vec![mine_static, mine_oauth];
    own.sort();
    assert_eq!(ids, own, "owner list: {text}");
    let (status, _, text) = workspace_call(
        &client,
        reqwest::Method::GET,
        format!("{base}/v1/workspaces/{workspace}/hosted-agent-connections/{mine_static}"),
        Some(&mine_jwt),
        None,
    )
    .await;
    assert_eq!(status, 200, "owner detail: {text}");
    let (status, candidates) =
        preview_candidates(&client, &base, workspace, &mine_jwt, &envelope).await;
    assert_eq!(status, 200, "owner preview");
    assert_eq!(candidates, vec![mine_oauth]);
    let (status, body) = decide(
        &client,
        &base,
        &fixture,
        &mine_jwt,
        "deny",
        stale_body.clone(),
    )
    .await;
    assert_eq!(
        status, 404,
        "owner decision on a connection that is not theirs: {body}"
    );

    assert_eq!(
        connection_row(&super_pool, workspace, stale).await,
        stale_before,
        "a non-admin read or refusal moved the stale connection"
    );
    assert_eq!(
        workspace_audit().await,
        audit_before,
        "a non-admin read or refusal wrote an audit row"
    );

    // The owner's own decision is a real write (its own denial row), but it
    // still sweeps nothing.
    let (status, body) = decide(
        &client,
        &base,
        &fixture,
        &mine_jwt,
        "deny",
        json!({
            "request": envelope,
            "connectionId": mine_oauth,
            "approvedScopes": [],
            "approvedChannelIds": [],
        }),
    )
    .await;
    assert!(
        status < 300 || status == 302 || status == 303,
        "owner deny: {status} {body}"
    );
    assert_eq!(
        connection_row(&super_pool, workspace, stale).await,
        stale_before,
        "an owner's decision swept the workspace"
    );
    assert_eq!(
        audit_count(
            &super_pool,
            workspace,
            "hosted_agent.connection.expired",
            stale
        )
        .await,
        0
    );

    // Positive control: an admin's list sweeps it, once.
    let (status, list, text) =
        list_hosted(&client, &base, workspace, Some(&fixture.owner_jwt)).await;
    assert_eq!(status, 200, "{text}");
    let shown = list["connections"]
        .as_array()
        .expect("connections")
        .iter()
        .find(|row| row["id"] == json!(stale.to_string()))
        .expect("the admin lists the stale connection")
        .clone();
    assert_eq!(shown["status"], json!("expired"), "{shown}");
    assert_eq!(
        audit_count(
            &super_pool,
            workspace,
            "hosted_agent.connection.expired",
            stale
        )
        .await,
        1
    );
}

/// The issue's tenancy line — another workspace's waiting connection is no
/// candidate and cannot be approved. The route half runs as `momo_app` under
/// FORCE RLS; the ledger half runs on the superuser pool, where RLS does not
/// bind, so the `workspace_id = $1` predicates themselves are tested (red if
/// either leaves `list_oauth_candidates_in_tx` or the approve lock).
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_waiting_oauth_connection_is_invisible_to_another_workspace() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let ours = seed(&super_pool).await;
    let theirs = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    let (foreign, _) =
        create_oauth_connection(&client, &base, theirs.workspace, &theirs.owner_jwt).await;
    let foreign_before = connection_row(&super_pool, theirs.workspace, foreign).await;

    let (_, location) = authorize(&client, &base, &[]).await;
    let envelope = request_envelope(&location);
    let (status, candidates) =
        preview_candidates(&client, &base, ours.workspace, &ours.owner_jwt, &envelope).await;
    assert_eq!(status, 200);
    assert!(!candidates.contains(&foreign), "{candidates:?}");
    assert!(
        candidates.contains(&ours.oauth_connection),
        "control: {candidates:?}"
    );
    let (status, body) = decide(
        &client,
        &base,
        &ours,
        &ours.owner_jwt,
        "approve",
        json!({
            "request": envelope,
            "connectionId": foreign,
            "approvedScopes": ["agent:port:connect"],
            "approvedChannelIds": [],
        }),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(
        connection_row(&super_pool, theirs.workspace, foreign).await,
        foreign_before
    );
    // Our admin cannot address their workspace at all.
    let (status, _) =
        preview_candidates(&client, &base, theirs.workspace, &ours.owner_jwt, &envelope).await;
    assert!(status == 403 || status == 404, "{status}");

    {
        let mut tx = super_pool.begin().await.expect("begin");
        let ids: Vec<Uuid> = momo_auth::list_oauth_candidates_in_tx(&mut tx, ours.workspace)
            .await
            .expect("list candidates")
            .iter()
            .map(|candidate| candidate.connection_id)
            .collect();
        assert!(!ids.contains(&foreign), "{ids:?}");
        assert!(ids.contains(&ours.oauth_connection), "control: {ids:?}");
        let approved = momo_auth::approve_hosted_oauth_request_in_tx(
            &mut tx,
            ours.workspace,
            foreign,
            ours.owner,
            &signed_claims(&["agent:port:connect"]),
            &["agent:port:connect".to_string()],
            &[],
        )
        .await
        .expect("approve runs");
        assert_eq!(
            approved.map(|_| ()),
            Err(momo_auth::HostedOauthRefusal::NotFound)
        );
        tx.rollback().await.expect("rollback");
    }

    // Positive control: their own admin sees it.
    let (status, candidates) = preview_candidates(
        &client,
        &base,
        theirs.workspace,
        &theirs.owner_jwt,
        &envelope,
    )
    .await;
    assert_eq!(status, 200);
    assert!(candidates.contains(&foreign), "{candidates:?}");
}

// ---------------------------------------------------------------------------
// 10. tenancy
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn authorization_requests_are_invisible_across_the_tenant_boundary() {
    ensure_schema_and_roles();
    let super_pool = superuser_pool().await;
    let fixture = seed(&super_pool).await;
    let client = client();
    let base = start_server(momo_app_pool().await, true).await;
    complete_flow(&client, &base, &fixture, &["agent:port:connect"]).await;

    let app_pool = momo_app_pool().await;
    let mine: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM hosted_oauth_authorization_request WHERE workspace_id = $1",
    )
    .bind(fixture.workspace)
    .fetch_one(&mut *set_tenant(&app_pool, fixture.workspace).await)
    .await
    .expect("read own authorization requests");
    assert_eq!(mine, 1);

    let theirs: i64 = sqlx::query_scalar("SELECT count(*) FROM hosted_oauth_authorization_request")
        .fetch_one(&mut *set_tenant(&app_pool, Uuid::new_v4()).await)
        .await
        .expect("read a foreign tenant");
    assert_eq!(theirs, 0, "FORCE RLS hides another workspace's requests");
}

async fn set_tenant(pool: &PgPool, workspace: Uuid) -> sqlx::pool::PoolConnection<sqlx::Postgres> {
    let mut conn = pool.acquire().await.expect("acquire a momo_app connection");
    sqlx::query("SELECT set_config('app.workspace_id', $1::text, false)")
        .bind(workspace)
        .execute(&mut *conn)
        .await
        .expect("bind the tenant GUC");
    conn
}

// ---------------------------------------------------------------------------
// ADR-0162 증보 2 B6 / security review H1 (#2918) — the OAuth arm of
// "DMs ride only on the owner's consent".
// ---------------------------------------------------------------------------

async fn seed_dm_b6(pool: &PgPool, workspace: Uuid, members: &[Uuid]) -> Uuid {
    let dm = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, dm_key, created_by) \
         VALUES ($1, $2, 'dm', NULL, NULL, $3, $4)",
    )
    .bind(dm)
    .bind(workspace)
    .bind(dm.to_string())
    .bind(members[0])
    .execute(pool)
    .await
    .expect("seed dm");
    for member in members {
        sqlx::query("INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)")
            .bind(workspace)
            .bind(dm)
            .bind(member)
            .execute(pool)
            .await
            .expect("seed dm membership");
    }
    dm
}

/// Consent by `jwt` with the owner's member DM already opened; returns
/// (stored DM approvals after consent, rooms the connection covers, owner DM, member DM).
async fn consent_with_open_dm(
    pool: &PgPool,
    client: &reqwest::Client,
    base: &str,
    fixture: &Fixture,
    consenter: impl FnOnce() -> String,
) -> (Vec<Uuid>, Vec<Uuid>, Uuid, Uuid) {
    let (member, _) = seed_human(pool, fixture.workspace, "member", "Minji").await;
    let owner_dm = seed_dm_b6(
        pool,
        fixture.workspace,
        &[fixture.owner, fixture.oauth_agent],
    )
    .await;
    let member_dm = seed_dm_b6(pool, fixture.workspace, &[member, fixture.oauth_agent]).await;
    // The owner opened the member's DM while the connection was pending.
    sqlx::query(
        "UPDATE hosted_agent_connection SET approved_dm_channel_ids=ARRAY[$2]::uuid[] WHERE id=$1",
    )
    .bind(fixture.oauth_connection)
    .bind(member_dm)
    .execute(pool)
    .await
    .unwrap();
    let (_, location) = authorize(client, base, &[]).await;
    let envelope = request_envelope(&location);
    let jwt = consenter();
    let (status, decision) = decide(
        client,
        base,
        fixture,
        &jwt,
        "approve",
        json!({
            "request": envelope,
            "connectionId": fixture.oauth_connection,
            "approvedScopes": ["agent:port:connect", "messages:read"],
            "approvedChannelIds": [fixture.channel],
        }),
    )
    .await;
    assert_eq!(status, 200, "{decision}");
    let stored: Vec<Uuid> = sqlx::query_scalar(
        "SELECT approved_dm_channel_ids FROM hosted_agent_connection WHERE id=$1",
    )
    .bind(fixture.oauth_connection)
    .fetch_one(pool)
    .await
    .unwrap();
    let covered: Vec<Uuid> = sqlx::query_scalar("SELECT hosted_connection_channel_ids($1, $2)")
        .bind(fixture.workspace)
        .bind(fixture.oauth_connection)
        .fetch_one(pool)
        .await
        .unwrap();
    (stored, covered, owner_dm, member_dm)
}

#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn a_non_owner_consent_carries_no_dm_and_clears_the_owners_dm_approvals() {
    ensure_schema_and_roles();
    let pool = superuser_pool().await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = client();

    // An admin who is not the agent's owner consents.
    let fixture = seed(&pool).await;
    let (_, admin_jwt) = seed_human(&pool, fixture.workspace, "admin", "Admin").await;
    let (stored, covered, owner_dm, member_dm) =
        consent_with_open_dm(&pool, &client, &base, &fixture, || admin_jwt).await;
    assert!(stored.is_empty(), "cleared in the consent tx: {stored:?}");
    assert!(
        covered.contains(&fixture.channel),
        "channel approval unchanged: {covered:?}"
    );
    assert!(
        !covered.contains(&owner_dm) && !covered.contains(&member_dm),
        "no DM on a non-owner's consent: {covered:?}"
    );

    // Control: the owner's own consent keeps the approval and carries both DMs.
    let fixture = seed(&pool).await;
    let owner_jwt = fixture.owner_jwt.clone();
    let (stored, covered, owner_dm, member_dm) =
        consent_with_open_dm(&pool, &client, &base, &fixture, || owner_jwt).await;
    assert_eq!(stored, vec![member_dm]);
    assert!(
        covered.contains(&owner_dm) && covered.contains(&member_dm),
        "{covered:?}"
    );
}
