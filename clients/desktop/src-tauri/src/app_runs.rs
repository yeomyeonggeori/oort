//! How often this Mac app is used and how often it goes down (#8174, ADR-0238 D2): counts of a day and nothing else.
//!
//! ```text
//! one use     from coming to the front (for two seconds or more) until the app has been away from it for over 30 minutes
//! its mark    in the file from launch to a proper end. Still there at the next launch: the last use never ended
//! its cause   `crashed` when the panic hook left its file as well, `ended_unknown` when not, `screen_lost` when only
//!             the page died. A use has one cause, the first of the three
//! ```
//!
//! One file holds the mark, the finished uses by day and the batches being sent. Every change replaces it once, so a
//! process that dies between two steps can neither count a use twice nor lose one. The rules of the day lines are the
//! core's (`packages/momo-core/src/features/appRuns/model.ts`) and the phone's: a use has to be counted before any page
//! exists, so they are repeated here and measured with the same table of cases.
//!
//! "Which server" is a random key the page made up. No address, name, id or time of day is ever written.
//!
//! ```text
//! <app data>/app-runs/  ledger.json   gone while counting is off (`ledger.tmp` while it is being written, gone as well)
//!                       panicked      empty: something panicked while a use was going on
//!                       off           empty: the person turned counting off
//!                       lock          empty: held by the one process that counts
//! ```

use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State, Window, WindowEvent};
use uuid::Uuid;

/// A shorter stay in front is not a use, unless the app died in it.
const SHORTEST_USE: Duration = Duration::from_secs(2);
/// Longer than this away from the front ends the use.
const AWAY: Duration = Duration::from_secs(30 * 60);
const KEEP_DAYS: i64 = 14;
const DAY_MS: i64 = 86_400_000;

// ---- time ---------------------------------------------------------------------------------------------------------

/// The two clocks a use is measured with.
#[derive(Clone, Copy, Debug)]
struct Moment {
    /// Epoch milliseconds, for the day. The person can change this clock.
    wall: i64,
    /// Nobody can change this one, and it goes on while the Mac sleeps.
    ran: Duration,
}

impl Moment {
    fn now() -> Self {
        let wall = SystemTime::now().duration_since(UNIX_EPOCH);
        Moment {
            wall: wall.map_or(0, |since| since.as_millis() as i64),
            ran: ran(),
        }
    }

    fn day(self) -> i64 {
        self.wall.div_euclid(DAY_MS)
    }

    fn since(self, earlier: Moment) -> Duration {
        self.ran.saturating_sub(earlier.ran)
    }
}

/// Not `Instant`: on a Mac it stands still during sleep. A lid closed over the weekend would then be no time away at all,
/// and the wall clock would look as if someone had moved it by two days. The device key's window reads it as well
/// (`device_key::enclave`).
#[cfg(target_os = "macos")]
pub(crate) fn ran() -> Duration {
    let mut at = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: `at` is a timespec of ours for the call to fill, and every macOS has this clock.
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC_RAW, &mut at) };
    Duration::new(at.tv_sec as u64, at.tv_nsec as u32)
}

/// Only a Mac counts (`start`).
#[cfg(not(target_os = "macos"))]
fn ran() -> Duration {
    Duration::ZERO
}

/// `YYYY-MM-DD` of a day numbered from 1970-01-01 (Howard Hinnant's `civil_from_days`).
fn day_text(number: i64) -> String {
    let shifted = number + 719_468;
    let era = shifted.div_euclid(146_097);
    let of_era = shifted.rem_euclid(146_097);
    let year = (of_era - of_era / 1_460 + of_era / 36_524 - of_era / 146_096) / 365;
    let of_year = of_era - (365 * year + year / 4 - year / 100);
    let month = (5 * of_year + 2) / 153;
    let day = of_year - (153 * month + 2) / 5 + 1;
    let month = if month < 10 { month + 3 } else { month - 9 };
    let year = year + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

/// The day a finished use belongs to: the one it began on. None when the clock went back or jumped more than a day ahead
/// meanwhile, because then the day it began on cannot be trusted.
fn run_day(began: Moment, ended: Moment) -> Option<String> {
    let by_clock = ended.wall - began.wall;
    let ran = ended.since(began).as_millis() as i64;
    (by_clock >= 0 && by_clock - ran <= DAY_MS).then(|| day_text(began.day()))
}

/// Does a mark found at launch count? One from a later day than today means the clock went back.
fn leftover_counts(day: &str, today: i64) -> bool {
    is_between(day, today - KEEP_DAYS, today)
}

/// The server refuses a day more than 14 days back. A line of a day still to come stays as long: it is the clock that is
/// wrong, then or now, and the core leaves such a line out of every batch until its day is here.
fn is_kept(day: &str, today: i64) -> bool {
    is_between(day, today - KEEP_DAYS, today + KEEP_DAYS)
}

/// In a batch that is already made such a line cannot stay: the server would refuse the lines beside it too.
fn is_kept_in_batch(day: &str, today: i64) -> bool {
    is_between(day, today - KEEP_DAYS, today + 1)
}

/// Days written this way sort the way they follow each other.
fn is_between(day: &str, first: i64, last: i64) -> bool {
    (day_text(first).as_str()..=day_text(last).as_str()).contains(&day)
}

/// The server takes digits and dots only, and one line it refuses costs the whole batch.
fn is_countable(version: &str) -> bool {
    (1..=32).contains(&version.len())
        && version
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'.')
}

// ---- what is written ------------------------------------------------------------------------------------------------

/// The use in progress: its day, its version and its server, and nothing else.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Mark {
    day: String,
    app_version: String,
    build: String,
    /// None: nobody has signed in yet.
    server: Option<Uuid>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    day: String,
    app_version: String,
    build: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    server: Option<Uuid>,
    sessions: u32,
    crashed: u32,
    ended_unknown: u32,
    screen_lost: u32,
}

impl Line {
    fn is_same(&self, other: &Line) -> bool {
        self.day == other.day
            && self.app_version == other.app_version
            && self.build == other.build
            && self.server == other.server
    }

    fn down(&self) -> u32 {
        self.crashed + self.ended_unknown + self.screen_lost
    }

    /// None when there is not that much to take, or when what stays would hold more ends than uses.
    fn less(&self, part: &Line) -> Option<Line> {
        let left = Line {
            sessions: self.sessions.checked_sub(part.sessions)?,
            crashed: self.crashed.checked_sub(part.crashed)?,
            ended_unknown: self.ended_unknown.checked_sub(part.ended_unknown)?,
            screen_lost: self.screen_lost.checked_sub(part.screen_lost)?,
            ..self.clone()
        };
        (left.down() <= left.sessions).then_some(left)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    server: Option<Uuid>,
    batch: Uuid,
    lines: Vec<Line>,
    /// Epoch milliseconds the server asked us to wait for.
    not_before: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Book {
    /// The server that is open now. Kept, because the next launch puts down its mark before any page can say.
    server: Option<Uuid>,
    open: Option<Mark>,
    lines: Vec<Line>,
    pending: Vec<Pending>,
}

/// How a use ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum End {
    Proper,
    Crashed,
    Unknown,
    ScreenLost,
}

impl Book {
    /// A use that went down is a use as well.
    fn add(&mut self, mark: Mark, end: End) {
        self.merge(Line {
            day: mark.day,
            app_version: mark.app_version,
            build: mark.build,
            server: mark.server,
            sessions: 1,
            crashed: u32::from(end == End::Crashed),
            ended_unknown: u32::from(end == End::Unknown),
            screen_lost: u32::from(end == End::ScreenLost),
        });
    }

    fn merge(&mut self, line: Line) {
        match self.lines.iter_mut().find(|known| known.is_same(&line)) {
            Some(known) => {
                known.sessions += line.sessions;
                known.crashed += line.crashed;
                known.ended_unknown += line.ended_unknown;
                known.screen_lost += line.screen_lost;
            }
            None => self.lines.push(line),
        }
    }

    /// The use in progress is over. A stay that was not a use leaves nothing behind.
    fn close(&mut self, run: Option<Run>, now: Moment) {
        let (Some(mark), Some(run)) = (self.open.take(), run) else {
            return;
        };
        let end = match run {
            Run { lost: true, .. } => End::ScreenLost,
            Run { real: true, .. } => End::Proper,
            _ => return,
        };
        if let Some(day) = run_day(run.began, run.left.unwrap_or(now)) {
            self.add(Mark { day, ..mark }, end);
        }
    }

    fn drop_unsent(&mut self, server: Uuid) {
        self.lines.retain(|line| line.server != Some(server));
        self.pending.retain(|batch| batch.server != Some(server));
    }

    fn prune(&mut self, today: i64) {
        self.lines.retain(|line| is_kept(&line.day, today));
        for batch in &mut self.pending {
            batch
                .lines
                .retain(|line| is_kept_in_batch(&line.day, today));
        }
        self.pending.retain(|batch| !batch.lines.is_empty());
    }
}

// ---- the ledger -------------------------------------------------------------------------------------------------------

/// What only this process knows about the use whose mark is in the file.
#[derive(Clone, Copy, Debug)]
struct Run {
    began: Moment,
    /// In front since then.
    front: Option<Moment>,
    /// Away since then.
    left: Option<Moment>,
    /// It has been in front for two seconds: a use.
    real: bool,
    /// Its page died in it.
    lost: bool,
}

impl Run {
    fn new(now: Moment, in_front: bool) -> Self {
        Run {
            began: now,
            front: in_front.then_some(now),
            left: None,
            real: false,
            lost: false,
        }
    }

    /// Is coming to the front now still the same use?
    fn goes_on(&self, now: Moment) -> bool {
        self.front.is_some() || self.left.is_some_and(|left| now.since(left) <= AWAY)
    }

    fn leave(&mut self, now: Moment) {
        if let Some(front) = self.front.take() {
            self.real |= now.since(front) >= SHORTEST_USE;
            self.left = Some(now);
        }
    }
}

struct Ledger {
    folder: PathBuf,
    app_version: String,
    build: String,
    /// Held while this process is the one that counts. A second copy of the app gets none, and touches nothing.
    lock: Option<File>,
    /// The file as it is, once it was read. None: off, another copy counts, or it cannot be read now.
    book: Option<Book>,
    run: Option<Run>,
    in_front: bool,
    /// `book` is there. The panic hook asks this, because it must never wait for a lock.
    counting: Arc<AtomicBool>,
    /// The app is ending. The process that takes over may already be running.
    done: bool,
}

impl Ledger {
    fn new(folder: PathBuf, app_version: String, build: String) -> Self {
        Ledger {
            folder,
            app_version,
            build,
            lock: None,
            book: None,
            run: None,
            in_front: false,
            counting: Arc::default(),
            done: false,
        }
    }

    // ---- the use in progress ----

    fn front(&mut self, now: Moment) {
        self.in_front = true;
        if !self.ready(now) {
            return;
        }
        match &mut self.run {
            Some(run) if run.goes_on(now) => {
                run.front.get_or_insert(now);
                run.left = None;
            }
            _ => self.begin(now),
        }
    }

    /// Leaving the front does not end the use: the app may be back in a minute, and one that dies in the back died in its
    /// last use. The use is closed when the next one begins, or with the app.
    fn back(&mut self, now: Moment) {
        self.in_front = false;
        if let Some(run) = &mut self.run {
            run.leave(now);
        }
    }

    fn page_lost(&mut self) {
        if let Some(run) = &mut self.run {
            run.lost = true;
        }
    }

    /// The last use is closed and the new mark put down in one write.
    fn begin(&mut self, now: Moment) {
        let (last, fresh) = (self.run, self.mark(now));
        let written = self.change(now, |book| {
            book.close(last, now);
            book.open = Some(Mark {
                server: book.server,
                ..fresh
            });
        });
        if written {
            self.run = Some(Run::new(now, self.in_front));
        }
    }

    /// A proper end: quitting, restarting into an update, logging out of the Mac. The lock goes with it, because a restart
    /// starts the new process before this one is gone.
    fn finish(&mut self, now: Moment) {
        if self.ready(now) {
            self.back(now);
            let last = self.run;
            if self.change(now, |book| book.close(last, now)) {
                let _ = fs::remove_file(self.panicked());
            }
        }
        self.done = true;
        self.counting.store(false, Ordering::SeqCst);
        if let Some(lock) = self.lock.take() {
            let _ = lock.unlock();
        }
    }

    // ---- which server ----

    /// None: the sign-in screen. What was counted before anyone signed in goes to the first server that opens, the use in
    /// progress included. One that began on another server stays with that one.
    fn open_server(&mut self, server: Option<Uuid>, now: Moment) {
        if !self.ready(now) {
            return;
        }
        self.change(now, |book| {
            book.server = server;
            let Some(server) = server else { return };
            if let Some(open) = &mut book.open {
                open.server.get_or_insert(server);
            }
            for mut line in std::mem::take(&mut book.lines) {
                line.server.get_or_insert(server);
                book.merge(line);
            }
        });
    }

    /// The person signed out: everything of this server goes, the use in progress included. The app is still on, so a new
    /// mark is put down at once. False when that could not be written (another copy counts, or the folder cannot be
    /// written): all of it is then still in the file, and the page has to ask again.
    fn forget_server(&mut self, server: Uuid, now: Moment) -> bool {
        if !self.ready(now) {
            // Off: the file is gone, and this server's share with it.
            return !self.is_on();
        }
        let fresh = self.mark(now);
        let ours = |mark: &Mark| mark.server == Some(server);
        let was_ours = self
            .book
            .as_ref()
            .is_some_and(|book| book.open.as_ref().is_some_and(ours));
        let written = self.change(now, |book| {
            book.drop_unsent(server);
            if book.server == Some(server) {
                book.server = None;
            }
            if was_ours {
                book.open = Some(Mark {
                    server: book.server,
                    ..fresh
                });
            }
        });
        if written && was_ours {
            self.run = Some(Run::new(now, self.in_front));
        }
        written
    }

    /// The server does not take these.
    fn drop_unsent(&mut self, server: Uuid, now: Moment) {
        if self.ready(now) {
            self.change(now, |book| book.drop_unsent(server));
        }
    }

    // ---- sending ----

    /// What this server has not been told yet. None: counting is off, or another copy of the app counts.
    fn unsent(&mut self, server: Uuid, now: Moment) -> Option<Unsent> {
        if !self.ready(now) {
            return None;
        }
        let book = self.book.as_ref()?;
        let bare = |line: &Line| Line {
            server: None,
            ..line.clone()
        };
        let ours = |of: Option<Uuid>| of == Some(server);
        Some(Unsent {
            lines: book
                .lines
                .iter()
                .filter(|line| ours(line.server))
                .map(bare)
                .collect(),
            pending: book
                .pending
                .iter()
                .find(|batch| ours(batch.server))
                .map(|batch| Pending {
                    server: None,
                    lines: batch.lines.iter().map(bare).collect(),
                    ..batch.clone()
                }),
        })
    }

    /// Move `lines` from the day lines into a batch, in one write. False, and nothing changed, when the ledger does not hold
    /// that much, when this server already has a batch on its way, or when the write failed: then nothing may be sent.
    fn seal(&mut self, server: Uuid, batch: Uuid, lines: Vec<Line>, now: Moment) -> bool {
        if !self.ready(now) || lines.is_empty() {
            return false;
        }
        let Some(mut next) = self.book.clone() else {
            return false;
        };
        let lines: Vec<Line> = lines
            .into_iter()
            .map(|line| Line {
                server: Some(server),
                ..line
            })
            .collect();
        for part in &lines {
            let Some(known) = next.lines.iter_mut().find(|known| known.is_same(part)) else {
                return false;
            };
            match known.less(part) {
                Some(left) if part.sessions > 0 => *known = left,
                _ => return false,
            }
        }
        if next
            .pending
            .iter()
            .any(|batch| batch.server == Some(server))
        {
            return false;
        }
        next.lines.retain(|line| line.sessions > 0);
        next.pending.push(Pending {
            server: Some(server),
            batch,
            lines,
            not_before: None,
        });
        self.save(next)
    }

    /// What stays of a batch, and when it may go again. The page can only take lines out. A batch that is gone stays gone:
    /// a late answer brings nothing back.
    fn keep_pending(
        &mut self,
        batch: Uuid,
        lines: Vec<Line>,
        not_before: Option<f64>,
        now: Moment,
    ) {
        if !self.ready(now) {
            return;
        }
        self.change(now, |book| {
            if let Some(kept) = book.pending.iter_mut().find(|known| known.batch == batch) {
                let server = kept.server;
                kept.lines.retain(|known| {
                    lines.iter().any(|line| {
                        *known
                            == Line {
                                server,
                                ..line.clone()
                            }
                    })
                });
                kept.not_before = not_before;
            }
            book.pending.retain(|batch| !batch.lines.is_empty());
        });
    }

    // ---- on and off ----

    fn is_on(&self) -> bool {
        !self.folder.join("off").exists()
    }

    /// Off: stop counting and remove what was not sent. On: count from now.
    fn set_on(&mut self, on: bool, now: Moment) -> io::Result<()> {
        let off = self.folder.join("off");
        if on {
            match fs::remove_file(off) {
                Err(error) if error.kind() != ErrorKind::NotFound => return Err(error),
                _ => {}
            }
        } else {
            make_folder(&self.folder)?;
            File::create(off)?;
        }
        self.ready(now);
        Ok(())
    }

    // ---- the files ----

    fn file(&self) -> PathBuf {
        self.folder.join("ledger.json")
    }

    /// The next `ledger.json` while it is being written. A process killed in the middle leaves it behind.
    fn unfinished(&self) -> PathBuf {
        self.folder.join("ledger.tmp")
    }

    fn panicked(&self) -> PathBuf {
        self.folder.join("panicked")
    }

    fn mark(&self, now: Moment) -> Mark {
        Mark {
            day: day_text(now.day()),
            app_version: self.app_version.clone(),
            build: self.build.clone(),
            server: None,
        }
    }

    /// Can this process count now? The first time it can, the mark a dead process left behind becomes one use that never
    /// ended, on the day and in the version written on it, and this process puts down its own: all in one write.
    fn ready(&mut self, now: Moment) -> bool {
        if self.done {
            return false;
        }
        if !self.is_on() {
            self.run = None;
            self.book = None;
            self.counting.store(false, Ordering::SeqCst);
            for file in [self.file(), self.unfinished(), self.panicked()] {
                let _ = fs::remove_file(file);
            }
            return false;
        }
        if self.book.is_some() {
            return true;
        }
        if self.lock.is_none() {
            self.lock = lock(&self.folder);
        }
        if self.lock.is_none() {
            return false;
        }
        let Some(mut next) = read(&self.file()) else {
            return false;
        };
        if let Some(mark) = next.open.take() {
            if leftover_counts(&mark.day, now.day()) {
                let end = if self.panicked().exists() {
                    End::Crashed
                } else {
                    End::Unknown
                };
                next.add(mark, end);
            }
        }
        next.prune(now.day());
        next.open = Some(Mark {
            server: next.server,
            ..self.mark(now)
        });
        if !self.save(next) {
            return false;
        }
        let _ = fs::remove_file(self.panicked());
        self.run = Some(Run::new(now, self.in_front));
        self.counting.store(true, Ordering::SeqCst);
        true
    }

    /// False: nothing changed, neither here nor in the file.
    fn change(&mut self, now: Moment, edit: impl FnOnce(&mut Book)) -> bool {
        let Some(mut next) = self.book.clone() else {
            return false;
        };
        edit(&mut next);
        next.prune(now.day());
        self.save(next)
    }

    fn save(&mut self, next: Book) -> bool {
        if self.book.as_ref() == Some(&next) {
            return true;
        }
        let written = replace(&self.file(), &self.unfinished(), &next).is_ok();
        if written {
            self.book = Some(next);
        }
        written
    }
}

/// One process counts. Another copy of the app (a second install, a restart that overlaps) does not get this, and tries
/// again the next time it comes to the front.
fn lock(folder: &Path) -> Option<File> {
    make_folder(folder).ok()?;
    let file = File::create(folder.join("lock")).ok()?;
    file.try_lock().ok()?;
    Some(file)
}

/// Not being able to read is not an empty ledger: None, and nothing is written over it. One that reads but makes no sense
/// cannot be repaired, and the next write replaces it.
fn read(file: &Path) -> Option<Book> {
    match fs::read(file) {
        Ok(text) => Some(serde_json::from_slice(&text).unwrap_or_default()),
        Err(error) if error.kind() == ErrorKind::NotFound => Some(Book::default()),
        Err(_) => None,
    }
}

fn make_folder(folder: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder)
}

fn replace(file: &Path, fresh: &Path, book: &Book) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let text = serde_json::to_vec(book)?;
    options.open(fresh)?.write_all(&text)?;
    fs::rename(fresh, file)
}

/// Leaves the fact that something panicked: not what, not where. The hook also hears a panic the app lives through, so this
/// file alone says nothing. It names the cause of a use that never ended, and a proper end takes it away.
fn mark_panics(ledger: &Ledger) {
    let (file, counting) = (ledger.panicked(), ledger.counting.clone());
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic| {
        if counting.load(Ordering::SeqCst) {
            let _ = File::create(&file);
        }
        before(panic);
    }));
}

// ---- a page that keeps dying ------------------------------------------------------------------------------------------

const RELOADS: usize = 3;
const RELOADS_WITHIN: Duration = Duration::from_secs(60);

/// A page that dies as soon as it is loaded is not loaded again without end: three times a minute, and then it stays as it
/// is until the person comes back to the window.
#[derive(Default)]
struct Reloads {
    recent: Vec<Duration>,
    stopped: bool,
}

impl Reloads {
    /// The page died. Load it again?
    fn again(&mut self, now: Duration) -> bool {
        self.recent
            .retain(|at| now.saturating_sub(*at) < RELOADS_WITHIN);
        self.stopped = self.recent.len() >= RELOADS;
        if !self.stopped {
            self.recent.push(now);
        }
        !self.stopped
    }

    /// The window came to the front. Was its page left dead?
    fn was_stopped(&mut self) -> bool {
        std::mem::take(&mut self.stopped)
    }
}

// ---- the app -----------------------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct AppRuns {
    /// None: this build does not count.
    ledger: Mutex<Option<Ledger>>,
    reloads: Mutex<Reloads>,
}

impl AppRuns {
    fn ledger(&self) -> MutexGuard<'_, Option<Ledger>> {
        self.ledger.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn reloads(&self) -> MutexGuard<'_, Reloads> {
        self.reloads.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A development build is not counted. A test build (`--features e2e`, which no release build can carry) is, when told to.
fn is_counted_build() -> bool {
    !cfg!(debug_assertions)
        || (cfg!(feature = "e2e") && std::env::var_os("OORT_E2E_APP_RUNS").is_some())
}

/// Before any window is made (`lib.rs`): an app that dies while its window or its page is loading is counted too.
pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let version = app.package_info().version.to_string();
    let build = app.config().bundle.macos.bundle_version.clone();
    let build = build.unwrap_or_else(|| version.clone());
    let counts = cfg!(target_os = "macos")
        && is_counted_build()
        && is_countable(&version)
        && is_countable(&build);
    let Ok(data) = app.path().app_data_dir() else {
        return;
    };
    if counts {
        let ledger = Ledger::new(data.join("app-runs"), version, build);
        mark_panics(&ledger);
        count(app, ledger);
    }
}

/// The first mark goes down now, and from here on the app's events reach this ledger.
fn count<R: Runtime>(app: &AppHandle<R>, mut ledger: Ledger) {
    ledger.ready(Moment::now());
    *app.state::<AppRuns>().ledger() = Some(ledger);
}

/// The app's last event (`lib.rs`). Quitting, the restart into an update and logging out of the Mac all come through here.
pub fn finish<R: Runtime>(app: &AppHandle<R>) {
    if let Some(ledger) = app.state::<AppRuns>().ledger().as_mut() {
        ledger.finish(Moment::now());
    }
}

/// A listener beside `main_window`'s: that one decides what a close means, this one hears the main window come to the
/// front and leave it.
pub fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    let WindowEvent::Focused(in_front) = event else {
        return;
    };
    if window.label() != "main" {
        return;
    }
    let state = window.state::<AppRuns>();
    if let Some(ledger) = state.ledger().as_mut() {
        if *in_front {
            ledger.front(Moment::now());
        } else {
            ledger.back(Moment::now());
        }
    }
    if *in_front && state.reloads().was_stopped() {
        if let Some(page) = window.app_handle().get_webview_window("main") {
            let _ = page.reload();
        }
    }
}

/// The web process of a page ended while the app goes on. Tauri's own answer, to load the page again, is gone once this
/// hook is set, so every page is loaded again here; the main window's is also counted, and stopped when it keeps dying.
#[cfg(target_os = "macos")]
pub fn on_page_lost<R: Runtime>(webview: &tauri::Webview<R>) {
    if webview.label() == "main" {
        let state = webview.state::<AppRuns>();
        if let Some(ledger) = state.ledger().as_mut() {
            ledger.page_lost();
        }
        if !state.reloads().again(ran()) {
            return;
        }
    }
    let _ = webview.reload();
}

// ---- what the page can ask -----------------------------------------------------------------------------------------------
//
// Counts and the switch, nothing else. Sync commands: they run on the main thread in the order the page sent them, the same
// thread the window's events and the app's end arrive on.

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Switch {
    /// This build counts. False for a development build and off a Mac: the page then shows neither the card nor the row.
    counts: bool,
    on: bool,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Unsent {
    lines: Vec<Line>,
    pending: Option<Pending>,
}

#[tauri::command]
pub fn app_runs_switch(state: State<'_, AppRuns>) -> Switch {
    let ledger = state.ledger();
    Switch {
        counts: ledger.is_some(),
        on: ledger.as_ref().is_some_and(Ledger::is_on),
    }
}

#[tauri::command]
pub fn app_runs_set_on(state: State<'_, AppRuns>, on: bool) -> Result<(), String> {
    match state.ledger().as_mut() {
        Some(ledger) => ledger.set_on(on, Moment::now()),
        None => Ok(()),
    }
    .map_err(|_| "app-runs-write-failed".into())
}

/// `null`: the sign-in screen.
#[tauri::command]
pub fn app_runs_open_server(state: State<'_, AppRuns>, server: Option<Uuid>) {
    if let Some(ledger) = state.ledger().as_mut() {
        ledger.open_server(server, Moment::now());
    }
}

/// False: not written, so the server's share is still in the file.
#[tauri::command]
pub fn app_runs_forget_server(state: State<'_, AppRuns>, server: Uuid) -> bool {
    match state.ledger().as_mut() {
        Some(ledger) => ledger.forget_server(server, Moment::now()),
        None => true,
    }
}

#[tauri::command]
pub fn app_runs_drop_unsent(state: State<'_, AppRuns>, server: Uuid) {
    if let Some(ledger) = state.ledger().as_mut() {
        ledger.drop_unsent(server, Moment::now());
    }
}

#[tauri::command]
pub fn app_runs_unsent(state: State<'_, AppRuns>, server: Uuid) -> Option<Unsent> {
    state.ledger().as_mut()?.unsent(server, Moment::now())
}

#[tauri::command]
pub fn app_runs_seal(
    state: State<'_, AppRuns>,
    server: Uuid,
    batch: Uuid,
    lines: Vec<Line>,
) -> bool {
    match state.ledger().as_mut() {
        Some(ledger) => ledger.seal(server, batch, lines, Moment::now()),
        None => false,
    }
}

#[tauri::command]
pub fn app_runs_keep_pending(
    state: State<'_, AppRuns>,
    batch: Uuid,
    lines: Vec<Line>,
    not_before: Option<f64>,
) {
    if let Some(ledger) = state.ledger().as_mut() {
        ledger.keep_pending(batch, lines, not_before, Moment::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

    const A: Uuid = Uuid::from_u128(0xa);
    const B: Uuid = Uuid::from_u128(0xb);
    const BATCH: Uuid = Uuid::from_u128(0xc);
    const MINUTE: u64 = 60;
    const HOUR: u64 = 60 * MINUTE;
    const DAY: u64 = 24 * HOUR;

    /// The table the core and the phone are measured with. A copy: the pull request check runs this crate only for changes
    /// it knows about, and the core's folder is not one of them. `clients/web` measures that the copy is the same.
    fn cases() -> Value {
        serde_json::from_str(include_str!("../tests/fixtures/app_run_cases.json")).unwrap()
    }

    /// The number of a day written as text.
    fn number(day: &str) -> i64 {
        (0..40_000)
            .find(|number| day_text(*number) == day)
            .unwrap_or_else(|| panic!("{day} is not a day"))
    }

    /// `2026-12-24T10:00:00Z`, on a Mac that has been running for a while.
    fn at(text: &str) -> Moment {
        let (day, time) = text.trim_end_matches('Z').split_once('T').unwrap();
        let seconds = time.split(':').fold(0, |sum, part| {
            sum * 60 + part.parse::<i64>().expect("a time")
        });
        Moment {
            wall: number(day) * DAY_MS + seconds * 1000,
            ran: Duration::from_secs(1_000),
        }
    }

    impl Moment {
        /// Both clocks went on.
        fn plus(self, seconds: u64) -> Moment {
            Moment {
                wall: self.wall + seconds as i64 * 1000,
                ran: self.ran + Duration::from_secs(seconds),
            }
        }

        /// Only the wall clock moved: someone set it.
        fn set_by(self, seconds: i64) -> Moment {
            Moment {
                wall: self.wall + seconds * 1000,
                ..self
            }
        }
    }

    /// An app data folder of its own, gone with the test.
    struct Place(PathBuf);

    impl Place {
        fn new() -> Place {
            Place(std::env::temp_dir().join(format!("oort-app-runs-{}", Uuid::new_v4())))
        }

        fn folder(&self) -> PathBuf {
            self.0.join("app-runs")
        }

        fn launch_version(&self, version: &str, now: Moment) -> Ledger {
            let mut ledger = Ledger::new(self.folder(), version.into(), version.into());
            ledger.ready(now);
            ledger
        }

        fn launch(&self, now: Moment) -> Ledger {
            self.launch_version("0.1.52", now)
        }

        fn book(&self) -> Book {
            serde_json::from_slice(&fs::read(self.folder().join("ledger.json")).unwrap()).unwrap()
        }

        /// `day server sessions/crashed/ended_unknown/screen_lost` of every line, in order.
        fn lines(&self) -> Vec<String> {
            let mut lines: Vec<String> = self.book().lines.iter().map(short).collect();
            lines.sort();
            lines
        }

        fn names(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(self.folder())
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for Place {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn short(line: &Line) -> String {
        let server = match line.server {
            Some(A) => "A",
            Some(B) => "B",
            Some(_) => "?",
            None => "-",
        };
        format!(
            "{} {server} {}/{}/{}/{}",
            line.day, line.sessions, line.crashed, line.ended_unknown, line.screen_lost
        )
    }

    /// `kill -9`, a dead battery: the process is gone and nothing of ours ran. The system lets go of the lock at once. A test
    /// has to do that by hand: one beside it that is just starting a process holds a copy of the open file for a moment.
    fn killed(mut ledger: Ledger) {
        if let Some(lock) = ledger.lock.take() {
            lock.unlock().unwrap();
        }
    }

    // ---- the rules, the same ones on every side ----

    #[test]
    fn the_day_rules_are_the_ones_the_core_and_the_phone_use() {
        let cases = cases();
        for case in cases["runDays"].as_array().unwrap() {
            let began = at(case["startedAt"].as_str().unwrap());
            let ended = Moment {
                wall: at(case["endedAt"].as_str().unwrap()).wall,
                ran: began.ran + Duration::from_secs(case["ranForSeconds"].as_u64().unwrap()),
            };
            assert_eq!(json!(run_day(began, ended)), case["day"], "{}", case["why"]);
        }
        for case in cases["leftovers"].as_array().unwrap() {
            let today = number(case["today"].as_str().unwrap());
            assert_eq!(
                json!(leftover_counts(case["day"].as_str().unwrap(), today)),
                case["counts"],
                "{}",
                case["why"]
            );
        }
        for case in cases["adds"].as_array().unwrap() {
            let mut book = Book::default();
            for run in case["runs"].as_array().unwrap() {
                let text = |key: &str| run[key].as_str().unwrap().to_string();
                let end = match run["end"].as_str().unwrap() {
                    "ended" => End::Proper,
                    "crashed" => End::Crashed,
                    "endedUnknown" => End::Unknown,
                    "screenLost" => End::ScreenLost,
                    other => panic!("no such end: {other}"),
                };
                let mark = Mark {
                    day: text("day"),
                    app_version: text("appVersion"),
                    build: text("build"),
                    server: None,
                };
                book.add(mark, end);
            }
            let want = case["lines"].as_array().unwrap();
            assert_eq!(book.lines.len(), want.len(), "{}", case["why"]);
            for (line, want) in book.lines.iter().zip(want) {
                let line = serde_json::to_value(line).unwrap();
                for (key, value) in want.as_object().unwrap() {
                    assert_eq!(&line[key], value, "{}: {key}", case["why"]);
                }
            }
        }
    }

    #[test]
    fn a_day_is_written_the_way_the_calendar_goes() {
        for (number, day) in [
            (0, "1970-01-01"),
            (19_782, "2024-02-29"),
            (19_783, "2024-03-01"),
            (20_818, "2026-12-31"),
            (20_819, "2027-01-01"),
            (47_540, "2100-02-28"),
            (47_541, "2100-03-01"),
        ] {
            assert_eq!(day_text(number), day);
        }
    }

    // ---- one use ----

    #[test]
    fn a_use_goes_on_until_the_app_was_away_for_over_half_an_hour() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = place.launch(start);
        app.front(start);
        app.back(start.plus(10 * MINUTE));
        // Half an hour to the second is still the same use.
        app.front(start.plus(40 * MINUTE));
        app.back(start.plus(50 * MINUTE));
        assert_eq!(place.lines(), [] as [&str; 0]);
        // One second more is the next one. The first is counted now, not before.
        app.front(start.plus(80 * MINUTE + 1));
        assert_eq!(place.lines(), ["2026-12-24 - 1/0/0/0"]);
        app.finish(start.plus(90 * MINUTE));
        assert_eq!(place.lines(), ["2026-12-24 - 2/0/0/0"]);
    }

    #[test]
    fn going_back_and_forth_all_day_is_one_use() {
        let place = Place::new();
        let mut now = at("2026-12-24T10:00:00Z");
        let mut app = place.launch(now);
        for _ in 0..500 {
            app.front(now);
            app.back(now.plus(20));
            now = now.plus(MINUTE);
        }
        app.finish(now);
        assert_eq!(place.lines(), ["2026-12-24 - 1/0/0/0"]);
    }

    #[test]
    fn a_stay_under_two_seconds_is_a_use_only_when_the_app_died_in_it() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = place.launch(start);
        app.front(start);
        app.back(start.plus(1));
        app.front(start.plus(HOUR));
        app.finish(start.plus(HOUR + 1));
        assert_eq!(place.lines(), [] as [&str; 0]);

        let mut app = place.launch(start.plus(2 * HOUR));
        app.front(start.plus(2 * HOUR));
        killed(app);
        let mut app = place.launch(start.plus(3 * HOUR));
        assert_eq!(place.lines(), ["2026-12-24 - 1/0/1/0"]);
        // Hearing twice that the window is in front changes nothing.
        app.front(start.plus(3 * HOUR));
        app.front(start.plus(3 * HOUR + 1));
        app.finish(start.plus(3 * HOUR + 2));
        assert_eq!(place.lines(), ["2026-12-24 - 2/0/1/0"]);
    }

    /// The day is the one the use began on, not the one the app was started on.
    #[test]
    fn an_app_that_waited_in_the_back_begins_its_use_when_it_comes_to_the_front() {
        let place = Place::new();
        let mut app = place.launch(at("2026-12-22T10:00:00Z"));
        let start = at("2026-12-22T10:00:00Z").plus(2 * DAY);
        app.front(start);
        app.back(start.plus(5));
        app.finish(start.plus(6));
        assert_eq!(place.lines(), ["2026-12-24 - 1/0/0/0"]);
    }

    /// The lid is closed on Friday evening and opened on Monday. `ran` goes on during sleep, so nobody moved the clock.
    #[test]
    fn a_weekend_asleep_keeps_fridays_use_and_ends_it() {
        let place = Place::new();
        let friday = at("2026-12-18T09:00:00Z");
        let mut app = place.launch(friday);
        app.front(friday);
        app.back(friday.plus(9 * HOUR));
        let monday = friday.plus(3 * DAY);
        app.front(monday);
        app.finish(monday.plus(MINUTE));
        assert_eq!(
            place.lines(),
            ["2026-12-18 - 1/0/0/0", "2026-12-21 - 1/0/0/0"]
        );

        // The same with the window left in front the whole time: one long use.
        let place = Place::new();
        let mut app = place.launch(friday);
        app.front(friday);
        app.finish(monday);
        assert_eq!(place.lines(), ["2026-12-18 - 1/0/0/0"]);
    }

    /// The clock the app really reads: ahead of the one that stops during sleep, or level with it on a Mac that never slept.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_clock_of_a_use_does_not_stop_while_the_mac_sleeps() {
        let mut awake = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `awake` is ours to fill.
        unsafe { libc::clock_gettime(libc::CLOCK_UPTIME_RAW, &mut awake) };
        let awake = Duration::new(awake.tv_sec as u64, awake.tv_nsec as u32);
        let mut booted = libc::timeval {
            tv_sec: 0,
            tv_usec: 0,
        };
        let mut size = std::mem::size_of::<libc::timeval>();
        // SAFETY: the name is a C string, and the buffer is a timeval with its true size.
        let read = unsafe {
            libc::sysctlbyname(
                c"kern.boottime".as_ptr(),
                (&mut booted as *mut libc::timeval).cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        assert_eq!(read, 0);
        let since_boot = Moment::now().wall / 1000 - booted.tv_sec;
        let ran = ran();
        assert!(ran >= awake, "{ran:?} is behind {awake:?}");
        assert!(
            (ran.as_secs() as i64 - since_boot).abs() < 60,
            "{ran:?} is not the time since the Mac started ({since_boot}s)"
        );
    }

    #[test]
    fn a_clock_that_was_moved_too_far_counts_nothing() {
        for (moved, lines) in [
            (-(2 * HOUR as i64), 0),
            (DAY as i64, 1),
            (DAY as i64 + 1, 0),
        ] {
            let place = Place::new();
            let start = at("2026-12-24T10:00:00Z");
            let mut app = place.launch(start);
            app.front(start);
            app.finish(start.plus(HOUR).set_by(moved));
            assert_eq!(place.lines().len(), lines, "moved by {moved}s");
        }
    }

    // ---- how it ended ----

    #[test]
    fn a_proper_end_leaves_no_mark() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = place.launch(start);
        app.front(start);
        // The mark is there from the first moment, before any page.
        assert!(place.book().open.is_some());
        app.finish(start.plus(HOUR));
        assert_eq!(place.book().open, None);
        killed(place.launch(start.plus(2 * HOUR)));
        assert_eq!(place.lines(), ["2026-12-24 - 1/0/0/0"]);
    }

    /// Dying in the back belongs to the last use, however long ago that was: one use, not two.
    #[test]
    fn dying_long_after_leaving_the_front_is_still_the_last_use() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = place.launch(start);
        app.open_server(Some(A), start);
        app.front(start);
        app.back(start.plus(HOUR));
        killed(app);
        let next = start.plus(2 * DAY);
        // The dead one ran another version. The line says which.
        place.launch_version("0.1.53", next);
        assert_eq!(place.lines(), ["2026-12-24 A 1/0/1/0"]);
        assert_eq!(place.book().lines[0].app_version, "0.1.52");
    }

    /// Older than the server takes, or from a day that has not come yet because the clock went back.
    #[test]
    fn a_mark_of_a_day_that_cannot_be_right_is_thrown_away() {
        for (days, lines) in [(14, 1), (15, 0), (-1, 0)] {
            let place = Place::new();
            let start = at("2026-12-01T10:00:00Z");
            killed(place.launch(start));
            killed(place.launch(start.set_by(days * DAY as i64)));
            assert_eq!(place.lines().len(), lines, "{days} days later");
        }
    }

    /// A process of its own that panics on another thread, lives on, and then goes the way `then` says.
    fn panics_in_a_process(place: &Place, then: &str) {
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "app_runs::tests::the_process_that_panics",
                "--ignored",
                "--nocapture",
            ])
            .env("APP_RUNS_CHILD", place.folder())
            .env("APP_RUNS_CHILD_THEN", then)
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&child.stderr);
        assert!(
            said.contains("a private word"),
            "the panic hook before ours was not called: {said}"
        );
    }

    #[test]
    #[ignore = "not a test: the process the one below starts"]
    fn the_process_that_panics() {
        let Some(folder) = std::env::var_os("APP_RUNS_CHILD") else {
            return;
        };
        let then = std::env::var("APP_RUNS_CHILD_THEN").unwrap();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = Ledger::new(folder.into(), "0.1.52".into(), "0.1.52".into());
        mark_panics(&app);
        app.front(start);
        if then == "was off" {
            app.set_on(false, start).unwrap();
        }
        let died = std::thread::spawn(|| panic!("a private word")).join();
        assert!(died.is_err());
        if then == "ends" {
            app.finish(start.plus(MINUTE));
        }
        std::process::exit(0);
    }

    /// The hook hears every panic, whether the app dies of it or not.
    #[test]
    fn a_panic_is_the_cause_only_when_the_app_did_not_end() {
        let start = at("2026-12-24T10:00:00Z");
        let place = Place::new();
        panics_in_a_process(&place, "is killed");
        let left = fs::read(place.folder().join("panicked")).unwrap();
        assert_eq!(left, b"", "the fact, and nothing about it");
        killed(place.launch(start.plus(HOUR)));
        assert_eq!(place.lines(), ["2026-12-24 - 1/1/0/0"]);
        // The next one is killed as well, but without a panic of its own.
        killed(place.launch(start.plus(2 * HOUR)));
        assert_eq!(place.lines(), ["2026-12-24 - 2/1/1/0"]);

        let place = Place::new();
        panics_in_a_process(&place, "ends");
        assert_eq!(place.names(), ["ledger.json", "lock"]);
        killed(place.launch(start.plus(HOUR)));
        assert_eq!(place.lines(), ["2026-12-24 - 1/0/0/0"]);

        let place = Place::new();
        panics_in_a_process(&place, "was off");
        assert_eq!(place.names(), ["lock", "off"]);
    }

    #[test]
    fn a_dead_page_is_the_cause_only_when_nothing_worse_followed() {
        let start = at("2026-12-24T10:00:00Z");
        // Twice in one use, and used on after it: one use with one cause.
        let place = Place::new();
        let mut app = place.launch(start);
        app.front(start);
        app.page_lost();
        app.page_lost();
        app.back(start.plus(HOUR));
        app.finish(start.plus(2 * HOUR));
        assert_eq!(place.lines(), ["2026-12-24 - 1/0/0/1"]);

        // The app itself went down afterwards.
        let place = Place::new();
        let mut app = place.launch(start);
        app.front(start);
        app.page_lost();
        killed(app);
        killed(place.launch(start.plus(HOUR)));
        assert_eq!(place.lines(), ["2026-12-24 - 1/0/1/0"]);

        // In the back: the last use, and the next one is clean.
        let place = Place::new();
        let mut app = place.launch(start);
        app.front(start);
        app.back(start.plus(MINUTE));
        app.page_lost();
        app.front(start.plus(HOUR));
        app.finish(start.plus(2 * HOUR));
        assert_eq!(place.lines(), ["2026-12-24 - 2/0/0/1"]);
    }

    #[test]
    fn a_page_that_keeps_dying_is_left_alone_until_the_window_comes_back() {
        let second = Duration::from_secs;
        let mut reloads = Reloads::default();
        assert!(reloads.again(second(100)));
        assert!(reloads.again(second(101)));
        assert!(!reloads.was_stopped());
        assert!(reloads.again(second(102)));
        assert!(!reloads.again(second(103)));
        // One more try for each time the window comes to the front.
        assert!(reloads.was_stopped());
        assert!(!reloads.was_stopped());
        assert!(!reloads.again(second(104)));
        // Now and then is not again and again.
        assert!(reloads.again(second(160)));
        assert!(!reloads.was_stopped());
    }

    // ---- two copies ----

    #[test]
    fn a_second_copy_of_the_app_touches_nothing_until_the_first_is_gone() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut first = place.launch(start);
        first.open_server(Some(A), start);
        first.front(start);
        let before = place.book();
        let mut second = place.launch_version("0.1.53", start.plus(MINUTE));
        second.front(start.plus(MINUTE));
        second.open_server(Some(B), start.plus(MINUTE));
        second.back(start.plus(2 * MINUTE));
        assert_eq!(second.unsent(A, start), None);
        assert_eq!(place.book(), before);

        // The first dies. The second counts it, and itself, from the next time it is in front.
        killed(first);
        let later = start.plus(3 * MINUTE);
        second.front(later);
        assert_eq!(place.lines(), ["2026-12-24 A 1/0/1/0"]);
        second.finish(later.plus(MINUTE));
        assert_eq!(
            place.lines(),
            ["2026-12-24 A 1/0/0/0", "2026-12-24 A 1/0/1/0"]
        );
    }

    /// A restart into an update starts the new process while the old one is still ending.
    #[test]
    fn a_restart_counts_from_the_new_process_on() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut old = place.launch(start);
        old.front(start);
        old.finish(start.plus(HOUR));
        let mut new = place.launch_version("0.1.53", start.plus(HOUR));
        assert_eq!(place.book().open.unwrap().app_version, "0.1.53");
        // What the old one still hears changes nothing.
        old.back(start.plus(HOUR));
        old.front(start.plus(HOUR));
        old.open_server(Some(B), start.plus(HOUR));
        assert_eq!(place.book().open.unwrap().app_version, "0.1.53");
        assert_eq!(place.book().server, None);
        new.front(start.plus(HOUR));
        new.finish(start.plus(2 * HOUR));
        assert_eq!(
            place.lines(),
            ["2026-12-24 - 1/0/0/0", "2026-12-24 - 1/0/0/0"]
        );
    }

    // ---- the switch ----

    #[test]
    fn off_leaves_no_count_and_the_next_launch_knows() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = place.launch(start);
        app.open_server(Some(A), start);
        app.front(start);
        app.back(start.plus(MINUTE));
        app.front(start.plus(HOUR));
        assert!(app.seal(A, BATCH, app.book.clone().unwrap().lines, start));
        fs::write(app.panicked(), "").unwrap();
        // Killed between writing the next file and putting it in place.
        fs::copy(app.file(), place.folder().join("ledger.tmp")).unwrap();
        app.set_on(false, start.plus(HOUR)).unwrap();
        assert_eq!(place.names(), ["lock", "off"]);
        assert!(!app.counting.load(Ordering::SeqCst));
        // Nothing the app still hears brings a file back.
        app.back(start.plus(2 * HOUR));
        app.front(start.plus(3 * HOUR));
        app.page_lost();
        app.open_server(Some(A), start.plus(3 * HOUR));
        assert_eq!(app.unsent(A, start), None);
        app.finish(start.plus(4 * HOUR));
        let mut app = place.launch(start.plus(5 * HOUR));
        app.front(start.plus(5 * HOUR));
        assert_eq!(place.names(), ["lock", "off"]);
        for name in place.names() {
            assert_eq!(fs::read(place.folder().join(name)).unwrap(), b"");
        }

        // On again, from the moment of the press: the window is in front.
        app.set_on(true, start.plus(6 * HOUR)).unwrap();
        app.finish(start.plus(6 * HOUR + 2));
        assert_eq!(place.lines(), ["2026-12-24 - 1/0/0/0"]);
    }

    #[test]
    fn off_in_one_copy_is_off_in_the_other() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut first = place.launch(start);
        first.front(start);
        let mut second = place.launch(start);
        second.set_on(false, start.plus(MINUTE)).unwrap();
        first.back(start.plus(HOUR));
        first.front(start.plus(2 * HOUR));
        assert_eq!(place.names(), ["lock", "off"]);
    }

    // ---- which server ----

    #[test]
    fn a_use_belongs_to_the_server_that_was_open_when_it_began() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = place.launch(start);
        app.front(start);
        app.back(start.plus(MINUTE));
        app.front(start.plus(HOUR));
        // Nobody had signed in: both the finished use and the one going on are the first server's.
        app.open_server(None, start.plus(HOUR));
        app.open_server(Some(A), start.plus(HOUR));
        assert_eq!(place.lines(), ["2026-12-24 A 1/0/0/0"]);
        app.open_server(Some(B), start.plus(HOUR + MINUTE));
        app.back(start.plus(2 * HOUR));
        // The next one begins on B, before any page says so again.
        app.front(start.plus(3 * HOUR));
        app.finish(start.plus(4 * HOUR));
        let want = ["2026-12-24 A 2/0/0/0", "2026-12-24 B 1/0/0/0"];
        assert_eq!(place.lines(), want);
        killed(place.launch(start.plus(5 * HOUR)));
        killed(place.launch(start.plus(6 * HOUR)));
        assert_eq!(
            place.lines(),
            ["2026-12-24 A 2/0/0/0", "2026-12-24 B 2/0/1/0"]
        );
    }

    #[test]
    fn signing_out_takes_that_servers_share_and_keeps_a_mark() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = place.launch(start);
        for (server, hour) in [(B, 0), (A, 1), (A, 2), (A, 3)] {
            app.open_server(Some(server), start.plus(hour * HOUR));
            app.front(start.plus(hour * HOUR));
            app.back(start.plus(hour * HOUR + MINUTE));
        }
        let now = start.plus(4 * HOUR);
        app.front(now);
        let sent = app.unsent(A, now).unwrap().lines;
        assert!(app.seal(A, BATCH, sent, now));
        app.forget_server(A, now.plus(MINUTE));
        let book = place.book();
        assert!(book.pending.is_empty());
        assert_eq!(book.server, None);
        assert_eq!(place.lines(), ["2026-12-24 B 1/0/0/0"]);
        // The app is still in front. Going down now is a use of whoever signs in next, not of the server that was left.
        assert_eq!(book.open.unwrap().server, None);
        killed(app);
        let mut app = place.launch(start.plus(5 * HOUR));
        assert_eq!(
            place.lines(),
            ["2026-12-24 - 1/0/1/0", "2026-12-24 B 1/0/0/0"]
        );
        // Leaving a server that is not the one of the use going on leaves the use alone.
        app.open_server(Some(B), start.plus(5 * HOUR));
        app.front(start.plus(5 * HOUR));
        app.forget_server(A, start.plus(5 * HOUR));
        app.finish(start.plus(6 * HOUR));
        assert_eq!(place.lines(), ["2026-12-24 B 3/0/1/0"]);
        // A use that was thrown away does not come back as a use of nobody's.
        let mut app = place.launch(start.plus(7 * HOUR));
        app.front(start.plus(7 * HOUR));
        app.forget_server(B, start.plus(8 * HOUR));
        app.finish(start.plus(8 * HOUR + 1));
        assert_eq!(place.lines(), [] as [&str; 0]);
    }

    /// The page drops its key for the server only on a true: with it gone nobody could ask again.
    #[test]
    fn a_sign_out_that_could_not_be_written_says_so() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut first = place.launch(start);
        first.open_server(Some(A), start);
        first.front(start);
        first.back(start.plus(MINUTE));
        first.front(start.plus(HOUR));
        let mut second = place.launch(start.plus(HOUR));
        assert!(!second.forget_server(A, start.plus(HOUR)));
        assert_eq!(place.lines(), ["2026-12-24 A 1/0/0/0"]);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |mode| {
                fs::set_permissions(place.folder(), fs::Permissions::from_mode(mode)).unwrap();
            };
            mode(0o500);
            assert!(!first.forget_server(A, start.plus(HOUR)));
            mode(0o700);
            assert_eq!(place.lines(), ["2026-12-24 A 1/0/0/0"]);
        }

        // Asked again when it can be written, and again when there is nothing left.
        assert!(first.forget_server(A, start.plus(2 * HOUR)));
        assert_eq!(place.lines(), [] as [&str; 0]);
        assert!(first.forget_server(A, start.plus(2 * HOUR)));
        // Off removed it already.
        first.set_on(false, start.plus(3 * HOUR)).unwrap();
        assert!(first.forget_server(A, start.plus(3 * HOUR)));
    }

    #[test]
    fn a_server_that_does_not_take_them_loses_only_what_was_waiting() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = place.launch(start);
        app.open_server(Some(A), start);
        app.front(start);
        app.back(start.plus(MINUTE));
        app.front(start.plus(HOUR));
        app.drop_unsent(A, start.plus(HOUR));
        assert_eq!(place.lines(), [] as [&str; 0]);
        assert_eq!(place.book().open.unwrap().server, Some(A));
        assert_eq!(place.book().server, Some(A));
    }

    // ---- sending ----

    /// Four uses on A, one of them down, and one on B.
    fn with_uses(place: &Place, start: Moment) -> Ledger {
        killed({
            let mut app = place.launch(start);
            app.open_server(Some(A), start);
            app
        });
        let mut app = place.launch(start);
        app.open_server(Some(A), start);
        for hour in 1..=4 {
            app.front(start.plus(hour * HOUR));
            app.back(start.plus(hour * HOUR + MINUTE));
        }
        app.open_server(Some(B), start.plus(5 * HOUR));
        app.front(start.plus(5 * HOUR));
        app.back(start.plus(5 * HOUR + MINUTE));
        app.front(start.plus(6 * HOUR));
        app
    }

    #[test]
    fn a_batch_leaves_the_day_lines_in_the_same_write() {
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = with_uses(&place, start);
        let now = start.plus(6 * HOUR);
        assert_eq!(
            place.lines(),
            ["2026-12-24 A 5/0/1/0", "2026-12-24 B 1/0/0/0"]
        );
        let all = app.unsent(A, now).unwrap();
        assert_eq!(all.pending, None);
        assert_eq!(
            serde_json::to_value(&all.lines).unwrap(),
            json!([{
                "day": "2026-12-24", "appVersion": "0.1.52", "build": "0.1.52",
                "sessions": 5, "crashed": 0, "endedUnknown": 1, "screenLost": 0
            }]),
            "the page is not told the key back, and nothing it does not need"
        );
        let part = |sessions, ended_unknown| {
            vec![Line {
                sessions,
                ended_unknown,
                ..all.lines[0].clone()
            }]
        };
        // More than there is, a day that is not there, nothing at all, or leaving more ends than uses.
        for lines in [
            part(6, 1),
            part(2, 2),
            part(0, 0),
            part(5, 0),
            vec![],
            vec![Line {
                day: "2026-12-23".into(),
                ..part(1, 0).remove(0)
            }],
        ] {
            assert!(!app.seal(A, BATCH, lines.clone(), now), "{lines:?}");
        }
        assert!(app.seal(A, BATCH, part(3, 1), now));
        assert_eq!(
            place.lines(),
            ["2026-12-24 A 2/0/0/0", "2026-12-24 B 1/0/0/0"]
        );
        assert!(
            !app.seal(A, Uuid::from_u128(1), part(1, 0), now),
            "one batch at a time"
        );
        let of_b = app.unsent(B, now).unwrap().lines;
        assert!(app.seal(B, Uuid::from_u128(1), of_b, now));

        // Killed while it was on its way: the same batch is still there for the next launch.
        killed(app);
        let mut app = place.launch(now.plus(HOUR));
        let pending = app.unsent(A, now).unwrap().pending.unwrap();
        assert_eq!((pending.batch, pending.lines), (BATCH, part(3, 1)));
        app.keep_pending(BATCH, part(3, 1), Some(5.0), now);
        let pending = app.unsent(A, now).unwrap().pending.unwrap();
        assert_eq!(
            serde_json::to_value(&pending).unwrap()["notBefore"],
            json!(5.0)
        );
        // The page can take a line out of a batch. It cannot put one in or change one.
        app.keep_pending(BATCH, part(4, 1), None, now);
        assert_eq!(app.unsent(A, now).unwrap().pending, None);
        app.keep_pending(BATCH, part(3, 1), None, now);
        assert_eq!(app.unsent(A, now).unwrap().pending, None);
        assert!(app.unsent(B, now).unwrap().pending.is_some());
    }

    #[test]
    fn what_no_server_takes_any_more_is_thrown_away() {
        let place = Place::new();
        let start = at("2026-12-01T10:00:00Z");
        let mut app = with_uses(&place, start);
        let now = start.plus(6 * HOUR);
        let lines = app.unsent(B, now).unwrap().lines;
        assert!(app.seal(B, BATCH, lines, now));
        app.back(now.plus(MINUTE));
        app.front(now.plus(14 * DAY));
        assert_eq!(place.lines().len(), 2);
        assert_eq!(place.book().pending.len(), 1);
        app.back(now.plus(14 * DAY + MINUTE));
        app.front(now.plus(15 * DAY));
        assert_eq!(place.lines(), ["2026-12-15 B 1/0/0/0"]);
        assert!(place.book().pending.is_empty());
    }

    /// The clock is what is wrong, not the count: it stays until its day is here, and the core sends no such line before.
    #[test]
    fn a_clock_that_is_wrong_for_a_while_takes_nothing_away() {
        let place = Place::new();
        let right = at("2026-12-24T10:00:00Z");
        killed(with_uses(&place, right));
        let mut app = place.launch(right.plus(7 * HOUR));
        app.front(right.plus(7 * HOUR));
        app.finish(right.plus(8 * HOUR));
        let before = place.lines();
        assert_eq!(before, ["2026-12-24 A 5/0/1/0", "2026-12-24 B 3/0/1/0"]);

        let behind = right.plus(9 * HOUR).set_by(-2 * DAY as i64);
        place.launch(behind).finish(behind);
        assert_eq!(place.lines(), before);

        // Four days ahead: the use of that day waits beside the others. More than 14 days ahead it does not.
        let ahead = right.plus(10 * HOUR).set_by(4 * DAY as i64);
        let mut app = place.launch(ahead);
        app.front(ahead);
        app.finish(ahead.plus(MINUTE));
        let now = right.plus(11 * HOUR);
        place.launch(now).finish(now);
        assert_eq!(place.lines().len(), 3);
        assert_eq!(place.lines()[2], "2026-12-28 B 1/0/0/0");
        let far = now.set_by(-11 * DAY as i64);
        place.launch(far).finish(far);
        assert_eq!(place.lines(), before);
    }

    /// The server refuses a whole batch for one line, so a line it would refuse leaves the batch.
    #[test]
    fn a_batch_made_by_a_wrong_clock_keeps_the_lines_that_count() {
        let place = Place::new();
        let right = at("2026-12-24T10:00:00Z");
        let mut app = with_uses(&place, right);
        let ahead = right.plus(7 * HOUR).set_by(2 * DAY as i64);
        app.open_server(Some(A), ahead);
        app.back(ahead);
        app.front(ahead.plus(HOUR));
        app.back(ahead.plus(HOUR + MINUTE));
        app.front(ahead.plus(2 * HOUR));
        let lines = app.unsent(A, ahead).unwrap().lines;
        assert_eq!(lines.len(), 2);
        assert!(app.seal(A, BATCH, lines, ahead));
        killed(app);
        let now = right.plus(12 * HOUR);
        let pending = place.launch(now).unsent(A, now).unwrap().pending.unwrap();
        let days: Vec<&str> = pending.lines.iter().map(|line| line.day.as_str()).collect();
        assert_eq!((pending.batch, days), (BATCH, vec!["2026-12-24"]));
    }

    // ---- where the app touches it ----

    /// The events of a real app, by tauri's mock runtime, through the functions `lib.rs` installs. What the mock cannot show
    /// (the page being loaded again, the clock, the build that counts, the panic hook) is held by `shell_contract.rs`.
    #[test]
    fn the_window_the_page_and_the_end_reach_the_ledger() {
        let place = Place::new();
        let app = mock_builder()
            .manage(AppRuns::default())
            .build(mock_context(noop_assets()))
            .unwrap();
        // Nothing counts yet: the events of an app that does not count do nothing.
        finish(app.handle());
        let ledger = Ledger::new(place.folder(), "0.1.52".into(), "0.1.52".into());
        count(app.handle(), ledger);
        assert!(
            place.book().open.is_some(),
            "the mark is down before any window"
        );
        let window = |label| {
            tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::default())
                .build()
                .unwrap()
        };
        let (main, other) = (window("main"), window("other"));
        let state = app.state::<AppRuns>();
        let run = || state.ledger().as_ref().unwrap().run.unwrap();
        let focus = |page: &tauri::WebviewWindow<MockRuntime>, in_front| {
            on_window_event(&page.as_ref().window(), &WindowEvent::Focused(in_front));
        };

        focus(&other, true);
        assert!(run().front.is_none(), "only the main window is the app");
        focus(&main, true);
        assert!(run().front.is_some());
        focus(&main, false);
        assert!(run().front.is_none() && run().left.is_some());

        #[cfg(target_os = "macos")]
        {
            on_page_lost(other.as_ref());
            assert!(!run().lost);
            for _ in 0..=RELOADS {
                on_page_lost(main.as_ref());
            }
            assert!(run().lost);
            assert!(state.reloads().stopped);
            focus(&main, true);
            assert!(
                !state.reloads().stopped,
                "coming back to the window gives the page another try"
            );
        }

        finish(app.handle());
        assert_eq!(place.book().open, None, "a proper end takes the mark away");
        #[cfg(target_os = "macos")]
        assert!(place.lines()[0].ends_with(" - 1/0/0/1"));
        assert_eq!(place.names(), ["ledger.json", "lock"]);
    }

    /// Everybody who works on the app would otherwise count as a user of it.
    #[cfg(debug_assertions)]
    #[test]
    fn a_development_build_does_not_count() {
        assert!(!is_counted_build());
    }

    // ---- the files ----

    /// Everything that is written, key by key. A new one has to be added here on purpose.
    #[test]
    fn nothing_but_counts_is_written() {
        fn keys(value: &Value, into: &mut std::collections::BTreeSet<String>) {
            match value {
                Value::Object(map) => {
                    for (key, value) in map {
                        into.insert(key.clone());
                        keys(value, into);
                    }
                }
                Value::Array(items) => items.iter().for_each(|item| keys(item, into)),
                _ => {}
            }
        }
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = with_uses(&place, start);
        let lines = app.unsent(B, start).unwrap().lines;
        assert!(app.seal(B, BATCH, lines, start));
        let mut found = std::collections::BTreeSet::new();
        keys(&serde_json::to_value(place.book()).unwrap(), &mut found);
        assert_eq!(
            found.into_iter().collect::<Vec<_>>(),
            [
                "appVersion",
                "batch",
                "build",
                "crashed",
                "day",
                "endedUnknown",
                "lines",
                "notBefore",
                "open",
                "pending",
                "screenLost",
                "server",
                "sessions"
            ]
        );
        assert_eq!(place.names(), ["ledger.json", "lock"]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |path: PathBuf| fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(place.folder()), 0o700);
            assert_eq!(mode(place.folder().join("ledger.json")), 0o600);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_ledger_that_cannot_be_read_is_not_an_empty_one() {
        use std::os::unix::fs::PermissionsExt;
        let place = Place::new();
        let start = at("2026-12-24T10:00:00Z");
        let mut app = place.launch(start);
        app.front(start);
        app.finish(start.plus(MINUTE));
        let file = place.folder().join("ledger.json");
        let whole = fs::read(&file).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
        let mut app = place.launch(start.plus(HOUR));
        app.front(start.plus(HOUR));
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(fs::read(&file).unwrap(), whole);
        // Readable again: it goes on from there.
        app.front(start.plus(HOUR + 1));
        app.finish(start.plus(2 * HOUR));
        assert_eq!(place.lines(), ["2026-12-24 - 2/0/0/0"]);

        // One that makes no sense cannot be repaired. It is replaced, and counting goes on.
        fs::write(&file, "{\"lines\":").unwrap();
        let mut app = place.launch(start.plus(3 * HOUR));
        app.front(start.plus(3 * HOUR));
        app.finish(start.plus(4 * HOUR));
        assert_eq!(place.lines(), ["2026-12-24 - 1/0/0/0"]);
    }

    #[test]
    fn only_versions_the_server_takes_are_counted() {
        for (version, counted) in [
            ("0.1.52", true),
            ("3120", true),
            ("0.1.0-next.1", false),
            ("", false),
            ("1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1.1", false),
        ] {
            assert_eq!(is_countable(version), counted, "{version}");
        }
    }
}
