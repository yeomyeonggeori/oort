//! Which models each team key has, read by itself (#8099, ADR-0135 증보 2027-01-02 KR9).
//!
//! One free GET for each key whose turn it is: the worker once a day, and the API's screen through the door
//! ([`crate::vault_seal_door`]) at most once an hour, or when somebody asks. No model is called. Each envelope is opened
//! apart, so a closed one keeps nobody else from being read.

use std::sync::Arc;
use std::time::Duration;

use momo_db::{with_provider_link_admin_tx, DbError, PgPool};
use momo_provider_probe::{
    GuardedProviderProbe, ProbeCredential, ProbeOutcome, ProbeReport, ProbeTarget, ProviderProbe,
    EGRESS_DENIED_REASON,
};
use momo_settings::key_relay::{
    claim_models, note_looked, sweep_states, KeyStatus, Looked, MODELS_EVERY_SECS,
};
use momo_settings::{
    decrypt_chain_entry, decrypt_chain_entry_for_vault, decrypt_link, decrypt_link_for_vault,
    is_unsafe_secret, read_chain, read_link, LinkCredential, ModelVaultReader, StoredChainEntry,
    StoredProviderLink,
};
use uuid::Uuid;

use crate::{probe_keys::DEFAULT_PROBE_HOP_TIMEOUT, AgentWorker};

/// The installation's keys belong to no workspace.
const NO_WORKSPACE: Uuid = Uuid::nil();

/// What opens the envelopes.
pub(crate) struct Opener<'a> {
    pub master_key: &'a str,
    pub reader: &'a ModelVaultReader,
    pub legacy: bool,
}

impl Opener<'_> {
    fn head(&self, row: &StoredProviderLink) -> Option<LinkCredential> {
        let opened = match row.is_confirmed_unmigrated() {
            true if !self.legacy => return None,
            true => decrypt_link(row, self.master_key).ok()?,
            false => decrypt_link_for_vault(row, self.reader).ok()?,
        };
        Some(opened.credential)
    }

    fn backup(&self, row: &StoredChainEntry) -> Option<LinkCredential> {
        let opened = match row.is_confirmed_unmigrated() {
            true if !self.legacy => return None,
            true => decrypt_chain_entry(row, self.master_key)?,
            false => decrypt_chain_entry_for_vault(row, self.reader).ok()?,
        };
        Some(opened.credential)
    }
}

/// One key to look at. `None`: it does not open, or is nothing to ask with.
pub(crate) struct Look {
    key: Uuid,
    base_url: String,
    credential: Option<ProbeCredential>,
}

fn askable(credential: Option<LinkCredential>) -> Option<ProbeCredential> {
    let credential = match credential? {
        LinkCredential::Bearer(key) => ProbeCredential::Bearer(key),
        LinkCredential::AnthropicKey(key) => ProbeCredential::AnthropicKey(key),
        // A subscription's login is renewed elsewhere, and has no list of its own.
        LinkCredential::OpenAiOAuth(_) => return None,
    };
    let (ProbeCredential::Bearer(key) | ProbeCredential::AnthropicKey(key)) = &credential;
    (!key.trim().is_empty() && !is_unsafe_secret(key)).then_some(credential)
}

/// The keys `wanted` by position, opened.
pub(crate) fn looks(
    opener: &Opener<'_>,
    head: Option<&StoredProviderLink>,
    chain: &[StoredChainEntry],
    wanted: impl Fn(i32) -> bool,
) -> Vec<Look> {
    let head = head.filter(|_| wanted(0)).map(|row| Look {
        key: row.credential_id,
        base_url: row.base_url.clone(),
        credential: askable(opener.head(row)),
    });
    let chain = chain
        .iter()
        .filter(|row| row.enabled && wanted(row.position));
    head.into_iter()
        .chain(chain.map(|row| Look {
            key: row.id,
            base_url: row.base_url.clone(),
            credential: askable(opener.backup(row)),
        }))
        .collect()
}

/// What an answer says of the key. A 403 is no word on it: a key may be kept from the list and still answer.
fn told(report: ProbeReport) -> Looked {
    match report.outcome {
        ProbeOutcome::Ok => Looked::Listed(
            (report.model_ids.filter(|names| !names.is_empty()))
                .map(|names| (names, report.model_ids_truncated)),
        ),
        ProbeOutcome::Rejected if report.http_status == Some(401) => {
            Looked::Refused(KeyStatus::Rejected)
        }
        // A 402 is a number and no word of why, and a 403 a no (KR3). Neither is held against the key.
        ProbeOutcome::NoCredit if matches!(report.http_status, Some(400 | 429)) => {
            Looked::Refused(KeyStatus::NoCredit)
        }
        ProbeOutcome::Unreachable if report.reason.as_deref() == Some(EGRESS_DENIED_REASON) => {
            Looked::Unclear("address_refused")
        }
        ProbeOutcome::Unreachable => Looked::Unclear("no_answer"),
        ProbeOutcome::RateLimited => Looked::Unclear("busy"),
        ProbeOutcome::Rejected | ProbeOutcome::NoCredit | ProbeOutcome::Unknown => {
            Looked::Unclear("unexpected")
        }
    }
}

/// Ask them side by side and write down what each said.
pub(crate) async fn look(pool: &PgPool, probe: &Arc<dyn ProviderProbe>, looks: Vec<Look>) {
    let mut asked = tokio::task::JoinSet::new();
    for look in looks {
        let (pool, probe) = (pool.clone(), Arc::clone(probe));
        asked.spawn(async move {
            let base_url = look.base_url.clone();
            let looked = match look.credential {
                Some(credential) => told(
                    probe
                        .list(&ProbeTarget {
                            base_url,
                            credential,
                        })
                        .await,
                ),
                None => Looked::Unclear("unreadable"),
            };
            if let Err(error) = write_down(&pool, look.key, &look.base_url, &looked).await {
                tracing::warn!(key_id = %look.key, %error, "what the list of a team key said could not be written down");
            }
        });
    }
    while asked.join_next().await.is_some() {}
}

async fn write_down(
    pool: &PgPool,
    key: Uuid,
    base_url: &str,
    looked: &Looked,
) -> Result<(), DbError> {
    let (base_url, looked) = (base_url.to_string(), looked.clone());
    with_provider_link_admin_tx(pool, NO_WORKSPACE, move |conn| {
        Box::pin(async move { note_looked(conn, key, &base_url, &looked).await })
    })
    .await
}

impl AgentWorker {
    pub(crate) async fn run_key_list_loop(&self, mut stop: tokio::sync::watch::Receiver<bool>) {
        if !self.config.key_relay_enabled || self.config.provider_link_master_key.is_none() {
            return;
        }
        let probe: Arc<dyn ProviderProbe> = Arc::new(GuardedProviderProbe::new(
            self.config.egress.clone(),
            DEFAULT_PROBE_HOP_TIMEOUT,
        ));
        // Whose day is over is looked at every hour; the claim in the database is what makes it once a day.
        let mut ticks = tokio::time::interval(Duration::from_secs(3600));
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = stop.wait_for(|stopped| *stopped) => return,
                _ = ticks.tick() => {}
            }
            tokio::select! {
                _ = stop.wait_for(|stopped| *stopped) => return,
                read = self.read_key_lists(&probe) => {
                    if let Err(error) = read {
                        tracing::warn!(%error, "the lists of models could not be read");
                    }
                }
            }
        }
    }

    /// One round: the keys that were not read for a day.
    pub async fn read_key_lists(&self, probe: &Arc<dyn ProviderProbe>) -> Result<(), DbError> {
        let Some(master_key) = self.config.provider_link_master_key.as_deref() else {
            return Ok(());
        };
        if self.check_vault_epoch_gate().await.is_err() {
            return Ok(());
        }
        let Ok(reader) = self.model_vault_reader(master_key) else {
            return Ok(());
        };
        let read = with_provider_link_admin_tx(&self.pool, NO_WORKSPACE, |conn| {
            Box::pin(async move {
                sweep_states(conn).await?;
                let (head, chain) = (read_link(conn).await?, read_chain(conn).await?);
                let mut due = Vec::new();
                for (key, position) in (head.iter().map(|row| (row.credential_id, 0)))
                    .chain(chain.iter().map(|row| (row.id, row.position)))
                {
                    if claim_models(conn, key, MODELS_EVERY_SECS).await? {
                        due.push(position);
                    }
                }
                Ok((head, chain, due))
            })
        });
        let (head, chain, due) = read.await?;
        let opener = Opener {
            master_key,
            reader: &reader,
            legacy: self.config.model_vault_legacy_read_enabled,
        };
        let looks = looks(&opener, head.as_ref(), &chain, |at| due.contains(&at));
        look(&self.pool, probe, looks).await;
        Ok(())
    }
}
