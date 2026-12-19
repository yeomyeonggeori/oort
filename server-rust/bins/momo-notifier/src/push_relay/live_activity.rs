//! Signed, single-attempt Live Activity delivery. No candidate settlement, alert fallback,
//! device-token invalidation or diagnostic excerpts on this path (ADR-0204 LA5).

use momo_push::{
    dead_token_reason, live_activity_dispatch::LiveActivityTarget, DEFAULT_IOS_BUNDLE_ID,
};
use serde::Deserialize;

use super::{RelayHttpDispatcher, DISPATCH_TIMEOUT, SERVER_ID_HEADER, SIGNATURE_HEADER};

pub use momo_push::live_activity_delivery::ActivityOutcome;

#[async_trait::async_trait]
impl momo_push::live_activity_delivery::ActivitySender for LiveActivityRelay {
    async fn send(&self, target: LiveActivityTarget) -> ActivityOutcome {
        self.dispatch(target).await
    }
}

pub struct LiveActivityRelay {
    client: reqwest::Client,
    url: reqwest::Url,
    server_id: String,
    seed: [u8; 32],
    environment: String,
    bundle: String,
}

impl LiveActivityRelay {
    /// Construct at startup alongside the ordinary relay. Missing configuration
    /// disables just this capability, including in unsigned development mode.
    pub fn from_env(dispatcher: &RelayHttpDispatcher) -> Option<Self> {
        Self::new(
            dispatcher,
            std::env::var("MOMO_LIVE_ACTIVITY_ENABLED").as_deref() == Ok("true"),
            &std::env::var("MOMO_APNS_ENV").ok()?,
            &std::env::var("MOMO_APNS_IOS_BUNDLE_ID")
                .unwrap_or_else(|_| DEFAULT_IOS_BUNDLE_ID.into()),
        )
    }

    pub fn new(
        dispatcher: &RelayHttpDispatcher,
        enabled: bool,
        environment: &str,
        bundle: &str,
    ) -> Option<Self> {
        let seed = dispatcher.signing_seed?;
        let mut url = reqwest::Url::parse(&dispatcher.url).ok()?;
        if !enabled
            || !matches!(environment, "sandbox" | "production")
            || bundle.is_empty()
            || bundle.len() > 200
            || !bundle
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
            || !matches!(url.scheme(), "http" | "https")
            || url.path().trim_end_matches('/') != "/v1/push"
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return None;
        }
        url.set_path("/v1/push/live-activity");
        Some(Self {
            client: reqwest::Client::builder()
                .timeout(DISPATCH_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .ok()?,
            url,
            server_id: dispatcher.server_id.clone(),
            seed,
            environment: environment.into(),
            bundle: bundle.into(),
        })
    }

    pub async fn dispatch(&self, target: LiveActivityTarget) -> ActivityOutcome {
        let recheck = target.approval_recheck();
        let Some(body) = target.into_body(
            &self.server_id,
            &self.environment,
            &self.bundle,
            chrono::Utc::now().timestamp(),
        ) else {
            return ActivityOutcome::Refused;
        };
        self.post_activity(body, recheck).await
    }

    #[cfg(test)]
    async fn post(&self, body: Vec<u8>) -> ActivityOutcome {
        self.post_activity(body, false).await
    }

    async fn post_activity(&self, body: Vec<u8>, recheck: bool) -> ActivityOutcome {
        let Ok(signature) = momo_wire::sign_base64(&self.seed, &body) else {
            return ActivityOutcome::Refused;
        };
        let mut request = self
            .client
            .post(self.url.clone())
            .header("Content-Type", "application/json")
            .header(SERVER_ID_HEADER, &self.server_id)
            .header(SIGNATURE_HEADER, signature);
        if recheck {
            request = request.header("X-Momo-Activity-Recheck", "1");
        }
        let Ok(mut response) = request.body(body).send().await else {
            return ActivityOutcome::Transient;
        };
        match response.status().as_u16() {
            404 => return ActivityOutcome::RelayUnsupported,
            429 | 500..=599 => return ActivityOutcome::Transient,
            200 => {}
            _ => return ActivityOutcome::Refused,
        }
        let mut bytes = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) if bytes.len() + chunk.len() <= 4096 => {
                    bytes.extend_from_slice(&chunk)
                }
                Ok(Some(_)) => return ActivityOutcome::Refused,
                Err(_) => return ActivityOutcome::Transient,
                Ok(None) => break,
            }
        }
        classify_receipt(&bytes)
    }
}

fn classify_receipt(bytes: &[u8]) -> ActivityOutcome {
    #[derive(Deserialize)]
    struct Receipt {
        apns_status: i32,
        apns_reason: Option<String>,
    }
    let Ok(receipt) = serde_json::from_slice::<Receipt>(bytes) else {
        return ActivityOutcome::Refused;
    };
    match receipt.apns_status {
        200 => ActivityOutcome::Delivered,
        429 | 500..=599 => ActivityOutcome::Transient,
        status if dead_token_reason(status, receipt.apns_reason.as_deref()).is_some() => {
            ActivityOutcome::InvalidActivityToken
        }
        _ => ActivityOutcome::Refused,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Bytes,
        http::{HeaderMap, StatusCode, Uri},
        routing::post,
        Router,
    };
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use ed25519_dalek::SigningKey;
    use serde_json::{json, Value};
    use std::sync::{Arc, Mutex};

    fn sample_request() -> Vec<u8> {
        let example: Value = serde_json::from_str(include_str!(
            "../../../momo-push-relay/tests/fixtures/live_activity.json"
        ))
        .unwrap();
        serde_json::to_vec(&example["request"]).unwrap()
    }

    #[test]
    fn live_activity_never_uses_unsigned_or_unconfigured_delivery() {
        let url = "http://localhost/v1/push";
        let signed = RelayHttpDispatcher::new(url, "srv-01", Some([7; 32])).unwrap();
        let unsigned = RelayHttpDispatcher::new(url, "srv-01", None).unwrap();
        for (sender, enabled, env, bundle) in [
            (&signed, false, "sandbox", DEFAULT_IOS_BUNDLE_ID),
            (&unsigned, true, "sandbox", DEFAULT_IOS_BUNDLE_ID),
            (&signed, true, "unknown", DEFAULT_IOS_BUNDLE_ID),
            (&signed, true, "sandbox", ""),
        ] {
            assert!(LiveActivityRelay::new(sender, enabled, env, bundle).is_none());
        }
        assert!(LiveActivityRelay::new(&signed, true, "sandbox", DEFAULT_IOS_BUNDLE_ID).is_some());
    }

    #[tokio::test]
    async fn live_activity_signs_exact_bytes_and_never_retries_or_falls_back_on_404() {
        let seed = [7; 32];
        let public = SigningKey::from_bytes(&seed).verifying_key().to_bytes();
        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = calls.clone();
        let app = Router::new().fallback(post(
            move |uri: Uri, headers: HeaderMap, bytes: Bytes| async move {
                seen.lock().unwrap().push((uri, headers, bytes));
                (StatusCode::NOT_FOUND, "private-text")
            },
        ));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1/push", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let sender = RelayHttpDispatcher::new(url, "srv-01", Some(seed)).unwrap();
        let relay =
            LiveActivityRelay::new(&sender, true, "production", DEFAULT_IOS_BUNDLE_ID).unwrap();
        let bytes = sample_request();
        assert_eq!(
            relay.post(bytes.clone()).await,
            ActivityOutcome::RelayUnsupported
        );
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        let (uri, headers, received) = &calls[0];
        assert_eq!(uri.path(), "/v1/push/live-activity");
        assert_eq!(headers[SERVER_ID_HEADER], "srv-01");
        assert_eq!(received.as_ref(), bytes);
        let signature = STANDARD
            .decode(headers[SIGNATURE_HEADER].as_bytes())
            .unwrap();
        assert!(momo_wire::verify(&public, received, &signature));
    }

    #[tokio::test]
    async fn live_activity_signed_stub_round_trip_preserves_invalid_and_transient_results() {
        use momo_push_relay::{build_router, AppState, RelayConfig};
        use std::collections::HashMap;
        use ActivityOutcome::*;

        let seed = [7; 32];
        let public = STANDARD.encode(SigningKey::from_bytes(&seed).verifying_key().to_bytes());
        for (status, reason, expected) in [
            (400, "BadDeviceToken", InvalidActivityToken),
            (410, "Unregistered", InvalidActivityToken),
            (503, "ServiceUnavailable", Transient),
            (429, "TooManyRequests", Transient),
        ] {
            let config = RelayConfig::load(
                &HashMap::from([
                    (
                        "MOMO_RELAY_SERVERS".into(),
                        json!({"srv-01":public}).to_string(),
                    ),
                    ("MOMO_APNS_ENV".into(), "production".into()),
                    (
                        "MOMO_APNS_IOS_BUNDLE_ID".into(),
                        DEFAULT_IOS_BUNDLE_ID.into(),
                    ),
                    ("MOMO_APNS_SENDER".into(), "stub".into()),
                    ("MOMO_APNS_ALLOW_STUB".into(), "1".into()),
                    ("MOMO_APNS_STUB_STATUS".into(), status.to_string()),
                    ("MOMO_APNS_STUB_REASON".into(), reason.into()),
                ]),
                |_| true,
            )
            .unwrap();
            let router = build_router(AppState::stub_from_config(&config));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/v1/push", listener.local_addr().unwrap());
            tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let sender = RelayHttpDispatcher::new(url, "srv-01", Some(seed)).unwrap();
            let relay =
                LiveActivityRelay::new(&sender, true, "production", DEFAULT_IOS_BUNDLE_ID).unwrap();
            assert_eq!(relay.post(sample_request()).await, expected);
        }
    }

    #[test]
    fn live_activity_receipts_distinguish_dead_tokens_and_transient_errors_without_raw_text() {
        use ActivityOutcome::*;
        for (status, reason, outcome) in [
            (200, "", Delivered),
            (410, "Unregistered", InvalidActivityToken),
            (400, "BadDeviceToken", InvalidActivityToken),
            (400, "DeviceTokenNotForTopic", InvalidActivityToken),
            (400, "private-text", Refused),
            (403, "ExpiredProviderToken", Refused),
            (429, "TooManyRequests", Transient),
            (503, "BadDeviceToken", Transient),
        ] {
            let bytes =
                serde_json::to_vec(&json!({"apns_status":status,"apns_reason":reason})).unwrap();
            assert_eq!(classify_receipt(&bytes), outcome);
        }
        assert_eq!(classify_receipt(b"{}"), Refused);
    }
}
