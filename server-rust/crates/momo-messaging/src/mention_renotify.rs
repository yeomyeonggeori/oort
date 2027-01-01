//! Privacy-preserving mention re-notification (ADR-0199 증보 3, #7508 A1).
//!
//! ## Core boundary: total write/read separation
//!
//! * **Write** ([`request_mention_renotify_in_tx`]): validates only the caller's
//!   human/channel/authorship rights, objective source-message facts (R1),
//!   per-message once + per-workspace/requester 24h cap of 3 (R2), and inserts
//!   one append-only row into `mention_renotify_request`. It **never** reads or
//!   writes `read_state`, `inbox_item`, `notification_pref`, `notification_rule`,
//!   `push_token`, `outbox`, `message_reminder`, `channel_seq`, or the target
//!   member's `membership` / `status`.
//! * **Read** ([`latest_valid_mention_renotify_in_tx`]): runs **only** for the
//!   recipient's own first-page full-person `GET /v1/workspaces/{ws}/inbox`.
//!   Re-evaluates the 24h display window, live message/channel/membership
//!   integrity, existing `inbox_item` with `'mention' = ANY(reasons)`, both
//!   `i.read_at IS NULL` and `COALESCE(rs.last_read_seq, 0) < m.seq`, and
//!   DND / work-hours schedule / channel mute + `mention_overrides_mute` /
//!   `kinds.mentionHuman` (R3), returning at most one latest valid item with
//!   zero side effects.
//! * **Retention** ([`workspaces_with_expired_mention_renotify_requests`] +
//!   [`delete_expired_mention_renotify_requests_in_tx`]): two-pool sweep over
//!   `retain_until < now()` (7 days from request creation, covering the entire
//!   7-day source-message eligibility window).

use std::collections::BTreeSet;

use chrono::{DateTime, Duration, Utc};
use momo_db::{DbError, PgConnection};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::Row;
use uuid::Uuid;

use crate::notification_prefs::{is_schedule_quiet_now_in_tx, mention_human_all_surfaces_off};
use crate::notification_rule::pause_in_force;
use crate::read_state::{is_mention_boundary, MENTION_PROPS_KEY};

/// Source message must be at least 24 hours old (inclusive: `<= now() - 24h`).
pub const MENTION_RENOTIFY_MIN_AGE_HOURS: i64 = 24;
/// Source message must be younger than 7 days (strict: `> now() - 7d`).
pub const MENTION_RENOTIFY_MAX_AGE_DAYS: i64 = 7;
/// Rolling quota window and recipient visibility window (24 hours).
pub const MENTION_RENOTIFY_WINDOW_HOURS: i64 = 24;
/// Maximum re-notification requests per `(workspace_id, requester_member_id)` in 24 hours.
pub const MENTION_RENOTIFY_MAX_PER_24H: usize = 3;

/// Broadcast/group mention words forbidden in R1 (both `@word` and `<@word>`, case-insensitive).
pub const GROUP_MENTION_WORDS: [&str; 6] = ["channel", "here", "everyone", "all", "모두", "전체"];

const LOCK_DOMAIN_WS: &[u8] = b"momo.mention_renotify.ws.v1:";
const LOCK_DOMAIN_REQ: &[u8] = b"momo.mention_renotify.req.v1:";

/// Deterministic 2-`int4` PostgreSQL advisory lock key pair scoped by workspace
/// (`key1`) and `(workspace, requester)` (`key2`) (ADR-0199 증보 3 A1).
///
/// Using PostgreSQL's 2-argument `pg_advisory_xact_lock(int4, int4)` places the
/// lock in the `objsubid = 2` key space (disjoint from all 1-bigint locks) and
/// separates workspaces into distinct `classid` namespaces.
pub fn mention_renotify_lock_keys(workspace_id: Uuid, requester_member_id: Uuid) -> (i32, i32) {
    let mut h1 = Sha256::new();
    h1.update(LOCK_DOMAIN_WS);
    h1.update(workspace_id.as_bytes());
    let d1 = h1.finalize();
    let k1 = i32::from_be_bytes([d1[0], d1[1], d1[2], d1[3]]);

    let mut h2 = Sha256::new();
    h2.update(LOCK_DOMAIN_REQ);
    h2.update(workspace_id.as_bytes());
    h2.update(requester_member_id.as_bytes());
    let d2 = h2.finalize();
    let k2 = i32::from_be_bytes([d2[0], d2[1], d2[2], d2[3]]);

    (k1, k2)
}

/// Pure source-message age window check (ADR-0199 증보 3 R1):
/// `now - 7d < message_created_at <= now - 24h`.
///
/// * At exact 24h (`created_at == now - 24h`): **eligible** (`true`).
/// * Just before 24h (`created_at > now - 24h`): **ineligible** (`false`).
/// * Just before 7d (`created_at > now - 7d`): **eligible** (`true`).
/// * At exact 7d (`created_at == now - 7d`): **ineligible** (`false`).
pub fn is_message_age_eligible(message_created_at: DateTime<Utc>, now: DateTime<Utc>) -> bool {
    let min_created = now - Duration::days(MENTION_RENOTIFY_MAX_AGE_DAYS);
    let max_created = now - Duration::hours(MENTION_RENOTIFY_MIN_AGE_HOURS);
    message_created_at <= max_created && message_created_at > min_created
}

/// Whole seconds until the oldest request inside the 24-hour window drops out,
/// clamped to `[1, 86400]`. Computed solely from the requester's own timestamps.
pub fn retry_after_seconds(oldest_in_window: DateTime<Utc>, now: DateTime<Utc>) -> u64 {
    let resets_at = oldest_in_window + Duration::hours(MENTION_RENOTIFY_WINDOW_HOURS);
    let diff = resets_at - now;
    let secs = diff.num_seconds();
    let ceil_secs = if diff.subsec_nanos() > 0 {
        secs + 1
    } else {
        secs
    };
    ceil_secs.clamp(1, MENTION_RENOTIFY_WINDOW_HOURS * 3600) as u64
}

/// Extract the unique target member UUID from server-owned
/// `message.props.mention_member_ids` (ADR-0199 증보 3 R1).
///
/// Fails closed:
/// * missing props, missing key, or non-array -> `None`;
/// * any non-string or malformed UUID element -> `None`;
/// * 0 unique UUIDs or 2+ unique UUIDs (including human + agent) -> `None`.
///
/// Runs **before** checking `member.kind = 'human'` so a message mentioning a
/// human and an agent together is rejected as a multi-mention.
pub fn parse_single_mention_target(props: Option<&Value>) -> Option<Uuid> {
    let arr = props?.as_object()?.get(MENTION_PROPS_KEY)?.as_array()?;
    let mut unique = BTreeSet::new();
    for item in arr {
        let raw = item.as_str()?;
        let parsed = Uuid::parse_str(raw).ok()?;
        unique.insert(parsed);
    }
    if unique.len() == 1 {
        unique.into_iter().next()
    } else {
        None
    }
}

/// Target member spellings used to verify every `@` token in the source message body.
#[derive(Debug, Clone)]
pub struct TargetMentionIdentity<'a> {
    pub id: Uuid,
    pub handle: &'a str,
    pub display_name: &'a str,
    pub aliases: &'a [String],
}

/// Case-sensitive or Unicode case-insensitive prefix match at the start of `haystack`
/// that must end on a `read_state::is_mention_boundary` (or end-of-string).
/// Returns the exact byte length consumed in `haystack`.
fn match_prefixed_mention(haystack: &str, expected: &str, case_insensitive: bool) -> Option<usize> {
    if expected.is_empty() {
        return None;
    }
    let mut h_chars = haystack.char_indices().peekable();
    let mut e_chars = expected.chars();

    if !case_insensitive {
        for ec in e_chars {
            let (_, hc) = h_chars.next()?;
            if hc != ec {
                return None;
            }
        }
    } else {
        // Compare lowercase expansions char-by-char so Unicode case folds that change
        // byte lengths never misalign byte indices in `haystack`.
        let mut pending_e = Vec::new();
        let mut pending_h = Vec::new();
        loop {
            while pending_e.is_empty() {
                match e_chars.next() {
                    Some(c) => pending_e.extend(c.to_lowercase()),
                    None => break,
                }
            }
            if pending_e.is_empty() && pending_h.is_empty() {
                break;
            }
            while pending_h.is_empty() {
                match h_chars.next() {
                    Some((_, c)) => pending_h.extend(c.to_lowercase()),
                    None => return None,
                }
            }
            if pending_e.remove(0) != pending_h.remove(0) {
                return None;
            }
        }
    }

    let end_byte = match h_chars.peek() {
        None => haystack.len(),
        Some(&(idx, next)) => {
            if is_mention_boundary(next) {
                idx
            } else {
                return None;
            }
        }
    };
    Some(end_byte)
}

fn is_group_mention_word(word: &str) -> bool {
    let lower = word.to_lowercase();
    GROUP_MENTION_WORDS.iter().any(|g| *g == lower)
}

fn matches_target_bare_at(rest_from_at: &str, target: &TargetMentionIdentity<'_>) -> Option<usize> {
    let id_str = target.id.to_string().to_lowercase();
    let trimmed_handle = target.handle.trim();
    let trimmed_name = target.display_name.trim();

    let mut best: Option<usize> = None;
    let mut consider = |candidate: Option<usize>| {
        if let Some(len) = candidate {
            best = Some(best.map_or(len, |cur| cur.max(len)));
        }
    };

    for alias in target.aliases {
        let alias = alias.trim();
        if !alias.is_empty() {
            consider(match_prefixed_mention(
                rest_from_at,
                &format!("@{alias}"),
                true,
            ));
        }
    }
    if !trimmed_handle.is_empty() {
        consider(match_prefixed_mention(
            rest_from_at,
            &format!("@{trimmed_handle}"),
            true,
        ));
    }
    if !trimmed_name.is_empty() {
        consider(match_prefixed_mention(
            rest_from_at,
            &format!("@{trimmed_name}"),
            false,
        ));
    }
    consider(match_prefixed_mention(
        rest_from_at,
        &format!("@{id_str}"),
        true,
    ));
    best
}

fn matches_target_angle_inner(inner: &str, target: &TargetMentionIdentity<'_>) -> bool {
    let id_str = target.id.to_string().to_lowercase();
    let trimmed_handle = target.handle.trim();
    let trimmed_name = target.display_name.trim();

    for alias in target.aliases {
        let alias = alias.trim();
        if !alias.is_empty() && inner.to_lowercase() == alias.to_lowercase() {
            return true;
        }
    }
    if !trimmed_handle.is_empty() && inner.to_lowercase() == trimmed_handle.to_lowercase() {
        return true;
    }
    if !trimmed_name.is_empty() && inner == trimmed_name {
        return true;
    }
    inner.to_lowercase() == id_str
}

/// Verify that `body` directly mentions **only** `target`, with zero group
/// mention tokens (`@channel`, `@here`, `@everyone`, `@all`, `@모두`, `@전체`,
/// angle-bracket variants) and zero unresolved `@` mention tokens (ADR-0199
/// 증보 3 R1).
///
/// Text outside `read_state::is_mention_boundary` (such as email addresses like
/// `support@example.com`, where an alphanumeric / `_` / `-` precedes `@`, or a
/// standalone `@` followed by whitespace/punctuation) is not treated as a `@`
/// mention token.
pub fn body_mentions_only_single_target(body: &str, target: &TargetMentionIdentity<'_>) -> bool {
    let mut matched_target: usize = 0;
    let mut i: usize = 0;

    while i < body.len() {
        let Some(rel_at) = body[i..].find('@') else {
            break;
        };
        let at_idx = i + rel_at;
        let prev_char = body[..at_idx].chars().next_back();
        let after_at = &body[at_idx + 1..];

        // Case 1: Angle-bracket mention `<@...>` (e.g. `<@alice>`, `<@channel>`, `<@uuid>`).
        if prev_char == Some('<') {
            if let Some(gt_rel) = after_at.find('>') {
                let inner = &after_at[..gt_rel];
                let after_gt_idx = at_idx + 1 + gt_rel + 1;
                let after_gt_char = body[after_gt_idx..].chars().next();
                let clean_inner = !inner.is_empty()
                    && !inner.contains('\n')
                    && !inner.contains('\r')
                    && !inner.contains('<')
                    && !inner.contains('@');
                if clean_inner && after_gt_char.is_none_or(is_mention_boundary) {
                    if is_group_mention_word(inner) {
                        return false;
                    }
                    if matches_target_angle_inner(inner, target) {
                        matched_target += 1;
                        i = after_gt_idx;
                        continue;
                    }
                    // Unresolved `<@...>` mention token -> cannot confirm single direct mention.
                    return false;
                }
            }
        }

        // Case 2: Bare `@token`.
        // Text preceded by an identifier character (e.g. `user@example.com`) is not a mention token.
        if prev_char.is_some_and(|c| !is_mention_boundary(c)) {
            i = at_idx + 1;
            continue;
        }
        // Standalone `@` followed by end-of-string or a boundary char (e.g. `@ 100`) is not a mention token.
        let Some(next_char) = after_at.chars().next() else {
            break;
        };
        if is_mention_boundary(next_char) {
            i = at_idx + 1;
            continue;
        }

        let rest_from_at = &body[at_idx..];

        // Reject any group/broadcast mention token (`@channel`, `@here`, `@everyone`, `@all`, `@모두`, `@전체`).
        for group_word in GROUP_MENTION_WORDS {
            if match_prefixed_mention(rest_from_at, &format!("@{group_word}"), true).is_some() {
                return false;
            }
        }

        // Must resolve to the single verified human target.
        if let Some(consumed) = matches_target_bare_at(rest_from_at, target) {
            matched_target += 1;
            i = at_idx + consumed;
            continue;
        }

        // Any other `@` token is unresolved (unknown handle, non-channel member, self-mention, etc.).
        return false;
    }

    matched_target >= 1
}

/// Saved (or idempotently replayed) mention re-notification request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MentionRenotifyReceipt {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub message_id: Uuid,
    pub requested_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    /// `true` when this response came from an idempotent `client_request_id`
    /// replay (no new row inserted, no second audit entry written).
    pub replayed: bool,
}

/// Outcome of [`request_mention_renotify_in_tx`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MentionRenotifyOutcome {
    Accepted(MentionRenotifyReceipt),
    NotActiveHuman,
    MessageNotFound,
    NotAuthor,
    Ineligible,
    AlreadyRequested,
    RequestIdConflict,
    RateLimited { retry_after_seconds: u64 },
}

/// Recipient-only view surfaced on `GET /v1/workspaces/{ws}/inbox` first page (ADR-0199 증보 3 R3 · R4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MentionRenotifyView {
    pub inbox_item_id: Uuid,
    pub message_id: Uuid,
    pub channel_id: Uuid,
    pub requester_member_id: Uuid,
    pub requested_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

/// Recipient-only SQL for `GET /v1/workspaces/{ws}/inbox` first page.
/// Exposed as a constant so `EXPLAIN` tests verify the exact production query plan.
/// 내가 차단한 쪽이 청한 것은 건너뛰고 그다음 것을 봐요(ADR-0241 D6). 청한 사람이 받는 답은 그대로예요.
pub const LATEST_VALID_MENTION_RENOTIFY_SQL: &str = "\
    SELECT i.id AS inbox_item_id, \
           r.message_id, \
           r.channel_id, \
           r.requester_member_id, \
           r.created_at AS requested_at, \
           r.expires_at \
      FROM mention_renotify_request r \
      JOIN member tgt \
        ON tgt.id = r.target_member_id \
       AND tgt.workspace_id = r.workspace_id \
       AND tgt.kind = 'human'::member_kind \
       AND tgt.status = 'active'::member_status \
       AND tgt.deleted_at IS NULL \
      JOIN membership ms \
        ON ms.workspace_id = r.workspace_id \
       AND ms.channel_id = r.channel_id \
       AND ms.member_id = r.target_member_id \
       AND ms.left_at IS NULL \
      JOIN channel c \
        ON c.id = r.channel_id \
       AND c.workspace_id = r.workspace_id \
       AND c.kind IN ('public'::channel_kind, 'private'::channel_kind) \
       AND c.archived_at IS NULL \
      JOIN message m \
        ON m.id = r.message_id \
       AND m.workspace_id = r.workspace_id \
       AND m.channel_id = r.channel_id \
       AND m.deleted_at IS NULL \
       AND m.edited_at IS NULL \
       AND m.state = 'sent' \
       AND m.type = 'text'::message_type \
       AND m.root_id IS NULL \
       AND m.reply_to_id IS NULL \
      JOIN inbox_item i \
        ON i.workspace_id = r.workspace_id \
       AND i.member_id = r.target_member_id \
       AND i.message_id = r.message_id \
       AND i.channel_id = r.channel_id \
       AND 'mention' = ANY(i.reasons) \
       AND i.read_at IS NULL \
      LEFT JOIN read_state rs \
        ON rs.workspace_id = r.workspace_id \
       AND rs.channel_id = r.channel_id \
       AND rs.member_id = r.target_member_id \
     WHERE r.workspace_id = $1 \
       AND r.target_member_id = $2 \
       AND r.created_at > now() - interval '24 hours' \
       AND now() < r.expires_at \
       AND COALESCE(rs.last_read_seq, 0) < m.seq \
       AND ( \
         $3::boolean \
         OR NOT EXISTS ( \
           SELECT 1 \
             FROM notification_pref np \
            WHERE np.workspace_id = r.workspace_id \
              AND np.channel_id = r.channel_id \
              AND np.member_id = r.target_member_id \
              AND (np.muted_until IS NULL OR np.muted_until > now()) \
         ) \
       ) \
       AND CASE WHEN (SELECT momo_block_private.has_blocks($1, $2)) \
                THEN NOT EXISTS (SELECT 1 FROM momo_block_private.blocked_among( \
                                   $1, ARRAY[$2]::uuid[], ARRAY[r.message_id]::uuid[])) \
                ELSE TRUE END \
     ORDER BY r.created_at DESC, r.id DESC \
     LIMIT 1";

/// Request a privacy-preserving mention re-notification inside an active tenant
/// transaction (`with_tenant_tx`).
///
/// Never reads or writes `read_state`, `inbox_item`, `notification_pref`,
/// `notification_rule`, `push_token`, `outbox`, `message_reminder`, `channel_seq`,
/// or the target member's channel membership / status.
pub async fn request_mention_renotify_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    requester_member_id: Uuid,
    message_id: Uuid,
    client_request_id: Uuid,
) -> Result<MentionRenotifyOutcome, DbError> {
    // 1. Caller must be an active human member in this workspace.
    let active_human: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM member \
            WHERE workspace_id = $1 \
              AND id = $2 \
              AND kind = 'human'::member_kind \
              AND status = 'active'::member_status \
              AND deleted_at IS NULL \
         )",
    )
    .bind(workspace_id)
    .bind(requester_member_id)
    .fetch_one(&mut *conn)
    .await?;
    if !active_human {
        return Ok(MentionRenotifyOutcome::NotActiveHuman);
    }

    // 2. Source message lookup gated on the caller's own active channel membership.
    // Missing, deleted, foreign-workspace, and non-member channels all collapse to
    // MessageNotFound (404, no existence oracle).
    let row = sqlx::query(
        "SELECT m.channel_id, \
                m.author_member_id, \
                m.type::text AS msg_type, \
                m.state::text AS msg_state, \
                m.root_id, \
                m.reply_to_id, \
                m.edited_at, \
                m.created_at, \
                m.body, \
                m.props, \
                c.kind::text AS channel_kind, \
                c.archived_at, \
                now() AS db_now \
           FROM message m \
           JOIN channel c \
             ON c.id = m.channel_id \
            AND c.workspace_id = m.workspace_id \
           JOIN membership ms \
             ON ms.workspace_id = m.workspace_id \
            AND ms.channel_id = m.channel_id \
            AND ms.member_id = $2 \
            AND ms.left_at IS NULL \
          WHERE m.workspace_id = $1 \
            AND m.id = $3 \
            AND m.deleted_at IS NULL \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(requester_member_id)
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(MentionRenotifyOutcome::MessageNotFound);
    };

    let author_member_id: Uuid = row.try_get("author_member_id")?;
    if author_member_id != requester_member_id {
        return Ok(MentionRenotifyOutcome::NotAuthor);
    }

    // 3. Serialize per (workspace_id, requester_member_id) with a 2-int4 advisory lock.
    let (lock_ws, lock_req) = mention_renotify_lock_keys(workspace_id, requester_member_id);
    sqlx::query("SELECT pg_advisory_xact_lock($1::int4, $2::int4)")
        .bind(lock_ws)
        .bind(lock_req)
        .execute(&mut *conn)
        .await?;

    // 4. Step ①: Idempotency check BEFORE R1 age window so network retries right
    // after the 7-day boundary still replay cleanly without double-counting.
    if let Some(existing) = sqlx::query(
        "SELECT id, channel_id, message_id, created_at, expires_at \
           FROM mention_renotify_request \
          WHERE workspace_id = $1 \
            AND requester_member_id = $2 \
            AND client_request_id = $3 \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(requester_member_id)
    .bind(client_request_id)
    .fetch_optional(&mut *conn)
    .await?
    {
        let existing_message_id: Uuid = existing.try_get("message_id")?;
        if existing_message_id != message_id {
            return Ok(MentionRenotifyOutcome::RequestIdConflict);
        }
        return Ok(MentionRenotifyOutcome::Accepted(MentionRenotifyReceipt {
            id: existing.try_get("id")?,
            channel_id: existing.try_get("channel_id")?,
            message_id: existing_message_id,
            requested_at: existing.try_get("created_at")?,
            expires_at: existing.try_get("expires_at")?,
            replayed: true,
        }));
    }

    // 5. Step ②: R1 objective eligibility (source message + channel + target human kind only).
    let channel_id: Uuid = row.try_get("channel_id")?;
    let channel_kind: String = row.try_get("channel_kind")?;
    let archived_at: Option<DateTime<Utc>> = row.try_get("archived_at")?;
    let msg_type: String = row.try_get("msg_type")?;
    let msg_state: String = row.try_get("msg_state")?;
    let root_id: Option<Uuid> = row.try_get("root_id")?;
    let reply_to_id: Option<Uuid> = row.try_get("reply_to_id")?;
    let edited_at: Option<DateTime<Utc>> = row.try_get("edited_at")?;
    let created_at: DateTime<Utc> = row.try_get("created_at")?;
    let body: Option<String> = row.try_get("body")?;
    let props: Option<Value> = row.try_get("props")?;
    let db_now: DateTime<Utc> = row.try_get("db_now")?;

    if !matches!(channel_kind.as_str(), "public" | "private")
        || archived_at.is_some()
        || root_id.is_some()
        || reply_to_id.is_some()
        || msg_type != "text"
        || msg_state != "sent"
        || edited_at.is_some()
        || !is_message_age_eligible(created_at, db_now)
    {
        return Ok(MentionRenotifyOutcome::Ineligible);
    }

    // Check unique UUID count == 1 BEFORE checking member.kind = 'human'.
    let Some(target_member_id) = parse_single_mention_target(props.as_ref()) else {
        return Ok(MentionRenotifyOutcome::Ineligible);
    };
    if target_member_id == requester_member_id {
        return Ok(MentionRenotifyOutcome::Ineligible);
    }

    // Verify target is a human member of this workspace and fetch spellings for body check.
    // Intentionally does NOT filter on target.status, target.deleted_at, or target's membership
    // so the write path never branches on recipient availability (ADR-0199 증보 3 R1).
    let target_row = sqlx::query(
        "SELECT m.handle, m.display_name, \
                COALESCE((SELECT array_agg(a.alias_norm ORDER BY a.alias_norm) \
                            FROM member_handle_alias a \
                           WHERE a.workspace_id = m.workspace_id \
                             AND a.member_id = m.id), \
                         '{}'::text[]) AS aliases \
           FROM member m \
          WHERE m.workspace_id = $1 \
            AND m.id = $2 \
            AND m.kind = 'human'::member_kind \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(target_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(target_row) = target_row else {
        return Ok(MentionRenotifyOutcome::Ineligible);
    };
    let target_handle: String = target_row.try_get("handle")?;
    let target_display_name: String = target_row.try_get("display_name")?;
    let target_aliases: Vec<String> = target_row.try_get("aliases")?;
    let Some(body_text) = body.as_deref() else {
        return Ok(MentionRenotifyOutcome::Ineligible);
    };
    let identity = TargetMentionIdentity {
        id: target_member_id,
        handle: &target_handle,
        display_name: &target_display_name,
        aliases: &target_aliases,
    };
    if !body_mentions_only_single_target(body_text, &identity) {
        return Ok(MentionRenotifyOutcome::Ineligible);
    }

    // 6. Step ③: Per-message once check (with a different client_request_id).
    let already_requested: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM mention_renotify_request \
            WHERE workspace_id = $1 \
              AND message_id = $2 \
         )",
    )
    .bind(workspace_id)
    .bind(message_id)
    .fetch_one(&mut *conn)
    .await?;
    if already_requested {
        return Ok(MentionRenotifyOutcome::AlreadyRequested);
    }

    // 7. Step ④: Rolling 24-hour requester quota (< 3 per workspace+requester).
    let recent_rows = sqlx::query(
        "SELECT created_at, now() AS db_now \
           FROM mention_renotify_request \
          WHERE workspace_id = $1 \
            AND requester_member_id = $2 \
            AND created_at > now() - interval '24 hours' \
          ORDER BY created_at DESC \
          LIMIT 3",
    )
    .bind(workspace_id)
    .bind(requester_member_id)
    .fetch_all(&mut *conn)
    .await?;
    if recent_rows.len() >= MENTION_RENOTIFY_MAX_PER_24H {
        let oldest_in_window: DateTime<Utc> =
            recent_rows[MENTION_RENOTIFY_MAX_PER_24H - 1].try_get("created_at")?;
        let quota_now: DateTime<Utc> = recent_rows[0].try_get("db_now")?;
        return Ok(MentionRenotifyOutcome::RateLimited {
            retry_after_seconds: retry_after_seconds(oldest_in_window, quota_now),
        });
    }

    // 8. Step ⑤: Append-only INSERT using a single DB now() for all three timestamps.
    let saved = sqlx::query(
        "INSERT INTO mention_renotify_request \
           (workspace_id, channel_id, message_id, requester_member_id, target_member_id, \
            client_request_id, created_at, expires_at, retain_until) \
         VALUES ($1, $2, $3, $4, $5, $6, now(), now() + interval '24 hours', now() + interval '7 days') \
         RETURNING id, channel_id, message_id, created_at, expires_at",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(message_id)
    .bind(requester_member_id)
    .bind(target_member_id)
    .bind(client_request_id)
    .fetch_one(&mut *conn)
    .await?;

    Ok(MentionRenotifyOutcome::Accepted(MentionRenotifyReceipt {
        id: saved.try_get("id")?,
        channel_id: saved.try_get("channel_id")?,
        message_id: saved.try_get("message_id")?,
        requested_at: saved.try_get("created_at")?,
        expires_at: saved.try_get("expires_at")?,
        replayed: false,
    }))
}

/// Recipient-only lookup for the latest valid mention re-notification (ADR-0199
/// 증보 3 R3). Pure read with zero side effects and zero per-user suppression logs.
pub async fn latest_valid_mention_renotify_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    recipient_member_id: Uuid,
) -> Result<Option<MentionRenotifyView>, DbError> {
    // 1. Evaluate recipient-wide notification suppressions (DND, work-hours schedule,
    //    kinds.mentionHuman both surfaces off) and load mention_overrides_mute.
    let rule_row = sqlx::query(
        "SELECT now() AS db_now, \
                COALESCE(nr.dnd, false) AS dnd, \
                nr.dnd_until, \
                COALESCE(nr.mention_overrides_mute, false) AS mention_overrides_mute, \
                nr.kinds, \
                nr.schedule \
           FROM (SELECT 1) one \
           LEFT JOIN notification_rule nr \
             ON nr.workspace_id = $1 \
            AND nr.member_id = $2",
    )
    .bind(workspace_id)
    .bind(recipient_member_id)
    .fetch_one(&mut *conn)
    .await?;

    let db_now: DateTime<Utc> = rule_row.try_get("db_now")?;
    let dnd: bool = rule_row.try_get("dnd")?;
    let dnd_until: Option<DateTime<Utc>> = rule_row.try_get("dnd_until")?;
    let mention_overrides_mute: bool = rule_row.try_get("mention_overrides_mute")?;
    let kinds: Option<Value> = rule_row.try_get("kinds")?;
    let schedule: Option<Value> = rule_row.try_get("schedule")?;

    // I6: active DND suppresses unconditionally.
    if pause_in_force(dnd, dnd_until, db_now) {
        return Ok(None);
    }
    // I5: hide only when BOTH phone and desktop mentionHuman switches are explicitly false.
    if mention_human_all_surfaces_off(kinds.as_ref()) {
        return Ok(None);
    }
    // D13: work-hours schedule outside active window suppresses.
    if is_schedule_quiet_now_in_tx(conn, schedule.as_ref()).await? {
        return Ok(None);
    }

    // 2. Indexed lookup for the single latest valid request for this recipient.
    let row = sqlx::query(LATEST_VALID_MENTION_RENOTIFY_SQL)
        .bind(workspace_id)
        .bind(recipient_member_id)
        .bind(mention_overrides_mute)
        .fetch_optional(&mut *conn)
        .await?;

    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(MentionRenotifyView {
        inbox_item_id: row.try_get("inbox_item_id")?,
        message_id: row.try_get("message_id")?,
        channel_id: row.try_get("channel_id")?,
        requester_member_id: row.try_get("requester_member_id")?,
        requested_at: row.try_get("requested_at")?,
        expires_at: row.try_get("expires_at")?,
    }))
}

/// Cross-tenant discovery for the two-pool retention sweep (ADR-0199 증보 3 R5).
/// Reads **only** `(workspace_id, retain_until)` so `momo_notifier` needs no
/// access to member/message/request-id columns and holds zero DELETE privileges.
pub async fn workspaces_with_expired_mention_renotify_requests(
    conn: &mut PgConnection,
    limit: i64,
) -> Result<Vec<Uuid>, DbError> {
    let limit = limit.clamp(1, 500);
    let rows = sqlx::query(
        "SELECT workspace_id \
           FROM mention_renotify_request \
          WHERE retain_until < now() \
          GROUP BY workspace_id \
          ORDER BY min(retain_until) \
          LIMIT $1",
    )
    .bind(limit)
    .fetch_all(&mut *conn)
    .await?;
    rows.into_iter()
        .map(|row| row.try_get("workspace_id").map_err(DbError::from))
        .collect()
}

/// Delete one bounded batch of expired `mention_renotify_request` rows inside
/// an RLS-bound `with_tenant_tx` (`momo_app`). Idempotent and concurrency-safe
/// because `DELETE` row-locks only its own targets (a concurrent sweeper waits,
/// then matches 0 rows). `momo_app` deliberately has no `UPDATE` privilege on this
/// table, so `SELECT … FOR UPDATE [SKIP LOCKED]` is denied (`42501`) and is NOT used.
pub async fn delete_expired_mention_renotify_requests_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    batch: i64,
) -> Result<u64, DbError> {
    let batch = batch.clamp(1, 500);
    let deleted = sqlx::query(
        "WITH doomed AS MATERIALIZED ( \
           SELECT id \
             FROM mention_renotify_request \
            WHERE workspace_id = $1 \
              AND retain_until < now() \
            ORDER BY retain_until, id \
            LIMIT $2 \
         ) \
         DELETE FROM mention_renotify_request r \
          USING doomed d \
          WHERE r.id = d.id \
            AND r.workspace_id = $1",
    )
    .bind(workspace_id)
    .bind(batch)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    Ok(deleted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn target<'a>(
        id: Uuid,
        handle: &'a str,
        display_name: &'a str,
        aliases: &'a [String],
    ) -> TargetMentionIdentity<'a> {
        TargetMentionIdentity {
            id,
            handle,
            display_name,
            aliases,
        }
    }

    #[test]
    fn lock_keys_separate_workspaces_and_requesters() {
        let ws_a = Uuid::from_u128(1);
        let ws_b = Uuid::from_u128(2);
        let req_1 = Uuid::from_u128(10);
        let req_2 = Uuid::from_u128(20);

        let a1 = mention_renotify_lock_keys(ws_a, req_1);
        let a2 = mention_renotify_lock_keys(ws_a, req_2);
        let b1 = mention_renotify_lock_keys(ws_b, req_1);

        assert_eq!(a1, mention_renotify_lock_keys(ws_a, req_1));
        assert_eq!(a1.0, a2.0, "same workspace shares classid namespace");
        assert_ne!(a1.1, a2.1, "different requesters get distinct objid");
        assert_ne!(
            a1.0, b1.0,
            "different workspaces separate classid namespace"
        );
        assert_ne!(
            a1.1, b1.1,
            "same member id across workspaces separates objid"
        );
    }

    #[test]
    fn message_age_window_enforces_exact_24h_and_7d_boundaries() {
        let now = DateTime::from_timestamp(1_765_800_000, 0).unwrap();
        let exact_24h = now - Duration::hours(24);
        let just_before_24h = exact_24h + Duration::microseconds(1);
        let just_before_7d = now - Duration::days(7) + Duration::microseconds(1);
        let exact_7d = now - Duration::days(7);

        assert!(
            !is_message_age_eligible(just_before_24h, now),
            "24h minus 1us must be rejected"
        );
        assert!(
            is_message_age_eligible(exact_24h, now),
            "exact 24h must be accepted"
        );
        assert!(
            is_message_age_eligible(just_before_7d, now),
            "7d minus 1us must be accepted"
        );
        assert!(
            !is_message_age_eligible(exact_7d, now),
            "exact 7d must be rejected"
        );
    }

    #[test]
    fn parse_single_mention_target_requires_exactly_one_valid_uuid() {
        let alice = Uuid::from_u128(0xA11CE);
        let bob = Uuid::from_u128(0xB0B);

        assert_eq!(parse_single_mention_target(None), None);
        assert_eq!(parse_single_mention_target(Some(&json!({}))), None);
        assert_eq!(
            parse_single_mention_target(Some(&json!({"mention_member_ids": []}))),
            None
        );
        assert_eq!(
            parse_single_mention_target(Some(
                &json!({"mention_member_ids": [alice.to_string().to_uppercase()]})
            )),
            Some(alice)
        );
        assert_eq!(
            parse_single_mention_target(Some(&json!({
                "mention_member_ids": [
                    alice.to_string().to_uppercase(),
                    alice.to_string().to_lowercase()
                ]
            }))),
            Some(alice),
            "duplicate casing of the same uuid deduplicates to 1"
        );
        assert_eq!(
            parse_single_mention_target(Some(&json!({
                "mention_member_ids": [alice.to_string(), bob.to_string()]
            }))),
            None,
            "two distinct uuids (including human+agent) must be rejected"
        );
        assert_eq!(
            parse_single_mention_target(Some(&json!({
                "mention_member_ids": [alice.to_string(), "not-a-uuid"]
            }))),
            None,
            "malformed entry fails closed"
        );
    }

    #[test]
    fn body_mentions_only_single_target_allows_valid_direct_mentions_and_emails() {
        let id = Uuid::from_u128(0x1111_2222);
        let aliases = vec!["민수".to_string()];
        let t = target(id, "alice", "Alice Kim", &aliases);

        for ok in [
            "@alice 확인 부탁해요",
            "@ALICE 확인 부탁해요",
            "(@alice) 확인",
            "<@alice> 확인",
            "@Alice Kim 확인 부탁해요",
            "<@Alice Kim> 확인",
            "@민수 확인",
            &format!("<@{id}> 확인"),
            &format!("@{id} 확인"),
            "@alice @alice 두 번 불렀어요",
            "@alice 문의는 support@example.com 으로 주세요",
            "@alice dev@channel.io 하고 a_b-c@here.com 참고",
            "@alice 가격 @ 100원",
        ] {
            assert!(
                body_mentions_only_single_target(ok, &t),
                "expected eligible body: {ok}"
            );
        }
    }

    #[test]
    fn body_mentions_only_single_target_rejects_group_unresolved_and_missing_mentions() {
        let id = Uuid::from_u128(0x1111_2222);
        let aliases = vec!["민수".to_string()];
        let t = target(id, "alice", "Alice Kim", &aliases);

        for bad in [
            "멘션 없는 글",
            "@alice @channel 같이 봐요",
            "@alice @HERE 같이 봐요",
            "@alice @everyone",
            "@alice @all",
            "@alice @모두",
            "@alice @전체",
            "@alice <@channel>",
            "@alice <@here>",
            "@alice <@everyone>",
            "@alice <@all>",
            "@alice <@모두>",
            "@alice <@전체>",
            "@alice @bob 같이 확인해요",
            "@alice @없는사람 확인",
            "@alice <@unknown> 확인",
            "@alice-bot 확인",
            "@alice @myself",
            "@alice_extra 확인",
        ] {
            assert!(
                !body_mentions_only_single_target(bad, &t),
                "expected ineligible body: {bad}"
            );
        }
    }

    #[test]
    fn retry_after_rounds_up_and_clamps() {
        let now = DateTime::from_timestamp(1_765_800_000, 0).unwrap();
        let oldest = now - Duration::hours(23) - Duration::minutes(59) - Duration::seconds(10);
        assert_eq!(retry_after_seconds(oldest, now), 50);

        let subsec = oldest - Duration::milliseconds(200);
        assert_eq!(retry_after_seconds(subsec, now), 50);

        let subsec_plus = oldest + Duration::milliseconds(200);
        assert_eq!(retry_after_seconds(subsec_plus, now), 51);

        let already_past = now - Duration::hours(25);
        assert_eq!(retry_after_seconds(already_past, now), 1);
    }

    #[test]
    fn mention_human_all_surfaces_off_only_suppresses_when_both_are_explicitly_false() {
        assert!(!mention_human_all_surfaces_off(None));
        assert!(!mention_human_all_surfaces_off(Some(&json!({}))));
        assert!(!mention_human_all_surfaces_off(Some(
            &json!({"mentionHuman": {"phone": false}})
        )));
        assert!(!mention_human_all_surfaces_off(Some(
            &json!({"mentionHuman": {"desktop": false}})
        )));
        assert!(!mention_human_all_surfaces_off(Some(
            &json!({"mentionHuman": {"phone": false, "desktop": true}})
        )));
        assert!(!mention_human_all_surfaces_off(Some(
            &json!({"mentionHuman": {"phone": "false", "desktop": false}})
        )));
        assert!(mention_human_all_surfaces_off(Some(
            &json!({"mentionHuman": {"phone": false, "desktop": false}})
        )));
    }
}
