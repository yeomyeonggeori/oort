//! The `momo.push.dispatch.v2` wire contract — ADR-0120 D2's content boundary,
//! expressed as a type.
//!
//! # Why this type is a closed field set
//!
//! ADR-0120 D2-A: **대화 내용이 우리 인프라를 지나지 않는다.** A self-hosted momo
//! server cannot hold Apple's APNs key (only the App Store distributor has one),
//! so every push must traverse a relay operated by someone else. The design that
//! makes that acceptable is this payload: it carries *routing identity only*, and
//! the client wakes and fetches the actual content from **its own** server
//! (iOS Notification Service Extension).
//!
//! Therefore this struct carries:
//!   * server/workspace/device/token identity + APNs env/topic — routing;
//!   * `channel_id`/`message_id` — what the NSE fetches;
//!   * `collapse_id` — the APNs dedup key *and* the 011 idempotency key;
//!   * `badge` — the server-owned unread count;
//!   * `reason`/`thread_id`/`category`/`approval_id` — grouping and action routing.
//!
//! Conversation content — message body, sender display name or handle, channel
//! name, approval summary — **MUST NEVER** be added. Adding a field here is an
//! ADR-0120 change and must be matched in
//! `scripts/verify_push_notifier.sh`'s allow-list. Two tests hold this line:
//! [`tests::dispatch_payload_is_id_only`] and
//! [`tests::dispatch_payload_has_no_content_shaped_key`].
//!
//! Parity source: `workers/NotifierWorker/.../PushRelayClient.swift:24-60`.

use momo_agent::actions::DecisionMode;
use serde::Serialize;
use uuid::Uuid;

/// The schema tag the relay validates and the NSE checks.
pub const DISPATCH_SCHEMA: &str = "momo.push.dispatch.v2";

/// Why a member is being notified. Judgment produces exactly these; the
/// precedence between them lives in the judgment SQL, not here.
///
/// Parity: `NotifierService.swift:363-378`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushReason {
    Dm,
    Mention,
    ApprovalRequest,
    ResumeOffer,
    WorkSessionIdle,
    /// A hosted agent's work run ended (ADR-0162 증보 3 D14, #3517): the sixth
    /// reason. Sent to the person who asked for the run, governed by the same
    /// `work_complete_push` switch and ADR-0120 부록 A-8 rules as
    /// `work_session_idle`.
    WorkRunDone,
    /// A new reply in a thread this member follows (ADR-0206 증보 1 F4, #4889): the seventh
    /// reason. Sent to a member whose `thread_follow` row is `auto` or `followed` — never to the
    /// replier, never to someone who stopped following, and never when a stronger reason (a mention,
    /// a DM, an agent's answer to them) already speaks for the same message. Same category as a plain
    /// message (`momo.message`), so the lock screen keeps its reply button; the envelope's
    /// `thread_id` is the thread's root, which is where a tap goes.
    ///
    /// **Deploy order (ADR-0120 A-6):** the relay first, then migrate, the notifier, the server, the
    /// app. An old relay answers an unknown reason with a closed-vocabulary refusal, so the
    /// notifier's first such dispatch would be settled as a permanent failure and the push lost.
    ThreadReply,
    /// The test notification a member sends to their own devices (ADR-0206 D11, #4341): the
    /// eighth wire reason, under the new `momo.system` category. **Judgment never selects it** —
    /// [`PushReason::from_db`] does not know the label — because it is produced only by the
    /// `push_system` feed, which bypasses judgment on purpose: the question it answers is whether
    /// the delivery path works at all, not whether this member would be notified. The envelope's
    /// channel, message and thread ids are the nil-UUID sentinel (the relay checks they are
    /// non-empty, not that they name a row).
    ///
    /// **Deploy order (ADR-0120 A-6):** the relay first, then migrate, the notifier, the server,
    /// the app. An old relay answers an unknown reason or category with a closed-vocabulary
    /// refusal; the notifier settles that 400 for good and the diagnostics report it as
    /// `relay_outdated` instead of retrying.
    TestNotification,
    /// A huddle started in a channel or 1:1 DM (ADR-0206 증보 6 HN1·HN3·HN4·HN7, #2767): the
    /// ninth wire reason, under the existing `momo.message` category with the default static body.
    /// Keyed on `huddle.record_message_id = message.id` while `huddle.ended_at IS NULL` — never
    /// on `type`/`props.kind` alone. Immediate (not delayed by desktop activity) and not bulk-folded.
    ///
    /// **Deploy order (ADR-0120 A-6):** the relay first, then migrate, the notifier, the server,
    /// the app.
    HuddleStart,
    /// Silent badge-only sync after a member reads messages on another device (ADR-0109 D6,
    /// #7494): the tenth wire reason, under `momo.system`. **Judgment never selects it** —
    /// [`PushReason::from_db`] does not know the label — because it is produced only by the
    /// `push_system` feed when `read_state.last_read_seq` advances. The relay converts this reason
    /// into a badge-only `apns-push-type: alert` / `apns-priority: 5` APNs payload carrying only
    /// `{"aps":{"badge":N}}` (no alert, no sound, no content-available, no `momo` object).
    ///
    /// **Deploy order (ADR-0120 A-6):** the relay first, then the notifier, then the server, then
    /// the app.
    BadgeSync,
    /// An invited agent came in, told to the inviter (ADR-0162 증보 18 IV7, #8079). Like the two
    /// above it is produced only by the `push_system` feed. Same deploy order: the relay first.
    AgentInviteEntered,
    /// An agent invite's code was used a second time (same section).
    AgentInviteReused,
    /// Something in the workspace was reported and waits for whoever may see it (ADR-0241 D7, #8175). Produced only by the
    /// `push_system` feed. It says one fixed sentence: neither what, nor who, nor why, and none of its ids leads to the
    /// case. Same deploy order: the relay first.
    ModerationReport,
}

impl PushReason {
    pub fn as_str(self) -> &'static str {
        match self {
            PushReason::Dm => "dm",
            PushReason::Mention => "mention",
            PushReason::ApprovalRequest => "approval_request",
            PushReason::ResumeOffer => "resume_offer",
            PushReason::WorkSessionIdle => "work_session_idle",
            PushReason::WorkRunDone => "work_run_done",
            PushReason::ThreadReply => "thread_reply",
            PushReason::TestNotification => "test_notification",
            PushReason::HuddleStart => "huddle_start",
            PushReason::BadgeSync => "badge_sync",
            PushReason::AgentInviteEntered => "agent_invite_entered",
            PushReason::AgentInviteReused => "agent_invite_reused",
            PushReason::ModerationReport => "moderation_report",
        }
    }

    /// Decode the judgment SQL's `reason` column. **Only the reasons judgment can select:**
    /// `test_notification` is a wire reason of the `push_system` feed and is deliberately not
    /// decoded here, so a judgment statement that started to emit it would fail loudly (a decode
    /// error, the candidate retries) instead of sending a test notification to a stranger.
    pub fn from_db(raw: &str) -> Option<Self> {
        match raw {
            "dm" => Some(PushReason::Dm),
            "mention" => Some(PushReason::Mention),
            "approval_request" => Some(PushReason::ApprovalRequest),
            "resume_offer" => Some(PushReason::ResumeOffer),
            "work_session_idle" => Some(PushReason::WorkSessionIdle),
            "work_run_done" => Some(PushReason::WorkRunDone),
            "thread_reply" => Some(PushReason::ThreadReply),
            "huddle_start" => Some(PushReason::HuddleStart),
            _ => None,
        }
    }
}

/// APNs `category` — drives the client's notification actions and grouping.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushCategory {
    Message,
    Mention,
    /// An approval the lock screen may decide: 승인·거절, Face ID required.
    Approval,
    /// An approval that must be opened in the app to be decided (ADR-0204 D7,
    /// #3928): one 「열어서 결정」 button. Chosen by
    /// [`momo_agent::actions::decision_mode`] — the one function.
    ///
    /// **Deploy order:** the relay first (it refuses a category it does not
    /// know), then the server, then the app. An app build that predates the
    /// category cannot decode it and fails open to the placeholder, with no
    /// buttons — which is the safe way for it to fail.
    ApprovalOpen,
    Work,
    /// A push that names no conversation (ADR-0206 D14·D15, #4341): today the test notification,
    /// later a failed scheduled message. No action buttons — there is nothing to reply to or
    /// decide — and the relay speaks its static body for the reason.
    ///
    /// **Deploy order:** the relay first (it refuses a category it does not know), then the
    /// server, then the app. An app build that predates the category cannot decode it and fails
    /// open to the relay's static text, with no buttons, which is the safe way for it to fail.
    System,
}

impl PushCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            PushCategory::Message => "momo.message",
            PushCategory::Mention => "momo.mention",
            PushCategory::Approval => "momo.approval",
            PushCategory::ApprovalOpen => "momo.approval.open",
            PushCategory::Work => "momo.work",
            PushCategory::System => "momo.system",
        }
    }

    /// Both approval categories name the approval they are about
    /// (`approval_id`), and no other category does: the relay, the NSE and the app
    /// each reject the pair the other way round.
    pub fn carries_approval_id(self) -> bool {
        matches!(self, PushCategory::Approval | PushCategory::ApprovalOpen)
    }
}

/// Map one message's shape onto its APNs category.
///
/// Parity: `NotifierService.category(messageType:propsKind:reason:)`
/// (`NotifierService.swift:268-276`) — the branch order is load-bearing, since
/// a `resume_offer` is an `approval_request` message that must still group as
/// work rather than as an approval.
///
/// `decision` is [`momo_agent::actions::decision_mode`] answered for the approval this
/// message is the card of (ADR-0204 D7, 증보 6 D6-2 — the same answer the card's
/// `props.decision_mode` and the `push_action` refusal carry); it matters only for an
/// `approval_request` message and is ignored for every other shape.
pub fn category_for(
    message_type: &str,
    props_kind: Option<&str>,
    reason: PushReason,
    decision: DecisionMode,
) -> PushCategory {
    // ADR-0206 증보 6 HN1 (#2767): a huddle start always travels under the ordinary message
    // category (`momo.message`, no approval id).
    if reason == PushReason::HuddleStart {
        return PushCategory::Message;
    }
    // #5594: a work session's stop notice (`work_session_notice`) groups as work under either of its
    // reasons (`resume_offer`, or `mention` for a failure): there is nothing to reply to or decide.
    if matches!(
        props_kind,
        Some("resume_offer") | Some("work_session_idle") | Some("work_session_notice")
    ) || reason == PushReason::WorkRunDone
    {
        return PushCategory::Work;
    }
    if message_type == "approval_request" {
        return match decision {
            DecisionMode::Open => PushCategory::ApprovalOpen,
            DecisionMode::Inline => PushCategory::Approval,
        };
    }
    if props_kind == Some("work_session") {
        return PushCategory::Work;
    }
    if reason == PushReason::Mention {
        return PushCategory::Mention;
    }
    PushCategory::Message
}

/// The APNs collapse id for one message.
///
/// Stable across redeliveries (it is the 011 dedupe index key) and within the
/// 64-byte `apns-collapse-id` header limit: `"m:"` + a 36-char UUID = 38 bytes.
///
/// Parity: `NotifierService.collapseID(for:)` (`NotifierService.swift:264-266`).
pub fn collapse_id(message_id: Uuid) -> String {
    format!("m:{}", hyphenated_lower(message_id))
}

/// Every id on this wire is lowercase hyphenated, matching Swift's
/// `uuidString.lowercased()`.
pub(crate) fn hyphenated_lower(id: Uuid) -> String {
    id.hyphenated().to_string()
}

/// The id-only payload posted to the push relay.
///
/// Field order and names are byte-parity with the Swift encoder, so
/// `scripts/verify_push_notifier.sh`'s allow-list check passes unchanged.
/// `approval_id` is omitted (not `null`) when absent, because Swift's
/// synthesized `Encodable` uses `encodeIfPresent` and the relay's
/// `decodeClosed` compares the *key set* exactly.
#[derive(Debug, Clone, Serialize)]
pub struct PushDispatch {
    pub schema: &'static str,
    pub server_id: String,
    pub workspace_id: String,
    pub device_id: String,
    pub device_platform: String,
    pub apns_token: String,
    pub apns_env: String,
    pub apns_topic: String,
    pub collapse_id: String,
    pub badge: i64,
    pub reason: &'static str,
    pub thread_id: String,
    pub category: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    pub channel_id: String,
    pub message_id: String,
}

/// Everything needed to build one dispatch. A struct rather than 14 positional
/// arguments so a future field cannot silently land in the wrong slot.
#[derive(Debug, Clone)]
pub struct DispatchTarget {
    pub server_id: String,
    pub workspace_id: Uuid,
    pub device_id: Uuid,
    pub device_platform: String,
    pub apns_token: String,
    pub apns_env: String,
    pub apns_topic: String,
    pub collapse_id: String,
    pub badge: i64,
    pub reason: PushReason,
    pub thread_id: Uuid,
    pub category: PushCategory,
    pub approval_id: Option<Uuid>,
    pub channel_id: Uuid,
    pub message_id: Uuid,
}

impl PushDispatch {
    /// Build the wire payload.
    ///
    /// Note what this constructor does **not** take: no body, no display name,
    /// no channel name. There is no way to place conversation content on this
    /// wire without changing the type — which is the point.
    pub fn new(target: &DispatchTarget) -> Self {
        // An approval id is meaningful only for the two approval categories; the
        // relay rejects the pair otherwise (`PushDispatch.swift:76-80`), and so
        // does the NSE.
        let approval_id = if target.category.carries_approval_id() {
            target.approval_id.map(hyphenated_lower)
        } else {
            None
        };
        PushDispatch {
            schema: DISPATCH_SCHEMA,
            server_id: target.server_id.clone(),
            workspace_id: hyphenated_lower(target.workspace_id),
            device_id: hyphenated_lower(target.device_id),
            device_platform: target.device_platform.clone(),
            apns_token: target.apns_token.clone(),
            apns_env: target.apns_env.clone(),
            apns_topic: target.apns_topic.clone(),
            collapse_id: target.collapse_id.clone(),
            badge: target.badge,
            reason: target.reason.as_str(),
            thread_id: hyphenated_lower(target.thread_id),
            category: target.category.as_str(),
            approval_id,
            channel_id: hyphenated_lower(target.channel_id),
            message_id: hyphenated_lower(target.message_id),
        }
    }
}

/// The outcome of one dispatch attempt.
///
/// Parity: `PushRelayClient.DispatchResult` (`PushRelayClient.swift:78-82`) and
/// its HTTP classification at `:106-111`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DispatchOutcome {
    /// The relay accepted and returned an APNs receipt. Settled verbatim.
    Accepted {
        apns_status: i32,
        apns_reason: Option<String>,
    },
    /// The relay itself refused in a way retrying cannot fix (4xx other than
    /// 429). Settled with the **relay's real HTTP status** and a `relay_http:`
    /// prefixed reason, so a later token-invalidation pass can never mistake a
    /// relay-level 400 for a genuine APNs `BadDeviceToken` and revoke healthy
    /// tokens (review #424 M1).
    PermanentFailure {
        relay_http_status: i32,
        reason: String,
    },
    /// 429/5xx or a transport error — the candidate is requeued with backoff.
    ///
    /// A relay `429` carries exactly [`RELAY_RATE_LIMITED`]; see
    /// [`DispatchOutcome::is_relay_rate_limited`] for the one layer that does not retry it.
    TransientFailure(String),
}

/// The text of the `TransientFailure` a relay `429` becomes (`classify_relay_status` builds it from
/// this constant, so the notifier's one question — "was it the relay's rate limit?" — is not a string
/// match against somebody else's formatting).
pub const RELAY_RATE_LIMITED: &str = "HTTP 429";

impl DispatchOutcome {
    /// The relay refused because this server is over its per-minute limit. The bulk layer
    /// (ADR-0206 증보 1 F6 / D7) drops such a push instead of retrying it: it is best-effort and must
    /// not spend the retry budget approvals and DMs rely on.
    pub fn is_relay_rate_limited(&self) -> bool {
        matches!(self, DispatchOutcome::TransientFailure(reason) if reason == RELAY_RATE_LIMITED)
    }
}

/// The transport seam.
///
/// The notifier calls this; the conformance tests replace it. Production wires
/// an Ed25519-signing HTTP client to the relay, so a test and production route
/// identically. Real APNs delivery happens *beyond* the relay and is never
/// exercised from this repo's tests.
#[async_trait::async_trait]
pub trait PushDispatcher: Send + Sync {
    async fn dispatch(&self, dispatch: &PushDispatch) -> DispatchOutcome;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_target() -> DispatchTarget {
        DispatchTarget {
            server_id: "momo-test".to_string(),
            workspace_id: Uuid::parse_str("00000000-0000-7000-8000-000000000001").unwrap(),
            device_id: Uuid::parse_str("00000000-0000-7000-8000-0000000000d1").unwrap(),
            device_platform: "ios".to_string(),
            apns_token: "ab".repeat(32),
            apns_env: "sandbox".to_string(),
            apns_topic: "kim.dawn.momo.e2e".to_string(),
            collapse_id: collapse_id(
                Uuid::parse_str("00000000-0000-7000-8000-000000000301").unwrap(),
            ),
            badge: 3,
            reason: PushReason::Dm,
            thread_id: Uuid::parse_str("00000000-0000-7000-8000-000000000201").unwrap(),
            category: PushCategory::Message,
            approval_id: None,
            channel_id: Uuid::parse_str("00000000-0000-7000-8000-000000000201").unwrap(),
            message_id: Uuid::parse_str("00000000-0000-7000-8000-000000000301").unwrap(),
        }
    }

    /// The exact id-only routing field set of the relay-bound payload.
    const ID_ONLY_KEYS: [&str; 15] = [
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

    /// Key fragments that resemble a content-bearing field.
    const CONTENT_SHAPED_FRAGMENTS: [&str; 13] = [
        "body",
        "text",
        "name",
        "handle",
        "summary",
        "title",
        "preview",
        "content",
        "message_body",
        "author",
        "sender",
        "excerpt",
        "snippet",
    ];

    fn assert_dispatch_is_id_only(dispatch: &PushDispatch) {
        let value = serde_json::to_value(dispatch).expect("serialize dispatch");
        let object = value.as_object().expect("dispatch is a JSON object");
        let allowed: std::collections::BTreeSet<&str> = ID_ONLY_KEYS.into_iter().collect();
        let actual: std::collections::BTreeSet<&str> = object.keys().map(String::as_str).collect();
        assert_eq!(
            actual, allowed,
            "the id-only dispatch field set changed — this is an ADR-0120 D2 \
             boundary change and must also update scripts/verify_push_notifier.sh"
        );
        assert_eq!(object["schema"], serde_json::json!(DISPATCH_SCHEMA));
    }

    fn assert_dispatch_has_no_content_shaped_key(dispatch: &PushDispatch) {
        let value = serde_json::to_value(dispatch).expect("serialize dispatch");
        let object = value.as_object().expect("dispatch is a JSON object");
        for key in object.keys() {
            for fragment in CONTENT_SHAPED_FRAGMENTS {
                assert!(
                    !key.to_ascii_lowercase().contains(fragment),
                    "content-shaped key '{key}' violates the id-only contract (ADR-0120 D2)"
                );
            }
        }
    }

    /// The dispatch of one test notification (ADR-0206 D11): the same three guards apply to the
    /// new reason and category — a sentinel-id envelope with a static body must not be a way to
    /// widen the wire.
    fn test_notification_dispatch() -> PushDispatch {
        PushDispatch::new(&crate::system::test_notification_dispatch_target(
            "momo-test",
            Uuid::parse_str("00000000-0000-7000-8000-000000000001").unwrap(),
            &crate::system::SystemTarget {
                token_id: Uuid::parse_str("00000000-0000-7000-8000-0000000000e1").unwrap(),
                device_id: Uuid::parse_str("00000000-0000-7000-8000-0000000000d1").unwrap(),
                device_platform: "ios".to_string(),
                apns_token: "deadbeefdeadbeef".to_string(),
                apns_env: "sandbox".to_string(),
                apns_topic: "com.momo.app".to_string(),
            },
            "t:00000000-0000-7000-8000-0000000000f1",
            3,
        ))
    }

    fn huddle_start_dispatch() -> PushDispatch {
        let mut target = sample_target();
        target.reason = PushReason::HuddleStart;
        target.category = category_for(
            "system",
            Some("huddle"),
            PushReason::HuddleStart,
            DecisionMode::Inline,
        );
        PushDispatch::new(&target)
    }

    fn badge_sync_dispatch() -> PushDispatch {
        PushDispatch::new(&crate::system::badge_sync_dispatch_target(
            "momo-test",
            Uuid::parse_str("00000000-0000-7000-8000-000000000001").unwrap(),
            &crate::system::SystemTarget {
                token_id: Uuid::parse_str("00000000-0000-7000-8000-0000000000e1").unwrap(),
                device_id: Uuid::parse_str("00000000-0000-7000-8000-0000000000d1").unwrap(),
                device_platform: "ios".to_string(),
                apns_token: "deadbeefdeadbeef".to_string(),
                apns_env: "sandbox".to_string(),
                apns_topic: "com.momo.app".to_string(),
            },
            "b:00000000-0000-7000-8000-0000000000f2",
            0,
        ))
    }

    /// ADR-0120 D2 build-time guard, and the reason this whole design exists.
    ///
    /// The relay-bound payload must carry **exactly** the id-only routing field
    /// set. Revert that — add a `body`, a `sender_name`, a `channel_name` — and
    /// this goes red. It mirrors `scripts/verify_push_notifier.sh:596-617`,
    /// which asserts the same allow-list at runtime, and the Swift unit test
    /// `NotifierWorkerTests.testDispatchPayloadIsIdOnly`. The test notification's
    /// envelope (ADR-0206 #4341), the huddle-start envelope (ADR-0206 증보 6
    /// #2767) and the silent badge-sync envelope (ADR-0109 D6 #7494) are held
    /// to the same set.
    #[test]
    fn dispatch_payload_is_id_only() {
        assert_dispatch_is_id_only(&PushDispatch::new(&sample_target()));
        assert_dispatch_is_id_only(&test_notification_dispatch());
        assert_dispatch_is_id_only(&huddle_start_dispatch());
        assert_dispatch_is_id_only(&badge_sync_dispatch());
    }

    /// Defence in depth against the *shape* of a leak, not just today's names:
    /// no key may even resemble a content-bearing field. A future `preview_text`
    /// or `sender_handle` trips this even if someone also edits the allow-list
    /// above.
    #[test]
    fn dispatch_payload_has_no_content_shaped_key() {
        assert_dispatch_has_no_content_shaped_key(&PushDispatch::new(&sample_target()));
        assert_dispatch_has_no_content_shaped_key(&test_notification_dispatch());
        assert_dispatch_has_no_content_shaped_key(&huddle_start_dispatch());
        assert_dispatch_has_no_content_shaped_key(&badge_sync_dispatch());
    }

    /// The payload must never carry the conversation itself even when the
    /// surrounding message is full of it. Serializing cannot reach message text,
    /// so we assert the rendered JSON is free of content the caller knows.
    #[test]
    fn dispatch_payload_cannot_carry_message_content() {
        for dispatch in [
            PushDispatch::new(&sample_target()),
            test_notification_dispatch(),
            huddle_start_dispatch(),
            badge_sync_dispatch(),
        ] {
            let json = serde_json::to_string(&dispatch).expect("serialize dispatch");

            for secret in [
                "hello world",
                "멤버 A",
                "Review before running",
                "@intern",
                "general",
            ] {
                assert!(
                    !json.contains(secret),
                    "conversation content '{secret}' reached the relay payload"
                );
            }
        }
    }

    #[test]
    fn approval_id_rides_only_with_the_approval_category() {
        let approval = Uuid::parse_str("00000000-0000-7000-8000-000000000401").unwrap();

        let mut target = sample_target();
        target.approval_id = Some(approval);
        target.category = PushCategory::Message;
        let without = PushDispatch::new(&target);
        assert!(
            without.approval_id.is_none(),
            "a non-approval category must not carry an approval id — the relay \
             rejects the pair (PushDispatch.swift:76-80)"
        );
        let json = serde_json::to_value(&without).unwrap();
        assert!(
            !json.as_object().unwrap().contains_key("approval_id"),
            "absent approval_id must be omitted, not null"
        );

        // Both approval categories name their approval — the open one needs it more
        // than the inline one, since it is the only handle the app has to open the
        // card (ADR-0204 D7) and to clear the notification once it is decided.
        for category in [PushCategory::Approval, PushCategory::ApprovalOpen] {
            target.category = category;
            target.reason = PushReason::ApprovalRequest;
            let with = PushDispatch::new(&target);
            assert_eq!(
                with.approval_id.as_deref(),
                Some(approval.hyphenated().to_string().as_str()),
                "{category:?}"
            );
        }
    }

    /// Parity with `NotifierWorkerTests.testPayloadCategoriesPreserveJudgmentPrecedence`.
    #[test]
    fn category_precedence_matches_swift() {
        assert_eq!(
            category_for("text", None, PushReason::Dm, DecisionMode::Inline),
            PushCategory::Message
        );
        assert_eq!(
            category_for("text", None, PushReason::Mention, DecisionMode::Inline),
            PushCategory::Mention
        );
        assert_eq!(
            category_for(
                "approval_request",
                Some("work_control_approval"),
                PushReason::ApprovalRequest,
                DecisionMode::Inline
            ),
            PushCategory::Approval
        );
        assert_eq!(
            category_for(
                "system",
                Some("work_session"),
                PushReason::Dm,
                DecisionMode::Inline
            ),
            PushCategory::Work
        );
        assert_eq!(
            category_for(
                "approval_request",
                Some("resume_offer"),
                PushReason::ResumeOffer,
                DecisionMode::Inline
            ),
            PushCategory::Work,
            "a resume offer is an approval_request message that must still group as work"
        );
        assert_eq!(
            category_for(
                "system",
                Some("work_session_idle"),
                PushReason::WorkSessionIdle,
                DecisionMode::Inline
            ),
            PushCategory::Work
        );
        // The run's final answer is an ordinary text/system message; only the
        // reason says it is a work-run completion (#3517).
        for message_type in ["text", "system"] {
            assert_eq!(
                category_for(
                    message_type,
                    None,
                    PushReason::WorkRunDone,
                    DecisionMode::Inline
                ),
                PushCategory::Work
            );
        }
    }

    /// ADR-0204 D7: an approval whose action must be opened in the app is the
    /// `momo.approval.open` category; everything else about the shape is read first.
    #[test]
    fn an_approval_that_opens_in_the_app_is_its_own_category() {
        assert_eq!(
            category_for(
                "approval_request",
                None,
                PushReason::ApprovalRequest,
                DecisionMode::Open
            ),
            PushCategory::ApprovalOpen
        );
        assert_eq!(
            category_for(
                "approval_request",
                None,
                PushReason::ApprovalRequest,
                DecisionMode::Inline
            ),
            PushCategory::Approval
        );
        // The flag is about an approval card; it does not turn anything else into one.
        assert_eq!(
            category_for("text", None, PushReason::Dm, DecisionMode::Open),
            PushCategory::Message
        );
        assert_eq!(
            category_for("text", None, PushReason::Mention, DecisionMode::Open),
            PushCategory::Mention
        );
        // And the work shapes keep their grouping even on an approval_request row:
        // a resume offer is not an approval to decide from anywhere.
        assert_eq!(
            category_for(
                "approval_request",
                Some("resume_offer"),
                PushReason::ResumeOffer,
                DecisionMode::Open
            ),
            PushCategory::Work
        );
    }

    /// The category vocabulary is exactly these six strings. The relay validator
    /// (`momo-push-relay/src/dispatch.rs` `ALLOWED_CATEGORIES`), the phone's
    /// `clients/mobile/src/push/contract.ts` and the Swift `MomoPushCategory` each
    /// spell the same set and pin their own copy, so adding a category here without
    /// widening them turns one of those red instead of silently 400-ing in prod.
    #[test]
    fn the_category_vocabulary_is_the_six_wire_categories() {
        // (category, wire string, does it name an approval) — written out, not derived
        // from the string: the relay's rule is an exact list, not a prefix, and an oracle
        // that computed it would agree with any new `momo.approval.*` by construction.
        let all = [
            (PushCategory::Message, "momo.message", false),
            (PushCategory::Mention, "momo.mention", false),
            (PushCategory::Approval, "momo.approval", true),
            (PushCategory::ApprovalOpen, "momo.approval.open", true),
            (PushCategory::Work, "momo.work", false),
            // ADR-0206 D14·D15 (#4341): the test notification's category. No approval id.
            (PushCategory::System, "momo.system", false),
        ];
        for (category, label, names_an_approval) in all {
            assert_eq!(category.as_str(), label);
            assert_eq!(category.carries_approval_id(), names_an_approval, "{label}");
        }
    }

    /// Parity with `NotifierWorkerTests.testCollapseIDIsStableAndWithinAPNsLimit`.
    #[test]
    fn collapse_id_is_stable_and_within_the_apns_header_limit() {
        let message_id = Uuid::parse_str("0198f0a2-1234-7abc-8def-0123456789ab").unwrap();
        let first = collapse_id(message_id);
        let second = collapse_id(message_id);
        assert_eq!(
            first, second,
            "collapse id must be deterministic per message"
        );
        assert_eq!(first, "m:0198f0a2-1234-7abc-8def-0123456789ab");
        assert!(first.len() <= 64, "apns-collapse-id is capped at 64 bytes");
    }

    /// The wire vocabulary is exactly these nine strings (ADR-0120 부록 A,
    /// Accepted 2026-10-02, plus `work_run_done` from ADR-0162 증보 3 D14, `thread_reply`
    /// from ADR-0206 증보 1 F5, `test_notification` from ADR-0206 D14·D15 and
    /// `huddle_start` from ADR-0206 증보 6 HN1·HN7). The
    /// relay validator (`momo-push-relay/src/dispatch.rs` `ALLOWED_REASONS`) and the
    /// phone's `clients/mobile/src/push/contract.ts` spell the same set; each pins
    /// its own copy, so adding a reason here without widening them turns one of
    /// those red instead of silently 400-ing in prod.
    ///
    /// Eight of the nine are what the judgment SQL can select ([`PushReason::from_db`]
    /// decodes them); `test_notification` is the one wire reason judgment never
    /// produces — the `push_system` feed does — and `from_db` refusing it is held below.
    #[test]
    fn the_wire_vocabulary_is_the_nine_reasons_and_judgment_selects_eight() {
        let judged = [
            (PushReason::Dm, "dm"),
            (PushReason::Mention, "mention"),
            (PushReason::ApprovalRequest, "approval_request"),
            (PushReason::ResumeOffer, "resume_offer"),
            (PushReason::WorkSessionIdle, "work_session_idle"),
            (PushReason::WorkRunDone, "work_run_done"),
            (PushReason::ThreadReply, "thread_reply"),
            (PushReason::HuddleStart, "huddle_start"),
        ];
        for (reason, label) in judged {
            assert_eq!(reason.as_str(), label);
            assert_eq!(PushReason::from_db(label), Some(reason));
        }
        assert_eq!(PushReason::TestNotification.as_str(), "test_notification");
        assert_eq!(
            PushReason::from_db("test_notification"),
            None,
            "judgment must never be able to select the test notification: a statement that \
             emitted it would send a stranger a test push"
        );
        assert_eq!(PushReason::BadgeSync.as_str(), "badge_sync");
        assert_eq!(
            PushReason::from_db("badge_sync"),
            None,
            "judgment must never select badge_sync: only the push_system feed produces it"
        );
    }

    /// ADR-0206 증보 6 HN1 (#2767): `huddle_start` always maps to `momo.message`, never an
    /// approval or work category.
    #[test]
    fn huddle_start_groups_as_message_without_an_approval_id() {
        for decision in [DecisionMode::Inline, DecisionMode::Open] {
            let category =
                category_for("system", Some("huddle"), PushReason::HuddleStart, decision);
            assert_eq!(category, PushCategory::Message);
            assert!(!category.carries_approval_id());
        }
    }

    /// #5594: a work session's stop notice is pushed under `resume_offer` (the Mac went quiet) or
    /// `mention` (a failure or an expiry); both group as work — no reply button on a line that is not
    /// a conversation, and no approval button on a request that is already closed.
    #[test]
    fn a_work_session_notice_groups_as_work_under_both_of_its_reasons() {
        for reason in [PushReason::ResumeOffer, PushReason::Mention] {
            let category = category_for(
                "system",
                Some("work_session_notice"),
                reason,
                DecisionMode::Inline,
            );
            assert_eq!(category, PushCategory::Work, "{reason:?}");
            assert!(!category.carries_approval_id());
        }
    }
}
