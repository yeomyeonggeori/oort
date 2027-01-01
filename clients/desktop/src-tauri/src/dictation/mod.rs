//! Writing by voice on this Mac (#8098, ADR-0232 D1 first row · 증보 2).
//!
//! The app itself opens the microphone and turns speech into text on this Mac. The page gets text, a loudness step for
//! its bars and seconds: never a sample of sound. Four commands and nothing else: start, finish, cancel, status
//! (`capabilities/dictation.json`, the local `main` webview only).
//!
//! * `feed`  the sound of one press, in memory
//! * `ear`   feed → engine (`crates/tinyasr`) → words; knows no network and no file
//! * `mic`   permission, the microphone, and the reasons to close it
//! * `leave` the moments it closes at once: window put away, lock, sleep, another input device
//! * `model` the files the engine needs: fetched on the first press, checked, kept, thrown away
//!
//! Sound is gone when listening ends, however it ends. Nothing here logs a word that was said.

mod ear;
mod feed;
mod leave;
mod mic;
mod model;

use ear::{Heard, Press, Why};
use feed::Feed;
pub use leave::watch;
use mic::{Allowed, Mic};
use model::{Halt, Model, Watch};
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime};

/// What a press of the microphone led to.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Started {
    Listening {
        id: u64,
    },
    /// The files are on their way. Nothing listens when they are here: the person presses again.
    Getting {
        total: u64,
    },
    /// The app has no model for this language yet.
    NoLanguage,
    Denied,
    NoMicrophone,
    /// Given up while it was starting.
    Cancelled,
}

/// What the page hears about its own press, through the channel it handed over with it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Told {
    Getting {
        got: u64,
        total: u64,
    },
    Got,
    /// The download stopped by itself.
    Halted,
    Heard {
        fixed: String,
        open: String,
        sec: u32,
        level: u8,
    },
    /// The last word on this press. `text` is everything that was said.
    Ended {
        why: Why,
        text: String,
    },
}

/// What to throw away.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum What {
    /// What is being said.
    Talk,
    /// The download under way. What came so far stays for the next time.
    Download,
    /// The files kept on this Mac.
    Kept,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Status {
    /// Bytes kept on this Mac.
    pub kept: u64,
}

struct Talk {
    id: u64,
    press: Press,
    feed: Arc<Feed>,
    mic: Mutex<Option<Mic>>,
}

impl Talk {
    /// The microphone is off when this is true. `false`: macOS did not let go of it, and it is kept for the next try.
    fn close(&self) -> bool {
        self.feed.close();
        let mut mic = self.mic.lock().unwrap_or_else(|e| e.into_inner());
        if mic.as_mut().is_some_and(|mic| !mic.shut()) {
            return false;
        }
        *mic = None;
        true
    }

    fn cancel(&self) -> bool {
        self.press.cancel.store(true, Ordering::SeqCst);
        self.close()
    }

    fn end(&self, why: Why) -> bool {
        self.press.end(why);
        self.close()
    }

    /// The Mac uses another input device than the one this press opened.
    fn moved(&self) -> bool {
        let mic = self.mic.lock().unwrap_or_else(|e| e.into_inner());
        mic.as_ref().is_some_and(Mic::moved)
    }

    /// Sees to it that the microphone closes: `limit` after now by the clock, whatever came in and however busy the
    /// engine is, and again until it did when macOS does not let go of it.
    fn guard(self: &Arc<Self>, limit: Duration) {
        let talk = self.clone();
        std::thread::spawn(move || {
            if !talk.feed.closed_within(limit) {
                talk.press.end(Why::Limit);
            }
            for _ in 0..100 {
                if talk.close() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        });
    }
}

struct Getting {
    stop: AtomicBool,
    /// The press that waits for it now. A page that comes back takes the place of the one before.
    told: Mutex<Channel<Told>>,
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl Getting {
    fn tell(&self, told: Told) {
        let _ = self
            .told
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .send(told);
    }
}

#[derive(Default)]
pub struct Dictation {
    /// Goes up with every start and every cancel, so a start that is still waiting knows it was given up.
    turn: AtomicU64,
    talk: Mutex<Option<Arc<Talk>>>,
    getting: Mutex<Option<Arc<Getting>>>,
    /// Held while the kept files are written or thrown away: one at a time.
    files: Arc<tauri::async_runtime::Mutex<()>>,
}

impl Dictation {
    fn take_talk(&self) -> Option<Arc<Talk>> {
        self.talk.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    fn next_turn(&self) -> u64 {
        self.turn.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// Closes the microphone and throws away what was said: the page that asked is gone, or the app is ending. A start
    /// that is still waiting is given up. `false`: the microphone did not close yet.
    pub fn hush(&self) -> bool {
        self.next_turn();
        self.drop_talk()
    }

    fn drop_talk(&self) -> bool {
        let Some(talk) = self.take_talk() else {
            return true;
        };
        if talk.cancel() {
            return true;
        }
        // Still open: the next call finds it again.
        self.talk
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_insert(talk);
        false
    }

    /// The person is no longer in front of the window. The microphone closes now and the words said so far stay; a
    /// start that is still waiting opens nothing.
    pub fn leave(&self) {
        self.next_turn();
        if let Some(talk) = self.talking() {
            talk.end(Why::Away);
        }
    }

    fn device_changed(&self) {
        if let Some(talk) = self.talking().filter(|talk| talk.moved()) {
            talk.end(Why::Device);
        }
    }

    fn talking(&self) -> Option<Arc<Talk>> {
        self.talk.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// `word`: what the page that waits for the download is told about it.
    fn stop_getting(&self, word: Option<Told>) {
        if let Some(getting) = self
            .getting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            getting.stop.store(true, Ordering::SeqCst);
            // It may be waiting for bytes that do not come.
            if let Some(task) = getting
                .task
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                task.abort();
            }
            if let Some(word) = word {
                getting.tell(word);
            }
        }
    }

    /// Throws the kept files away, and the download under way with them. The composer that waits for it is somewhere
    /// else: it hears that nothing comes any more.
    async fn forget(&self, root: &Path) -> Result<(), String> {
        self.stop_getting(Some(Told::Halted));
        let _files = self.files.lock().await;
        model::forget(root).map_err(|e| e.kind().to_string())
    }

    fn finish(&self, id: u64) -> bool {
        self.talking()
            .filter(|talk| talk.id == id)
            .is_none_or(|talk| talk.end(Why::Done))
    }
}

fn root<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(data.join("dictation"))
}

/// A recorded sentence to hear in the microphone's place. Only a test build (`--features e2e`, which a release build
/// refuses to compile) has one.
fn recorded() -> Option<PathBuf> {
    #[cfg(feature = "e2e")]
    return std::env::var_os("OORT_E2E_DICTATION_WAV").map(PathBuf::from);
    #[cfg(not(feature = "e2e"))]
    None
}

fn open_source(recorded: Option<&Path>, feed: &Arc<Feed>) -> Result<Option<Mic>, &'static str> {
    #[cfg(any(test, feature = "e2e"))]
    if let Some(path) = recorded {
        return mic::play(path, feed.clone())
            .map(|()| None)
            .map_err(|_| "no recording");
    }
    #[cfg(not(any(test, feature = "e2e")))]
    let _ = recorded;
    Mic::open(feed.clone()).map(Some)
}

/// The page's press. In order: a language the app has a model for, the person's permission, the files, and only then
/// the microphone. `settings`: the person was told the microphone is not allowed and wants to change that, so System
/// Settings opens when it still is not.
#[tauri::command]
pub async fn dictation_start<R: Runtime>(
    app: AppHandle<R>,
    lang: String,
    settings: bool,
    on_told: Channel<Told>,
) -> Result<Started, String> {
    let Some(model) = model::of(&lang) else {
        return Ok(Started::NoLanguage);
    };
    let recorded = recorded();
    let heard_from_file = recorded.is_some();
    let allowed = async move { heard_from_file || allow(settings).await };
    let window = app.clone();
    let place = Place {
        root: root(&app)?,
        releases: model::releases(),
        recorded,
        away: Arc::new(move || !window_shows(&window) || mic::locked()),
        limit: LIMIT,
    };
    begin(app, model, place, allowed, on_told).await
}

async fn allow(settings: bool) -> bool {
    match mic::allowed() {
        Allowed::Yes => true,
        Allowed::No => {
            if settings {
                mic::open_settings();
            }
            false
        }
        Allowed::NotAsked => tauri::async_runtime::spawn_blocking(mic::ask)
            .await
            .unwrap_or(false),
    }
}

/// One press lasts this long by the clock (ADR-0232 증보 2, 1).
const LIMIT: Duration = Duration::from_secs(60);

/// What a start finds around it. A test names its own.
struct Place {
    root: PathBuf,
    releases: String,
    recorded: Option<PathBuf>,
    /// Nobody is in front of the window: it is put away or the screen is locked.
    away: Arc<dyn Fn() -> bool + Send + Sync>,
    limit: Duration,
}

/// [`dictation_start`] with its surroundings. The turn is taken before the permission is waited for, so whatever gives
/// the press up meanwhile (Esc, a call, a new page) is seen afterwards.
async fn begin<R: Runtime>(
    app: AppHandle<R>,
    model: &'static Model,
    place: Place,
    allowed: impl Future<Output = bool> + Send,
    on_told: Channel<Told>,
) -> Result<Started, String> {
    let Place {
        root,
        releases,
        recorded,
        away,
        limit,
    } = place;
    let state = app.state::<Dictation>();
    let turn = state.next_turn();
    if !state.drop_talk() {
        return Ok(Started::NoMicrophone);
    }
    let allowed = allowed.await;
    if state.turn.load(Ordering::SeqCst) != turn {
        return Ok(Started::Cancelled);
    }
    if !allowed {
        return Ok(Started::Denied);
    }
    if !model.is_here(&root) {
        return Ok(get(&app, model, root, releases, on_told));
    }
    // Off the main thread: 44 MB are read, checked and unfolded before the microphone opens, so no word is said to
    // an app that cannot hear yet.
    let folder = root.clone();
    let loaded = tauri::async_runtime::spawn_blocking(move || {
        let opened = model.open(&folder)?;
        ear::load(&opened.asr, &opened.vad, model.lang).map_err(|_| Halt::Wrong)
    })
    .await
    .map_err(|e| e.to_string())?;
    if state.turn.load(Ordering::SeqCst) != turn {
        return Ok(Started::Cancelled);
    }
    let Ok(models) = loaded else {
        return Ok(get(&app, model, root, releases, on_told));
    };
    if away() {
        return Ok(Started::Cancelled);
    }
    let feed = Arc::new(Feed::default());
    let opened = Instant::now();
    let Ok(mic) = open_source(recorded.as_deref(), &feed) else {
        return Ok(Started::NoMicrophone);
    };
    let talk = Arc::new(Talk {
        id: turn,
        press: Press::default(),
        feed,
        mic: Mutex::new(mic),
    });
    talk.guard(limit.saturating_sub(opened.elapsed()));
    *state.talk.lock().unwrap_or_else(|e| e.into_inner()) = Some(talk.clone());
    // A cancel that came while the microphone was opening.
    if state.turn.load(Ordering::SeqCst) != turn {
        talk.cancel();
        return Ok(Started::Cancelled);
    }
    let listening = app.clone();
    std::thread::spawn(move || {
        let app = listening;
        let left = || {
            if away() {
                Some(Why::Away)
            } else {
                talk.moved().then_some(Why::Device)
            }
        };
        let tell = |heard: &Heard| {
            let Heard {
                fixed,
                open,
                sec,
                level,
            } = heard.clone();
            let _ = on_told.send(Told::Heard {
                fixed,
                open,
                sec,
                level,
            });
        };
        let ended = ear::listen(
            &models,
            model.lang,
            &talk.feed,
            &talk.press,
            left,
            || {
                talk.close();
            },
            tell,
        );
        let state = app.state::<Dictation>();
        let mut now = state.talk.lock().unwrap_or_else(|e| e.into_inner());
        // One that did not close stays, so that a cancel finds it.
        if now.as_ref().is_some_and(|now| now.id == talk.id) && talk.close() {
            *now = None;
        }
        drop(now);
        if let Some((why, text)) = ended {
            let _ = on_told.send(Told::Ended { why, text });
        }
    });
    Ok(Started::Listening { id: turn })
}

fn window_shows<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.get_webview_window("main")
        .is_some_and(|window| window.is_visible().unwrap_or(false))
}

/// Starts the download, or joins the one under way.
fn get<R: Runtime>(
    app: &AppHandle<R>,
    model: &'static Model,
    root: PathBuf,
    releases: String,
    on_told: Channel<Told>,
) -> Started {
    let total = model.packed();
    let state = app.state::<Dictation>();
    let mut now = state.getting.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(getting) = now.as_ref() {
        *getting.told.lock().unwrap_or_else(|e| e.into_inner()) = on_told;
        return Started::Getting { total };
    }
    let getting = Arc::new(Getting {
        stop: AtomicBool::new(false),
        told: Mutex::new(on_told),
        task: Mutex::new(None),
    });
    *now = Some(getting.clone());
    let files = state.files.clone();
    let app = app.clone();
    let waited = getting.clone();
    let task = tauri::async_runtime::spawn(async move {
        let _files = files.lock().await;
        let last = Mutex::new(None::<Instant>);
        let got = |got: u64| {
            let mut last = last.lock().unwrap_or_else(|e| e.into_inner());
            if last.is_none_or(|at| at.elapsed() >= Duration::from_millis(150)) {
                *last = Some(Instant::now());
                getting.tell(Told::Getting { got, total });
            }
        };
        let watch = Watch {
            stop: &getting.stop,
            got: &got,
        };
        let done = model.get(&root, &releases, watch).await;
        let state = app.state::<Dictation>();
        let mut now = state.getting.lock().unwrap_or_else(|e| e.into_inner());
        if now.as_ref().is_some_and(|now| Arc::ptr_eq(now, &getting)) {
            *now = None;
        }
        drop(now);
        // Stopped by the person: nobody waits for a word about it.
        if getting.stop.load(Ordering::SeqCst) {
            return;
        }
        getting.tell(match done {
            Ok(()) => Told::Got,
            Err(_) => Told::Halted,
        });
    });
    *waited.task.lock().unwrap_or_else(|e| e.into_inner()) = Some(task);
    Started::Getting { total }
}

/// What the page is told when macOS did not let go of the microphone: it asks again.
const STILL_OPEN: &str = "the microphone did not close";

/// 「끝」. The microphone is off when this answers `Ok`; the words come through the channel as `ended`.
#[tauri::command]
pub async fn dictation_finish<R: Runtime>(app: AppHandle<R>, id: u64) -> Result<(), String> {
    let closed = app.state::<Dictation>().finish(id);
    closed.then_some(()).ok_or_else(|| STILL_OPEN.into())
}

/// Throws one of three things away: what is being said, the download, or the kept files.
#[tauri::command]
pub async fn dictation_cancel<R: Runtime>(app: AppHandle<R>, what: What) -> Result<(), String> {
    let state = app.state::<Dictation>();
    match what {
        What::Talk => {
            if !state.hush() {
                return Err(STILL_OPEN.into());
            }
        }
        What::Download => state.stop_getting(None),
        What::Kept => state.forget(&root(&app)?).await?,
    }
    Ok(())
}

#[tauri::command]
pub async fn dictation_status<R: Runtime>(app: AppHandle<R>) -> Result<Status, String> {
    Ok(Status {
        kept: model::kept(&root(&app)?),
    })
}

#[cfg(test)]
impl Dictation {
    /// A press that listens, without a microphone and an engine. Answers how it was ended, when its feed is closed.
    pub fn pretend(&self) -> impl Fn() -> Option<Why> {
        let talk = Arc::new(Talk {
            id: self.next_turn(),
            press: Press::default(),
            feed: Arc::default(),
            mic: Mutex::new(None),
        });
        *self.talk.lock().unwrap() = Some(talk.clone());
        move || talk.press.ended().filter(|_| talk.feed.is_closed())
    }
}

#[cfg(test)]
mod tests;
