//! Centrifugo server-API client — `POST {api_url}/publish` (and `/broadcast` for a room frame
//! diverted to personal channels, ADR-0177 증보 D17; `/batch` of `unsubscribe` and `/disconnect`
//! for a member who left, #5393; `/history_remove` for a message that was taken down, #8175, and a
//! `/batch` of it for a whole workspace, #8176) with `X-API-Key`.
//!
//! Invariant #2 in one file: **this is the only Centrifugo writer in the
//! workspace.** Domain crates and `momo-server` have no HTTP client at all, so
//! nothing but a drained outbox row can reach a subscriber.
//!
//! Parity with Swift `CentrifugoClient.publish`
//! (`relay/OutboxRelay/.../CentrifugoClient.swift`):
//!   * body = `{channel, data, version, idempotency_key}` taken verbatim from the
//!     outbox row — the relay never reshapes the app's event payload (a diverted
//!     room frame only gains its room's name, [`crate::audience::ROOM_CHANNEL_KEY`]);
//!   * `version = message.seq` (history dedup) and
//!     `idempotency_key = "<channel>:<seq>"` (Centrifugo's 5-minute cache) are
//!     what make this at-least-once relay safe to retry (L4 §4.3);
//!   * Centrifugo answers 200 even for logical errors, so a `{"error":{…}}`
//!     envelope in a 200 body is a **permanent** failure;
//!   * 429/5xx are transient (retry with backoff), other 4xx permanent.

use std::time::Duration;

use momo_wire::payload::BroadcastPayload;
use serde::Serialize;

/// Outcome of one publish attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PublishOutcome {
    /// Accepted by Centrifugo.
    Ok,
    /// Retryable (network, timeout, 429, 5xx).
    Transient(String),
    /// Never going to succeed (4xx, logical error envelope, malformed row).
    Permanent(String),
}

#[derive(Debug, Serialize)]
struct PublishRequest<'a> {
    channel: &'a str,
    data: &'a serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    idempotency_key: Option<&'a str>,
}

/// `POST /api/broadcast` — one frame to several channels (ADR-0177 증보 D17: a room frame
/// diverted to its audience's personal channels). No `version`: a personal channel carries frames
/// of many rooms, so a room's seq is not an order there. `skip_history` is always set: a diverted
/// frame reaches the subscribers that are live now and is not kept in the channel's history, so a
/// recovering subscription of that channel never replays it.
#[derive(Debug, Serialize)]
struct BroadcastRequest<'a> {
    channels: &'a [String],
    data: &'a serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    idempotency_key: Option<&'a str>,
    skip_history: bool,
}

/// Asks the client to come back: Centrifugo clients reconnect after a code in 4000..=4499 and
/// re-open their subscriptions, each judged again by the subscribe proxy.
const DISCONNECT_AND_RETURN: (u32, &str) = (4100, "subscriptions changed");

#[derive(Debug, Clone)]
pub struct CentrifugoClient {
    http: reqwest::Client,
    publish_url: String,
    broadcast_url: String,
    batch_url: String,
    disconnect_url: String,
    history_remove_url: String,
    api_key: String,
}

impl CentrifugoClient {
    pub fn new(api_url: &str, api_key: impl Into<String>) -> Result<Self, reqwest::Error> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()?;
        let base = api_url.trim_end_matches('/');
        Ok(CentrifugoClient {
            http,
            publish_url: format!("{base}/publish"),
            broadcast_url: format!("{base}/broadcast"),
            batch_url: format!("{base}/batch"),
            disconnect_url: format!("{base}/disconnect"),
            history_remove_url: format!("{base}/history_remove"),
            api_key: api_key.into(),
        })
    }

    /// Publish one broadcast payload. Never returns `Err`: every failure is
    /// classified into [`PublishOutcome`] so the caller always settles the row.
    pub async fn publish(&self, payload: &BroadcastPayload) -> PublishOutcome {
        let body = PublishRequest {
            channel: &payload.channel,
            data: &payload.data,
            version: payload.version,
            idempotency_key: payload.idempotency_key.as_deref(),
        };
        self.send(&self.publish_url, &body, logical_error).await
    }

    /// Publish one frame to `channels` in one call. A per-channel error in the answer is not a
    /// success: the row is settled by the worst of them (see [`broadcast_error`]).
    pub async fn broadcast(
        &self,
        channels: &[String],
        data: &serde_json::Value,
        idempotency_key: Option<&str>,
    ) -> PublishOutcome {
        let body = BroadcastRequest {
            channels,
            data,
            idempotency_key,
            skip_history: true,
        };
        self.send(&self.broadcast_url, &body, broadcast_error).await
    }

    /// Close `user`'s subscriptions to `channels` on every connection they have. When the broker
    /// refuses that, end the connections instead and let the clients come back: the subscribe proxy
    /// then refuses the rooms they left.
    pub async fn unsubscribe(&self, user: &str, channels: &[String]) -> PublishOutcome {
        let commands: Vec<serde_json::Value> = channels
            .iter()
            .map(|channel| serde_json::json!({"unsubscribe": {"user": user, "channel": channel}}))
            .collect();
        let body = serde_json::json!({ "commands": commands });
        let outcome = self
            .send(&self.batch_url, &body, |text| {
                unsubscribe_error(text, channels.len())
            })
            .await;
        let PublishOutcome::Permanent(reason) = outcome else {
            return outcome;
        };
        tracing::error!(
            reason,
            "unsubscribe refused; ending the connections instead"
        );
        let (code, why) = DISCONNECT_AND_RETURN;
        let body = serde_json::json!({"user": user, "disconnect": {"code": code, "reason": why}});
        self.send(&self.disconnect_url, &body, disconnect_error)
            .await
    }

    /// End every connection of `user` for good (they are no longer in the workspace).
    pub async fn disconnect(&self, user: &str) -> PublishOutcome {
        let body = serde_json::json!({ "user": user });
        self.send(&self.disconnect_url, &body, disconnect_error)
            .await
    }

    /// Take everything out of `channel`'s history. The channel keeps its position: open subscriptions
    /// go on, and one that comes back from an earlier position is told that it could not be recovered.
    /// Safe to repeat.
    pub async fn history_remove(&self, channel: &str) -> PublishOutcome {
        let body = serde_json::json!({ "channel": channel });
        self.send(&self.history_remove_url, &body, history_remove_error)
            .await
    }

    /// [`Self::history_remove`] for many channels in one call. `Ok` when every one of them is empty.
    pub async fn histories_remove(&self, channels: &[String]) -> PublishOutcome {
        let commands: Vec<serde_json::Value> = channels
            .iter()
            .map(|channel| serde_json::json!({"history_remove": {"channel": channel}}))
            .collect();
        let body = serde_json::json!({ "commands": commands });
        self.send(&self.batch_url, &body, |text| {
            histories_remove_error(text, channels.len())
        })
        .await
    }

    async fn send<B: Serialize>(
        &self,
        url: &str,
        body: &B,
        read_error: impl Fn(&str) -> Option<BodyError>,
    ) -> PublishOutcome {
        let response = self
            .http
            .post(url)
            .header("X-API-Key", &self.api_key)
            .json(body)
            .send()
            .await;

        let response = match response {
            Ok(response) => response,
            // Network/timeout — the row goes back to pending with backoff.
            Err(error) => return PublishOutcome::Transient(format!("publish failed: {error}")),
        };

        let status = response.status();
        if status.is_success() {
            let text = response.text().await.unwrap_or_default();
            return match read_error(&text) {
                Some(BodyError::Permanent(error)) => {
                    PublishOutcome::Permanent(format!("centrifugo error: {error}"))
                }
                Some(BodyError::Transient(error)) => {
                    PublishOutcome::Transient(format!("centrifugo error: {error}"))
                }
                None => PublishOutcome::Ok,
            };
        }
        if status.as_u16() == 429 || status.is_server_error() {
            PublishOutcome::Transient(format!("HTTP {}", status.as_u16()))
        } else {
            PublishOutcome::Permanent(format!("HTTP {}", status.as_u16()))
        }
    }
}

/// An error a 200 answer carried.
#[derive(Debug, Clone, PartialEq, Eq)]
enum BodyError {
    Permanent(String),
    Transient(String),
}

/// Centrifugo's internal-error code — the one error a retry can fix.
const CODE_INTERNAL: u64 = 100;

/// The publish answer's error, if any: every logical error is permanent (Swift parity).
fn logical_error(body: &str) -> Option<BodyError> {
    error_text(body).map(BodyError::Permanent)
}

/// The broadcast answer's error, if any. A top-level error is permanent like a publish's. The
/// answer also holds one response per channel (`result.responses[i]`); an internal error in any
/// of them is transient (the retry re-sends to every channel, and the idempotency key, which acts
/// per channel, keeps the ones that landed from landing twice), any other is permanent.
fn broadcast_error(body: &str) -> Option<BodyError> {
    if let Some(error) = error_text(body) {
        return Some(BodyError::Permanent(error));
    }
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let responses = value.pointer("/result/responses")?.as_array()?;
    let mut worst: Option<BodyError> = None;
    for response in responses {
        let Some(error) = response.get("error").and_then(|e| e.as_object()) else {
            continue;
        };
        let code = error.get("code").and_then(|code| code.as_u64());
        let text = format!(
            "code={} message={}",
            code.map(|code| code.to_string())
                .unwrap_or_else(|| "?".to_string()),
            error
                .get("message")
                .and_then(|message| message.as_str())
                .unwrap_or("unknown")
        );
        if code == Some(CODE_INTERNAL) {
            if worst.is_none() {
                worst = Some(BodyError::Transient(text));
            }
        } else {
            return Some(BodyError::Permanent(text));
        }
    }
    worst
}

/// Centrifugo's 「unknown channel」: the namespace is not configured, so nobody can be subscribed.
const CODE_UNKNOWN_CHANNEL: u64 = 102;

/// What is wrong with the answer to a batch of `expected` unsubscribes, if anything. Unlike a
/// publish, silence is not success: an answer that does not account for every command is retried.
fn unsubscribe_error(body: &str, expected: usize) -> Option<BodyError> {
    if let Some(error) = error_text(body) {
        return Some(BodyError::Permanent(error));
    }
    let value: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
    let replies = value.get("replies").and_then(|replies| replies.as_array());
    let Some(replies) = replies.filter(|replies| replies.len() == expected) else {
        return Some(BodyError::Transient("unreadable unsubscribe answer".into()));
    };
    let mut worst = None;
    for reply in replies {
        let code = reply.pointer("/error/code").and_then(|code| code.as_u64());
        if code == Some(CODE_UNKNOWN_CHANNEL) {
            continue;
        }
        let Some(error) = error_text(&reply.to_string()) else {
            if reply.get("unsubscribe").is_none() {
                worst = Some(BodyError::Transient("unreadable unsubscribe answer".into()));
            }
            continue;
        };
        if code != Some(CODE_INTERNAL) {
            return Some(BodyError::Permanent(error));
        }
        worst = Some(BodyError::Transient(error));
    }
    worst
}

/// What is wrong with the answer to a disconnect, if anything. Silence is not success either.
fn disconnect_error(body: &str) -> Option<BodyError> {
    unconfirmed(body, "disconnect")
}

/// Centrifugo's 「not available」: the namespace keeps no history.
const CODE_NOT_AVAILABLE: u64 = 108;

/// What is wrong with the answer to a history removal, if anything. A channel that keeps no history has
/// nothing left in it.
fn history_remove_error(body: &str) -> Option<BodyError> {
    let value: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
    match value.pointer("/error/code").and_then(|code| code.as_u64()) {
        Some(CODE_NOT_AVAILABLE | CODE_UNKNOWN_CHANNEL) => None,
        _ => unconfirmed(body, "history_remove"),
    }
}

/// What is wrong with the answer to a batch of `expected` history removals, if anything. An answer that does not account
/// for every channel is a failure, and each reply is read as the answer to a single removal is.
fn histories_remove_error(body: &str, expected: usize) -> Option<BodyError> {
    let value: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
    let replies = value.get("replies").and_then(|replies| replies.as_array());
    let Some(replies) = replies.filter(|replies| replies.len() == expected) else {
        return Some(match error_text(body) {
            Some(error) => BodyError::Permanent(error),
            None => BodyError::Transient("unreadable history_remove batch answer".into()),
        });
    };
    replies.iter().find_map(|reply| {
        let answer = match reply.get("history_remove") {
            Some(result) => serde_json::json!({ "result": result }),
            None => reply.clone(),
        };
        history_remove_error(&answer.to_string())
    })
}

/// Anything but a readable `result` is a failure of `call`.
fn unconfirmed(body: &str, call: &str) -> Option<BodyError> {
    if let Some(error) = error_text(body) {
        return Some(BodyError::Permanent(error));
    }
    let value: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
    match value.get("result") {
        Some(_) => None,
        None => Some(BodyError::Transient(format!("unreadable {call} answer"))),
    }
}

/// Decode a Centrifugo `{"error":{"code":…,"message":…}}` envelope; `None` when
/// the body carries no error (i.e. a real success).
fn error_text(body: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let error = value.get("error")?.as_object()?;
    let message = error
        .get("message")
        .and_then(|value| value.as_str())
        .unwrap_or("unknown");
    let code = error
        .get("code")
        .map(|code| code.to_string())
        .unwrap_or_else(|| "?".to_string());
    Some(format!("code={code} message={message}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_200_with_an_error_envelope_is_a_logical_failure() {
        // Centrifugo answers 200 for "unknown channel"; treating that as success
        // would silently drop the broadcast.
        let error = logical_error(r#"{"error":{"code":102,"message":"unknown channel"}}"#)
            .expect("error envelope detected");
        assert_eq!(
            error,
            BodyError::Permanent("code=102 message=unknown channel".into())
        );
    }

    #[test]
    fn an_empty_or_plain_result_body_is_success() {
        assert!(logical_error("").is_none());
        assert!(logical_error("{}").is_none());
        assert!(logical_error(r#"{"result":{}}"#).is_none());
    }

    #[test]
    fn publish_body_forwards_version_and_idempotency_key() {
        let payload = BroadcastPayload {
            channel: "ch:wsA.B".to_string(),
            data: json!({"type": "message.new", "seq": 7}),
            version: Some(7),
            idempotency_key: Some("ch:wsA.B:7".to_string()),
        };
        let body = serde_json::to_value(PublishRequest {
            channel: &payload.channel,
            data: &payload.data,
            version: payload.version,
            idempotency_key: payload.idempotency_key.as_deref(),
        })
        .expect("serialize");
        assert_eq!(body["channel"], json!("ch:wsA.B"));
        assert_eq!(body["version"], json!(7), "version = message.seq");
        assert_eq!(body["idempotency_key"], json!("ch:wsA.B:7"));
        // The event envelope is forwarded verbatim, not reshaped.
        assert_eq!(body["data"], payload.data);
    }

    #[test]
    fn a_broadcast_answer_is_read_channel_by_channel() {
        assert_eq!(
            broadcast_error(r#"{"result":{"responses":[{"result":{}},{"result":{}}]}}"#),
            None
        );
        assert_eq!(
            broadcast_error(
                r#"{"result":{"responses":[{"result":{}},{"error":{"code":100,"message":"internal server error"}}]}}"#
            ),
            Some(BodyError::Transient(
                "code=100 message=internal server error".into()
            ))
        );
        assert_eq!(
            broadcast_error(
                r#"{"result":{"responses":[{"error":{"code":100,"message":"internal"}},{"error":{"code":102,"message":"unknown channel"}}]}}"#
            ),
            Some(BodyError::Permanent(
                "code=102 message=unknown channel".into()
            )),
            "a permanent error anywhere settles the row as failed"
        );
        assert_eq!(
            broadcast_error(r#"{"error":{"code":107,"message":"bad request"}}"#),
            Some(BodyError::Permanent("code=107 message=bad request".into()))
        );
    }

    /// The bodies are what Centrifugo 6.9.1 answered to these commands.
    #[test]
    fn an_unsubscribe_answer_must_account_for_every_command() {
        let ok = r#"{"replies":[{"unsubscribe":{}},{"unsubscribe":{}}]}"#;
        assert_eq!(unsubscribe_error(ok, 2), None);
        let unknown_rail = r#"{"replies":[{"unsubscribe":{}},{"error":{"code":102,"message":"unknown channel"}}]}"#;
        assert_eq!(unsubscribe_error(unknown_rail, 2), None);
        for silent in ["", "{}", ok] {
            assert!(
                matches!(unsubscribe_error(silent, 3), Some(BodyError::Transient(_))),
                "{silent}"
            );
        }
        let internal = r#"{"replies":[{"error":{"code":100,"message":"internal server error"}},{"unsubscribe":{}}]}"#;
        assert!(matches!(
            unsubscribe_error(internal, 2),
            Some(BodyError::Transient(_))
        ));
        let refused =
            r#"{"replies":[{"unsubscribe":{}},{"error":{"code":107,"message":"bad request"}}]}"#;
        assert!(matches!(
            unsubscribe_error(refused, 2),
            Some(BodyError::Permanent(_))
        ));
        assert_eq!(disconnect_error(r#"{"result":{}}"#), None);
        assert!(matches!(
            disconnect_error(""),
            Some(BodyError::Transient(_))
        ));
    }

    /// The first four bodies are what Centrifugo 6.9.1 answered. Revert: read silence as a success, and a history that was
    /// never emptied counts as empty.
    #[test]
    fn a_history_is_empty_when_the_broker_says_so_or_keeps_none() {
        assert_eq!(history_remove_error(r#"{"result":{}}"#), None);
        let keeps_none = r#"{"error":{"code":108,"message":"not available"}}"#;
        assert_eq!(history_remove_error(keeps_none), None);
        let no_such_channel = r#"{"error":{"code":102,"message":"unknown channel"}}"#;
        assert_eq!(history_remove_error(no_such_channel), None);
        assert_eq!(
            history_remove_error(r#"{"error":{"code":107,"message":"bad request"}}"#),
            Some(BodyError::Permanent("code=107 message=bad request".into()))
        );
        assert!(history_remove_error(
            r#"{"error":{"code":100,"message":"internal server error"}}"#
        )
        .is_some());
        for silent in ["", "{}", "<html>"] {
            assert!(
                matches!(history_remove_error(silent), Some(BodyError::Transient(_))),
                "{silent}"
            );
        }
    }

    /// What Centrifugo 6.9.1 answers: `{"history_remove":{}}` for a rail it emptied, 108 for a namespace that keeps
    /// nothing, 102 for one it does not know, and `{}` to no command at all. The other bodies are made up.
    #[test]
    fn a_batch_of_histories_is_empty_when_every_one_of_them_is() {
        let ok = r#"{"replies":[{"history_remove":{}},{"history_remove":{}}]}"#;
        assert_eq!(histories_remove_error(ok, 2), None);
        let keeps_none = r#"{"replies":[{"history_remove":{}},{"error":{"code":108,"message":"not available"}},{"error":{"code":102,"message":"unknown channel"}}]}"#;
        assert_eq!(histories_remove_error(keeps_none, 3), None);
        let refused =
            r#"{"replies":[{"history_remove":{}},{"error":{"code":107,"message":"bad request"}}]}"#;
        assert_eq!(
            histories_remove_error(refused, 2),
            Some(BodyError::Permanent("code=107 message=bad request".into()))
        );
        for silent in [
            ok,
            "",
            "{}",
            r#"{"result":{}}"#,
            r#"{"replies":[{},{},{}]}"#,
        ] {
            assert!(histories_remove_error(silent, 3).is_some(), "{silent}");
        }
    }

    #[test]
    fn a_broadcast_body_has_no_version_and_is_not_kept() {
        let data = json!({"type": "message.edited", "seq": 3});
        let channels = vec!["user:read-state#A".to_string()];
        let body = serde_json::to_value(BroadcastRequest {
            channels: &channels,
            data: &data,
            idempotency_key: Some("ch:wsA.B:message.edited:K"),
            skip_history: true,
        })
        .expect("serialize");
        assert_eq!(
            body,
            json!({
                "channels": ["user:read-state#A"],
                "data": {"type": "message.edited", "seq": 3},
                "idempotency_key": "ch:wsA.B:message.edited:K",
                "skip_history": true,
            })
        );
    }

    /// The bodies `broadcast` and `publish` send, read back from a listener: a diverted frame is
    /// never kept for recovery (ADR-0177 증보 D17), and the room path is unchanged.
    #[tokio::test]
    async fn a_diverted_frame_is_sent_without_history_and_a_room_frame_with_it() {
        use axum::extract::State;
        use axum::routing::post;
        use axum::{Json, Router};
        use std::sync::{Arc, Mutex};

        type Seen = Arc<Mutex<Vec<(&'static str, serde_json::Value)>>>;
        async fn on_broadcast(
            State(seen): State<Seen>,
            Json(body): Json<serde_json::Value>,
        ) -> Json<serde_json::Value> {
            seen.lock().unwrap().push(("broadcast", body));
            Json(json!({"result": {"responses": [{"result": {}}]}}))
        }
        async fn on_publish(
            State(seen): State<Seen>,
            Json(body): Json<serde_json::Value>,
        ) -> Json<serde_json::Value> {
            seen.lock().unwrap().push(("publish", body));
            Json(json!({"result": {}}))
        }
        let seen: Seen = Arc::default();
        let app = Router::new()
            .route("/api/broadcast", post(on_broadcast))
            .route("/api/publish", post(on_publish))
            .with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let address = listener.local_addr().expect("address");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = CentrifugoClient::new(&format!("http://{address}/api"), "k").expect("client");
        let data = json!({"type": "message.edited", "seq": 3});
        let channels = vec!["user:read-state#A".to_string()];
        assert_eq!(
            client.broadcast(&channels, &data, Some("ch:wsA.B:3")).await,
            PublishOutcome::Ok
        );
        let room = BroadcastPayload {
            channel: "ch:wsA.B".to_string(),
            data: data.clone(),
            version: Some(3),
            idempotency_key: Some("ch:wsA.B:3".to_string()),
        };
        assert_eq!(client.publish(&room).await, PublishOutcome::Ok);

        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 2, "{seen:?}");
        assert_eq!(seen[0].0, "broadcast");
        assert_eq!(
            seen[0].1["skip_history"],
            json!(true),
            "a diverted frame is not kept for recovery"
        );
        assert_eq!(seen[1].0, "publish");
        assert!(
            seen[1].1.get("skip_history").is_none(),
            "the room path keeps its history as before"
        );
    }

    #[test]
    fn absent_version_and_key_are_omitted_like_swift() {
        let data = json!({});
        let body = serde_json::to_value(PublishRequest {
            channel: "ch",
            data: &data,
            version: None,
            idempotency_key: None,
        })
        .expect("serialize");
        assert!(body.get("version").is_none());
        assert!(body.get("idempotency_key").is_none());
    }
}
