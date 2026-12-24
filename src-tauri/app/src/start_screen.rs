//! The page the window starts on. It says that the app is starting, or what keeps it from starting. It
//! comes with the app and shows nobody else's text, so it's the only page that may call the app.

use std::{
    mem,
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, TryLockError},
    thread,
    time::Duration,
};

use tauri::{AppHandle, Manager as _, Runtime, WebviewWindow, ipc::Invoke};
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

/// Refuses all commands once the portal is in the window. Tauri can't always tell who's asking: on
/// Windows its script also runs in frames, and any port of `tauri.localhost` passes for this page.
pub fn only_here<R: Runtime>(
    commands: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |call| {
        let webview = call.message.webview_ref();
        if webview.state::<Arc<StartScreen>>().has_left() {
            call.resolver
                .reject("Only the start screen can call the app.");
            return true;
        }
        commands(call)
    }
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
    let start = app.state::<Arc<StartScreen>>();
    let script = start.set(problem);
    if let (Some(script), Some(window)) = (script, app.get_webview_window(MAIN)) {
        if start.is_blank() {
            load(&window);
        } else {
            let _ = window.eval(script);
        }
    }
}

/// Puts the page into a blank window. Once it has loaded, it hears how things stand.
pub fn load<R: Runtime>(window: &WebviewWindow<R>) {
    window.state::<Arc<StartScreen>>().page_started(true);
    let _ = window.navigate(ADDRESS.parse().expect("this address is valid"));
}

/// Says that the window couldn't go to the portal.
pub fn show_portal_problem<R: Runtime>(app: &AppHandle<R>, error: &tauri::Error) {
    log::error!("The window can't open the portal: {error}.");
    show(app, Some(StartupIssue::Window));
}

/// What the page says, and how far the window is on its way to the portal.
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
    page: Page,
    /// The portal is on its way into the window. A reload can still end that.
    is_leaving: bool,
    /// The portal is in the window. It never comes back.
    has_left: bool,
    /// The window closes, and another one opens in its place.
    is_replacing: bool,
}

/// What's in the window before the portal is.
#[derive(Clone, Copy, Default, Eq, PartialEq)]
enum Page {
    /// Nothing, or another page.
    #[default]
    Blank,
    /// The start screen is on its way.
    Loading,
    /// The start screen. It can take scripts.
    Here,
}

impl StartScreen {
    /// A window opens on this page, or on a blank one.
    pub fn window_opens(&self, on_this_page: bool) {
        self.state().has_left = false;
        self.page_started(on_this_page);
    }

    /// This page comes into the window, or another one that isn't the portal. If the portal was on
    /// its way, it isn't any more.
    pub fn page_started(&self, is_this_one: bool) {
        let mut state = self.state();
        state.page = if is_this_one {
            Page::Loading
        } else {
            Page::Blank
        };
        state.is_leaving = false;
        self.changed.notify_all();
    }

    /// The portal comes into the window. Whatever kept it out is over.
    pub fn portal_started(&self) {
        let mut state = self.state();
        state.problem = None;
        state.is_leaving = false;
        state.has_left = true;
        self.changed.notify_all();
    }

    /// The page can take scripts from now on. Returns the one that says how things stand.
    pub fn page_finished(&self) -> String {
        let mut state = self.state();
        state.page = Page::Here;
        self.changed.notify_all();
        start_script(state.problem.map(StartupIssue::message))
    }

    /// Waits while the page loads, up to this limit. False if it still loads then.
    pub fn wait_until_loaded(&self, limit: Duration) -> bool {
        let (state, _) = self
            .changed
            .wait_timeout_while(self.state(), limit, |state| state.page == Page::Loading)
            .unwrap_or_else(PoisonError::into_inner);
        state.page != Page::Loading
    }

    /// Whether there's a problem to show. Then the owner decides what's next.
    pub fn is_stuck(&self) -> bool {
        self.state().problem.is_some()
    }

    /// Whether the window has nothing to show, and nothing on its way.
    pub fn is_blank(&self) -> bool {
        let state = self.state();
        state.page == Page::Blank && !state.is_leaving && !state.has_left
    }

    /// Whether the portal is in the window. That's so before any script of the portal runs.
    pub fn has_left(&self) -> bool {
        self.state().has_left
    }

    /// Lets one thread send the window to the portal. False if another one is at it, or if the window
    /// is there.
    pub fn leave(&self) -> bool {
        let mut state = self.state();
        !state.has_left && !mem::replace(&mut state.is_leaving, true)
    }

    /// The window couldn't be sent to the portal.
    pub fn stay(&self) {
        self.state().is_leaving = false;
        self.changed.notify_all();
    }

    /// Waits until the portal is in the window. False if it won't come any more, or if it isn't there
    /// by this limit.
    pub fn wait_until_left(&self, limit: Duration) -> bool {
        let (mut state, _) = self
            .changed
            .wait_timeout_while(self.state(), limit, |state| state.is_leaving)
            .unwrap_or_else(PoisonError::into_inner);
        state.is_leaving = false;
        state.has_left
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

    const LONG: Duration = Duration::from_secs(30);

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
        let vault = Some(StartupIssue::Vault);
        start.window_opens(true);
        assert!(start.leave());
        // One thread sees to it.
        assert!(!start.leave());
        // This page is still in the window, so it still has something to say.
        assert!(!start.has_left());
        assert!(start.set(vault).is_some());

        start.portal_started();
        assert!(start.has_left());
        assert!(!start.leave());
        assert_eq!(start.set(vault), None);

        // Another window starts here again, and an old problem is over once the portal was there.
        start.portal_started();
        start.window_opens(true);
        assert!(!start.has_left());
        assert_eq!(start.page_finished(), start_script(None));
        assert!(start.leave());
    }

    #[test]
    fn a_window_is_blank_until_something_is_on_its_way() {
        let start = StartScreen::default();
        start.window_opens(false);
        assert!(start.is_blank());
        assert!(start.leave());
        assert!(!start.is_blank());
        start.stay();
        assert!(start.is_blank());
        start.page_started(true);
        assert!(!start.is_blank());
        start.page_started(false);
        assert!(start.is_blank());
        start.portal_started();
        assert!(!start.is_blank());
    }

    #[test]
    fn whoever_sends_the_window_to_the_portal_learns_how_it_went() {
        let start = Arc::new(StartScreen::default());
        let began = Instant::now();
        for (report, has_left) in [
            (StartScreen::portal_started as fn(&StartScreen), true),
            // F5, on this page and on a blank one.
            (|start| start.page_started(true), false),
            (|start| start.page_started(false), false),
        ] {
            start.window_opens(true);
            assert!(start.leave());
            let page = Arc::clone(&start);
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(20));
                report(&page);
            });
            assert_eq!(start.wait_until_left(LONG), has_left);
            // If it didn't get there, the next one may try.
            assert_eq!(start.leave(), !has_left);
        }
        assert!(began.elapsed() < LONG);

        start.window_opens(true);
        assert!(start.leave());
        assert!(!start.wait_until_left(Duration::from_millis(1)));
        assert!(start.leave());
    }

    #[test]
    fn leaving_waits_for_the_page_but_not_forever() {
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
            start.page_started(true);
        }
        assert!(began.elapsed() < LONG);
    }
}
