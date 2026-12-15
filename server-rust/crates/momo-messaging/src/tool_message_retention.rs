//! Built-in agent tool message payload retention (#7414, ADR-0196 증보 2026-12-14 D29, ADR-0200).
//!
//! External-agent run ledgers are purged after 30 days (`RUN_EVENT_RETENTION_DAYS`),
//! while built-in agent tool calls and results live on `message` rows (`tool_call` /
//! `tool_result`) where the payload sits in three places:
//!
//! 1. `tool_call.props.arguments`
//! 2. `tool_result.props.output`
//! 3. `tool_result.body`
//!
//! Past the configured retention window (default [`DEFAULT_TOOL_MESSAGE_RETENTION_DAYS`] = 30;
//! `0` disables pruning), this module blanks those three places in place without deleting the
//! row, without changing `seq`, `edited_at`, `state`, or `deleted_at`, and without emitting
//! outbox rows, realtime frames, inbox projections, or notifications.
//!
//! Preserved metadata:
//! * `tool_call`: `props.name`, `props.call_id`, `props.arguments = {}`,
//!   `props.payload_expired = true`, `props.original_arguments_length`
//! * `tool_result`: `props.call_id`, `props.is_error`, `props.output = ""`, `body = ""`
//!   (or kept `NULL` when already soft-deleted), `props.payload_expired = true`,
//!   `props.original_output_length`
//!
//! Explicitly untouched:
//! * approval cards (`type = 'approval_request'`)
//! * approval result lines (`tool_result` carrying `approval_id`, `momo.action_result`,
//!   `bundle_of`, or terminal approval `status`/`code`)
//! * human-authored messages (`member.kind <> 'agent'`)
//! * ordinary text/artifact/diff/system messages (including tool-result-as-answer text rows,
//!   which belong to follow-up ①-b)
//!
//! Two-pool discipline matches the inbox, share, run-event, and webhook-payload retention
//! sweeps: one cross-tenant READ on the BYPASSRLS notifier pool (`momo_notifier`, SELECT
//! only) to discover workspaces with due work, followed by one `with_tenant_tx` per
//! workspace on the RLS-bound `momo_app` pool (zero BYPASSRLS writes).

use momo_db::{DbError, PgConnection};
use sqlx::Row;
use uuid::Uuid;

/// Default retention window for built-in agent tool message payloads (ADR-0196 D29 · ADR-0200).
pub const DEFAULT_TOOL_MESSAGE_RETENTION_DAYS: i32 = 30;

/// Default per-workspace per-tick row cap for tool message payload pruning.
pub const DEFAULT_TOOL_MESSAGE_RETENTION_BATCH: i64 = 100;

/// Minimum and maximum clamped per-workspace batch size for operator configuration.
pub const MIN_TOOL_MESSAGE_RETENTION_BATCH: i64 = 1;
pub const MAX_TOOL_MESSAGE_RETENTION_BATCH: i64 = 500;

/// Marker key stamped on pruned `tool_call` / `tool_result` `props` for idempotency and
/// partial-index exclusion.
pub const TOOL_PAYLOAD_EXPIRED_KEY: &str = "payload_expired";

/// Key preserving the pre-prune serialized character length of `tool_call.props.arguments`.
pub const TOOL_ORIGINAL_ARGUMENTS_LENGTH_KEY: &str = "original_arguments_length";

/// Key preserving the pre-prune character length of `tool_result` output/body.
pub const TOOL_ORIGINAL_OUTPUT_LENGTH_KEY: &str = "original_output_length";

/// Per-workspace prune outcome for one bounded batch. Counts only — never payloads or ids.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ToolMessagePruneCounts {
    pub tool_calls: u64,
    pub tool_results: u64,
}

impl ToolMessagePruneCounts {
    pub fn total(self) -> u64 {
        self.tool_calls + self.tool_results
    }
}

/// Workspaces holding at least one unpruned agent `tool_call` / `tool_result` message older
/// than `retention_days` (cross-tenant **read** half; caller connects as `momo_notifier`).
///
/// Returns an empty list immediately when `retention_days <= 0` (`0` = retention disabled)
/// or `limit <= 0`.
pub async fn workspaces_with_expired_tool_messages(
    conn: &mut PgConnection,
    retention_days: i32,
    limit: i64,
) -> Result<Vec<Uuid>, DbError> {
    if retention_days <= 0 || limit <= 0 {
        return Ok(Vec::new());
    }
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT workspace_id FROM ( \
           SELECT m.workspace_id \
             FROM public.message m \
             JOIN public.member a \
               ON a.id = m.author_member_id \
              AND a.workspace_id = m.workspace_id \
            WHERE m.type IN ('tool_call'::public.message_type, 'tool_result'::public.message_type) \
              AND NOT (m.props @> '{\"payload_expired\": true}'::jsonb) \
              AND NOT (m.props ?| ARRAY['approval_id', 'momo.action_result', 'bundle_of']) \
              AND COALESCE(m.props ->> 'status', '') NOT IN ('rejected', 'expired', 'cancelled') \
              AND COALESCE(m.props ->> 'code', '') NOT IN ('approval_rejected', 'approval_expired', 'human_cancelled') \
              AND a.kind = 'agent'::public.member_kind \
              AND m.created_at < clock_timestamp() - make_interval(days => $1) \
            ORDER BY m.created_at, m.workspace_id, m.id \
            LIMIT $2) expired",
    )
    .bind(retention_days)
    .bind(limit)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows)
}

/// Blank up to `batch` expired built-in agent `tool_call` / `tool_result` messages inside
/// one tenant transaction (the **write** half; caller runs inside `with_tenant_tx` as
/// RLS-bound `momo_app`).
///
/// Idempotent (`payload_expired = true` excludes already-pruned rows), bounded
/// (`MATERIALIZED` + `LIMIT` + `FOR UPDATE OF m SKIP LOCKED`), leaves `seq`, `edited_at`,
/// `state`, and `deleted_at` untouched, and emits zero outbox / notification rows.
pub async fn prune_expired_tool_messages_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    retention_days: i32,
    batch: i64,
) -> Result<ToolMessagePruneCounts, DbError> {
    if retention_days <= 0 || batch <= 0 {
        return Ok(ToolMessagePruneCounts::default());
    }
    let row = sqlx::query(
        "WITH doomed AS MATERIALIZED ( \
           SELECT m.id \
             FROM public.message m \
             JOIN public.member a \
               ON a.id = m.author_member_id \
              AND a.workspace_id = m.workspace_id \
            WHERE m.workspace_id = $1 \
              AND m.type IN ('tool_call'::public.message_type, 'tool_result'::public.message_type) \
              AND NOT (m.props @> '{\"payload_expired\": true}'::jsonb) \
              AND NOT (m.props ?| ARRAY['approval_id', 'momo.action_result', 'bundle_of']) \
              AND COALESCE(m.props ->> 'status', '') NOT IN ('rejected', 'expired', 'cancelled') \
              AND COALESCE(m.props ->> 'code', '') NOT IN ('approval_rejected', 'approval_expired', 'human_cancelled') \
              AND a.kind = 'agent'::public.member_kind \
              AND m.created_at < clock_timestamp() - make_interval(days => $2) \
            ORDER BY m.created_at, m.id \
            LIMIT $3 \
              FOR UPDATE OF m SKIP LOCKED \
         ), \
         updated AS ( \
           UPDATE public.message m \
              SET props = CASE \
                    WHEN m.type = 'tool_call'::public.message_type THEN \
                      (m.props - 'arguments') || pg_catalog.jsonb_build_object( \
                        'arguments', '{}'::jsonb, \
                        'payload_expired', true, \
                        'original_arguments_length', \
                        CASE \
                          WHEN m.props ? 'arguments' THEN pg_catalog.char_length((m.props -> 'arguments')::text) \
                          ELSE 0 \
                        END \
                      ) \
                    ELSE \
                      (m.props - 'output') || pg_catalog.jsonb_build_object( \
                        'output', ''::text, \
                        'payload_expired', true, \
                        'original_output_length', \
                        GREATEST( \
                          COALESCE(pg_catalog.char_length(m.props ->> 'output'), 0), \
                          COALESCE(pg_catalog.char_length(m.body), 0) \
                        ) \
                      ) \
                  END, \
                  body = CASE \
                    WHEN m.type = 'tool_result'::public.message_type \
                     AND m.deleted_at IS NULL \
                     AND m.state <> 'deleted'::public.message_state \
                    THEN '' \
                    ELSE m.body \
                  END \
             FROM doomed d \
            WHERE m.id = d.id \
              AND m.workspace_id = $1 \
           RETURNING m.type::text AS message_type \
         ) \
         SELECT \
           COUNT(*) FILTER (WHERE message_type = 'tool_call')::bigint AS tool_calls, \
           COUNT(*) FILTER (WHERE message_type = 'tool_result')::bigint AS tool_results \
           FROM updated",
    )
    .bind(workspace_id)
    .bind(retention_days)
    .bind(batch)
    .fetch_one(&mut *conn)
    .await?;

    let tool_calls: i64 = row.try_get("tool_calls")?;
    let tool_results: i64 = row.try_get("tool_results")?;
    Ok(ToolMessagePruneCounts {
        tool_calls: u64::try_from(tool_calls.max(0)).unwrap_or(0),
        tool_results: u64::try_from(tool_results.max(0)).unwrap_or(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_adr_0196_d29_and_bounds() {
        assert_eq!(DEFAULT_TOOL_MESSAGE_RETENTION_DAYS, 30);
        assert!(
            (MIN_TOOL_MESSAGE_RETENTION_BATCH..=MAX_TOOL_MESSAGE_RETENTION_BATCH)
                .contains(&DEFAULT_TOOL_MESSAGE_RETENTION_BATCH)
        );
        assert_eq!(TOOL_PAYLOAD_EXPIRED_KEY, "payload_expired");
        assert_eq!(
            TOOL_ORIGINAL_ARGUMENTS_LENGTH_KEY,
            "original_arguments_length"
        );
        assert_eq!(TOOL_ORIGINAL_OUTPUT_LENGTH_KEY, "original_output_length");
    }

    #[test]
    fn prune_counts_total_sums_calls_and_results() {
        let counts = ToolMessagePruneCounts {
            tool_calls: 4,
            tool_results: 7,
        };
        assert_eq!(counts.total(), 11);
        assert_eq!(ToolMessagePruneCounts::default().total(), 0);
    }
}
