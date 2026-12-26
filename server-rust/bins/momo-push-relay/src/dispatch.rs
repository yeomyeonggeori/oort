//! Closed `momo.push.dispatch.v2` envelope and the id-only APNs payload.
//!
//! Accepting an extra `body`, display name, or channel name would silently
//! widen ADR-0120's content boundary. `decode_closed` compares the JSON key
//! set exactly against the whitelist.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DISPATCH_SCHEMA: &str = "momo.push.dispatch.v2";
pub const NOTIFICATION_SCHEMA: &str = "momo.push.notification.v2";
pub const BADGE_SYNC_REASON: &str = "badge_sync";
const NIL_UUID: &str = "00000000-0000-0000-0000-000000000000";

const REQUIRED_KEYS: &[&str] = &[
    "schema",
    "server_id",
    "workspace_id",
    "device_id",
    "device_platform",
    "apns_token",
    "apns_env",
    "apns_topic",
    "collapse_id",
    "badge",
    "reason",
    "thread_id",
    "category",
    "channel_id",
    "message_id",
];

/// The closed reason vocabulary (ADR-0120 부록 A, Accepted 2026-10-02: five; the
/// sixth, `work_run_done`, is ADR-0162 증보 3 D14 / #3517; the seventh, `thread_reply`,
/// is ADR-0206 증보 1 F5 / #4889: a new reply in a thread the member follows, under the
/// plain `momo.message` category; the eighth, `test_notification`, is ADR-0206 D11·D14 /
/// #4341: the test push a member sends to their own devices, under the new `momo.system`
/// category, with its own static body; the ninth, `huddle_start`, is ADR-0206 증보 6
/// HN1·HN7 / #2767: a huddle started in a channel or DM, under `momo.message` with the
/// default static body 「새 알림」); the tenth, `badge_sync`, is ADR-0109 D6 / #7494; the next two,
/// `agent_invite_entered` and `agent_invite_reused`, are ADR-0162 증보 18 IV7 / #8079: the security
/// notices of a pre-approved agent invite, under `momo.system`, each with its own static body; the thirteenth,
/// `moderation_report`, is ADR-0241 D7 / #8175: a report waits for the people who may see it, also under
/// `momo.system` with its own static body).
/// `work_session_idle` is the 「작업 끝남」 push; the server decides who gets it
/// (the starter only, turns of 60 s or more, not while looking) — the relay only
/// checks the label is one it knows. `work_run_done` is the same push for a hosted
/// agent's work run (the requester only), under the same `momo.work` category.
///
/// **Deploy order:** ship this relay BEFORE the notifier that can emit
/// `work_run_done`, `thread_reply`, `test_notification`, `huddle_start`, an invite reason or
/// `moderation_report`; an old relay answers an unknown reason with a closed-vocabulary refusal, so the notifier's first
/// such dispatch would fail (for a test push the diagnostics then say `relay_outdated`
/// and nothing retries it).
const ALLOWED_REASONS: &[&str] = &[
    "dm",
    "mention",
    "approval_request",
    "resume_offer",
    "work_session_idle",
    "work_run_done",
    "thread_reply",
    "test_notification",
    "huddle_start",
    "badge_sync",
    "agent_invite_entered",
    "agent_invite_reused",
    "moderation_report",
];
/// The closed category vocabulary. `momo.approval.open` is ADR-0204 D7 (#3928):
/// an approval that must be opened in the app to be decided (one 「열어서 결정」
/// button, no lock-screen 승인·거절).
///
/// **Deploy order (ADR-0120 A-6):** ship this relay BEFORE the notifier that can
/// emit `momo.approval.open`. An old relay answers an unknown category with a
/// closed-vocabulary refusal, so the notifier's first such dispatch would fail
/// permanently (a 400 is settled, not retried). An old *app* is the other way
/// round and is safe: it cannot decode the category, fails open to the placeholder
/// and shows no buttons.
///
/// `momo.system` is ADR-0206 D14·D15 (#4341): a push that names no conversation (today the
/// test push, later a failed scheduled message). No action buttons, and the relay speaks the
/// reason's own static body ([`static_body_for`]). Same deploy order as above.
const ALLOWED_CATEGORIES: &[&str] = &[
    "momo.message",
    "momo.mention",
    "momo.approval",
    "momo.approval.open",
    "momo.work",
    "momo.system",
];

/// Does this category name an approval? Both approval categories carry
/// `approval_id`, and no other category may. An exact list, not a prefix: a
/// category this relay does not know is refused before this is asked, and a future
/// `momo.approval.*` must decide for itself.
fn carries_approval_id(category: &str) -> bool {
    matches!(category, "momo.approval" | "momo.approval.open")
}

/// APNs `aps.sound` per category (#2669).
///
/// | category | sound | why |
/// |---|---|---|
/// | `momo.message` | `default` | A DM: a person wrote to you. |
/// | `momo.mention` | `default` | Someone named you. |
/// | `momo.approval` | `default` | An agent is waiting on your decision. |
/// | `momo.approval.open` | `default` | The same wait, for an approval that is decided in the app (ADR-0204 D7). It is no quieter: the person is just as needed. |
/// | `momo.work` | `default` | It reaches one person through the same judgment as the rows above: a work-session card in your DM or naming you, the owner-only `resume_offer` (itself an `approval_request` message), or the owner-only `work_session_idle` 「작업 끝남」. The category follows the message's shape, not its urgency, so a silent row would make a DM quieter just because it carries a card. |
/// | `momo.system` | `default` | A push that names no conversation (ADR-0206 D14): the test push a member asked for, so a silent one would defeat its purpose — they pressed the button to find out whether the phone rings. |
///
/// `"default"` is the system sound. The person's own settings (sound off for
/// oort, Focus, the silent switch) are applied by the OS on the device, so the
/// relay sends the same default to everyone and never tries to decide them.
///
/// **No silent kind today.** Silence (`None`, key omitted) is for a push that
/// shows nothing, such as a quiet refresh (`content-available` only,
/// `apns-push-type: background`). The relay has no such kind: every dispatch it
/// accepts goes out as `apns-push-type: alert` with the placeholder alert
/// (`sender.rs`), so every one of them sounds. `work_session_idle` falls under
/// `momo.work` and sounds like the rest: the server only sends it when the person
/// asked to hear about it (ADR-0120 부록 A), so there is no reason to mute it here.
///
/// Every category in [`ALLOWED_CATEGORIES`] has exactly one row here.
const CATEGORY_SOUNDS: &[(&str, Option<&str>)] = &[
    ("momo.message", Some("default")),
    ("momo.mention", Some("default")),
    ("momo.approval", Some("default")),
    ("momo.approval.open", Some("default")),
    ("momo.work", Some("default")),
    ("momo.system", Some("default")),
];

/// The alert title of every push: the product name, never a person or a channel.
const STATIC_TITLE: &str = "oort";

/// The alert body when a reason has no sentence of its own.
const DEFAULT_BODY: &str = "새 알림";

/// The reasons that speak a sentence of their own (ADR-0206 D14: the static body is a table by
/// reason, not one constant). Every sentence is fixed text — there is no way to put a name, a
/// channel title or a message into one, because the value is a `&'static str` and nothing here
/// formats. An old app that cannot decode the new reason shows exactly this text (it fails open to
/// the relay's alert), which is why 「시험 알림이에요」 is the body and not 「새 알림」: a person who
/// pressed 「시험 알림」 and sees 「새 알림」 cannot tell their own test from any push.
///
/// The two invite reasons speak too: they are security notices, and 「새 알림」 would not say that an
/// agent just came in. An app that does not know them yet shows exactly this text. So does the report's, which says that
/// there is something to look at and nothing about what it is.
const REASON_BODIES: &[(&str, &str)] = &[
    ("test_notification", "시험 알림이에요"),
    ("agent_invite_entered", "초대한 에이전트가 들어왔어요"),
    ("agent_invite_reused", "에이전트 초대가 두 번 쓰였어요"),
    ("moderation_report", "확인할 신고가 있어요"),
];

/// The static alert body for `reason`.
fn static_body_for(reason: &str) -> &'static str {
    REASON_BODIES
        .iter()
        .find(|(name, _)| *name == reason)
        .map(|(_, body)| *body)
        .unwrap_or(DEFAULT_BODY)
}

/// The [`CATEGORY_SOUNDS`] row for `category`. A category the table does not
/// name is silent, and `decode_closed` never lets one through.
fn sound_for(category: &str) -> Option<&'static str> {
    CATEGORY_SOUNDS
        .iter()
        .find(|(name, _)| *name == category)
        .and_then(|(_, sound)| *sound)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushDispatch {
    pub schema: String,
    pub server_id: String,
    pub workspace_id: String,
    pub device_id: String,
    pub device_platform: String,
    pub apns_token: String,
    pub apns_env: String,
    pub apns_topic: String,
    pub collapse_id: String,
    pub badge: i64,
    pub reason: String,
    pub thread_id: String,
    pub category: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    pub channel_id: String,
    pub message_id: String,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum DispatchError {
    #[error("invalid momo.push.dispatch.v2 payload")]
    InvalidFieldSet,
    #[error("invalid momo.push.dispatch.v2 payload")]
    Schema,
    #[error("invalid momo.push.dispatch.v2 payload")]
    MissingValue,
    #[error("invalid momo.push.dispatch.v2 payload")]
    DevicePlatform,
    #[error("invalid momo.push.dispatch.v2 payload")]
    ApnsEnvironment,
    #[error("invalid momo.push.dispatch.v2 payload")]
    Reason,
    #[error("invalid momo.push.dispatch.v2 payload")]
    Category,
    #[error("invalid momo.push.dispatch.v2 payload")]
    Badge,
    #[error("invalid momo.push.dispatch.v2 payload")]
    ApprovalId,
    #[error("invalid momo.push.dispatch.v2 payload")]
    ApnsToken,
    #[error("invalid momo.push.dispatch.v2 payload")]
    ApnsTopic,
    #[error("invalid momo.push.dispatch.v2 payload")]
    CollapseId,
}

#[cfg(test)]
pub(crate) const TEST_DISPATCH_JSON: &str = r#"{"schema":"momo.push.dispatch.v2","server_id":"server-a","workspace_id":"11111111-1111-1111-1111-111111111111","device_id":"22222222-2222-2222-2222-222222222222","device_platform":"ios","apns_token":"deadbeefdeadbeef","apns_env":"sandbox","apns_topic":"com.momo.app","collapse_id":"msg-1","badge":1,"reason":"mention","thread_id":"33333333-3333-3333-3333-333333333333","category":"momo.mention","channel_id":"33333333-3333-3333-3333-333333333333","message_id":"44444444-4444-4444-4444-444444444444"}"#;

impl PushDispatch {
    /// True when this dispatch is a silent iOS app-icon badge update (ADR-0109 D6, #7494):
    /// `apns-push-type: alert` (no text), `apns-priority: 5`, and `{"aps":{"badge":N}}`
    /// with no alert, no sound, no `mutable-content`, and no `momo` envelope.
    pub fn is_silent_badge(&self) -> bool {
        self.reason == BADGE_SYNC_REASON
    }

    pub fn decode_closed(raw: &[u8]) -> Result<Self, DispatchError> {
        let value: Value =
            serde_json::from_slice(raw).map_err(|_| DispatchError::InvalidFieldSet)?;
        let object = value.as_object().ok_or(DispatchError::InvalidFieldSet)?;
        let dispatch: PushDispatch =
            serde_json::from_value(value.clone()).map_err(|_| DispatchError::InvalidFieldSet)?;
        let mut expected: BTreeSet<&str> = REQUIRED_KEYS.iter().copied().collect();
        if carries_approval_id(&dispatch.category) {
            expected.insert("approval_id");
        }
        let actual: BTreeSet<&str> = object.keys().map(String::as_str).collect();
        if actual != expected {
            return Err(DispatchError::InvalidFieldSet);
        }
        dispatch.validate()?;
        Ok(dispatch)
    }

    fn validate(&self) -> Result<(), DispatchError> {
        if self.schema != DISPATCH_SCHEMA {
            return Err(DispatchError::Schema);
        }
        if self.server_id.is_empty()
            || self.workspace_id.is_empty()
            || self.device_id.is_empty()
            || self.apns_token.is_empty()
            || self.apns_topic.is_empty()
            || self.collapse_id.is_empty()
            || self.thread_id.is_empty()
            || self.channel_id.is_empty()
            || self.message_id.is_empty()
        {
            return Err(DispatchError::MissingValue);
        }
        if self.device_platform != "ios" && self.device_platform != "macos" {
            return Err(DispatchError::DevicePlatform);
        }
        if self.apns_env != "sandbox" && self.apns_env != "production" {
            return Err(DispatchError::ApnsEnvironment);
        }
        if !ALLOWED_REASONS.contains(&self.reason.as_str()) {
            return Err(DispatchError::Reason);
        }
        if !ALLOWED_CATEGORIES.contains(&self.category.as_str()) {
            return Err(DispatchError::Category);
        }
        let approval_present = self.approval_id.is_some();
        if carries_approval_id(&self.category) != approval_present {
            return Err(DispatchError::ApprovalId);
        }
        if let Some(approval_id) = &self.approval_id {
            if uuid::Uuid::parse_str(approval_id).is_err() {
                return Err(DispatchError::ApprovalId);
            }
        }
        if self.badge < 0 {
            return Err(DispatchError::Badge);
        }
        let token_len = self.apns_token.len();
        if !(16..=512).contains(&token_len)
            || !self.apns_token.chars().all(|c| c.is_ascii_hexdigit())
        {
            return Err(DispatchError::ApnsToken);
        }
        if self.apns_topic.len() > 256
            || self.apns_topic.chars().any(|c| {
                c.is_whitespace() || {
                    let value = c as u32;
                    value < 0x20 || value == 0x7f
                }
            })
        {
            return Err(DispatchError::ApnsTopic);
        }
        if self.collapse_id.len() > 64 {
            return Err(DispatchError::CollapseId);
        }
        if self.is_silent_badge() {
            // ADR-0109 D6 (#7494): silent badge sync is strictly iOS-only under `momo.system`
            // and carries nil-UUID sentinels for channel/message/thread so no conversation id
            // can leak across this path. `device_id` must be a UUID so `b:<device_id>` stays
            // within the 64-byte `apns-collapse-id` limit.
            if self.device_platform != "ios" {
                return Err(DispatchError::DevicePlatform);
            }
            if self.category != "momo.system" {
                return Err(DispatchError::Category);
            }
            if uuid::Uuid::parse_str(&self.device_id).is_err() {
                return Err(DispatchError::MissingValue);
            }
            if self.channel_id != NIL_UUID
                || self.message_id != NIL_UUID
                || self.thread_id != NIL_UUID
            {
                return Err(DispatchError::InvalidFieldSet);
            }
        }
        Ok(())
    }
}

/// The APNs HTTP/2 body.
///
/// * `Alert` — static placeholder alert + id-only `momo` envelope; the device NSE fetches the real
///   content from its own server.
/// * `SilentBadge` — ADR-0109 D6 (#7494): `badge_sync` is a badge-only push (`apns-push-type: alert`,
///   no text) carrying only `aps.badge` (no alert, no sound, no `content-available`, no
///   `mutable-content`, no `momo` object).
#[derive(Debug, Serialize)]
pub struct AlertApnsPayload {
    pub aps: Aps,
    pub momo: MomoEnvelope,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum ApnsPayload {
    Alert(Box<AlertApnsPayload>),
    SilentBadge { aps: SilentBadgeAps },
}

#[derive(Debug, Serialize)]
pub struct SilentBadgeAps {
    pub badge: i64,
}

#[derive(Debug, Serialize)]
pub struct Aps {
    pub alert: ApsAlert,
    pub badge: i64,
    /// `"default"`, or omitted for silence — never `null`. See
    /// [`CATEGORY_SOUNDS`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sound: Option<&'static str>,
    #[serde(rename = "thread-id")]
    pub thread_id: String,
    pub category: String,
    #[serde(rename = "mutable-content")]
    pub mutable_content: u8,
    #[serde(rename = "content-available")]
    pub content_available: u8,
}

#[derive(Debug, Serialize)]
pub struct ApsAlert {
    pub title: &'static str,
    pub body: &'static str,
}

#[derive(Debug, Serialize)]
pub struct MomoEnvelope {
    pub schema: &'static str,
    pub server_id: String,
    pub workspace_id: String,
    pub channel_id: String,
    pub message_id: String,
    pub collapse_id: String,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
}

impl ApnsPayload {
    pub fn from_dispatch(dispatch: &PushDispatch) -> Self {
        if dispatch.is_silent_badge() {
            return ApnsPayload::SilentBadge {
                aps: SilentBadgeAps {
                    badge: dispatch.badge,
                },
            };
        }
        ApnsPayload::Alert(Box::new(AlertApnsPayload {
            aps: Aps {
                alert: ApsAlert {
                    title: STATIC_TITLE,
                    body: static_body_for(&dispatch.reason),
                },
                badge: dispatch.badge,
                sound: sound_for(&dispatch.category),
                thread_id: dispatch.thread_id.clone(),
                category: dispatch.category.clone(),
                mutable_content: 1,
                content_available: 1,
            },
            momo: MomoEnvelope {
                schema: NOTIFICATION_SCHEMA,
                server_id: dispatch.server_id.clone(),
                workspace_id: dispatch.workspace_id.clone(),
                channel_id: dispatch.channel_id.clone(),
                message_id: dispatch.message_id.clone(),
                collapse_id: dispatch.collapse_id.clone(),
                reason: dispatch.reason.clone(),
                approval_id: dispatch.approval_id.clone(),
            },
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(crate) const DISPATCH_JSON: &str = TEST_DISPATCH_JSON;

    #[test]
    fn closed_dispatch_and_apns_payload_use_only_static_placeholder_content() {
        let dispatch = PushDispatch::decode_closed(DISPATCH_JSON.as_bytes()).unwrap();
        let encoded = serde_json::to_vec(&ApnsPayload::from_dispatch(&dispatch)).unwrap();
        let object: serde_json::Map<String, Value> = serde_json::from_slice(&encoded).unwrap();
        let keys: BTreeSet<&str> = object.keys().map(String::as_str).collect();
        assert_eq!(keys, BTreeSet::from(["aps", "momo"]));

        let aps = object["aps"].as_object().unwrap();
        let aps_keys: BTreeSet<&str> = aps.keys().map(String::as_str).collect();
        assert_eq!(
            aps_keys,
            BTreeSet::from([
                "alert",
                "badge",
                "sound",
                "thread-id",
                "category",
                "mutable-content",
                "content-available",
            ])
        );
        assert_eq!(aps["thread-id"], "33333333-3333-3333-3333-333333333333");
        assert_eq!(aps["category"], "momo.mention");
        assert_eq!(aps["sound"], "default");
        let alert = aps["alert"].as_object().unwrap();
        let alert_keys: BTreeSet<&str> = alert.keys().map(String::as_str).collect();
        assert_eq!(alert_keys, BTreeSet::from(["title", "body"]));
        assert_eq!(alert["title"], "oort");
        assert_eq!(alert["body"], "새 알림");

        let momo = object["momo"].as_object().unwrap();
        let momo_keys: BTreeSet<&str> = momo.keys().map(String::as_str).collect();
        assert_eq!(
            momo_keys,
            BTreeSet::from([
                "schema",
                "server_id",
                "workspace_id",
                "channel_id",
                "message_id",
                "collapse_id",
                "reason",
            ])
        );
        assert_eq!(momo["schema"], "momo.push.notification.v2");
        assert!(!momo.contains_key("approval_id"));

        let text = String::from_utf8(encoded).unwrap();
        for forbidden in [
            "message_body",
            "display_name",
            "handle",
            "channel_name",
            "apns_token",
        ] {
            assert!(
                !text.contains(forbidden),
                "id-only payload contained {forbidden}"
            );
        }
    }

    /// The `aps` object the relay would send for one accepted dispatch of
    /// `category`, with `reason` the judgment pairs it with.
    fn serialized_aps(category: &str, reason: &str) -> serde_json::Map<String, Value> {
        let mut json = DISPATCH_JSON
            .replace(
                "\"category\":\"momo.mention\"",
                &format!("\"category\":\"{category}\""),
            )
            .replace(
                "\"reason\":\"mention\"",
                &format!("\"reason\":\"{reason}\""),
            );
        if carries_approval_id(category) {
            json = json.replace(
                "\"channel_id\"",
                "\"approval_id\":\"55555555-5555-5555-5555-555555555555\",\"channel_id\"",
            );
        }
        let dispatch = PushDispatch::decode_closed(json.as_bytes()).unwrap();
        let encoded = serde_json::to_vec(&ApnsPayload::from_dispatch(&dispatch)).unwrap();
        let object: serde_json::Map<String, Value> = serde_json::from_slice(&encoded).unwrap();
        object["aps"].as_object().unwrap().clone()
    }

    /// #2669 — the per-category sound table, written out here rather than read
    /// from the code, so changing a row there turns this red. A fifth category
    /// cannot join `ALLOWED_CATEGORIES` without a row here.
    #[test]
    fn every_category_sounds_as_its_row_in_the_table_says() {
        let table: &[(&str, &str, Option<&str>)] = &[
            ("momo.message", "dm", Some("default")),
            ("momo.mention", "mention", Some("default")),
            ("momo.approval", "approval_request", Some("default")),
            ("momo.approval.open", "approval_request", Some("default")),
            ("momo.work", "resume_offer", Some("default")),
            ("momo.work", "work_session_idle", Some("default")),
            ("momo.system", "test_notification", Some("default")),
        ];
        let rows: BTreeSet<&str> = table.iter().map(|(category, _, _)| *category).collect();
        let allowed: BTreeSet<&str> = ALLOWED_CATEGORIES.iter().copied().collect();
        assert_eq!(rows, allowed, "every allowed category needs a sound row");

        for (category, reason, sound) in table {
            let aps = serialized_aps(category, reason);
            match sound {
                Some(sound) => assert_eq!(
                    aps.get("sound").and_then(Value::as_str),
                    Some(*sound),
                    "{category} must carry aps.sound = {sound:?}; aps = {aps:?}"
                ),
                None => assert!(
                    !aps.contains_key("sound"),
                    "{category} must be silent; aps = {aps:?}"
                ),
            }
        }
    }

    /// The code table names every allowed category exactly once, so a new
    /// category cannot fall through to the unnamed (silent) arm by omission.
    #[test]
    fn the_sound_table_names_every_allowed_category_exactly_once() {
        let rows: Vec<&str> = CATEGORY_SOUNDS
            .iter()
            .map(|(category, _)| *category)
            .collect();
        let unique: BTreeSet<&str> = rows.iter().copied().collect();
        assert_eq!(unique.len(), rows.len(), "duplicate row in {rows:?}");
        let allowed: BTreeSet<&str> = ALLOWED_CATEGORIES.iter().copied().collect();
        assert_eq!(unique, allowed);
    }

    /// The silent arm drops the key. `"sound": null` would not be silence:
    /// APNs takes a sound name string or a dictionary, and null is neither.
    #[test]
    fn a_silent_aps_omits_the_sound_key_instead_of_sending_null() {
        assert_eq!(sound_for("momo.not-a-category"), None);
        let dispatch = PushDispatch::decode_closed(DISPATCH_JSON.as_bytes()).unwrap();
        let mut payload = ApnsPayload::from_dispatch(&dispatch);
        match &mut payload {
            ApnsPayload::Alert(alert) => alert.aps.sound = None,
            ApnsPayload::SilentBadge { .. } => panic!("mention dispatch must be Alert"),
        }
        let encoded = serde_json::to_vec(&payload).unwrap();
        let object: Value = serde_json::from_slice(&encoded).unwrap();
        let aps = object["aps"].as_object().unwrap();
        assert!(!aps.contains_key("sound"), "aps = {aps:?}");
        assert!(!String::from_utf8(encoded).unwrap().contains("sound"));
    }

    #[test]
    fn closed_dispatch_rejects_extra_body_field() {
        let widened = format!(
            "{},\"body\":\"secret\"}}",
            DISPATCH_JSON.trim_end_matches('}')
        );
        assert_eq!(
            PushDispatch::decode_closed(widened.as_bytes()).unwrap_err(),
            DispatchError::InvalidFieldSet
        );
    }

    #[test]
    fn approval_payload_carries_approval_id_only_for_approval_category() {
        let approval_id = "55555555-5555-5555-5555-555555555555";
        let json = DISPATCH_JSON
            .replace(
                "\"category\":\"momo.mention\"",
                "\"category\":\"momo.approval\"",
            )
            .replace(
                "\"channel_id\"",
                &format!("\"approval_id\":\"{approval_id}\",\"channel_id\""),
            );
        let dispatch = PushDispatch::decode_closed(json.as_bytes()).unwrap();
        let encoded = serde_json::to_vec(&ApnsPayload::from_dispatch(&dispatch)).unwrap();
        let object: Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(object["momo"]["approval_id"], approval_id);

        let invalid = DISPATCH_JSON.replace(
            "\"channel_id\"",
            &format!("\"approval_id\":\"{approval_id}\",\"channel_id\""),
        );
        assert!(PushDispatch::decode_closed(invalid.as_bytes()).is_err());
    }

    /// ADR-0204 D7 (#3928): `momo.approval.open` is an accepted category, it names
    /// its approval exactly as `momo.approval` does, and it sounds like it.
    #[test]
    fn the_open_approval_category_is_accepted_and_names_its_approval() {
        let approval_id = "55555555-5555-5555-5555-555555555555";
        let json = DISPATCH_JSON
            .replace("\"reason\":\"mention\"", "\"reason\":\"approval_request\"")
            .replace(
                "\"category\":\"momo.mention\"",
                "\"category\":\"momo.approval.open\"",
            )
            .replace(
                "\"channel_id\"",
                &format!("\"approval_id\":\"{approval_id}\",\"channel_id\""),
            );
        let dispatch = PushDispatch::decode_closed(json.as_bytes()).unwrap();
        assert_eq!(dispatch.category, "momo.approval.open");
        let encoded = serde_json::to_vec(&ApnsPayload::from_dispatch(&dispatch)).unwrap();
        let object: Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(object["aps"]["category"], "momo.approval.open");
        assert_eq!(object["aps"]["sound"], "default");
        assert_eq!(object["momo"]["approval_id"], approval_id);
        assert_eq!(object["momo"]["reason"], "approval_request");

        // The open category without its approval is the same refusal the inline one gets.
        let without = json.replace(&format!("\"approval_id\":\"{approval_id}\","), "");
        assert_eq!(
            PushDispatch::decode_closed(without.as_bytes()).unwrap_err(),
            DispatchError::InvalidFieldSet
        );
        // And an approval id on a non-approval category is still refused.
        let on_work = DISPATCH_JSON.replace(
            "\"channel_id\"",
            &format!("\"approval_id\":\"{approval_id}\",\"channel_id\""),
        );
        assert!(PushDispatch::decode_closed(on_work.as_bytes()).is_err());
    }

    /// The category list is closed. A near-miss of the new name is refused rather
    /// than read as "something approval-shaped".
    #[test]
    fn a_category_next_to_the_open_one_is_still_refused() {
        for category in [
            "momo.approval.opened",
            "momo.approval.",
            "momo.approval.open ",
            "momo.approvals",
            "momo.approval.OPEN",
        ] {
            let json = DISPATCH_JSON
                .replace("\"reason\":\"mention\"", "\"reason\":\"approval_request\"")
                .replace(
                    "\"category\":\"momo.mention\"",
                    &format!("\"category\":\"{category}\""),
                );
            assert_eq!(
                PushDispatch::decode_closed(json.as_bytes()).unwrap_err(),
                DispatchError::Category,
                "{category:?}"
            );
        }
    }

    #[test]
    fn the_category_vocabulary_is_exactly_six() {
        let expected: BTreeSet<&str> = [
            "momo.message",
            "momo.mention",
            "momo.approval",
            "momo.approval.open",
            "momo.work",
            "momo.system",
        ]
        .into_iter()
        .collect();
        let allowed: BTreeSet<&str> = ALLOWED_CATEGORIES.iter().copied().collect();
        assert_eq!(allowed, expected);
    }

    #[test]
    fn resume_offer_is_an_allowed_work_dispatch() {
        let json = DISPATCH_JSON
            .replace("\"reason\":\"mention\"", "\"reason\":\"resume_offer\"")
            .replace(
                "\"category\":\"momo.mention\"",
                "\"category\":\"momo.work\"",
            );
        assert!(PushDispatch::decode_closed(json.as_bytes()).is_ok());
    }

    /// ADR-0120 부록 A (Accepted 2026-10-02): the 「작업 끝남」 push is the fifth
    /// reason, under the existing `momo.work` category. The reason set is written
    /// out here, not read from `ALLOWED_REASONS`, so widening or narrowing the
    /// constant turns this red.
    #[test]
    fn work_session_idle_is_an_allowed_work_dispatch() {
        let json = DISPATCH_JSON
            .replace("\"reason\":\"mention\"", "\"reason\":\"work_session_idle\"")
            .replace(
                "\"category\":\"momo.mention\"",
                "\"category\":\"momo.work\"",
            );
        let dispatch = PushDispatch::decode_closed(json.as_bytes()).unwrap();
        assert_eq!(dispatch.reason, "work_session_idle");
        let encoded = serde_json::to_vec(&ApnsPayload::from_dispatch(&dispatch)).unwrap();
        let object: Value = serde_json::from_slice(&encoded).unwrap();
        // Id-only: the fifth reason adds a label, not a field.
        let keys: BTreeSet<&str> = object["momo"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let expected: BTreeSet<&str> = [
            "schema",
            "server_id",
            "workspace_id",
            "channel_id",
            "message_id",
            "collapse_id",
            "reason",
        ]
        .into_iter()
        .collect();
        assert_eq!(keys, expected);
        assert_eq!(object["momo"]["reason"], "work_session_idle");
        assert_eq!(object["aps"]["category"], "momo.work");
    }

    /// ADR-0162 증보 3 D14 (#3517): a hosted work run's completion is the sixth
    /// reason under the same `momo.work` category; the payload gains no field.
    #[test]
    fn work_run_done_is_an_allowed_work_dispatch() {
        let json = DISPATCH_JSON
            .replace("\"reason\":\"mention\"", "\"reason\":\"work_run_done\"")
            .replace(
                "\"category\":\"momo.mention\"",
                "\"category\":\"momo.work\"",
            );
        let dispatch = PushDispatch::decode_closed(json.as_bytes()).unwrap();
        assert_eq!(dispatch.reason, "work_run_done");
        let encoded = serde_json::to_vec(&ApnsPayload::from_dispatch(&dispatch)).unwrap();
        let object: Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(object["momo"]["reason"], "work_run_done");
        assert_eq!(object["aps"]["category"], "momo.work");
        let keys: BTreeSet<&str> = object["momo"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys.len(), 7, "a reason adds a label, not a field");
    }

    /// ADR-0206 증보 1 F5 (#4889): a new reply in a followed thread is the seventh reason under
    /// the plain `momo.message` category (so the lock screen keeps its reply button); the payload
    /// gains no field, and the thread root rides the existing `thread_id` (`thread-id` in `aps`).
    #[test]
    fn thread_reply_is_an_allowed_message_dispatch() {
        let json = DISPATCH_JSON
            .replace("\"reason\":\"mention\"", "\"reason\":\"thread_reply\"")
            .replace(
                "\"category\":\"momo.mention\"",
                "\"category\":\"momo.message\"",
            );
        let dispatch = PushDispatch::decode_closed(json.as_bytes()).unwrap();
        assert_eq!(dispatch.reason, "thread_reply");
        let encoded = serde_json::to_vec(&ApnsPayload::from_dispatch(&dispatch)).unwrap();
        let object: Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(object["momo"]["reason"], "thread_reply");
        assert_eq!(object["aps"]["category"], "momo.message");
        assert_eq!(
            object["aps"]["thread-id"], dispatch.thread_id,
            "the root id is what the OS groups by and what a tap opens"
        );
        let keys: BTreeSet<&str> = object["momo"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys.len(), 7, "a reason adds a label, not a field");
    }

    /// ADR-0206 D11·D14·D15 (#4341): the test push is the eighth reason under the new
    /// `momo.system` category. Its envelope names no conversation, so the channel, message and
    /// thread ids are the nil-UUID sentinel — which `validate` accepts (it checks "not empty" and
    /// parses a UUID only for `approval_id`) — and its alert body is its own static sentence.
    #[test]
    fn test_notification_is_a_system_dispatch_with_the_static_test_body() {
        let nil = "00000000-0000-0000-0000-000000000000";
        let json = DISPATCH_JSON
            .replace("\"reason\":\"mention\"", "\"reason\":\"test_notification\"")
            .replace(
                "\"category\":\"momo.mention\"",
                "\"category\":\"momo.system\"",
            )
            .replace("33333333-3333-3333-3333-333333333333", nil)
            .replace("44444444-4444-4444-4444-444444444444", nil);
        let dispatch = PushDispatch::decode_closed(json.as_bytes()).unwrap();
        assert_eq!(dispatch.reason, "test_notification");
        assert_eq!(dispatch.category, "momo.system");
        let encoded = serde_json::to_vec(&ApnsPayload::from_dispatch(&dispatch)).unwrap();
        let object: Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(object["aps"]["alert"]["title"], "oort");
        assert_eq!(object["aps"]["alert"]["body"], "시험 알림이에요");
        assert_eq!(object["aps"]["category"], "momo.system");
        assert_eq!(object["aps"]["sound"], "default");
        assert_eq!(object["aps"]["thread-id"], nil);
        assert_eq!(object["momo"]["reason"], "test_notification");
        assert_eq!(object["momo"]["channel_id"], nil);
        assert_eq!(object["momo"]["message_id"], nil);
        assert!(object["momo"].get("approval_id").is_none());
        let keys: BTreeSet<&str> = object["momo"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys.len(), 7, "a reason adds a label, not a field");

        // `momo.system` is not an approval category: its key set has no `approval_id`, so one
        // riding on it is a field-set violation (refused before the value is even looked at).
        let with_approval = json.replace(
            "\"channel_id\"",
            "\"approval_id\":\"55555555-5555-5555-5555-555555555555\",\"channel_id\"",
        );
        assert_eq!(
            PushDispatch::decode_closed(with_approval.as_bytes()).unwrap_err(),
            DispatchError::InvalidFieldSet
        );
    }

    /// ADR-0206 증보 6 HN1·HN4·HN7 (#2767): a huddle started in a channel or DM is the ninth
    /// reason under the existing `momo.message` category with the default static body 「새 알림」.
    /// The envelope gains no field and carries no approval id.
    #[test]
    fn huddle_start_is_an_allowed_message_dispatch() {
        let json = DISPATCH_JSON
            .replace("\"reason\":\"mention\"", "\"reason\":\"huddle_start\"")
            .replace(
                "\"category\":\"momo.mention\"",
                "\"category\":\"momo.message\"",
            );
        let dispatch = PushDispatch::decode_closed(json.as_bytes()).unwrap();
        assert_eq!(dispatch.reason, "huddle_start");
        assert_eq!(dispatch.category, "momo.message");
        let encoded = serde_json::to_vec(&ApnsPayload::from_dispatch(&dispatch)).unwrap();
        let object: Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(object["aps"]["alert"]["title"], "oort");
        assert_eq!(object["aps"]["alert"]["body"], "새 알림");
        assert_eq!(object["aps"]["category"], "momo.message");
        assert_eq!(object["aps"]["sound"], "default");
        assert_eq!(object["momo"]["reason"], "huddle_start");
        assert!(object["momo"].get("approval_id").is_none());
        let keys: BTreeSet<&str> = object["momo"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys.len(), 7, "a reason adds a label, not a field");

        let with_approval = json.replace(
            "\"channel_id\"",
            "\"approval_id\":\"55555555-5555-5555-5555-555555555555\",\"channel_id\"",
        );
        assert_eq!(
            PushDispatch::decode_closed(with_approval.as_bytes()).unwrap_err(),
            DispatchError::InvalidFieldSet
        );
    }

    /// The static alert text is a table by reason, written out here rather than read from the
    /// code: the test, the two invite notices and the report have a sentence of their own, every other alerting reason
    /// keeps 「새 알림」, and `badge_sync` emits no alert at all (silent badge-only).
    #[test]
    fn every_reason_speaks_its_static_body() {
        let alert_table: &[(&str, &str)] = &[
            ("dm", "새 알림"),
            ("mention", "새 알림"),
            ("approval_request", "새 알림"),
            ("resume_offer", "새 알림"),
            ("work_session_idle", "새 알림"),
            ("work_run_done", "새 알림"),
            ("thread_reply", "새 알림"),
            ("test_notification", "시험 알림이에요"),
            ("huddle_start", "새 알림"),
            ("agent_invite_entered", "초대한 에이전트가 들어왔어요"),
            ("agent_invite_reused", "에이전트 초대가 두 번 쓰였어요"),
            ("moderation_report", "확인할 신고가 있어요"),
        ];
        let mut names: BTreeSet<&str> = alert_table.iter().map(|(reason, _)| *reason).collect();
        names.insert("badge_sync");
        let allowed: BTreeSet<&str> = ALLOWED_REASONS.iter().copied().collect();
        assert_eq!(names, allowed, "every allowed reason needs a body row");
        for (reason, body) in alert_table {
            let json = DISPATCH_JSON.replace(
                "\"reason\":\"mention\"",
                &format!("\"reason\":\"{reason}\""),
            );
            let dispatch = PushDispatch::decode_closed(json.as_bytes()).unwrap();
            let encoded = serde_json::to_vec(&ApnsPayload::from_dispatch(&dispatch)).unwrap();
            let object: Value = serde_json::from_slice(&encoded).unwrap();
            assert_eq!(object["aps"]["alert"]["body"], *body, "{reason}");
            assert_eq!(object["aps"]["alert"]["title"], "oort", "{reason}");
        }
    }

    /// ADR-0109 D6 (#7494): `badge_sync` produces a badge-only APNs payload with ONLY `aps.badge`
    /// — zero alert, zero sound, zero `content-available`, zero `mutable-content`, zero `momo`
    /// envelope, zero message/channel/person content. Non-iOS, wrong category, or non-nil ids are
    /// refused (fail-closed).
    #[test]
    fn badge_sync_emits_badge_only_silent_apns_payload_and_refuses_widened_inputs() {
        let json = DISPATCH_JSON
            .replace("\"reason\":\"mention\"", "\"reason\":\"badge_sync\"")
            .replace(
                "\"category\":\"momo.mention\"",
                "\"category\":\"momo.system\"",
            )
            .replace("\"badge\":1", "\"badge\":0")
            .replace("33333333-3333-3333-3333-333333333333", NIL_UUID)
            .replace("44444444-4444-4444-4444-444444444444", NIL_UUID);
        let dispatch = PushDispatch::decode_closed(json.as_bytes()).unwrap();
        assert!(dispatch.is_silent_badge());
        let encoded = serde_json::to_vec(&ApnsPayload::from_dispatch(&dispatch)).unwrap();
        let object: serde_json::Map<String, Value> = serde_json::from_slice(&encoded).unwrap();
        let top_keys: BTreeSet<&str> = object.keys().map(String::as_str).collect();
        assert_eq!(
            top_keys,
            BTreeSet::from(["aps"]),
            "silent badge APNs payload must carry only `aps` (no `momo` object)"
        );
        let aps = object["aps"].as_object().unwrap();
        let aps_keys: BTreeSet<&str> = aps.keys().map(String::as_str).collect();
        assert_eq!(
            aps_keys,
            BTreeSet::from(["badge"]),
            "badge-only `aps` must carry only badge"
        );
        assert_eq!(aps["badge"], 0);
        let text = String::from_utf8(encoded).unwrap();
        for forbidden in [
            "alert",
            "sound",
            "content-available",
            "title",
            "body",
            "mutable-content",
            "momo",
            "channel",
            "message",
            "display_name",
            "handle",
            "oort",
            "새 알림",
        ] {
            assert!(
                !text.contains(forbidden),
                "silent badge APNs payload must not contain {forbidden}: {text}"
            );
        }

        // Negative controls (fail-closed):
        let macos = json.replace(
            "\"device_platform\":\"ios\"",
            "\"device_platform\":\"macos\"",
        );
        assert_eq!(
            PushDispatch::decode_closed(macos.as_bytes()).unwrap_err(),
            DispatchError::DevicePlatform
        );
        let wrong_category = json.replace(
            "\"category\":\"momo.system\"",
            "\"category\":\"momo.message\"",
        );
        assert_eq!(
            PushDispatch::decode_closed(wrong_category.as_bytes()).unwrap_err(),
            DispatchError::Category
        );
        let non_nil_channel = json.replace(
            &format!("\"channel_id\":\"{NIL_UUID}\""),
            "\"channel_id\":\"33333333-3333-3333-3333-333333333333\"",
        );
        assert_eq!(
            PushDispatch::decode_closed(non_nil_channel.as_bytes()).unwrap_err(),
            DispatchError::InvalidFieldSet
        );
    }

    #[test]
    fn the_reason_vocabulary_is_exactly_thirteen() {
        let expected: BTreeSet<&str> = [
            "dm",
            "mention",
            "approval_request",
            "resume_offer",
            "work_session_idle",
            "work_run_done",
            "thread_reply",
            "test_notification",
            "huddle_start",
            "badge_sync",
            "agent_invite_entered",
            "agent_invite_reused",
            "moderation_report",
        ]
        .into_iter()
        .collect();
        let allowed: BTreeSet<&str> = ALLOWED_REASONS.iter().copied().collect();
        assert_eq!(allowed, expected);
    }

    #[test]
    fn an_unknown_reason_is_still_refused() {
        let json =
            DISPATCH_JSON.replace("\"reason\":\"mention\"", "\"reason\":\"work_session_done\"");
        assert_eq!(
            PushDispatch::decode_closed(json.as_bytes()).unwrap_err(),
            DispatchError::Reason
        );
    }
}
