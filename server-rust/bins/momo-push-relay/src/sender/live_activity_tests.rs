//! Signed HTTP through the real router and provider client, terminating on loopback.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::{
    body::Bytes,
    http::{HeaderMap, Uri},
    routing::post,
    Router,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use ed25519_dalek::SigningKey;
use serde_json::{json, Value};

use super::{tests::temp_p8, ApnsEnvironment, ApnsSender, LiveApnsSender};
use crate::{
    app::{SERVER_ID_HEADER, SIGNATURE_HEADER},
    build_router,
    dispatch::TEST_DISPATCH_JSON,
    live_activity::{ActivityConfig, ActivityDispatch},
    AppState, RelayConfig,
};

const FIXTURE: &str = include_str!("../../tests/fixtures/live_activity.json");
const SEED: [u8; 32] = [17; 32];
const PATH: &str = "/v1/push/live-activity";
const TOPIC: &str = "app.momo.ios.push-type.liveactivity";

fn request(index: usize, env: &str) -> Value {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let mut body = fixture["request"].clone();
    let aps = &fixture["payloads"][index]["aps"];
    body["apns_env"] = json!(env);
    body["priority"] = json!(if index == 0 { 5 } else { 10 });
    body["event"] = aps["event"].clone();
    body["timestamp"] = aps["timestamp"].clone();
    body["content_state"] = aps["content-state"].clone();
    if index < 2 {
        body["stale_date"] = aps["stale-date"].clone();
    } else {
        body.as_object_mut().unwrap().remove("stale_date");
        body["dismissal_date"] = aps["dismissal-date"].clone();
    }
    body
}

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

type Captures = Arc<Mutex<Vec<(Uri, HeaderMap, Bytes)>>>;

async fn relay(env: ApnsEnvironment, limit: u32) -> (String, Captures) {
    let captures: Captures = Arc::default();
    let seen = captures.clone();
    let mock = Router::new().fallback(post(
        move |uri: Uri, headers: HeaderMap, bytes: Bytes| async move {
            seen.lock().unwrap().push((uri, headers, bytes));
            ([("apns-id", "private-id")], r#"{"reason":"private-text"}"#)
        },
    ));
    let endpoint = serve(mock).await;
    let key_path = temp_p8();
    let sender = LiveApnsSender::new_with_endpoint(
        endpoint,
        env,
        key_path.to_str().unwrap(),
        "KEY".into(),
        "TEAM".into(),
    )
    .unwrap();
    std::fs::remove_file(key_path).unwrap();
    let public = STANDARD.encode(SigningKey::from_bytes(&SEED).verifying_key().to_bytes());
    let config = RelayConfig::load(
        &HashMap::from([
            (
                "MOMO_RELAY_SERVERS".into(),
                json!({"srv-01":public}).to_string(),
            ),
            ("MOMO_APNS_ENV".into(), env.as_str().into()),
            ("MOMO_APNS_IOS_BUNDLE_ID".into(), "app.momo.ios".into()),
            ("MOMO_APNS_KEY_PATH".into(), "mock".into()),
            ("MOMO_APNS_KEY_ID".into(), "KEY".into()),
            ("MOMO_APNS_TEAM_ID".into(), "TEAM".into()),
            (
                "MOMO_PUSH_RELAY_RATE_LIMIT_PER_MINUTE".into(),
                limit.to_string(),
            ),
        ]),
        |_| true,
    )
    .unwrap();
    let app = build_router(AppState::from_config(&config, ApnsSender::Live(sender)));
    (serve(app).await, captures)
}

async fn signed(base: &str, path: &str, value: &Value) -> u16 {
    let bytes = serde_json::to_vec(value).unwrap();
    let response = reqwest::Client::new()
        .post(format!("{base}{path}"))
        .header(SERVER_ID_HEADER, "srv-01")
        .header(
            SIGNATURE_HEADER,
            momo_wire::sign_base64(&SEED, &bytes).unwrap(),
        )
        .body(bytes)
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    let text = response.text().await.unwrap();
    if path == PATH {
        assert!(!text.contains("private-") && !text.contains(&"0".repeat(64)));
    }
    status
}

#[tokio::test]
async fn live_activity_routes_only_matching_environments_and_preserves_alert_and_badge() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    for (env, wrong, endpoint) in [
        (
            ApnsEnvironment::Sandbox,
            "production",
            "https://api.sandbox.push.apple.com",
        ),
        (
            ApnsEnvironment::Production,
            "sandbox",
            "https://api.push.apple.com",
        ),
    ] {
        assert_eq!(env.endpoint(), endpoint);
        let (base, seen) = relay(env, 6).await;
        assert_eq!(signed(&base, PATH, &request(0, wrong)).await, 400);
        for i in 0..4 {
            let body = request(i, env.as_str());
            assert_eq!(signed(&base, PATH, &body).await, 200);
            assert_eq!(signed(&base, PATH, &body).await, 200);
            assert_eq!(signed(&base, "/v1/push", &body).await, 400);
        }
        let mut alert: Value = serde_json::from_str(TEST_DISPATCH_JSON).unwrap();
        alert["server_id"] = json!("srv-01");
        alert["apns_env"] = json!(env.as_str());
        assert_eq!(signed(&base, "/v1/push", &alert).await, 200);
        assert_eq!(signed(&base, PATH, &alert).await, 400);
        let mut badge = alert.clone();
        badge["reason"] = json!("badge_sync");
        badge["category"] = json!("momo.system");
        for field in ["channel_id", "message_id", "thread_id"] {
            badge[field] = json!(uuid::Uuid::nil());
        }
        assert_eq!(signed(&base, "/v1/push", &badge).await, 200);
        let mut extra = request(0, env.as_str());
        extra["content_state"]["status"] = json!("claimed");
        assert_eq!(signed(&base, PATH, &extra).await, 429);

        let calls = seen.lock().unwrap();
        assert_eq!(calls.len(), 6);
        for (i, (uri, headers, bytes)) in calls.iter().take(4).enumerate() {
            assert_eq!(uri.path(), format!("/3/device/{}", "0".repeat(64)));
            assert_eq!(headers["apns-topic"], TOPIC);
            assert_eq!(headers["apns-push-type"], "liveactivity");
            assert_eq!(headers["apns-priority"], if i == 0 { "5" } else { "10" });
            assert_eq!(
                headers["apns-collapse-id"],
                "la:019b2c10-4b2a-7c10-8a11-000000000001"
            );
            assert!(headers["authorization"]
                .to_str()
                .unwrap()
                .starts_with("bearer "));
            assert!(bytes.len() <= 4096);
            assert_eq!(
                serde_json::from_slice::<Value>(bytes).unwrap(),
                fixture["payloads"][i]
            );
        }
        for (i, (uri, headers, _)) in calls.iter().skip(4).enumerate() {
            assert_eq!(uri.path(), "/3/device/deadbeefdeadbeef");
            assert_eq!(headers["apns-topic"], "com.momo.app");
            assert_eq!(headers["apns-push-type"], "alert");
            assert_eq!(headers["apns-priority"], if i == 0 { "10" } else { "5" });
            assert_eq!(
                headers["apns-collapse-id"],
                if i == 0 {
                    "msg-1"
                } else {
                    "b:22222222-2222-2222-2222-222222222222"
                }
            );
        }
        assert_eq!(
            serde_json::from_slice::<Value>(&calls[4].2).unwrap(),
            json!({
                "aps": {"alert":{"title":"oort","body":"새 알림"}, "badge":1, "sound":"default",
                        "thread-id":alert["thread_id"],"category":"momo.mention","mutable-content":1,"content-available":1},
                "momo":{"schema":"momo.push.notification.v2","server_id":"srv-01","workspace_id":alert["workspace_id"],
                    "channel_id":alert["channel_id"],"message_id":alert["message_id"],"collapse_id":"msg-1","reason":"mention"}
            })
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&calls[5].2).unwrap(),
            json!({"aps":{"badge":1}})
        );
    }
}

#[tokio::test]
async fn live_activity_rejects_forgery_and_content_before_any_apns_call() {
    let (base, seen) = relay(ApnsEnvironment::Sandbox, 60).await;
    let valid = request(0, "sandbox");
    let bytes = serde_json::to_vec(&valid).unwrap();
    let client = reqwest::Client::new();
    let url = format!("{base}{PATH}");
    let mut substituted = valid.clone();
    substituted["apns_token"] = json!("deadbeefdeadbeef");
    for req in [
        client.post(&url).body(bytes.clone()),
        client
            .post(&url)
            .header(SERVER_ID_HEADER, "srv-01")
            .header(
                SIGNATURE_HEADER,
                momo_wire::sign_base64(&SEED, &bytes).unwrap(),
            )
            .body(serde_json::to_vec(&substituted).unwrap()),
    ] {
        assert_eq!(req.send().await.unwrap().status(), 401);
    }
    let mut other = valid.clone();
    other["server_id"] = json!("other");
    assert_eq!(signed(&base, PATH, &other).await, 401);
    for key in [
        "alert",
        "sound",
        "name",
        "stage",
        "approval_id",
        "body",
        "logo_url",
        "badge",
        "extra",
    ] {
        for nested in [false, true] {
            let mut bad = valid.clone();
            let obj = if nested {
                &mut bad["content_state"]
            } else {
                &mut bad
            };
            obj[key] = json!("private-text");
            assert_eq!(signed(&base, PATH, &bad).await, 400, "{key}");
        }
    }
    for (key, value) in [
        ("schema", json!("momo.push.dispatch.v2")),
        ("event", json!("start")),
        ("apns_topic", json!("other.push-type.liveactivity")),
        ("apns_topic", json!("app.momo.ios")),
        ("apns_token", json!("../deadbeefdeadbeef")),
        ("apns_env", json!("dev")),
        ("collapse_id", json!("la:not-a-uuid")),
        ("priority", json!(10)),
        ("stale_date", json!(1797340919)),
        ("stale_date", json!(1797344521)),
        ("timestamp", json!(0)),
        ("dismissal_date", Value::Null),
    ] {
        let mut bad = valid.clone();
        bad[key] = value;
        assert_eq!(signed(&base, PATH, &bad).await, 400, "{key}");
    }
    let mut legacy: Value = serde_json::from_str(TEST_DISPATCH_JSON).unwrap();
    legacy["server_id"] = json!("srv-01");
    legacy["apns_topic"] = json!(TOPIC);
    assert_eq!(signed(&base, "/v1/push", &legacy).await, 400);
    assert!(seen.lock().unwrap().is_empty());
    assert_eq!(signed(&base, PATH, &valid).await, 200);
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[test]
fn live_activity_closes_dates_states_and_duplicate_keys() {
    let config = ActivityConfig::new(ApnsEnvironment::Sandbox, "app.momo.ios").unwrap();
    let accepts = |v: &Value| {
        ActivityDispatch::decode_closed(&serde_json::to_vec(v).unwrap(), &config).is_some()
    };
    let mut update = request(0, "sandbox");
    for status in ["queued", "claimed", "paused", "running"] {
        update["content_state"]["status"] = json!(status);
        assert!(accepts(&update));
    }
    for status in ["unknown", "succeeded", "awaiting_approval", "delayed"] {
        update["content_state"]["status"] = json!(status);
        assert!(!accepts(&update));
    }
    update["stale_date"] = update["timestamp"].clone();
    assert!(accepts(&update));
    let mut end = request(2, "sandbox");
    for status in ["succeeded", "failed", "timed_out", "cancelled"] {
        end["content_state"]["status"] = json!(status);
        assert!(accepts(&end));
    }
    end["timestamp"] = json!(1797341560);
    assert!(accepts(&end));
    for (i, field, value) in [
        (0, "/content_state/selected_at", json!(0)),
        (
            0,
            "/content_state/last_confirmed_at",
            json!(1797340920000_i64),
        ),
        (
            0,
            "/content_state",
            json!(["running", 1797340800, 1797340920]),
        ),
        (1, "/priority", json!(5)),
        (2, "/dismissal_date", json!(1797341801)),
        (2, "/dismissal_date", json!(1797341499)),
        (3, "/dismissal_date", json!(1797341561)),
        (3, "/content_state/selected_at", json!(1)),
        (3, "/content_state/last_confirmed_at", json!(1)),
    ] {
        let mut bad = request(i, "sandbox");
        *bad.pointer_mut(field).unwrap() = value;
        assert!(!accepts(&bad), "{field}");
    }
    let raw = request(0, "sandbox").to_string();
    for key in ["event", "status"] {
        let duplicate = raw.replace(
            &format!("\"{key}\":"),
            &format!("\"{key}\":\"extra\",\"{key}\":"),
        );
        assert!(ActivityDispatch::decode_closed(duplicate.as_bytes(), &config).is_none());
    }
}

#[cfg(target_os = "macos")]
#[test]
fn live_activity_swift_default_decoder_reads_all_examples() {
    let output = std::process::Command::new("swift")
        .args([
            "tests/fixtures/LiveActivityDecoder.swift",
            "tests/fixtures/live_activity.json",
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[tokio::test]
async fn live_activity_approval_recheck_is_low_priority_only_after_four_minutes() {
    let (base, seen) = relay(ApnsEnvironment::Sandbox, 4).await;
    let post = |value: Value| {
        let bytes = serde_json::to_vec(&value).unwrap();
        reqwest::Client::new()
            .post(format!("{base}{PATH}"))
            .header(SERVER_ID_HEADER, "srv-01")
            .header(
                SIGNATURE_HEADER,
                momo_wire::sign_base64(&SEED, &bytes).unwrap(),
            )
            .header("X-Momo-Activity-Recheck", "1")
            .body(bytes)
            .send()
    };
    let mut body = request(1, "sandbox");
    assert_eq!(post(body.clone()).await.unwrap().status(), 400);
    body["priority"] = json!(5);
    assert_eq!(signed(&base, PATH, &body).await, 400);
    let mut early = body.clone();
    early["content_state"]["selected_at"] = json!(1797340801);
    assert_eq!(post(early).await.unwrap().status(), 400);
    assert_eq!(post(request(2, "sandbox")).await.unwrap().status(), 400);
    assert_eq!(post(body).await.unwrap().status(), 200);
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].1["apns-priority"], "5");
    let aps: Value = serde_json::from_slice(&seen[0].2).unwrap();
    assert_eq!(aps["aps"]["content-state"]["status"], "awaiting_approval");
}
