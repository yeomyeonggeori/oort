//! Writing by voice on this Mac (#8098, ADR-0232 D1 first row · 증보 2).
//!
//! The app itself opens the microphone and turns speech into text on this Mac. The page gets text, a loudness step for
//! its bars and seconds: never a sample of sound. Four commands and nothing else: start, finish, cancel, status
//! (`capabilities/dictation.json`, the local `main` webview only).
//!
//! * `feed`  the sound of one press, in memory
//! * `ear`   feed → engine (`crates/tinyasr`) → words; knows no network and no file
//! * `mic`   permission, the microphone, and the reasons to close it
//! * `model` the files the engine needs: fetched on the first press, checked, kept, thrown away
//!
//! Sound is gone when listening ends, however it ends. Nothing here logs a word that was said.

mod ear;
mod feed;
mod mic;
mod model;

use ear::{Heard, Press, Why};
use feed::Feed;
use mic::{Allowed, Mic};
use model::{Halt, Model, Watch};
use serde::{Deserialize, Serialize};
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
    /// The microphone is off when this returns.
    fn close(&self) {
        self.feed.close();
        drop(self.mic.lock().unwrap_or_else(|e| e.into_inner()).take());
    }

    fn cancel(&self) {
        self.press.cancel.store(true, Ordering::SeqCst);
        self.close();
    }

    fn finish(&self) {
        self.press.finish.store(true, Ordering::SeqCst);
        self.close();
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

    /// Closes the microphone and throws away what was said: the page that asked is gone, or the app is ending.
    pub fn hush(&self) {
        self.turn.fetch_add(1, Ordering::SeqCst);
        if let Some(talk) = self.take_talk() {
            talk.cancel();
        }
    }

    fn stop_getting(&self) {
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
        }
    }

    fn finish(&self, id: u64) {
        let talk = self.talk.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(talk) = talk.filter(|talk| talk.id == id) {
            talk.finish();
        }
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
    if recorded.is_none() {
        let yes = match mic::allowed() {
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
        };
        if !yes {
            return Ok(Started::Denied);
        }
    }
    let root = root(&app)?;
    begin(app, model, root, model::releases(), recorded, on_told).await
}

/// [`dictation_start`] after the permission.
async fn begin<R: Runtime>(
    app: AppHandle<R>,
    model: &'static Model,
    root: PathBuf,
    releases: String,
    recorded: Option<PathBuf>,
    on_told: Channel<Told>,
) -> Result<Started, String> {
    let state = app.state::<Dictation>();
    state.hush();
    let turn = state.turn.load(Ordering::SeqCst);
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
    let feed = Arc::new(Feed::default());
    let Ok(mic) = open_source(recorded.as_deref(), &feed) else {
        return Ok(Started::NoMicrophone);
    };
    let device = mic.as_ref().map(Mic::device);
    let talk = Arc::new(Talk {
        id: turn,
        press: Press::default(),
        feed,
        mic: Mutex::new(mic),
    });
    *state.talk.lock().unwrap_or_else(|e| e.into_inner()) = Some(talk.clone());
    // A cancel that came while the microphone was opening.
    if state.turn.load(Ordering::SeqCst) != turn {
        talk.cancel();
        return Ok(Started::Cancelled);
    }
    let listening = app.clone();
    std::thread::spawn(move || {
        let app = listening;
        let away = || match device {
            Some(_) if !window_shows(&app) => Some(Why::Away),
            Some(_) => mic::away(device),
            None => None,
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
            away,
            || talk.close(),
            tell,
        );
        let state = app.state::<Dictation>();
        let mut now = state.talk.lock().unwrap_or_else(|e| e.into_inner());
        if now.as_ref().is_some_and(|now| now.id == talk.id) {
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

/// 「끝」. The microphone is off when this answers; the words come through the channel as `ended`.
#[tauri::command]
pub async fn dictation_finish<R: Runtime>(app: AppHandle<R>, id: u64) {
    app.state::<Dictation>().finish(id);
}

/// Throws one of three things away: what is being said, the download, or the kept files.
#[tauri::command]
pub async fn dictation_cancel<R: Runtime>(app: AppHandle<R>, what: What) -> Result<(), String> {
    let state = app.state::<Dictation>();
    match what {
        What::Talk => state.hush(),
        What::Download => state.stop_getting(),
        What::Kept => {
            state.stop_getting();
            let _files = state.files.lock().await;
            model::forget(&root(&app)?).map_err(|e| e.kind().to_string())?;
        }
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
mod tests;
