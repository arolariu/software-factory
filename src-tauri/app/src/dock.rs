//! The Dock on macOS: the count on the app's icon, and **Quit** in its menu. That ends an app on the
//! spot, unless the app's delegate objects. The runtime's delegate doesn't, so this adds the answer to
//! it.

use std::{
    mem, ptr,
    sync::{Arc, OnceLock},
};

use objc2::{
    MainThreadMarker,
    ffi::class_addMethod,
    msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Imp, Sel},
    sel,
};
use objc2_app_kit::{NSApplication, NSApplicationTerminateReply};
use objc2_foundation::{NSAppleEventDescriptor, NSAppleEventManager, NSString};
use tauri::{AppHandle, Manager as _, Runtime};

use crate::{adapter::DesktopAdapter, quit};

/// Asks the owner in the app's own way. Returns false if the app is stopping already.
static TAKE_OVER: OnceLock<Box<dyn Fn() -> bool + Send + Sync>> = OnceLock::new();
/// Says why an app has to quit, if the system wants it to (`kAEQuitReason`).
const QUIT_REASON: u32 = u32::from_be_bytes(*b"why?");

/// Shows on the app's icon how much waits. A window could do that too, but the app may not have one.
/// Call this on the main thread.
pub fn show_count(waiting: u32) {
    if let Some(main_thread) = MainThreadMarker::new() {
        let label = (waiting > 0).then(|| NSString::from_str(&waiting.to_string()));
        let app = NSApplication::sharedApplication(main_thread);
        app.dockTile().setBadgeLabel(label.as_deref());
    }
}

type ShouldTerminate =
    extern "C-unwind" fn(&AnyObject, Sel, Option<&AnyObject>) -> NSApplicationTerminateReply;

/// Lets the app ask before **Quit** in the Dock ends it. Call this on the main thread.
pub fn ask_before_quitting<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    let _ = TAKE_OVER.set(Box::new(move || {
        let stopping = handle.state::<Arc<DesktopAdapter>>().is_stopped();
        if !stopping {
            quit::request_quit(&handle);
        }
        !stopping
    }));
    let delegate = MainThreadMarker::new()
        .and_then(|main_thread| NSApplication::sharedApplication(main_thread).delegate());
    let is_added = delegate.is_some_and(|delegate| {
        // SAFETY: Every object answers `class`.
        let class: &AnyClass = unsafe { msg_send![&*delegate, class] };
        // SAFETY: `should_terminate` takes and returns what AppKit expects of this method, and that's
        // what its types say: an unsigned integer from an object, a selector and an object. A method
        // that the class already has stays as it is.
        unsafe {
            class_addMethod(
                ptr::from_ref(class).cast_mut(),
                sel!(applicationShouldTerminate:),
                mem::transmute::<ShouldTerminate, Imp>(should_terminate),
                c"Q@:@".as_ptr(),
            )
        }
        .as_bool()
    });
    if !is_added {
        log::warn!("The app can't ask before Quit in the Dock ends it.");
    }
}

extern "C-unwind" fn should_terminate(
    _: &AnyObject,
    _: Sel,
    _: Option<&AnyObject>,
) -> NSApplicationTerminateReply {
    let event = NSAppleEventManager::sharedAppleEventManager().currentAppleEvent();
    let reason = event.and_then(|event| -> Option<Retained<NSAppleEventDescriptor>> {
        // SAFETY: The method takes a four-letter code and returns a descriptor or nil.
        unsafe { msg_send![&*event, attributeDescriptorForKeyword: QUIT_REASON] }
    });
    // With a reason, the computer shuts down or its owner signs out. The app mustn't be in the way.
    if reason.is_none() && TAKE_OVER.get().is_some_and(|take_over| take_over()) {
        NSApplicationTerminateReply::TerminateCancel
    } else {
        NSApplicationTerminateReply::TerminateNow
    }
}
