//! Sealed internal HTTP client from `momo-server` to `momo-agent-worker`'s
//! model vault seal door — ADR-0228 D4 금1 ②-1 (#6665).
//!
//! Lives in `momo-provider-probe` for the same reason `ProviderProbe` and
//! `LoginRelayClient` do: `momo-server` links no `reqwest` (invariant #2), so
//! the API process can invoke only this closed operation against its configured
//! private origin (`MODEL_VAULT_SEAL_ORIGIN`).
//!
//! ## Security properties
//!
//! * No redirects (`Policy::none()`), no ambient proxy (`no_proxy()`), bounded
//!   request timeout and bounded response body read.
//! * Mutual HMAC-SHA256 authentication on BOTH request (API → worker) and
//!   response (worker → API), bound to `installation_id`, fresh random nonce,
//!   status code, timestamp/expiry, and SHA-256 of raw body bytes.
//! * Error values are strictly symbolic — never carry raw HTTP bodies, headers,
//!   transport error text, `MODEL_VAULT_INTERNAL_AUTH_KEY`, or key plaintexts.

use std::fmt;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use momo_settings::{
    generate_seal_nonce, parse_internal_auth_key, parse_seal_origin, sign_seal_request,
    verify_seal_response, ModelVaultPhotoRequest, ModelVaultPhotoResponse, ModelVaultProbeRequest,
    ModelVaultProbeResponse, ModelVaultRevokeRequest, ModelVaultRevokeResponse,
    ModelVaultSealRequest, ModelVaultSealResponse, PhotoDoorOp, SealErrorBody,
    SealResponseAuthHeaders, MODEL_VAULT_PHOTO_MAX_RESPONSE_BYTES, MODEL_VAULT_PHOTO_PATH,
    MODEL_VAULT_PROBE_MAX_RESPONSE_BYTES, MODEL_VAULT_PROBE_PATH,
    MODEL_VAULT_REVOKE_MAX_RESPONSE_BYTES, MODEL_VAULT_REVOKE_PATH,
    MODEL_VAULT_SEAL_DEFAULT_REQUEST_TTL_SECS, MODEL_VAULT_SEAL_MAX_RESPONSE_BYTES,
    MODEL_VAULT_SEAL_PATH, VAULT_SEAL_EXP_HEADER, VAULT_SEAL_INSTANCE_HEADER,
    VAULT_SEAL_NONCE_HEADER, VAULT_SEAL_RES_INSTANCE_HEADER, VAULT_SEAL_RES_NONCE_HEADER,
    VAULT_SEAL_RES_SIG_HEADER, VAULT_SEAL_RES_TS_HEADER, VAULT_SEAL_SIG_HEADER,
    VAULT_SEAL_TS_HEADER,
};

/// Default HTTP timeout for one internal seal RPC to `momo-agent-worker`.
pub const DEFAULT_VAULT_SEAL_TIMEOUT: Duration = Duration::from_secs(10);

fn scrub_bytes(bytes: &mut [u8]) {
    for slot in bytes.iter_mut() {
        *slot = 0;
    }
    std::hint::black_box(&*bytes);
}

#[derive(Clone)]
struct SecretKey(Vec<u8>);

impl SecretKey {
    fn new(raw: String) -> Self {
        SecretKey(raw.into_bytes())
    }

    fn as_str(&self) -> &str {
        std::str::from_utf8(&self.0).unwrap_or("")
    }
}

impl fmt::Debug for SecretKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl Drop for SecretKey {
    fn drop(&mut self) {
        scrub_bytes(&mut self.0);
    }
}

/// Symbolic failure reasons for [`ModelVaultSealClient::seal`].
/// Never carries plaintexts, raw response bodies, headers, or auth keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SealClientError {
    Unreachable,
    Unauthorized,
    InstallationMismatch,
    ResponseAuthFailed,
    BadResponse,
    RequestPrepFailed,
    WorkerRefused {
        status: u16,
        code: String,
        message: String,
        position: Option<i32>,
        from: Option<String>,
        to: Option<String>,
    },
}

impl fmt::Display for SealClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SealClientError::Unreachable => f.write_str("model vault sealer is unreachable"),
            SealClientError::Unauthorized => {
                f.write_str("model vault sealer rejected internal authentication")
            }
            SealClientError::InstallationMismatch => {
                f.write_str("model vault sealer rejected installation identifier")
            }
            SealClientError::ResponseAuthFailed => {
                f.write_str("model vault sealer response failed mutual authentication")
            }
            SealClientError::BadResponse => {
                f.write_str("model vault sealer returned an invalid response")
            }
            SealClientError::RequestPrepFailed => {
                f.write_str("model vault sealer could not prepare authenticated request")
            }
            SealClientError::WorkerRefused { status, code, .. } => {
                write!(f, "model vault sealer refused request ({status} {code})")
            }
        }
    }
}

impl std::error::Error for SealClientError {}

/// The sealed internal-sealing surface `momo-server` holds on `AppState`.
#[async_trait]
pub trait ModelVaultSealClient: Send + Sync {
    async fn seal(
        &self,
        request: &ModelVaultSealRequest,
    ) -> Result<ModelVaultSealResponse, SealClientError>;

    /// The photo-emoji operation (#7223): the worker opens the team key and makes the one call.
    async fn photo(
        &self,
        request: &ModelVaultPhotoRequest,
    ) -> Result<ModelVaultPhotoResponse, SealClientError>;

    /// The connection-check probe operation (#7436): the worker opens the team keys and dials
    /// each requested live hop through its egress-guarded probe.
    async fn probe(
        &self,
        request: &ModelVaultProbeRequest,
    ) -> Result<ModelVaultProbeResponse, SealClientError>;

    /// Revoke or delete stored model credentials inside the worker so DB
    /// `model_vault_change_epoch` and the external revocation ledger advance
    /// atomically (ADR-0228 D4 / #7793).
    async fn revoke(
        &self,
        request: &ModelVaultRevokeRequest,
    ) -> Result<ModelVaultRevokeResponse, SealClientError>;
}

/// A drawing call waits for the image model (`momo_image_model::DEFAULT_DEADLINE`, 120 s) and a
/// little more. Asking which company (`PhotoDoorOp::Which`) keeps the client's own seal timeout.
pub const DEFAULT_VAULT_PHOTO_TIMEOUT: Duration = Duration::from_secs(135);
/// One connection check dials live hops concurrently (10 s per hop, plus at most 5 s for
/// OpenRouter's extra `/credits` read, plus margin).
pub const DEFAULT_VAULT_PROBE_TIMEOUT: Duration = Duration::from_secs(20);

/// Production HTTP client speaking the mutually-authenticated internal seal
/// protocol to `momo-agent-worker`.
pub struct HttpModelVaultSealClient {
    origin: String,
    installation_id: String,
    auth_key: SecretKey,
    http: reqwest::Client,
}

impl fmt::Debug for HttpModelVaultSealClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpModelVaultSealClient")
            .field("origin", &self.origin)
            .field("installation_id", &self.installation_id)
            .field("auth_key", &"<redacted>")
            .finish()
    }
}

impl HttpModelVaultSealClient {
    pub fn new(
        origin: &str,
        installation_id: impl Into<String>,
        auth_key: &str,
        timeout: Duration,
    ) -> Result<Self, &'static str> {
        let origin = parse_seal_origin(Some(origin))
            .map_err(|_| "invalid MODEL_VAULT_SEAL_ORIGIN")?
            .ok_or("MODEL_VAULT_SEAL_ORIGIN is empty")?;
        let auth_key = parse_internal_auth_key(Some(auth_key))
            .map_err(|_| "invalid MODEL_VAULT_INTERNAL_AUTH_KEY")?
            .ok_or("MODEL_VAULT_INTERNAL_AUTH_KEY is empty")?;
        let installation_id = installation_id.into();
        if installation_id.trim().is_empty() {
            return Err("MOMO_INSTANCE_ID is empty");
        }
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(timeout)
            .build()
            .map_err(|_| "failed to construct internal seal HTTP client")?;
        Ok(HttpModelVaultSealClient {
            origin,
            installation_id,
            auth_key: SecretKey::new(auth_key),
            http,
        })
    }
}

fn unix_now_secs() -> Result<i64, SealClientError> {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| SealClientError::RequestPrepFailed)?;
    i64::try_from(dur.as_secs()).map_err(|_| SealClientError::RequestPrepFailed)
}

async fn read_capped_response(
    response: &mut reqwest::Response,
    cap: usize,
) -> Result<Vec<u8>, SealClientError> {
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if body.len() + chunk.len() > cap {
                    return Err(SealClientError::BadResponse);
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => return Ok(body),
            Err(_) => return Err(SealClientError::Unreachable),
        }
    }
}

fn extract_response_auth_headers(
    headers: &reqwest::header::HeaderMap,
) -> Option<SealResponseAuthHeaders> {
    let ts_raw = headers.get(VAULT_SEAL_RES_TS_HEADER)?.to_str().ok()?;
    let timestamp_secs = ts_raw.trim().parse::<i64>().ok()?;
    let nonce = headers
        .get(VAULT_SEAL_RES_NONCE_HEADER)?
        .to_str()
        .ok()?
        .trim()
        .to_string();
    let installation_id = headers
        .get(VAULT_SEAL_RES_INSTANCE_HEADER)?
        .to_str()
        .ok()?
        .trim()
        .to_string();
    let signature_hex = headers
        .get(VAULT_SEAL_RES_SIG_HEADER)?
        .to_str()
        .ok()?
        .trim()
        .to_string();
    Some(SealResponseAuthHeaders {
        timestamp_secs,
        nonce,
        installation_id,
        signature_hex,
    })
}

#[allow(clippy::too_many_arguments)]
fn parse_and_verify_seal_response<T: serde::de::DeserializeOwned>(
    auth_key: &str,
    expected_installation_id: &str,
    expected_nonce: &str,
    origin: &str,
    status: u16,
    headers: &reqwest::header::HeaderMap,
    res_body: &[u8],
    verify_now: i64,
) -> Result<T, SealClientError> {
    let res_auth_valid = extract_response_auth_headers(headers).is_some_and(|res_headers| {
        verify_seal_response(
            auth_key,
            expected_installation_id,
            expected_nonce,
            status,
            &res_headers,
            res_body,
            verify_now,
        )
        .is_ok()
    });

    if status == 200 {
        if !res_auth_valid {
            tracing::error!(
                origin = %origin,
                "internal model vault seal 200 response failed mutual authentication"
            );
            return Err(SealClientError::ResponseAuthFailed);
        }
        return serde_json::from_slice::<T>(res_body).map_err(|_| SealClientError::BadResponse);
    }

    if res_auth_valid {
        if let Ok(err_body) = serde_json::from_slice::<SealErrorBody>(res_body) {
            if status == 401 {
                return Err(SealClientError::Unauthorized);
            }
            if status == 403 && err_body.code == "installation_id_mismatch" {
                return Err(SealClientError::InstallationMismatch);
            }
            return Err(SealClientError::WorkerRefused {
                status,
                code: err_body.code,
                message: err_body.message,
                position: err_body.position,
                from: err_body.from,
                to: err_body.to,
            });
        }
        return Err(SealClientError::BadResponse);
    }

    // Unauthenticated 401/403 occurs when the worker rejected the request's
    // auth headers before authenticating the caller.
    if status == 401 {
        return Err(SealClientError::Unauthorized);
    }
    if status == 403 {
        if let Ok(err_body) = serde_json::from_slice::<SealErrorBody>(res_body) {
            if err_body.code == "installation_id_mismatch" {
                return Err(SealClientError::InstallationMismatch);
            }
        }
        return Err(SealClientError::Unauthorized);
    }

    tracing::error!(
        origin = %origin,
        status,
        "internal model vault seal received unauthenticated non-200 response"
    );
    Err(SealClientError::ResponseAuthFailed)
}

impl HttpModelVaultSealClient {
    /// One signed exchange on `path`: sign the body, send it, read at most `cap` bytes back and
    /// verify the worker's signature before anything in the answer is believed.
    async fn exchange<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        body_bytes: Vec<u8>,
        timeout: Option<Duration>,
        cap: usize,
    ) -> Result<T, SealClientError> {
        let nonce = generate_seal_nonce().map_err(|_| SealClientError::RequestPrepFailed)?;
        let now = unix_now_secs()?;
        let expires_at = now.saturating_add(MODEL_VAULT_SEAL_DEFAULT_REQUEST_TTL_SECS);
        let auth = sign_seal_request(
            self.auth_key.as_str(),
            "POST",
            path,
            now,
            expires_at,
            &nonce,
            &self.installation_id,
            &body_bytes,
        );
        let url = format!("{}{}", self.origin, path);
        let mut builder = self
            .http
            .post(&url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(VAULT_SEAL_TS_HEADER, auth.timestamp_secs.to_string())
            .header(VAULT_SEAL_EXP_HEADER, auth.expires_at_secs.to_string())
            .header(VAULT_SEAL_NONCE_HEADER, &auth.nonce)
            .header(VAULT_SEAL_INSTANCE_HEADER, &auth.installation_id)
            .header(VAULT_SEAL_SIG_HEADER, &auth.signature_hex)
            .body(body_bytes);
        if path == MODEL_VAULT_PROBE_PATH {
            builder = builder.header(momo_settings::model_vault_probe::KEY_TIMING_HEADER, "1");
        }
        if let Some(timeout) = timeout {
            builder = builder.timeout(timeout);
        }
        let mut response = builder.send().await.map_err(|_| {
            tracing::error!(
                origin = %self.origin,
                "internal model vault seal request failed to reach worker"
            );
            SealClientError::Unreachable
        })?;

        let status = response.status().as_u16();
        let headers = response.headers().clone();
        let res_body = read_capped_response(&mut response, cap).await?;
        let verify_now = unix_now_secs()?;

        parse_and_verify_seal_response(
            self.auth_key.as_str(),
            &self.installation_id,
            &nonce,
            &self.origin,
            status,
            &headers,
            &res_body,
            verify_now,
        )
    }
}

#[async_trait]
impl ModelVaultSealClient for HttpModelVaultSealClient {
    async fn seal(
        &self,
        request: &ModelVaultSealRequest,
    ) -> Result<ModelVaultSealResponse, SealClientError> {
        let body_bytes =
            serde_json::to_vec(request).map_err(|_| SealClientError::RequestPrepFailed)?;
        self.exchange(
            MODEL_VAULT_SEAL_PATH,
            body_bytes,
            None,
            MODEL_VAULT_SEAL_MAX_RESPONSE_BYTES,
        )
        .await
    }

    async fn photo(
        &self,
        request: &ModelVaultPhotoRequest,
    ) -> Result<ModelVaultPhotoResponse, SealClientError> {
        let body_bytes =
            serde_json::to_vec(request).map_err(|_| SealClientError::RequestPrepFailed)?;
        // Asking which company only reads the vault: the seal operation's own bound (#7223
        // review r1). Only the one drawing call waits for the image model.
        let timeout = match request.op {
            PhotoDoorOp::Which => None,
            PhotoDoorOp::Draw { .. } => Some(DEFAULT_VAULT_PHOTO_TIMEOUT),
        };
        self.exchange(
            MODEL_VAULT_PHOTO_PATH,
            body_bytes,
            timeout,
            MODEL_VAULT_PHOTO_MAX_RESPONSE_BYTES,
        )
        .await
    }

    async fn probe(
        &self,
        request: &ModelVaultProbeRequest,
    ) -> Result<ModelVaultProbeResponse, SealClientError> {
        let body_bytes =
            serde_json::to_vec(request).map_err(|_| SealClientError::RequestPrepFailed)?;
        self.exchange(
            MODEL_VAULT_PROBE_PATH,
            body_bytes,
            Some(DEFAULT_VAULT_PROBE_TIMEOUT),
            MODEL_VAULT_PROBE_MAX_RESPONSE_BYTES,
        )
        .await
    }

    async fn revoke(
        &self,
        request: &ModelVaultRevokeRequest,
    ) -> Result<ModelVaultRevokeResponse, SealClientError> {
        let body_bytes =
            serde_json::to_vec(request).map_err(|_| SealClientError::RequestPrepFailed)?;
        self.exchange(
            MODEL_VAULT_REVOKE_PATH,
            body_bytes,
            None,
            MODEL_VAULT_REVOKE_MAX_RESPONSE_BYTES,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use axum::extract::State;
    use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::post;
    use axum::Router;
    use momo_settings::{sign_seal_response, ModelVaultSealRequest, ModelVaultSealResponse};
    use std::sync::Arc;

    const AUTH_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef";
    const WRONG_KEY: &str = "fedcba9876543210fedcba9876543210fedcba9876543210";
    const INST_ID: &str = "inst-probe-client-test";

    #[derive(Clone, Copy)]
    enum Mode {
        Valid,
        Unsigned,
        WrongKey,
        WrongNonce,
        WrongInst,
    }

    fn sample_req() -> ModelVaultSealRequest {
        serde_json::from_value(serde_json::json!({
            "installationId": INST_ID,
            "purpose": "instance_team_primary",
            "audit": {
                "auditWorkspaceId": "00000000-0000-0000-0000-000000000001",
                "actorMemberId": "00000000-0000-0000-0000-000000000002"
            },
            "payload": {
                "kind": "team_primary",
                "credentialRowId": "00000000-0000-0000-0000-000000000003",
                "provider": "openai",
                "allowedDestination": "https://api.openai.com/v1",
                "mode": "external-hermes",
                "plaintext": "sk-CANARY_CLIENT_MUTUAL_6665"
            }
        }))
        .unwrap()
    }

    async fn spawn_mock(mode: Mode) -> String {
        let app = Router::new()
            .route(
                MODEL_VAULT_SEAL_PATH,
                post(
                    move |State(mode): State<Arc<Mode>>, headers: HeaderMap, _body: Bytes| async move {
                        let req_nonce = headers
                            .get(VAULT_SEAL_NONCE_HEADER)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("00000000000000000000000000000000")
                            .to_string();
                        let reply: ModelVaultSealResponse =
                            serde_json::from_value(serde_json::json!({
                                "kind": "team_primary",
                                "reference": {
                                    "credentialRowId": "00000000-0000-0000-0000-000000000003",
                                    "envelopeFormat": 1
                                },
                                "baseUrl": "https://api.openai.com/v1",
                                "endpointLabel": "https://api.openai.com/v1",
                                "mode": "external-hermes",
                                "providerFormat": "openai",
                                "credentialKind": "bearer",
                                "bearerConfigured": true,
                                "bearerLast4": "6665",
                                "bearerUnsafe": false,
                                "updatedAtMs": 1700000000000i64,
                                "updatedBy": "00000000-0000-0000-0000-000000000002"
                            }))
                            .unwrap();
                        let body = serde_json::to_vec(&reply).unwrap();
                        let mut res_headers = HeaderMap::new();
                        res_headers.insert(
                            HeaderName::from_static("content-type"),
                            HeaderValue::from_static("application/json"),
                        );
                        let now = unix_now_secs().unwrap();
                        let signed = match *mode {
                            Mode::Unsigned => None,
                            Mode::Valid => {
                                Some(sign_seal_response(AUTH_KEY, 200, now, &req_nonce, INST_ID, &body))
                            }
                            Mode::WrongKey => Some(sign_seal_response(
                                WRONG_KEY, 200, now, &req_nonce, INST_ID, &body,
                            )),
                            Mode::WrongNonce => Some(sign_seal_response(
                                AUTH_KEY,
                                200,
                                now,
                                "ffffffffffffffffffffffffffffffff",
                                INST_ID,
                                &body,
                            )),
                            Mode::WrongInst => Some(sign_seal_response(
                                AUTH_KEY,
                                200,
                                now,
                                &req_nonce,
                                "inst-other",
                                &body,
                            )),
                        };
                        if let Some(auth) = signed {
                            res_headers.insert(
                                HeaderName::from_static(VAULT_SEAL_RES_TS_HEADER),
                                HeaderValue::from_str(&auth.timestamp_secs.to_string()).unwrap(),
                            );
                            res_headers.insert(
                                HeaderName::from_static(VAULT_SEAL_RES_NONCE_HEADER),
                                HeaderValue::from_str(&auth.nonce).unwrap(),
                            );
                            res_headers.insert(
                                HeaderName::from_static(VAULT_SEAL_RES_INSTANCE_HEADER),
                                HeaderValue::from_str(&auth.installation_id).unwrap(),
                            );
                            res_headers.insert(
                                HeaderName::from_static(VAULT_SEAL_RES_SIG_HEADER),
                                HeaderValue::from_str(&auth.signature_hex).unwrap(),
                            );
                        }
                        (StatusCode::OK, res_headers, body).into_response()
                    },
                ),
            )
            .with_state(Arc::new(mode));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{addr}")
    }

    #[test]
    fn parse_and_verify_enforces_mutual_auth_without_sockets() {
        let nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
        let now = 1_750_000_000i64;
        let reply: ModelVaultSealResponse = serde_json::from_value(serde_json::json!({
            "kind": "team_primary",
            "reference": {
                "credentialRowId": "00000000-0000-0000-0000-000000000003",
                "envelopeFormat": 1
            },
            "baseUrl": "https://api.openai.com/v1",
            "endpointLabel": "https://api.openai.com/v1",
            "mode": "external-hermes",
            "providerFormat": "openai",
            "credentialKind": "bearer",
            "bearerConfigured": true,
            "bearerLast4": "6665",
            "bearerUnsafe": false,
            "updatedAtMs": 1700000000000i64,
            "updatedBy": "00000000-0000-0000-0000-000000000002"
        }))
        .unwrap();
        let ok_body = serde_json::to_vec(&reply).unwrap();

        let make_headers = |auth: momo_settings::SealResponseAuthHeaders| {
            let mut h = reqwest::header::HeaderMap::new();
            h.insert(
                reqwest::header::HeaderName::from_static(VAULT_SEAL_RES_TS_HEADER),
                reqwest::header::HeaderValue::from_str(&auth.timestamp_secs.to_string()).unwrap(),
            );
            h.insert(
                reqwest::header::HeaderName::from_static(VAULT_SEAL_RES_NONCE_HEADER),
                reqwest::header::HeaderValue::from_str(&auth.nonce).unwrap(),
            );
            h.insert(
                reqwest::header::HeaderName::from_static(VAULT_SEAL_RES_INSTANCE_HEADER),
                reqwest::header::HeaderValue::from_str(&auth.installation_id).unwrap(),
            );
            h.insert(
                reqwest::header::HeaderName::from_static(VAULT_SEAL_RES_SIG_HEADER),
                reqwest::header::HeaderValue::from_str(&auth.signature_hex).unwrap(),
            );
            h
        };

        // 1. Valid mutually-authenticated 200 succeeds.
        let valid_headers = make_headers(sign_seal_response(
            AUTH_KEY, 200, now, nonce, INST_ID, &ok_body,
        ));
        let parsed = parse_and_verify_seal_response::<ModelVaultSealResponse>(
            AUTH_KEY,
            INST_ID,
            nonce,
            "http://127.0.0.1:8091",
            200,
            &valid_headers,
            &ok_body,
            now + 1,
        )
        .expect("valid signed response must pass");
        assert!(matches!(parsed, ModelVaultSealResponse::TeamPrimary(_)));

        // 2. Unsigned / wrong key / wrong nonce / wrong installation 200 must fail.
        for bad_headers in [
            reqwest::header::HeaderMap::new(),
            make_headers(sign_seal_response(
                WRONG_KEY, 200, now, nonce, INST_ID, &ok_body,
            )),
            make_headers(sign_seal_response(
                AUTH_KEY,
                200,
                now,
                "ffffffffffffffffffffffffffffffff",
                INST_ID,
                &ok_body,
            )),
            make_headers(sign_seal_response(
                AUTH_KEY,
                200,
                now,
                nonce,
                "inst-other",
                &ok_body,
            )),
        ] {
            let err = parse_and_verify_seal_response::<ModelVaultSealResponse>(
                AUTH_KEY,
                INST_ID,
                nonce,
                "http://127.0.0.1:8091",
                200,
                &bad_headers,
                &ok_body,
                now + 1,
            )
            .expect_err("rogue response must fail mutual auth");
            assert_eq!(err, SealClientError::ResponseAuthFailed);
        }

        // 3. Authenticated 409 WorkerRefused propagates structured code/message.
        let err_body = serde_json::to_vec(&SealErrorBody {
            code: "personal_key_owner_has_active_key".into(),
            message: "owner already has an active key".into(),
            position: None,
            from: None,
            to: None,
        })
        .unwrap();
        let signed_409 = make_headers(sign_seal_response(
            AUTH_KEY, 409, now, nonce, INST_ID, &err_body,
        ));
        let err = parse_and_verify_seal_response::<ModelVaultSealResponse>(
            AUTH_KEY,
            INST_ID,
            nonce,
            "http://127.0.0.1:8091",
            409,
            &signed_409,
            &err_body,
            now + 1,
        )
        .unwrap_err();
        assert_eq!(
            err,
            SealClientError::WorkerRefused {
                status: 409,
                code: "personal_key_owner_has_active_key".into(),
                message: "owner already has an active key".into(),
                position: None,
                from: None,
                to: None,
            }
        );

        // 4. Unauthenticated 401 -> Unauthorized; 403 installation_id_mismatch -> InstallationMismatch.
        assert_eq!(
            parse_and_verify_seal_response::<ModelVaultSealResponse>(
                AUTH_KEY,
                INST_ID,
                nonce,
                "http://127.0.0.1:8091",
                401,
                &reqwest::header::HeaderMap::new(),
                b"{}",
                now + 1,
            )
            .unwrap_err(),
            SealClientError::Unauthorized
        );
        let inst_mismatch = serde_json::to_vec(&SealErrorBody {
            code: "installation_id_mismatch".into(),
            message: "wrong inst".into(),
            position: None,
            from: None,
            to: None,
        })
        .unwrap();
        assert_eq!(
            parse_and_verify_seal_response::<ModelVaultSealResponse>(
                AUTH_KEY,
                INST_ID,
                nonce,
                "http://127.0.0.1:8091",
                403,
                &reqwest::header::HeaderMap::new(),
                &inst_mismatch,
                now + 1,
            )
            .unwrap_err(),
            SealClientError::InstallationMismatch
        );

        // 5. Client constructor rejects bad config and redacts auth key in Debug.
        assert!(HttpModelVaultSealClient::new(
            "http://127.0.0.1:8091/extra",
            INST_ID,
            AUTH_KEY,
            DEFAULT_VAULT_SEAL_TIMEOUT
        )
        .is_err());
        assert!(HttpModelVaultSealClient::new(
            "http://127.0.0.1:8091/",
            INST_ID,
            AUTH_KEY,
            DEFAULT_VAULT_SEAL_TIMEOUT
        )
        .is_err());
        assert!(HttpModelVaultSealClient::new(
            "http://127.0.0.1:8091",
            INST_ID,
            "short",
            DEFAULT_VAULT_SEAL_TIMEOUT
        )
        .is_err());
        let ok_client = HttpModelVaultSealClient::new(
            "http://127.0.0.1:8091",
            INST_ID,
            AUTH_KEY,
            DEFAULT_VAULT_SEAL_TIMEOUT,
        )
        .unwrap();
        assert!(!format!("{ok_client:?}").contains(AUTH_KEY));
    }

    #[tokio::test]
    async fn client_enforces_mutual_response_authentication_and_never_leaks_secrets() {
        let valid_origin = spawn_mock(Mode::Valid).await;
        let client = HttpModelVaultSealClient::new(
            &valid_origin,
            INST_ID,
            AUTH_KEY,
            DEFAULT_VAULT_SEAL_TIMEOUT,
        )
        .unwrap();
        assert!(!format!("{client:?}").contains(AUTH_KEY));

        let ok = client.seal(&sample_req()).await.expect("valid mutual auth");
        match ok {
            ModelVaultSealResponse::TeamPrimary(res) => {
                assert_eq!(res.bearer_last4.as_deref(), Some("6665"));
                assert_eq!(
                    res.reference.credential_row_id.to_string(),
                    "00000000-0000-0000-0000-000000000003"
                );
            }
            other => panic!("unexpected response: {other:?}"),
        }

        for mode in [
            Mode::Unsigned,
            Mode::WrongKey,
            Mode::WrongNonce,
            Mode::WrongInst,
        ] {
            let origin = spawn_mock(mode).await;
            let client = HttpModelVaultSealClient::new(
                &origin,
                INST_ID,
                AUTH_KEY,
                DEFAULT_VAULT_SEAL_TIMEOUT,
            )
            .unwrap();
            let err = client
                .seal(&sample_req())
                .await
                .expect_err("rogue response must fail mutual auth");
            assert_eq!(err, SealClientError::ResponseAuthFailed);
        }

        // Unreachable closed port -> Unreachable.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead_addr = listener.local_addr().unwrap();
        drop(listener);
        let dead_client = HttpModelVaultSealClient::new(
            &format!("http://{dead_addr}"),
            INST_ID,
            AUTH_KEY,
            Duration::from_secs(2),
        )
        .unwrap();
        let err = dead_client
            .seal(&sample_req())
            .await
            .expect_err("closed port must fail");
        assert_eq!(err, SealClientError::Unreachable);
        assert!(!format!("{err:?}").contains("CANARY_CLIENT_MUTUAL_6665"));
    }
}
