//! The microphone of this Mac: whether the app may use it, opening it, and the reasons to close it.
//!
//! An `AudioQueue` of AudioToolbox brings 16 kHz mono samples straight into the [`Feed`]. No sound file is made and no
//! crate is added for it.

use super::ear::Why;
use super::feed::{Feed, RATE};
use block2::RcBlock;
use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::string::CFString;
use objc2::msg_send;
use objc2::runtime::{AnyClass, AnyObject, Bool};
use std::ffi::c_void;
use std::ptr::{null, null_mut};
use std::sync::{mpsc, Arc};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Allowed {
    Yes,
    No,
    NotAsked,
}

#[link(name = "AVFoundation", kind = "framework")]
extern "C" {
    static AVMediaTypeAudio: *const AnyObject;
}

fn capture_device() -> Option<&'static AnyClass> {
    AnyClass::get(c"AVCaptureDevice")
}

/// What the person decided in macOS's own prompt or in System Settings. Asks nothing.
pub fn allowed() -> Allowed {
    let Some(class) = capture_device() else {
        return Allowed::No;
    };
    // SAFETY: a class method that takes the media type constant and returns an NSInteger.
    let status: isize =
        unsafe { msg_send![class, authorizationStatusForMediaType: AVMediaTypeAudio] };
    match status {
        0 => Allowed::NotAsked,
        3 => Allowed::Yes,
        _ => Allowed::No,
    }
}

/// Puts up macOS's prompt once and waits for the answer. Call it off the main thread.
pub fn ask() -> bool {
    let Some(class) = capture_device() else {
        return false;
    };
    let (answer, answered) = mpsc::channel();
    let block = RcBlock::new(move |granted: Bool| {
        let _ = answer.send(granted.as_bool());
    });
    // SAFETY: the completion handler is a `void (^)(BOOL)` and is copied by the callee.
    unsafe {
        let _: () = msg_send![class, requestAccessForMediaType: AVMediaTypeAudio, completionHandler: &*block];
    }
    answered.recv().unwrap_or(false)
}

/// System Settings › Privacy & Security › Microphone. A fixed address: nothing comes from the page.
pub fn open_settings() {
    let _ = std::process::Command::new("/usr/bin/open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
        .status();
}

// ---- AudioToolbox -------------------------------------------------------------------------------------------------

#[repr(C)]
#[derive(Clone, Copy, Default, PartialEq, Debug)]
struct Format {
    sample_rate: f64,
    format_id: u32,
    format_flags: u32,
    bytes_per_packet: u32,
    frames_per_packet: u32,
    bytes_per_frame: u32,
    channels_per_frame: u32,
    bits_per_channel: u32,
    reserved: u32,
}

/// 16 kHz, one channel, native-endian packed 32-bit float: what the engine takes.
const WANTED: Format = Format {
    sample_rate: RATE as f64,
    format_id: u32::from_be_bytes(*b"lpcm"),
    // kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked
    format_flags: 1 | 8,
    bytes_per_packet: 4,
    frames_per_packet: 1,
    bytes_per_frame: 4,
    channels_per_frame: 1,
    bits_per_channel: 32,
    reserved: 0,
};

#[repr(C)]
struct Buffer {
    capacity: u32,
    data: *mut c_void,
    size: u32,
    user_data: *mut c_void,
    packet_capacity: u32,
    packets: *mut c_void,
    packet_count: u32,
}

type Queue = *mut c_void;
type OnBuffer = extern "C" fn(*mut c_void, Queue, *mut Buffer, *const c_void, u32, *const c_void);

#[link(name = "AudioToolbox", kind = "framework")]
extern "C" {
    fn AudioQueueNewInput(
        format: *const Format,
        callback: OnBuffer,
        user_data: *mut c_void,
        run_loop: *const c_void,
        mode: *const c_void,
        flags: u32,
        queue: *mut Queue,
    ) -> i32;
    fn AudioQueueAllocateBuffer(queue: Queue, size: u32, buffer: *mut *mut Buffer) -> i32;
    fn AudioQueueEnqueueBuffer(
        queue: Queue,
        buffer: *mut Buffer,
        count: u32,
        packets: *const c_void,
    ) -> i32;
    fn AudioQueueStart(queue: Queue, at: *const c_void) -> i32;
    fn AudioQueueStop(queue: Queue, now: u8) -> i32;
    fn AudioQueueDispose(queue: Queue, now: u8) -> i32;
    fn AudioQueueGetProperty(queue: Queue, id: u32, data: *mut c_void, size: *mut u32) -> i32;
}

/// 0.05 s a buffer, so the bars move with the voice.
const BUFFER_BYTES: u32 = (RATE / 20 * 4) as u32;
const BUFFERS: usize = 4;

extern "C" fn on_buffer(
    user_data: *mut c_void,
    queue: Queue,
    buffer: *mut Buffer,
    _at: *const c_void,
    _count: u32,
    _packets: *const c_void,
) {
    // SAFETY: `user_data` is the `Feed` the `Mic` keeps alive until the queue is disposed of, and the queue hands a
    // buffer it filled with `size` bytes of the format checked in `open` (4-byte floats, allocated by the queue).
    unsafe {
        let feed = &*(user_data as *const Feed);
        let count = (*buffer).size as usize / 4;
        if count > 0 {
            feed.push(std::slice::from_raw_parts(
                (*buffer).data as *const f32,
                count,
            ));
        }
        // Fails once the queue is stopping; there is nothing to do about it then.
        let _ = AudioQueueEnqueueBuffer(queue, buffer, 0, null());
    }
}

/// An open microphone. Dropping it closes it.
pub struct Mic {
    queue: Queue,
    device: u32,
    /// What the queue's callback writes into. Given up only after the queue is gone.
    feed: Arc<Feed>,
}

// SAFETY: the queue is used from one thread at a time (`Mic` is neither `Sync` nor cloned), and AudioToolbox lets any
// thread stop and dispose of a queue.
unsafe impl Send for Mic {}

impl Mic {
    /// Opens the input device the Mac uses now. The caller has checked [`allowed`].
    pub fn open(feed: Arc<Feed>) -> Result<Mic, &'static str> {
        let mut mic = Mic {
            queue: null_mut(),
            device: input_device().ok_or("no input device")?,
            feed,
        };
        // SAFETY: plain C calls on a queue this function made; every result is checked, and an early return drops
        // `mic`, which disposes of the queue.
        unsafe {
            let user_data = Arc::as_ptr(&mic.feed) as *mut c_void;
            if AudioQueueNewInput(
                &WANTED,
                on_buffer,
                user_data,
                null(),
                null(),
                0,
                &mut mic.queue,
            ) != 0
            {
                mic.queue = null_mut();
                return Err("no input queue");
            }
            // kAudioQueueProperty_StreamDescription: the samples are read as this format, so it has to be this format.
            let mut got = Format::default();
            let mut size = size_of::<Format>() as u32;
            let read = AudioQueueGetProperty(
                mic.queue,
                u32::from_be_bytes(*b"aqft"),
                (&raw mut got).cast(),
                &mut size,
            );
            if read != 0 || got != WANTED {
                return Err("another format");
            }
            for _ in 0..BUFFERS {
                let mut buffer = null_mut();
                if AudioQueueAllocateBuffer(mic.queue, BUFFER_BYTES, &mut buffer) != 0
                    || AudioQueueEnqueueBuffer(mic.queue, buffer, 0, null()) != 0
                {
                    return Err("no buffer");
                }
            }
            if AudioQueueStart(mic.queue, null()) != 0 {
                return Err("the microphone did not start");
            }
        }
        Ok(mic)
    }
}

impl Drop for Mic {
    fn drop(&mut self) {
        // First: a buffer that is still on its way is not taken.
        self.feed.close();
        if !self.queue.is_null() {
            // SAFETY: both are synchronous with a true second argument, so no callback runs after them and the feed may go.
            unsafe {
                AudioQueueStop(self.queue, 1);
                AudioQueueDispose(self.queue, 1);
            }
        }
    }
}

// ---- reasons to close it --------------------------------------------------------------------------------------------

#[repr(C)]
struct Address {
    selector: u32,
    scope: u32,
    element: u32,
}

#[link(name = "CoreAudio", kind = "framework")]
extern "C" {
    fn AudioObjectGetPropertyData(
        object: u32,
        address: *const Address,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
        data: *mut c_void,
    ) -> i32;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
}

/// The input device chosen on this Mac now. Plugging a headset in or out changes it.
fn input_device() -> Option<u32> {
    let address = Address {
        selector: u32::from_be_bytes(*b"dIn "),
        scope: u32::from_be_bytes(*b"glob"),
        element: 0,
    };
    let (mut id, mut size) = (0u32, 4u32);
    // SAFETY: reads one AudioDeviceID of the system object (1) into a u32.
    let read = unsafe {
        AudioObjectGetPropertyData(1, &address, 0, null(), &mut size, (&raw mut id).cast())
    };
    (read == 0 && id != 0).then_some(id)
}

/// True while the lock screen is up. No session to ask (nobody is at this Mac) counts as locked.
fn locked() -> bool {
    // SAFETY: a copy rule: the dictionary, when there is one, is ours to release.
    let session = unsafe { CGSessionCopyCurrentDictionary() };
    if session.is_null() {
        return true;
    }
    // SAFETY: non-null, checked above.
    let session: CFDictionary<CFString, CFType> =
        unsafe { TCFType::wrap_under_create_rule(session) };
    session
        .find(CFString::from_static_string("CGSSessionScreenIsLocked"))
        .and_then(|value| value.downcast::<CFBoolean>())
        .is_some_and(bool::from)
}

impl Mic {
    pub fn device(&self) -> u32 {
        self.device
    }
}

pub fn away(device: Option<u32>) -> Option<Why> {
    if locked() {
        return Some(Why::Away);
    }
    (device.is_some() && input_device() != device).then_some(Why::Device)
}

// ---- a recorded sentence in the microphone's place (test builds only) ------------------------------------------------

/// 16 kHz mono 16-bit WAV.
#[cfg(any(test, feature = "e2e"))]
pub fn read_wav(path: &std::path::Path) -> std::io::Result<Vec<f32>> {
    let bytes = std::fs::read(path)?;
    let mut at = 12;
    while at + 8 <= bytes.len() {
        let size = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
        if &bytes[at..at + 4] == b"data" {
            let end = (at + 8 + size).min(bytes.len());
            return Ok(bytes[at + 8..end]
                .chunks_exact(2)
                .map(|s| i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0)
                .collect());
        }
        at += 8 + size + (size & 1);
    }
    Err(std::io::ErrorKind::InvalidData.into())
}

/// Feeds a recorded sentence at the speed it was spoken, then quiet, until the feed is closed.
#[cfg(any(test, feature = "e2e"))]
pub fn play(path: &std::path::Path, feed: Arc<Feed>) -> std::io::Result<()> {
    let sound = read_wav(path)?;
    std::thread::spawn(move || {
        let step = RATE / 20;
        let quiet = vec![0.0; step];
        let started = std::time::Instant::now();
        for turn in 0..(super::feed::LIMIT / step) as u32 {
            let at = turn as usize * step;
            let piece = sound
                .get(at..(at + step).min(sound.len()))
                .filter(|p| !p.is_empty());
            feed.push(piece.unwrap_or(&quiet));
            if feed.is_closed() {
                return;
            }
            let next = started + std::time::Duration::from_millis(50) * (turn + 1);
            std::thread::sleep(next.saturating_duration_since(std::time::Instant::now()));
        }
    });
    Ok(())
}
