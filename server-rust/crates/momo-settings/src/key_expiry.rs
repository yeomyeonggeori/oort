//! Last known expiry of an installation key (ADR-0147, #8591).
//! A position can change owners. Carry the immutable identity across every await.
use std::collections::HashMap;

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum TeamKey {
    Primary(Uuid),
    Backup(Uuid),
}

impl TeamKey {
    fn row(self) -> (&'static str, &'static str, Uuid) {
        match self {
            Self::Primary(id) => ("provider_link", "credential_id", id),
            Self::Backup(id) => ("provider_link_chain", "id", id),
        }
    }

    /// Commit the claim before dialing. PostgreSQL rechecks the predicate
    /// after waiting for a competing UPDATE. Unknown dates retry after a day.
    pub async fn claim(self, pool: &PgPool, destination: &str) -> Result<bool, DbError> {
        let (table, column, id) = self.row();
        let enabled = match self {
            Self::Primary(_) => "TRUE",
            Self::Backup(_) => "enabled",
        };
        let result = sqlx::query(&format!(
            "UPDATE {table} SET key_expiry_checked_at = now()
             WHERE {column} = $1 AND base_url = $2 AND mode = 'external-hermes' AND {enabled}
               AND (key_expiry_checked_at IS NULL OR key_expiry_checked_at <= now() - interval '24 hours')
               AND (key_expires_at IS NULL OR key_expires_at <= now() + interval '168 hours')"
        ))
        .bind(id)
        .bind(destination)
        .execute(pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// Keep the last good date on every failure. For 429, extend the daily
    /// interval by Retry-After without holding a connection or sleeping here.
    pub async fn record(
        self,
        pool: &PgPool,
        expires_at_ms: Option<i64>,
        retry_after_seconds: Option<u64>,
    ) -> Result<(), DbError> {
        let expires = expires_at_ms.and_then(DateTime::<Utc>::from_timestamp_millis);
        if expires.is_none() && retry_after_seconds.is_none() {
            return Ok(());
        }
        let (table, column, id) = self.row();
        sqlx::query(&format!(
            "UPDATE {table}
                SET key_expires_at = coalesce($2, key_expires_at),
                    key_expiry_checked_at = greatest(key_expiry_checked_at,
                        now() + $3 * interval '1 second')
              WHERE {column} = $1"
        ))
        .bind(id)
        .bind(expires)
        .bind(retry_after_seconds.unwrap_or_default().min(i32::MAX as u64) as f64)
        .execute(pool)
        .await?;
        Ok(())
    }
}

/// Operator projection. No envelope or scheduling data leaves the worker boundary.
pub async fn read_expiries(
    conn: &mut PgConnection,
    include_chain: bool,
) -> Result<HashMap<TeamKey, i64>, DbError> {
    let rows: Vec<(bool, Uuid, DateTime<Utc>)> = sqlx::query_as(
        "SELECT true, credential_id, key_expires_at FROM provider_link WHERE key_expires_at IS NOT NULL
         UNION ALL
         SELECT false, id, key_expires_at FROM provider_link_chain WHERE $1 AND key_expires_at IS NOT NULL",
    )
    .bind(include_chain)
    .fetch_all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(primary, id, date)| {
            let key = if primary {
                TeamKey::Primary(id)
            } else {
                TeamKey::Backup(id)
            };
            (key, date.timestamp_millis())
        })
        .collect())
}
