//! The page the window starts on. It says that the app is starting, or what keeps it from starting. It
//! comes with the app and shows nobody else's text, so it's the only page that may call the app.

use std::{
    mem,
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, TryLockError},
    thread,
    time::Duration,
};

use tauri::{AppHandle, Manager as _, Runtime};
use url::{Position, Url};

use crate::{issue::StartupIssue, logging, window::MAIN};

/// Where Tauri serves the pages that come with the app.
pub const ADDRESS: &str = if cfg!(windows) {
    "http://tauri.localhost/"
} else {
    "tauri://localhost/"
};

/// Whether this page came with the app.
pub fn is_start_screen(url: &Url) -> bool {
    matches!(
        &url[..Position::BeforePath],
        "tauri://localhost" | "http://tauri.localhost"
    )
}

/// The page can call these three. Nothing in them comes from the page.
#[tauri::command]
pub fn retry<R: Runtime>(app: AppHandle<R>) {
    // On Windows, a command that waits for a window would wait forever.
    thread::spawn(move || crate::try_again(&app));
}

#[tauri::command(async)]
pub fn show_logs<R: Runtime>(app: AppHandle<R>) {
    logging::show_logs(&app);
}

#[tauri::command]
pub fn quit<R: Runtime>(app: AppHandle<R>) {
    app.exit(0);
}

/// Tells the page what keeps the app from starting, or that it's starting if nothing does.
pub fn start_script(problem: Option<&str>) -> String {
    let problem = serde_json::json!(problem);
    format!("window.startScreen?.show({problem})")
}

/// Shows what keeps the app from starting, or with None, that it's starting.
pub fn show<R: Runtime>(app: &AppHandle<R>, problem: Option<StartupIssue>) {
    if let Some(issue) = problem {
        log::error!("The app can't start: {issue:?}.");
    }
    let script = app.state::<Arc<StartScreen>>().set(problem);
    if let (Some(script), Some(window)) = (script, app.get_webview_window(MAIN)) {
        let _ = window.eval(script);
    }
}

/// Says that the window couldn't go to the portal.
pub fn show_portal_problem<R: Runtime>(app: &AppHandle<R>, error: &tauri::Error) {
    log::error!("The window can't open the portal: {error}.");
    show(app, Some(StartupIssue::Window));
}

/// What the page says, and whether the window still shows it.
#[derive(Default)]
pub struct StartScreen {
    state: Mutex<State>,
    changed: Condvar,
    trying: Mutex<()>,
}

#[derive(Default)]
struct State {
    /// What keeps the app from starting. None while it starts.
    problem: Option<StartupIssue>,
    /// The page is on its way into the window.
    is_loading: bool,
    /// The window has gone to the portal. It never comes back.
    has_left: bool,
    /// The window closes, and another one opens in its place.
    is_replacing: bool,
}

impl StartScreen {
    /// A window opens on this page, or on a blank one.
    pub fn window_opens(&self, on_this_page: bool) {
        let mut state = self.state();
        state.is_loading = on_this_page;
        state.has_left = false;
    }

    pub fn page_started(&self) {
        self.state().is_loading = true;
    }

    /// The page can take scripts from now on. Returns the one that says how things stand.
    pub fn page_finished(&self) -> String {
        let mut state = self.state();
        state.is_loading = false;
        self.changed.notify_all();
        start_script(state.problem.map(StartupIssue::message))
    }

    /// Waits while the page loads, up to this limit. False if it still loads then.
    pub fn wait_until_loaded(&self, limit: Duration) -> bool {
        let (state, _) = self
            .changed
            .wait_timeout_while(self.state(), limit, |state| state.is_loading)
            .unwrap_or_else(PoisonError::into_inner);
        !state.is_loading
    }

    pub fn has_left(&self) -> bool {
        self.state().has_left
    }

    /// The window goes to the portal. False if it went there before.
    pub fn leave(&self) -> bool {
        !mem::replace(&mut self.state().has_left, true)
    }

    /// Keeps the problem for the page. Returns the script that shows it, unless the page is gone.
    fn set(&self, problem: Option<StartupIssue>) -> Option<String> {
        let mut state = self.state();
        state.problem = problem;
        (!state.has_left).then(|| start_script(problem.map(StartupIssue::message)))
    }

    pub fn is_replacing(&self) -> bool {
        self.state().is_replacing
    }

    pub fn set_replacing(&self, is_replacing: bool) {
        self.state().is_replacing = is_replacing;
    }

    /// Lets one try through at a time. None: one is under way.
    pub fn try_alone(&self) -> Option<MutexGuard<'_, ()>> {
        match self.trying.try_lock() {
            Ok(alone) => Some(alone),
            Err(TryLockError::Poisoned(alone)) => Some(alone.into_inner()),
            Err(TryLockError::WouldBlock) => None,
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        // Nothing panics while it holds the lock.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use std::{thread, time::Instant};

    use super::*;

    #[test]
    fn a_problem_is_passed_as_text() {
        assert_eq!(start_script(None), "window.startScreen?.show(null)");
        assert_eq!(
            start_script(Some("a\"b")),
            r#"window.startScreen?.show("a\"b")"#
        );
    }

    #[test]
    fn only_the_pages_that_come_with_the_app_count() {
        assert!(is_start_screen(&ADDRESS.parse().unwrap()));
        for (address, ours) in [
            ("tauri://localhost/index.html", true),
            ("http://tauri.localhost/index.html", true),
            ("http://tauri.localhost:9/", false),
            ("http://owner@tauri.localhost/", false),
            ("https://tauri.localhost/", false),
            ("http://127.0.0.1:27419/index.html", false),
            ("about:blank", false),
        ] {
            assert_eq!(
                is_start_screen(&address.parse().unwrap()),
                ours,
                "{address}"
            );
        }
    }

    /// The page shows the first sentence as a heading, and the rest below it.
    #[test]
    fn every_problem_begins_with_what_is_wrong_and_goes_on_with_what_to_do() {
        for issue in [
            StartupIssue::AlreadyRunning,
            StartupIssue::DataDirectory,
            StartupIssue::Owner,
            StartupIssue::Vault,
            StartupIssue::UpgradeBlocked,
            StartupIssue::CredentialCleanup,
            StartupIssue::Runtime,
            StartupIssue::RuntimeExited,
            StartupIssue::Unknown,
            StartupIssue::Window,
        ] {
            let (heading, rest) = issue.message().split_once(". ").unwrap();
            assert!(heading.len() < 90, "{heading}");
            assert!(rest.ends_with('.'), "{rest}");
        }
    }

    #[test]
    fn a_page_that_loads_late_still_hears_the_latest() {
        let start = StartScreen::default();
        start.window_opens(true);
        let vault = start_script(Some(StartupIssue::Vault.message()));
        assert_eq!(start.set(Some(StartupIssue::Vault)), Some(vault.clone()));
        assert_eq!(start.page_finished(), vault);
        assert_eq!(start.set(None), Some(start_script(None)));
        assert_eq!(start.page_finished(), start_script(None));
    }

    #[test]
    fn the_window_leaves_once_and_the_portal_hears_nothing() {
        let start = StartScreen::default();
        start.window_opens(true);
        assert!(!start.has_left());
        assert!(start.leave());
        assert!(!start.leave());
        assert!(start.has_left());
        assert_eq!(start.set(Some(StartupIssue::Vault)), None);
        // Another window starts here again.
        start.window_opens(true);
        assert!(!start.has_left());
    }

    #[test]
    fn leaving_waits_for_the_page_but_not_forever() {
        const LONG: Duration = Duration::from_secs(30);
        let start = Arc::new(StartScreen::default());
        let began = Instant::now();
        // A blank window has nothing to load.
        start.window_opens(false);
        assert!(start.wait_until_loaded(LONG));

        start.window_opens(true);
        for _ in ["at first", "after a reload"] {
            assert!(!start.wait_until_loaded(Duration::from_millis(1)));
            let page = Arc::clone(&start);
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(20));
                page.page_finished();
            });
            assert!(start.wait_until_loaded(LONG));
            start.page_started();
        }
        assert!(began.elapsed() < LONG);
    }
}
