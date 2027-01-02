//! Internal-only model vault seal door hosted by `momo-agent-worker`
//! (ADR-0228 D4 금1 ②-1, #6665).
//!
//! Mounts a single private endpoint (`POST /internal/v1/model-vault/seal`) that:
//! 1. Verifies mutual internal authentication (`MODEL_VAULT_INTERNAL_AUTH_KEY`,
//!    distinct from `PROVIDER_LINK_MASTER_KEY`), freshness, nonce replay, and
//!    `installation_id` BEFORE decoding JSON or running any crypto/DB work.
//! 2. Enforces strict purpose ↔ scope agreement (`InstanceTeamPrimary` /
//!    `InstanceTeamFallback` forbid `workspace_id`/`owner_member_id`;
//!    `LegacyPersonalAssigned` requires both).
//! 3. Seals under `PROVIDER_LINK_MASTER_KEY` (format 1 while
//!    `MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED` is OFF; row-bound v2 when ON)
//!    and persists the credential row atomically with its `audit_log` row.
//! 4. Returns a mutually-signed response carrying ONLY the vault reference and
//!    masked state — never plaintext, ciphertext, envelope bytes, fingerprints,
//!    or master key material.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use base64::prelude::{Engine as _, BASE64_STANDARD};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::PgPool;
use momo_image_model::{
    Branch, GenerateRequest, GuardedImageModel, ImageModelClient, ImageModelConfig,
    ImageModelError, ImageProvider, Photo,
};
use momo_settings::key_relay::{self, KeyListChange};
use momo_settings::{
    acquire_vault_epoch_lock, check_personal_issue_fingerprints_precomputed_in_tx,
    collect_candidate_fingerprints, decrypt_chain_entry_for_vault, decrypt_link_for_vault,
    delete_all_chain_entries_returning_ids, delete_link_returning_id,
    insert_workspace_team_key_in_worker_tx, is_unsafe_secret, issue_personal_link_envelope_in_tx,
    issue_personal_link_with_id_in_tx, key_fingerprint, last_revoked_base_url_in_tx, masked_tail,
    normalize_allowed_models, normalize_billing_org, normalize_idempotency_key,
    normalize_pricing_version, prepare_vault_epoch_in_tx, read_chain, read_link,
    record_chain_mask_in_tx, record_link_mask_in_tx, redacted_endpoint_label,
    replace_chain_entries, revoke_personal_link_in_tx, revoke_workspace_team_key_in_worker_tx,
    same_origin, seal_bearer, seal_v2, sign_seal_response, upsert_link_envelope,
    upsert_link_with_id, validate_workspace_team_destination, validate_workspace_team_slot,
    verify_seal_request, verify_vault_epoch_gate_in_pg, ChainWriteEntry, EgressPolicy,
    EpochLedgerError, FingerprintReconcileBlocked, IssueOutcome, KeyUsageFlags, LinkCredential,
    ModelCredentialPurpose, ModelCredentialScope, ModelEnvelopeColumns, ModelOpenError,
    ModelVaultBinding, ModelVaultConfig, ModelVaultPhotoRequest, ModelVaultPhotoResponse,
    ModelVaultProbeRequest, ModelVaultRevokeRequest, ModelVaultRevokeResponse,
    ModelVaultSealRequest, ModelVaultSealResponse, NewPersonalLink, NewPersonalLinkEnvelope,
    NewProviderLinkEnvelope, NewWorkspaceTeamKeyRow, PersonalLinkInfo, PhotoDoorOp,
    ProbeValidationError, ProviderConfig, ProviderFormat, ProviderMode, RevokeOutcome,
    RevokeTarget, RevokedPersonalAssignedResult, SealAuthError, SealErrorBody, SealPayload,
    SealRequestAuthHeaders, SealValidationError, SealedCredentialRef, SealedModelEnvelope,
    SealedPersonalAssignedResult, SealedTeamChainEntryProjection, SealedTeamChainResult,
    SealedTeamHeadProjection, SealedTeamPrimaryResult, SealedWorkspaceTeamResult, StoredKeyMask,
    VaultRevocationEvent, WorkspaceTeamKeyCreateOutcome, WorkspaceTeamKeyMeta,
    WorkspaceTeamKeyMutationDenied, WorkspaceTeamKeyRevokeOutcome, WorkspaceTeamProviderId,
    WorkspaceTeamSlotKind, MODEL_ENVELOPE_FORMAT_LEGACY, MODEL_ENVELOPE_VERSION_V2,
    MODEL_VAULT_PHOTO_MAX_BODY_BYTES, MODEL_VAULT_PHOTO_PATH, MODEL_VAULT_PROBE_MAX_BODY_BYTES,
    MODEL_VAULT_PROBE_PATH, MODEL_VAULT_REVOKE_MAX_BODY_BYTES, MODEL_VAULT_REVOKE_PATH,
    MODEL_VAULT_SEAL_MAX_BODY_BYTES, MODEL_VAULT_SEAL_MAX_CLOCK_SKEW_SECS, MODEL_VAULT_SEAL_PATH,
    PERSONAL_LINK_AUDIT_SCHEMA, PERSONAL_LINK_ISSUED_ACTION, PERSONAL_LINK_REVOKED_ACTION,
    VAULT_SEAL_EXP_HEADER, VAULT_SEAL_INSTANCE_HEADER, VAULT_SEAL_NONCE_HEADER,
    VAULT_SEAL_RES_INSTANCE_HEADER, VAULT_SEAL_RES_NONCE_HEADER, VAULT_SEAL_RES_SIG_HEADER,
    VAULT_SEAL_RES_TS_HEADER, VAULT_SEAL_SIG_HEADER, VAULT_SEAL_TS_HEADER,
};
use serde_json::json;
use tokio::net::TcpListener;

use crate::photo_keys::{read_photo_target_for_workspace, PhotoKeyError};
use crate::probe_keys::{execute_probe_cascade_with_policy, ProbeCascadeError};
pub use crate::probe_keys::{ProbeDoorDeps, DEFAULT_PROBE_CACHE_TTL, DEFAULT_PROBE_HOP_TIMEOUT};
use uuid::Uuid;

const MAX_REPLAY_ENTRIES: usize = 4096;

/// Advisory-lock domain serializing model vault cutover checks against v2 writes so a
/// concurrent switch-OFF worker cannot pass a pre-seal check and downgrade a newly
/// committed v2 row back to legacy format 1 (ADR-0228 D4 / #7759).
pub const MODEL_VAULT_CUTOVER_LOCK_DOMAIN: &str = momo_settings::key_relay::KEY_LIST_LOCK;

/// What the replay table says about a nonce.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NonceVerdict {
    Fresh,
    Replayed,
    /// Every remembered nonce is still valid: refuse rather than forget one.
    Full,
}

/// Shared state for the worker's internal model vault seal HTTP door.
#[derive(Clone)]
pub struct VaultSealDoorState {
    pool: PgPool,
    provider_link_master_key: Option<String>,
    model_vault: ModelVaultConfig,
    internal_auth_key: Option<String>,
    replay_nonces: Arc<Mutex<HashMap<String, i64>>>,
    /// The photo path's own replay table (#7223 review r1), so asking which company can never
    /// crowd out the seal path's remembered nonces.
    photo_nonces: Arc<Mutex<HashMap<String, i64>>>,
    /// The probe path's own replay table (#7436), so connection checks never crowd out sealing.
    probe_nonces: Arc<Mutex<HashMap<String, i64>>>,
    /// The revoke path's own replay table (#7793), so revocations never crowd out sealing.
    revoke_nonces: Arc<Mutex<HashMap<String, i64>>>,
    on_primary_updated: Option<Arc<dyn Fn() + Send + Sync>>,
    seal_count: Arc<AtomicUsize>,
    now_fn: Arc<dyn Fn() -> i64 + Send + Sync>,
    photo: PhotoDoorDeps,
    probe: ProbeDoorDeps,
    legacy_read_enabled: bool,
    epoch_ledger_path: Option<std::path::PathBuf>,
    previous_master_keys: Vec<String>,
    model_key_issuance_enabled: bool,
}

/// What the photo operation needs besides the vault (#7223): the guarded image client, which
/// companies and models it may draw with, and the environment trio the head falls back to.
#[derive(Clone)]
pub struct PhotoDoorDeps {
    pub client: Arc<dyn ImageModelClient>,
    pub images: Arc<ImageModelConfig>,
    pub env_provider: ProviderConfig,
}

impl Default for PhotoDoorDeps {
    /// The strict egress policy and the default models: a door nobody configured still never
    /// reaches an internal address.
    fn default() -> Self {
        PhotoDoorDeps {
            client: Arc::new(GuardedImageModel::new(
                EgressPolicy::default(),
                momo_image_model::DEFAULT_DEADLINE,
            )),
            images: Arc::new(ImageModelConfig::default()),
            env_provider: ProviderConfig::default(),
        }
    }
}

impl fmt::Debug for VaultSealDoorState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultSealDoorState")
            .field(
                "provider_link_master_key_configured",
                &self.provider_link_master_key.is_some(),
            )
            .field("model_vault", &self.model_vault)
            .field(
                "internal_auth_key_configured",
                &self.internal_auth_key.is_some(),
            )
            .field("seal_count", &self.seal_count.load(Ordering::SeqCst))
            .finish_non_exhaustive()
    }
}

impl VaultSealDoorState {
    pub fn new(
        pool: PgPool,
        provider_link_master_key: Option<String>,
        model_vault: ModelVaultConfig,
        internal_auth_key: Option<String>,
    ) -> Self {
        VaultSealDoorState {
            pool,
            provider_link_master_key,
            model_vault,
            internal_auth_key,
            replay_nonces: Arc::new(Mutex::new(HashMap::new())),
            photo_nonces: Arc::new(Mutex::new(HashMap::new())),
            probe_nonces: Arc::new(Mutex::new(HashMap::new())),
            revoke_nonces: Arc::new(Mutex::new(HashMap::new())),
            on_primary_updated: None,
            seal_count: Arc::new(AtomicUsize::new(0)),
            now_fn: Arc::new(|| chrono::Utc::now().timestamp()),
            photo: PhotoDoorDeps::default(),
            probe: ProbeDoorDeps::default(),
            legacy_read_enabled: true,
            epoch_ledger_path: None,
            previous_master_keys: Vec::new(),
            model_key_issuance_enabled: false,
        }
    }

    pub fn with_legacy_read_enabled(mut self, enabled: bool) -> Self {
        self.legacy_read_enabled = enabled;
        self
    }

    pub fn with_epoch_ledger_path(mut self, path: std::path::PathBuf) -> Self {
        self.epoch_ledger_path = Some(path);
        self
    }

    pub fn with_previous_master_keys(mut self, keys: Vec<String>) -> Self {
        self.previous_master_keys = keys;
        self
    }

    /// Enable or disable workspace team key execution for the photo door (#7794 발1).
    pub fn with_model_key_issuance(mut self, enabled: bool) -> Self {
        self.model_key_issuance_enabled = enabled;
        self
    }

    /// The image client, models and environment trio the photo operation uses (#7223).
    pub fn with_photo(mut self, photo: PhotoDoorDeps) -> Self {
        self.photo = photo;
        self
    }

    /// The egress-guarded probe client, per-link reuse cache, and environment trio the
    /// connection-check operation uses (#7436).
    pub fn with_probe(mut self, probe: ProbeDoorDeps) -> Self {
        self.probe = probe;
        self
    }

    pub fn with_on_primary_updated(mut self, callback: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.on_primary_updated = Some(callback);
        self
    }

    pub fn with_clock(mut self, now_fn: Arc<dyn Fn() -> i64 + Send + Sync>) -> Self {
        self.now_fn = now_fn;
        self
    }

    /// Number of times this door actually invoked model-key sealing (`seal_bearer` / `seal_v2`).
    /// Used by conformance tests to assert 0 seals on rejected requests.
    pub fn seal_count(&self) -> usize {
        self.seal_count.load(Ordering::SeqCst)
    }

    /// Shared handle to the seal invocation counter.
    pub fn seal_counter(&self) -> Arc<AtomicUsize> {
        Arc::clone(&self.seal_count)
    }

    /// Remember `nonce` in the replay table of `path`. A table still full of nonces that have not
    /// expired refuses the new one instead of forgetting a valid one (#7223 review r1): forgetting
    /// would let that nonce's request be replayed.
    fn record_nonce(
        &self,
        path: &str,
        nonce: &str,
        expires_at_secs: i64,
        now_secs: i64,
    ) -> NonceVerdict {
        let table = if path == MODEL_VAULT_PHOTO_PATH {
            &self.photo_nonces
        } else if path == MODEL_VAULT_PROBE_PATH {
            &self.probe_nonces
        } else if path == MODEL_VAULT_REVOKE_PATH {
            &self.revoke_nonces
        } else {
            &self.replay_nonces
        };
        let mut guard = table
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let cutoff = now_secs.saturating_sub(MODEL_VAULT_SEAL_MAX_CLOCK_SKEW_SECS);
        guard.retain(|_, exp| *exp >= cutoff);
        if guard.contains_key(nonce) {
            return NonceVerdict::Replayed;
        }
        if guard.len() >= MAX_REPLAY_ENTRIES {
            return NonceVerdict::Full;
        }
        guard.insert(nonce.to_string(), expires_at_secs);
        NonceVerdict::Fresh
    }
}

/// Build the internal-only Axum router for model vault sealing.
pub fn build_vault_seal_router(state: VaultSealDoorState) -> Router {
    Router::new()
        .route(
            MODEL_VAULT_SEAL_PATH,
            post(handle_seal).layer(DefaultBodyLimit::max(MODEL_VAULT_SEAL_MAX_BODY_BYTES)),
        )
        .route(
            MODEL_VAULT_PHOTO_PATH,
            post(handle_photo).layer(DefaultBodyLimit::max(MODEL_VAULT_PHOTO_MAX_BODY_BYTES)),
        )
        .route(
            MODEL_VAULT_PROBE_PATH,
            post(handle_probe).layer(DefaultBodyLimit::max(MODEL_VAULT_PROBE_MAX_BODY_BYTES)),
        )
        .route(
            MODEL_VAULT_REVOKE_PATH,
            post(handle_revoke).layer(DefaultBodyLimit::max(MODEL_VAULT_REVOKE_MAX_BODY_BYTES)),
        )
        .with_state(state)
}

/// Serve the internal-only seal door until `shutdown` resolves.
pub async fn serve_vault_seal_door(
    listener: TcpListener,
    state: VaultSealDoorState,
    shutdown: impl Future<Output = ()> + Send + 'static,
) {
    let app = build_vault_seal_router(state);
    if let Err(error) = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown)
        .await
    {
        tracing::error!(%error, "internal model vault seal door exited with error");
    }
}

fn unsigned_error(status: StatusCode, code: &str, message: &str) -> Response {
    let body = serde_json::to_vec(&SealErrorBody {
        code: code.to_string(),
        message: message.to_string(),
        position: None,
        from: None,
        to: None,
    })
    .unwrap_or_else(|_| b"{\"code\":\"internal_error\",\"message\":\"error\"}".to_vec());
    let mut headers = HeaderMap::new();
    headers.insert(
        HeaderName::from_static("content-type"),
        HeaderValue::from_static("application/json"),
    );
    (status, headers, body).into_response()
}

fn signed_json_response(
    status: StatusCode,
    auth_key: &str,
    installation_id: &str,
    request_nonce: &str,
    now_secs: i64,
    body: Vec<u8>,
) -> Response {
    let signed = sign_seal_response(
        auth_key,
        status.as_u16(),
        now_secs,
        request_nonce,
        installation_id,
        &body,
    );
    let mut headers = HeaderMap::new();
    headers.insert(
        HeaderName::from_static("content-type"),
        HeaderValue::from_static("application/json"),
    );
    if let Ok(v) = HeaderValue::from_str(&signed.timestamp_secs.to_string()) {
        headers.insert(HeaderName::from_static(VAULT_SEAL_RES_TS_HEADER), v);
    }
    if let Ok(v) = HeaderValue::from_str(&signed.nonce) {
        headers.insert(HeaderName::from_static(VAULT_SEAL_RES_NONCE_HEADER), v);
    }
    if let Ok(v) = HeaderValue::from_str(&signed.installation_id) {
        headers.insert(HeaderName::from_static(VAULT_SEAL_RES_INSTANCE_HEADER), v);
    }
    if let Ok(v) = HeaderValue::from_str(&signed.signature_hex) {
        headers.insert(HeaderName::from_static(VAULT_SEAL_RES_SIG_HEADER), v);
    }
    (status, headers, body).into_response()
}

fn signed_error(
    status: StatusCode,
    auth_key: &str,
    installation_id: &str,
    request_nonce: &str,
    now_secs: i64,
    error: SealErrorBody,
) -> Response {
    let body = serde_json::to_vec(&error)
        .unwrap_or_else(|_| b"{\"code\":\"internal_error\",\"message\":\"error\"}".to_vec());
    signed_json_response(
        status,
        auth_key,
        installation_id,
        request_nonce,
        now_secs,
        body,
    )
}

fn extract_request_auth(headers: &HeaderMap) -> Result<SealRequestAuthHeaders, SealAuthError> {
    let ts_raw = headers
        .get(VAULT_SEAL_TS_HEADER)
        .and_then(|v| v.to_str().ok())
        .ok_or(SealAuthError::MissingCredentials)?;
    let exp_raw = headers
        .get(VAULT_SEAL_EXP_HEADER)
        .and_then(|v| v.to_str().ok())
        .ok_or(SealAuthError::MissingCredentials)?;
    let nonce = headers
        .get(VAULT_SEAL_NONCE_HEADER)
        .and_then(|v| v.to_str().ok())
        .ok_or(SealAuthError::MissingCredentials)?
        .trim()
        .to_string();
    let installation_id = headers
        .get(VAULT_SEAL_INSTANCE_HEADER)
        .and_then(|v| v.to_str().ok())
        .ok_or(SealAuthError::MissingCredentials)?
        .trim()
        .to_string();
    let signature_hex = headers
        .get(VAULT_SEAL_SIG_HEADER)
        .and_then(|v| v.to_str().ok())
        .ok_or(SealAuthError::MissingCredentials)?
        .trim()
        .to_string();
    let timestamp_secs = ts_raw
        .trim()
        .parse::<i64>()
        .map_err(|_| SealAuthError::MalformedHeader)?;
    let expires_at_secs = exp_raw
        .trim()
        .parse::<i64>()
        .map_err(|_| SealAuthError::MalformedHeader)?;
    Ok(SealRequestAuthHeaders {
        timestamp_secs,
        expires_at_secs,
        nonce,
        installation_id,
        signature_hex,
    })
}

/// A request the door has authenticated: its key, installation, nonce and the time it was read.
struct Authenticated<'a> {
    auth_key: &'a str,
    installation_id: &'a str,
    nonce: String,
    now_secs: i64,
}

/// Internal authentication, freshness, nonce replay and installation for `path`, before a byte of
/// the body is decoded. Shared by the seal and the photo operations. The refusal is the response
/// itself, sent as is.
#[allow(clippy::result_large_err)]
fn authenticate<'a>(
    state: &'a VaultSealDoorState,
    headers: &HeaderMap,
    body: &[u8],
    path: &str,
) -> Result<Authenticated<'a>, Response> {
    let Some(auth_key) = state.internal_auth_key.as_deref() else {
        return Err(unsigned_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "model_vault_sealer_unavailable",
            "internal model vault seal authentication key is not configured",
        ));
    };
    let Some(expected_inst) = state.model_vault.installation_id.as_deref() else {
        return Err(unsigned_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "model_vault_installation_id_required",
            "MOMO_INSTANCE_ID is required for model vault sealing",
        ));
    };

    let now_secs = (state.now_fn)();
    let auth_headers = match extract_request_auth(headers) {
        Ok(parsed) => parsed,
        Err(err) => {
            tracing::warn!(
                reason = err.code(),
                "rejected unauthenticated internal seal request"
            );
            return Err(unsigned_error(
                StatusCode::UNAUTHORIZED,
                err.code(),
                "internal authentication required",
            ));
        }
    };

    if let Err(err) = verify_seal_request(
        auth_key,
        expected_inst,
        "POST",
        path,
        &auth_headers,
        body,
        now_secs,
    ) {
        let status = match err {
            SealAuthError::InstallationMismatch => StatusCode::FORBIDDEN,
            _ => StatusCode::UNAUTHORIZED,
        };
        tracing::warn!(
            reason = err.code(),
            "rejected internal seal request authentication"
        );
        return Err(unsigned_error(
            status,
            err.code(),
            "internal authentication rejected",
        ));
    }

    match state.record_nonce(
        path,
        &auth_headers.nonce,
        auth_headers.expires_at_secs,
        now_secs,
    ) {
        NonceVerdict::Fresh => {}
        NonceVerdict::Replayed => {
            tracing::warn!(
                reason = "replayed_internal_auth",
                "rejected replayed internal seal nonce"
            );
            return Err(unsigned_error(
                StatusCode::UNAUTHORIZED,
                SealAuthError::ReplayedNonce.code(),
                "internal seal request nonce already used",
            ));
        }
        NonceVerdict::Full => {
            tracing::warn!(
                reason = "replay_table_full",
                "refused internal door request: replay table full of unexpired nonces"
            );
            return Err(unsigned_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "internal_door_busy",
                "internal door is busy; try again",
            ));
        }
    }

    Ok(Authenticated {
        auth_key,
        installation_id: expected_inst,
        nonce: auth_headers.nonce,
        now_secs,
    })
}

async fn handle_seal(
    State(state): State<VaultSealDoorState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let authenticated = match authenticate(&state, &headers, &body, MODEL_VAULT_SEAL_PATH) {
        Ok(authenticated) => authenticated,
        Err(refused) => return refused,
    };
    let auth_key = authenticated.auth_key;
    let expected_inst = authenticated.installation_id;
    let now_secs = authenticated.now_secs;
    let req_nonce = authenticated.nonce.as_str();

    // Closed JSON decode: never reflect serde error details (could echo secret fragments).
    let request: ModelVaultSealRequest = match serde_json::from_slice(&body) {
        Ok(req) => req,
        Err(_) => {
            tracing::warn!("rejected malformed internal model vault seal JSON payload");
            return signed_error(
                StatusCode::BAD_REQUEST,
                auth_key,
                expected_inst,
                req_nonce,
                now_secs,
                SealErrorBody {
                    code: "invalid_seal_request".to_string(),
                    message: "invalid internal seal request payload".to_string(),
                    position: None,
                    from: None,
                    to: None,
                },
            );
        }
    };

    if let Err(err) = request.validate(expected_inst) {
        let status = match err {
            SealValidationError::InstallationMismatch => StatusCode::FORBIDDEN,
            _ => StatusCode::BAD_REQUEST,
        };
        tracing::warn!(
            reason = err.code(),
            "rejected invalid internal seal binding/scope"
        );
        return signed_error(
            status,
            auth_key,
            expected_inst,
            req_nonce,
            now_secs,
            SealErrorBody {
                code: err.code().to_string(),
                message: err.to_string(),
                position: None,
                from: None,
                to: None,
            },
        );
    }

    let Some(master_key) = state.provider_link_master_key.as_deref() else {
        tracing::error!("model vault seal door has no PROVIDER_LINK_MASTER_KEY configured");
        return signed_error(
            StatusCode::SERVICE_UNAVAILABLE,
            auth_key,
            expected_inst,
            req_nonce,
            now_secs,
            SealErrorBody {
                code: "model_vault_master_key_missing".to_string(),
                message: "model vault master key is not configured on worker".to_string(),
                position: None,
                from: None,
                to: None,
            },
        );
    };

    if let Some(path) = state.epoch_ledger_path.as_deref() {
        if verify_vault_epoch_gate_in_pg(
            &state.pool,
            state.model_vault.installation_id.as_deref(),
            path,
        )
        .await
        .is_err()
        {
            return signed_error(
                StatusCode::SERVICE_UNAVAILABLE,
                auth_key,
                expected_inst,
                req_nonce,
                (state.now_fn)(),
                SealErrorBody {
                    code: "model_vault_restore_sync_required".to_string(),
                    message: "model vault requires restore reconciliation before key changes"
                        .to_string(),
                    position: None,
                    from: None,
                    to: None,
                },
            );
        }
    }

    if !matches!(request.payload, SealPayload::WorkspaceTeam { .. }) {
        if let Err((status, err_body)) = check_write_allowed(&state).await {
            return signed_error(
                status,
                auth_key,
                expected_inst,
                req_nonce,
                (state.now_fn)(),
                err_body,
            );
        }
    }

    let outcome = match request.payload {
        SealPayload::TeamPrimary {
            credential_row_id,
            provider,
            allowed_destination,
            mode,
            plaintext,
            expected_updated_at_ms,
        } => {
            execute_team_primary(
                &state,
                expected_inst,
                master_key,
                &request.audit,
                credential_row_id,
                &provider,
                allowed_destination,
                &mode,
                plaintext,
                expected_updated_at_ms,
                request.list.as_ref(),
            )
            .await
        }
        SealPayload::TeamFallbackChain {
            entries,
            expected_updated_at_ms,
        } => {
            execute_team_fallback_chain(
                &state,
                expected_inst,
                master_key,
                &request.audit,
                entries,
                expected_updated_at_ms,
                request.list.as_ref(),
            )
            .await
        }
        SealPayload::PersonalAssigned {
            credential_row_id,
            provider,
            allowed_destination,
            label,
            plaintext,
            replace_link_id,
        } => {
            let workspace_id = request
                .workspace_id
                .expect("validated non-nil workspace_id");
            let owner_member_id = request
                .owner_member_id
                .expect("validated non-nil owner_member_id");
            execute_personal_assigned(
                &state,
                expected_inst,
                master_key,
                &request.audit,
                workspace_id,
                owner_member_id,
                credential_row_id,
                &provider,
                allowed_destination,
                label,
                plaintext,
                replace_link_id,
            )
            .await
        }
        SealPayload::WorkspaceTeam {
            credential_row_id,
            slot_kind,
            position,
            provider,
            provider_format,
            allowed_destination,
            is_direct_url,
            billing_org,
            allowed_models,
            pricing_version,
            use_team_agent_reply,
            use_automated_work,
            use_voice_transcription,
            idempotency_key,
            plaintext,
        } => {
            let workspace_id = request
                .workspace_id
                .expect("validated non-nil workspace_id");
            execute_workspace_team(
                &state,
                expected_inst,
                master_key,
                &request.audit,
                workspace_id,
                credential_row_id,
                slot_kind,
                position,
                &provider,
                &provider_format,
                allowed_destination,
                is_direct_url,
                &billing_org,
                allowed_models,
                pricing_version,
                KeyUsageFlags {
                    team_agent_reply: use_team_agent_reply,
                    automated_work: use_automated_work,
                    voice_transcription: use_voice_transcription,
                },
                idempotency_key,
                plaintext,
            )
            .await
        }
    };

    let reply_now = (state.now_fn)();
    match outcome {
        Ok(response) => match serde_json::to_vec(&response) {
            Ok(bytes) => signed_json_response(
                StatusCode::OK,
                auth_key,
                expected_inst,
                req_nonce,
                reply_now,
                bytes,
            ),
            Err(_) => signed_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                auth_key,
                expected_inst,
                req_nonce,
                reply_now,
                SealErrorBody {
                    code: "internal_seal_error".to_string(),
                    message: "failed to encode seal response".to_string(),
                    position: None,
                    from: None,
                    to: None,
                },
            ),
        },
        Err((status, err_body)) => signed_error(
            status,
            auth_key,
            expected_inst,
            req_nonce,
            reply_now,
            err_body,
        ),
    }
}

/// The photo-emoji operation (#7223). The API has already checked who may ask and that the member
/// agreed to the company the key reaches; this door opens the team key itself, checks that
/// agreement again right before it connects, and makes the one call through the guarded client,
/// whose egress check runs on the address it actually connects to. What goes back is the company,
/// the model name and the picture: never a key, a photo or a word the provider wrote.
async fn handle_photo(
    State(state): State<VaultSealDoorState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let authenticated = match authenticate(&state, &headers, &body, MODEL_VAULT_PHOTO_PATH) {
        Ok(authenticated) => authenticated,
        Err(refused) => return refused,
    };
    let refuse = |status: StatusCode, code: &str, message: &str| {
        signed_error(
            status,
            authenticated.auth_key,
            authenticated.installation_id,
            &authenticated.nonce,
            (state.now_fn)(),
            SealErrorBody {
                code: code.to_string(),
                message: message.to_string(),
                position: None,
                from: None,
                to: None,
            },
        )
    };
    let answer = |answer: ModelVaultPhotoResponse| match serde_json::to_vec(&answer) {
        Ok(bytes) => signed_json_response(
            StatusCode::OK,
            authenticated.auth_key,
            authenticated.installation_id,
            &authenticated.nonce,
            (state.now_fn)(),
            bytes,
        ),
        Err(_) => refuse(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_photo_error",
            "failed to encode photo response",
        ),
    };
    let invalid = || {
        refuse(
            StatusCode::BAD_REQUEST,
            "invalid_photo_request",
            "invalid internal photo request payload",
        )
    };
    // Closed decode: never reflect serde error details.
    let Ok(request) = serde_json::from_slice::<ModelVaultPhotoRequest>(&body) else {
        return invalid();
    };
    if request.installation_id != authenticated.installation_id {
        return refuse(
            StatusCode::FORBIDDEN,
            "installation_id_mismatch",
            "installation identifier does not match",
        );
    }
    if request.workspace_id.is_nil() {
        return invalid();
    }
    if state.provider_link_master_key.is_none() {
        return refuse(
            StatusCode::SERVICE_UNAVAILABLE,
            "model_vault_closed",
            "model vault master key is not configured on worker",
        );
    }
    if let Some(path) = state.epoch_ledger_path.as_deref() {
        if verify_vault_epoch_gate_in_pg(
            &state.pool,
            state.model_vault.installation_id.as_deref(),
            path,
        )
        .await
        .is_err()
        {
            return refuse(
                StatusCode::SERVICE_UNAVAILABLE,
                "model_vault_restore_sync_required",
                "model vault requires restore reconciliation before image calls",
            );
        }
    }
    let target = match read_photo_target_for_workspace(
        &state.pool,
        request.workspace_id,
        state.model_key_issuance_enabled,
        state.provider_link_master_key.as_deref(),
        &state.model_vault,
        &state.photo.env_provider,
        &state.photo.images,
        state.legacy_read_enabled,
    )
    .await
    {
        Ok(target) => target,
        Err(PhotoKeyError::Closed) => {
            return refuse(
                StatusCode::SERVICE_UNAVAILABLE,
                "model_vault_closed",
                "model vault envelope is closed",
            )
        }
        Err(PhotoKeyError::Read) => {
            return refuse(
                StatusCode::SERVICE_UNAVAILABLE,
                "model_vault_read_failed",
                "model vault could not be read",
            )
        }
    };
    let PhotoDoorOp::Draw {
        acknowledged_provider,
        branch,
        safety_id,
        photo_mime,
        photo_base64,
    } = request.op
    else {
        return answer(ModelVaultPhotoResponse {
            provider: target.as_ref().map(|t| t.provider.as_str().to_string()),
            model: target.map(|t| t.model),
            picture_base64: None,
            asked_transparent: false,
        });
    };
    let Some(target) = target else {
        return refuse(
            StatusCode::CONFLICT,
            "image_model_unavailable",
            "no image model is connected",
        );
    };
    // The agreement is to a named company, checked again here, right before the one connection.
    if ImageProvider::from_label(&acknowledged_provider) != Some(target.provider) {
        return refuse(
            StatusCode::CONFLICT,
            "image_model_changed",
            "the connected image model changed",
        );
    }
    let (Some(branch), Some(mime), Ok(photo)) = (
        Branch::from_label(&branch),
        ["image/png", "image/jpeg"]
            .into_iter()
            .find(|known| *known == photo_mime),
        BASE64_STANDARD.decode(photo_base64.as_bytes()),
    ) else {
        return invalid();
    };
    let drawn = state
        .photo
        .client
        .generate(GenerateRequest {
            target: &target,
            photo: Photo {
                bytes: &photo,
                mime,
            },
            branch,
            safety_id: Some(&safety_id),
        })
        .await;
    match drawn {
        Ok(generated) => answer(ModelVaultPhotoResponse {
            provider: Some(target.provider.as_str().to_string()),
            model: Some(target.model.clone()),
            picture_base64: Some(BASE64_STANDARD.encode(&generated.bytes)),
            asked_transparent: generated.asked_transparent,
        }),
        Err(error) => {
            let code = match error {
                ImageModelError::Denied => "image_model_denied",
                ImageModelError::Refused => "image_model_refused",
                ImageModelError::TimedOut => "image_model_timeout",
                ImageModelError::TooLarge => "image_model_too_large",
                ImageModelError::Egress => "image_model_egress",
                ImageModelError::Failed => "image_model_failed",
            };
            refuse(
                StatusCode::BAD_GATEWAY,
                code,
                "the image model did not produce a picture",
            )
        }
    }
}

fn encode_probe_reply(
    headers: &HeaderMap,
    mut reply: momo_settings::ModelVaultProbeResponse,
) -> serde_json::Result<Vec<u8>> {
    // Only select a representation. Authentication and signing are unchanged.
    if headers
        .get(momo_settings::model_vault_probe::KEY_TIMING_HEADER)
        .is_none_or(|v| v != "1")
    {
        for entry in &mut reply.entries {
            if let Some(credit) = entry.probe.as_mut().and_then(|probe| probe.credit.as_mut()) {
                credit.limit_reset = None;
                credit.expires_at_ms = None;
            }
        }
    }
    serde_json::to_vec(&reply)
}

/// The connection-check probe operation (#7436). The API has already verified operator authority,
/// enforced the per-operator rate limit, and decided hops that need no socket; this door opens
/// the team keys itself, enforces fail-closed v2 reading, runs the egress-guarded read-only probe
/// through its per-link reuse cache, and returns only verdicts and provider-stated numbers.
async fn handle_probe(
    State(state): State<VaultSealDoorState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let authenticated = match authenticate(&state, &headers, &body, MODEL_VAULT_PROBE_PATH) {
        Ok(authenticated) => authenticated,
        Err(refused) => return refused,
    };
    let refuse = |status: StatusCode, code: &str, message: &str| {
        signed_error(
            status,
            authenticated.auth_key,
            authenticated.installation_id,
            &authenticated.nonce,
            (state.now_fn)(),
            SealErrorBody {
                code: code.to_string(),
                message: message.to_string(),
                position: None,
                from: None,
                to: None,
            },
        )
    };

    // Closed JSON decode: never reflect serde error details.
    let Ok(request) = serde_json::from_slice::<ModelVaultProbeRequest>(&body) else {
        tracing::warn!("rejected malformed internal model vault probe JSON payload");
        return refuse(
            StatusCode::BAD_REQUEST,
            "invalid_probe_request",
            "invalid internal probe request payload",
        );
    };
    if let Err(err) = request.validate(authenticated.installation_id) {
        let status = match err {
            ProbeValidationError::InstallationMismatch => StatusCode::FORBIDDEN,
            ProbeValidationError::ScopePurposeMismatch | ProbeValidationError::InvalidRequest => {
                StatusCode::BAD_REQUEST
            }
        };
        tracing::warn!(
            reason = err.code(),
            "rejected invalid internal probe binding/scope"
        );
        return refuse(status, err.code(), &err.to_string());
    }

    if state.provider_link_master_key.is_none() {
        return refuse(
            StatusCode::SERVICE_UNAVAILABLE,
            "model_vault_closed",
            "model vault master key is not configured on worker",
        );
    }
    if let Some(path) = state.epoch_ledger_path.as_deref() {
        if verify_vault_epoch_gate_in_pg(
            &state.pool,
            state.model_vault.installation_id.as_deref(),
            path,
        )
        .await
        .is_err()
        {
            return refuse(
                StatusCode::SERVICE_UNAVAILABLE,
                "model_vault_restore_sync_required",
                "model vault requires restore reconciliation before diagnostics",
            );
        }
    }
    let (stored_link, stored_chain) = {
        let Ok(mut tx) = state.pool.begin().await else {
            return refuse(
                StatusCode::SERVICE_UNAVAILABLE,
                "model_vault_read_failed",
                "model vault could not be read",
            );
        };
        let Ok(link) = read_link(&mut tx).await else {
            return refuse(
                StatusCode::SERVICE_UNAVAILABLE,
                "model_vault_read_failed",
                "model vault could not be read",
            );
        };
        let Ok(chain) = read_chain(&mut tx).await else {
            return refuse(
                StatusCode::SERVICE_UNAVAILABLE,
                "model_vault_read_failed",
                "model vault could not be read",
            );
        };
        let _ = tx.rollback().await;
        (link, chain)
    };

    if request.list {
        let reader = (state.provider_link_master_key.as_deref())
            .and_then(|key| Some((key, state.model_vault.reader(key).ok()?)));
        let Some((master_key, reader)) = reader else {
            return refuse(
                StatusCode::SERVICE_UNAVAILABLE,
                "model_vault_closed",
                "model vault envelope is closed",
            );
        };
        let reader = reader.with_legacy_read_enabled(state.legacy_read_enabled);
        let opener = crate::key_list::Opener {
            master_key,
            reader: &reader,
            legacy: state.legacy_read_enabled,
        };
        let looks = crate::key_list::looks(&opener, stored_link.as_ref(), &stored_chain, |at| {
            request.positions.contains(&at)
        });
        crate::key_list::look(&state.pool, &state.probe.probe, looks).await;
        let nothing = momo_settings::ModelVaultProbeResponse {
            head: None,
            entries: Vec::new(),
        };
        return signed_json_response(
            StatusCode::OK,
            authenticated.auth_key,
            authenticated.installation_id,
            &authenticated.nonce,
            (state.now_fn)(),
            serde_json::to_vec(&nothing).unwrap_or_default(),
        );
    }

    let outcome = execute_probe_cascade_with_policy(
        &state.probe,
        &state.model_vault,
        state.provider_link_master_key.as_deref(),
        stored_link.as_ref(),
        &stored_chain,
        &request.positions,
        state.legacy_read_enabled,
    )
    .await;

    if let Ok(reply) = &outcome {
        crate::key_expiry::record_manual(&state.pool, stored_link.as_ref(), &stored_chain, reply)
            .await;
    }
    match outcome {
        Ok(reply) => match encode_probe_reply(&headers, reply) {
            Ok(bytes) => signed_json_response(
                StatusCode::OK,
                authenticated.auth_key,
                authenticated.installation_id,
                &authenticated.nonce,
                (state.now_fn)(),
                bytes,
            ),
            Err(_) => refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_probe_error",
                "failed to encode probe response",
            ),
        },
        Err(ProbeCascadeError::VaultClosed) => refuse(
            StatusCode::SERVICE_UNAVAILABLE,
            "model_vault_closed",
            "model vault envelope is closed",
        ),
        Err(ProbeCascadeError::MasterKeyMissing) => refuse(
            StatusCode::SERVICE_UNAVAILABLE,
            "model_vault_master_key_missing",
            "model vault master key is not configured on worker",
        ),
    }
}

fn err_response(status: StatusCode, code: &str, message: &str) -> (StatusCode, SealErrorBody) {
    (
        status,
        SealErrorBody {
            code: code.to_string(),
            message: message.to_string(),
            position: None,
            from: None,
            to: None,
        },
    )
}

fn ref_from_columns(
    credential_row_id: Uuid,
    columns: &ModelEnvelopeColumns,
) -> SealedCredentialRef {
    SealedCredentialRef {
        credential_row_id,
        envelope_format: columns.envelope_format,
        body_generation: columns.body_generation,
        wrap_generation: columns.wrap_generation,
        master_key_ref: columns.master_key_ref.clone(),
    }
}

fn write_held_error() -> (StatusCode, SealErrorBody) {
    err_response(
        StatusCode::SERVICE_UNAVAILABLE,
        "model_vault_write_held",
        "new envelope writes are disabled; registrations and updates are held",
    )
}

async fn has_v2_or_cutover_recorded<'e, E>(executor: E) -> Result<bool, momo_db::sqlx::Error>
where
    E: momo_db::sqlx::Executor<'e, Database = momo_db::sqlx::Postgres>,
{
    momo_db::sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM model_vault_cutover_state) \
             OR EXISTS(SELECT 1 FROM provider_link WHERE envelope_format <> 1) \
             OR EXISTS(SELECT 1 FROM provider_link_chain WHERE envelope_format <> 1) \
             OR EXISTS(SELECT 1 FROM personal_provider_link WHERE envelope_format <> 1)",
    )
    .fetch_one(executor)
    .await
}

async fn acquire_cutover_lock_in_tx(
    tx: &mut momo_db::sqlx::Transaction<'_, momo_db::sqlx::Postgres>,
) -> Result<(), (StatusCode, SealErrorBody)> {
    momo_db::sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(MODEL_VAULT_CUTOVER_LOCK_DOMAIN)
        .execute(&mut **tx)
        .await
        .map_err(|_| {
            tracing::error!("model vault seal failed to acquire cutover advisory lock");
            err_response(StatusCode::INTERNAL_SERVER_ERROR, "db_error", "lock failed")
        })?;
    Ok(())
}

/// Record monotonically that this installation has written at least one non-legacy
/// envelope, so deleting all team keys later still keeps switch-OFF writes held.
async fn record_v2_cutover_in_tx(
    tx: &mut momo_db::sqlx::Transaction<'_, momo_db::sqlx::Postgres>,
) -> Result<(), (StatusCode, SealErrorBody)> {
    momo_db::sqlx::query(
        "INSERT INTO model_vault_cutover_state (id) VALUES (true) ON CONFLICT (id) DO NOTHING",
    )
    .execute(&mut **tx)
    .await
    .map_err(|_| {
        tracing::error!("model vault seal failed to record monotonic v2 cutover state");
        err_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "db_error",
            "failed to record vault cutover state",
        )
    })?;
    Ok(())
}

/// Fast-fail pre-seal guard: once cutover has been recorded or any non-legacy envelope
/// exists, turning the write switch OFF holds registrations and updates with 0 seals.
async fn check_write_allowed(
    state: &VaultSealDoorState,
) -> Result<(), (StatusCode, SealErrorBody)> {
    if state.model_vault.new_envelope_write_enabled {
        return Ok(());
    }
    let has_v2 = has_v2_or_cutover_recorded(&state.pool).await.map_err(|_| {
        tracing::error!("model vault seal failed to check existing envelope formats");
        err_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "db_error",
            "database check failed",
        )
    })?;
    if has_v2 {
        return Err(write_held_error());
    }
    Ok(())
}

/// Transaction-scoped guard run after acquiring the cutover advisory lock and row locks
/// so concurrent switch-ON writes cannot race a switch-OFF worker into downgrading v2 -> v1.
async fn check_write_allowed_in_tx(
    state: &VaultSealDoorState,
    tx: &mut momo_db::sqlx::Transaction<'_, momo_db::sqlx::Postgres>,
) -> Result<(), (StatusCode, SealErrorBody)> {
    if state.model_vault.new_envelope_write_enabled {
        return Ok(());
    }
    let has_v2 = has_v2_or_cutover_recorded(&mut **tx).await.map_err(|_| {
        tracing::error!("model vault seal failed to re-check envelope formats in tx");
        err_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "db_error",
            "database check failed",
        )
    })?;
    if has_v2 {
        return Err(write_held_error());
    }
    Ok(())
}

/// Under a row lock, verify a replacement's target was not revoked and still matches `expected_ms`.
fn check_expected_revision(
    locked_ms: Option<i64>,
    expected_ms: Option<i64>,
) -> Result<(), (StatusCode, SealErrorBody)> {
    let Some(expected) = expected_ms else {
        return Ok(());
    };
    let Some(stored) = locked_ms else {
        return Err(err_response(
            StatusCode::CONFLICT,
            "credential_revoked",
            "credential was revoked before replacement",
        ));
    };
    if stored != expected {
        return Err(err_response(
            StatusCode::CONFLICT,
            "credential_revision_mismatch",
            "credential revision changed before replacement",
        ));
    }
    Ok(())
}

fn map_epoch_ledger_error(err: EpochLedgerError) -> (StatusCode, SealErrorBody) {
    match err {
        EpochLedgerError::RestoreSyncRequired
        | EpochLedgerError::PendingMutationPresent
        | EpochLedgerError::ExternalLedgerIo
        | EpochLedgerError::ExternalLedgerCorrupt
        | EpochLedgerError::InstallationMismatch => err_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "model_vault_restore_sync_required",
            "model vault requires restore reconciliation before key changes",
        ),
        EpochLedgerError::UnauthorizedRole
        | EpochLedgerError::ExistingInstallationRefused
        | EpochLedgerError::Db(_) => err_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "db_error",
            "vault epoch ledger update failed",
        ),
    }
}

/// Revoke or delete stored model credentials inside the worker so DB
/// `model_vault_change_epoch` and the DB-external revocation ledger advance
/// atomically (ADR-0228 D4 / #7793). Revocations are never blocked by
/// `new_envelope_write_enabled == false` (ADR-0228 line 199).
async fn handle_revoke(
    State(state): State<VaultSealDoorState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let authenticated = match authenticate(&state, &headers, &body, MODEL_VAULT_REVOKE_PATH) {
        Ok(authenticated) => authenticated,
        Err(refused) => return refused,
    };
    let auth_key = authenticated.auth_key;
    let expected_inst = authenticated.installation_id;
    let now_secs = authenticated.now_secs;
    let req_nonce = authenticated.nonce.as_str();

    let request: ModelVaultRevokeRequest = match serde_json::from_slice(&body) {
        Ok(req) => req,
        Err(_) => {
            tracing::warn!("rejected malformed internal model vault revoke JSON payload");
            return signed_error(
                StatusCode::BAD_REQUEST,
                auth_key,
                expected_inst,
                req_nonce,
                now_secs,
                SealErrorBody {
                    code: "invalid_revoke_request".to_string(),
                    message: "invalid internal revoke request payload".to_string(),
                    position: None,
                    from: None,
                    to: None,
                },
            );
        }
    };

    if let Err(err) = request.validate(expected_inst) {
        let status = match err {
            SealValidationError::InstallationMismatch => StatusCode::FORBIDDEN,
            _ => StatusCode::BAD_REQUEST,
        };
        tracing::warn!(
            reason = err.code(),
            "rejected invalid internal revoke binding/scope"
        );
        return signed_error(
            status,
            auth_key,
            expected_inst,
            req_nonce,
            now_secs,
            SealErrorBody {
                code: err.code().to_string(),
                message: err.to_string(),
                position: None,
                from: None,
                to: None,
            },
        );
    }

    if let Some(path) = state.epoch_ledger_path.as_deref() {
        if verify_vault_epoch_gate_in_pg(
            &state.pool,
            state.model_vault.installation_id.as_deref(),
            path,
        )
        .await
        .is_err()
        {
            return signed_error(
                StatusCode::SERVICE_UNAVAILABLE,
                auth_key,
                expected_inst,
                req_nonce,
                (state.now_fn)(),
                SealErrorBody {
                    code: "model_vault_restore_sync_required".to_string(),
                    message: "model vault requires restore reconciliation before key changes"
                        .to_string(),
                    position: None,
                    from: None,
                    to: None,
                },
            );
        }
    }

    let outcome = match request.target {
        RevokeTarget::TeamPrimary => {
            let list = request.list.as_ref();
            execute_revoke_team_primary(&state, expected_inst, &request.audit, list).await
        }
        RevokeTarget::TeamFallbackChain => {
            let list = request.list.as_ref();
            execute_revoke_team_fallback_chain(&state, expected_inst, &request.audit, list).await
        }
        RevokeTarget::PersonalAssigned {
            workspace_id,
            link_id,
        } => {
            execute_revoke_personal_assigned(
                &state,
                expected_inst,
                &request.audit,
                workspace_id,
                link_id,
            )
            .await
        }
        RevokeTarget::WorkspaceTeam {
            workspace_id,
            key_id,
        } => {
            execute_revoke_workspace_team(
                &state,
                expected_inst,
                &request.audit,
                workspace_id,
                key_id,
            )
            .await
        }
    };

    let reply_now = (state.now_fn)();
    match outcome {
        Ok(response) => match serde_json::to_vec(&response) {
            Ok(bytes) => signed_json_response(
                StatusCode::OK,
                auth_key,
                expected_inst,
                req_nonce,
                reply_now,
                bytes,
            ),
            Err(_) => signed_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                auth_key,
                expected_inst,
                req_nonce,
                reply_now,
                SealErrorBody {
                    code: "internal_revoke_error".to_string(),
                    message: "failed to encode revoke response".to_string(),
                    position: None,
                    from: None,
                    to: None,
                },
            ),
        },
        Err((status, err_body)) => signed_error(
            status,
            auth_key,
            expected_inst,
            req_nonce,
            reply_now,
            err_body,
        ),
    }
}

/// The team's keys as they are under the lock, if they are what the writer saw (#8099).
async fn team_keys_before(
    tx: &mut momo_db::sqlx::Transaction<'_, momo_db::sqlx::Postgres>,
    change: Option<&KeyListChange>,
) -> Result<Vec<(i32, Uuid)>, (StatusCode, SealErrorBody)> {
    let there = key_relay::read_list(tx).await.map_err(|_| {
        tracing::error!("model vault door failed to read the list of team keys");
        err_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "db_error",
            "failed to read the team keys",
        )
    })?;
    if change.is_some_and(|change| !key_relay::is_the_list(&there, &change.expected)) {
        return Err(err_response(
            StatusCode::CONFLICT,
            "credential_revision_mismatch",
            "the team keys changed before this write",
        ));
    }
    Ok(there)
}

/// Their order after the write, in its transaction.
async fn team_keys_after(
    tx: &mut momo_db::sqlx::Transaction<'_, momo_db::sqlx::Postgres>,
    before: &[(i32, Uuid)],
    change: Option<&KeyListChange>,
    audit: &momo_settings::SealAuditContext,
) -> Result<(), (StatusCode, SealErrorBody)> {
    let settled = key_relay::settle_list(tx, before, change, audit.actor_member_id).await;
    settled.map_err(|_| {
        tracing::error!("model vault door failed to keep the order of the team keys");
        err_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "db_error",
            "failed to store the order of the team keys",
        )
    })
}

async fn execute_revoke_team_primary(
    state: &VaultSealDoorState,
    installation_id: &str,
    audit: &momo_settings::SealAuditContext,
    list: Option<&KeyListChange>,
) -> Result<ModelVaultRevokeResponse, (StatusCode, SealErrorBody)> {
    let mut epoch_guard = match state.epoch_ledger_path.as_deref() {
        Some(_) => Some(
            acquire_vault_epoch_lock(&state.pool)
                .await
                .map_err(map_epoch_ledger_error)?,
        ),
        None => None,
    };

    let result = async {
        let mut tx = match epoch_guard.as_mut() {
            Some(guard) => guard.begin().await.map_err(map_epoch_ledger_error)?,
            None => state.pool.begin().await.map_err(|_| {
                tracing::error!("model vault revoke failed to begin DB transaction (team_primary)");
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "database transaction failed",
                )
            })?,
        };
        let prepared_epoch = match state.epoch_ledger_path.as_deref() {
            Some(path) => Some(
                prepare_vault_epoch_in_tx(&mut tx, path, installation_id)
                    .await
                    .map_err(map_epoch_ledger_error)?,
            ),
            None => None,
        };
        acquire_cutover_lock_in_tx(&mut tx).await?;
        let before = team_keys_before(&mut tx, list).await?;
        let removed_id = delete_link_returning_id(&mut tx).await.map_err(|_| {
            tracing::error!("model vault revoke failed to delete provider_link row");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to delete provider link",
            )
        })?;
        team_keys_after(&mut tx, &before, list, audit).await?;
        let staged_epoch = if let Some(cred_id) = removed_id {
            write_audit(
                &mut tx,
                &AuditEntry::new(audit.audit_workspace_id, "provider_link.deleted")
                    .by(audit.actor_member_id)
                    .via_token(audit.via_token_id)
                    .with_schema(
                        "momo.provider_link.audit.v1",
                        json!({"bearer_configured": false}),
                    ),
            )
            .await
            .map_err(|_| {
                tracing::error!("model vault revoke failed to write provider_link.deleted audit");
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "audit_error",
                    "failed to record audit row",
                )
            })?;
            match prepared_epoch {
                Some(prepared) => Some(
                    prepared
                        .stage_in_tx(&mut tx, &[VaultRevocationEvent::TeamPrimary(cred_id)])
                        .await
                        .map_err(map_epoch_ledger_error)?,
                ),
                None => None,
            }
        } else {
            None
        };
        tx.commit().await.map_err(|_| {
            tracing::error!("model vault revoke failed to commit team_primary transaction");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to commit transaction",
            )
        })?;
        if let Some(staged) = staged_epoch {
            staged.finalize().map_err(map_epoch_ledger_error)?;
        }
        Ok(removed_id.is_some())
    }
    .await;

    if let Some(guard) = epoch_guard {
        guard.unlock().await;
    }

    let deleted = result?;
    if deleted {
        if let Some(callback) = &state.on_primary_updated {
            callback();
        }
    }
    Ok(ModelVaultRevokeResponse::TeamPrimary { deleted })
}

async fn execute_revoke_team_fallback_chain(
    state: &VaultSealDoorState,
    installation_id: &str,
    audit: &momo_settings::SealAuditContext,
    list: Option<&KeyListChange>,
) -> Result<ModelVaultRevokeResponse, (StatusCode, SealErrorBody)> {
    let mut epoch_guard = match state.epoch_ledger_path.as_deref() {
        Some(_) => Some(
            acquire_vault_epoch_lock(&state.pool)
                .await
                .map_err(map_epoch_ledger_error)?,
        ),
        None => None,
    };

    let result = async {
        let mut tx = match epoch_guard.as_mut() {
            Some(guard) => guard.begin().await.map_err(map_epoch_ledger_error)?,
            None => state.pool.begin().await.map_err(|_| {
                tracing::error!(
                    "model vault revoke failed to begin DB transaction (team_fallback_chain)"
                );
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "database transaction failed",
                )
            })?,
        };
        let prepared_epoch = match state.epoch_ledger_path.as_deref() {
            Some(path) => Some(
                prepare_vault_epoch_in_tx(&mut tx, path, installation_id)
                    .await
                    .map_err(map_epoch_ledger_error)?,
            ),
            None => None,
        };
        acquire_cutover_lock_in_tx(&mut tx).await?;
        momo_db::sqlx::query("SELECT id FROM provider_link_chain ORDER BY position ASC FOR UPDATE")
            .fetch_all(&mut *tx)
            .await
            .map_err(|_| {
                err_response(StatusCode::INTERNAL_SERVER_ERROR, "db_error", "lock failed")
            })?;
        let before = team_keys_before(&mut tx, list).await?;
        let removed_ids = delete_all_chain_entries_returning_ids(&mut tx)
            .await
            .map_err(|_| {
                tracing::error!("model vault revoke failed to clear provider_link_chain");
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "failed to clear chain",
                )
            })?;
        team_keys_after(&mut tx, &before, list, audit).await?;
        let deleted_count = removed_ids.len() as u64;
        let staged_epoch = if !removed_ids.is_empty() {
            write_audit(
                &mut tx,
                &AuditEntry::new(audit.audit_workspace_id, "provider_link_chain.cleared")
                    .by(audit.actor_member_id)
                    .via_token(audit.via_token_id)
                    .with_schema(
                        "momo.provider_link_chain.audit.v1",
                        json!({"positions": [], "endpoint_labels": []}),
                    ),
            )
            .await
            .map_err(|_| {
                tracing::error!(
                    "model vault revoke failed to write provider_link_chain.cleared audit"
                );
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "audit_error",
                    "failed to record audit row",
                )
            })?;
            match prepared_epoch {
                Some(prepared) => {
                    let events: Vec<VaultRevocationEvent> = removed_ids
                        .into_iter()
                        .map(VaultRevocationEvent::TeamFallback)
                        .collect();
                    Some(
                        prepared
                            .stage_in_tx(&mut tx, &events)
                            .await
                            .map_err(map_epoch_ledger_error)?,
                    )
                }
                None => None,
            }
        } else {
            None
        };
        tx.commit().await.map_err(|_| {
            tracing::error!("model vault revoke failed to commit team_fallback_chain transaction");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to commit transaction",
            )
        })?;
        if let Some(staged) = staged_epoch {
            staged.finalize().map_err(map_epoch_ledger_error)?;
        }
        Ok(deleted_count)
    }
    .await;

    if let Some(guard) = epoch_guard {
        guard.unlock().await;
    }

    let deleted_count = result?;
    Ok(ModelVaultRevokeResponse::TeamFallbackChain { deleted_count })
}

async fn execute_revoke_personal_assigned(
    state: &VaultSealDoorState,
    installation_id: &str,
    audit: &momo_settings::SealAuditContext,
    workspace_id: Uuid,
    link_id: Uuid,
) -> Result<ModelVaultRevokeResponse, (StatusCode, SealErrorBody)> {
    let mut epoch_guard = match state.epoch_ledger_path.as_deref() {
        Some(_) => Some(
            acquire_vault_epoch_lock(&state.pool)
                .await
                .map_err(map_epoch_ledger_error)?,
        ),
        None => None,
    };

    let result = async {
        let mut tx = match epoch_guard.as_mut() {
            Some(guard) => guard.begin().await.map_err(map_epoch_ledger_error)?,
            None => state.pool.begin().await.map_err(|_| {
                tracing::error!(
                    "model vault revoke failed to begin DB transaction (personal_assigned)"
                );
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "database transaction failed",
                )
            })?,
        };
        let prepared_epoch = match state.epoch_ledger_path.as_deref() {
            Some(path) => Some(
                prepare_vault_epoch_in_tx(&mut tx, path, installation_id)
                    .await
                    .map_err(map_epoch_ledger_error)?,
            ),
            None => None,
        };
        acquire_cutover_lock_in_tx(&mut tx).await?;
        momo_db::sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(workspace_id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(|_| {
                tracing::error!("model vault revoke failed to bind app.workspace_id GUC");
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "failed to bind workspace",
                )
            })?;

        let (info, staged_epoch) =
            match revoke_personal_link_in_tx(&mut tx, workspace_id, link_id, audit.actor_member_id)
                .await
                .map_err(|_| {
                    tracing::error!(
                        "model vault revoke failed to revoke personal_provider_link row"
                    );
                    err_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "db_error",
                        "failed to revoke personal key",
                    )
                })? {
                RevokeOutcome::NotFound => {
                    return Err(err_response(
                        StatusCode::NOT_FOUND,
                        "personal_key_not_found",
                        "personal key not found",
                    ));
                }
                RevokeOutcome::AlreadyRevoked(info) => (info, None),
                RevokeOutcome::Revoked(info) => {
                    write_audit(
                        &mut tx,
                        &AuditEntry::new(workspace_id, PERSONAL_LINK_REVOKED_ACTION)
                            .by(audit.actor_member_id)
                            .about(info.owner_member_id)
                            .target("personal_provider_link", info.id)
                            .via_token(audit.via_token_id)
                            .with_schema(
                                PERSONAL_LINK_AUDIT_SCHEMA,
                                json!({
                                    "link_id": info.id.to_string(),
                                    "owner_member_id": info.owner_member_id.to_string(),
                                    "format": info.format,
                                    "endpoint_label": redacted_endpoint_label(&info.base_url),
                                    "has_label": info.label.is_some(),
                                }),
                            ),
                    )
                    .await
                    .map_err(|_| {
                        tracing::error!(
                            "model vault revoke failed to write personal key revocation audit row"
                        );
                        err_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "audit_error",
                            "failed to record audit row",
                        )
                    })?;
                    let staged = match prepared_epoch {
                        Some(prepared) => Some(
                            prepared
                                .stage_in_tx(&mut tx, &[VaultRevocationEvent::PersonalKey(info.id)])
                                .await
                                .map_err(map_epoch_ledger_error)?,
                        ),
                        None => None,
                    };
                    (info, staged)
                }
            };

        tx.commit().await.map_err(|_| {
            tracing::error!("model vault revoke failed to commit personal_assigned transaction");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to commit transaction",
            )
        })?;
        if let Some(staged) = staged_epoch {
            staged.finalize().map_err(map_epoch_ledger_error)?;
        }
        Ok(info)
    }
    .await;

    if let Some(guard) = epoch_guard {
        guard.unlock().await;
    }

    let info = result?;
    let endpoint_label = redacted_endpoint_label(&info.base_url);
    Ok(ModelVaultRevokeResponse::PersonalAssigned(
        RevokedPersonalAssignedResult {
            link_id: info.id,
            owner_member_id: info.owner_member_id,
            format: info.format,
            base_url: info.base_url,
            endpoint_label,
            label: info.label,
            issued_by: info.issued_by,
            issued_at_ms: info.issued_at_ms,
            revoked_at_ms: info.revoked_at_ms,
        },
    ))
}

async fn execute_revoke_workspace_team(
    state: &VaultSealDoorState,
    installation_id: &str,
    audit: &momo_settings::SealAuditContext,
    workspace_id: Uuid,
    key_id: Uuid,
) -> Result<ModelVaultRevokeResponse, (StatusCode, SealErrorBody)> {
    let mut epoch_guard = match state.epoch_ledger_path.as_deref() {
        Some(_) => Some(
            acquire_vault_epoch_lock(&state.pool)
                .await
                .map_err(map_epoch_ledger_error)?,
        ),
        None => None,
    };

    let actor_member_id = audit.actor_member_id;
    let via_token_id = audit.via_token_id;
    let result = async {
        let mut tx = match epoch_guard.as_mut() {
            Some(guard) => guard.begin().await.map_err(map_epoch_ledger_error)?,
            None => state.pool.begin().await.map_err(|_| {
                tracing::error!(
                    "model vault revoke failed to begin DB transaction (workspace_team)"
                );
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "database transaction failed",
                )
            })?,
        };
        let prepared_epoch = match state.epoch_ledger_path.as_deref() {
            Some(path) => Some(
                prepare_vault_epoch_in_tx(&mut tx, path, installation_id)
                    .await
                    .map_err(map_epoch_ledger_error)?,
            ),
            None => None,
        };

        let outcome =
            momo_db::run_as_worker_workspace_key_in_tx(&mut tx, workspace_id, move |conn| {
                Box::pin(async move {
                    revoke_workspace_team_key_in_worker_tx(
                        conn,
                        workspace_id,
                        key_id,
                        actor_member_id,
                        via_token_id,
                    )
                    .await
                })
            })
            .await
            .map_err(|_| {
                tracing::error!("model vault revoke failed to revoke workspace_provider_link row");
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "failed to revoke workspace team key",
                )
            })?;

        let (meta, staged_epoch) = match outcome {
            Ok(WorkspaceTeamKeyRevokeOutcome::Revoked(meta)) => {
                let staged = match prepared_epoch {
                    Some(prepared) => Some(
                        prepared
                            .stage_in_tx(
                                &mut tx,
                                &[VaultRevocationEvent::WorkspaceTeamKey {
                                    workspace_id,
                                    key_id: meta.id,
                                }],
                            )
                            .await
                            .map_err(map_epoch_ledger_error)?,
                    ),
                    None => None,
                };
                (meta, staged)
            }
            Ok(WorkspaceTeamKeyRevokeOutcome::AlreadyRevoked(meta)) => (meta, None),
            Err(WorkspaceTeamKeyMutationDenied::Forbidden) => {
                return Err(err_response(
                    StatusCode::FORBIDDEN,
                    "workspace_admin_required",
                    "active human workspace owner or admin required",
                ));
            }
            Err(WorkspaceTeamKeyMutationDenied::NotFound) => {
                return Err(err_response(
                    StatusCode::NOT_FOUND,
                    "workspace_team_key_not_found",
                    "workspace team key not found",
                ));
            }
            Err(_) => {
                return Err(err_response(
                    StatusCode::CONFLICT,
                    "workspace_team_key_revoke_rejected",
                    "workspace team key revoke rejected",
                ));
            }
        };

        tx.commit().await.map_err(|_| {
            tracing::error!("model vault revoke failed to commit workspace_team transaction");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to commit transaction",
            )
        })?;
        if let Some(staged) = staged_epoch {
            staged.finalize().map_err(map_epoch_ledger_error)?;
        }
        Ok(meta)
    }
    .await;

    if let Some(guard) = epoch_guard {
        guard.unlock().await;
    }

    let meta = result?;
    Ok(ModelVaultRevokeResponse::WorkspaceTeam(Box::new(
        sealed_workspace_team_result_from_meta(meta, false),
    )))
}

#[allow(clippy::too_many_arguments)]
async fn execute_team_primary(
    state: &VaultSealDoorState,
    installation_id: &str,
    master_key: &str,
    audit: &momo_settings::SealAuditContext,
    credential_row_id: Uuid,
    provider: &str,
    allowed_destination: String,
    mode: &str,
    plaintext: momo_settings::SealPlaintext,
    expected_updated_at_ms: Option<i64>,
    list: Option<&KeyListChange>,
) -> Result<ModelVaultSealResponse, (StatusCode, SealErrorBody)> {
    let format = ProviderFormat::from_label(Some(provider)).ok_or_else(|| {
        err_response(
            StatusCode::BAD_REQUEST,
            "invalid_seal_binding",
            "invalid provider",
        )
    })?;
    let parsed_mode = ProviderMode::from_label(mode).ok_or_else(|| {
        err_response(
            StatusCode::BAD_REQUEST,
            "invalid_seal_binding",
            "invalid mode",
        )
    })?;
    let raw = plaintext
        .expose()
        .map_err(|_| {
            err_response(
                StatusCode::BAD_REQUEST,
                "invalid_seal_plaintext",
                "invalid plaintext",
            )
        })?
        .trim();
    let credential = match format {
        ProviderFormat::Openai => LinkCredential::Bearer(raw.to_string()),
        ProviderFormat::Anthropic => LinkCredential::AnthropicKey(raw.to_string()),
    };
    let bearer_last4 = masked_tail(credential.presentable_bearer());
    let bearer_unsafe = is_unsafe_secret(credential.presentable_bearer());
    let credential_kind = credential.kind_label();
    let endpoint_label = redacted_endpoint_label(&allowed_destination);

    enum PrimarySealed {
        Legacy(Vec<u8>),
        EnvelopeV2(SealedModelEnvelope),
    }

    state.seal_count.fetch_add(1, Ordering::SeqCst);
    let sealed = if state.model_vault.new_envelope_write_enabled {
        let active_key = state
            .model_vault
            .active_master_key(master_key)
            .map_err(|_| {
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "seal_failed",
                    "vault key error",
                )
            })?;
        let binding = ModelVaultBinding {
            installation_id: installation_id.to_string(),
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id,
            provider: format.as_str().to_string(),
            allowed_destination: allowed_destination.clone(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        };
        let env =
            seal_v2(&credential.to_sealed_plaintext(), &binding, &active_key).map_err(|_| {
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "seal_failed",
                    "v2 seal failed",
                )
            })?;
        PrimarySealed::EnvelopeV2(env)
    } else {
        let ct = seal_bearer(&credential.to_sealed_plaintext(), master_key).map_err(|_| {
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "seal_failed",
                "legacy seal failed",
            )
        })?;
        PrimarySealed::Legacy(ct)
    };
    drop(credential);
    drop(plaintext);

    let mut epoch_guard = match state.epoch_ledger_path.as_deref() {
        Some(_) => Some(
            acquire_vault_epoch_lock(&state.pool)
                .await
                .map_err(map_epoch_ledger_error)?,
        ),
        None => None,
    };

    let tx_result = async {
        let mut tx = match epoch_guard.as_mut() {
            Some(guard) => guard.begin().await.map_err(map_epoch_ledger_error)?,
            None => state.pool.begin().await.map_err(|_| {
                tracing::error!("model vault seal failed to begin DB transaction (team_primary)");
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "database transaction failed",
                )
            })?,
        };
        let prepared_epoch = match state.epoch_ledger_path.as_deref() {
            Some(path) => Some(
                prepare_vault_epoch_in_tx(&mut tx, path, installation_id)
                    .await
                    .map_err(map_epoch_ledger_error)?,
            ),
            None => None,
        };
        acquire_cutover_lock_in_tx(&mut tx).await?;
        let locked: Option<(Uuid, i64, i16)> = momo_db::sqlx::query_as(
            "SELECT credential_id, floor(extract(epoch from updated_at) * 1000)::bigint, envelope_format \
               FROM provider_link WHERE id = true FOR UPDATE",
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| err_response(StatusCode::INTERNAL_SERVER_ERROR, "db_error", "lock failed"))?;
        check_write_allowed_in_tx(state, &mut tx).await?;
        if !state.model_vault.new_envelope_write_enabled
            && locked.is_some_and(|(_, _, fmt)| fmt != MODEL_ENVELOPE_FORMAT_LEGACY)
        {
            return Err(write_held_error());
        }
        check_expected_revision(locked.map(|(_, ms, _)| ms), expected_updated_at_ms)?;
        let before = team_keys_before(&mut tx, list).await?;

        let saved = match sealed {
            PrimarySealed::Legacy(ct) => {
                upsert_link_with_id(
                    &mut tx,
                    credential_row_id,
                    &allowed_destination,
                    &ct,
                    parsed_mode.as_str(),
                    audit.actor_member_id,
                )
                .await
            }
            PrimarySealed::EnvelopeV2(envelope) => {
                record_v2_cutover_in_tx(&mut tx).await?;
                upsert_link_envelope(
                    &mut tx,
                    &NewProviderLinkEnvelope {
                        credential_id: credential_row_id,
                        base_url: &allowed_destination,
                        mode: parsed_mode.as_str(),
                        provider_format: format.as_str(),
                        envelope: &envelope,
                        updated_by: audit.actor_member_id,
                    },
                )
                .await
            }
        }
        .map_err(|_| {
            tracing::error!("model vault seal failed to persist provider_link row");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to store provider link",
            )
        })?;
        team_keys_after(&mut tx, &before, list, audit).await?;

        write_audit(
            &mut tx,
            &AuditEntry::new(audit.audit_workspace_id, "provider_link.updated")
                .by(audit.actor_member_id)
                .via_token(audit.via_token_id)
                .with_schema(
                    "momo.provider_link.audit.v1",
                    json!({
                        "mode": parsed_mode.as_str(),
                        "endpoint_label": endpoint_label,
                        "bearer_configured": true,
                        "credential_kind": credential_kind,
                    }),
                ),
        )
        .await
        .map_err(|_| {
            tracing::error!("model vault seal failed to write provider_link.updated audit row");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "audit_error",
                "failed to record audit row",
            )
        })?;

        // #7235: keep the masked state beside the envelope so read surfaces never open it.
        let mask = StoredKeyMask {
            kind: credential_kind.to_string(),
            last4: bearer_last4.clone(),
            unsafe_secret: Some(bearer_unsafe),
        };
        record_link_mask_in_tx(&mut tx, saved.credential_id, &mask)
            .await
            .map_err(|_| {
                tracing::error!("model vault seal failed to record provider_link masked state");
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "failed to store provider link",
                )
            })?;

        let staged_epoch = match prepared_epoch {
            Some(prepared) => {
                let event = match locked {
                    Some((old_id, _, _)) if old_id != saved.credential_id => {
                        VaultRevocationEvent::TeamPrimary(old_id)
                    }
                    _ => VaultRevocationEvent::EpochBumpOnly,
                };
                Some(
                    prepared
                        .stage_in_tx(&mut tx, &[event])
                        .await
                        .map_err(map_epoch_ledger_error)?,
                )
            }
            None => None,
        };

        tx.commit().await.map_err(|_| {
            tracing::error!("model vault seal failed to commit provider_link transaction");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to commit transaction",
            )
        })?;

        if let Some(staged) = staged_epoch {
            staged.finalize().map_err(map_epoch_ledger_error)?;
        }
        Ok(saved)
    }
    .await;

    if let Some(guard) = epoch_guard {
        guard.unlock().await;
    }

    let saved = tx_result?;

    if let Some(callback) = &state.on_primary_updated {
        callback();
    }

    Ok(ModelVaultSealResponse::TeamPrimary(
        SealedTeamPrimaryResult {
            reference: ref_from_columns(saved.credential_id, &saved.envelope),
            base_url: saved.base_url,
            endpoint_label,
            mode: saved.mode,
            provider_format: format.as_str().to_string(),
            credential_kind: credential_kind.to_string(),
            bearer_configured: true,
            bearer_last4,
            bearer_unsafe,
            updated_at_ms: saved.updated_at_ms,
            updated_by: saved.updated_by_member_id,
        },
    ))
}

/// What is sealed for a hop: an opaque bearer as it is, an Anthropic key in the envelope that names its kind, as the
/// primary's is (#8099).
fn hop_plaintext(format: ProviderFormat, key: &str) -> String {
    match format {
        ProviderFormat::Openai => LinkCredential::Bearer(key.to_string()),
        ProviderFormat::Anthropic => LinkCredential::AnthropicKey(key.to_string()),
    }
    .to_sealed_plaintext()
}

async fn execute_team_fallback_chain(
    state: &VaultSealDoorState,
    installation_id: &str,
    master_key: &str,
    audit: &momo_settings::SealAuditContext,
    mut entries: Vec<momo_settings::TeamFallbackSealEntry>,
    expected_updated_at_ms: Option<i64>,
    list: Option<&KeyListChange>,
) -> Result<ModelVaultSealResponse, (StatusCode, SealErrorBody)> {
    entries.sort_by_key(|entry| entry.position);

    enum PreparedHopSecret {
        KeepExisting,
        Legacy {
            ciphertext: Vec<u8>,
            provider_format: Option<String>,
        },
        EnvelopeV2 {
            row_id: Uuid,
            provider_format: String,
            envelope: SealedModelEnvelope,
        },
    }

    struct PreparedHop {
        position: i32,
        row_id: Uuid,
        base_url: String,
        mode: String,
        enabled: bool,
        secret: PreparedHopSecret,
    }

    let active_v2 = if state.model_vault.new_envelope_write_enabled {
        let active_key = state
            .model_vault
            .active_master_key(master_key)
            .map_err(|_| {
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "seal_failed",
                    "vault key error",
                )
            })?;
        Some(active_key)
    } else {
        None
    };

    let mut prepared: Vec<PreparedHop> = Vec::with_capacity(entries.len());
    let mut fresh_tails: HashMap<i32, Option<String>> = HashMap::new();

    for entry in entries {
        let format = ProviderFormat::from_label(Some(&entry.provider)).ok_or_else(|| {
            err_response(
                StatusCode::BAD_REQUEST,
                "invalid_seal_binding",
                "invalid provider",
            )
        })?;
        let parsed_mode = ProviderMode::from_label(&entry.mode).ok_or_else(|| {
            err_response(
                StatusCode::BAD_REQUEST,
                "invalid_seal_binding",
                "invalid mode",
            )
        })?;
        let secret = match (entry.plaintext, &active_v2) {
            (None, _) => PreparedHopSecret::KeepExisting,
            (Some(pt), None) => {
                let raw = pt
                    .expose()
                    .map_err(|_| {
                        err_response(
                            StatusCode::BAD_REQUEST,
                            "invalid_seal_plaintext",
                            "invalid plaintext",
                        )
                    })?
                    .trim();
                let last4 = masked_tail(raw);
                let sealed = hop_plaintext(format, raw);
                state.seal_count.fetch_add(1, Ordering::SeqCst);
                let ct = seal_bearer(&sealed, master_key).map_err(|_| {
                    err_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "seal_failed",
                        "legacy chain seal failed",
                    )
                })?;
                fresh_tails.insert(entry.position, last4);
                // A v1 row has no binding to say its format in. Anthropic's is written down, for whoever may not open it.
                PreparedHopSecret::Legacy {
                    ciphertext: ct,
                    provider_format: (format == ProviderFormat::Anthropic)
                        .then(|| format.as_str().to_string()),
                }
            }
            (Some(pt), Some(active_key)) => {
                let raw = pt
                    .expose()
                    .map_err(|_| {
                        err_response(
                            StatusCode::BAD_REQUEST,
                            "invalid_seal_plaintext",
                            "invalid plaintext",
                        )
                    })?
                    .trim();
                let last4 = masked_tail(raw);
                state.seal_count.fetch_add(1, Ordering::SeqCst);
                let binding = ModelVaultBinding {
                    installation_id: installation_id.to_string(),
                    purpose: ModelCredentialPurpose::InstanceTeamFallback,
                    credential_row_id: entry.credential_row_id,
                    provider: format.as_str().to_string(),
                    allowed_destination: entry.allowed_destination.clone(),
                    envelope_format: MODEL_ENVELOPE_VERSION_V2,
                    body_generation: 1,
                    scope: ModelCredentialScope::Installation,
                };
                let envelope =
                    seal_v2(&hop_plaintext(format, raw), &binding, active_key).map_err(|_| {
                        err_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "seal_failed",
                            "v2 chain seal failed",
                        )
                    })?;
                fresh_tails.insert(entry.position, last4);
                PreparedHopSecret::EnvelopeV2 {
                    row_id: entry.credential_row_id,
                    provider_format: format.as_str().to_string(),
                    envelope,
                }
            }
        };
        prepared.push(PreparedHop {
            position: entry.position,
            row_id: entry.credential_row_id,
            base_url: entry.allowed_destination,
            mode: parsed_mode.as_str().to_string(),
            enabled: entry.enabled,
            secret,
        });
    }

    let mut epoch_guard = match state.epoch_ledger_path.as_deref() {
        Some(_) => Some(
            acquire_vault_epoch_lock(&state.pool)
                .await
                .map_err(map_epoch_ledger_error)?,
        ),
        None => None,
    };

    let tx_result = async {
        let mut tx = match epoch_guard.as_mut() {
            Some(guard) => guard.begin().await.map_err(map_epoch_ledger_error)?,
            None => state.pool.begin().await.map_err(|_| {
                tracing::error!(
                    "model vault seal failed to begin DB transaction (team_fallback_chain)"
                );
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "database transaction failed",
                )
            })?,
        };
        let prepared_epoch = match state.epoch_ledger_path.as_deref() {
            Some(path) => Some(
                prepare_vault_epoch_in_tx(&mut tx, path, installation_id)
                    .await
                    .map_err(map_epoch_ledger_error)?,
            ),
            None => None,
        };

        acquire_cutover_lock_in_tx(&mut tx).await?;
        momo_db::sqlx::query("SELECT id FROM provider_link_chain ORDER BY position ASC FOR UPDATE")
            .fetch_all(&mut *tx)
            .await
            .map_err(|_| {
                err_response(StatusCode::INTERNAL_SERVER_ERROR, "db_error", "lock failed")
            })?;
        let existing = read_chain(&mut tx).await.map_err(|_| {
            tracing::error!("model vault seal failed to read existing provider_link_chain");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to read chain",
            )
        })?;
        check_write_allowed_in_tx(state, &mut tx).await?;
        if !state.model_vault.new_envelope_write_enabled
            && existing
                .iter()
                .any(|row| row.envelope.envelope_format != MODEL_ENVELOPE_FORMAT_LEGACY)
        {
            return Err(write_held_error());
        }
        check_expected_revision(
            existing.iter().map(|row| row.updated_at_ms).max(),
            expected_updated_at_ms,
        )?;
        let before = team_keys_before(&mut tx, list).await?;

        let mut rows: Vec<ChainWriteEntry> = Vec::with_capacity(prepared.len());
        let mut origin_changes: Vec<serde_json::Value> = Vec::new();
        for hop in prepared {
            let stored = existing.iter().find(|row| row.position == hop.position);
            // The older route has no word for the shape of a key, so what it writes speaks OpenAI's. Over a key of
            // Anthropic's own shape that would be one nobody can use.
            if list.is_none()
                && !matches!(hop.secret, PreparedHopSecret::KeepExisting)
                && stored.is_some_and(|row| {
                    row.provider_format.as_deref() == Some(ProviderFormat::Anthropic.as_str())
                        && same_origin(&row.base_url, &hop.base_url)
                })
            {
                return Err(err_response(
                    StatusCode::CONFLICT,
                    "provider_key_format_unsupported",
                    "this key is replaced in the list of team keys",
                ));
            }
            let write_entry = match (hop.secret, stored) {
                (
                    PreparedHopSecret::Legacy {
                        ciphertext,
                        provider_format,
                    },
                    stored,
                ) => {
                    if let Some(stored) =
                        stored.filter(|row| !same_origin(&row.base_url, &hop.base_url))
                    {
                        origin_changes.push(json!({
                            "position": hop.position,
                            "from": redacted_endpoint_label(&stored.base_url),
                            "to": redacted_endpoint_label(&hop.base_url),
                        }));
                    }
                    ChainWriteEntry {
                        id: hop.row_id,
                        position: hop.position,
                        base_url: hop.base_url,
                        bearer_ciphertext: Some(ciphertext),
                        mode: hop.mode,
                        enabled: hop.enabled,
                        provider_format,
                        envelope: ModelEnvelopeColumns::legacy_unmigrated(),
                    }
                }
                (
                    PreparedHopSecret::EnvelopeV2 {
                        row_id,
                        provider_format,
                        envelope,
                    },
                    stored,
                ) => {
                    if let Some(stored) =
                        stored.filter(|row| !same_origin(&row.base_url, &hop.base_url))
                    {
                        origin_changes.push(json!({
                            "position": hop.position,
                            "from": redacted_endpoint_label(&stored.base_url),
                            "to": redacted_endpoint_label(&hop.base_url),
                        }));
                    }
                    ChainWriteEntry {
                        id: row_id,
                        position: hop.position,
                        base_url: hop.base_url,
                        bearer_ciphertext: None,
                        mode: hop.mode,
                        enabled: hop.enabled,
                        provider_format: Some(provider_format),
                        envelope: envelope.into_columns(),
                    }
                }
                (PreparedHopSecret::KeepExisting, Some(stored)) => {
                    let destination_compatible = if stored.is_confirmed_unmigrated() {
                        same_origin(&stored.base_url, &hop.base_url)
                    } else {
                        stored.base_url == hop.base_url
                    };
                    if !destination_compatible {
                        return Err((
                            StatusCode::CONFLICT,
                            SealErrorBody {
                                code: "key_required_for_new_origin".to_string(),
                                message: "stored chain key cannot move to a new origin".to_string(),
                                position: Some(hop.position),
                                from: Some(redacted_endpoint_label(&stored.base_url)),
                                to: Some(redacted_endpoint_label(&hop.base_url)),
                            },
                        ));
                    }
                    ChainWriteEntry {
                        id: stored.id,
                        position: hop.position,
                        base_url: hop.base_url,
                        bearer_ciphertext: (!stored.bearer_ciphertext.is_empty())
                            .then(|| stored.bearer_ciphertext.clone()),
                        mode: hop.mode,
                        enabled: hop.enabled,
                        provider_format: stored.provider_format.clone(),
                        envelope: stored.envelope.clone(),
                    }
                }
                (PreparedHopSecret::KeepExisting, None) => {
                    return Err((
                        StatusCode::BAD_REQUEST,
                        SealErrorBody {
                            code: "chain_bearer_required_for_new_position".to_string(),
                            message: "bearer is required for a new chain position".to_string(),
                            position: Some(hop.position),
                            from: None,
                            to: None,
                        },
                    ));
                }
            };
            rows.push(write_entry);
        }

        if rows
            .iter()
            .any(|row| row.envelope.envelope_format != MODEL_ENVELOPE_FORMAT_LEGACY)
        {
            record_v2_cutover_in_tx(&mut tx).await?;
        }

        let kept_ids: HashSet<Uuid> = rows.iter().map(|row| row.id).collect();
        let mut epoch_events: Vec<VaultRevocationEvent> = existing
            .iter()
            .filter(|row| !kept_ids.contains(&row.id))
            .map(|row| VaultRevocationEvent::TeamFallback(row.id))
            .collect();
        if epoch_events.is_empty() {
            epoch_events.push(VaultRevocationEvent::EpochBumpOnly);
        }

        let saved = replace_chain_entries(&mut tx, &rows, audit.actor_member_id)
            .await
            .map_err(|_| {
                tracing::error!("model vault seal failed to replace provider_link_chain");
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "failed to save chain",
                )
            })?;
        team_keys_after(&mut tx, &before, list, audit).await?;

        write_audit(
            &mut tx,
            &AuditEntry::new(audit.audit_workspace_id, "provider_link_chain.updated")
                .by(audit.actor_member_id)
                .via_token(audit.via_token_id)
                .with_schema(
                    "momo.provider_link_chain.audit.v1",
                    json!({
                        "positions": saved.iter().map(|row| row.position).collect::<Vec<_>>(),
                        "endpoint_labels": saved
                            .iter()
                            .map(|row| redacted_endpoint_label(&row.base_url))
                            .collect::<Vec<_>>(),
                        "origin_changed": origin_changes,
                    }),
                ),
        )
        .await
        .map_err(|_| {
            tracing::error!(
                "model vault seal failed to write provider_link_chain.updated audit row"
            );
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "audit_error",
                "failed to record audit row",
            )
        })?;

        let stored_link = read_link(&mut tx).await.map_err(|_| {
            tracing::error!("model vault seal failed to read provider_link for chain projection");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to read primary link",
            )
        })?;

        let staged_epoch = match prepared_epoch {
            Some(prepared) => Some(
                prepared
                    .stage_in_tx(&mut tx, &epoch_events)
                    .await
                    .map_err(map_epoch_ledger_error)?,
            ),
            None => None,
        };

        tx.commit().await.map_err(|_| {
            tracing::error!("model vault seal failed to commit provider_link_chain transaction");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to commit transaction",
            )
        })?;

        if let Some(staged) = staged_epoch {
            staged.finalize().map_err(map_epoch_ledger_error)?;
        }
        Ok((saved, stored_link))
    }
    .await;

    if let Some(guard) = epoch_guard {
        guard.unlock().await;
    }

    let (saved, stored_link) = tx_result?;

    // Compute masked projections strictly inside the worker so API never opens any envelope.
    let reader = state
        .model_vault
        .reader(master_key)
        .map(|r| r.with_legacy_read_enabled(state.legacy_read_enabled));
    let head = stored_link.as_ref().map(|row| match &reader {
        Ok(reader) => match decrypt_link_for_vault(row, reader) {
            Ok(link) => {
                let usable = link.is_usable();
                let bearer_configured =
                    !link.bearer.trim().is_empty() && !is_unsafe_secret(&link.bearer);
                SealedTeamHeadProjection {
                    reference: ref_from_columns(row.credential_id, &row.envelope),
                    mode: link.mode.as_str().to_string(),
                    base_url: link.base_url,
                    endpoint_label: redacted_endpoint_label(&row.base_url),
                    bearer_configured,
                    bearer_unavailable: false,
                    bearer_last4: masked_tail(&link.bearer),
                    usable,
                    vault_closed: false,
                    updated_at_ms: row.updated_at_ms,
                    updated_by: row.updated_by_member_id,
                }
            }
            Err(ModelOpenError::LegacyUnreadable(_)) => SealedTeamHeadProjection {
                reference: ref_from_columns(row.credential_id, &row.envelope),
                mode: row.mode.clone(),
                base_url: row.base_url.clone(),
                endpoint_label: redacted_endpoint_label(&row.base_url),
                bearer_configured: false,
                bearer_unavailable: true,
                bearer_last4: None,
                usable: false,
                vault_closed: false,
                updated_at_ms: row.updated_at_ms,
                updated_by: row.updated_by_member_id,
            },
            Err(ModelOpenError::VaultClosed(_)) => SealedTeamHeadProjection {
                reference: ref_from_columns(row.credential_id, &row.envelope),
                mode: row.mode.clone(),
                base_url: row.base_url.clone(),
                endpoint_label: redacted_endpoint_label(&row.base_url),
                bearer_configured: false,
                bearer_unavailable: true,
                bearer_last4: None,
                usable: false,
                vault_closed: true,
                updated_at_ms: row.updated_at_ms,
                updated_by: row.updated_by_member_id,
            },
        },
        Err(_) => SealedTeamHeadProjection {
            reference: ref_from_columns(row.credential_id, &row.envelope),
            mode: row.mode.clone(),
            base_url: row.base_url.clone(),
            endpoint_label: redacted_endpoint_label(&row.base_url),
            bearer_configured: false,
            bearer_unavailable: true,
            bearer_last4: None,
            usable: false,
            vault_closed: !row.is_confirmed_unmigrated(),
            updated_at_ms: row.updated_at_ms,
            updated_by: row.updated_by_member_id,
        },
    });

    let mut enabled_chain_vault_closed = false;
    let mut projected_entries = Vec::with_capacity(saved.len());
    for row in &saved {
        if let Some(fresh_last4) = fresh_tails.get(&row.position) {
            projected_entries.push(SealedTeamChainEntryProjection {
                reference: ref_from_columns(row.id, &row.envelope),
                position: row.position,
                mode: row.mode.clone(),
                base_url: row.base_url.clone(),
                endpoint_label: redacted_endpoint_label(&row.base_url),
                enabled: row.enabled,
                bearer_configured: true,
                bearer_unavailable: false,
                bearer_last4: fresh_last4.clone(),
                usable: !row.base_url.trim().is_empty(),
                vault_closed: false,
                updated_at_ms: row.updated_at_ms,
                updated_by: row.updated_by_member_id,
            });
            continue;
        }
        let proj = match &reader {
            Ok(reader) => match decrypt_chain_entry_for_vault(row, reader) {
                Ok(entry) => {
                    let usable =
                        !entry.base_url.trim().is_empty() && !entry.bearer.trim().is_empty();
                    SealedTeamChainEntryProjection {
                        reference: ref_from_columns(row.id, &row.envelope),
                        position: row.position,
                        mode: row.mode.clone(),
                        base_url: row.base_url.clone(),
                        endpoint_label: redacted_endpoint_label(&row.base_url),
                        enabled: row.enabled,
                        bearer_configured: true,
                        bearer_unavailable: false,
                        bearer_last4: masked_tail(&entry.bearer),
                        usable,
                        vault_closed: false,
                        updated_at_ms: row.updated_at_ms,
                        updated_by: row.updated_by_member_id,
                    }
                }
                Err(ModelOpenError::LegacyUnreadable(_)) => SealedTeamChainEntryProjection {
                    reference: ref_from_columns(row.id, &row.envelope),
                    position: row.position,
                    mode: row.mode.clone(),
                    base_url: row.base_url.clone(),
                    endpoint_label: redacted_endpoint_label(&row.base_url),
                    enabled: row.enabled,
                    bearer_configured: false,
                    bearer_unavailable: true,
                    bearer_last4: None,
                    usable: false,
                    vault_closed: false,
                    updated_at_ms: row.updated_at_ms,
                    updated_by: row.updated_by_member_id,
                },
                Err(ModelOpenError::VaultClosed(_)) => {
                    if row.enabled {
                        enabled_chain_vault_closed = true;
                    }
                    SealedTeamChainEntryProjection {
                        reference: ref_from_columns(row.id, &row.envelope),
                        position: row.position,
                        mode: row.mode.clone(),
                        base_url: row.base_url.clone(),
                        endpoint_label: redacted_endpoint_label(&row.base_url),
                        enabled: row.enabled,
                        bearer_configured: false,
                        bearer_unavailable: true,
                        bearer_last4: None,
                        usable: false,
                        vault_closed: true,
                        updated_at_ms: row.updated_at_ms,
                        updated_by: row.updated_by_member_id,
                    }
                }
            },
            Err(_) => {
                let closed = !row.is_confirmed_unmigrated();
                if row.enabled && closed {
                    enabled_chain_vault_closed = true;
                }
                SealedTeamChainEntryProjection {
                    reference: ref_from_columns(row.id, &row.envelope),
                    position: row.position,
                    mode: row.mode.clone(),
                    base_url: row.base_url.clone(),
                    endpoint_label: redacted_endpoint_label(&row.base_url),
                    enabled: row.enabled,
                    bearer_configured: false,
                    bearer_unavailable: true,
                    bearer_last4: None,
                    usable: false,
                    vault_closed: closed,
                    updated_at_ms: row.updated_at_ms,
                    updated_by: row.updated_by_member_id,
                }
            }
        };
        projected_entries.push(proj);
    }

    // #7235: record each opened hop's masked state so read surfaces never open it. A failure
    // leaves the state absent, which readers report as "needs check" — never a stale tail.
    let masks: Vec<(Uuid, StoredKeyMask)> = projected_entries
        .iter()
        .filter(|entry| entry.bearer_configured && !entry.bearer_unavailable)
        .map(|entry| {
            let anthropic = saved.iter().any(|row| {
                row.id == entry.reference.credential_row_id
                    && row.provider_format.as_deref() == Some(ProviderFormat::Anthropic.as_str())
            });
            let kind = if anthropic { "anthropic-key" } else { "bearer" };
            let mask = StoredKeyMask {
                kind: kind.to_string(),
                last4: entry.bearer_last4.clone(),
                unsafe_secret: None,
            };
            (entry.reference.credential_row_id, mask)
        })
        .collect();
    if !masks.is_empty() {
        let recorded = async {
            let mut tx = state.pool.begin().await?;
            for (id, mask) in &masks {
                record_chain_mask_in_tx(&mut tx, *id, mask).await?;
            }
            tx.commit().await?;
            Ok::<(), momo_db::DbError>(())
        }
        .await;
        if recorded.is_err() {
            tracing::error!("model vault seal could not record provider_link_chain masked state");
        }
    }

    // #7248: the head was opened above; fill its masked state if an older save left it empty.
    if fill_missing_key_masks(&state.pool, master_key, &state.model_vault)
        .await
        .is_err()
    {
        tracing::error!("model vault seal could not fill missing masked state");
    }

    Ok(ModelVaultSealResponse::TeamFallbackChain(
        SealedTeamChainResult {
            head,
            entries: projected_entries,
            enabled_chain_vault_closed,
        },
    ))
}

/// Fill-pass cap on fallback hops per run (the chain holds a handful of rows).
const KEY_MASK_FILL_MAX_HOPS: i64 = 64;

/// #7248: fill the masked state of team keys sealed before migration 238 (or cleared by a token
/// refresh). Each table is read, opened and written in one transaction with its rows locked,
/// and a row is written only while its state is still empty, so a newer save is never
/// overwritten. A row that does not open (unknown format, wrong key) stays empty and keeps
/// reading as "needs check". The two tables are filled independently; returns rows filled.
pub async fn fill_missing_key_masks(
    pool: &PgPool,
    master_key: &str,
    vault: &ModelVaultConfig,
) -> Result<u64, momo_db::DbError> {
    let Ok(reader) = vault.reader(master_key) else {
        return Ok(0);
    };
    let link = async {
        let mut tx = pool.begin().await?;
        let mut filled = 0;
        let missing: Option<Uuid> = momo_db::sqlx::query_scalar(
            "SELECT credential_id FROM provider_link \
              WHERE id = true AND bearer_kind IS NULL FOR UPDATE",
        )
        .fetch_optional(&mut *tx)
        .await?;
        let row = match missing {
            Some(_) => read_link(&mut tx).await?,
            None => None,
        };
        if let Some((row, Ok(link))) = row.map(|row| {
            let opened = decrypt_link_for_vault(&row, &reader);
            (row, opened)
        }) {
            // An OAuth access token rotates, so its tail is not a fact about the key.
            let oauth = link.credential.as_openai_oauth().is_some();
            filled += momo_db::sqlx::query(
                "UPDATE provider_link \
                    SET bearer_kind = $2, bearer_last4 = $3, bearer_unsafe = $4 \
                  WHERE id = true AND credential_id = $1 AND bearer_kind IS NULL",
            )
            .bind(row.credential_id)
            .bind(link.credential.kind_label())
            .bind(if oauth {
                None
            } else {
                masked_tail(&link.bearer)
            })
            .bind(if oauth {
                !link.credential.is_present()
            } else {
                is_unsafe_secret(&link.bearer)
            })
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
        tx.commit().await?;
        Ok::<u64, momo_db::DbError>(filled)
    }
    .await;
    let chain = async {
        let mut tx = pool.begin().await?;
        let mut filled = 0;
        let missing: Vec<Uuid> = momo_db::sqlx::query_scalar(
            "SELECT id FROM provider_link_chain WHERE bearer_kind IS NULL \
              ORDER BY position LIMIT $1 FOR UPDATE",
        )
        .bind(KEY_MASK_FILL_MAX_HOPS)
        .fetch_all(&mut *tx)
        .await?;
        let rows = match missing.is_empty() {
            true => Vec::new(),
            false => read_chain(&mut tx).await?,
        };
        for row in rows.iter().filter(|row| missing.contains(&row.id)) {
            let Ok(entry) = decrypt_chain_entry_for_vault(row, &reader) else {
                continue;
            };
            let anthropic =
                row.provider_format.as_deref() == Some(ProviderFormat::Anthropic.as_str());
            filled += momo_db::sqlx::query(
                "UPDATE provider_link_chain SET bearer_kind = $2, bearer_last4 = $3 \
                  WHERE id = $1 AND bearer_kind IS NULL",
            )
            .bind(row.id)
            .bind(if anthropic { "anthropic-key" } else { "bearer" })
            .bind(masked_tail(&entry.bearer))
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
        tx.commit().await?;
        Ok::<u64, momo_db::DbError>(filled)
    }
    .await;
    Ok(link? + chain?)
}

#[allow(clippy::too_many_arguments)]
async fn execute_personal_assigned(
    state: &VaultSealDoorState,
    installation_id: &str,
    master_key: &str,
    audit: &momo_settings::SealAuditContext,
    workspace_id: Uuid,
    owner_member_id: Uuid,
    credential_row_id: Uuid,
    provider: &str,
    allowed_destination: String,
    label: Option<String>,
    plaintext: momo_settings::SealPlaintext,
    replace_link_id: Option<Uuid>,
) -> Result<ModelVaultSealResponse, (StatusCode, SealErrorBody)> {
    let format = ProviderFormat::from_label(Some(provider)).ok_or_else(|| {
        err_response(
            StatusCode::BAD_REQUEST,
            "invalid_seal_binding",
            "invalid provider",
        )
    })?;
    let raw = plaintext
        .expose()
        .map_err(|_| {
            err_response(
                StatusCode::BAD_REQUEST,
                "invalid_seal_plaintext",
                "invalid plaintext",
            )
        })?
        .trim();
    let credential = match format {
        ProviderFormat::Openai => LinkCredential::Bearer(raw.to_string()),
        ProviderFormat::Anthropic => LinkCredential::AnthropicKey(raw.to_string()),
    };
    let bearer_last4 = masked_tail(raw);
    let fingerprint = key_fingerprint(raw, master_key);
    let candidate_fingerprints =
        collect_candidate_fingerprints(raw, master_key, &state.previous_master_keys);
    let has_previous_masters = state
        .previous_master_keys
        .iter()
        .any(|m| !m.trim().is_empty());
    let normalized_label = label
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);

    enum PersonalSealed {
        Legacy(Vec<u8>),
        EnvelopeV2(SealedModelEnvelope),
    }

    state.seal_count.fetch_add(1, Ordering::SeqCst);
    let (sealed, columns_meta) = if state.model_vault.new_envelope_write_enabled {
        let active_key = state
            .model_vault
            .active_master_key(master_key)
            .map_err(|_| {
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "seal_failed",
                    "vault key error",
                )
            })?;
        let binding = ModelVaultBinding {
            installation_id: installation_id.to_string(),
            purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
            credential_row_id,
            provider: format.as_str().to_string(),
            allowed_destination: allowed_destination.clone(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Personal {
                workspace_id,
                owner_member_id,
            },
        };
        let env =
            seal_v2(&credential.to_sealed_plaintext(), &binding, &active_key).map_err(|_| {
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "seal_failed",
                    "v2 personal seal failed",
                )
            })?;
        let cols = ModelEnvelopeColumns {
            envelope_format: env.format,
            body_generation: Some(env.body_generation),
            wrap_generation: Some(env.wrap_generation),
            master_key_ref: Some(env.master_key_ref.clone()),
            sealed_envelope: None,
        };
        (PersonalSealed::EnvelopeV2(env), cols)
    } else {
        let ct = seal_bearer(&credential.to_sealed_plaintext(), master_key).map_err(|_| {
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "seal_failed",
                "legacy personal seal failed",
            )
        })?;
        (
            PersonalSealed::Legacy(ct),
            ModelEnvelopeColumns::legacy_unmigrated(),
        )
    };
    drop(credential);
    drop(plaintext);

    let mut epoch_guard = match state.epoch_ledger_path.as_deref() {
        Some(_) => Some(
            acquire_vault_epoch_lock(&state.pool)
                .await
                .map_err(map_epoch_ledger_error)?,
        ),
        None => None,
    };

    let tx_result = async {
        let mut tx = match epoch_guard.as_mut() {
            Some(guard) => guard.begin().await.map_err(map_epoch_ledger_error)?,
            None => state.pool.begin().await.map_err(|_| {
                tracing::error!(
                    "model vault seal failed to begin DB transaction (personal_assigned)"
                );
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "database transaction failed",
                )
            })?,
        };
        let prepared_epoch = match state.epoch_ledger_path.as_deref() {
            Some(path) => Some(
                prepare_vault_epoch_in_tx(&mut tx, path, installation_id)
                    .await
                    .map_err(map_epoch_ledger_error)?,
            ),
            None => None,
        };

        acquire_cutover_lock_in_tx(&mut tx).await?;
        momo_db::sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(workspace_id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(|_| {
                tracing::error!("model vault seal failed to bind app.workspace_id GUC");
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "failed to bind workspace",
                )
            })?;
        check_write_allowed_in_tx(state, &mut tx).await?;

        if state.model_vault.new_envelope_write_enabled {
            match check_personal_issue_fingerprints_precomputed_in_tx(
                &mut tx,
                &candidate_fingerprints,
                &state.model_vault.master_key_ref,
                state.model_vault.wrap_generation,
                has_previous_masters,
                replace_link_id,
            )
            .await
            {
                Ok(()) => {}
                Err(Ok(FingerprintReconcileBlocked::PreviousMasterRequired)) => {
                    return Err(err_response(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "model_vault_fingerprint_reconcile_required",
                        "previous master keys are required to compare fingerprints across mixed generations",
                    ));
                }
                Err(Ok(FingerprintReconcileBlocked::DuplicateFingerprint)) => {
                    return Err(err_response(
                        StatusCode::CONFLICT,
                        "personal_key_already_attached",
                        "this key is already attached to a member; one key belongs to one member",
                    ));
                }
                Err(Err(_)) => {
                    return Err(err_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "db_error",
                        "fingerprint check failed",
                    ));
                }
            }
        }

        if let Some(old_link_id) = replace_link_id {
            let target_revoked: Option<bool> = momo_db::sqlx::query_scalar(
                "SELECT revoked_at IS NOT NULL FROM personal_provider_link \
                  WHERE workspace_id = $1 AND id = $2 AND owner_member_id = $3 FOR UPDATE",
            )
            .bind(workspace_id)
            .bind(old_link_id)
            .bind(owner_member_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| {
                err_response(StatusCode::INTERNAL_SERVER_ERROR, "db_error", "lock failed")
            })?;
            if target_revoked != Some(false) {
                return Err(err_response(
                    StatusCode::CONFLICT,
                    "personal_key_revoked",
                    "personal key was revoked before replacement",
                ));
            }
            match revoke_personal_link_in_tx(
                &mut tx,
                workspace_id,
                old_link_id,
                audit.actor_member_id,
            )
            .await
            .map_err(|_| {
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "failed to revoke prior personal key",
                )
            })? {
                RevokeOutcome::Revoked(revoked_info) => {
                    write_audit(
                        &mut tx,
                        &AuditEntry::new(workspace_id, PERSONAL_LINK_REVOKED_ACTION)
                            .by(audit.actor_member_id)
                            .about(revoked_info.owner_member_id)
                            .target("personal_provider_link", revoked_info.id)
                            .via_token(audit.via_token_id)
                            .with_schema(
                                PERSONAL_LINK_AUDIT_SCHEMA,
                                json!({
                                    "link_id": revoked_info.id.to_string(),
                                    "owner_member_id": revoked_info.owner_member_id.to_string(),
                                    "format": revoked_info.format,
                                    "endpoint_label": redacted_endpoint_label(&revoked_info.base_url),
                                    "has_label": revoked_info.label.is_some(),
                                    "replaced_by_link_id": credential_row_id.to_string(),
                                }),
                            ),
                    )
                    .await
                    .map_err(|_| {
                        tracing::error!(
                            "model vault seal failed to write personal key revocation audit row"
                        );
                        err_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "audit_error",
                            "failed to record audit row",
                        )
                    })?;
                }
                RevokeOutcome::NotFound | RevokeOutcome::AlreadyRevoked(_) => {
                    return Err(err_response(
                        StatusCode::CONFLICT,
                        "personal_key_revoked",
                        "personal key was revoked before replacement",
                    ));
                }
            }
        }

        let previous_base_url = last_revoked_base_url_in_tx(&mut tx, workspace_id, owner_member_id)
            .await
            .map_err(|_| {
                tracing::error!(
                    "model vault seal failed to read previous revoked personal key origin"
                );
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "failed to read prior key",
                )
            })?;

        let outcome = match sealed {
            PersonalSealed::Legacy(ciphertext) => {
                issue_personal_link_with_id_in_tx(
                    &mut tx,
                    workspace_id,
                    Some(credential_row_id),
                    &NewPersonalLink {
                        owner_member_id,
                        format,
                        base_url: &allowed_destination,
                        bearer_ciphertext: &ciphertext,
                        key_fingerprint: &fingerprint,
                        label: normalized_label.as_deref(),
                        issued_by: audit.actor_member_id,
                    },
                )
                .await
            }
            PersonalSealed::EnvelopeV2(envelope) => {
                record_v2_cutover_in_tx(&mut tx).await?;
                issue_personal_link_envelope_in_tx(
                    &mut tx,
                    workspace_id,
                    &NewPersonalLinkEnvelope {
                        link_id: credential_row_id,
                        owner_member_id,
                        format,
                        base_url: &allowed_destination,
                        envelope: &envelope,
                        key_fingerprint: &fingerprint,
                        label: normalized_label.as_deref(),
                        issued_by: audit.actor_member_id,
                    },
                )
                .await
            }
        }
        .map_err(|_| {
            tracing::error!("model vault seal failed to insert personal_provider_link row");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to store personal key",
            )
        })?;

        let info: PersonalLinkInfo = match outcome {
            IssueOutcome::Issued(info) => info,
            IssueOutcome::OwnerNotHuman => {
                return Err(err_response(
                    StatusCode::BAD_REQUEST,
                    "owner_not_human",
                    "ownerMemberId must reference an active human in this workspace",
                ));
            }
            IssueOutcome::OwnerHasActiveKey => {
                return Err(err_response(
                    StatusCode::CONFLICT,
                    "personal_key_owner_has_active_key",
                    "this member already has an active personal key; revoke it first",
                ));
            }
            IssueOutcome::KeyAlreadyAttached => {
                return Err(err_response(
                    StatusCode::CONFLICT,
                    "personal_key_already_attached",
                    "this key is already attached to a member; one key belongs to one member",
                ));
            }
        };

        let endpoint_label = redacted_endpoint_label(&info.base_url);
        let mut detail = json!({
            "link_id": info.id.to_string(),
            "owner_member_id": info.owner_member_id.to_string(),
            "format": info.format,
            "endpoint_label": endpoint_label,
            "has_label": info.label.is_some(),
        });
        if let Some(previous) =
            previous_base_url.filter(|previous| !same_origin(previous, &info.base_url))
        {
            detail["origin_changed_from"] = json!(redacted_endpoint_label(&previous));
        }

        write_audit(
            &mut tx,
            &AuditEntry::new(workspace_id, PERSONAL_LINK_ISSUED_ACTION)
                .by(audit.actor_member_id)
                .about(owner_member_id)
                .target("personal_provider_link", info.id)
                .via_token(audit.via_token_id)
                .with_schema(PERSONAL_LINK_AUDIT_SCHEMA, detail),
        )
        .await
        .map_err(|_| {
            tracing::error!("model vault seal failed to write personal key audit row");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "audit_error",
                "failed to record audit row",
            )
        })?;

        let staged_epoch = match prepared_epoch {
            Some(prepared) => {
                let event = match replace_link_id {
                    Some(old_id) => VaultRevocationEvent::PersonalKey(old_id),
                    None => VaultRevocationEvent::EpochBumpOnly,
                };
                Some(
                    prepared
                        .stage_in_tx(&mut tx, &[event])
                        .await
                        .map_err(map_epoch_ledger_error)?,
                )
            }
            None => None,
        };

        tx.commit().await.map_err(|_| {
            tracing::error!("model vault seal failed to commit personal key transaction");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to commit transaction",
            )
        })?;

        if let Some(staged) = staged_epoch {
            staged.finalize().map_err(map_epoch_ledger_error)?;
        }
        Ok((info, endpoint_label))
    }
    .await;

    if let Some(guard) = epoch_guard {
        guard.unlock().await;
    }

    let (info, endpoint_label) = tx_result?;

    Ok(ModelVaultSealResponse::PersonalAssigned(
        SealedPersonalAssignedResult {
            reference: ref_from_columns(info.id, &columns_meta),
            owner_member_id: info.owner_member_id,
            format: info.format,
            base_url: info.base_url,
            endpoint_label,
            label: info.label,
            status: if info.revoked_at_ms.is_some() {
                "revoked".to_string()
            } else {
                "active".to_string()
            },
            issued_by: info.issued_by,
            issued_at_ms: info.issued_at_ms,
            revoked_at_ms: info.revoked_at_ms,
            bearer_configured: true,
            bearer_last4,
        },
    ))
}

#[allow(clippy::too_many_arguments)]
async fn execute_workspace_team(
    state: &VaultSealDoorState,
    installation_id: &str,
    master_key: &str,
    audit: &momo_settings::SealAuditContext,
    workspace_id: Uuid,
    credential_row_id: Uuid,
    slot_kind: WorkspaceTeamSlotKind,
    position: i32,
    provider: &str,
    provider_format: &str,
    allowed_destination: String,
    _is_direct_url: bool,
    billing_org: &str,
    allowed_models: Vec<String>,
    pricing_version: Option<String>,
    usage_flags: KeyUsageFlags,
    idempotency_key: Option<String>,
    plaintext: momo_settings::SealPlaintext,
) -> Result<ModelVaultSealResponse, (StatusCode, SealErrorBody)> {
    let provider_id = WorkspaceTeamProviderId::parse(provider).ok_or_else(|| {
        err_response(
            StatusCode::BAD_REQUEST,
            "invalid_seal_binding",
            "invalid provider",
        )
    })?;
    let format = ProviderFormat::from_label(Some(provider_format)).ok_or_else(|| {
        err_response(
            StatusCode::BAD_REQUEST,
            "invalid_seal_binding",
            "invalid providerFormat",
        )
    })?;
    let position = validate_workspace_team_slot(slot_kind, Some(position)).map_err(|_| {
        err_response(
            StatusCode::BAD_REQUEST,
            "invalid_seal_binding",
            "invalid slot or position",
        )
    })?;
    // Re-validate strictly at the sealer boundary with zero local/operator exemptions.
    let validated_dest = validate_workspace_team_destination(
        &allowed_destination,
        provider_id,
        &EgressPolicy::default(),
    )
    .map_err(|_| {
        err_response(
            StatusCode::BAD_REQUEST,
            "workspace_team_key_invalid_destination",
            "destination must be a public HTTPS URL",
        )
    })?;
    let billing_org = normalize_billing_org(billing_org).map_err(|_| {
        err_response(
            StatusCode::BAD_REQUEST,
            "invalid_seal_binding",
            "invalid billingOrg",
        )
    })?;
    let allowed_models = normalize_allowed_models(&allowed_models).map_err(|_| {
        err_response(
            StatusCode::BAD_REQUEST,
            "invalid_seal_binding",
            "invalid allowedModels",
        )
    })?;
    let pricing_version = normalize_pricing_version(pricing_version.as_deref()).map_err(|_| {
        err_response(
            StatusCode::BAD_REQUEST,
            "invalid_seal_binding",
            "invalid pricingVersion",
        )
    })?;
    let idempotency_key = normalize_idempotency_key(idempotency_key.as_deref()).map_err(|_| {
        err_response(
            StatusCode::BAD_REQUEST,
            "invalid_seal_binding",
            "invalid idempotencyKey",
        )
    })?;

    let raw = plaintext
        .expose()
        .map_err(|_| {
            err_response(
                StatusCode::BAD_REQUEST,
                "invalid_seal_plaintext",
                "invalid plaintext",
            )
        })?
        .trim();
    let credential = match format {
        ProviderFormat::Openai => LinkCredential::Bearer(raw.to_string()),
        ProviderFormat::Anthropic => LinkCredential::AnthropicKey(raw.to_string()),
    };
    let bearer_last4 = masked_tail(credential.presentable_bearer());
    let bearer_unsafe = is_unsafe_secret(credential.presentable_bearer());
    let bearer_kind = credential.kind_label().to_string();

    state.seal_count.fetch_add(1, Ordering::SeqCst);
    let active_key = state
        .model_vault
        .active_master_key(master_key)
        .map_err(|_| {
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "seal_failed",
                "vault key error",
            )
        })?;
    let binding = ModelVaultBinding {
        installation_id: installation_id.to_string(),
        purpose: slot_kind.vault_purpose(),
        credential_row_id,
        provider: format.as_str().to_string(),
        allowed_destination: validated_dest.base_url.clone(),
        envelope_format: MODEL_ENVELOPE_VERSION_V2,
        body_generation: 1,
        scope: ModelCredentialScope::Workspace { workspace_id },
    };
    let sealed =
        seal_v2(&credential.to_sealed_plaintext(), &binding, &active_key).map_err(|_| {
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "seal_failed",
                "v2 seal failed",
            )
        })?;
    drop(credential);
    drop(plaintext);

    let row_input = NewWorkspaceTeamKeyRow {
        id: credential_row_id,
        workspace_id,
        slot_kind,
        position,
        provider: provider_id.as_str().to_string(),
        provider_format: format.as_str().to_string(),
        base_url: validated_dest.base_url,
        is_direct_url: validated_dest.is_direct_url,
        billing_org,
        allowed_models,
        pricing_version,
        usage_flags,
        envelope_format: sealed.format,
        body_generation: sealed.body_generation as i32,
        wrap_generation: sealed.wrap_generation as i32,
        master_key_ref: sealed.master_key_ref,
        sealed_envelope: sealed.bytes,
        bearer_kind,
        bearer_last4,
        bearer_unsafe,
        idempotency_key,
        actor_member_id: audit.actor_member_id,
        via_token_id: audit.via_token_id,
    };

    let mut epoch_guard = match state.epoch_ledger_path.as_deref() {
        Some(_) => Some(
            acquire_vault_epoch_lock(&state.pool)
                .await
                .map_err(map_epoch_ledger_error)?,
        ),
        None => None,
    };

    let result = async {
        let mut tx = match epoch_guard.as_mut() {
            Some(guard) => guard.begin().await.map_err(map_epoch_ledger_error)?,
            None => state.pool.begin().await.map_err(|_| {
                tracing::error!("model vault seal failed to begin DB transaction (workspace_team)");
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "database transaction failed",
                )
            })?,
        };
        let prepared_epoch = match state.epoch_ledger_path.as_deref() {
            Some(path) => Some(
                prepare_vault_epoch_in_tx(&mut tx, path, installation_id)
                    .await
                    .map_err(map_epoch_ledger_error)?,
            ),
            None => None,
        };

        let outcome =
            momo_db::run_as_worker_workspace_key_in_tx(&mut tx, workspace_id, move |conn| {
                Box::pin(
                    async move { insert_workspace_team_key_in_worker_tx(conn, &row_input).await },
                )
            })
            .await
            .map_err(|_| {
                tracing::error!("model vault seal failed to persist workspace team key");
                err_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "db_error",
                    "failed to persist workspace team key",
                )
            })?;

        let (meta, created, staged_epoch) = match outcome {
            WorkspaceTeamKeyCreateOutcome::Created(meta) => {
                let staged = match prepared_epoch {
                    Some(prepared) => Some(
                        prepared
                            .stage_in_tx(&mut tx, &[VaultRevocationEvent::EpochBumpOnly])
                            .await
                            .map_err(map_epoch_ledger_error)?,
                    ),
                    None => None,
                };
                (meta, true, staged)
            }
            WorkspaceTeamKeyCreateOutcome::IdempotentReplay(meta) => (meta, false, None),
            WorkspaceTeamKeyCreateOutcome::ForbiddenNotWorkspaceAdmin => {
                return Err(err_response(
                    StatusCode::FORBIDDEN,
                    "workspace_admin_required",
                    "active human workspace owner or admin required",
                ));
            }
            WorkspaceTeamKeyCreateOutcome::SlotConflict => {
                return Err(err_response(
                    StatusCode::CONFLICT,
                    "workspace_team_key_registration_rejected",
                    "registration rejected",
                ));
            }
        };

        tx.commit().await.map_err(|_| {
            tracing::error!("model vault seal failed to commit workspace_team transaction");
            err_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "db_error",
                "failed to commit transaction",
            )
        })?;
        if let Some(staged) = staged_epoch {
            staged.finalize().map_err(map_epoch_ledger_error)?;
        }
        Ok((meta, created))
    }
    .await;

    if let Some(guard) = epoch_guard {
        guard.unlock().await;
    }

    let (meta, created) = result?;
    Ok(ModelVaultSealResponse::WorkspaceTeam(
        sealed_workspace_team_result_from_meta(meta, created),
    ))
}

fn sealed_workspace_team_result_from_meta(
    meta: WorkspaceTeamKeyMeta,
    created: bool,
) -> SealedWorkspaceTeamResult {
    let endpoint_label = meta.endpoint_label();
    let host = meta.host();
    let status = if meta.revoked_at.is_some() {
        "revoked".to_string()
    } else {
        "active".to_string()
    };
    let created_at_ms = meta.created_at.timestamp_millis();
    let updated_at_ms = meta.updated_at.timestamp_millis();
    let revoked_at_ms = meta.revoked_at.map(|ts| ts.timestamp_millis());
    SealedWorkspaceTeamResult {
        reference: SealedCredentialRef {
            credential_row_id: meta.id,
            envelope_format: meta.envelope_format,
            body_generation: Some(meta.body_generation),
            wrap_generation: Some(meta.wrap_generation),
            master_key_ref: Some(meta.master_key_ref),
        },
        workspace_id: meta.workspace_id,
        slot_kind: meta.slot_kind,
        position: meta.position,
        provider: meta.provider,
        provider_format: meta.provider_format,
        endpoint_label,
        host,
        is_direct_url: meta.is_direct_url,
        billing_org: meta.billing_org,
        allowed_models: meta.allowed_models,
        pricing_version: meta.pricing_version,
        key_source: meta.key_source,
        use_team_agent_reply: meta.usage_flags.team_agent_reply,
        use_automated_work: meta.usage_flags.automated_work,
        use_voice_transcription: meta.usage_flags.voice_transcription,
        enabled: meta.enabled,
        bearer_configured: true,
        bearer_last4: meta.bearer_last4,
        revision: meta.revision,
        status,
        created,
        created_at_ms,
        updated_at_ms,
        revoked_at_ms,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_settings::{generate_seal_nonce, sign_seal_request, SealAuditContext, SealPlaintext};

    const AUTH_KEY: &str = "11223344556677889900aabbccddeeff1122334455667788";
    const WRONG_KEY: &str = "ffeeddccbbaa00998877665544332211ffeeddccbbaa0099";
    const MASTER_KEY: &str = "master-key-distinct-from-internal-auth-key-6665";
    const INST_ID: &str = "inst-door-unit-6665";
    const FIXED_NOW: i64 = 1_765_100_000;

    fn lazy_pool() -> PgPool {
        momo_db::sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://momo_worker:pw@127.0.0.1:1/unused")
            .expect("lazy pool")
    }

    fn door_state() -> VaultSealDoorState {
        VaultSealDoorState::new(
            lazy_pool(),
            Some(MASTER_KEY.to_string()),
            ModelVaultConfig {
                new_envelope_write_enabled: false,
                installation_id: Some(INST_ID.to_string()),
                master_key_ref: "master-v1".to_string(),
                wrap_generation: 1,
            },
            Some(AUTH_KEY.to_string()),
        )
        .with_clock(Arc::new(|| FIXED_NOW))
    }

    fn signed_headers(auth: &SealRequestAuthHeaders) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            HeaderName::from_static("content-type"),
            HeaderValue::from_static("application/json"),
        );
        h.insert(
            HeaderName::from_static(VAULT_SEAL_TS_HEADER),
            HeaderValue::from_str(&auth.timestamp_secs.to_string()).unwrap(),
        );
        h.insert(
            HeaderName::from_static(VAULT_SEAL_EXP_HEADER),
            HeaderValue::from_str(&auth.expires_at_secs.to_string()).unwrap(),
        );
        h.insert(
            HeaderName::from_static(VAULT_SEAL_NONCE_HEADER),
            HeaderValue::from_str(&auth.nonce).unwrap(),
        );
        h.insert(
            HeaderName::from_static(VAULT_SEAL_INSTANCE_HEADER),
            HeaderValue::from_str(&auth.installation_id).unwrap(),
        );
        h.insert(
            HeaderName::from_static(VAULT_SEAL_SIG_HEADER),
            HeaderValue::from_str(&auth.signature_hex).unwrap(),
        );
        h
    }

    async fn call_door(
        state: &VaultSealDoorState,
        headers: HeaderMap,
        body: Vec<u8>,
    ) -> (u16, String) {
        let res = handle_seal(State(state.clone()), headers, Bytes::from(body)).await;
        let status = res.status().as_u16();
        let bytes = axum::body::to_bytes(res.into_body(), 1024 * 1024)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&bytes).into_owned())
    }

    fn primary_req(inst: &str, ws: Option<Uuid>, owner: Option<Uuid>) -> ModelVaultSealRequest {
        ModelVaultSealRequest {
            installation_id: inst.to_string(),
            list: None,
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            workspace_id: ws,
            owner_member_id: owner,
            audit: SealAuditContext {
                audit_workspace_id: Uuid::from_u128(1),
                actor_member_id: Uuid::from_u128(2),
                via_token_id: None,
            },
            payload: SealPayload::TeamPrimary {
                credential_row_id: Uuid::from_u128(3),
                provider: "openai".to_string(),
                allowed_destination: "https://api.openai.com/v1".to_string(),
                mode: "external-hermes".to_string(),
                plaintext: SealPlaintext::new("sk-CANARY_DOOR_UNIT_6665"),
                expected_updated_at_ms: None,
            },
        }
    }

    #[test]
    fn probe_key_timing_requires_opt_in_for_strict_legacy_apis() {
        let reply: momo_settings::ModelVaultProbeResponse = serde_json::from_value(serde_json::json!({
            "entries": [{
                "position": 0, "source": "provider_link", "mode": "external-hermes",
                "endpointLabel": "openrouter.ai", "enabled": true, "ok": true, "disposition": "ok",
                "probe": {"outcome": "ok", "method": "key", "latencyMs": 1, "probedAtMs": 2,
                    "cached": false, "credit": {"limit": 5.0, "usage": 1.0, "limitRemaining": 4.0,
                        "limitReset": "weekly", "expiresAtMs": 123}}
            }]
        })).unwrap();
        let mut headers = HeaderMap::new();
        let old = encode_probe_reply(&headers, reply.clone()).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&old).unwrap();
        assert_eq!(
            value["entries"][0]["probe"]["credit"],
            serde_json::json!({
                "limit": 5.0, "usage": 1.0, "limitRemaining": 4.0
            })
        );
        let legacy: momo_settings::ModelVaultProbeResponse = serde_json::from_slice(&old).unwrap();
        assert_eq!(serde_json::to_value(legacy).unwrap(), value);
        headers.insert(
            momo_settings::model_vault_probe::KEY_TIMING_HEADER,
            "1".parse().unwrap(),
        );
        let new = encode_probe_reply(&headers, reply).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&new).unwrap();
        let credit = &value["entries"][0]["probe"]["credit"];
        assert_eq!(credit["limitReset"], "weekly");
        assert_eq!(credit["expiresAtMs"], 123);
    }

    #[tokio::test]
    async fn door_rejects_four_auth_failures_and_scope_mismatches_with_zero_seals_and_zero_canary_leak(
    ) {
        use tracing::field::{Field, Visit};
        use tracing::Subscriber;

        #[derive(Default)]
        struct Capture(Arc<Mutex<String>>);
        struct FieldBuf<'a>(&'a mut String);
        impl Visit for FieldBuf<'_> {
            fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
                use std::fmt::Write as _;
                let _ = write!(self.0, "{}={:?} ", field.name(), value);
            }
        }
        impl Subscriber for Capture {
            fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
                true
            }
            fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
                tracing::span::Id::from_u64(1)
            }
            fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
            fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
            fn event(&self, event: &tracing::Event<'_>) {
                let mut guard = self.0.lock().unwrap_or_else(|p| p.into_inner());
                event.record(&mut FieldBuf(&mut guard));
                guard.push('\n');
            }
            fn enter(&self, _: &tracing::span::Id) {}
            fn exit(&self, _: &tracing::span::Id) {}
        }

        let captured = Arc::new(Mutex::new(String::new()));
        let _guard = tracing::subscriber::set_default(Capture(Arc::clone(&captured)));

        let state = door_state();
        let good_body = serde_json::to_vec(&primary_req(INST_ID, None, None)).unwrap();

        // 1. Missing auth headers -> 401, 0 seals.
        let mut missing_headers = HeaderMap::new();
        missing_headers.insert(
            HeaderName::from_static("content-type"),
            HeaderValue::from_static("application/json"),
        );
        let (st_missing, t_missing) = call_door(&state, missing_headers, good_body.clone()).await;
        assert_eq!(st_missing, 401);
        assert!(!t_missing.contains("CANARY_DOOR_UNIT_6665"));
        assert_eq!(state.seal_count(), 0);

        // 2. Wrong auth key -> 401, 0 seals.
        let nonce2 = generate_seal_nonce().unwrap();
        let h_wrong = sign_seal_request(
            WRONG_KEY,
            "POST",
            MODEL_VAULT_SEAL_PATH,
            FIXED_NOW,
            FIXED_NOW + 30,
            &nonce2,
            INST_ID,
            &good_body,
        );
        let (st_wrong, t_wrong) =
            call_door(&state, signed_headers(&h_wrong), good_body.clone()).await;
        assert_eq!(st_wrong, 401);
        assert!(!t_wrong.contains("CANARY_DOOR_UNIT_6665"));
        assert_eq!(state.seal_count(), 0);

        // 3. Expired request -> 401, 0 seals.
        let nonce3 = generate_seal_nonce().unwrap();
        let h_exp = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_SEAL_PATH,
            FIXED_NOW - 60,
            FIXED_NOW - 1,
            &nonce3,
            INST_ID,
            &good_body,
        );
        let (st_exp, t_exp) = call_door(&state, signed_headers(&h_exp), good_body.clone()).await;
        assert_eq!(st_exp, 401);
        assert!(!t_exp.contains("CANARY_DOOR_UNIT_6665"));
        assert_eq!(state.seal_count(), 0);

        // 4. Other installation_id (even validly signed for that other id) -> 403, 0 seals.
        let other_body = serde_json::to_vec(&primary_req("inst-other", None, None)).unwrap();
        let nonce4 = generate_seal_nonce().unwrap();
        let h_inst = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_SEAL_PATH,
            FIXED_NOW,
            FIXED_NOW + 30,
            &nonce4,
            "inst-other",
            &other_body,
        );
        let (st_inst, t_inst) = call_door(&state, signed_headers(&h_inst), other_body).await;
        assert_eq!(st_inst, 403);
        assert!(t_inst.contains("installation_id_mismatch"), "{t_inst}");
        assert!(!t_inst.contains("CANARY_DOOR_UNIT_6665"));
        assert_eq!(state.seal_count(), 0);

        // 5. Purpose/scope mismatches with VALID auth -> 400 scope_purpose_mismatch, 0 seals.
        let bad_scope_cases = [
            primary_req(INST_ID, Some(Uuid::from_u128(10)), None),
            primary_req(INST_ID, None, Some(Uuid::from_u128(20))),
            ModelVaultSealRequest {
                installation_id: INST_ID.to_string(),
                list: None,
                purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
                workspace_id: Some(Uuid::from_u128(1)),
                owner_member_id: None,
                audit: SealAuditContext {
                    audit_workspace_id: Uuid::from_u128(1),
                    actor_member_id: Uuid::from_u128(2),
                    via_token_id: None,
                },
                payload: SealPayload::PersonalAssigned {
                    credential_row_id: Uuid::from_u128(3),
                    provider: "openai".to_string(),
                    allowed_destination: "https://api.openai.com/v1".to_string(),
                    label: None,
                    plaintext: SealPlaintext::new("sk-CANARY_DOOR_UNIT_6665"),
                    replace_link_id: None,
                },
            },
        ];
        let mut last_nonce = None;
        for bad in bad_scope_cases {
            let body = serde_json::to_vec(&bad).unwrap();
            let nonce = generate_seal_nonce().unwrap();
            let h = sign_seal_request(
                AUTH_KEY,
                "POST",
                MODEL_VAULT_SEAL_PATH,
                FIXED_NOW,
                FIXED_NOW + 30,
                &nonce,
                INST_ID,
                &body,
            );
            let (status, text) = call_door(&state, signed_headers(&h), body.clone()).await;
            assert_eq!(status, 400);
            assert!(text.contains("scope_purpose_mismatch"), "{text}");
            assert!(!text.contains("CANARY_DOOR_UNIT_6665"), "{text}");
            assert_eq!(state.seal_count(), 0);
            last_nonce = Some((h, body));
        }

        // 6. Replaying a previously accepted nonce -> 401, 0 seals.
        let (replayed_headers, replayed_body) = last_nonce.unwrap();
        let (st_replay, t_replay) =
            call_door(&state, signed_headers(&replayed_headers), replayed_body).await;
        assert_eq!(st_replay, 401);
        assert!(!t_replay.contains("CANARY_DOOR_UNIT_6665"));
        assert_eq!(state.seal_count(), 0);

        let logs = captured.lock().unwrap_or_else(|p| p.into_inner()).clone();
        assert!(
            !logs.is_empty(),
            "auth rejections must emit diagnostic logs"
        );
        for secret in ["CANARY_DOOR_UNIT_6665", AUTH_KEY, WRONG_KEY, MASTER_KEY] {
            assert!(
                !logs.contains(secret),
                "worker seal door log leaked secret `{secret}`: {logs}"
            );
        }
    }

    /// #7223 review r1: a replay table still full of unexpired nonces refuses a new one instead of
    /// forgetting a valid one (whose request could then be replayed), and the photo path has a
    /// table of its own, so asking which company never crowds out the seal path.
    #[tokio::test]
    async fn a_full_replay_table_refuses_and_never_forgets_a_valid_nonce() {
        let state = door_state();
        let now = FIXED_NOW;
        for i in 0..MAX_REPLAY_ENTRIES {
            assert_eq!(
                state.record_nonce(MODEL_VAULT_SEAL_PATH, &format!("seal-{i}"), now + 30, now),
                NonceVerdict::Fresh
            );
        }
        assert_eq!(
            state.record_nonce(MODEL_VAULT_SEAL_PATH, "seal-new", now + 30, now),
            NonceVerdict::Full,
            "a full table of valid nonces refuses"
        );
        assert_eq!(
            state.record_nonce(MODEL_VAULT_SEAL_PATH, "seal-0", now + 30, now),
            NonceVerdict::Replayed,
            "the earliest valid nonce is still remembered"
        );
        assert_eq!(
            state.record_nonce(MODEL_VAULT_PHOTO_PATH, "photo-0", now + 30, now),
            NonceVerdict::Fresh,
            "the photo path has its own table"
        );
        assert_eq!(
            state.record_nonce(MODEL_VAULT_PROBE_PATH, "probe-0", now + 30, now),
            NonceVerdict::Fresh,
            "the probe path has its own table"
        );
        assert_eq!(
            state.record_nonce(MODEL_VAULT_REVOKE_PATH, "revoke-0", now + 30, now),
            NonceVerdict::Fresh,
            "the revoke path has its own table"
        );
        let later = now + 30 + MODEL_VAULT_SEAL_MAX_CLOCK_SKEW_SECS + 1;
        assert_eq!(
            state.record_nonce(MODEL_VAULT_SEAL_PATH, "seal-new", later + 30, later),
            NonceVerdict::Fresh,
            "room comes back once the remembered nonces expire"
        );
    }

    /// #7436 Acceptance #8: the worker's probe path enforces the same internal door verification:
    /// missing signature, other installation id, replayed nonce, and workspace scope are all
    /// refused with 0 provider calls.
    #[tokio::test]
    async fn probe_door_rejects_four_negatives_with_zero_provider_calls() {
        use momo_provider_probe::{
            ProbeMethod, ProbeOutcome, ProbeReport, ProbeTarget, ProviderProbe,
        };

        struct CountingProbe(Arc<AtomicUsize>);
        #[async_trait::async_trait]
        impl ProviderProbe for CountingProbe {
            async fn probe(&self, _target: &ProbeTarget) -> ProbeReport {
                self.0.fetch_add(1, Ordering::SeqCst);
                ProbeReport {
                    outcome: ProbeOutcome::Ok,
                    reason: None,
                    method: ProbeMethod::Models,
                    http_status: Some(200),
                    latency_ms: 1,
                    model_count: Some(1),
                    model_ids: Some(vec!["m".to_string()]),
                    model_ids_truncated: false,
                    rate_limit: None,
                    retry_after_seconds: None,
                    credit: None,
                    account_credit: None,
                    account_credit_needs_management_key: false,
                }
            }
        }

        let calls = Arc::new(AtomicUsize::new(0));
        let state = door_state().with_probe(ProbeDoorDeps::new(
            Arc::new(CountingProbe(Arc::clone(&calls))),
            ProviderConfig::default(),
        ));

        let call_probe = |headers: HeaderMap, body: Vec<u8>| {
            let state = state.clone();
            async move {
                let res = handle_probe(State(state), headers, Bytes::from(body)).await;
                let status = res.status().as_u16();
                let bytes = axum::body::to_bytes(res.into_body(), 1024 * 1024)
                    .await
                    .unwrap();
                (status, String::from_utf8_lossy(&bytes).into_owned())
            }
        };

        let make_req = |inst: &str, ws: Option<Uuid>| ModelVaultProbeRequest {
            installation_id: inst.to_string(),
            workspace_id: ws,
            positions: vec![0],
            list: false,
        };
        let good_body = serde_json::to_vec(&make_req(INST_ID, None)).unwrap();
        // With a valid signature but no master, close before the DB, cache or provider.
        let mut closed = state.clone();
        closed.provider_link_master_key = None;
        let auth = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_PROBE_PATH,
            FIXED_NOW,
            FIXED_NOW + 30,
            &generate_seal_nonce().unwrap(),
            INST_ID,
            &good_body,
        );
        let res = handle_probe(
            State(closed),
            signed_headers(&auth),
            Bytes::from(good_body.clone()),
        )
        .await;
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = axum::body::to_bytes(res.into_body(), 4096).await.unwrap();
        assert!(String::from_utf8_lossy(&body).contains("model_vault_closed"));
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // 1. Missing signature / auth headers -> 401, 0 provider calls.
        let mut missing = HeaderMap::new();
        missing.insert(
            HeaderName::from_static("content-type"),
            HeaderValue::from_static("application/json"),
        );
        let (st_missing, _) = call_probe(missing, good_body.clone()).await;
        assert_eq!(st_missing, 401);
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // 2. Other installation_id -> 403 installation_id_mismatch, 0 provider calls.
        let other_body = serde_json::to_vec(&make_req("inst-other", None)).unwrap();
        let h_other = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_PROBE_PATH,
            FIXED_NOW,
            FIXED_NOW + 30,
            &generate_seal_nonce().unwrap(),
            "inst-other",
            &other_body,
        );
        let (st_other, t_other) = call_probe(signed_headers(&h_other), other_body).await;
        assert_eq!(st_other, 403);
        assert!(t_other.contains("installation_id_mismatch"), "{t_other}");
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // 3. Other workspace scope -> 400 scope_purpose_mismatch, 0 provider calls.
        let ws_body = serde_json::to_vec(&make_req(INST_ID, Some(Uuid::from_u128(42)))).unwrap();
        let h_ws = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_PROBE_PATH,
            FIXED_NOW,
            FIXED_NOW + 30,
            &generate_seal_nonce().unwrap(),
            INST_ID,
            &ws_body,
        );
        let (st_ws, t_ws) = call_probe(signed_headers(&h_ws), ws_body.clone()).await;
        assert_eq!(st_ws, 400);
        assert!(t_ws.contains("scope_purpose_mismatch"), "{t_ws}");
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // 4. Replayed nonce (reusing `h_ws` after it was accepted into `probe_nonces`) -> 401, 0 calls.
        let (st_replay, t_replay) = call_probe(signed_headers(&h_ws), ws_body).await;
        assert_eq!(st_replay, 401);
        assert!(t_replay.contains("replayed_internal_auth"), "{t_replay}");
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn check_expected_revision_rejects_revoked_and_stale_targets() {
        assert!(check_expected_revision(None, None).is_ok());
        assert!(check_expected_revision(Some(100), Some(100)).is_ok());
        let revoked = check_expected_revision(None, Some(100)).unwrap_err();
        assert_eq!(
            (revoked.0, revoked.1.code.as_str()),
            (StatusCode::CONFLICT, "credential_revoked")
        );
        let stale = check_expected_revision(Some(200), Some(100)).unwrap_err();
        assert_eq!(
            (stale.0, stale.1.code.as_str()),
            (StatusCode::CONFLICT, "credential_revision_mismatch")
        );
    }

    #[tokio::test]
    async fn handle_seal_and_revoke_fail_closed_with_zero_seals_when_epoch_gate_unreconciled() {
        let missing_ledger = std::env::temp_dir().join(format!(
            "momo-missing-door-epoch-{}.json",
            Uuid::new_v4().simple()
        ));
        let state = door_state().with_epoch_ledger_path(missing_ledger);

        let seal_body = serde_json::to_vec(&primary_req(INST_ID, None, None)).unwrap();
        let h_seal = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_SEAL_PATH,
            FIXED_NOW,
            FIXED_NOW + 30,
            &generate_seal_nonce().unwrap(),
            INST_ID,
            &seal_body,
        );
        let (st_seal, txt_seal) = call_door(&state, signed_headers(&h_seal), seal_body).await;
        assert_eq!(st_seal, 503);
        assert!(
            txt_seal.contains("model_vault_restore_sync_required"),
            "{txt_seal}"
        );
        assert_eq!(
            state.seal_count(),
            0,
            "handle_seal must block before any sealing when restore sync is required"
        );

        let revoke_req = ModelVaultRevokeRequest {
            installation_id: INST_ID.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: Uuid::from_u128(1),
                actor_member_id: Uuid::from_u128(2),
                via_token_id: None,
            },
            target: RevokeTarget::TeamPrimary,
        };
        let revoke_body = serde_json::to_vec(&revoke_req).unwrap();
        let h_revoke = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_REVOKE_PATH,
            FIXED_NOW,
            FIXED_NOW + 30,
            &generate_seal_nonce().unwrap(),
            INST_ID,
            &revoke_body,
        );
        let res = handle_revoke(
            State(state.clone()),
            signed_headers(&h_revoke),
            Bytes::from(revoke_body),
        )
        .await;
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        let res_bytes = axum::body::to_bytes(res.into_body(), 4096).await.unwrap();
        let res_text = String::from_utf8_lossy(&res_bytes);
        assert!(
            res_text.contains("model_vault_restore_sync_required"),
            "{res_text}"
        );
    }

    #[tokio::test]
    async fn revoke_door_rejects_auth_and_scope_failures() {
        let state = door_state();
        let ws = Uuid::from_u128(10);
        let actor = Uuid::from_u128(20);
        let link = Uuid::from_u128(30);

        let call_revoke = |headers: HeaderMap, body: Vec<u8>| {
            let state = state.clone();
            async move {
                let res = handle_revoke(State(state), headers, Bytes::from(body)).await;
                let status = res.status().as_u16();
                let bytes = axum::body::to_bytes(res.into_body(), 1024 * 1024)
                    .await
                    .unwrap();
                (status, String::from_utf8_lossy(&bytes).into_owned())
            }
        };

        let good_body = serde_json::to_vec(&ModelVaultRevokeRequest {
            installation_id: INST_ID.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: ws,
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::PersonalAssigned {
                workspace_id: ws,
                link_id: link,
            },
        })
        .unwrap();

        // 1. Missing auth headers -> 401.
        let (st_missing, _) = call_revoke(HeaderMap::new(), good_body.clone()).await;
        assert_eq!(st_missing, 401);

        // 2. Wrong installation_id -> 403 installation_id_mismatch.
        let other_body = serde_json::to_vec(&ModelVaultRevokeRequest {
            installation_id: "inst-other".to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: ws,
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::TeamPrimary,
        })
        .unwrap();
        let h_other = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_REVOKE_PATH,
            FIXED_NOW,
            FIXED_NOW + 30,
            &generate_seal_nonce().unwrap(),
            "inst-other",
            &other_body,
        );
        let (st_other, txt_other) = call_revoke(signed_headers(&h_other), other_body).await;
        assert_eq!(st_other, 403);
        assert!(
            txt_other.contains("installation_id_mismatch"),
            "{txt_other}"
        );

        // 3. Cross-workspace scope mismatch -> 400 scope_purpose_mismatch.
        let mismatch_body = serde_json::to_vec(&ModelVaultRevokeRequest {
            installation_id: INST_ID.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: Uuid::from_u128(99),
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::PersonalAssigned {
                workspace_id: ws,
                link_id: link,
            },
        })
        .unwrap();
        let h_mis = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_REVOKE_PATH,
            FIXED_NOW,
            FIXED_NOW + 30,
            &generate_seal_nonce().unwrap(),
            INST_ID,
            &mismatch_body,
        );
        let (st_mis, txt_mis) = call_revoke(signed_headers(&h_mis), mismatch_body.clone()).await;
        assert_eq!(st_mis, 400);
        assert!(txt_mis.contains("scope_purpose_mismatch"), "{txt_mis}");

        // 4. Replayed nonce -> 401.
        let (st_replay, txt_replay) = call_revoke(signed_headers(&h_mis), mismatch_body).await;
        assert_eq!(st_replay, 401);
        assert!(
            txt_replay.contains("replayed_internal_auth"),
            "{txt_replay}"
        );

        // 5. Cross-workspace `WorkspaceTeam` revoke -> 400 scope_purpose_mismatch (#7852).
        let ws_mismatch_body = serde_json::to_vec(&ModelVaultRevokeRequest {
            installation_id: INST_ID.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: Uuid::from_u128(99),
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::WorkspaceTeam {
                workspace_id: ws,
                key_id: link,
            },
        })
        .unwrap();
        let h_ws_mis = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_REVOKE_PATH,
            FIXED_NOW,
            FIXED_NOW + 30,
            &generate_seal_nonce().unwrap(),
            INST_ID,
            &ws_mismatch_body,
        );
        let (st_ws_mis, txt_ws_mis) =
            call_revoke(signed_headers(&h_ws_mis), ws_mismatch_body).await;
        assert_eq!(st_ws_mis, 400);
        assert!(
            txt_ws_mis.contains("scope_purpose_mismatch"),
            "{txt_ws_mis}"
        );

        // 6. Missing external epoch ledger fails closed with 503 on `WorkspaceTeam` revoke (#7852).
        let gated_state = door_state().with_epoch_ledger_path(
            std::env::temp_dir().join(format!("momo-missing-epoch-7852-{}", Uuid::new_v4())),
        );
        let ws_valid_body = serde_json::to_vec(&ModelVaultRevokeRequest {
            installation_id: INST_ID.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: ws,
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::WorkspaceTeam {
                workspace_id: ws,
                key_id: link,
            },
        })
        .unwrap();
        let h_ws_ok = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_REVOKE_PATH,
            FIXED_NOW,
            FIXED_NOW + 30,
            &generate_seal_nonce().unwrap(),
            INST_ID,
            &ws_valid_body,
        );
        let res_gated = handle_revoke(
            State(gated_state),
            signed_headers(&h_ws_ok),
            Bytes::from(ws_valid_body),
        )
        .await;
        assert_eq!(res_gated.status(), StatusCode::SERVICE_UNAVAILABLE);
        let gated_bytes = axum::body::to_bytes(res_gated.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let gated_txt = String::from_utf8_lossy(&gated_bytes);
        assert!(
            gated_txt.contains("model_vault_restore_sync_required"),
            "{gated_txt}"
        );
    }
}
