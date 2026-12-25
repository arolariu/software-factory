//! Events for the portal's page: where they wait for it, and where they arrive in it.

use std::{
    mem,
    sync::{
        Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
};

use factory_desktop_protocol::{PageEvent, Platform, write};

pub const PLATFORM: Platform = if cfg!(target_os = "windows") {
    Platform::Windows
} else if cfg!(target_os = "macos") {
    Platform::Macos
} else {
    Platform::Linux
};

/// Defines `window.__factoryDesktop`, which `src/web/shell/desktop.ts` reads. Events collect there
/// until the portal listens. The first one says that this is the app, and on which system.
///
/// Anything in the page can change it, so the app must not rely on it.
pub fn receiver_script() -> String {
    let host = write(&PageEvent::Host { platform: PLATFORM });
    format!(
        r#"window.__factoryDesktop = {{
    events: [{host}],
    receive(message) {{
      this.events.push(message);
      window.dispatchEvent(new Event("factory-desktop"));
    }},
    drafts: null,
  }};"#
    )
}

/// Holds events until the page can take them. A page that's still loading would lose them.
#[derive(Default)]
pub struct PageEvents {
    state: Mutex<State>,
    is_in_front: AtomicBool,
}

#[derive(Default)]
struct State {
    ready: bool,
    /// Counts the pages.
    number: u64,
    waiting: Vec<String>,
}

impl PageEvents {
    /// Whether the owner is looking at the page. The window reports it, because asking the window would
    /// wait for it.
    pub fn is_in_front(&self) -> bool {
        self.is_in_front.load(Ordering::Relaxed)
    }

    pub fn set_in_front(&self, is_in_front: bool) {
        self.is_in_front.store(is_in_front, Ordering::Relaxed);
    }

    /// Another page is loading, or this one is gone. It can't take events yet. Returns its number.
    pub fn page_started(&self) -> u64 {
        let mut state = self.state();
        state.ready = false;
        state.number += 1;
        state.number
    }

    #[cfg(any(target_os = "macos", all(test, windows)))]
    pub fn is_ready(&self) -> bool {
        self.state().ready
    }

    /// Whether a page that came after this one can take events.
    pub fn is_past(&self, number: u64) -> bool {
        let state = self.state();
        state.ready && state.number > number
    }

    /// The page can take events from now on. Returns the scripts for those that waited, in order.
    pub fn page_finished(&self) -> Vec<String> {
        let mut state = self.state();
        state.ready = true;
        mem::take(&mut state.waiting)
    }

    /// Returns the script that hands the page an event, or `None` if the event has to wait.
    pub fn deliver(&self, event: &PageEvent) -> Option<String> {
        let script = format!("window.__factoryDesktop?.receive({})", write(event));
        let mut state = self.state();
        if state.ready {
            return Some(script);
        }
        state.waiting.push(script);
        None
    }

    fn state(&self) -> MutexGuard<'_, State> {
        // Nothing panics while it holds the lock.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_wait_for_a_page_and_arrive_once() {
        let events = PageEvents::default();
        let open = PageEvent::Open {
            href: "/runs/3f".to_string().try_into().unwrap(),
        };
        assert_eq!(events.deliver(&open), None);
        events.page_started();
        let scripts = events.page_finished();
        assert_eq!(scripts.len(), 1);
        assert!(scripts[0].contains(r#"{"v":1,"type":"open","data":{"href":"/runs/3f"}}"#));
        assert!(events.page_finished().is_empty());
        assert!(events.deliver(&open).is_some());
        events.page_started();
        assert_eq!(events.deliver(&open), None);
    }
}
