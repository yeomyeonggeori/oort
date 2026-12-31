//! Installation key expiry (ADR-0147, #8591). The scheduled read is independent
//! of turns, accounting, and the operator's cached, full connection check.
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use momo_db::{DbError, PgPool};
use momo_provider_probe::{
    GuardedProviderProbe, ProbeMethod, ProbeOutcome, ProbeReport, EXPIRY_BASE_URL,
};
use momo_settings::{
    decrypt_chain_entry_for_vault, decrypt_link_for_vault, is_unsafe_secret, key_expiry::TeamKey,
    read_chain, read_link, CascadeSource, LinkCredential, ModelVaultProbeResponse, ProbeDoorMethod,
    ProbeDoorOutcome, StoredChainEntry, StoredProviderLink,
};

use crate::{probe_keys::DEFAULT_PROBE_HOP_TIMEOUT, AgentWorker};

pub(crate) async fn record_manual(
    pool: &PgPool,
    head: Option<&StoredProviderLink>,
    chain: &[StoredChainEntry],
    reply: &ModelVaultProbeResponse,
) {
    for entry in &reply.entries {
        let Some(probe) = entry.probe.as_ref() else {
            continue;
        };
        if probe.cached || probe.method != ProbeDoorMethod::Key {
            continue;
        }
        let key = if entry.position == 0 && entry.source == CascadeSource::ProviderLink.as_str() {
            head.map(|row| TeamKey::Primary(row.credential_id))
        } else if entry.source == CascadeSource::Chain.as_str() {
            chain
                .iter()
                .find(|row| row.position == entry.position)
                .map(|row| TeamKey::Backup(row.id))
        } else {
            None // An unusable stored head may have resolved to the environment.
        };
        if let Some(key) = key {
            let expires = probe
                .credit
                .as_ref()
                .filter(|_| entry.ok && probe.outcome == ProbeDoorOutcome::Ok)
                .and_then(|credit| credit.expires_at_ms);
            save(
                pool,
                key,
                expires,
                probe.http_status,
                probe.retry_after_seconds,
            )
            .await;
        }
    }
}

async fn save(
    pool: &PgPool,
    key: TeamKey,
    expires: Option<i64>,
    status: Option<u16>,
    retry: Option<u64>,
) {
    let success = matches!(status, Some(200..=299));
    let backoff = (status == Some(429)).then_some(retry.unwrap_or_default());
    if key
        .record(pool, expires.filter(|_| success), backoff)
        .await
        .is_err()
    {
        tracing::warn!("could not record team key expiry");
    }
}

impl AgentWorker {
    pub(crate) async fn run_key_expiry_loop(&self, mut stop: tokio::sync::watch::Receiver<bool>) {
        if self.config.provider_link_master_key.is_none() {
            return;
        }
        let client = Arc::new(GuardedProviderProbe::new(
            self.config.egress.clone(),
            DEFAULT_PROBE_HOP_TIMEOUT,
        ));
        // Revisit eligibility hourly so new keys and the seven-day boundary
        // needn't wait a full day. The shared DB claim sets the 24h cadence.
        let mut ticks = tokio::time::interval(Duration::from_secs(3600));
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = stop.changed() => return,
                _ = ticks.tick() => {}
            }
            tokio::select! {
                _ = stop.changed() => return,
                result = self.check_key_expiries(|bearer| {
                    let client = client.clone();
                    async move { client.probe_key_expiry(bearer).await }
                }) => {
                    if result.is_err() {
                        tracing::warn!("could not read team keys for expiry check");
                    }
                }
            }
        }
    }

    async fn check_key_expiries<F>(&self, dial: impl Fn(String) -> F) -> Result<(), DbError>
    where
        F: Future<Output = ProbeReport> + Send + 'static,
    {
        let Some(master) = self.config.provider_link_master_key.as_deref() else {
            return Ok(());
        };
        if self.check_vault_epoch_gate().await.is_err() {
            return Ok(());
        }
        let Ok(reader) = self.model_vault_reader(master) else {
            return Ok(());
        };
        let (head, chain) = {
            let mut conn = self.pool.acquire().await?;
            (read_link(&mut conn).await?, read_chain(&mut conn).await?)
        };

        // At most one head and MAX_CHAIN_ENTRIES backups. Open each separately:
        // a closed envelope must never cause fallback or suppress a sibling.
        let mut requests = tokio::task::JoinSet::new();
        let mut submit = |key: TeamKey, bearer: String| {
            if bearer.trim().is_empty() || is_unsafe_secret(&bearer) {
                return;
            }
            let send = dial(bearer);
            let pool = self.pool.clone();
            requests.spawn(async move {
                let report = send.await;
                let expires = report
                    .credit
                    .as_ref()
                    .filter(|_| {
                        report.method == ProbeMethod::Key && report.outcome == ProbeOutcome::Ok
                    })
                    .and_then(|credit| credit.expires_at_ms);
                tracing::info!(
                    status = report.http_status,
                    outcome = report.outcome.as_str(),
                    "team key expiry check"
                );
                save(
                    &pool,
                    key,
                    expires,
                    report.http_status,
                    report.retry_after_seconds,
                )
                .await;
            });
        };
        if let Some(row) = head {
            let key = TeamKey::Primary(row.credential_id);
            if self.claim_expiry(key, &row.base_url).await {
                if let Ok(link) = decrypt_link_for_vault(&row, &reader) {
                    if let LinkCredential::Bearer(bearer) = link.credential {
                        submit(key, bearer);
                    }
                }
            }
        }
        for row in chain {
            let key = TeamKey::Backup(row.id);
            if row.enabled && self.claim_expiry(key, &row.base_url).await {
                if let Ok(link) = decrypt_chain_entry_for_vault(&row, &reader) {
                    submit(key, link.bearer);
                }
            }
        }
        while let Some(result) = requests.join_next().await {
            if result.is_err() {
                tracing::warn!("team key expiry check interrupted");
            }
        }
        Ok(())
    }

    async fn claim_expiry(&self, key: TeamKey, url: &str) -> bool {
        if url != EXPIRY_BASE_URL {
            return false;
        }
        key.claim(&self.pool, EXPIRY_BASE_URL)
            .await
            .unwrap_or_else(|_| {
                tracing::warn!("could not claim team key expiry check");
                false
            })
    }
}

#[cfg(test)]
mod tests;
