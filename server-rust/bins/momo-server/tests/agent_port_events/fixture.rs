#![allow(dead_code)]
//! Shared fixture of the #6767 · #8092 HTTP suites (`agent_port_events_conformance_pg` with the
//! install switch on, `agent_port_events_install_off_pg` with it off, and momo-webhook-sender's
//! `agent_events_hosts_e2e_pg`): an active hosted connection — the OAuth arm or the static arm —
//! seeded row by row, the real router, and a JSON-RPC caller that speaks either era.

#[path = "signing.rs"]
mod signing;
pub use signing::SECRET;

use std::net::SocketAddr;

use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::{
    AgentPortConfig, AgentPortOauthConfig, RegisteredOauthClient, WebhookSettings,
};
use momo_server::{build_app, AppState};
use serde_json::{json, Value};
use uuid::Uuid;

pub const MODERN_VERSION: &str = "2026-07-28";
pub const LEGACY_VERSION: &str = "2025-11-25";
pub const PATH: &str = "/v1/mcp/agent-port";
pub const RECEIVER_HOST: &str = "receiver.example.com";
pub const CALLBACK: &str = "https://receiver.example.com/oort/events";
pub const EVENT_NAME: &str = "oort.work_waiting";
pub const ISSUER: &str = "https://oort.events-conformance.test";
const CONSENT_URL: &str = "https://app.oort.events-conformance.test/oauth/consent";
pub const CLIENT_ID: &str = "events-conformance-client";
pub const REDIRECT_URI: &str = "https://client.events-conformance.test/callback";
/// What its vendor publishes for every app of a person's account there: the client and where it takes the code.
pub const CHATGPT: (&str, &str) = (
    "https://chatgpt.com/oauth/client.json",
    "https://chatgpt.com/connector_platform_oauth_redirect",
);
/// RFC 7636 appendix B: the pair a host proves the code exchange with.
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const JWT_SECRET: &str = "agent-port-events-conformance-jwt";
pub const OUTBOUND_MASTER_KEY: &str = "agent-port-events-conformance-outbound-key";
const INGRESS_MASTER_KEY: &str = "agent-port-events-conformance-ingress-key";

pub const SCOPES: [&str; 6] = [
    "agent:port:connect",
    "agent:inbox:read",
    "messages:read",
    "messages:write",
    "agent:jobs:read",
    "agent:runs:callback",
];

/// How a caller speaks: the version in every request (`_meta` and headers), or `initialize` first
/// and then the version header alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Era {
    Modern,
    Legacy,
}

pub const ERAS: [Era; 2] = [Era::Modern, Era::Legacy];

#[derive(Debug, Clone)]
pub struct Hosted {
    pub workspace: Uuid,
    pub human: Uuid,
    pub connection: Uuid,
    pub bearer: String,
    /// The owner's session JWT (a human workspace admin).
    pub human_jwt: String,
    /// The approved channel the owner and the agent sit in, and the agent's handle in it.
    pub channel: Uuid,
    pub handle: String,
}

/// The secret of the server of [`start_server`].
pub fn jwt_secret() -> &'static str {
    JWT_SECRET
}

pub async fn start_server(app_pool: PgPool) -> String {
    start_server_with(app_pool, |state| state).await
}

pub async fn start_server_with(
    app_pool: PgPool,
    tune: impl FnOnce(AppState) -> AppState,
) -> String {
    let state = AppState::new(
        app_pool,
        JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_agent_port(AgentPortConfig {
        external_origin: None,
        window_seconds: 60,
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: false,
        oauth: AgentPortOauthConfig::for_tests(
            ISSUER,
            CONSENT_URL,
            [(CLIENT_ID, REDIRECT_URI), CHATGPT]
                .map(|(client_id, redirect_uri)| RegisteredOauthClient {
                    client_id: client_id.to_string(),
                    redirect_uris: vec![redirect_uri.to_string()],
                })
                .to_vec(),
        ),
    })
    .with_webhook(WebhookSettings {
        ingress_master_key: INGRESS_MASTER_KEY.to_string(),
        outbound_master_key: OUTBOUND_MASTER_KEY.to_string(),
        allow_development_http: false,
        // The doorbell routes are opened so the one-receiver rule (EV9) can be measured from the
        // doorbell side; nothing here registers a doorbell otherwise.
        doorbell_enabled: true,
        per_installation_limit: 60,
    })
    // Whether anybody rings is not asked here.
    .with_doorbell_first_ring_wait(std::time::Duration::ZERO);
    let app = build_app(tune(state));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind momo-server");
    let address: SocketAddr = listener.local_addr().expect("server address");
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    format!("http://{address}")
}

async fn exec(
    pool: &PgPool,
    query: sqlx::query::Query<'_, sqlx::Postgres, sqlx::postgres::PgArguments>,
    label: &str,
) {
    query
        .execute(pool)
        .await
        .unwrap_or_else(|e| panic!("{label}: {e}"));
}

/// An active hosted connection. `oauth` = the OAuth arm (an access credential the Agent Port
/// accepts while the authorization server is on); otherwise the static-bearer arm.
pub async fn seed(su: &PgPool, oauth: bool) -> Hosted {
    let workspace = Uuid::new_v4();
    exec(
        su,
        sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1,$2,$2)")
            .bind(workspace)
            .bind(format!("ape-{}", workspace.simple())),
        "workspace",
    )
    .await;
    seed_in(su, workspace, oauth).await
}

/// One more connection, with an agent, an owner and a channel of its own, in a workspace that exists.
pub async fn seed_in(su: &PgPool, workspace: Uuid, oauth: bool) -> Hosted {
    let human = Uuid::new_v4();
    let agent = Uuid::new_v4();
    let channel = Uuid::new_v4();
    let connection = Uuid::new_v4();
    let handle = format!("a-{}", agent.simple());
    exec(
        su,
        sqlx::query(
            "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
             VALUES($1,$2,'human','Owner',$3)",
        )
        .bind(human)
        .bind(workspace)
        .bind(format!("o-{}", human.simple())),
        "human",
    )
    .await;
    exec(
        su,
        sqlx::query(
            "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'owner')",
        )
        .bind(workspace)
        .bind(human),
        "owner membership",
    )
    .await;
    exec(
        su,
        sqlx::query(
            "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
             VALUES($1,$2,'agent','hosted',$3)",
        )
        .bind(agent)
        .bind(workspace)
        .bind(&handle),
        "agent member",
    )
    .await;
    exec(
        su,
        sqlx::query(
            "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config) \
             VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                    '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
        )
        .bind(agent)
        .bind(workspace)
        .bind(human),
        "agent row",
    )
    .await;
    exec(
        su,
        sqlx::query(
            "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
        )
        .bind(workspace)
        .bind(agent),
        "agent membership",
    )
    .await;
    exec(
        su,
        sqlx::query(
            "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
             VALUES($1,$2,$3,false)",
        )
        .bind(agent)
        .bind(workspace)
        .bind(human),
        "profile",
    )
    .await;
    exec(
        su,
        sqlx::query("INSERT INTO channel(id, workspace_id, kind, name) VALUES($1,$2,'public',$3)")
            .bind(channel)
            .bind(workspace)
            .bind(format!("ape-{}", channel.simple())),
        "channel",
    )
    .await;
    exec(
        su,
        sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
            .bind(channel)
            .bind(workspace),
        "channel seq",
    )
    .await;
    for member in [human, agent] {
        exec(
            su,
            sqlx::query(
                "INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)",
            )
            .bind(workspace)
            .bind(channel)
            .bind(member),
            "channel membership",
        )
        .await;
    }
    let scopes: Vec<String> = SCOPES.iter().map(|s| (*s).to_string()).collect();
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let (bearer, access_token) = if oauth {
        exec(
            su,
            sqlx::query(
                "INSERT INTO hosted_agent_connection(id,workspace_id,agent_member_id,status,auth_mode,created_by) \
                 VALUES($1,$2,$3,'pairing_pending','oauth',$4)",
            )
            .bind(connection)
            .bind(workspace)
            .bind(agent)
            .bind(human),
            "oauth connection",
        )
        .await;
        exec(
            su,
            sqlx::query(
                "UPDATE hosted_agent_connection \
                    SET status='detected', detected_at=now(), detected_by=agent_member_id, \
                        confirmed_by=$3, confirmed_at=now(), approved_channel_ids=$4, approved_scopes=$5 \
                  WHERE workspace_id=$1 AND id=$2",
            )
            .bind(workspace)
            .bind(connection)
            .bind(human)
            .bind(vec![channel])
            .bind(&scopes),
            "detected",
        )
        .await;
        let request: Uuid = sqlx::query_scalar(
            "INSERT INTO hosted_oauth_authorization_request \
               (workspace_id, hosted_connection_id, agent_member_id, request_nonce, client_id, \
                redirect_uri, resource, requested_scopes, approved_scopes, code_challenge, \
                code_challenge_method, status, decided_by, code_hash, code_expires_at) \
             VALUES ($1,$2,$3,$4,$5,$11,$6,$7,$7,$8,'S256','approved',$9, \
                     digest($10::text,'sha256'), now() + interval '60 seconds') RETURNING id",
        )
        .bind(workspace)
        .bind(connection)
        .bind(agent)
        .bind(Uuid::new_v4())
        .bind(CLIENT_ID)
        .bind(format!("{ISSUER}{PATH}"))
        .bind(&scopes)
        .bind("c".repeat(43))
        .bind(human)
        .bind(format!("momo_oauth_code_v1.{workspace}.{secret}"))
        .bind(REDIRECT_URI)
        .fetch_one(su)
        .await
        .expect("authorization request");
        let bearer = format!("momo_oauth_at_v1.{workspace}.{secret}");
        let mut access = None;
        for (class, raw, ttl) in [
            ("hosted_oauth_access", bearer.clone(), "1 hour"),
            (
                "hosted_oauth_refresh",
                format!("momo_oauth_rt_v1.{workspace}.{secret}"),
                "30 days",
            ),
        ] {
            let id: Uuid = sqlx::query_scalar(&format!(
                "INSERT INTO token (workspace_id, actor_member_id, kind, token_hash, scopes, label, \
                                    credential_class, hosted_connection_id, audience, expires_at, \
                                    oauth_client_id, oauth_request_id) \
                 VALUES ($1,$2,'agent_bearer',digest($3::text,'sha256'),$4,'ape conformance', \
                         '{class}',$5,$6,now() + interval '{ttl}',$7,$8) RETURNING id"
            ))
            .bind(workspace)
            .bind(agent)
            .bind(&raw)
            .bind(&scopes)
            .bind(connection)
            .bind(PATH)
            .bind(CLIENT_ID)
            .bind(request)
            .fetch_one(su)
            .await
            .unwrap_or_else(|e| panic!("{class}: {e}"));
            if class == "hosted_oauth_access" {
                access = Some(id);
            }
        }
        (bearer, access.expect("access token"))
    } else {
        exec(
            su,
            sqlx::query(
                "INSERT INTO hosted_agent_connection( \
                   id,workspace_id,agent_member_id,status,pairing_consumed_at,detected_at,detected_by, \
                   confirmed_by,confirmed_at,approved_channel_ids,approved_scopes,created_by) \
                 VALUES($1,$2,$3,'detected',now(),now(),$4,$4,now(),$5,$6,$4)",
            )
            .bind(connection)
            .bind(workspace)
            .bind(agent)
            .bind(human)
            .bind(vec![channel])
            .bind(&scopes),
            "static connection",
        )
        .await;
        let bearer = format!("momo_agent_v1.{workspace}.{secret}");
        let token: Uuid = sqlx::query_scalar(
            "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                               credential_class, hosted_connection_id, audience, created_by) \
             VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'),$4,'ape static', \
                    'hosted_active',$5,$6,$7) RETURNING id",
        )
        .bind(workspace)
        .bind(agent)
        .bind(&bearer)
        .bind(&scopes)
        .bind(connection)
        .bind(PATH)
        .bind(human)
        .fetch_one(su)
        .await
        .expect("static token");
        (bearer, token)
    };
    exec(
        su,
        sqlx::query(
            "UPDATE hosted_agent_connection \
                SET status='active', active_token_id=$3, proved_at=now(), proved_by=agent_member_id \
              WHERE workspace_id=$1 AND id=$2",
        )
        .bind(workspace)
        .bind(connection)
        .bind(access_token),
        "active",
    )
    .await;
    let human_jwt = momo_auth::sign_access(human, workspace, &[], JWT_SECRET)
        .expect("jwt")
        .token;
    exec(
        su,
        sqlx::query(
            "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
             VALUES($1,'session',$2,digest($3::text,'sha256'),ARRAY[]::text[],'ape-admin')",
        )
        .bind(workspace)
        .bind(human)
        .bind(&human_jwt),
        "session token",
    )
    .await;
    Hosted {
        workspace,
        human,
        connection,
        bearer,
        human_jwt,
        channel,
        handle,
    }
}

/// The refresh token `seed` minted beside an OAuth connection's access token (the same secret under
/// the other envelope).
pub fn refresh_token_of(hosted: &Hosted) -> String {
    let secret = hosted
        .bearer
        .strip_prefix("momo_oauth_at_v1.")
        .expect("an OAuth access token");
    format!("momo_oauth_rt_v1.{secret}")
}

/// The authorization code behind an OAuth connection's tokens, already exchanged (the same secret
/// under the code's envelope).
pub async fn spent_code_of(su: &PgPool, hosted: &Hosted) -> String {
    exec(
        su,
        sqlx::query(
            "UPDATE hosted_oauth_authorization_request r \
                SET status = 'consumed', code_consumed_at = now(), \
                    access_token_id = (SELECT t.id FROM token t \
                       WHERE t.workspace_id = r.workspace_id AND t.oauth_request_id = r.id \
                         AND t.credential_class = 'hosted_oauth_access'), \
                    refresh_token_id = (SELECT t.id FROM token t \
                       WHERE t.workspace_id = r.workspace_id AND t.oauth_request_id = r.id \
                         AND t.credential_class = 'hosted_oauth_refresh') \
              WHERE r.workspace_id = $1 AND r.hosted_connection_id = $2",
        )
        .bind(hosted.workspace)
        .bind(hosted.connection),
        "the code was exchanged",
    )
    .await;
    let secret = hosted
        .bearer
        .strip_prefix("momo_oauth_at_v1.")
        .expect("an OAuth access token");
    format!("momo_oauth_code_v1.{secret}")
}

/// The workspace switch, written directly (the REST path is measured by the sender suite's
/// `set_workspace_switch_in_tx` calls).
pub async fn workspace_switch(su: &PgPool, hosted: &Hosted, enabled: bool) {
    exec(
        su,
        sqlx::query(
            "INSERT INTO agent_port_event_switch (workspace_id, enabled, updated_by) VALUES ($1,$2,$3) \
             ON CONFLICT (workspace_id) DO UPDATE SET enabled = EXCLUDED.enabled",
        )
        .bind(hosted.workspace)
        .bind(enabled)
        .bind(hosted.human),
        "workspace switch",
    )
    .await;
}

/// The switch as the workspace keeps it: on or off, who set it, when. `None`: nobody ever did.
pub async fn switch_row(su: &PgPool, workspace: Uuid) -> Option<(bool, Uuid, String)> {
    sqlx::query_as(
        "SELECT enabled, updated_by, updated_at::text FROM agent_port_event_switch \
          WHERE workspace_id = $1",
    )
    .bind(workspace)
    .fetch_optional(su)
    .await
    .expect("switch row")
}

/// An admin sets the switch, over HTTP.
pub async fn put_switch(base: &str, workspace: Uuid, jwt: &str, enabled: bool) {
    let set = reqwest::Client::new()
        .put(format!(
            "{base}/v1/workspaces/{workspace}/agent-port-events"
        ))
        .bearer_auth(jwt)
        .json(&json!({"enabled": enabled}))
        .send()
        .await
        .expect("the switch");
    assert_eq!(set.status().as_u16(), 200);
}

/// The audit lines that say the switch moved: whose act, and the detail.
pub async fn switch_lines(su: &PgPool, workspace: Uuid) -> Vec<(Option<Uuid>, Value)> {
    sqlx::query_as(
        "SELECT actor_member_id, detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent_port.events.switch_changed' ORDER BY created_at",
    )
    .bind(workspace)
    .fetch_all(su)
    .await
    .expect("switch lines")
}

/// Another person in the workspace of `hosted`, with a session.
pub async fn person(su: &PgPool, hosted: &Hosted, role: &str) -> (Uuid, String) {
    let id = Uuid::new_v4();
    exec(
        su,
        sqlx::query(
            "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
             VALUES($1,$2,'human','Person',$3)",
        )
        .bind(id)
        .bind(hosted.workspace)
        .bind(format!("p-{}", id.simple())),
        "person",
    )
    .await;
    exec(
        su,
        sqlx::query(
            "INSERT INTO workspace_membership(workspace_id, member_id, role) \
             VALUES($1,$2,$3::membership_role)",
        )
        .bind(hosted.workspace)
        .bind(id)
        .bind(role),
        "person membership",
    )
    .await;
    let jwt = momo_auth::sign_access(id, hosted.workspace, &[], JWT_SECRET)
        .expect("jwt")
        .token;
    exec(
        su,
        sqlx::query(
            "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
             VALUES($1,'session',$2,digest($3::text,'sha256'),ARRAY[]::text[],'ape-person')",
        )
        .bind(hosted.workspace)
        .bind(id)
        .bind(&jwt),
        "person session",
    )
    .await;
    (id, jwt)
}

/// A connection the admin of `hosted` made for a host that signs in, and nobody has approved yet.
pub async fn waiting_connection(base: &str, hosted: &Hosted) -> Uuid {
    let response = reqwest::Client::new()
        .post(format!(
            "{base}/v1/workspaces/{}/hosted-agent-connections",
            hosted.workspace
        ))
        .bearer_auth(&hosted.human_jwt)
        .json(&json!({
            "displayName": "Newcomer",
            "handle": format!("n{}", &Uuid::new_v4().simple().to_string()[..12]),
            "authMode": "oauth",
        }))
        .send()
        .await
        .expect("create");
    assert_eq!(response.status().as_u16(), 201);
    let made: Value = response.json().await.expect("create body");
    made["connection"]["id"]
        .as_str()
        .and_then(|id| Uuid::parse_str(id).ok())
        .expect("the connection id")
}

/// `name` in the query of an address a browser is sent to.
fn carried(address: &str, name: &str) -> String {
    let address = reqwest::Url::parse(address).expect("an absolute address");
    let found = address.query_pairs().find(|(key, _)| key == name);
    found
        .unwrap_or_else(|| panic!("no {name} in {address}"))
        .1
        .into_owned()
}

/// The host opens the person's browser: the signed request the consent screen gets.
pub async fn sign_in_request(base: &str) -> String {
    sign_in_request_from(base, (CLIENT_ID, REDIRECT_URI)).await
}

/// As [`sign_in_request`], for the host with this client id and address.
pub async fn sign_in_request_from(base: &str, (client_id, redirect_uri): (&str, &str)) -> String {
    let browser = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("a browser that stops at the redirect");
    let response = browser
        .get(format!("{base}/v1/oauth/authorize"))
        .query(&[
            ("response_type", "code"),
            ("client_id", client_id),
            ("redirect_uri", redirect_uri),
            ("scope", SCOPES.join(" ").as_str()),
            ("code_challenge", CHALLENGE),
            ("code_challenge_method", "S256"),
            ("resource", format!("{ISSUER}{PATH}").as_str()),
        ])
        .send()
        .await
        .expect("authorize");
    assert_eq!(response.status().as_u16(), 302);
    let to = response.headers()["location"].to_str().expect("location");
    carried(to, "request")
}

/// What the consent screen reads before the person decides.
pub async fn consent_preview(
    base: &str,
    workspace: Uuid,
    jwt: &str,
    request: &str,
) -> (u16, Value) {
    let response = reqwest::Client::new()
        .get(format!(
            "{base}/v1/workspaces/{workspace}/oauth/authorization-requests/preview"
        ))
        .query(&[("request", request)])
        .bearer_auth(jwt)
        .send()
        .await
        .expect("preview");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

/// `verb` is `approve` or `deny`. An approval gives `scopes` and no channel.
pub async fn consent_decision(
    base: &str,
    workspace: Uuid,
    jwt: &str,
    verb: &str,
    request: &str,
    connection: Uuid,
    scopes: &[&str],
) -> (u16, Value) {
    let response = reqwest::Client::new()
        .post(format!(
            "{base}/v1/workspaces/{workspace}/oauth/authorization-requests/{verb}"
        ))
        .bearer_auth(jwt)
        .json(&json!({
            "request": request,
            "connectionId": connection,
            "approvedScopes": scopes,
            "approvedChannelIds": [],
        }))
        .send()
        .await
        .expect("decision");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

/// The host takes the code of an approval and exchanges it: its access token.
pub async fn exchange(base: &str, decision: &Value) -> String {
    let code = carried(decision["redirectTo"].as_str().expect("redirectTo"), "code");
    let resource = format!("{ISSUER}{PATH}");
    let response = reqwest::Client::new()
        .post(format!("{base}/v1/oauth/token"))
        .form(&[
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT_ID),
            ("code", code.as_str()),
            ("code_verifier", VERIFIER),
            ("redirect_uri", REDIRECT_URI),
            ("resource", resource.as_str()),
        ])
        .send()
        .await
        .expect("token endpoint");
    assert_eq!(response.status().as_u16(), 200);
    let issued: Value = response.json().await.expect("issued");
    issued["access_token"]
        .as_str()
        .expect("access token")
        .to_string()
}

/// One JSON-RPC POST as `era` sends it: the raw status and bytes. Modern puts the version in the
/// header and in `_meta` and mirrors the method; legacy sends the version header alone, and not yet
/// on `initialize`. `name` is the `Mcp-Name` header, on either.
pub async fn rpc_in(
    base: &str,
    bearer: &str,
    era: Era,
    (method, name): (&str, Option<&str>),
    id: Value,
    mut params: Value,
) -> (u16, Vec<u8>) {
    let mut request = reqwest::Client::new()
        .post(format!("{base}{PATH}"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .bearer_auth(bearer);
    match era {
        Era::Modern => {
            params["_meta"] = json!({
                "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {}
            });
            request = request
                .header("mcp-protocol-version", MODERN_VERSION)
                .header("mcp-method", method);
        }
        Era::Legacy if method == "initialize" => {}
        Era::Legacy => request = request.header("mcp-protocol-version", LEGACY_VERSION),
    }
    if let Some(name) = name {
        request = request.header("mcp-name", name);
    }
    let response = request
        .json(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
        .send()
        .await
        .unwrap_or_else(|e| panic!("{method}: {e}"));
    let status = response.status().as_u16();
    (status, response.bytes().await.expect("body").to_vec())
}

/// One modern JSON-RPC POST without an `Mcp-Name`.
pub async fn rpc(
    base: &str,
    bearer: &str,
    method: &str,
    id: Value,
    extra: Value,
) -> (u16, Vec<u8>) {
    rpc_in(base, bearer, Era::Modern, (method, None), id, extra).await
}

/// The `result` of the era's first answer: `server/discover`, or `initialize`.
pub async fn first_answer(base: &str, bearer: &str, era: Era) -> Value {
    let (method, params) = match era {
        Era::Modern => ("server/discover", json!({})),
        Era::Legacy => (
            "initialize",
            json!({"protocolVersion": LEGACY_VERSION, "capabilities": {},
                   "clientInfo": {"name": "events-conformance", "version": "1"}}),
        ),
    };
    let (status, answer) = rpc_in(base, bearer, era, (method, None), json!(1), params).await;
    assert_eq!(status, 200, "{method}");
    let answer: Value = serde_json::from_slice(&answer).expect("first answer JSON");
    answer["result"].clone()
}

pub fn subscribe_params(url: &str) -> Value {
    json!({
        "name": EVENT_NAME,
        "arguments": {},
        "delivery": {"mode": "webhook", "url": url, "secret": SECRET.as_str()}
    })
}

pub fn unsubscribe_params(url: &str) -> Value {
    json!({"name": EVENT_NAME, "arguments": {}, "delivery": {"mode": "webhook", "url": url}})
}

/// EV-T6 · EV-T14: on both eras every event method, with and without an `Mcp-Name`, and the era's
/// first answer behave as if the methods did not exist: the very bytes `zzz/unknown` gets for the
/// same id and params, no capability, and no event row written.
pub async fn assert_the_door_is_closed(su: &PgPool, base: &str, hosted: &Hosted, why: &str) {
    for era in ERAS {
        for (method, extra) in [
            ("events/list", json!({})),
            ("events/subscribe", subscribe_params(CALLBACK)),
            ("events/unsubscribe", unsubscribe_params(CALLBACK)),
            (
                "events/subscribe",
                json!({"name": "other", "arguments": {"channel": "x"}}),
            ),
        ] {
            for name in [None, Some(EVENT_NAME)] {
                let ask = |method| {
                    rpc_in(
                        base,
                        &hosted.bearer,
                        era,
                        (method, name),
                        json!(41),
                        extra.clone(),
                    )
                };
                let (got, unknown) = (ask(method).await, ask("zzz/unknown").await);
                assert_eq!(
                    (got.0, String::from_utf8_lossy(&got.1)),
                    (unknown.0, String::from_utf8_lossy(&unknown.1)),
                    "{why}: {era:?} {method} {name:?} must be byte-identical to an unknown method"
                );
            }
        }
        // Exactly the tools entry: neither `events` nor the extension.
        let first = first_answer(base, &hosted.bearer, era).await;
        assert_eq!(
            first["capabilities"],
            json!({"tools": {"listChanged": false}}),
            "{why}: {era:?} first answer"
        );
    }
    for table in [
        "agent_port_event_subscription",
        "agent_port_event_verification",
        "agent_port_event_attempt",
    ] {
        let rows: i64 = sqlx::query_scalar(&format!(
            "SELECT count(*)::bigint FROM {table} WHERE connection_id = $1"
        ))
        .bind(hosted.connection)
        .fetch_one(su)
        .await
        .expect("count");
        assert_eq!(rows, 0, "{why}: {table}");
    }
}
