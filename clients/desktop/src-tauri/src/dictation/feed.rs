//! The sound of one press, between the microphone and the engine: in memory only, never on disk.
//!
//! The microphone's own thread puts samples in, the listening thread takes them out. Nothing goes in once it is
//! closed, and no more than [`LIMIT`] ever does.

use std::sync::{Condvar, Mutex};
use std::time::Duration;

pub const RATE: usize = 16_000;
/// One press hears at most 60 seconds (ADR-0232 증보 2, 1).
pub const LIMIT: usize = 60 * RATE;

#[derive(Default)]
struct Sound {
    samples: Vec<f32>,
    /// Samples taken in since the start, those handed on included.
    total: usize,
    level: u8,
    closed: bool,
}

#[derive(Default)]
pub struct Feed {
    sound: Mutex<Sound>,
    more: Condvar,
    shut: Condvar,
}

/// What the listening thread finds when it looks.
pub struct Taken {
    pub samples: Vec<f32>,
    pub total: usize,
    pub level: u8,
    pub closed: bool,
}

impl Feed {
    pub fn push(&self, samples: &[f32]) {
        let mut sound = self.sound.lock().unwrap_or_else(|e| e.into_inner());
        if sound.closed {
            return;
        }
        let room = LIMIT - sound.total;
        let kept = &samples[..samples.len().min(room)];
        sound.samples.extend_from_slice(kept);
        sound.total += kept.len();
        sound.level = level(kept);
        drop(sound);
        self.more.notify_one();
    }

    /// No sample goes in after this. What was said before it stays to be recognised.
    pub fn close(&self) {
        self.sound.lock().unwrap_or_else(|e| e.into_inner()).closed = true;
        self.more.notify_one();
        self.shut.notify_all();
    }

    /// Waits for the closing, by the clock and not by how much sound came. `false`: the time is up and it is open.
    pub fn closed_within(&self, limit: Duration) -> bool {
        let sound = self.sound.lock().unwrap_or_else(|e| e.into_inner());
        self.shut
            .wait_timeout_while(sound, limit, |s| !s.closed)
            .unwrap_or_else(|e| e.into_inner())
            .0
            .closed
    }

    #[cfg(any(test, feature = "e2e"))]
    pub fn is_closed(&self) -> bool {
        self.sound.lock().unwrap_or_else(|e| e.into_inner()).closed
    }

    /// Everything that came in since the last look, after waiting at most `wait` for at least `want` samples.
    pub fn take(&self, want: usize, wait: Duration) -> Taken {
        let sound = self.sound.lock().unwrap_or_else(|e| e.into_inner());
        let (mut sound, _) = self
            .more
            .wait_timeout_while(sound, wait, |s| !s.closed && s.samples.len() < want)
            .unwrap_or_else(|e| e.into_inner());
        Taken {
            samples: std::mem::take(&mut sound.samples),
            total: sound.total,
            level: sound.level,
            closed: sound.closed,
        }
    }
}

/// How loud the last piece was, in ten steps (0 quiet, 9 loud). The page draws its bars from this number; the sound
/// itself never leaves the app's own process.
fn level(samples: &[f32]) -> u8 {
    if samples.is_empty() {
        return 0;
    }
    let power = samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32;
    // -50 dB and below is a quiet room, -14 dB and above is loud speech into the microphone.
    let db = 10.0 * power.max(1e-10).log10();
    (((db + 50.0) / 4.0).clamp(0.0, 9.0)) as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_goes_in_after_it_is_closed_and_what_was_said_stays() {
        let feed = Feed::default();
        feed.push(&[0.1; 100]);
        feed.close();
        feed.push(&[0.1; 100]);
        let taken = feed.take(1, Duration::ZERO);
        assert_eq!(
            (taken.samples.len(), taken.total, taken.closed),
            (100, 100, true)
        );
    }

    #[test]
    fn one_press_hears_sixty_seconds_and_not_a_sample_more() {
        let feed = Feed::default();
        for _ in 0..61 {
            feed.push(&[0.0; RATE]);
        }
        let taken = feed.take(1, Duration::ZERO);
        assert_eq!((taken.samples.len(), taken.total), (LIMIT, LIMIT));
    }

    #[test]
    fn the_level_is_one_of_ten_steps() {
        assert_eq!(level(&[]), 0);
        assert_eq!(level(&[0.0; 100]), 0);
        assert_eq!(level(&[1.0; 100]), 9);
        let talk = level(&[0.05; 100]);
        assert!((1..9).contains(&talk), "{talk}");
    }
}
