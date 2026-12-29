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

/// Pass a test master only to the worker, never through API settings.
pub async fn with_real_worker_sealer(mut state: AppState, master: Option<&str>) -> AppState {
    let Some(master) = master else {
        return state;
    };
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
        Some(master.to_owned()),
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

/// What the two person reads of waiting approvals say of `approval` to this bearer (#8126): its row on
/// `GET …/approvals` and its row among the inbox's `approvalsPending`. `None` where it is no row of theirs.
pub async fn approval_rows(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    bearer: &str,
    approval: Uuid,
) -> (Option<Value>, Option<Value>) {
    let mut rows = Vec::new();
    for (path, key) in [
        ("approvals?status=pending", "approvals"),
        ("inbox", "approvalsPending"),
    ] {
        let response = http
            .get(format!("{base}/v1/workspaces/{workspace}/{path}"))
            .bearer_auth(bearer)
            .send()
            .await
            .expect("read the waiting approvals");
        assert_eq!(response.status(), 200, "{path} must succeed");
        let page: Value = response.json().await.expect("approval page");
        let matches: Vec<_> = page[key]
            .as_array()
            .expect("approval array")
            .iter()
            .filter(|row| row["id"] == json!(approval))
            .collect();
        assert!(matches.len() <= 1, "duplicate {approval} on {path}");
        rows.push(matches.first().copied().cloned());
    }
    let inbox = rows.pop().expect("two reads");
    (rows.pop().expect("two reads"), inbox)
}

/// `canDecide` of `approval` as this bearer reads it, the same on both reads.
pub async fn told_may_decide(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    bearer: &str,
    approval: Uuid,
) -> Option<bool> {
    let (list, inbox) = approval_rows(http, base, workspace, bearer, approval).await;
    assert_eq!(
        list.is_some(),
        inbox.is_some(),
        "visibility of {approval} differs"
    );
    if let (Some(list), Some(inbox)) = (&list, &inbox) {
        assert_eq!(list["canDecide"], inbox["canDecide"], "{list} / {inbox}");
    }
    list.map(|row| {
        row["canDecide"]
            .as_bool()
            .unwrap_or_else(|| panic!("canDecide is always said: {row}"))
    })
}

/// A missing pending row can only justify a successful receipt on an actual replay.
pub struct BeforePress {
    told: Option<bool>,
    previous: Option<String>,
}

pub async fn before_press(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    bearer: &str,
    approval: Uuid,
) -> BeforePress {
    let told = told_may_decide(http, base, workspace, bearer, approval).await;
    let previous = if told.is_none() {
        stored_status(approval).await
    } else {
        None
    };
    BeforePress { told, previous }
}

async fn stored_status(approval: Uuid) -> Option<String> {
    let pool = momo_test_support::superuser_pool().await;
    let stored: Option<String> =
        momo_db::sqlx::query_scalar("SELECT status::text FROM approval WHERE id=$1")
            .bind(approval)
            .fetch_optional(&pool)
            .await
            .unwrap();
    pool.close().await;
    stored
}

/// Compare the receipt and persisted state of the exact card just read.
pub async fn assert_as_told(approval: Uuid, before: BeforePress, status: u16, answer: &Value) {
    let BeforePress { told, previous } = before;
    let stored = stored_status(approval).await;
    let code = answer["status"].as_str().unwrap_or_default();
    let agrees = match (status, code) {
        (200, "approved") => {
            (told == Some(true) || previous.as_deref() == Some("approved"))
                && stored.as_deref() == Some("approved")
        }
        // In-place grants are listed only for admins, even to a member of that room.
        (403, "role_required") if told.is_none() && previous.as_deref() == Some("pending") => {
            let pool = momo_test_support::superuser_pool().await;
            let in_place: bool = momo_db::sqlx::query_scalar(
                "SELECT payload->>'origin' IS NOT DISTINCT FROM 'server_in_place' FROM approval WHERE id=$1")
              .bind(approval).fetch_one(&pool).await.unwrap();
            pool.close().await;
            in_place && stored == previous
        }
        (403, "role_required" | "forbidden") => {
            told == Some(false) && stored.as_deref() == Some("pending")
        }
        (404, "not_found") => told.is_none() && stored == previous,
        (409, "expired") => stored.as_deref() == Some("expired"),
        (200, "expired") => previous.as_deref() == Some("expired") && stored == previous,
        (409, "approved" | "rejected") | (200, "cancelled") => {
            told.is_none() && stored.as_deref() == Some(code)
        }
        // Invalid edits and stale proposals are asserted by their respective negative cases.
        (
            400,
            "expression_choice_invalid"
            | "expression_choice_not_allowed"
            | "expression_choice_required"
            | "keep_allowing_not_supported",
        )
        | (403, "keep_allowing_requires_admin")
        | (
            409,
            "action_args_invalid"
            | "classification_pending"
            | "run_not_parked"
            | "expression_preview_stale"
            | "expression_name_reserved"
            | "source_blocked"
            | "source_too_large"
            | "source_unsupported"
            | "expression_quota"
            | "keep_allowing_unavailable",
        ) => told.is_some() && stored.as_deref() == Some("pending"),
        _ => false,
    };
    assert!(
        agrees,
        "{approval} canDecide={told:?}, stored={stored:?}, press {status}: {answer}"
    );
}
