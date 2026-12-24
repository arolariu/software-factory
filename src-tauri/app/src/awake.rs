//! Keeps the computer awake while work runs on it. The screen can still turn off, and closing the lid
//! still sends it to sleep.

use std::{
    cell::RefCell,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use keepawake::KeepAwake;
use tauri::{AppHandle, Manager as _, Runtime};

use crate::{settings::SettingsStore, status::StatusBoard};

/// A request that lasts as long as it's held.
struct Awake<T> {
    held: Option<T>,
}

impl<T> Awake<T> {
    const NOTHING: Self = Self { held: None };

    /// Makes the request, unless it's held already, or lets go of it.
    fn update(&mut self, wanted: bool, hold: impl FnOnce() -> Option<T>) {
        if !wanted {
            self.held = None;
        } else if self.held.is_none() {
            self.held = hold();
        }
    }
}

thread_local! {
    /// Windows ties the request to the thread that made it, so only the main thread has one.
    static AWAKE: RefCell<Awake<KeepAwake>> = const { RefCell::new(Awake::NOTHING) };
}

/// Goes by what runs now and what the owner wants. Call this on the main thread.
pub fn follow<R: Runtime>(app: &AppHandle<R>) {
    let settings = app.try_state::<Arc<SettingsStore>>();
    let settings = settings.map(|settings| settings.get()).unwrap_or_default();
    let runs = app.state::<Arc<StatusBoard>>().local_sessions() > 0;
    AWAKE.with_borrow_mut(|awake| awake.update(settings.keep_awake && runs, hold));
}

fn hold() -> Option<KeepAwake> {
    static HAS_FAILED: AtomicBool = AtomicBool::new(false);

    let held = keepawake::Builder::default()
        .idle(true)
        .reason("A session is running")
        .app_name("Software Factory")
        .app_reverse_domain("dev.arolariu.softwarefactory")
        .create();
    // The app tries again with each status, and those come every minute.
    if let Err(error) = &held
        && !HAS_FAILED.swap(true, Ordering::Relaxed)
    {
        log::warn!("The computer may go to sleep during a session: {error}.");
    }
    held.ok()
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    #[test]
    fn holds_the_computer_awake_once_and_lets_go() {
        let requests = Cell::new(0);
        let hold = || {
            requests.set(requests.get() + 1);
            Some(())
        };
        let mut awake = Awake::NOTHING;
        awake.update(false, hold);
        assert_eq!(requests.get(), 0);
        awake.update(true, hold);
        awake.update(true, hold);
        assert_eq!(requests.get(), 1);
        awake.update(false, hold);
        assert!(awake.held.is_none());
        // One that failed is made again.
        awake.update(true, || None);
        awake.update(true, hold);
        assert_eq!(requests.get(), 2);
    }
}
