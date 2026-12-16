//! ADR-0216 D25. The notifier discovers expired workspaces by timestamp only.
//! Only the RLS-bound app pool reads call details or deletes rows.

use momo_db::{dev_calls, with_tenant_tx, DbError, PgPool};
use momo_messaging::avatar_reclaim::ensure_write_pool_rls_bound;

pub async fn sweep_expired_calls(
    read_pool: &PgPool,
    write_pool: &PgPool,
    batch: i64,
) -> Result<u64, DbError> {
    ensure_write_pool_rls_bound(write_pool).await?;
    let mut total = 0;
    let mut failure = None;
    for workspace in dev_calls::expired_workspaces(read_pool, batch).await? {
        match with_tenant_tx(write_pool, workspace, |conn| {
            Box::pin(dev_calls::purge_in_tx(conn, workspace))
        })
        .await
        {
            Ok(count) => total += count,
            Err(error) => failure = Some(error),
        }
    }
    match failure {
        Some(error) => Err(error),
        None => Ok(total),
    }
}
