//! The page the window starts on. It says that the app is starting, or what keeps it from starting. It
//! comes with the app and shows nobody else's text, so it's the only page that may call the app.

use std::{
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, TryLockError},
    thread,
    time::Duration,
};

use factory_desktop_protocol::PortalPath;
use tauri::{AppHandle, Manager as _, Runtime, WebviewWindow, ipc::Invoke};
use url::{Position, Url};

use crate::{issue::StartupIssue, logging, quit, window::MAIN};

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
    quit::request_quit(&app);
}

/// Refuses all commands once the portal is in the window. Tauri can't always tell who's asking: on
/// Windows its script also runs in frames, and any port of `tauri.localhost` passes for this page.
pub fn only_here<R: Runtime>(
    commands: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |call| {
        let webview = call.message.webview_ref();
        if webview.state::<Arc<StartScreen>>().has_portal() {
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

/// Tells the page that the owner's data has to be brought up to date first.
const UPGRADE_SCRIPT: &str = "window.startScreen?.show(null, true)";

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

/// Shows that the owner's data is brought up to date first. That can take minutes.
pub fn show_upgrade<R: Runtime>(app: &AppHandle<R>) {
    log::info!("The server upgrades the data first.");
    let script = app.state::<Arc<StartScreen>>().upgrades();
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.eval(script);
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
///
/// A thread that needs several of these locks takes `trying` first, then `opening`, then `state`. The
/// main thread takes only `state`, which nobody holds for long: whoever makes a window holds
/// `opening`, and waits for the main thread.
#[derive(Default)]
pub struct StartScreen {
    state: Mutex<State>,
    changed: Condvar,
    trying: Mutex<()>,
    opening: Mutex<()>,
}

#[derive(Default)]
struct State {
    /// What keeps the app from starting. None while it starts.
    problem: Option<StartupIssue>,
    /// The start takes longer, because the owner's data is brought up to date first.
    is_upgrading: bool,
    page: Page,
    /// The page that the window may load next is this one.
    is_next: bool,
    /// How often the window was sent to the portal.
    tries: u64,
    /// The try that's bringing the portal into the window. A reload can still end it.
    under_way: Option<u64>,
    /// The portal is in the window. No page leads back to this one. Only the app can load it again, into
    /// a window that's new or empty.
    has_portal: bool,
    /// Where the window should go first in the portal.
    address: Option<PortalPath>,
    /// Where it's on its way to.
    destination: Option<PortalPath>,
    /// The app has made its first window, or decided that it doesn't need one.
    is_set_up: bool,
}

impl State {
    /// Says how things stand.
    fn script(&self) -> String {
        match self.problem {
            None if self.is_upgrading => UPGRADE_SCRIPT.into(),
            problem => start_script(problem.map(StartupIssue::message)),
        }
    }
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
        self.state().has_portal = false;
        self.page_started(on_this_page);
    }

    /// The window may load this page next. WebKit can report its start with the address of another
    /// page that was on its way, so [`is_next`](Self::is_next) knows better.
    pub fn lets_in(&self, url: &Url) {
        self.state().is_next = is_start_screen(url);
    }

    pub fn is_next(&self) -> bool {
        self.state().is_next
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
        state.under_way = None;
        self.changed.notify_all();
    }

    /// The portal comes into the window. Whatever kept it out is over. Returns the address that was
    /// asked for when the window was already on its way to another one.
    pub fn portal_started(&self) -> Option<PortalPath> {
        let mut state = self.state();
        state.problem = None;
        state.under_way = None;
        state.has_portal = true;
        self.changed.notify_all();
        let destination = state.destination.take();
        state
            .address
            .take()
            .filter(|address| Some(address) != destination.as_ref())
    }

    /// Another page came into the portal's place, so the window has to go there again.
    pub fn portal_is_gone(&self) {
        self.state().has_portal = false;
    }

    /// The page can take scripts from now on. Returns the one that says how things stand.
    pub fn page_finished(&self) -> String {
        let mut state = self.state();
        state.page = Page::Here;
        self.changed.notify_all();
        state.script()
    }

    /// The script that says how things stand.
    pub fn script(&self) -> String {
        self.state().script()
    }

    /// The owner's data is brought up to date before anything else. Returns the script that says so.
    fn upgrades(&self) -> String {
        let mut state = self.state();
        state.is_upgrading = true;
        state.script()
    }

    /// Waits while the page loads, up to this limit. False if it still loads then.
    pub fn wait_until_loaded(&self, limit: Duration) -> bool {
        let (state, _) = self
            .changed
            .wait_timeout_while(self.state(), limit, |state| state.page == Page::Loading)
            .unwrap_or_else(PoisonError::into_inner);
        state.page != Page::Loading
    }

    /// What there is to show. Then the owner decides what's next.
    pub fn problem(&self) -> Option<StartupIssue> {
        self.state().problem
    }

    /// Keeps a problem that the owner hasn't decided about. The app asks again when they look.
    pub fn keep(&self, issue: StartupIssue) {
        self.state().problem = Some(issue);
    }

    /// Whether the window says why the app can't start. Then there's nothing to keep running.
    pub fn shows_problem(&self) -> bool {
        let state = self.state();
        state.problem.is_some() && !state.has_portal
    }

    /// Whether the window has nothing to show, and nothing on its way.
    pub fn is_blank(&self) -> bool {
        let state = self.state();
        state.page == Page::Blank && state.under_way.is_none() && !state.has_portal
    }

    /// Whether the portal is in the window. That's so before any script of the portal runs.
    pub fn has_portal(&self) -> bool {
        self.state().has_portal
    }

    /// Lets one thread send the window to the portal, and gives this try a number. None if another
    /// one is at it, if the window is there, or if there's a problem to show.
    pub fn leave(&self) -> Option<u64> {
        let mut state = self.state();
        if state.has_portal || state.under_way.is_some() || state.problem.is_some() {
            return None;
        }
        state.tries += 1;
        state.under_way = Some(state.tries);
        state.under_way
    }

    /// Whether this try can still bring the portal into the window. Another one may have taken over.
    pub fn is_current(&self, number: u64) -> bool {
        self.state().under_way == Some(number)
    }

    /// Ends this try. False if something else has ended it.
    pub fn stay(&self, number: u64) -> bool {
        let mut state = self.state();
        let was_current = state.under_way == Some(number);
        if was_current {
            state.under_way = None;
            self.changed.notify_all();
        }
        was_current
    }

    /// Waits until this try has brought the portal into the window. False if it won't any more, or if
    /// it hasn't by this limit.
    pub fn wait_until_left(&self, number: u64, limit: Duration) -> bool {
        let (state, _) = self
            .changed
            .wait_timeout_while(self.state(), limit, |state| state.under_way == Some(number))
            .unwrap_or_else(PoisonError::into_inner);
        state.has_portal
    }

    /// Keeps the address for the way to the portal. The last one counts.
    pub fn go_first_to(&self, address: PortalPath) {
        self.state().address = Some(address);
    }

    /// Where the window goes now that it goes to the portal. None: to its start page.
    pub fn destination(&self) -> Option<PortalPath> {
        let mut state = self.state();
        state.destination = state.address.clone();
        state.destination.clone()
    }

    /// The app has made its first window, or decided that it doesn't need one.
    pub fn set_up(&self) {
        self.state().is_set_up = true;
        self.changed.notify_all();
    }

    /// Lets one thread at a time make a window. The app's setup makes the first one, on the main
    /// thread, so this waits until that's done. Never call it there.
    pub fn turn(&self) -> MutexGuard<'_, ()> {
        drop(
            self.changed
                .wait_while(self.state(), |state| !state.is_set_up)
                .unwrap_or_else(PoisonError::into_inner),
        );
        self.opening.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Keeps the problem for the page, and the window with it. Returns the script that shows it, unless
    /// the page is gone.
    fn set(&self, problem: Option<StartupIssue>) -> Option<String> {
        let mut state = self.state();
        state.problem = problem;
        state.is_upgrading = false;
        if problem.is_some() {
            state.under_way = None;
            self.changed.notify_all();
        }
        (!state.has_portal).then(|| state.script())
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
            StartupIssue::KeyStore,
            StartupIssue::Vault,
            StartupIssue::TooNew,
            StartupIssue::UpgradeTooOld,
            StartupIssue::UpgradeBlocked,
            StartupIssue::CredentialCleanup,
            StartupIssue::Git,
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
    fn an_upgrade_is_over_once_something_else_is_said() {
        let start = StartScreen::default();
        start.window_opens(true);
        assert_eq!(start.upgrades(), UPGRADE_SCRIPT);
        // The page, and a window that opens only now.
        assert_eq!(start.page_finished(), UPGRADE_SCRIPT);
        assert_eq!(start.script(), UPGRADE_SCRIPT);
        start.set(Some(StartupIssue::UpgradeBlocked));
        let blocked = StartupIssue::UpgradeBlocked.message();
        assert_eq!(start.script(), start_script(Some(blocked)));
        start.set(None);
        assert_eq!(start.script(), start_script(None));
    }

    #[test]
    fn the_window_leaves_once_and_the_portal_hears_nothing() {
        let start = StartScreen::default();
        let vault = Some(StartupIssue::Vault);
        start.window_opens(true);
        assert!(start.leave().is_some());
        // One thread sees to it.
        assert!(start.leave().is_none());
        // This page is still in the window, so it still has something to say.
        assert!(!start.has_portal());
        assert!(start.set(None).is_some());

        start.portal_started();
        assert!(start.has_portal());
        assert!(start.leave().is_none());
        assert_eq!(start.set(vault), None);

        // Another window starts here again, and an old problem is over once the portal was there.
        start.portal_started();
        start.window_opens(true);
        assert!(!start.has_portal());
        assert_eq!(start.page_finished(), start_script(None));
        assert!(start.leave().is_some());
    }

    /// The owner decides what's next then. A portal without a server would push the problem away.
    #[test]
    fn a_problem_keeps_the_window_here() {
        let start = StartScreen::default();
        start.window_opens(true);
        let number = start.leave().unwrap();
        start.set(Some(StartupIssue::RuntimeExited));
        assert!(!start.wait_until_left(number, LONG));
        assert!(start.leave().is_none());
        start.set(None);
        assert!(start.leave().is_some());
    }

    #[test]
    fn a_try_that_was_overtaken_changes_nothing() {
        let start = StartScreen::default();
        start.window_opens(true);
        let first = start.leave().unwrap();
        start.page_started(true); // F5
        let second = start.leave().unwrap();
        assert!(!start.is_current(first));
        assert!(!start.wait_until_left(first, Duration::ZERO));
        assert!(!start.stay(first));
        assert!(start.is_current(second));
        assert!(start.leave().is_none());
        start.portal_started();
        assert!(start.wait_until_left(second, LONG));
    }

    #[test]
    fn the_portal_hears_only_of_an_address_the_window_did_not_go_to() {
        let path = |path: &str| PortalPath::try_from(path.to_owned()).unwrap();
        let start = StartScreen::default();
        start.window_opens(true);
        assert_eq!(start.destination(), None);
        start.go_first_to(path("/runs/3f"));
        start.go_first_to(path("/jobs"));
        assert_eq!(start.destination(), Some(path("/jobs")));
        // F5. The next try leads there too.
        start.page_started(true);
        assert_eq!(start.destination(), Some(path("/jobs")));
        assert_eq!(start.portal_started(), None);
        assert_eq!(start.destination(), None);

        start.window_opens(true);
        assert_eq!(start.destination(), None);
        // Too late for this try.
        start.go_first_to(path("/settings"));
        assert_eq!(start.portal_started(), Some(path("/settings")));
        assert_eq!(start.portal_started(), None);
    }

    #[test]
    fn nobody_makes_a_window_before_the_app_has_made_its_first() {
        let start = Arc::new(StartScreen::default());
        let (made, is_made) = std::sync::mpsc::channel();
        let page = Arc::clone(&start);
        thread::spawn(move || {
            let _turn = page.turn();
            made.send(()).unwrap();
        });
        assert!(is_made.recv_timeout(Duration::from_millis(50)).is_err());
        start.set_up();
        is_made.recv_timeout(LONG).unwrap();
    }

    #[test]
    fn a_window_is_blank_until_something_is_on_its_way() {
        let start = StartScreen::default();
        start.window_opens(false);
        assert!(start.is_blank());
        let number = start.leave().unwrap();
        assert!(!start.is_blank());
        assert!(start.stay(number));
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
        for (report, has_portal) in [
            (
                (|start| drop(start.portal_started())) as fn(&StartScreen),
                true,
            ),
            // F5, on this page and on a blank one.
            (|start| start.page_started(true), false),
            (|start| start.page_started(false), false),
        ] {
            start.window_opens(true);
            let number = start.leave().unwrap();
            let page = Arc::clone(&start);
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(20));
                report(&page);
            });
            assert_eq!(start.wait_until_left(number, LONG), has_portal);
            // Something else ended it.
            assert!(!start.stay(number));
            // If it didn't get there, the next one may try.
            assert_eq!(start.leave().is_none(), has_portal);
        }
        assert!(began.elapsed() < LONG);

        // Nothing ended this one. It was slow.
        start.window_opens(true);
        let number = start.leave().unwrap();
        assert!(!start.wait_until_left(number, Duration::from_millis(1)));
        assert!(start.stay(number));
        assert!(start.leave().is_some());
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
