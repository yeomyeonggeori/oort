//! The moments the microphone closes at once: the window is put away, the screen locks, the Mac sleeps or changes hands,
//! the input device changes (ADR-0232 D4 · 증보 2). macOS tells them as they happen. The listening thread looks at the
//! same things twice a second as well, for a moment that came without a word.

use super::Dictation;
use block2::RcBlock;
use core_foundation::base::TCFType;
use core_foundation::string::CFString;
use core_foundation_sys::dictionary::CFDictionaryRef;
use core_foundation_sys::notification_center::{
    CFNotificationCenterAddObserver, CFNotificationCenterGetDistributedCenter,
    CFNotificationCenterRef, CFNotificationName,
    CFNotificationSuspensionBehaviorDeliverImmediately,
};
use objc2::runtime::{AnyClass, AnyObject};
use objc2::{class, msg_send};
use objc2_foundation::NSString;
use std::ffi::c_void;
use std::ptr::null;
use tauri::{AppHandle, Manager, Runtime};

/// The app was hidden (Cmd+H) or its window went to the Dock. The red button calls [`Dictation::leave`] itself.
pub const PUT_AWAY: [&str; 2] = [
    "NSApplicationDidHideNotification",
    "NSWindowDidMiniaturizeNotification",
];
/// The Mac goes to sleep, its screens do, or another person's session takes over.
pub const LEFT: [&str; 3] = [
    "NSWorkspaceWillSleepNotification",
    "NSWorkspaceScreensDidSleepNotification",
    "NSWorkspaceSessionDidResignActiveNotification",
];
const LOCKED: &str = "com.apple.screenIsLocked";

/// Starts hearing about them, for as long as the app runs. Once, on the main thread (`setup`).
pub fn watch<R: Runtime>(app: &AppHandle<R>) {
    let leave = |app: &AppHandle<R>| {
        let app = app.clone();
        move || {
            if let Some(dictation) = app.try_state::<Dictation>() {
                dictation.leave();
            }
        }
    };
    // SAFETY: both class methods return a shared object that lives as long as the process, or nil.
    let (here, mac): (*mut AnyObject, *mut AnyObject) = unsafe {
        let here = msg_send![class!(NSNotificationCenter), defaultCenter];
        let mac = match AnyClass::get(c"NSWorkspace") {
            Some(class) => {
                let workspace: *mut AnyObject = msg_send![class, sharedWorkspace];
                msg_send![workspace, notificationCenter]
            }
            None => std::ptr::null_mut(),
        };
        (here, mac)
    };
    for name in PUT_AWAY {
        observe(here, name, leave(app));
    }
    for name in LEFT {
        observe(mac, name, leave(app));
    }
    locked(Box::new(leave(app)));
    let device = app.clone();
    input_changed(move || {
        if let Some(dictation) = device.try_state::<Dictation>() {
            dictation.device_changed();
        }
    });
}

fn observe(center: *mut AnyObject, name: &str, then: impl Fn() + 'static) {
    if center.is_null() {
        return;
    }
    let name = NSString::from_str(name);
    let block = RcBlock::new(move |_note: *mut AnyObject| then());
    // SAFETY: `addObserverForName:object:queue:usingBlock:` with a `void (^)(NSNotification *)`, which the center copies.
    // It keeps the observer it returns until it is removed, and this one never is.
    unsafe {
        let _: *mut AnyObject = msg_send![
            center,
            addObserverForName: &*name,
            object: null::<AnyObject>(),
            queue: null::<AnyObject>(),
            usingBlock: &*block
        ];
    }
}

type Then = Box<dyn Fn()>;

extern "C" fn on_locked(
    _: CFNotificationCenterRef,
    then: *mut c_void,
    _: CFNotificationName,
    _: *const c_void,
    _: CFDictionaryRef,
) {
    // SAFETY: the pointer `locked` handed over, never freed. It is called on the main run loop, where it was made.
    unsafe { (*(then as *const Then))() }
}

/// macOS tells every app about the lock screen. Handed over at once, also while this app is not the one in front.
fn locked(then: Then) {
    let name = CFString::from_static_string(LOCKED);
    // SAFETY: a plain C call; the closure is given up for the life of the process.
    unsafe {
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDistributedCenter(),
            Box::into_raw(Box::new(then)).cast(),
            on_locked,
            name.as_concrete_TypeRef(),
            null(),
            CFNotificationSuspensionBehaviorDeliverImmediately,
        );
    }
}

#[link(name = "CoreAudio", kind = "framework")]
extern "C" {
    fn AudioObjectAddPropertyListenerBlock(
        object: u32,
        address: *const super::mic::Address,
        queue: *mut c_void,
        block: *const c_void,
    ) -> i32;
}

extern "C" {
    fn dispatch_get_global_queue(class: isize, flags: usize) -> *mut c_void;
}

fn input_changed(then: impl Fn() + Send + Sync + 'static) {
    let block = RcBlock::new(move |_count: u32, _addresses: *const c_void| then());
    // SAFETY: the system object (1), a `void (^)(UInt32, const AudioObjectPropertyAddress *)` that CoreAudio copies, and a
    // queue that lives as long as the process. The closure may run on any thread.
    unsafe {
        AudioObjectAddPropertyListenerBlock(
            1,
            &super::mic::INPUT,
            dispatch_get_global_queue(0, 0),
            (&raw const *block).cast(),
        );
    }
}

/// Says one of the names of this process's own two centers, as macOS would.
#[cfg(test)]
pub fn say(name: &str) {
    // SAFETY: as in `watch`; `postNotificationName:object:` reaches observers in this process only.
    unsafe {
        let center: *mut AnyObject = if PUT_AWAY.contains(&name) {
            msg_send![class!(NSNotificationCenter), defaultCenter]
        } else {
            let workspace: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
            msg_send![workspace, notificationCenter]
        };
        let _: () = msg_send![center, postNotificationName: &*NSString::from_str(name), object: null::<AnyObject>()];
    }
}
