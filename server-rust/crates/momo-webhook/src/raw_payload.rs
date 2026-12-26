//! `webhook_raw_payload` — separate, RLS-enforced storage for redacted raw JSON
//! webhook deliveries (#6711).
//!
//! Every statement takes a caller-supplied `&mut PgConnection` so
//! `momo_db::with_tenant_tx` stays the sole wiring point for `app.workspace_id`.
//!
//! ## Access invariants
//! * **Write** ([`insert_raw_payload_in_tx`]): runs in the same tenant
//!   transaction as `webhook_receipt` + `send_message_in_tx` so raw payload and
//!   summary message commit or roll back atomically.
//! * **Read** ([`load_readable_raw_payload_in_tx`]): joins `message` (live, not
//!   soft-deleted, subject to `dm_leave_history_floor` RLS) and `membership`
//!   (`left_at IS NULL` + `history_from_seq`), and filters `expires_at > now()`.
//!   A non-member, departed member, other workspace, or expired payload sees
//!   `None` (404).
//! * **Delete** ([`forget_raw_payload_in_tx`]): goes with its message, in the transaction that deletes the message
//!   (ADR-0241 D7 ④).
//! * **Retention** ([`workspaces_with_expired_raw_payloads`] +
//!   [`delete_expired_raw_payloads_in_tx`]): follows the notifier two-pool shape
//!   — `momo_notifier` holds column-level `SELECT (workspace_id, expires_at)`
//!   alone to find expired workspaces, and `momo_app` deletes per workspace
//!   under RLS FORCE.

use chrono::{DateTime, Utc};
use momo_db::DbError;
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// Default retention window for stored redacted raw JSON payloads (30 days).
pub const RAW_PAYLOAD_RETENTION_DAYS: i64 = 30;

/// Fields written into `webhook_raw_payload` inside the ingress transaction.
pub struct NewRawPayload<'a> {
    pub channel_id: Uuid,
    pub installation_id: Uuid,
    pub receipt_id: Uuid,
    pub message_id: Uuid,
    pub payload_json: &'a Value,
    pub payload_bytes: i32,
    pub redacted_count: i32,
    pub truncated_string_count: i32,
    pub retention_days: i64,
}

/// One stored redacted raw JSON payload as returned to an authorized current
/// channel member.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredRawPayload {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub installation_id: Uuid,
    pub receipt_id: Uuid,
    pub message_id: Uuid,
    pub payload_json: Value,
    pub payload_bytes: i32,
    pub redacted_count: i32,
    pub truncated_string_count: i32,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

/// Persist the redacted raw JSON payload in the same tenant transaction that
/// inserted the receipt and summary message.
pub async fn insert_raw_payload_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    new: NewRawPayload<'_>,
) -> Result<Uuid, DbError> {
    let retention_days = i32::try_from(new.retention_days.max(1)).unwrap_or(30);
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO webhook_raw_payload \
           (workspace_id, channel_id, installation_id, receipt_id, message_id, \
            payload_json, payload_bytes, redacted_count, truncated_string_count, \
            expires_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(days => $10)) \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(new.channel_id)
    .bind(new.installation_id)
    .bind(new.receipt_id)
    .bind(new.message_id)
    .bind(new.payload_json)
    .bind(new.payload_bytes)
    .bind(new.redacted_count)
    .bind(new.truncated_string_count)
    .bind(retention_days)
    .fetch_one(&mut *conn)
    .await?;
    Ok(id)
}

/// Plant an unfurl tombstone for a `raw_json` summary message inside its send
/// transaction (defense-in-depth alongside plain-text URL defanging and
/// `momo-unfurl`'s `mode <> 'raw_json'` author check).
pub async fn insert_raw_json_unfurl_tombstone_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    author_member_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO message_unfurl_tombstone (workspace_id, message_id, removed_by) \
         VALUES ($1, $2, $3) \
         ON CONFLICT (message_id) DO NOTHING",
    )
    .bind(workspace_id)
    .bind(message_id)
    .bind(author_member_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Load the redacted raw JSON payload for `message_id`, ONLY when:
/// * the row belongs to `workspace_id` (enforced by RLS FORCE + `WHERE`),
/// * the linked `message` is live (`deleted_at IS NULL`) and readable under the
///   bound requester floor,
/// * `member_id` is a **current** member (`membership.left_at IS NULL`) of that
///   channel whose `history_from_seq` does not hide `message.seq`,
/// * the payload has not expired (`expires_at > now()`).
pub async fn load_readable_raw_payload_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    member_id: Uuid,
) -> Result<Option<StoredRawPayload>, DbError> {
    let row = sqlx::query(
        "SELECT p.id, \
                p.channel_id, \
                p.installation_id, \
                p.receipt_id, \
                p.message_id, \
                p.payload_json, \
                p.payload_bytes, \
                p.redacted_count, \
                p.truncated_string_count, \
                p.created_at, \
                p.expires_at \
           FROM webhook_raw_payload p \
           JOIN message m \
             ON m.workspace_id = p.workspace_id \
            AND m.id = p.message_id \
            AND m.channel_id = p.channel_id \
           JOIN membership ms \
             ON ms.workspace_id = m.workspace_id \
            AND ms.channel_id = m.channel_id \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
            AND (ms.history_from_seq IS NULL OR m.seq > ms.history_from_seq) \
          WHERE p.workspace_id = $1 \
            AND p.message_id = $2 \
            AND m.deleted_at IS NULL \
            AND p.expires_at > now()",
    )
    .bind(workspace_id)
    .bind(message_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(StoredRawPayload {
        id: row.try_get("id")?,
        channel_id: row.try_get("channel_id")?,
        installation_id: row.try_get("installation_id")?,
        receipt_id: row.try_get("receipt_id")?,
        message_id: row.try_get("message_id")?,
        payload_json: row.try_get("payload_json")?,
        payload_bytes: row.try_get("payload_bytes")?,
        redacted_count: row.try_get("redacted_count")?,
        truncated_string_count: row.try_get("truncated_string_count")?,
        created_at: row.try_get("created_at")?,
        expires_at: row.try_get("expires_at")?,
    }))
}

/// Take the payload of a message that is being deleted along with it (ADR-0241 D7 ④, #8175). Its receipt stays, so that it
/// is still known that the delivery came in.
pub async fn forget_raw_payload_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query("DELETE FROM webhook_raw_payload WHERE workspace_id = $1 AND message_id = $2")
        .bind(workspace_id)
        .bind(message_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Cross-tenant candidate discovery for the retention sweep. Touches ONLY
/// `(workspace_id, expires_at)`, matching `momo_notifier`'s column-level grant.
pub async fn workspaces_with_expired_raw_payloads(
    conn: &mut PgConnection,
    limit: i64,
) -> Result<Vec<Uuid>, DbError> {
    let rows = sqlx::query_scalar::<_, Uuid>(
        "SELECT DISTINCT workspace_id \
           FROM webhook_raw_payload \
          WHERE expires_at <= now() \
          LIMIT $1",
    )
    .bind(limit.max(1))
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows)
}

const DELETE_EXPIRED_RAW_PAYLOADS_SQL: &str = "WITH doomed AS MATERIALIZED ( \
       SELECT id \
         FROM webhook_raw_payload \
        WHERE workspace_id = $1 \
          AND expires_at <= now() \
        ORDER BY expires_at ASC, id ASC \
        LIMIT $2 \
     ) \
     DELETE FROM webhook_raw_payload p \
      USING doomed d \
      WHERE p.workspace_id = $1 \
        AND p.id = d.id";

/// Delete one bounded batch of expired raw payloads for `workspace_id` inside
/// an RLS-bound (`momo_app`) tenant transaction. Idempotent and lock-safe.
///
/// Uses a non-blocking per-workspace advisory transaction lock instead of
/// `SELECT … FOR UPDATE SKIP LOCKED` because `momo_app` intentionally holds
/// only `SELECT, INSERT, DELETE` (no `UPDATE`) on `webhook_raw_payload`, and
/// PostgreSQL requires `UPDATE` privilege for row-locking `SELECT` clauses.
pub async fn delete_expired_raw_payloads_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    batch: i64,
) -> Result<u64, DbError> {
    let locked: bool =
        sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("webhook-raw-payload-retention:{workspace_id}"))
            .fetch_one(&mut *conn)
            .await?;
    if !locked {
        return Ok(0);
    }
    let result = sqlx::query(DELETE_EXPIRED_RAW_PAYLOADS_SQL)
        .bind(workspace_id)
        .bind(batch.max(1))
        .execute(&mut *conn)
        .await?;
    Ok(result.rows_affected())
}

#[cfg(test)]
mod tests {
    use super::DELETE_EXPIRED_RAW_PAYLOADS_SQL;

    #[test]
    fn delete_expired_sql_uses_materialized_delete_without_row_lock_clauses() {
        let upper = DELETE_EXPIRED_RAW_PAYLOADS_SQL.to_ascii_uppercase();
        assert!(
            upper.contains("AS MATERIALIZED"),
            "bounded retention delete CTE must be materialized"
        );
        assert!(
            upper.contains("DELETE FROM WEBHOOK_RAW_PAYLOAD"),
            "retention query must physically delete expired rows"
        );
        for forbidden in [
            "FOR UPDATE",
            "FOR NO KEY UPDATE",
            "FOR SHARE",
            "FOR KEY SHARE",
        ] {
            assert!(
                !upper.contains(forbidden),
                "retention delete must not use {forbidden} (momo_app holds no UPDATE privilege on webhook_raw_payload)"
            );
        }
    }
}
