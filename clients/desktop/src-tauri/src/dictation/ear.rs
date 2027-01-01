//! One press of the microphone, from the first sample to the last word (ADR-0232 증보 2, 1 · 5).
//!
//! This is the whole path the sound takes: [`Feed`] → the engine → words. It opens no connection and writes no
//! file, and it does not know where the words go: [`listen`] hands them to a closure.

use super::feed::{Feed, LIMIT, RATE};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tinyasr::{Event, Files, Models, Session, Word};

/// Measured on this engine (2026-12-31): four keeps up with speech on a busy Mac, one does not.
const THREADS: usize = 4;
/// The engine works in steps of this much sound (0.32 s).
const STEP: usize = 5_120;
/// An open microphone that brings nothing for this long is not one.
const SILENT_DEVICE: Duration = Duration::from_secs(3);
/// How often the lock screen, the window and the input device are looked at.
const LOOK: Duration = Duration::from_millis(500);

/// Why listening ended by itself or by the person's press. `Cancelled` has no words: they are thrown away.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Why {
    /// 「끝」.
    Done,
    /// 60 seconds.
    Limit,
    /// The screen locked or the window went away.
    Away,
    /// The input device changed, went away or brings no sound.
    Device,
}

/// What the words are right now: `fixed` never changes again, `open` still can.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Heard {
    pub fixed: String,
    pub open: String,
    pub sec: u32,
    pub level: u8,
}

/// How it was ended from outside. The reason is written before the feed closes, and the first one stays.
#[derive(Default)]
pub struct Press {
    ended: OnceLock<Why>,
    pub cancel: AtomicBool,
}

impl Press {
    pub fn end(&self, why: Why) {
        let _ = self.ended.set(why);
    }

    pub fn ended(&self) -> Option<Why> {
        self.ended.get().copied()
    }
}

pub fn load(asr: &[u8], vad: &[u8], lang: &str) -> Result<Models, &'static str> {
    let mut models = Models::load(Files { asr, vad })?;
    if !models.langs().contains(&lang) {
        return Err("the model does not have the language");
    }
    models.set_threads(THREADS);
    Ok(models)
}

/// Listens until the person ends it, the time is up, or `away` says the microphone must close, and returns why with
/// every word said so far. `None`: cancelled, and what was heard is gone. `close` is called before the last words are
/// worked out, so the microphone is off while the engine finishes.
pub fn listen(
    models: &Models,
    lang: &str,
    feed: &Feed,
    press: &Press,
    mut away: impl FnMut() -> Option<Why>,
    mut close: impl FnMut(),
    mut tell: impl FnMut(&Heard),
) -> Option<(Why, String)> {
    let mut session = match Session::new(models, lang, Default::default()) {
        Ok(session) => session,
        Err(_) => {
            close();
            return Some((Why::Device, String::new()));
        }
    };
    let mut heard = Heard::default();
    let mut told = Heard {
        sec: u32::MAX,
        ..Heard::default()
    };
    let mut left: Vec<f32> = Vec::new();
    let started = Instant::now();
    let (mut sounded, mut looked) = (started, started);
    let why = loop {
        // With a step still waiting there is nothing to wait for.
        let wait = if left.len() >= STEP { 0 } else { 100 };
        let taken = feed.take(STEP / 4, Duration::from_millis(wait));
        if press.cancel.load(Ordering::SeqCst) {
            close();
            return None;
        }
        if !taken.samples.is_empty() {
            sounded = Instant::now();
        }
        left.extend_from_slice(&taken.samples);
        let ended = if let Some(why) = press.ended() {
            Some(why)
        } else if taken.total >= LIMIT {
            Some(Why::Limit)
        } else if taken.closed || sounded.elapsed() >= SILENT_DEVICE {
            Some(Why::Device)
        } else if looked.elapsed() >= LOOK {
            looked = Instant::now();
            away()
        } else {
            None
        };
        if let Some(why) = ended {
            close();
            break why;
        }
        // At most one step a turn: a press is noticed between steps, never after a long backlog.
        if left.len() >= STEP {
            let rest = left.split_off(STEP);
            take_in(&mut heard, session.push(&left));
            left = rest;
        }
        // By the clock: a microphone that paused does not stretch the minute.
        heard.sec = started.elapsed().as_secs().min((LIMIT / RATE) as u64) as u32;
        heard.level = taken.level;
        if heard != told {
            tell(&heard);
            told = heard.clone();
        }
    };
    // What came in between the last look and the closing.
    left.extend(feed.take(0, Duration::ZERO).samples);
    for step in left.chunks(STEP) {
        if press.cancel.load(Ordering::SeqCst) {
            return None;
        }
        take_in(&mut heard, session.push(step));
    }
    take_in(&mut heard, session.finish());
    if press.cancel.load(Ordering::SeqCst) {
        return None;
    }
    Some((why, heard.fixed))
}

fn take_in(heard: &mut Heard, events: Vec<Event>) {
    for event in events {
        match event {
            Event::Commit(words) => join(&mut heard.fixed, &words),
            Event::Partial { open, tail } => {
                heard.open.clear();
                join(&mut heard.open, &open);
                join(&mut heard.open, &tail);
            }
            // Only with a paragraph model, which the app does not carry.
            Event::Replace(_) | Event::Eou { .. } => {}
        }
    }
}

fn join(text: &mut String, words: &[Word]) {
    for word in words {
        if !text.is_empty() && !word.join {
            text.push(' ');
        }
        text.push_str(&word.text);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn word(text: &str, join: bool) -> Word {
        Word {
            text: text.into(),
            start: 0.0,
            end: 0.0,
            join,
        }
    }

    #[test]
    fn fixed_words_add_up_and_open_words_replace_each_other() {
        let mut heard = Heard::default();
        let open = |open: &[&str], tail: &[&str]| Event::Partial {
            open: open.iter().map(|w| word(w, false)).collect(),
            tail: tail.iter().map(|w| word(w, false)).collect(),
        };
        take_in(&mut heard, vec![open(&["내일"], &["아침"])]);
        assert_eq!(heard.open, "내일 아침");
        take_in(
            &mut heard,
            vec![
                Event::Commit(vec![word("내일", false), word("아침", false)]),
                open(&[], &[]),
            ],
        );
        assert_eq!(
            (heard.fixed.as_str(), heard.open.as_str()),
            ("내일 아침", "")
        );
        take_in(
            &mut heard,
            vec![Event::Commit(vec![word("회의", false), word("는", true)])],
        );
        assert_eq!(heard.fixed, "내일 아침 회의는");
    }

    /// The engine on the real model and recorded speech, through [`listen`] itself. The files are not in the repository
    /// (the model is the one the app downloads): name them and run it by hand.
    ///
    /// ```sh
    /// DICTATION_MODEL=<folder with ko.tzf and silero_vad.onnx> DICTATION_WAVS=<folder of 16 kHz mono WAV> \
    /// DICTATION_OUT=<file> cargo test --lib the_sentences -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "needs the downloaded model and recorded sentences"]
    fn the_sentences_come_out_as_measured() {
        let folder = |name: &str| PathBuf::from(std::env::var_os(name).expect(name));
        let model = folder("DICTATION_MODEL");
        let read = |name: &str| std::fs::read(model.join(name)).expect(name);
        let models = load(&read("ko.tzf"), &read("silero_vad.onnx"), "ko").expect("load");
        let mut wavs: Vec<_> = std::fs::read_dir(folder("DICTATION_WAVS"))
            .expect("DICTATION_WAVS")
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|e| e == "wav"))
            .collect();
        wavs.sort();
        let mut out = String::new();
        for path in wavs {
            let sound = super::super::mic::read_wav(&path).expect("wav");
            let feed = Feed::default();
            let press = Press::default();
            // The whole sentence and two quiet seconds, as in the first measurement.
            feed.push(&sound);
            feed.push(&vec![0.0; 2 * RATE]);
            press.end(Why::Done);
            let started = Instant::now();
            let (why, text) = listen(&models, "ko", &feed, &press, || None, || {}, |_| {})
                .expect("not cancelled");
            assert_eq!(why, Why::Done);
            out.push_str(&format!(
                "{}\t{:.2}\t{}\t0\t0\t0\t{text}\n",
                path.file_name().unwrap().to_string_lossy(),
                sound.len() as f32 / RATE as f32,
                started.elapsed().as_millis(),
            ));
        }
        std::fs::write(folder("DICTATION_OUT"), out).expect("DICTATION_OUT");
    }
}
