//! ADR-0204 LA3. A separate, closed envelope for locally started activities.
//! Never log the request, the target URL or a decoder error containing input.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::config::ApnsEnvironment;

/// Boot-pinned independently of alert dispatches (including in stub mode).
#[derive(Clone, Debug)]
pub struct ActivityConfig {
    environment: ApnsEnvironment,
    topic: String,
}

impl ActivityConfig {
    pub(crate) fn new(environment: ApnsEnvironment, bundle: &str) -> Option<Self> {
        if bundle.is_empty()
            || bundle.len() > 200
            || !bundle
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        {
            return None;
        }
        Some(Self {
            environment,
            topic: format!("{bundle}.push-type.liveactivity"),
        })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ContentState {
    status: String,
    selected_at: i64,
    last_confirmed_at: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ActivityDispatch {
    schema: String,
    pub server_id: String,
    pub apns_token: String,
    pub apns_env: String,
    pub apns_topic: String,
    pub collapse_id: String,
    pub priority: u8,
    event: String,
    timestamp: i64,
    content_state: ContentState,
    stale_date: Option<i64>,
    dismissal_date: Option<i64>,
}

impl ActivityDispatch {
    pub fn decode_closed(raw: &[u8], config: &ActivityConfig) -> Option<Self> {
        Self::decode(raw, config, false)
    }

    pub fn decode_recheck(raw: &[u8], config: &ActivityConfig) -> Option<Self> {
        Self::decode(raw, config, true)
    }

    fn decode(raw: &[u8], config: &ActivityConfig, recheck: bool) -> Option<Self> {
        // Parse the original bytes into the struct too: Value alone discards duplicate keys.
        let d: Self = serde_json::from_slice(raw).ok()?;
        let value: Value = serde_json::from_slice(raw).ok()?;
        let date_key = match d.event.as_str() {
            "update" => "stale_date",
            "end" => "dismissal_date",
            _ => return None,
        };
        let expected = BTreeSet::from([
            "schema",
            "server_id",
            "apns_token",
            "apns_env",
            "apns_topic",
            "collapse_id",
            "priority",
            "event",
            "timestamp",
            "content_state",
            date_key,
        ]);
        let actual: BTreeSet<_> = value.as_object()?.keys().map(String::as_str).collect();
        if actual != expected
            || !value["content_state"].is_object()
            || d.schema != "momo.push.live_activity.v1"
            || d.server_id.is_empty()
            || d.apns_env != config.environment.as_str()
            || d.apns_topic != config.topic
            || !(16..=512).contains(&d.apns_token.len())
            || !d.apns_token.bytes().all(|b| b.is_ascii_hexdigit())
            || !(1..=253_402_300_799).contains(&d.timestamp)
        {
            return None;
        }
        let id = Uuid::parse_str(d.collapse_id.strip_prefix("la:")?).ok()?;
        if id.is_nil() || d.collapse_id != format!("la:{id}") {
            return None;
        }

        let state = &d.content_state;
        // Only the signed low-priority envelope is eligible. An unsigned hint
        // cannot downgrade an entry, change its state, or bypass the time floor.
        if recheck
            && (state.status != "awaiting_approval"
                || state.last_confirmed_at.checked_sub(state.selected_at)? < 240
                || d.stale_date != Some(state.last_confirmed_at.checked_add(300)?))
        {
            return None;
        }
        let (event, priority) = match state.status.as_str() {
            "awaiting_approval" if recheck => ("update", 5),
            "queued" | "claimed" | "running" | "paused" | "delayed" => ("update", 5),
            "awaiting_approval" => ("update", 10),
            "succeeded" | "failed" | "cancelled" | "timed_out" | "ended" => ("end", 10),
            _ => return None,
        };
        if d.event != event || d.priority != priority {
            return None;
        }
        if state.status == "ended" {
            if state.selected_at != 0 || state.last_confirmed_at != 0 {
                return None;
            }
        } else if state.selected_at <= 0
            || state.selected_at > state.last_confirmed_at
            || state.last_confirmed_at > d.timestamp
        {
            return None;
        }
        let valid_date = match state.status.as_str() {
            "ended" => d.dismissal_date == Some(d.timestamp),
            "delayed" => d.stale_date == Some(d.timestamp),
            _ if event == "end" => (d.timestamp..=d.timestamp + 300).contains(&d.dismissal_date?),
            _ => (d.timestamp..=d.timestamp + 3600).contains(&d.stale_date?),
        };
        valid_date.then_some(d)
    }

    pub fn payload(&self) -> Option<Vec<u8>> {
        let (key, date) = match self.event.as_str() {
            "update" => ("stale-date", self.stale_date?),
            "end" => ("dismissal-date", self.dismissal_date?),
            _ => return None,
        };
        let bytes = serde_json::to_vec(&json!({"aps": {
            "timestamp": self.timestamp,
            "event": self.event,
            "content-state": self.content_state,
            (key): date,
        }}))
        .ok()?;
        (bytes.len() <= 4096).then_some(bytes)
    }
}
