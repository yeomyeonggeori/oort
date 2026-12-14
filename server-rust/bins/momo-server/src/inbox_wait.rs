//! ADR-0162 증보 10 D4 (#6856) — the waiting inbox read's in-process room.
//!
//! `oort_inbox_read` may take `waitSeconds`. When the connection has nothing to read, the call
//! parks here — **holding no pool connection and no transaction** — until one of three things:
//!
//! * a row for **this** `(workspace, connection)` commits. The append paths in
//!   `momo_messaging::hosted_inbox` send `pg_notify(HOSTED_INBOX_NOTIFY_CHANNEL, …)` inside the
//!   inserting transaction, so every API process that listens hears about a row whichever process
//!   wrote it, and only once it is committed. A payload for any other key wakes nobody;
//! * the deadline (at most [`WAIT_SECONDS_MAX`] seconds after the call began);
//! * the process starting to shut down ([`InboxWaitHub::begin_shutdown`]).
//!
//! The caller then answers from a **new** short transaction that proves the connection, its scope
//! and its channel approvals again (`routes::agent_port_tools::inbox_read`); this room never
//! hands out a row.
//!
//! Bounds: one parked read per connection, [`InboxWaitConfig::per_workspace`] per workspace and
//! [`InboxWaitConfig::total`] per process. A read that cannot take a place answers at once, like a
//! read that never asked to wait. While the listener is not registered nobody parks (a missed
//! announcement must not turn into a 25-second delay); when it drops, every parked read is woken to
//! re-read and answer.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use momo_db::sqlx::postgres::PgListener;
use momo_db::PgPool;
use tokio::sync::{watch, Notify};
use tokio::time::Instant;
use uuid::Uuid;

/// The largest `waitSeconds` the tool accepts (the published schema says the same).
pub const WAIT_SECONDS_MAX: i64 = momo_mcp::INBOX_WAIT_SECONDS_MAX;
/// Parked reads one workspace may hold in one process, unless the operator sets another.
pub const PER_WORKSPACE_DEFAULT: usize = 20;
/// Parked reads one process may hold, unless the operator sets another.
pub const TOTAL_DEFAULT: usize = 200;
/// The off switch: only an exact `false` turns waiting off (`waitSeconds` is then ignored).
pub const ENABLED_ENV: &str = "MOMO_AGENT_INBOX_WAIT_ENABLED";
/// The per-workspace bound. `0`, blank or unreadable is the default, never "off".
pub const PER_WORKSPACE_ENV: &str = "MOMO_AGENT_INBOX_WAIT_MAX_PER_WORKSPACE";
/// The per-process bound. `0`, blank or unreadable is the default, never "off".
pub const TOTAL_ENV: &str = "MOMO_AGENT_INBOX_WAIT_MAX_TOTAL";

const RECONNECT_DELAY: Duration = Duration::from_secs(2);

/// The operator's settings for the waiting read, read once at start-up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InboxWaitConfig {
    pub enabled: bool,
    pub per_workspace: usize,
    pub total: usize,
}

impl Default for InboxWaitConfig {
    fn default() -> Self {
        InboxWaitConfig {
            enabled: true,
            per_workspace: PER_WORKSPACE_DEFAULT,
            total: TOTAL_DEFAULT,
        }
    }
}

impl InboxWaitConfig {
    /// The three raw values as the environment gives them.
    pub fn from_values(
        enabled: Option<&str>,
        per_workspace: Option<&str>,
        total: Option<&str>,
    ) -> Self {
        InboxWaitConfig {
            enabled: !matches!(enabled.map(str::trim), Some("false")),
            per_workspace: bound_or_default(per_workspace, PER_WORKSPACE_DEFAULT),
            total: bound_or_default(total, TOTAL_DEFAULT),
        }
    }

    pub fn from_env() -> Self {
        let read = |name: &str| std::env::var(name).ok();
        InboxWaitConfig::from_values(
            read(ENABLED_ENV).as_deref(),
            read(PER_WORKSPACE_ENV).as_deref(),
            read(TOTAL_ENV).as_deref(),
        )
    }
}

/// A positive whole number, or the default: a bound that is `0` or does not parse falls back to
/// the default rather than meaning "no waiting" or "no bound".
fn bound_or_default(raw: Option<&str>, default: usize) -> usize {
    raw.and_then(|value| value.trim().parse::<usize>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(default)
}

#[derive(Default)]
struct Slots {
    by_connection: HashMap<(Uuid, Uuid), Arc<Notify>>,
    per_workspace: HashMap<Uuid, usize>,
    total: usize,
    /// Whether the LISTEN connection is registered. Lives under the same lock as the places so
    /// that "the listener dropped" and "wake everybody" are one step no entry can slip between.
    listening: bool,
}

/// How a parked read ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitEnd {
    /// A row for this connection was announced (or the listener dropped): re-read now.
    Woken,
    /// The deadline passed: re-read once and answer.
    TimedOut,
    /// The process is going down: answer the empty page already held, touching nothing.
    ShuttingDown,
}

/// The room every parked `oort_inbox_read` of this process waits in.
pub struct InboxWaitHub {
    config: InboxWaitConfig,
    slots: Mutex<Slots>,
    shutdown: watch::Sender<bool>,
    wakes: AtomicU64,
}

impl std::fmt::Debug for InboxWaitHub {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("InboxWaitHub")
            .field("config", &self.config)
            .field("listening", &self.is_listening())
            .field("waiting", &self.waiting())
            .finish_non_exhaustive()
    }
}

impl InboxWaitHub {
    pub fn new(config: InboxWaitConfig) -> Self {
        InboxWaitHub {
            config,
            slots: Mutex::new(Slots::default()),
            shutdown: watch::channel(false).0,
            wakes: AtomicU64::new(0),
        }
    }

    pub fn config(&self) -> InboxWaitConfig {
        self.config
    }

    /// Whether the announcement listener is registered right now.
    pub fn is_listening(&self) -> bool {
        self.lock().listening
    }

    /// Set by [`listen`] (and by unit tests standing in for it).
    pub fn set_listening(&self, listening: bool) {
        self.lock().listening = listening;
    }

    /// The listener dropped: mark "not listening" and wake every parked read in **one** lock, so a
    /// read entering at the same moment either sees "not listening" or is already parked and woken.
    pub fn listener_lost(&self) {
        let mut slots = self.lock();
        slots.listening = false;
        for waiter in slots.by_connection.values() {
            waiter.notify_one();
        }
    }

    pub fn is_shutting_down(&self) -> bool {
        *self.shutdown.borrow()
    }

    /// Every parked read ends with [`WaitEnd::ShuttingDown`], and nobody parks any more.
    pub fn begin_shutdown(&self) {
        self.shutdown.send_replace(true);
    }

    /// How many parked reads an announcement has woken since start — the "woken count".
    pub fn wake_count(&self) -> u64 {
        self.wakes.load(Ordering::SeqCst)
    }

    /// How many reads are parked right now.
    pub fn waiting(&self) -> usize {
        self.lock().total
    }

    fn lock(&self) -> MutexGuard<'_, Slots> {
        self.slots.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Take this connection's one place, or `None` (answer without waiting) when waiting is off,
    /// nobody listens, the process is going down, the connection already has a parked read, or a
    /// workspace / process bound is reached.
    pub fn try_enter(
        self: &Arc<Self>,
        workspace_id: Uuid,
        connection_id: Uuid,
    ) -> Option<WaitSlot> {
        if !self.config.enabled || self.is_shutting_down() {
            return None;
        }
        let key = (workspace_id, connection_id);
        let mut slots = self.lock();
        // Checked under the lock, the same one `listener_lost` holds (see there).
        if !slots.listening {
            return None;
        }
        // One parked read per connection: a second concurrent one answers at once.
        if slots.by_connection.contains_key(&key) {
            return None;
        }
        let in_workspace = slots.per_workspace.get(&workspace_id).copied().unwrap_or(0);
        if in_workspace >= self.config.per_workspace || slots.total >= self.config.total {
            return None;
        }
        let notify = Arc::new(Notify::new());
        slots.by_connection.insert(key, Arc::clone(&notify));
        *slots.per_workspace.entry(workspace_id).or_insert(0) += 1;
        slots.total += 1;
        Some(WaitSlot {
            hub: Arc::clone(self),
            key,
            notify,
        })
    }

    /// One committed row for `(workspace_id, connection_id)`: wake that connection's parked read,
    /// and only it. `true` when a read was woken.
    pub fn announce(&self, workspace_id: Uuid, connection_id: Uuid) -> bool {
        let slots = self.lock();
        let woke = match slots.by_connection.get(&(workspace_id, connection_id)) {
            Some(waiter) => {
                // A stored permit: a row announced between the place being taken and the read
                // starting to wait is not lost.
                waiter.notify_one();
                true
            }
            None => false,
        };
        if woke {
            self.wakes.fetch_add(1, Ordering::SeqCst);
        }
        woke
    }

    fn leave(&self, key: (Uuid, Uuid), notify: &Arc<Notify>) {
        let mut slots = self.lock();
        let ours = slots
            .by_connection
            .get(&key)
            .is_some_and(|held| Arc::ptr_eq(held, notify));
        if !ours {
            return;
        }
        slots.by_connection.remove(&key);
        if let Some(count) = slots.per_workspace.get_mut(&key.0) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                slots.per_workspace.remove(&key.0);
            }
        }
        slots.total = slots.total.saturating_sub(1);
    }
}

/// One connection's place in the room; leaving it (drop — including a client that hung up) frees
/// the place and the workspace / process counts.
pub struct WaitSlot {
    hub: Arc<InboxWaitHub>,
    key: (Uuid, Uuid),
    notify: Arc<Notify>,
}

impl WaitSlot {
    /// Park until an announcement for this connection, the deadline or shutdown.
    pub async fn wait(&self, deadline: Instant) -> WaitEnd {
        let mut shutdown = self.hub.shutdown.subscribe();
        if *shutdown.borrow_and_update() {
            return WaitEnd::ShuttingDown;
        }
        tokio::select! {
            biased;
            _ = shutdown.changed() => WaitEnd::ShuttingDown,
            () = self.notify.notified() => WaitEnd::Woken,
            () = tokio::time::sleep_until(deadline) => WaitEnd::TimedOut,
        }
    }
}

impl Drop for WaitSlot {
    fn drop(&mut self) {
        self.hub.leave(self.key, &self.notify);
    }
}

/// Hold one `LISTEN hosted_inbox` connection from `pool` (its own small pool — never the request
/// pool) and turn each announcement into [`InboxWaitHub::announce`]. A lost connection marks the
/// room "not listening", wakes every parked read and reconnects.
pub async fn listen(pool: PgPool, hub: Arc<InboxWaitHub>) {
    let mut shutdown = hub.shutdown.subscribe();
    loop {
        if hub.is_shutting_down() {
            hub.listener_lost();
            return;
        }
        match PgListener::connect_with(&pool).await {
            Ok(mut listener) => {
                match listener
                    .listen(momo_messaging::HOSTED_INBOX_NOTIFY_CHANNEL)
                    .await
                {
                    Ok(()) => {
                        hub.set_listening(true);
                        loop {
                            let received = tokio::select! {
                                _ = shutdown.wait_for(|down| *down) => {
                                    hub.listener_lost();
                                    return;
                                }
                                received = listener.try_recv() => received,
                            };
                            match received {
                                Ok(Some(notification)) => {
                                    if let Some((workspace_id, connection_id)) =
                                        momo_messaging::parse_hosted_inbox_notify_payload(
                                            notification.payload(),
                                        )
                                    {
                                        hub.announce(workspace_id, connection_id);
                                    }
                                }
                                Ok(None) => {
                                    tracing::warn!(
                                        "inbox wait LISTEN connection lost; waiting reads answer at once"
                                    );
                                    break;
                                }
                                Err(error) => {
                                    tracing::warn!(error = %error, "inbox wait LISTEN failed; waiting reads answer at once");
                                    break;
                                }
                            }
                        }
                        hub.listener_lost();
                    }
                    Err(error) => {
                        tracing::warn!(error = %error, "inbox wait LISTEN registration failed");
                    }
                }
            }
            Err(error) => {
                tracing::warn!(error = %error, "inbox wait LISTEN connect failed");
            }
        }
        tokio::select! {
            _ = shutdown.wait_for(|down| *down) => {}
            () = tokio::time::sleep(RECONNECT_DELAY) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hub(per_workspace: usize, total: usize) -> Arc<InboxWaitHub> {
        let hub = Arc::new(InboxWaitHub::new(InboxWaitConfig {
            enabled: true,
            per_workspace,
            total,
        }));
        hub.set_listening(true);
        hub
    }

    #[test]
    fn a_zero_or_unreadable_bound_is_the_default_never_off() {
        assert_eq!(
            InboxWaitConfig::from_values(None, None, None),
            InboxWaitConfig::default()
        );
        for raw in ["0", "", " ", "-3", "many", "1.5"] {
            let config = InboxWaitConfig::from_values(None, Some(raw), Some(raw));
            assert_eq!(config.per_workspace, PER_WORKSPACE_DEFAULT, "{raw:?}");
            assert_eq!(config.total, TOTAL_DEFAULT, "{raw:?}");
            assert!(config.enabled);
        }
        let config = InboxWaitConfig::from_values(Some("true"), Some(" 3 "), Some("7"));
        assert_eq!((config.per_workspace, config.total), (3, 7));
        // Only an exact `false` turns it off.
        assert!(!InboxWaitConfig::from_values(Some("false"), None, None).enabled);
        for on in ["", "0", "no", "False", "off"] {
            assert!(
                InboxWaitConfig::from_values(Some(on), None, None).enabled,
                "{on:?}"
            );
        }
    }

    #[test]
    fn one_place_per_connection_and_it_comes_back_on_drop() {
        let hub = hub(20, 200);
        let (workspace, connection) = (Uuid::new_v4(), Uuid::new_v4());
        let first = hub.try_enter(workspace, connection).expect("first place");
        assert!(
            hub.try_enter(workspace, connection).is_none(),
            "second concurrent wait refused"
        );
        // Another connection of the same workspace is a separate place.
        let other = hub
            .try_enter(workspace, Uuid::new_v4())
            .expect("other connection");
        assert_eq!(hub.waiting(), 2);
        drop(first);
        assert_eq!(hub.waiting(), 1);
        assert!(
            hub.try_enter(workspace, connection).is_some(),
            "the place is free again"
        );
        drop(other);
    }

    #[test]
    fn workspace_and_process_bounds_refuse_the_next_wait() {
        let hub = hub(2, 3);
        let workspace = Uuid::new_v4();
        let a = hub.try_enter(workspace, Uuid::new_v4()).expect("1");
        let b = hub.try_enter(workspace, Uuid::new_v4()).expect("2");
        assert!(
            hub.try_enter(workspace, Uuid::new_v4()).is_none(),
            "workspace bound"
        );
        let c = hub
            .try_enter(Uuid::new_v4(), Uuid::new_v4())
            .expect("other workspace");
        assert!(
            hub.try_enter(Uuid::new_v4(), Uuid::new_v4()).is_none(),
            "process bound"
        );
        drop((a, b, c));
        assert_eq!(hub.waiting(), 0);
    }

    #[test]
    fn nobody_parks_when_off_not_listening_or_going_down() {
        let off = Arc::new(InboxWaitHub::new(InboxWaitConfig {
            enabled: false,
            ..InboxWaitConfig::default()
        }));
        off.set_listening(true);
        assert!(off.try_enter(Uuid::new_v4(), Uuid::new_v4()).is_none());

        let deaf = Arc::new(InboxWaitHub::new(InboxWaitConfig::default()));
        assert!(deaf.try_enter(Uuid::new_v4(), Uuid::new_v4()).is_none());

        let going = hub(20, 200);
        going.begin_shutdown();
        assert!(going.try_enter(Uuid::new_v4(), Uuid::new_v4()).is_none());
    }

    #[tokio::test]
    async fn an_announcement_wakes_only_its_own_connection() {
        let hub = hub(20, 200);
        let (workspace, connection) = (Uuid::new_v4(), Uuid::new_v4());
        let slot = hub.try_enter(workspace, connection).expect("place");
        // Another connection, another workspace, the same connection id under another workspace.
        assert!(!hub.announce(workspace, Uuid::new_v4()));
        assert!(!hub.announce(Uuid::new_v4(), Uuid::new_v4()));
        assert!(!hub.announce(Uuid::new_v4(), connection));
        assert_eq!(hub.wake_count(), 0);
        let deadline = Instant::now() + Duration::from_millis(200);
        assert_eq!(slot.wait(deadline).await, WaitEnd::TimedOut);

        // Its own announcement — even one sent before the wait began — wakes it.
        assert!(hub.announce(workspace, connection));
        assert_eq!(hub.wake_count(), 1);
        let deadline = Instant::now() + Duration::from_secs(5);
        assert_eq!(slot.wait(deadline).await, WaitEnd::Woken);
    }

    #[tokio::test]
    async fn a_read_entering_as_the_listener_drops_answers_at_once() {
        // Either the read enters first and the drop wakes it (permit stored: its wait returns
        // at once), or it enters after and is refused. Never parked on a dead listener.
        for _ in 0..2000 {
            let hub = hub(20, 200);
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let enterer = {
                let (hub, barrier) = (Arc::clone(&hub), Arc::clone(&barrier));
                std::thread::spawn(move || {
                    barrier.wait();
                    hub.try_enter(Uuid::new_v4(), Uuid::new_v4())
                })
            };
            barrier.wait();
            hub.listener_lost();
            let slot = enterer.join().expect("enterer");
            if let Some(slot) = slot {
                let deadline = Instant::now() + Duration::from_secs(30);
                let end = tokio::time::timeout(Duration::from_secs(1), slot.wait(deadline))
                    .await
                    .expect("parked on a dead listener");
                assert_eq!(end, WaitEnd::Woken);
            }
            assert!(hub.try_enter(Uuid::new_v4(), Uuid::new_v4()).is_none());
        }
    }

    #[tokio::test]
    async fn shutdown_ends_a_parked_read_at_once() {
        let hub = hub(20, 200);
        let slot = hub
            .try_enter(Uuid::new_v4(), Uuid::new_v4())
            .expect("place");
        let waiter = tokio::spawn(async move {
            let started = Instant::now();
            let end = slot.wait(started + Duration::from_secs(25)).await;
            (end, started.elapsed())
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        hub.begin_shutdown();
        let (end, elapsed) = waiter.await.expect("waiter");
        assert_eq!(end, WaitEnd::ShuttingDown);
        assert!(elapsed < Duration::from_secs(2), "{elapsed:?}");
    }
}
