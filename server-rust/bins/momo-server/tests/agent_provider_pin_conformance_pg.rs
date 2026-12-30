//! #3873 — 에이전트별 AI 연결 고정 (ADR-0147 증보 2026-10-16), through the real route
//! and the real RLS role.
//!
//! * both verbs are instance-operator only (a workspace admin who is not on the
//!   `PLATFORM_ADMIN_EMAILS` list gets 403 and nothing is written);
//! * an operator can pin an agent to the env link or to a stored team link, the
//!   response says whether the pin still resolves, and `default` clears it;
//! * the body is closed (no URL, key or path rides along);
//! * an `owner_only` agent cannot be pinned (route 409, trigger again);
//! * the table itself refuses writes outside the operator transaction, and a
//!   tenant transaction cannot read, change or delete another tenant's pin.
//!
//! `#[ignore]`: needs a real Postgres, same harness as `provider_probe_conformance_pg.rs`.

mod common;

use common::{login, serve_state, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::{with_provider_link_admin_tx, with_tenant_tx, PgPool};
use momo_server::config::SettingsConfig;
use momo_server::AppState;
use momo_settings::{
    delete_agent_pin, read_agent_pin, upsert_agent_pin, PinKind, ProviderConfig, ProviderMode,
};
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_PROVIDER_MASTER_KEY: &str = "agent-pin-conformance-provider-master-key";
const TEAM_KEY: &str = "sk-pin-team-key-3873-0001";
const ENV_URL: &str = "http://hermes.railway.internal:8642/v1";
const ENV_KEY: &str = "hermes-env-key-3873-0002";

/// Boot the router with the settings surface CONFIGURED and the operator's env
/// link (`HERMES_BASE_URL` + key) present, the co-hosted Hermes shape.
async fn start_server(pool: PgPool, operator_email: &str, env_url: &str) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_settings(SettingsConfig {
        env_provider: ProviderConfig {
            mode: ProviderMode::ExternalHermes,
            base_url: env_url.to_string(),
            bearer: ENV_KEY.to_string(),
            allow_local_loopback: true,
        },
        platform_admin_emails: vec![operator_email.to_ascii_lowercase()],
        environment: "local".to_string(),
    });
    serve_state(common::with_real_worker_sealer(state, Some(TEST_PROVIDER_MASTER_KEY)).await).await
}

struct Fixture {
    workspace: Uuid,
    owner: Uuid,
    email: String,
}

async fn seed_human(su: &PgPool, workspace: Uuid, role: &str, hint: &str) -> (Uuid, String) {
    let member = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $3)",
    )
    .bind(member)
    .bind(workspace)
    .bind(member.to_string())
    .execute(su)
    .await
    .expect("seed member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    let email = format!("{member}@{hint}.test");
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
    .expect("seed human");
    (member, email)
}

/// One workspace with one verified-email owner.
async fn seed(su: &PgPool, slug_hint: &str) -> Fixture {
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(format!("{slug_hint}-{workspace}"))
        .execute(su)
        .await
        .expect("seed workspace");
    let (owner, email) = seed_human(su, workspace, "owner", slug_hint).await;
    Fixture {
        workspace,
        owner,
        email,
    }
}

/// An agent member + its `agent` row. `owner_only` builds the subscription shape.
async fn seed_agent(su: &PgPool, f: &Fixture, model_source: &str, owner_only: bool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, 'agent'::member_kind, 'active', 'hermes', $3)",
    )
    .bind(id)
    .bind(f.workspace)
    .bind(id.to_string())
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
    )
    .bind(f.workspace)
    .bind(id)
    .execute(su)
    .await
    .expect("agent workspace_membership");
    if owner_only {
        sqlx::query(
            "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                                invocation_scope, subscription_harness, model_source) \
             VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', $3, \
                     'owner_only', 'claude_code', $4)",
        )
        .bind(id)
        .bind(f.workspace)
        .bind(f.owner)
        .bind(model_source)
        .execute(su)
        .await
        .expect("owner_only agent");
    } else {
        sqlx::query(
            "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, model_source) \
             VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', $3, $4)",
        )
        .bind(id)
        .bind(f.workspace)
        .bind(f.owner)
        .bind(model_source)
        .execute(su)
        .await
        .expect("agent");
    }
    id
}

async fn reset_instance(su: &PgPool) {
    for table in [
        "agent_provider_pin",
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("empty instance table");
    }
}

async fn pin_count(su: &PgPool, agent: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM agent_provider_pin WHERE agent_member_id = $1")
        .bind(agent)
        .fetch_one(su)
        .await
        .unwrap()
}

struct Api<'a> {
    http: &'a reqwest::Client,
    base: &'a str,
    workspace: Uuid,
}

impl Api<'_> {
    fn url(&self, agent: Uuid) -> String {
        format!(
            "{}/v1/workspaces/{}/agents/{agent}/provider-pin",
            self.base, self.workspace
        )
    }

    async fn get(&self, token: &str, agent: Uuid) -> (u16, Value) {
        let response = self
            .http
            .get(self.url(agent))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }

    async fn put(&self, token: &str, agent: Uuid, body: Value) -> (u16, Value) {
        let response = self
            .http
            .put(self.url(agent))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        (status, response.json().await.unwrap_or(Value::Null))
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_pin_route_is_instance_operator_only_on_both_verbs() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    reset_instance(&su).await;
    let f = seed(&su, "pin-op").await;
    let agent = seed_agent(&su, &f, "agent", false).await;
    // A workspace ADMIN who is not on the PLATFORM_ADMIN_EMAILS list: they could
    // edit the agent's profile, but they do not own the instance's credentials.
    let (_, admin_email) = seed_human(&su, f.workspace, "admin", "pin-admin").await;
    // An operator of some other workspace.
    let stranger = seed(&su, "pin-stranger").await;
    let base = start_server(app_pool, &f.email, ENV_URL).await;
    let http = reqwest::Client::new();
    let api = Api {
        http: &http,
        base: &base,
        workspace: f.workspace,
    };
    let op = login(&http, &base, f.workspace, &f.email).await;
    let admin = login(&http, &base, f.workspace, &admin_email).await;
    let other = login(&http, &base, stranger.workspace, &stranger.email).await;

    // Not an operator: 403 both verbs, nothing written.
    assert_eq!(api.get(&admin, agent).await.0, 403);
    assert_eq!(
        api.put(&admin, agent, json!({"kind": "operator_env"}))
            .await
            .0,
        403
    );
    assert_eq!(api.get(&other, agent).await.0, 403);
    assert_eq!(
        api.put(&other, agent, json!({"kind": "operator_env"}))
            .await
            .0,
        403
    );
    assert_eq!(pin_count(&su, agent).await, 0, "a refused write left a row");

    // The operator may. (Positive control: the gate is not just always closed.)
    let (status, body) = api.put(&op, agent, json!({"kind": "operator_env"})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(pin_count(&su, agent).await, 1);
    // A non-operator can neither read nor clear it.
    assert_eq!(api.get(&admin, agent).await.0, 403);
    assert_eq!(
        api.put(&admin, agent, json!({"kind": "default"})).await.0,
        403
    );
    assert_eq!(
        pin_count(&su, agent).await,
        1,
        "a refused clear removed the row"
    );
    reset_instance(&su).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_operator_pins_env_or_a_team_link_and_clears_it() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    reset_instance(&su).await;
    let f = seed(&su, "pin-flow").await;
    let own_model = seed_agent(&su, &f, "agent", false).await;
    let follows_default = seed_agent(&su, &f, "instance_default", false).await;
    let base = start_server(app_pool, &f.email, ENV_URL).await;
    let http = reqwest::Client::new();
    let api = Api {
        http: &http,
        base: &base,
        workspace: f.workspace,
    };
    let op = login(&http, &base, f.workspace, &f.email).await;

    // No pin yet.
    let (status, body) = api.get(&op, own_model).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["schema"], "momo.agent.provider_pin.v0");
    assert_eq!(body["pin"], Value::Null);

    // The env pin, with NO team link stored yet.
    let (status, body) = api
        .put(&op, own_model, json!({"kind": "operator_env"}))
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["pin"]["kind"], "operator_env");
    assert_eq!(body["pin"]["linkResolved"], true);
    let env_label = body["pin"]["endpointLabel"].as_str().unwrap().to_string();
    assert!(env_label.contains("hermes.railway.internal"), "{env_label}");
    assert!(
        !body.to_string().contains(ENV_KEY),
        "the response carries the env key: {body}"
    );

    // A team link and one hop to point at.
    let stored = http
        .put(format!("{base}/v1/provider/link"))
        .bearer_auth(&op)
        .json(&json!({"baseUrl": "http://127.0.0.1:9/openai/v1", "bearer": TEAM_KEY}))
        .send()
        .await
        .unwrap();
    assert_eq!(stored.status(), 200);
    let set_chain = |host: &'static str| {
        let request = http
            .put(format!("{base}/v1/provider/link/chain"))
            .bearer_auth(&op)
            .json(&json!({"entries": [{"position": 1, "baseUrl": host, "bearer": TEAM_KEY}]}));
        async move { assert_eq!(request.send().await.unwrap().status(), 200) }
    };
    set_chain("http://127.0.0.1:10/first/v1").await;

    // A team-link pin needs the agent's own model: the team row never applies to a
    // pinned agent, so an agent on the instance default would call the pinned
    // provider with the placeholder name.
    let (status, body) = api
        .put(
            &op,
            follows_default,
            json!({"kind": "team_link", "linkPosition": 1}),
        )
        .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"]["code"], "agent_own_model_required");
    assert_eq!(pin_count(&su, follows_default).await, 0);
    // ...while the env pin has no such condition (Hermes's model name is its own).
    assert_eq!(
        api.put(&op, follows_default, json!({"kind": "operator_env"}))
            .await
            .0,
        200
    );

    // Position 1 (the hop) and position 0 (the stored link itself).
    let (status, body) = api
        .put(
            &op,
            own_model,
            json!({"kind": "team_link", "linkPosition": 1}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["pin"]["kind"], "team_link");
    assert_eq!(body["pin"]["linkPosition"], 1);
    assert_eq!(body["pin"]["linkResolved"], true);
    let hop_label = body["pin"]["endpointLabel"].as_str().unwrap().to_string();
    assert!(hop_label.contains("127.0.0.1"), "{hop_label}");
    assert_eq!(
        pin_count(&su, own_model).await,
        1,
        "one row per agent: replace, not add"
    );
    let (status, body) = api
        .put(
            &op,
            own_model,
            json!({"kind": "team_link", "linkPosition": 0}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["pin"]["linkPosition"], 0);
    assert_eq!(body["pin"]["linkResolved"], true);

    // The operator re-saves the chain with another host: position 1 is not what
    // it was pinned on, and the read says so (the worker would refuse the turn).
    let (status, _) = api
        .put(
            &op,
            own_model,
            json!({"kind": "team_link", "linkPosition": 1}),
        )
        .await;
    assert_eq!(status, 200);
    set_chain("http://127.0.0.1:11/second/v1").await;
    let (status, body) = api.get(&op, own_model).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["pin"]["linkPosition"], 1);
    assert_eq!(body["pin"]["linkResolved"], false, "{body}");
    assert_eq!(
        body["pin"]["endpointLabel"],
        hop_label.as_str(),
        "the label it was pinned on"
    );

    // A disabled hop is not a link the worker calls, so it cannot be pinned, and a
    // pin on a hop that got disabled reads as unresolved.
    sqlx::query("UPDATE provider_link_chain SET enabled = false WHERE position = 1")
        .execute(&su)
        .await
        .unwrap();
    let (status, _) = api
        .put(
            &op,
            own_model,
            json!({"kind": "team_link", "linkPosition": 1}),
        )
        .await;
    assert_eq!(status, 400, "a disabled hop must not be pinnable");
    sqlx::query("UPDATE provider_link_chain SET enabled = true WHERE position = 1")
        .execute(&su)
        .await
        .unwrap();

    // Refusals: an unconfigured position, a closed body, the wrong shapes.
    let (status, _) = api
        .put(
            &op,
            own_model,
            json!({"kind": "team_link", "linkPosition": 7}),
        )
        .await;
    assert_eq!(status, 400);
    for body in [
        json!({"kind": "team_link"}),
        json!({"kind": "team_link", "linkPosition": -1}),
        json!({"kind": "operator_env", "linkPosition": 0}),
        json!({"kind": "subscription"}),
        json!({"kind": "operator_env", "baseUrl": "http://169.254.169.254/"}),
        json!({"kind": "operator_env", "bearer": "sk-x"}),
        json!({"kind": "team_link", "linkPosition": 1, "profileDir": "/Users/me/.claude"}),
        json!({}),
    ] {
        let (status, _) = api.put(&op, own_model, body.clone()).await;
        assert!((400..500).contains(&status), "{body} -> {status}");
    }

    // Position 0 is the stored link: with none stored it is not "env".
    sqlx::query("DELETE FROM provider_link")
        .execute(&su)
        .await
        .unwrap();
    let (status, body) = api
        .put(
            &op,
            own_model,
            json!({"kind": "team_link", "linkPosition": 0}),
        )
        .await;
    assert_eq!(
        status, 400,
        "position 0 with no stored link must not mean env: {body}"
    );

    // An agent that does not exist (or lives elsewhere) is a 404.
    assert_eq!(
        api.put(&op, Uuid::new_v4(), json!({"kind": "operator_env"}))
            .await
            .0,
        404
    );
    assert_eq!(api.get(&op, Uuid::new_v4()).await.0, 404);

    // `default` clears; clearing twice is fine.
    let (status, body) = api.put(&op, own_model, json!({"kind": "default"})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["pin"], Value::Null);
    assert_eq!(pin_count(&su, own_model).await, 0);
    assert_eq!(
        api.put(&op, own_model, json!({"kind": "default"})).await.0,
        200
    );

    // The audit trail names kind, position and the redacted label, never a key.
    let audits: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log WHERE workspace_id = $1 AND action = 'agent.provider_pin.updated' \
          ORDER BY created_at",
    )
    .bind(f.workspace)
    .fetch_all(&su)
    .await
    .unwrap();
    assert!(audits.len() >= 4, "{audits:?}");
    let all = Value::Array(audits).to_string();
    assert!(all.contains("operator_env") && all.contains("team_link") && all.contains("cleared"));
    for secret in [TEAM_KEY, ENV_KEY, "Bearer", "169.254"] {
        assert!(!all.contains(secret), "audit carries `{secret}`: {all}");
    }
    reset_instance(&su).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_env_pin_needs_an_env_link_on_this_server() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    reset_instance(&su).await;
    let f = seed(&su, "pin-noenv").await;
    let agent = seed_agent(&su, &f, "agent", false).await;
    let base = start_server(app_pool, &f.email, "").await;
    let http = reqwest::Client::new();
    let api = Api {
        http: &http,
        base: &base,
        workspace: f.workspace,
    };
    let op = login(&http, &base, f.workspace, &f.email).await;
    let (status, body) = api.put(&op, agent, json!({"kind": "operator_env"})).await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(pin_count(&su, agent).await, 0);
    reset_instance(&su).await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn an_owner_only_agent_cannot_be_pinned_by_the_route_or_the_table() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    reset_instance(&su).await;
    let f = seed(&su, "pin-owner-only").await;
    let personal = seed_agent(&su, &f, "agent", true).await;
    let base = start_server(app_pool, &f.email, ENV_URL).await;
    let http = reqwest::Client::new();
    let api = Api {
        http: &http,
        base: &base,
        workspace: f.workspace,
    };
    let op = login(&http, &base, f.workspace, &f.email).await;

    for body in [
        json!({"kind": "operator_env"}),
        json!({"kind": "team_link", "linkPosition": 0}),
    ] {
        let (status, error) = api.put(&op, personal, body.clone()).await;
        assert_eq!(status, 409, "{body}: {error}");
        assert_eq!(error["error"]["code"], "owner_only_agent_cannot_be_pinned");
    }
    assert_eq!(pin_count(&su, personal).await, 0);
    // Clearing is always allowed: it is the way back.
    assert_eq!(
        api.put(&op, personal, json!({"kind": "default"})).await.0,
        200
    );

    // The table refuses the same thing even when the route is bypassed (superuser
    // insert: only the trigger stands in the way).
    let direct = sqlx::query(
        "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind) \
         VALUES ($1, $2, 'operator_env')",
    )
    .bind(personal)
    .bind(f.workspace)
    .execute(&su)
    .await;
    assert!(
        direct.is_err(),
        "the trigger let an owner_only agent be pinned"
    );

    // And a pin cannot name another tenant's workspace for this agent.
    let team_agent = seed_agent(&su, &f, "agent", false).await;
    let other = seed(&su, "pin-other-ws").await;
    let cross = sqlx::query(
        "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind) \
         VALUES ($1, $2, 'operator_env')",
    )
    .bind(team_agent)
    .bind(other.workspace)
    .execute(&su)
    .await;
    assert!(
        cross.is_err(),
        "the trigger let a pin name a foreign workspace"
    );
    // A pin made while the agent was an ordinary one stays valid data when the agent
    // later becomes owner_only: the FK's `ON DELETE SET NULL` on `pinned_by` (the
    // pinning operator left) is an UPDATE and must not be blocked by the guard.
    let flipped = seed_agent(&su, &f, "agent", false).await;
    sqlx::query(
        "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, pinned_by) \
         VALUES ($1, $2, 'operator_env', $3)",
    )
    .bind(flipped)
    .bind(f.workspace)
    .bind(f.owner)
    .execute(&su)
    .await
    .expect("pin on an ordinary agent");
    sqlx::query(
        "UPDATE agent SET invocation_scope = 'owner_only', subscription_harness = 'claude_code' \
          WHERE member_id = $1",
    )
    .bind(flipped)
    .execute(&su)
    .await
    .expect("agent becomes owner_only");
    let nulled =
        sqlx::query("UPDATE agent_provider_pin SET pinned_by = NULL WHERE agent_member_id = $1")
            .bind(flipped)
            .execute(&su)
            .await;
    assert!(
        nulled.is_ok(),
        "the guard blocked the SET NULL update of pinned_by: {nulled:?}"
    );
    // ...but its meaning columns are still guarded.
    let changed = sqlx::query(
        "UPDATE agent_provider_pin SET kind = 'operator_env' WHERE agent_member_id = $1",
    )
    .bind(flipped)
    .execute(&su)
    .await;
    assert!(
        changed.is_err(),
        "an owner_only agent's pin was rewritten through UPDATE"
    );
    // The CHECK refuses a pin that smuggles a label onto the env kind.
    let shaped = sqlx::query(
        "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, link_endpoint_label) \
         VALUES ($1, $2, 'operator_env', 'x')",
    )
    .bind(team_agent)
    .bind(f.workspace)
    .execute(&su)
    .await;
    assert!(
        shaped.is_err(),
        "the shape CHECK let a label ride on operator_env"
    );
    reset_instance(&su).await;
}

/// The database is the last gate: with the route's check out of the picture, a
/// tenant transaction still cannot write the table, and cannot see or touch another
/// tenant's pin. Runs as the real NOBYPASSRLS `momo_app` role.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 superuser DB + bootstrap_roles.sql"]
async fn the_table_writes_only_inside_the_operator_transaction_and_isolates_tenants() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    reset_instance(&su).await;
    let a = seed(&su, "pin-rls-a").await;
    let b = seed(&su, "pin-rls-b").await;
    let agent_a = seed_agent(&su, &a, "agent", false).await;
    let (ws_a, ws_b, by) = (a.workspace, b.workspace, a.owner);

    // An ordinary tenant transaction (what a workspace admin's request runs in)
    // is refused by the write policy.
    let refused = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            upsert_agent_pin(conn, ws_a, agent_a, PinKind::OperatorEnv, None, None, by).await?;
            Ok(())
        })
    })
    .await;
    assert!(refused.is_err(), "a tenant tx wrote the pin table");
    assert_eq!(pin_count(&su, agent_a).await, 0);

    // The operator transaction writes it.
    with_provider_link_admin_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            upsert_agent_pin(conn, ws_a, agent_a, PinKind::OperatorEnv, None, None, by).await?;
            Ok(())
        })
    })
    .await
    .expect("the operator tx writes the pin");
    assert_eq!(pin_count(&su, agent_a).await, 1);

    // The owner tenant reads it; another tenant does not.
    let own = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move { Ok(read_agent_pin(conn, ws_a, agent_a).await.ok().flatten()) })
    })
    .await
    .unwrap();
    assert!(own.is_some(), "the owner tenant cannot read its own pin");
    let foreign = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            // Even naming the other tenant's workspace id in the WHERE clause.
            Ok(read_agent_pin(conn, ws_a, agent_a).await.ok().flatten())
        })
    })
    .await
    .unwrap();
    assert!(foreign.is_none(), "RLS let another tenant read the pin");

    // A tenant tx can neither delete nor rewrite it (the policy hides the row from
    // the write, so it is a no-op rather than an error).
    let removed = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move { delete_agent_pin(conn, ws_a, agent_a).await })
    })
    .await
    .unwrap();
    assert!(!removed, "a tenant tx deleted a pin");
    let rewritten = with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query("UPDATE agent_provider_pin SET kind = kind WHERE agent_member_id = $1")
                    .bind(agent_a)
                    .execute(&mut *conn)
                    .await?
                    .rows_affected(),
            )
        })
    })
    .await
    .unwrap();
    assert_eq!(rewritten, 0, "a tenant tx updated a pin");
    assert_eq!(pin_count(&su, agent_a).await, 1);

    // The operator transaction of ANOTHER workspace cannot delete this tenant's pin.
    let cross = with_provider_link_admin_tx(&app, ws_b, move |conn| {
        Box::pin(async move { delete_agent_pin(conn, ws_a, agent_a).await })
    })
    .await
    .unwrap();
    assert!(
        !cross,
        "an operator tx of another workspace deleted the pin"
    );
    assert_eq!(pin_count(&su, agent_a).await, 1);
    reset_instance(&su).await;
}

#[tokio::test]
#[ignore = "isolated PG18 (#8120)"]
async fn non_admin_pin_keeps_the_agent_off_without_overwriting_existing_choices() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    reset_instance(&su).await;
    let f = seed(&su, "pin-memory").await;
    let ws = f.workspace;
    let (actor, email) = seed_human(&su, ws, "member", "operator").await;
    let base = start_server(momo_app_pool().await, &email, ENV_URL).await;
    let http = reqwest::Client::new();
    let api = Api {
        http: &http,
        base: &base,
        workspace: ws,
    };
    let operator = login(&http, &base, ws, &email).await;
    sqlx::query("SELECT initialize_agent_memory_default($1)")
        .bind(ws)
        .execute(&su)
        .await
        .unwrap();
    for (existing, expected, allowed) in [
        (None, "not_admin_added", false),
        (Some(true), "direct_grant", true),
        (Some(false), "person", false),
    ] {
        let agent = seed_agent(&su, &f, "agent", false).await;
        sqlx::query("UPDATE agent SET classification='team',classification_status='classified',
                     classification_source='team_registration',registered_by_member_id=$2,classified_at=now()
                     WHERE member_id=$1").bind(agent).bind(f.owner).execute(&su).await.unwrap();
        if let Some(on) = existing {
            let statement = if on {
                "INSERT INTO agent_team_memory_grant(workspace_id,agent_member_id,granted_at,granted_by_member_id) VALUES ($1,$2,now(),$3)"
            } else {
                "INSERT INTO agent_team_memory_grant(workspace_id,agent_member_id,revoked_at,revoked_by_member_id) VALUES ($1,$2,now(),$3)"
            };
            sqlx::query(statement)
                .bind(ws)
                .bind(agent)
                .bind(f.owner)
                .execute(&su)
                .await
                .unwrap();
        }
        // The outer gate already requires an admin. Exercise the gap between
        // that transaction and the pin write without ever weakening the gate.
        assert_eq!(
            api.put(&operator, agent, json!({"kind":"operator_env"}))
                .await
                .0,
            403
        );
        for _ in 0..2 {
            sqlx::query("UPDATE workspace_membership SET role='admin' WHERE workspace_id=$1 AND member_id=$2")
                .bind(ws).bind(actor).execute(&su).await.unwrap();
            let mut hold = su.begin().await.unwrap();
            sqlx::query("LOCK TABLE agent_provider_pin IN ACCESS EXCLUSIVE MODE")
                .execute(&mut *hold)
                .await
                .unwrap();
            let ((status, body), ()) = tokio::join!(
                api.put(&operator, agent, json!({"kind":"operator_env"})),
                async {
                    tokio::time::timeout(std::time::Duration::from_secs(10), async {
                        while !sqlx::query_scalar::<_, bool>(
                            "SELECT EXISTS (SELECT FROM pg_locks
                              WHERE relation='agent_provider_pin'::regclass AND NOT granted
                                AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))",
                        )
                        .fetch_one(&mut *hold)
                        .await
                        .unwrap()
                        {
                            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                        }
                    })
                    .await
                    .expect("operator passed the entry gate and reached the pin transaction");
                    sqlx::query("UPDATE workspace_membership SET role='member' WHERE workspace_id=$1 AND member_id=$2")
                        .bind(ws).bind(actor).execute(&mut *hold).await.unwrap();
                    hold.commit().await.unwrap();
                }
            );
            assert_eq!(status, 200, "{body}");
            let result: (String, bool) = sqlx::query_as(
                "SELECT coalesce((v.grant_row).revoked_reason,v.reason),v.allowed
                   FROM mem_agent_memory_verdict($1,$2,NULL,true,true) v",
            )
            .bind(ws)
            .bind(agent)
            .fetch_one(&su)
            .await
            .unwrap();
            assert_eq!(result, (expected.to_owned(), allowed));
        }
        let audits:i64=sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id=$1
           AND target_id=$2 AND action='memory.agent_grant.revoked' AND detail->>'reason'='not_admin_added'")
            .bind(ws).bind(agent).fetch_one(&su).await.unwrap();
        assert_eq!(audits, i64::from(existing.is_none()));
    }
}
