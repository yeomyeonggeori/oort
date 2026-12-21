//! ADR-0216 D25. Short-lived diagnostics, separate from the authentication audit.
//! Only expiry discovery reads across workspaces. All call details and writes
//! stay in the app role’s tenant transaction.

use crate::{sqlx, DbError, PgConnection};
use uuid::Uuid;

/// Serialize the insert and trim across replicas. The timestamp doubles as the
/// per-connection ordering key, even for two calls in one clock tick.
pub async fn append_in_tx(
    conn: &mut PgConnection,
    workspace: Uuid,
    credential: Uuid,
    name: &str,
    result: &str,
) -> Result<(), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("dev-call:{workspace}:{credential}"))
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "INSERT INTO dev_credential_call (workspace_id, credential_id, name, result, called_at)
         SELECT $1, $2, $3, $4, greatest(clock_timestamp(), max(called_at) + interval '1 microsecond')
         FROM dev_credential_call WHERE workspace_id = $1 AND credential_id = $2",
    )
    .bind(workspace)
    .bind(credential)
    .bind(name)
    .bind(result)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "DELETE FROM dev_credential_call WHERE workspace_id = $1 AND credential_id = $2
           AND (called_at <= now() - interval '720 hours' OR called_at IN (
               SELECT called_at FROM dev_credential_call WHERE workspace_id = $1 AND credential_id = $2
               ORDER BY called_at DESC OFFSET 200))",
    )
    .bind(workspace)
    .bind(credential)
    .execute(conn)
    .await?;
    Ok(())
}

/// The caller has checked ownership or the management ladder in this transaction.
/// Enforce the time boundary even between retention passes.
pub async fn recent_in_tx(
    conn: &mut PgConnection,
    workspace: Uuid,
    credential: Uuid,
) -> Result<Vec<(String, String, i64)>, DbError> {
    Ok(sqlx::query_as(
        "SELECT name, result, floor(extract(epoch FROM called_at) * 1000)::bigint
         FROM dev_credential_call WHERE workspace_id = $1 AND credential_id = $2
           AND called_at > now() - interval '720 hours'
         ORDER BY called_at DESC LIMIT 20",
    )
    .bind(workspace)
    .bind(credential)
    .fetch_all(conn)
    .await?)
}

/// The notifier has only column-level SELECT on these two fields, like
/// mention re-notification retention. Start with the oldest pending workspace.
pub async fn expired_workspaces(pool: &crate::PgPool, limit: i64) -> Result<Vec<Uuid>, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT workspace_id FROM dev_credential_call
         WHERE called_at <= now() - interval '720 hours'
         GROUP BY workspace_id ORDER BY min(called_at) LIMIT $1",
    )
    .bind(limit.clamp(1, 500))
    .fetch_all(pool)
    .await?)
}

/// Also covers credentials that are idle or revoked. No token join or cascade.
pub async fn purge_in_tx(conn: &mut PgConnection, workspace: Uuid) -> Result<u64, DbError> {
    Ok(sqlx::query(
        "DELETE FROM dev_credential_call WHERE workspace_id = $1 AND (credential_id, called_at) IN (
             SELECT credential_id, called_at FROM dev_credential_call
             WHERE workspace_id = $1 AND called_at <= now() - interval '720 hours'
             ORDER BY called_at LIMIT 500)",
    )
    .bind(workspace)
    .execute(conn)
    .await?
    .rows_affected())
}
