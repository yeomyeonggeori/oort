//! The delivery half of a push that names no message (ADR-0206 D15, #4341) — the test
//! notification a member sends to their own devices.
//!
//! A `push_candidate` points at a message and its judgment reads that message; a push with no
//! message cannot run through it. This module is what the notifier's second drain
//! (`kind = 'push_system'`, [`momo_outbox::claim_push_system_batch`]) calls instead:
//!
//! * [`system_targets`] — the member's active tokens (the most recent [`SYSTEM_PUSH_MAX_TARGETS`]
//!   of them), and nobody else's;
//! * [`system_dispatch_target`] — the id-only envelope with the **nil-UUID sentinel** for every id
//!   the push does not have (the relay checks the fields are non-empty and does not look them up);
//! * [`test_notification_collapse_id`] — `t:<test id>`, the key the dispatch log is claimed by and
//!   the diagnostics read the result by.
//!
//! There is deliberately **no judgment here**: no pause, no channel mute, no kind switch is read.
//! The test's question is "does the delivery path work", and the gates are what the diagnostics
//! `GET` reports (ADR-0206 D11). What keeps that from being a way to push strangers is the shape of
//! this module: [`system_targets`] takes one `member_id` and has no other way to choose a token.
//!
//! What keeps it from being a way to flood the relay is [`SYSTEM_PUSH_MAX_TARGETS`]: a push with no
//! message has nothing else to bound it, and the number of devices is the requester's to choose
//! (registering one costs nothing), so one `push_system` row is capped at that many relay calls.

use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::diagnostics::UNSETTLED_AFTER_SECS;
use crate::dispatch::{hyphenated_lower, DispatchTarget, PushCategory, PushReason};
use crate::dispatch_log::claim_system_dispatch;

/// The collapse id of one test notification: `t:<test id>` (ADR-0206 D15) — 38 bytes, under the 64
/// the APNs header and the relay allow. The route writes it into the `push_system` payload, the
/// notifier claims the dispatch log by it, and the diagnostics read the test's result by it, so it
/// has exactly one spelling.
pub fn test_notification_collapse_id(test_id: Uuid) -> String {
    format!("t:{}", hyphenated_lower(test_id))
}

/// One active push token of the member a system push is for.
#[derive(Debug, Clone)]
pub struct SystemTarget {
    pub token_id: Uuid,
    pub device_id: Uuid,
    pub device_platform: String,
    pub apns_token: String,
    pub apns_env: String,
    pub apns_topic: String,
}

/// The most devices **one system push** reaches (#4341 security review H-1).
///
/// A test notification used to go to every active token of the member, so one `POST` made as many
/// relay calls as the member had devices — and nothing limits how many a member registers. The relay
/// answers 429 past its server-wide budget (60 a minute by default) and a regular push that meets a
/// 429 retries for about three minutes and then gives up, so one member with enough devices could
/// push other people's pushes out. With this cap the product is at most
/// `SYSTEM_PUSH_MAX_TARGETS × TEST_PUSH_PER_WINDOW` = 15 relay calls per member per minute.
///
/// The devices kept are the **most recently registered or refreshed** (`push_token.updated_at`: a
/// registration sets it and a re-registration of the same token refreshes it). It is one
/// constant on purpose: [`system_targets`] applies it to the delivery and
/// [`crate::reserve_test_push_in_tx`] applies it to the `deviceCount` it reports, so the number the
/// person is told is the number of devices the push goes to. The diagnostics' `devices.active` stays
/// the member's real count. Every `push_system` reason shares it (a later producer such as ADR-0208's
/// failed-schedule push inherits the cap and may raise it by its own ADR).
pub const SYSTEM_PUSH_MAX_TARGETS: i64 = 5;

/// How long a test notification may wait, from the moment it was pressed to the moment the notifier
/// claims it, and still be sent: five minutes (ADR-0206 증보 4 G3).
///
/// A test asks "does the delivery path work now", so an answer that arrives minutes late says
/// nothing — and a notifier that was stopped for a while would otherwise send its whole backlog the
/// moment it starts. The number sits between the ladder the diagnostics already use — a test is
/// `stalled` to the person at 30 s ([`crate::TEST_STALLED_AFTER_SECS`]), "no longer in flight" at
/// 2 minutes, and no evidence about the relay now at 15 ([`crate::diagnostics::RELAY_LOOKBACK_SECS`])
/// — and above the longest a *fresh* test is retried after our own database failed (the backoff
/// 2·4·8·16·32·60·60 s is 182 s over `NOTIFIER_MAX_ATTEMPTS` = 8), so a retry is never cut short.
/// It is measured from `outbox.created_at` by the database's own clock.
pub const TEST_NOTIFICATION_MAX_AGE_SECS: i64 = 300;

/// The collapse id of one silent badge sync: `b:<ref id>` (ADR-0109 D6, #7494) — 38 bytes, under
/// the 64 the APNs header and the relay allow. Distinct per emitted row so the relay's 60-second
/// replay cache never drops a `5 -> 0 -> 5 -> 0` cycle; the relay collapses on `b:<device_id>` when
/// talking to APNs.
pub fn badge_sync_collapse_id(ref_id: Uuid) -> String {
    format!("b:{}", hyphenated_lower(ref_id))
}

/// How long a `badge_sync` row may wait before it is claimed and still be sent: five minutes.
/// A notifier that was stopped for hours should not burst stale badge syncs on boot.
pub const BADGE_SYNC_MAX_AGE_SECS: i64 = 300;

/// The collapse id of one agent-invite notice: `i:<notice id>` (ADR-0162 증보 18 IV7, #8079). The
/// notice row is one recipient's and one event's, so neither the dispatch log's unique key nor the
/// relay's replay cache can take the inviter's push for another admin's, or the entry's for the
/// second use's — and a retry carries the same id.
pub fn agent_invite_collapse_id(notification_id: Uuid) -> String {
    format!("i:{}", hyphenated_lower(notification_id))
}

/// How old an agent-invite push may be when it is claimed and still be sent: 24 hours. A notifier
/// that was stopped still delivers the day's security notices when it starts; an older one is a
/// line in the app only. It is not a retry budget — that is `NOTIFIER_MAX_ATTEMPTS`.
pub const AGENT_INVITE_PUSH_MAX_AGE_SECS: i64 = 24 * 60 * 60;

/// The collapse id of one push about reports: `r:<random id>` (ADR-0241 D7, #8175). The id is made for this push and this
/// person and written nowhere else, so that nothing on the phone or at the relay leads to the case or tells that two people
/// were told about the same one.
pub fn moderation_report_collapse_id(ref_id: Uuid) -> String {
    format!("{MODERATION_REPORT_PREFIX}{}", hyphenated_lower(ref_id))
}

const MODERATION_REPORT_PREFIX: &str = "r:";

/// How old a push about reports may be when it is claimed and still be sent: 24 hours, as for an invite. The case it was
/// written for has had its one reminder by then.
pub const MODERATION_REPORT_PUSH_MAX_AGE_SECS: i64 = 24 * 60 * 60;

/// May a push about reports go to this person now?
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReportPushGate {
    /// Yes, and the dispatch log holds a claim for each of the targets it was asked about.
    Go,
    /// They paused their notifications (ADR-0206 I6). Only the test notification and the two invite notices ring anyway.
    Paused,
    /// One reached them within the last hour. It said the same sentence.
    ToldThisHour,
    /// They do not run the workspace any more.
    NotTheirs,
    /// Another one is on its way to them. Ask again: it may still fail.
    AnotherOnItsWay,
}

/// Decide it, and claim the dispatches in the same transaction. The lock on the person is what keeps two notifiers from both
/// finding that nothing was sent; it is let go when the transaction ends, before anything goes over the network.
///
/// The hour is a moving one and is counted from the first try of the last push that Apple accepted in the end. One that was
/// refused, or that is still being tried after `UNSETTLED_AFTER_SECS`, does not keep the next one back. The rows of the same
/// push (`collapse_id`) are not looked at: that is this one, tried again.
///
/// The pause is the one that judgment reads. Work hours are judged nowhere yet (ADR-0206 N7); when they are, they belong here
/// as well.
pub async fn claim_report_push_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    collapse_id: &str,
    targets: &[SystemTarget],
) -> Result<ReportPushGate, DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('momo.push.moderation_report:' || $1::text, 0))")
        .bind(member_id)
        .execute(&mut *conn)
        .await?;
    // A statement of its own, after the lock: it sees what the one before committed.
    let (runs_it, paused, told, on_its_way): (bool, bool, bool, bool) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM workspace_membership w \
                         WHERE w.workspace_id = $1 AND w.member_id = $2 AND w.role IN ('owner', 'admin')), \
                EXISTS (SELECT 1 FROM notification_rule nr \
                         WHERE nr.workspace_id = $1 AND nr.member_id = $2 \
                           AND nr.dnd AND (nr.dnd_until IS NULL OR nr.dnd_until > now())), \
                coalesce(bool_or(l.apns_status = 200), false), \
                coalesce(bool_or(l.apns_status IS NULL AND l.created_at > now() - make_interval(secs => $5::double precision)), false) \
           FROM push_dispatch_log l \
          WHERE l.workspace_id = $1 AND l.member_id = $2 AND l.created_at > now() - interval '1 hour' \
            AND starts_with(l.collapse_id, $3) AND l.collapse_id <> $4",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(MODERATION_REPORT_PREFIX)
    .bind(collapse_id)
    .bind(UNSETTLED_AFTER_SECS)
    .fetch_one(&mut *conn)
    .await?;
    if !runs_it {
        return Ok(ReportPushGate::NotTheirs);
    }
    if paused {
        return Ok(ReportPushGate::Paused);
    }
    if told {
        return Ok(ReportPushGate::ToldThisHour);
    }
    if on_its_way {
        return Ok(ReportPushGate::AnotherOnItsWay);
    }
    for target in targets {
        claim_system_dispatch(conn, workspace_id, member_id, target.token_id, collapse_id).await?;
    }
    Ok(ReportPushGate::Go)
}

/// The active **iOS** tokens of **one** member, in the tenant the transaction is bound to — the
/// most recent [`SYSTEM_PUSH_MAX_TARGETS`] of them, newest first (ADR-0109 D6, #7494).
///
/// Same tenant, member and token predicates as [`system_targets`], narrowed to `d.platform = 'ios'`
/// because desktop dock badges sync in real time and Android is out of scope. Every predicate names
/// `workspace_id` and `member_id` explicitly because the notifier's pool is BYPASSRLS.
pub async fn ios_badge_sync_targets(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Vec<SystemTarget>, DbError> {
    let rows = sqlx::query(
        "SELECT t.id AS token_id, \
                d.id AS device_id, \
                d.platform::text AS platform, \
                t.apns_token, \
                t.env::text AS env, \
                t.topic \
           FROM push_token t \
           JOIN device d \
             ON d.id = t.device_id \
            AND d.workspace_id = $1 \
            AND d.platform = 'ios' \
           JOIN member mem \
             ON mem.id = t.member_id \
            AND mem.workspace_id = $1 \
            AND mem.status = 'active' \
            AND mem.deleted_at IS NULL \
            AND mem.kind = 'human' \
          WHERE t.workspace_id = $1 \
            AND t.member_id = $2 \
            AND t.invalidated_at IS NULL \
          ORDER BY t.updated_at DESC, t.id DESC \
          LIMIT $3",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(SYSTEM_PUSH_MAX_TARGETS)
    .fetch_all(&mut *conn)
    .await?;
    let mut targets = Vec::with_capacity(rows.len());
    for row in rows {
        targets.push(SystemTarget {
            token_id: row.try_get("token_id")?,
            device_id: row.try_get("device_id")?,
            device_platform: row.try_get("platform")?,
            apns_token: row.try_get("apns_token")?,
            apns_env: row.try_get("env")?,
            apns_topic: row.try_get("topic")?,
        });
    }
    Ok(targets)
}

/// The active tokens of **one** member, in the tenant the transaction is bound to — the most recent
/// [`SYSTEM_PUSH_MAX_TARGETS`] of them, newest first.
///
/// "Active" is the judgment's definition of a token that can receive a push: `invalidated_at IS
/// NULL`, on a `device` of this workspace, owned by a member who is an active, undeleted human.
/// Every predicate names `workspace_id` and `member_id` — the notifier's pool is BYPASSRLS, so the
/// GUC is not what keeps this off another tenant's tokens.
pub async fn system_targets(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Vec<SystemTarget>, DbError> {
    let rows = sqlx::query(
        "SELECT t.id AS token_id, \
                d.id AS device_id, \
                d.platform::text AS platform, \
                t.apns_token, \
                t.env::text AS env, \
                t.topic \
           FROM push_token t \
           JOIN device d \
             ON d.id = t.device_id \
            AND d.workspace_id = $1 \
           JOIN member mem \
             ON mem.id = t.member_id \
            AND mem.workspace_id = $1 \
            AND mem.status = 'active' \
            AND mem.deleted_at IS NULL \
            AND mem.kind = 'human' \
          WHERE t.workspace_id = $1 \
            AND t.member_id = $2 \
            AND t.invalidated_at IS NULL \
          ORDER BY t.updated_at DESC, t.id DESC \
          LIMIT $3",
    )
    .bind(workspace_id)
    .bind(member_id)
    .bind(SYSTEM_PUSH_MAX_TARGETS)
    .fetch_all(&mut *conn)
    .await?;
    let mut targets = Vec::with_capacity(rows.len());
    for row in rows {
        targets.push(SystemTarget {
            token_id: row.try_get("token_id")?,
            device_id: row.try_get("device_id")?,
            device_platform: row.try_get("platform")?,
            apns_token: row.try_get("apns_token")?,
            apns_env: row.try_get("env")?,
            apns_topic: row.try_get("topic")?,
        });
    }
    Ok(targets)
}

/// What one system push says, apart from who it goes to: the reason and category on the wire,
/// the channel it is about (if any), the collapse id the producer chose and the badge.
#[derive(Debug, Clone)]
pub struct SystemPush<'a> {
    pub reason: PushReason,
    pub category: PushCategory,
    pub channel_id: Option<Uuid>,
    pub collapse_id: &'a str,
    /// The member's real unread count, **not 0**: a badge of 0 on this alert would clear the app
    /// icon's badge as a side effect of pressing 「시험 알림」.
    pub badge: i64,
}

/// Build the dispatch for one target of a system push.
///
/// Every id the push does not have is the nil UUID: `message_id` always (a system push names no
/// message), and `channel_id` / `thread_id` unless the push is about a channel (then both are that
/// channel, the way a plain channel message's are). The test notification has no channel, so all
/// three are nil — which the relay accepts (it checks "not empty", and UUID shape only for
/// `approval_id`) and which the Swift parser accepts (a nil UUID is a valid UUID).
pub fn system_dispatch_target(
    server_id: &str,
    workspace_id: Uuid,
    target: &SystemTarget,
    push: &SystemPush<'_>,
) -> DispatchTarget {
    let channel = push.channel_id.unwrap_or_else(Uuid::nil);
    DispatchTarget {
        server_id: server_id.to_string(),
        workspace_id,
        device_id: target.device_id,
        device_platform: target.device_platform.clone(),
        apns_token: target.apns_token.clone(),
        apns_env: target.apns_env.clone(),
        apns_topic: target.apns_topic.clone(),
        collapse_id: push.collapse_id.to_string(),
        badge: push.badge,
        reason: push.reason,
        thread_id: channel,
        category: push.category,
        approval_id: None,
        channel_id: channel,
        message_id: Uuid::nil(),
    }
}

/// The dispatch of one silent badge sync (`badge_sync` under `momo.system`, no channel, no message,
/// no thread — nil-UUID sentinels only).
pub fn badge_sync_dispatch_target(
    server_id: &str,
    workspace_id: Uuid,
    target: &SystemTarget,
    collapse_id: &str,
    badge: i64,
) -> DispatchTarget {
    system_dispatch_target(
        server_id,
        workspace_id,
        target,
        &SystemPush {
            reason: PushReason::BadgeSync,
            category: PushCategory::System,
            channel_id: None,
            collapse_id,
            badge,
        },
    )
}

/// The dispatch of one test notification (`test_notification` under `momo.system`, no channel).
pub fn test_notification_dispatch_target(
    server_id: &str,
    workspace_id: Uuid,
    target: &SystemTarget,
    collapse_id: &str,
    badge: i64,
) -> DispatchTarget {
    system_dispatch_target(
        server_id,
        workspace_id,
        target,
        &SystemPush {
            reason: PushReason::TestNotification,
            category: PushCategory::System,
            channel_id: None,
            collapse_id,
            badge,
        },
    )
}

/// The dispatch of one notice that is no test and no badge (`momo.system`): an agent invite's, about its channel, or a
/// report's, about none.
pub fn notice_dispatch_target(
    server_id: &str,
    workspace_id: Uuid,
    target: &SystemTarget,
    reason: PushReason,
    channel_id: Option<Uuid>,
    collapse_id: &str,
    badge: i64,
) -> DispatchTarget {
    system_dispatch_target(
        server_id,
        workspace_id,
        target,
        &SystemPush {
            reason,
            category: PushCategory::System,
            channel_id,
            collapse_id,
            badge,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch::PushDispatch;

    fn target() -> SystemTarget {
        SystemTarget {
            token_id: Uuid::from_u128(0x10),
            device_id: Uuid::from_u128(0x20),
            device_platform: "ios".to_string(),
            apns_token: "deadbeefdeadbeefdeadbeefdeadbeef".to_string(),
            apns_env: "sandbox".to_string(),
            apns_topic: "app.momo.ios".to_string(),
        }
    }

    /// ADR-0206 D15: one spelling, 38 bytes, a prefix no message collapse id (`m:`), approval
    /// settlement (`as:`) or bulk representative (`o:`) shares.
    #[test]
    fn the_test_collapse_id_is_t_prefix_plus_the_test_id() {
        let id = Uuid::parse_str("0198f0a2-1234-7abc-8def-0123456789ab").unwrap();
        let collapse = test_notification_collapse_id(id);
        assert_eq!(collapse, "t:0198f0a2-1234-7abc-8def-0123456789ab");
        assert_eq!(collapse.len(), 38);
        assert!(
            collapse.len() <= 64,
            "apns-collapse-id is capped at 64 bytes"
        );
        assert_ne!(
            collapse,
            crate::dispatch::collapse_id(id),
            "a test must never share a dispatch-log key with a message push"
        );
    }

    /// The envelope of a test notification: `test_notification` under `momo.system`, the nil-UUID
    /// sentinel for the channel, message and thread, no `approval_id`, and the member's real badge.
    #[test]
    fn a_test_notification_dispatch_uses_the_nil_sentinel_and_the_system_category() {
        let workspace = Uuid::from_u128(0x01);
        let dispatch = PushDispatch::new(&test_notification_dispatch_target(
            "momo-test",
            workspace,
            &target(),
            "t:abc",
            7,
        ));
        let value = serde_json::to_value(&dispatch).expect("serialize");
        let nil = "00000000-0000-0000-0000-000000000000";
        assert_eq!(value["reason"], "test_notification");
        assert_eq!(value["category"], "momo.system");
        assert_eq!(value["channel_id"], nil);
        assert_eq!(value["message_id"], nil);
        assert_eq!(value["thread_id"], nil);
        assert_eq!(value["collapse_id"], "t:abc");
        assert_eq!(
            value["badge"], 7,
            "the badge is the unread count, never a reset to 0"
        );
        assert!(
            value.get("approval_id").is_none(),
            "only the two approval categories carry an approval id"
        );
    }

    /// A system push about a channel puts that channel on both the channel and the thread id (as a
    /// plain channel message does) and still names no message.
    #[test]
    fn a_channel_system_push_keeps_the_message_nil() {
        let channel = Uuid::from_u128(0xc0);
        let built = system_dispatch_target(
            "momo-test",
            Uuid::from_u128(0x01),
            &target(),
            &SystemPush {
                reason: PushReason::TestNotification,
                category: PushCategory::System,
                channel_id: Some(channel),
                collapse_id: "s:x:1",
                badge: 0,
            },
        );
        assert_eq!(built.channel_id, channel);
        assert_eq!(built.thread_id, channel);
        assert_eq!(built.message_id, Uuid::nil());
    }

    /// ADR-0109 D6 (#7494): the silent badge sync envelope carries only nil-UUID sentinels,
    /// `badge_sync` under `momo.system`, no `approval_id`, and the member's new `unread_badge`.
    #[test]
    fn a_badge_sync_dispatch_uses_nil_sentinels_and_b_prefix() {
        let id = Uuid::parse_str("0198f0a2-1234-7abc-8def-0123456789ab").unwrap();
        let collapse = badge_sync_collapse_id(id);
        assert_eq!(collapse, "b:0198f0a2-1234-7abc-8def-0123456789ab");
        assert_eq!(collapse.len(), 38);
        assert!(collapse.len() <= 64);
        assert_ne!(collapse, test_notification_collapse_id(id));

        let workspace = Uuid::from_u128(0x01);
        let dispatch = PushDispatch::new(&badge_sync_dispatch_target(
            "momo-test",
            workspace,
            &target(),
            &collapse,
            0,
        ));
        let value = serde_json::to_value(&dispatch).expect("serialize");
        let nil = "00000000-0000-0000-0000-000000000000";
        assert_eq!(value["reason"], "badge_sync");
        assert_eq!(value["category"], "momo.system");
        assert_eq!(value["channel_id"], nil);
        assert_eq!(value["message_id"], nil);
        assert_eq!(value["thread_id"], nil);
        assert_eq!(value["collapse_id"], collapse);
        assert_eq!(value["badge"], 0);
        assert!(value.get("approval_id").is_none());
    }
}
