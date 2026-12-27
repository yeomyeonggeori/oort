//! A Postgres that stands still for a moment (ADR-0245 CQ1-7, #8097): a wire between the worker and the real one, on a
//! loopback port, that holds back whatever is said on it for as long as a test wants. No connection breaks and nothing is
//! lost. It is what a worker sees of a database that fails over, or of a machine that is out of breath.
//!
//! A test begins the pause itself ([`StillDb::stand_still`]), or names the place in a turn where it begins
//! ([`StillDb::stand_still_after`]).

// a test file takes the parts of this module it needs; the others are another file's
#![allow(dead_code)]

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use momo_test_support::{database_url, momo_worker_password};
use sqlx::postgres::PgConnectOptions;
use sqlx::ConnectOptions;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;

/// The end of an answer after which the connection is in no transaction.
const READY_AND_IDLE: &[u8] = b"Z\0\0\0\x05I";

pub struct StillDb {
    real: PgConnectOptions,
    addr: SocketAddr,
    wire: Arc<Wire>,
    task: JoinHandle<()>,
}

struct Wire {
    still: watch::Sender<bool>,
    /// The words of a statement; when the transaction it stands in is over, the pause begins, and lasts so long.
    after: Mutex<Option<(&'static str, Duration)>>,
}

impl Drop for StillDb {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl StillDb {
    /// In front of `DATABASE_URL`.
    pub async fn start() -> StillDb {
        let real: PgConnectOptions = database_url().parse().expect("DATABASE_URL");
        let there = (real.get_host().to_string(), real.get_port());
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
        let addr = listener.local_addr().expect("local addr");
        let wire = Arc::new(Wire {
            still: watch::Sender::new(false),
            after: Mutex::new(None),
        });
        let task = {
            let wire = Arc::clone(&wire);
            tokio::spawn(async move {
                while let Ok((near, _)) = listener.accept().await {
                    let far = TcpStream::connect(&there).await.expect("Postgres");
                    tokio::spawn(Arc::clone(&wire).carry(near, far));
                }
            })
        };
        StillDb {
            real,
            addr,
            wire,
            task,
        }
    }

    /// The worker's connection string, over this wire.
    pub fn url(&self) -> String {
        self.real
            .clone()
            .host(&self.addr.ip().to_string())
            .port(self.addr.port())
            .username("momo_worker")
            .password(&momo_worker_password())
            .to_url_lossy()
            .to_string()
    }

    /// From here on nothing gets through, until [`go_on`](Self::go_on).
    pub fn stand_still(&self) {
        self.wire.still.send_replace(true);
    }

    pub fn go_on(&self) {
        self.wire.still.send_replace(false);
    }

    /// Stand still for `long` as soon as the transaction in which `words` are said is over, once. The driver sends the
    /// words of a statement the first time a connection needs it, so this is for a worker that has not said them yet.
    pub fn stand_still_after(&self, words: &'static str, long: Duration) {
        *self.wire.after.lock().unwrap() = Some((words, long));
    }

    /// Has the moment of [`stand_still_after`](Self::stand_still_after) come?
    pub fn has_stood_still(&self) -> bool {
        self.wire.after.lock().unwrap().is_none()
    }
}

impl Wire {
    /// One connection.
    async fn carry(self: Arc<Self>, near: TcpStream, far: TcpStream) {
        let _ = (near.set_nodelay(true), far.set_nodelay(true));
        let (mut near_in, mut near_out) = near.into_split();
        let (mut far_in, mut far_out) = far.into_split();
        let said = AtomicBool::new(false);
        let up = async {
            let (mut still, mut heard) = (self.still.subscribe(), vec![0u8; 64 * 1024]);
            while let Ok(read @ 1..) = near_in.read(&mut heard).await {
                let _ = still.wait_for(|still| !*still).await;
                if self.waits_for(&heard[..read]) {
                    said.store(true, Ordering::SeqCst);
                }
                if far_out.write_all(&heard[..read]).await.is_err() {
                    return;
                }
            }
        };
        let down = async {
            let (mut still, mut heard) = (self.still.subscribe(), vec![0u8; 64 * 1024]);
            while let Ok(read @ 1..) = far_in.read(&mut heard).await {
                let _ = still.wait_for(|still| !*still).await;
                if heard[..read].ends_with(READY_AND_IDLE) && said.swap(false, Ordering::SeqCst) {
                    // before the worker hears this answer: whatever it says next is held back
                    self.begin();
                }
                if near_out.write_all(&heard[..read]).await.is_err() {
                    return;
                }
            }
        };
        tokio::select! {
            () = up => {}
            () = down => {}
        }
    }

    fn waits_for(&self, said: &[u8]) -> bool {
        self.after.lock().unwrap().is_some_and(|(words, _)| {
            said.windows(words.len())
                .any(|part| part == words.as_bytes())
        })
    }

    fn begin(self: &Arc<Self>) {
        let Some((_, long)) = self.after.lock().unwrap().take() else {
            return;
        };
        self.still.send_replace(true);
        let wire = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(long).await;
            wire.still.send_replace(false);
        });
    }
}
