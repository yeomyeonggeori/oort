//! `momo-relay` — the outbox → Centrifugo drain loop (ADR-0145 B안, batch B1.5).
//!
//! Semantic parity with Swift `relay/OutboxRelay/.../RelayService.swift`, one
//! iteration being:
//!
//! 1. **claim** — `momo_outbox::claim_broadcast_batch` selects pending
//!    `kind='broadcast'` rows `FOR UPDATE SKIP LOCKED` and flips them to
//!    `processing` in the same statement/transaction. A claim is therefore
//!    loss-free (it depends only on commit visibility) and two relay instances
//!    can never grab the same row — a high-water-mark cursor WOULD lose rows and
//!    is forbidden (L4 §3.5).
//! 2. **publish** — `POST /api/publish` with `version = seq` and
//!    `idempotency_key`, payload forwarded verbatim.
//! 3. **settle** — success → `done`; transient failure → `pending` with
//!    exponential backoff (`available_at`, `attempts` already incremented by the
//!    claim); `attempts >= max_attempts` or a permanent failure → `failed`.
//!
//! Wakeups are `LISTEN outbox` (the schema's `outbox_notify_trg` fires
//! `pg_notify` AFTER INSERT) with a 300 ms poll ticker as the fallback, so a
//! missed NOTIFY costs latency, never delivery.
//!
//! Scope guards this crate keeps:
//! * **broadcast only.** `webhook_delivery`, `push_candidate` and `agent_job`
//!   rows belong to their own consumers and are never claimed here (B1 lesson).
//! * **no outbox SQL.** Every statement lives in `momo-outbox`; this crate calls
//!   its API (invariant #3 stays a single-crate chokepoint).
//! * **the only Centrifugo writer in the workspace** (invariant #2).
//! * **a leaver's open subscriptions are ended here** (ADR-0221 D9 후속, #5393, [`release`]). A
//!   release row is settled apart from the frames: it is retried until it succeeds, never `failed`
//!   for a broker error, and its room's later frames wait for it.
//! * **one judgment for a room with a read floor** (ADR-0177 증보 D17, [`audience`]):
//!   a room frame whose target is below a live member's floor goes to the
//!   personal channels of the members who can see the target instead of the
//!   room. Nothing else about the row changes.

pub mod audience;
pub mod centrifugo;
pub mod config;
pub mod release;

use std::collections::HashSet;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use momo_db::sqlx::postgres::PgListener;
use momo_db::PgPool;
use momo_outbox::{
    backoff_seconds, claim_broadcast_batch, claim_release_batch, mark_done, mark_failed, requeue,
    schedule_release_recheck, ClaimedRelease, ClaimedRow, RealtimeRelease, NOTIFY_CHANNEL,
};
use momo_wire::payload::BroadcastPayload;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::audience::{diverted_data, personal_channel, room_channel_id, room_channel_ids, Route};

pub use centrifugo::{CentrifugoClient, PublishOutcome};
pub use config::RelayConfig;

#[derive(Debug, thiserror::Error)]
pub enum RelayError {
    #[error("database error: {0}")]
    Db(#[from] momo_db::sqlx::Error),
    #[error("centrifugo client build failed: {0}")]
    Http(#[from] reqwest::Error),
}

/// What one drain iteration did — the unit the conformance tests assert on.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DrainStats {
    pub claimed: usize,
    pub published: usize,
    pub requeued: usize,
    pub failed: usize,
    /// Of `published`: room frames that went to personal channels instead of the room
    /// (ADR-0177 증보 D17). A frame with no audience left counts here too.
    pub diverted: usize,
    /// Release rows settled (#5393): the leaver's subscriptions are closed, or they are back.
    pub released: usize,
    /// Release rows that did not get through and stay queued; their rooms stay held.
    pub release_retries: usize,
}

/// Longest wait between two tries of a release. Shorter than a frame's (60 s): a whole room waits.
const RELEASE_BACKOFF_CAP_SECONDS: i64 = 10;

/// How long the broker may take over one release, its fallback included. Shorter than a frame's HTTP
/// timeout (10 s): releases run on the frames' own loop, so every room waits while one hangs.
const RELEASE_CALL_TIMEOUT: Duration = Duration::from_secs(2);

pub struct Relay {
    pool: PgPool,
    publisher: CentrifugoClient,
    config: RelayConfig,
    /// Marked after every finished drain iteration and sent with each heartbeat, so a drain loop
    /// that hangs or keeps failing shows as stopped even while the beat task still writes
    /// (ADR-0234 D1 `down` = the core message path is not moving; review M3 · #6713).
    progress: Arc<momo_db::DrainProgress>,
}

impl Relay {
    /// Build a relay with its own pool. The connection string must be the
    /// BYPASSRLS `momo_relay` role: the relay drains every tenant, which is
    /// exactly why it is a separate credential from the API's `momo_app`.
    pub async fn connect(config: RelayConfig) -> Result<Relay, RelayError> {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .max_connections(config.max_connections)
            .connect(&config.database_url)
            .await?;
        let publisher = CentrifugoClient::new(&config.cent_api_url, config.cent_api_key.clone())?;
        Ok(Relay {
            pool,
            publisher,
            config,
            progress: Arc::new(momo_db::DrainProgress::new()),
        })
    }

    /// Build from an existing pool + publisher (conformance tests).
    pub fn new(pool: PgPool, publisher: CentrifugoClient, config: RelayConfig) -> Relay {
        Relay {
            pool,
            publisher,
            config,
            progress: Arc::new(momo_db::DrainProgress::new()),
        }
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// Claim one batch and settle every row in it. Returns what happened.
    pub async fn drain_once(&self) -> Result<DrainStats, RelayError> {
        let claimed = claim_broadcast_batch(&self.pool, self.config.claim_batch_size).await?;
        let mut stats = DrainStats {
            claimed: claimed.len(),
            ..DrainStats::default()
        };
        let decoded: Vec<(ClaimedRow, Result<BroadcastPayload, serde_json::Error>)> = claimed
            .into_iter()
            .map(|row| {
                let payload = serde_json::from_str(&row.payload);
                (row, payload)
            })
            .collect();
        // ADR-0177 증보 D17: which of this batch's rooms have a live member with a floor, asked once
        // for the whole batch. Unanswered means unjudged, so the batch goes back (closed, and
        // loss-free: every row is requeued, none is left in `processing`).
        let floored = match self.floored_rooms(&decoded).await {
            Ok(floored) => floored,
            Err(error) => {
                tracing::error!(error = %error, "room floor check failed; requeueing the batch");
                for (row, _) in decoded {
                    self.settle_transient(&row, &format!("room floor check: {error}"))
                        .await;
                    stats.requeued += 1;
                }
                return Ok(stats);
            }
        };
        for (row, payload) in decoded {
            match self.process(row, payload, &floored).await {
                Settlement::Released => {}
                Settlement::Published => stats.published += 1,
                Settlement::Diverted => {
                    stats.published += 1;
                    stats.diverted += 1;
                }
                Settlement::Requeued => stats.requeued += 1,
                Settlement::Failed => stats.failed += 1,
            }
        }
        // After the frames: a release waits for the frames committed before the leave. One at a time,
        // and the first that does not get through ends the turn, so the frames of every other room
        // wait for at most one hanging call. The rest were never claimed and are due next turn.
        for _ in 0..self.config.claim_batch_size {
            let Some(row) = claim_release_batch(&self.pool, 1).await?.pop() else {
                break;
            };
            match self.process_release(&row).await {
                Settlement::Released => stats.released += 1,
                Settlement::Failed => stats.failed += 1,
                _ => {
                    stats.release_retries += 1;
                    break;
                }
            }
        }
        Ok(stats)
    }

    /// End the subscriptions one release row names and settle it. A broker or database error never
    /// fails the row: the room stays held and the row comes back.
    async fn process_release(&self, row: &ClaimedRelease) -> Settlement {
        let release: RealtimeRelease = match serde_json::from_str(&row.payload) {
            Ok(release) => release,
            Err(error) => {
                tracing::error!(outbox_id = row.id, error = %error, "release payload decode failed");
                self.settle_failed(row.id, &format!("payload decode: {error}"))
                    .await;
                return Settlement::Failed;
            }
        };
        let is_back = release::is_back(
            &self.pool,
            row.workspace_id,
            row.channel_id,
            release.member_id,
        )
        .await;
        let user = release::broker_user(release.member_id);
        let outcome = match (is_back, row.channel_id) {
            (Err(error), _) => PublishOutcome::Transient(format!("membership read: {error}")),
            (Ok(true), _) => {
                if let Err(error) = mark_done(&self.pool, row.id, Some("member is back")).await {
                    tracing::error!(outbox_id = row.id, error = %error, "mark_done failed");
                }
                return Settlement::Released;
            }
            (Ok(false), Some(channel_id)) if !release.disconnect => {
                let rails = release::room_rails(row.workspace_id, channel_id, &release.agent_ids);
                in_time(self.publisher.unsubscribe(&user, &rails)).await
            }
            (Ok(false), _) => in_time(self.publisher.disconnect(&user)).await,
        };
        let settled = match outcome {
            PublishOutcome::Ok if row.recheck => mark_done(&self.pool, row.id, None).await,
            PublishOutcome::Ok => schedule_release_recheck(&self.pool, row.id).await,
            PublishOutcome::Transient(reason) | PublishOutcome::Permanent(reason) => {
                let backoff = backoff_seconds(row.attempts).min(RELEASE_BACKOFF_CAP_SECONDS);
                tracing::error!(
                    outbox_id = row.id,
                    attempts = row.attempts,
                    backoff_seconds = backoff,
                    room_held = !row.recheck && row.channel_id.is_some(),
                    reason,
                    "a member who left may still be subscribed; retrying"
                );
                if let Err(error) = requeue(&self.pool, row.id, backoff, &reason).await {
                    tracing::error!(outbox_id = row.id, error = %error, "requeue failed");
                }
                return Settlement::Requeued;
            }
        };
        if let Err(error) = settled {
            // The lease runs out and the row is tried again; both calls are safe to repeat.
            tracing::error!(outbox_id = row.id, error = %error, "release settle failed");
            return Settlement::Requeued;
        }
        Settlement::Released
    }

    /// The `(workspace, room)` pairs of `rows` with a live member that has a read floor. The
    /// workspace is the outbox row's own (written inside its tenant transaction), never the one
    /// spelled in the channel name.
    async fn floored_rooms(
        &self,
        rows: &[(ClaimedRow, Result<BroadcastPayload, serde_json::Error>)],
    ) -> Result<HashSet<(Uuid, Uuid)>, momo_db::sqlx::Error> {
        let mut rooms: Vec<(Uuid, Uuid)> = rows
            .iter()
            .filter_map(|(row, payload)| {
                let channel = &payload.as_ref().ok()?.channel;
                Some((row.workspace_id, room_channel_id(channel)?))
            })
            .collect();
        rooms.sort();
        rooms.dedup();
        audience::rooms_with_floor(&self.pool, &rooms).await
    }

    /// Drain until a claim comes back short of a full batch (nothing left for
    /// now). Errors are logged, not propagated: the next tick retries.
    pub async fn drain_to_empty(&self) -> DrainStats {
        let mut total = DrainStats::default();
        loop {
            match self.drain_once().await {
                Ok(stats) => {
                    self.progress.mark();
                    total.claimed += stats.claimed;
                    total.published += stats.published;
                    total.requeued += stats.requeued;
                    total.failed += stats.failed;
                    total.diverted += stats.diverted;
                    total.released += stats.released;
                    total.release_retries += stats.release_retries;
                    // A settled release may have freed frames this iteration could not claim.
                    if (stats.claimed as i64) < self.config.claim_batch_size && stats.released == 0
                    {
                        return total;
                    }
                }
                Err(error) => {
                    tracing::error!(error = %error, "relay drain iteration failed");
                    return total;
                }
            }
        }
    }

    /// Publish one claimed row and settle its status.
    async fn process(
        &self,
        row: ClaimedRow,
        payload: Result<BroadcastPayload, serde_json::Error>,
        floored: &HashSet<(Uuid, Uuid)>,
    ) -> Settlement {
        let payload = match payload {
            Ok(payload) => payload,
            Err(error) => {
                // A malformed payload can never succeed — fail it permanently
                // rather than looping on poison. The row is kept for postmortem.
                tracing::error!(outbox_id = row.id, error = %error, "outbox payload decode failed");
                self.settle_failed(row.id, &format!("payload decode: {error}"))
                    .await;
                return Settlement::Failed;
            }
        };

        // A room channel that spells another workspace than the row's own is never judged against
        // that room and never sent (closed). The app writes the name from the row's own tenant
        // transaction, so such a row is not one of its frames.
        if let Some((named_workspace, _)) = room_channel_ids(&payload.channel) {
            if named_workspace != row.workspace_id {
                tracing::error!(
                    outbox_id = row.id,
                    "room channel names another workspace than its outbox row"
                );
                self.settle_failed(row.id, "room channel names another workspace")
                    .await;
                return Settlement::Failed;
            }
        }
        let room = room_channel_id(&payload.channel)
            .map(|channel_id| (row.workspace_id, channel_id))
            .filter(|room| floored.contains(room));
        if let Some((workspace_id, channel_id)) = room {
            let route = audience::route_in_floored_room(
                &self.pool,
                workspace_id,
                channel_id,
                &payload.data,
            )
            .await;
            match route {
                Ok(Route::Room) => {}
                Ok(Route::Members(members)) => return self.divert(row, &payload, &members).await,
                Err(error) => {
                    tracing::error!(outbox_id = row.id, error = %error, "room audience read failed");
                    return self
                        .settle_transient(&row, &format!("room audience: {error}"))
                        .await;
                }
            }
        }

        let outcome = self.publisher.publish(&payload).await;
        self.settle(&row, outcome, Settlement::Published, &payload.channel)
            .await
    }

    /// Publish a room frame to its audience's personal channels instead of the room (ADR-0177
    /// 증보 D17). Same `data` plus the room's name, same idempotency key, no `version`. An empty
    /// audience publishes nothing and settles the row as done.
    async fn divert(
        &self,
        row: ClaimedRow,
        payload: &BroadcastPayload,
        members: &[Uuid],
    ) -> Settlement {
        if members.is_empty() {
            if let Err(error) = mark_done(&self.pool, row.id, Some("no audience")).await {
                tracing::error!(outbox_id = row.id, error = %error, "mark_done failed");
            }
            return Settlement::Diverted;
        }
        let Some(data) = diverted_data(&payload.data, &payload.channel) else {
            tracing::error!(outbox_id = row.id, "room frame data is not an object");
            self.settle_failed(row.id, "room frame data is not an object")
                .await;
            return Settlement::Failed;
        };
        let channels: Vec<String> = members.iter().copied().map(personal_channel).collect();
        let outcome = self
            .publisher
            .broadcast(&channels, &data, payload.idempotency_key.as_deref())
            .await;
        self.settle(&row, outcome, Settlement::Diverted, &payload.channel)
            .await
    }

    /// Settle a row by its publish outcome. `ok` is what a success counts as.
    async fn settle(
        &self,
        row: &ClaimedRow,
        outcome: PublishOutcome,
        ok: Settlement,
        channel: &str,
    ) -> Settlement {
        match outcome {
            PublishOutcome::Ok => {
                if let Err(error) = mark_done(&self.pool, row.id, None).await {
                    // At-least-once: a lost status write means a re-publish,
                    // which the idempotency_key makes harmless.
                    tracing::error!(outbox_id = row.id, error = %error, "mark_done failed");
                }
                tracing::debug!(
                    outbox_id = row.id,
                    channel = %channel,
                    diverted = matches!(ok, Settlement::Diverted),
                    "published"
                );
                ok
            }
            PublishOutcome::Permanent(reason) => {
                tracing::error!(outbox_id = row.id, reason, "permanent publish failure");
                self.settle_failed(row.id, &reason).await;
                Settlement::Failed
            }
            PublishOutcome::Transient(reason) => self.settle_transient(row, &reason).await,
        }
    }

    /// A retryable failure: back to `pending` with backoff, or `failed` at the attempt limit.
    async fn settle_transient(&self, row: &ClaimedRow, reason: &str) -> Settlement {
        // `attempts` was incremented by the claim, so the retry count is
        // deterministic and the give-up point is exact.
        if row.attempts >= self.config.max_attempts {
            tracing::error!(
                outbox_id = row.id,
                attempts = row.attempts,
                reason,
                "max attempts reached"
            );
            self.settle_failed(row.id, &format!("max attempts: {reason}"))
                .await;
            return Settlement::Failed;
        }
        let backoff = backoff_seconds(row.attempts);
        tracing::warn!(
            outbox_id = row.id,
            attempts = row.attempts,
            backoff_seconds = backoff,
            reason,
            "transient publish failure; requeueing"
        );
        if let Err(error) = requeue(&self.pool, row.id, backoff, reason).await {
            tracing::error!(outbox_id = row.id, error = %error, "requeue failed");
        }
        Settlement::Requeued
    }

    async fn settle_failed(&self, id: i64, reason: &str) {
        if let Err(error) = mark_failed(&self.pool, id, reason).await {
            tracing::error!(outbox_id = id, error = %error, "mark_failed failed");
        }
    }

    /// Record one heartbeat row for `relay` in `public.worker_heartbeat` (ADR-0234 D2 · #6713).
    pub async fn beat_heartbeat_once(&self) -> Result<momo_db::WorkerHeartbeatUpdate, RelayError> {
        beat_relay_heartbeat(&self.pool, &self.progress).await
    }

    /// Run until `shutdown` resolves: NOTIFY-driven drains with a poll fallback.
    pub async fn run(&self, shutdown: impl Future<Output = ()>) {
        tracing::info!(
            poll_interval_ms = self.config.poll_interval.as_millis() as u64,
            claim_batch = self.config.claim_batch_size,
            "outbox relay starting"
        );

        // Capacity 1 + `try_send` coalesces a NOTIFY burst into "one drain
        // pending"; each drain runs to empty, so nothing is left behind.
        let (wake_tx, mut wake_rx) = mpsc::channel::<()>(1);
        let listener = tokio::spawn(listen_loop(self.config.database_url.clone(), wake_tx));
        // The drain clock starts now: a loop that never finishes its first iteration still ages.
        self.progress.mark();
        let heartbeat = tokio::spawn(heartbeat_loop(
            self.pool.clone(),
            Arc::clone(&self.progress),
        ));

        let mut ticker = tokio::time::interval(self.config.poll_interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tokio::pin!(shutdown);
        loop {
            tokio::select! {
                _ = &mut shutdown => break,
                _ = ticker.tick() => {}
                wake = wake_rx.recv() => {
                    if wake.is_none() { /* listener gone; poll keeps us alive */ }
                }
            }
            self.drain_to_empty().await;
        }

        heartbeat.abort();
        listener.abort();
        tracing::info!("outbox relay stopped");
    }
}

async fn beat_relay_heartbeat(
    pool: &PgPool,
    progress: &momo_db::DrainProgress,
) -> Result<momo_db::WorkerHeartbeatUpdate, RelayError> {
    let update = match momo_outbox::query_broadcast_queue_stats(pool).await {
        Ok(stats) => momo_db::WorkerHeartbeatUpdate::from_queue_stats(
            momo_db::WorkerService::Relay,
            stats.pending,
            stats.oldest_pending_seconds,
            stats.recent_failures,
            momo_db::DEFAULT_LAG_DEGRADED_SECS,
            momo_db::HeartbeatErrorCode::PublishFailed,
        ),
        Err(error) => {
            tracing::warn!(error = %error, "relay heartbeat stats query failed");
            momo_db::WorkerHeartbeatUpdate::stats_error(momo_db::WorkerService::Relay)
        }
    }
    .with_drain_progress_age(progress.age_seconds());
    momo_db::upsert_worker_heartbeat(pool, &update).await?;
    Ok(update)
}

async fn heartbeat_loop(pool: PgPool, progress: Arc<momo_db::DrainProgress>) {
    let mut ticker = tokio::time::interval(momo_db::default_heartbeat_interval());
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        if let Err(error) = beat_relay_heartbeat(&pool, &progress).await {
            tracing::warn!(error = %error, "relay heartbeat upsert failed");
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum Settlement {
    Published,
    /// Published to personal channels instead of the room (or to nobody), ADR-0177 증보 D17.
    Diverted,
    /// A release row is done with (#5393).
    Released,
    Requeued,
    Failed,
}

/// A release call's outcome, or a retry when the broker has not answered in time.
async fn in_time(call: impl Future<Output = PublishOutcome>) -> PublishOutcome {
    tokio::time::timeout(RELEASE_CALL_TIMEOUT, call)
        .await
        .unwrap_or_else(|_| PublishOutcome::Transient("the broker did not answer in time".into()))
}

/// Hold a dedicated `LISTEN outbox` connection and nudge the drain loop on every
/// notification. A dropped connection degrades to poll-only (Swift parity):
/// latency suffers, delivery does not.
async fn listen_loop(database_url: String, wake: mpsc::Sender<()>) {
    loop {
        match PgListener::connect(&database_url).await {
            Ok(mut listener) => match listener.listen(NOTIFY_CHANNEL).await {
                Ok(()) => loop {
                    match listener.recv().await {
                        Ok(_notification) => {
                            // Full channel = a drain is already pending.
                            let _ = wake.try_send(());
                        }
                        Err(error) => {
                            tracing::warn!(error = %error, "LISTEN connection lost; poll fallback");
                            break;
                        }
                    }
                },
                Err(error) => {
                    tracing::warn!(error = %error, "LISTEN registration failed; poll fallback");
                }
            },
            Err(error) => {
                tracing::warn!(error = %error, "LISTEN connect failed; poll fallback");
            }
        }
        if wake.is_closed() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }
}
