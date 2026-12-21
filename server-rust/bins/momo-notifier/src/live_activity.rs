//! Independent LA4 loop. A commit wakes the ledger scan. A lost wake
//! cannot strand a registration because the poll also revisits open rows.

use std::{sync::Arc, time::Duration};

use momo_db::{sqlx::postgres::PgListener, with_tenant_tx, DbError, PgPool};
use momo_messaging::avatar_reclaim::ensure_write_pool_rls_bound;
use momo_push::live_activity_delivery::{
    candidates_in_tx, deliver_in_tx, delivery_workspaces, ActivitySender,
};
use uuid::Uuid;

use crate::{backoff::Backoff, push_relay::live_activity::LiveActivityRelay, NotifierConfig};

pub struct ActivityDrain {
    read: PgPool,
    write: PgPool,
    sender: Option<Arc<dyn ActivitySender>>,
    batch: i64,
    max_attempts: i32,
}

impl ActivityDrain {
    pub fn new(
        read: PgPool,
        write: PgPool,
        sender: Option<Arc<dyn ActivitySender>>,
        batch: i64,
        max_attempts: i32,
    ) -> Self {
        Self {
            read,
            write,
            sender,
            batch: batch.max(1),
            max_attempts: max_attempts.max(1),
        }
    }

    /// The hint conveys no authority. The tenant transaction finds candidates,
    /// then each attempt independently locks and re-reads the current binding.
    pub async fn reconcile(&self, ws: Uuid) -> Result<(), DbError> {
        ensure_write_pool_rls_bound(&self.write).await?;
        self.workspace(ws, true).await
    }

    pub async fn sweep(&self, recheck_open: bool) -> Result<(), DbError> {
        ensure_write_pool_rls_bound(&self.write).await?;
        let mut after = None;
        let mut error = None;
        loop {
            let workspaces = {
                let mut conn = self.read.acquire().await?;
                delivery_workspaces(&mut conn, after, self.batch, recheck_open).await?
            };
            let full = workspaces.len() == self.batch as usize;
            for ws in workspaces {
                after = Some(ws);
                if let Err(err) = self.workspace(ws, recheck_open).await {
                    error = Some(err);
                }
            }
            if !full {
                return error.map_or(Ok(()), Err);
            }
        }
    }

    async fn workspace(&self, ws: Uuid, hint: bool) -> Result<(), DbError> {
        let batch = self.batch;
        let enabled = self.sender.is_some();
        let max_attempts = self.max_attempts;
        let mut after = None;
        let mut error = None;
        loop {
            let ids = with_tenant_tx(&self.write, ws, move |conn| {
                Box::pin(candidates_in_tx(conn, ws, hint, enabled, after, batch))
            })
            .await?;
            let full = ids.len() == batch as usize;
            for id in ids {
                after = Some(id);
                let sender = self.sender.clone();
                let result = with_tenant_tx(&self.write, ws, move |conn| {
                    Box::pin(async move {
                        deliver_in_tx(conn, ws, id, sender.as_deref(), max_attempts).await
                    })
                })
                .await;
                if let Err(err) = result {
                    error = Some(err);
                }
            }
            if !full {
                return error.map_or(Ok(()), Err);
            }
        }
    }
}

pub(crate) fn spawn(
    read: PgPool,
    config: &NotifierConfig,
    relay: Option<Arc<LiveActivityRelay>>,
) -> Option<tokio::task::JoinHandle<()>> {
    let Some(url) = config.share_retention_database_url.as_deref() else {
        if relay.is_some() {
            tracing::warn!("live activity disabled: missing RLS write pool");
        }
        return None;
    };
    let Ok(write) = momo_db::sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .connect_lazy(url)
    else {
        tracing::warn!("live activity disabled: invalid RLS write pool");
        return None;
    };
    let enabled = relay.is_some();
    let drain = ActivityDrain::new(
        read,
        write,
        relay.map(|r| r as Arc<dyn ActivitySender>),
        config.claim_batch_size,
        config.push.max_attempts,
    );
    let url = config.database_url.clone();
    let interval = if enabled {
        config.push.drain_interval
    } else {
        Duration::from_secs(30)
    };
    Some(tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut backoff = Backoff::new(interval, Duration::from_secs(30));
        let mut listener: Option<PgListener> = None;
        let mut next_scan = tokio::time::Instant::now();
        loop {
            let result = tokio::select! {
                _ = ticker.tick() => {
                    let scan = tokio::time::Instant::now() >= next_scan;
                    if scan {
                        if enabled && listener.is_none() {
                            listener = listen(&url).await;
                        }
                        next_scan = tokio::time::Instant::now() + Duration::from_secs(30);
                    }
                    drain.sweep(scan).await
                }
                event = async { listener.as_mut().expect("guarded listener").try_recv().await },
                    if listener.is_some() => {
                    match event {
                        Ok(Some(_)) => drain.sweep(false).await,
                        _ => {
                            listener = None;
                            tracing::warn!("activity listener disconnected, polling");
                            continue;
                        }
                    }
                }
            };
            if result.is_err() {
                tracing::error!("live activity sweep failed");
                tokio::time::sleep(backoff.failed()).await;
            } else {
                backoff.succeeded();
            }
        }
    }))
}

async fn listen(url: &str) -> Option<PgListener> {
    let mut listener = PgListener::connect(url).await.ok()?;
    listener.listen("live_activity").await.ok()?;
    Some(listener)
}
