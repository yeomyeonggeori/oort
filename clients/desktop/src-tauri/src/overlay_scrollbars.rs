//! Overlay scrollbars for the whole app, whatever the system setting is (#8119).
//!
//! With a mouse connected, or with "Show scroll bars: Always", macOS picks the legacy scroller: a bar
//! that is always drawn and takes 15 points of every scrolling pane (17 when the binary is linked
//! against the macOS 27 SDK, measured with a bare `WKWebView`). The web layer cannot ask for the
//! overlay scroller: every CSS way to thin a legacy bar still reserves room for it.
//!
//! AppKit reads `AppleShowScrollBars` from the app's own defaults domain before the global one, and
//! WebKit follows `NSScroller.preferredScrollerStyle`, so writing the key there is enough. It must be
//! written, not registered: a registered default ranks below the global domain and would lose to
//! "Always". It touches this app only, and it must run before AppKit first asks for the style.

use objc2_foundation::{ns_string, NSUserDefaults};

pub fn prefer_overlay_scrollbars() {
    let defaults = NSUserDefaults::standardUserDefaults();
    // SAFETY: the value is an NSString, a property-list type.
    unsafe {
        defaults.setObject_forKey(
            Some(ns_string!("WhenScrolling")),
            ns_string!("AppleShowScrollBars"),
        );
    }
}
