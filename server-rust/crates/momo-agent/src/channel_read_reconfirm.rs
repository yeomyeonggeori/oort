//! 90-day periodic reconfirmation notifications for live wider channel read
//! grants (ADR-0229 D2 R29 · D3 「읽는 단계」 · 수용 기준 「접근 회수·기록」,
//! #7758).
//!
//! ## Core invariants
//!
//! * **No expiration, no timestamp reset, zero scope change.** Emitting a
//!   90-day or 180-day reconfirmation notification never writes to
//!   `agent_channel_read_grant` — `tier`, `approved_at` (②'s start timestamp),
//!   and `revoked_at` remain untouched even when nobody responds.
//! * **Exact 90-day cadence.** Strictly before 90 days (`elapsed < 90d`): 0
//!   notifications. At 90 days (`cycle = 1`), 180 days (`cycle = 2`), and every
//!   subsequent 90-day boundary: at most one notification per
//!   `(workspace_id, recipient_member_id, grant_id, cycle)`.
//! * **Closed recipient set.** Only the grant's approving admin (if still an
//!   active non-guest workspace/channel admin) and the target agent's current
//!   active non-guest human owner receive the notification. When both roles are
//!   the same person, that person receives exactly one notification per cycle.
//! * **Zero channel leak.** Notification summary lines and realtime frames
//!   carry zero channel names, zero channel IDs, and zero message bodies.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Duration, Utc};
use momo_db::DbError;
use serde_json::json;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::channel_access_request::{
    decode_notification_row, sanitize_agent_label, ChannelAccessNotification,
};
use crate::channel_read_grant::{load_agent_current_owner_in_tx, ChannelReadTier};

/// Notification kind stored in `agent_channel_access_notification.kind` (R29).
pub const ACCESS_NOTIF_KIND_RECONFIRM_90D: &str = "reconfirm_90d";

/// Audit action recorded once per newly emitted 90-day reconfirmation notice.
pub const AUDIT_CHANNEL_READ_GRANT_RECONFIRM_NOTIFIED: &str =
    "channel.agent_read_grant.reconfirm_notified";
pub const AUDIT_CHANNEL_READ_GRANT_RECONFIRM_NOTIFIED_SCHEMA: &str =
    "momo.channel.agent_read_grant.reconfirm_notified.v1";

/// Cadence of periodic channel read-grant reconfirmation notifications (R29).
pub const RECONFIRM_INTERVAL_DAYS: i64 = 90;
const RECONFIRM_INTERVAL_SECS: i64 = RECONFIRM_INTERVAL_DAYS * 86_400;

/// Compute the current 90-day reconfirmation cycle number (`1` at 90d, `2` at
/// 180d, ...) for a grant approved at `approved_at` observed at `now`.
///
/// Returns `None` whenever `now - approved_at < 90 days` (including 1 ms before
/// the 90-day mark).
pub fn due_reconfirmation_cycle(approved_at: DateTime<Utc>, now: DateTime<Utc>) -> Option<u32> {
    let elapsed = now.signed_duration_since(approved_at);
    if elapsed < Duration::days(RECONFIRM_INTERVAL_DAYS) {
        return None;
    }
    let secs = elapsed.num_seconds();
    if secs < RECONFIRM_INTERVAL_SECS {
        return None;
    }
    u32::try_from(secs / RECONFIRM_INTERVAL_SECS).ok()
}

/// Deduplicate the eligible recipients (approving admin and current agent owner)
/// for one 90-day reconfirmation cycle.
///
/// When both roles refer to the same human member, returns exactly one entry so
/// they receive one notification per cycle (ADR-0229 R29 · #7758).
pub fn reconfirmation_recipients(
    approver_member_id: Option<Uuid>,
    current_owner_member_id: Option<Uuid>,
) -> Vec<Uuid> {
    let mut recipients = Vec::with_capacity(2);
    if let Some(approver) = approver_member_id {
        recipients.push(approver);
    }
    if let Some(owner) = current_owner_member_id {
        if !recipients.contains(&owner) {
            recipients.push(owner);
        }
    }
    recipients
}

/// Short summary line for a 90-day reconfirmation notification.
///
/// Structurally omits channel name, channel id, and message body.
pub fn reconfirm_90d_notice_line(agent_display_name: &str, cycle: u32) -> String {
    let name = sanitize_agent_label(agent_display_name);
    let days = u64::from(cycle) * (RECONFIRM_INTERVAL_DAYS as u64);
    format!("에이전트 「{name}」의 채널 읽기 승인({days}일)을 다시 확인해 주세요")
}

/// Emit due 90-day reconfirmation notifications for every live wider (`②`/`③`)
/// `agent_channel_read_grant` in `workspace_id` at observation time `now`
/// (ADR-0229 R29, #7758).
///
/// Strictly read-only on `agent_channel_read_grant`: never revokes, downgrades,
/// expires, or modifies `approved_at`. Idempotent per `(grant_id, cycle, recipient)`
/// via `agent_channel_access_notification_dedup_uq`.
pub async fn emit_due_read_grant_reconfirm_notices_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    now: DateTime<Utc>,
) -> Result<Vec<ChannelAccessNotification>, DbError> {
    let cutoff = now - Duration::days(RECONFIRM_INTERVAL_DAYS);
    let grant_rows = sqlx::query(
        "SELECT g.id AS grant_id, \
                g.channel_id, \
                g.agent_member_id, \
                g.tier, \
                g.approved_at, \
                am.display_name AS agent_display_name, \
                CASE WHEN g.approved_by_member_id IS NOT NULL \
                      AND EXISTS ( \
                        SELECT 1 \
                          FROM member approver \
                          JOIN workspace_membership awm \
                            ON awm.workspace_id = approver.workspace_id \
                           AND awm.member_id = approver.id \
                         WHERE approver.workspace_id = g.workspace_id \
                           AND approver.id = g.approved_by_member_id \
                           AND approver.kind = 'human' \
                           AND approver.status = 'active' \
                           AND approver.deleted_at IS NULL \
                           AND awm.role <> 'guest' \
                           AND ( \
                             awm.role IN ('owner', 'admin') \
                             OR EXISTS ( \
                               SELECT 1 \
                                 FROM membership acm \
                                WHERE acm.workspace_id = g.workspace_id \
                                  AND acm.channel_id = g.channel_id \
                                  AND acm.member_id = approver.id \
                                  AND acm.left_at IS NULL \
                                  AND acm.role IN ('owner', 'admin') \
                             ) \
                           ) \
                      ) \
                     THEN g.approved_by_member_id \
                     ELSE NULL \
                END AS eligible_approver_id \
           FROM agent_channel_read_grant g \
           JOIN member am \
             ON am.workspace_id = g.workspace_id \
            AND am.id = g.agent_member_id \
            AND am.kind = 'agent' \
            AND am.deleted_at IS NULL \
          WHERE g.workspace_id = $1 \
            AND g.revoked_at IS NULL \
            AND g.tier IN ('since_approved', 'history') \
            AND g.approved_at <= $2 \
          ORDER BY g.id",
    )
    .bind(workspace_id)
    .bind(cutoff)
    .fetch_all(&mut *conn)
    .await?;

    if grant_rows.is_empty() {
        return Ok(Vec::new());
    }

    struct PendingReconfirmGrant {
        grant_id: Uuid,
        channel_id: Uuid,
        agent_member_id: Uuid,
        tier: ChannelReadTier,
        approved_at: DateTime<Utc>,
        cycle: u32,
        days: u64,
        summary_line: String,
        dedup_key: String,
        recipients: Vec<Uuid>,
    }

    let mut owner_cache: HashMap<Uuid, Option<Uuid>> = HashMap::new();
    let mut candidates: Vec<PendingReconfirmGrant> = Vec::with_capacity(grant_rows.len());
    let mut candidate_recipient_set: HashSet<Uuid> = HashSet::new();
    let mut candidate_dedup_keys: Vec<String> = Vec::with_capacity(grant_rows.len());

    for row in grant_rows {
        let grant_id: Uuid = row.try_get("grant_id")?;
        let channel_id: Uuid = row.try_get("channel_id")?;
        let agent_member_id: Uuid = row.try_get("agent_member_id")?;
        let tier_raw: String = row.try_get("tier")?;
        let Some(tier) = ChannelReadTier::parse(&tier_raw) else {
            continue;
        };
        if tier == ChannelReadTier::MentionThread {
            continue;
        }
        let approved_at: DateTime<Utc> = row.try_get("approved_at")?;
        let Some(cycle) = due_reconfirmation_cycle(approved_at, now) else {
            continue;
        };
        let agent_display_name: String = row.try_get("agent_display_name")?;
        let eligible_approver_id: Option<Uuid> = row.try_get("eligible_approver_id")?;
        let current_owner_id = if let Some(&cached) = owner_cache.get(&agent_member_id) {
            cached
        } else {
            let loaded = load_agent_current_owner_in_tx(conn, workspace_id, agent_member_id)
                .await?
                .flatten();
            owner_cache.insert(agent_member_id, loaded);
            loaded
        };

        let recipients = reconfirmation_recipients(eligible_approver_id, current_owner_id);
        if recipients.is_empty() {
            continue;
        }

        let summary_line = reconfirm_90d_notice_line(&agent_display_name, cycle);
        let dedup_key = format!("reconfirm_90d:{grant_id}:{cycle}");
        let days = u64::from(cycle) * (RECONFIRM_INTERVAL_DAYS as u64);

        for &recipient_id in &recipients {
            candidate_recipient_set.insert(recipient_id);
        }
        candidate_dedup_keys.push(dedup_key.clone());
        candidates.push(PendingReconfirmGrant {
            grant_id,
            channel_id,
            agent_member_id,
            tier,
            approved_at,
            cycle,
            days,
            summary_line,
            dedup_key,
            recipients,
        });
    }

    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    // Read-only pre-filter against `agent_channel_access_notification_dedup_uq` so
    // already-notified cycles never execute `INSERT ... ON CONFLICT DO NOTHING`,
    // never fire the BEFORE INSERT trigger, never allocate a transaction XID, and
    // never leave dead tuples behind (#7758 review High-2).
    let candidate_recipients: Vec<Uuid> = candidate_recipient_set.into_iter().collect();
    let existing_rows = sqlx::query(
        "SELECT recipient_member_id, dedup_key \
           FROM agent_channel_access_notification \
          WHERE workspace_id = $1 \
            AND recipient_member_id = ANY($2) \
            AND kind = $3 \
            AND dedup_key = ANY($4)",
    )
    .bind(workspace_id)
    .bind(&candidate_recipients)
    .bind(ACCESS_NOTIF_KIND_RECONFIRM_90D)
    .bind(&candidate_dedup_keys)
    .fetch_all(&mut *conn)
    .await?;

    let mut already_emitted: HashMap<String, Vec<Uuid>> =
        HashMap::with_capacity(existing_rows.len());
    for row in existing_rows {
        let recipient_id: Uuid = row.try_get("recipient_member_id")?;
        let dedup_key: String = row.try_get("dedup_key")?;
        already_emitted
            .entry(dedup_key)
            .or_default()
            .push(recipient_id);
    }

    let mut inserted = Vec::new();
    for candidate in candidates {
        let emitted_for_key = already_emitted.get(&candidate.dedup_key);
        for recipient_id in candidate.recipients {
            if emitted_for_key.is_some_and(|rs| rs.contains(&recipient_id)) {
                continue;
            }
            let notif_row = sqlx::query(
                "INSERT INTO agent_channel_access_notification \
                   (workspace_id, recipient_member_id, kind, channel_id, agent_member_id, \
                    request_id, grant_id, requested_tier, execution_place, dedup_key, summary_line) \
                 SELECT $1, $2, $3, $4, $5, NULL, $6, $7, NULL, $8, $9 \
                  WHERE NOT EXISTS ( \
                    SELECT 1 \
                      FROM agent_channel_access_notification existing \
                     WHERE existing.workspace_id = $1 \
                       AND existing.recipient_member_id = $2 \
                       AND existing.kind = $3 \
                       AND existing.dedup_key = $8 \
                  ) \
                 ON CONFLICT (workspace_id, recipient_member_id, kind, dedup_key) DO NOTHING \
                 RETURNING id, workspace_id, recipient_member_id, kind, channel_id, \
                           agent_member_id, request_id, grant_id, requested_tier, \
                           execution_place, summary_line, created_at, read_at",
            )
            .bind(workspace_id)
            .bind(recipient_id)
            .bind(ACCESS_NOTIF_KIND_RECONFIRM_90D)
            .bind(candidate.channel_id)
            .bind(candidate.agent_member_id)
            .bind(candidate.grant_id)
            .bind(candidate.tier.as_str())
            .bind(&candidate.dedup_key)
            .bind(&candidate.summary_line)
            .fetch_optional(&mut *conn)
            .await?;

            if let Some(notif_row) = notif_row {
                let notice = decode_notification_row(&notif_row)?;
                momo_db::audit::write_audit(
                    conn,
                    &momo_db::audit::AuditEntry::new(
                        workspace_id,
                        AUDIT_CHANNEL_READ_GRANT_RECONFIRM_NOTIFIED,
                    )
                    .about(candidate.agent_member_id)
                    .target("channel", candidate.channel_id)
                    .with_schema(
                        AUDIT_CHANNEL_READ_GRANT_RECONFIRM_NOTIFIED_SCHEMA,
                        json!({
                            "grantId": candidate.grant_id,
                            "notificationId": notice.id,
                            "recipientMemberId": recipient_id,
                            "cycle": candidate.cycle,
                            "days": candidate.days,
                            "tier": candidate.tier.as_str(),
                            "approvedAtMs": candidate.approved_at.timestamp_millis(),
                        }),
                    ),
                )
                .await?;
                inserted.push(notice);
            }
        }
    }

    Ok(inserted)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ts(ms: i64) -> DateTime<Utc> {
        DateTime::from_timestamp_millis(ms).expect("valid timestamp")
    }

    #[test]
    fn reconfirm_cycle_is_none_before_90d_and_increments_at_90d_and_180d() {
        let approved = ts(1_796_000_000_000);
        assert_eq!(due_reconfirmation_cycle(approved, approved), None);
        assert_eq!(
            due_reconfirmation_cycle(approved, approved - Duration::seconds(1)),
            None
        );
        assert_eq!(
            due_reconfirmation_cycle(
                approved,
                approved + Duration::days(90) - Duration::milliseconds(1)
            ),
            None,
            "1ms before 90 days must emit 0 notifications"
        );
        assert_eq!(
            due_reconfirmation_cycle(approved, approved + Duration::days(90)),
            Some(1),
            "exact 90 days must hit cycle 1"
        );
        assert_eq!(
            due_reconfirmation_cycle(
                approved,
                approved + Duration::days(180) - Duration::milliseconds(1)
            ),
            Some(1),
            "1ms before 180 days stays in cycle 1"
        );
        assert_eq!(
            due_reconfirmation_cycle(approved, approved + Duration::days(180)),
            Some(2),
            "exact 180 days must hit cycle 2"
        );
        assert_eq!(
            due_reconfirmation_cycle(approved, approved + Duration::days(270)),
            Some(3)
        );
    }

    #[test]
    fn reconfirm_recipients_deduplicates_when_approver_and_owner_are_same_person() {
        let admin = Uuid::from_u128(0x7758_0000_0000_4000_8000_0000_0000_0001);
        let owner = Uuid::from_u128(0x7758_0000_0000_4000_8000_0000_0000_0002);

        assert_eq!(
            reconfirmation_recipients(Some(admin), Some(owner)),
            vec![admin, owner],
            "distinct approver and owner each receive once"
        );
        assert_eq!(
            reconfirmation_recipients(Some(admin), Some(admin)),
            vec![admin],
            "same human holding both roles receives once per cycle"
        );
        assert_eq!(reconfirmation_recipients(Some(admin), None), vec![admin]);
        assert_eq!(reconfirmation_recipients(None, Some(owner)), vec![owner]);
        assert_eq!(reconfirmation_recipients(None, None), Vec::<Uuid>::new());
    }

    #[test]
    fn reconfirm_notice_line_names_agent_and_days_without_channel_leak() {
        let line90 = reconfirm_90d_notice_line("릴리스 봇", 1);
        assert!(line90.contains("릴리스 봇"));
        assert!(line90.contains("90일"));
        let line180 = reconfirm_90d_notice_line("릴리스 봇", 2);
        assert!(line180.contains("180일"));
    }
}
