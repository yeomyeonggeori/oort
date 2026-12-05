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
