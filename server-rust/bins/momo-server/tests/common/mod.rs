#![allow(dead_code)]
//! Shared HTTP/server test harness helpers for `momo-server` PG integration tests.
//!
//! DB-level setup (`database_url`, `ensure_schema_and_roles`, pools, `test_lock`)
//! lives in `momo-test-support` (`crates/momo-test-support`, dev-dependency only).
//! This module provides the `momo-server`-specific HTTP server boot and login
//! helpers that depend on `momo_server::{build_app, AppState}`.

use std::net::SocketAddr;

use momo_db::PgPool;
use momo_server::{build_app, AppState};
use serde_json::{json, Value};
use uuid::Uuid;

pub const TEST_JWT_SECRET: &str = "momo-server-conformance-signing-secret";
pub const TEST_PASSWORD: &str = "momo-server-conformance-password";
pub const DEFAULT_REALTIME_URL: &str = "ws://127.0.0.1:8000/connection/websocket";
pub const TEST_VAULT_INTERNAL_AUTH_KEY: &str =
    "test-internal-vault-seal-auth-key-distinct-from-master-6665";
pub const TEST_DEFAULT_INSTALLATION_ID: &str = "inst-conformance-test-default";

/// Spawn a real `momo-agent-worker` internal model vault seal door bound on
/// `127.0.0.1:0` and return `(origin, door_state)`.
pub async fn spawn_worker_seal_door(
    worker_pool: PgPool,
    master_key: Option<String>,
    model_vault: momo_settings::ModelVaultConfig,
    internal_auth_key: Option<String>,
) -> (
    String,
    momo_agent_worker::vault_seal_door::VaultSealDoorState,
) {
    spawn_worker_seal_door_with_probe(
        worker_pool,
        master_key,
        model_vault,
        internal_auth_key,
        None,
    )
    .await
}

/// Spawn a real `momo-agent-worker` internal model vault seal door with an
/// explicit [`momo_agent_worker::vault_seal_door::ProbeDoorDeps`].
pub async fn spawn_worker_seal_door_with_probe(
    worker_pool: PgPool,
    master_key: Option<String>,
    model_vault: momo_settings::ModelVaultConfig,
    internal_auth_key: Option<String>,
    probe: Option<momo_agent_worker::vault_seal_door::ProbeDoorDeps>,
) -> (
    String,
    momo_agent_worker::vault_seal_door::VaultSealDoorState,
) {
    let mut door_state = momo_agent_worker::vault_seal_door::VaultSealDoorState::new(
        worker_pool,
        master_key,
        model_vault,
        internal_auth_key,
    );
    if let Some(probe) = probe {
        door_state = door_state.with_probe(probe);
    }
    let router = momo_agent_worker::vault_seal_door::build_vault_seal_router(door_state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind worker model vault seal door");
    let addr = listener.local_addr().expect("worker seal door addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (format!("http://{addr}"), door_state)
}

/// Attach a real `momo-agent-worker` internal seal door to `state` when
/// `provider_link_master_key` is set (#6665). Preserves explicit fail-closed
/// tests where `provider_link_master_key` is `None` or where
/// `new_envelope_write_enabled == true` without `installation_id`.
pub async fn with_real_worker_sealer(mut state: AppState) -> AppState {
    if state.settings.provider_link_master_key.is_none() {
        return state;
    }
    let mut vault_cfg = (*state.model_vault).clone();
    if vault_cfg.installation_id.is_none() && !vault_cfg.new_envelope_write_enabled {
        vault_cfg.installation_id = Some(TEST_DEFAULT_INSTALLATION_ID.to_string());
        state = state.with_model_vault(vault_cfg.clone());
    }
    let Some(inst_id) = vault_cfg.installation_id.clone() else {
        return state;
    };
    let worker_pool = momo_test_support::momo_worker_pool().await;
    let probe_deps = momo_agent_worker::vault_seal_door::ProbeDoorDeps::new(
        state.provider_probe.probe(),
        state.settings.env_provider.clone(),
    );
    let (origin, _) = spawn_worker_seal_door_with_probe(
        worker_pool,
        state.settings.provider_link_master_key.clone(),
        vault_cfg,
        Some(TEST_VAULT_INTERNAL_AUTH_KEY.to_string()),
        Some(probe_deps),
    )
    .await;
    let client = momo_provider_probe::HttpModelVaultSealClient::new(
        &origin,
        inst_id,
        TEST_VAULT_INTERNAL_AUTH_KEY,
        momo_provider_probe::DEFAULT_VAULT_SEAL_TIMEOUT,
    )
    .expect("construct HttpModelVaultSealClient for test");
    state.with_model_vault_sealer(std::sync::Arc::new(client))
}

/// Bind `build_app(state)` on an ephemeral `127.0.0.1:0` port and return `http://<addr>`.
pub async fn serve_state(state: AppState) -> String {
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind momo-server");
    let address: SocketAddr = listener.local_addr().expect("server address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{address}")
}

/// Bind `build_app(state).into_make_service_with_connect_info::<SocketAddr>()` on
/// `127.0.0.1:0` and return `http://<addr>` (for routes that extract `ConnectInfo<SocketAddr>`).
pub async fn serve_state_with_connect_info(state: AppState) -> String {
    let app = build_app(state);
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

/// Start a default `momo-server` on an ephemeral localhost port with [`TEST_JWT_SECRET`]
/// and [`DEFAULT_REALTIME_URL`].
pub async fn start_server(pool: PgPool) -> String {
    serve_state(AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    ))
    .await
}

/// Start a default `momo-server` with a caller-supplied JWT signing secret.
pub async fn start_server_with_secret(pool: PgPool, jwt_secret: impl Into<String>) -> String {
    serve_state(AppState::new(
        pool,
        jwt_secret.into(),
        DEFAULT_REALTIME_URL.to_string(),
    ))
    .await
}

/// Log in via `POST /v1/auth/login` with [`TEST_PASSWORD`], asserting HTTP 200,
/// and return the `accessToken`.
pub async fn login(http: &reqwest::Client, base: &str, workspace: Uuid, email: &str) -> String {
    login_with_password(http, base, workspace, email, TEST_PASSWORD).await
}

/// Log in via `POST /v1/auth/login` with an explicit password, asserting HTTP 200,
/// and return the `accessToken`.
pub async fn login_with_password(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    email: &str,
    password: &str,
) -> String {
    let response = http
        .post(format!("{base}/v1/auth/login"))
        .json(&json!({
            "email": email,
            "password": password,
            "workspace": workspace.to_string(),
        }))
        .send()
        .await
        .expect("login");
    assert_eq!(response.status(), 200, "seeded human logs in");
    let body: Value = response.json().await.expect("login body");
    body["accessToken"]
        .as_str()
        .expect("login returns an access token")
        .to_string()
}
