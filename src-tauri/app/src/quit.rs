//! Quitting. The app asks first if that would interrupt or lose something, and doesn't wait for a page
//! that hangs.

use std::{
    mem,
    process::Command,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

use factory_desktop_protocol::{Answer, Read, read};
use tauri::{AppHandle, Env, Manager as _, Runtime};
use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind, MessageDialogResult};

use crate::{
    adapter::DesktopAdapter,
    external,
    questions::{self, Question},
    start_screen::StartScreen,
    status::StatusBoard,
    stopped,
    window::{self, MAIN},
};

/// How long the page may take to say whether something is unsaved.
const PATIENCE: Duration = Duration::from_secs(1);
/// `src/web/shell/desktop.ts` answers this once the portal is there.
const ASK_DRAFTS: &str = "window.__factoryDesktop?.drafts?.() ?? null";
const QUIT: &str = "Quit";
const UPDATE: &str = "Install and restart";

/// Whether text on the page would be lost.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Unsaved {
    No,
    Yes,
    /// The page didn't answer.
    Unknown,
}

/// What quitting interrupts, and what gets lost.
#[derive(Clone, Copy)]
struct Loss {
    local_sessions: u32,
    unsaved: Unsaved,
}

impl Loss {
    const NOTHING: Self = Self {
        local_sessions: 0,
        unsaved: Unsaved::No,
    };

    /// It asks the page, so this can take a moment.
    fn now<R: Runtime>(app: &AppHandle<R>) -> Self {
        Self {
            local_sessions: app.state::<Arc<StatusBoard>>().local_sessions(),
            unsaved: unsaved(app),
        }
    }

    /// Whether there's something that the owner hasn't agreed to yet.
    fn exceeds(self, agreed: Self) -> bool {
        self.local_sessions > agreed.local_sessions
            || self.unsaved != Unsaved::No && agreed.unsaved == Unsaved::No
    }

    /// What quitting or installing, named by `doing`, interrupts or discards. Empty if nothing.
    fn describe(self, doing: &str) -> String {
        let sessions = match self.local_sessions {
            0 => None,
            1 => Some(format!(
                "One local session is running. {doing} stops it partway, and you may have to retry that step."
            )),
            count => Some(format!(
                "{count} local sessions are running. {doing} stops them partway, and you may have to retry those steps."
            )),
        };
        let drafts = match self.unsaved {
            Unsaved::No => None,
            Unsaved::Yes => Some(format!("You have unsaved changes. {doing} discards them.")),
            Unsaved::Unknown => {
                Some("The page isn't answering, so some changes may not be saved.".to_owned())
            }
        };
        let parts: Vec<_> = sessions.into_iter().chain(drafts).collect();
        parts.join("\n\n")
    }

    fn question(self) -> Question {
        Question {
            title: Some("Quit Software Factory?"),
            text: self.describe("Quitting"),
            kind: MessageDialogKind::Warning,
            buttons: MessageDialogButtons::OkCancelCustom(QUIT.into(), "Keep running".into()),
        }
    }

    /// The question before an update is installed. `keychain` says that macOS asks for the keychain
    /// password after the update, which the owner is better told before.
    fn update_question(self, keychain: bool) -> Question {
        let mut text = self.describe("Installing the update");
        if keychain {
            text.push_str("\n\nAfter the update, macOS asks for your keychain password. Choose Always Allow and it stops asking.");
        }
        Question {
            title: Some("Install the update and restart?"),
            text,
            kind: MessageDialogKind::Warning,
            buttons: MessageDialogButtons::OkCancelCustom(UPDATE.into(), "Not now".into()),
        }
    }
}

/// Asks the page whether something is unsaved. `eval` runs the script and hands back its result as JSON.
pub fn ask_drafts(eval: impl FnOnce(Box<dyn Fn(String) + Send>)) -> Unsaved {
    let (answer, answers) = mpsc::channel();
    eval(Box::new(move |result| {
        let _ = answer.send(result);
    }));
    answers
        .recv_timeout(PATIENCE)
        .map_or(Unsaved::Unknown, |result| read_answer(&result))
}

fn read_answer(result: &str) -> Unsaved {
    match serde_json::from_str::<Option<String>>(result) {
        // The portal isn't up yet.
        Ok(None) => Unsaved::No,
        Ok(Some(message)) => match read::<Answer>(message.as_bytes()) {
            Read::Message(Answer::Drafts { unsaved: true }) => Unsaved::Yes,
            Read::Message(Answer::Drafts { unsaved: false }) => Unsaved::No,
            Read::Unknown(_) | Read::Refused(_) => Unsaved::Unknown,
        },
        Err(_) => Unsaved::Unknown,
    }
}

/// How far the app is with quitting.
#[derive(Default)]
pub struct Quitting {
    /// The owner is asked, or has agreed. Whoever sets or clears it does so under the lock of
    /// `waiting`, so that what comes while an answer lands waits for it, and isn't lost.
    has_begun: AtomicBool,
    /// The question is open, over the window.
    asks_over_window: AtomicBool,
    /// Nothing holds the app back any more.
    ends: AtomicBool,
    /// The owner started the app again while it was stopping.
    starts_again: AtomicBool,
    waiting: Mutex<Waiting>,
}

/// What came while the app asked something, and waits for the answer.
#[derive(Default)]
struct Waiting {
    /// The owner chose Quit while the app asked about an update.
    quit: bool,
    /// An update that came while the app asked about quitting. It asks once the owner keeps the app.
    update: Option<Box<dyn FnOnce() + Send>>,
}

impl Quitting {
    pub fn has_begun(&self) -> bool {
        self.has_begun.load(Ordering::Relaxed)
    }

    pub fn ends(&self) -> bool {
        self.ends.load(Ordering::Relaxed)
    }

    fn waiting(&self) -> MutexGuard<'_, Waiting> {
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Starts the app once more, if the owner asked for that too late for this one. Only call it once
    /// the app has ended, because two copies can't run.
    pub fn finish(&self, env: &Env) {
        if self.starts_again.load(Ordering::Relaxed)
            && let Ok(program) = tauri::process::current_binary(env)
        {
            // Not with this app's arguments: the owner wants to see a window.
            let mut command = Command::new(program);
            external::leave_app(&mut command);
            let _ = command.spawn();
        }
    }
}

/// The owner started the app while it runs.
pub fn launched_again<R: Runtime>(app: &AppHandle<R>) {
    let quitting = app.state::<Arc<Quitting>>();
    if quitting.ends() || app.state::<Arc<DesktopAdapter>>().is_stopped() {
        quitting.starts_again.store(true, Ordering::Relaxed);
    } else {
        window::show(app, None);
    }
}

/// Quits, and asks first if that interrupts something. If it's asking already, this shows the question.
/// Any thread can call it, because it never waits.
pub fn request_quit<R: Runtime>(app: &AppHandle<R>) {
    let quitting = app.state::<Arc<Quitting>>();
    let mut waiting = quitting.waiting();
    if quitting.has_begun.swap(true, Ordering::Relaxed) {
        // A question about an update may be open, and the app quits after Not now.
        waiting.quit = true;
        drop(waiting);
        if quitting.asks_over_window.load(Ordering::Relaxed) {
            window::bring_forward(app);
        }
        return;
    }
    drop(waiting);
    let app = app.clone();
    thread::spawn(move || quit_if_agreed(&app, Loss::NOTHING));
}

/// Quits if the owner has agreed to everything that this interrupts. Otherwise it asks.
fn quit_if_agreed<R: Runtime>(app: &AppHandle<R>, agreed: Loss) {
    let loss = Loss::now(app);
    if !loss.exceeds(agreed) {
        return quit(app);
    }
    // The window comes forward with the question. It could cover one that isn't over it, and nobody
    // would find that.
    let window = window::bring_forward(app);
    let quitting = Arc::clone(&app.state::<Arc<Quitting>>());
    quitting
        .asks_over_window
        .store(window.is_some(), Ordering::Relaxed);
    let handle = app.clone();
    questions::ask(app, window.as_ref(), loss.question(), move |answer| {
        quitting.asks_over_window.store(false, Ordering::Relaxed);
        if answer == MessageDialogResult::Custom(QUIT.into()) {
            // More may have begun since the app asked.
            quit_if_agreed(&handle, loss);
        } else {
            // The answer goes for every Quit while it asked.
            let update = {
                let mut waiting = quitting.waiting();
                waiting.quit = false;
                quitting.has_begun.store(false, Ordering::Relaxed);
                waiting.update.take()
            };
            match update {
                Some(update) => update(),
                // The app may have given up on its server in the meantime.
                None => stopped::ask_if_seen(&handle),
            }
        }
    });
}

/// Installs an update with `install`, and starts the app again. It asks first if that interrupts
/// something. While the app asks about quitting, the update waits for the answer. If the app ends,
/// it calls `declined` without asking. Any thread can call it, because it never waits.
pub fn request_update<R: Runtime>(
    app: &AppHandle<R>,
    install: impl FnOnce(&AppHandle<R>) + Send + 'static,
    declined: impl FnOnce() + Send + 'static,
) {
    let quitting = app.state::<Arc<Quitting>>();
    let mut waiting = quitting.waiting();
    if quitting.has_begun.swap(true, Ordering::Relaxed) {
        if quitting.ends() {
            drop(waiting);
            declined();
        } else {
            let app = app.clone();
            waiting.update = Some(Box::new(move || request_update(&app, install, declined)));
        }
        return;
    }
    drop(waiting);
    let app = app.clone();
    thread::spawn(move || update_if_agreed(&app, Loss::NOTHING, install, declined));
}

/// Installs if the owner has agreed to everything that this interrupts. Otherwise it asks.
fn update_if_agreed<R: Runtime>(
    app: &AppHandle<R>,
    agreed: Loss,
    install: impl FnOnce(&AppHandle<R>) + Send + 'static,
    declined: impl FnOnce() + Send + 'static,
) {
    let loss = Loss::now(app);
    if !loss.exceeds(agreed) {
        return install_and_restart(app, install);
    }
    let window = window::bring_forward(app);
    let quitting = Arc::clone(&app.state::<Arc<Quitting>>());
    quitting
        .asks_over_window
        .store(window.is_some(), Ordering::Relaxed);
    let handle = app.clone();
    let question = loss.update_question(cfg!(target_os = "macos"));
    questions::ask(app, window.as_ref(), question, move |answer| {
        quitting.asks_over_window.store(false, Ordering::Relaxed);
        if answer == MessageDialogResult::Custom(UPDATE.into()) {
            // Stopping the server takes a while, and the dialog shouldn't wait for it.
            thread::spawn(move || update_if_agreed(&handle, loss, install, declined));
        } else {
            // The app is done with the question before the updater can try again, so a try that
            // comes at once is asked about, and doesn't wait for this answer.
            let quits = {
                let mut waiting = quitting.waiting();
                let quits = mem::take(&mut waiting.quit);
                if !quits {
                    quitting.has_begun.store(false, Ordering::Relaxed);
                }
                quits
            };
            declined();
            if quits {
                // The owner chose Quit in the meantime, and may still be asked about it.
                thread::spawn(move || quit_if_agreed(&handle, Loss::NOTHING));
            } else {
                // The app may have given up on its server in the meantime.
                stopped::ask_if_seen(&handle);
            }
        }
    });
}

/// Ends the app, installs, and starts it again. If the install didn't work, the app that starts is
/// the old one, because the server is already stopped.
fn install_and_restart<R: Runtime>(app: &AppHandle<R>, install: impl FnOnce(&AppHandle<R>)) {
    let quitting = app.state::<Arc<Quitting>>();
    quitting.ends.store(true, Ordering::Relaxed);
    if let Some(window) = app.get_webview_window(MAIN) {
        window::hide(&window);
    }
    crate::stop(app);
    install(app);
    quitting.starts_again.store(true, Ordering::Relaxed);
    app.exit(0);
}

/// Whether the portal in the window has something unsaved.
fn unsaved<R: Runtime>(app: &AppHandle<R>) -> Unsaved {
    let has_portal = app.state::<Arc<StartScreen>>().has_portal();
    match app.get_webview_window(MAIN) {
        Some(window) if has_portal => ask_drafts(|answer| {
            let _ = window.eval_with_callback(ASK_DRAFTS, answer);
        }),
        _ => Unsaved::No,
    }
}

/// Ends the app. The window goes first, because the server can take a few seconds.
fn quit<R: Runtime>(app: &AppHandle<R>) {
    let quitting = app.state::<Arc<Quitting>>();
    let update = {
        let mut waiting = quitting.waiting();
        quitting.ends.store(true, Ordering::Relaxed);
        waiting.update.take()
    };
    // It finds the app ending, and gives up.
    if let Some(update) = update {
        update();
    }
    if let Some(window) = app.get_webview_window(MAIN) {
        window::hide(&window);
    }
    crate::stop(app);
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use std::{sync::atomic::AtomicUsize, time::Instant};

    use tauri::{App, test::MockRuntime};

    use super::*;
    use crate::{
        page::PageEvents,
        status::{Phase, tests::with_local_sessions},
        tests::{asked, mock_app, next_question, started_app, wait_until},
    };

    #[test]
    fn asks_only_when_quitting_interrupts_something() {
        const ONE: &str = "One local session is running. Quitting stops it partway, and you may have to retry that step.";
        for (local_sessions, unsaved, expected) in [
            (0, Unsaved::No, None),
            (1, Unsaved::No, Some(ONE.to_string())),
            (
                3,
                Unsaved::No,
                Some("3 local sessions are running. Quitting stops them partway, and you may have to retry those steps.".into()),
            ),
            (
                0,
                Unsaved::Yes,
                Some("You have unsaved changes. Quitting discards them.".into()),
            ),
            (
                0,
                Unsaved::Unknown,
                Some("The page isn't answering, so some changes may not be saved.".into()),
            ),
            (
                1,
                Unsaved::Yes,
                Some(format!("{ONE}\n\nYou have unsaved changes. Quitting discards them.")),
            ),
        ] {
            let loss = Loss {
                local_sessions,
                unsaved,
            };
            let asks = loss.exceeds(Loss::NOTHING);
            assert_eq!(asks.then(|| loss.question().text), expected);
            // Whoever agrees to it isn't asked about it again, or about less.
            assert!(!loss.exceeds(loss));
            assert!(!Loss::NOTHING.exceeds(loss));
        }
    }

    #[test]
    fn an_answer_does_not_cover_what_began_after_the_question() {
        let (app, data) = mock_app("more-work");
        let board = app.state::<Arc<StatusBoard>>();
        board.set_phase(Phase::Running);
        board.set_status(with_local_sessions(1));
        request_quit(app.handle());
        let question = next_question(&app);
        assert!(question.text.starts_with("One local session"));

        board.set_status(with_local_sessions(2));
        question.answer(QUIT);
        let again = asked(&app).pop().unwrap();
        assert!(again.text.starts_with("2 local sessions"));
        assert!(!app.state::<Arc<DesktopAdapter>>().is_stopped());
        std::fs::remove_dir_all(data).unwrap();
    }

    /// The tray's menu takes the focus, so the window isn't in front then. But it could cover a question
    /// that isn't over it, and nobody would find that.
    #[test]
    fn the_question_is_over_the_window_if_there_is_one() {
        for (make_app, has_window) in [(mock_app as fn(&str) -> _, false), (started_app, true)] {
            let (app, data) = make_app("asks-over");
            let board = app.state::<Arc<StatusBoard>>();
            board.set_phase(Phase::Running);
            board.set_status(with_local_sessions(1));
            assert!(!app.state::<Arc<PageEvents>>().is_in_front());
            request_quit(app.handle());
            let question = next_question(&app);
            assert_eq!(question.over_window, has_window);
            // One question is enough.
            request_quit(app.handle());
            question.answer("Keep running");
            assert!(asked(&app).is_empty());
            std::fs::remove_dir_all(data).unwrap();
        }
    }

    #[test]
    fn a_frozen_page_cannot_stop_you_quitting() {
        let began = Instant::now();
        let mut never_called = None;
        let unsaved = ask_drafts(|answer| never_called = Some(answer));
        assert_eq!(unsaved, Unsaved::Unknown);
        assert!(began.elapsed() >= PATIENCE);
        // A window that's gone takes the question with it.
        assert_eq!(ask_drafts(|_answer| {}), Unsaved::Unknown);
    }

    #[test]
    fn reads_the_answer_of_the_page() {
        let answer = |unsaved: bool| {
            let message = format!(r#"{{"v":1,"type":"drafts","data":{{"unsaved":{unsaved}}}}}"#);
            serde_json::to_string(&message).unwrap()
        };
        for (result, unsaved) in [
            (answer(true), Unsaved::Yes),
            (answer(false), Unsaved::No),
            ("null".into(), Unsaved::No),
            ("\"later\"".into(), Unsaved::Unknown),
            ("{}".into(), Unsaved::Unknown),
        ] {
            assert_eq!(
                ask_drafts(|reply| reply(result.clone())),
                unsaved,
                "{result}"
            );
        }
    }

    #[test]
    fn a_launch_while_the_app_is_stopping_starts_it_again() {
        // The window goes first, and that can take a moment.
        for window_is_going in [true, false] {
            let (app, data) = mock_app("launched-again");
            let quitting = app.state::<Arc<Quitting>>();
            if window_is_going {
                quitting.ends.store(true, Ordering::Relaxed);
            } else {
                app.state::<Arc<DesktopAdapter>>().stop();
            }
            launched_again(app.handle());
            assert!(quitting.starts_again.load(Ordering::Relaxed));
            assert!(app.webview_windows().is_empty());
            std::fs::remove_dir_all(data).unwrap();
        }
    }

    /// What `request_update` made of the install, and of the owner saying no.
    #[derive(Default)]
    struct Updated {
        installed: AtomicUsize,
        declined: AtomicUsize,
    }

    impl Updated {
        fn installed(&self) -> usize {
            self.installed.load(Ordering::SeqCst)
        }

        fn declined(&self) -> usize {
            self.declined.load(Ordering::SeqCst)
        }
    }

    fn request(app: &App<MockRuntime>) -> Arc<Updated> {
        let updated = Arc::new(Updated::default());
        let (installing, declining) = (Arc::clone(&updated), Arc::clone(&updated));
        request_update(
            app.handle(),
            move |_| {
                installing.installed.fetch_add(1, Ordering::SeqCst);
            },
            move || {
                declining.declined.fetch_add(1, Ordering::SeqCst);
            },
        );
        updated
    }

    fn run_sessions(app: &App<MockRuntime>, count: u32) {
        let board = app.state::<Arc<StatusBoard>>();
        board.set_phase(Phase::Running);
        board.set_status(with_local_sessions(count));
    }

    #[test]
    fn an_update_asks_only_when_installing_interrupts_something() {
        const ONE: &str = "One local session is running. Installing the update stops it partway, and you may have to retry that step.";
        for (local_sessions, unsaved, expected) in [
            (0, Unsaved::No, None),
            (1, Unsaved::No, Some(ONE.to_string())),
            (
                3,
                Unsaved::No,
                Some("3 local sessions are running. Installing the update stops them partway, and you may have to retry those steps.".into()),
            ),
            (
                0,
                Unsaved::Yes,
                Some("You have unsaved changes. Installing the update discards them.".into()),
            ),
            (
                0,
                Unsaved::Unknown,
                Some("The page isn't answering, so some changes may not be saved.".into()),
            ),
            (
                1,
                Unsaved::Yes,
                Some(format!("{ONE}\n\nYou have unsaved changes. Installing the update discards them.")),
            ),
        ] {
            let loss = Loss {
                local_sessions,
                unsaved,
            };
            let asks = loss.exceeds(Loss::NOTHING);
            assert_eq!(asks.then(|| loss.update_question(false).text), expected);
        }
        let question = Loss {
            local_sessions: 1,
            unsaved: Unsaved::No,
        }
        .update_question(false);
        assert_eq!(question.title, Some("Install the update and restart?"));
        assert!(matches!(
            question.buttons,
            MessageDialogButtons::OkCancelCustom(ref install, ref wait)
                if install == "Install and restart" && wait == "Not now"
        ));
    }

    #[test]
    fn on_macos_the_question_says_that_the_keychain_will_ask() {
        let loss = Loss {
            local_sessions: 1,
            unsaved: Unsaved::No,
        };
        assert!(!loss.update_question(false).text.contains("keychain"));
        let text = loss.update_question(true).text;
        assert!(text.starts_with("One local session is running."));
        assert!(text.ends_with(
            "After the update, macOS asks for your keychain password. Choose Always Allow and it stops asking."
        ));
    }

    #[test]
    fn an_update_that_interrupts_nothing_installs_without_a_question() {
        let (app, data) = mock_app("update-at-once");
        let updated = request(&app);
        let quitting = app.state::<Arc<Quitting>>();
        // The install comes first, and then the app starts again with what it installed.
        wait_until(|| quitting.starts_again.load(Ordering::Relaxed));
        assert_eq!((updated.installed(), updated.declined()), (1, 0));
        assert!(quitting.ends());
        assert!(asked(&app).is_empty());
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn declining_an_update_never_stops_the_server_or_installs() {
        let (app, data) = mock_app("update-declined-quit");
        run_sessions(&app, 1);
        let updated = request(&app);
        let question = next_question(&app);
        assert!(question.text.starts_with("One local session is running."));
        assert_eq!((updated.installed(), updated.declined()), (0, 0));
        question.answer("Not now");

        wait_until(|| updated.declined() == 1);
        assert_eq!(updated.installed(), 0);
        let quitting = app.state::<Arc<Quitting>>();
        assert!(!quitting.has_begun() && !quitting.ends());
        assert!(!app.state::<Arc<DesktopAdapter>>().is_stopped());
        // Not now isn't never: the owner can be asked again.
        let again = request(&app);
        next_question(&app).answer(UPDATE);
        wait_until(|| again.installed() == 1);
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn an_update_answer_does_not_cover_what_began_after_the_question() {
        let (app, data) = mock_app("update-more-work");
        run_sessions(&app, 1);
        let updated = request(&app);
        let question = next_question(&app);

        run_sessions(&app, 2);
        question.answer(UPDATE);
        let again = next_question(&app);
        assert!(again.text.starts_with("2 local sessions are running."));
        assert_eq!(updated.installed(), 0);
        again.answer(UPDATE);
        wait_until(|| updated.installed() == 1);
        std::fs::remove_dir_all(data).unwrap();
    }

    /// A download that finishes while the owner is asked about quitting keeps its package for the answer.
    #[test]
    fn an_update_that_arrives_while_the_app_asks_about_quitting_waits_for_the_answer() {
        let (app, data) = mock_app("update-while-quitting");
        run_sessions(&app, 1);
        request_quit(app.handle());
        let question = next_question(&app);
        assert!(question.text.starts_with("One local session"));

        let updated = request(&app);
        // One question is enough.
        assert!(asked(&app).is_empty());
        assert_eq!((updated.installed(), updated.declined()), (0, 0));
        question.answer("Keep running");
        let question = next_question(&app);
        assert!(question.text.contains("Installing the update"));
        question.answer("Not now");
        wait_until(|| updated.declined() == 1);
        assert!(!app.state::<Arc<Quitting>>().has_begun());
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn an_update_that_arrives_once_the_app_ends_is_declined() {
        let (app, data) = mock_app("update-while-ending");
        let quitting = app.state::<Arc<Quitting>>();
        quitting.has_begun.store(true, Ordering::Relaxed);
        quitting.ends.store(true, Ordering::Relaxed);
        let updated = request(&app);
        assert_eq!((updated.installed(), updated.declined()), (0, 1));
        assert!(asked(&app).is_empty());
        std::fs::remove_dir_all(data).unwrap();
    }

    /// The owner who chooses Quit while the app asks about an update still quits after Not now.
    #[test]
    fn a_quit_while_the_app_asks_about_an_update_goes_on_after_not_now() {
        let (app, data) = mock_app("quit-while-updating");
        run_sessions(&app, 1);
        let updated = request(&app);
        let question = next_question(&app);
        request_quit(app.handle());
        assert!(asked(&app).is_empty());
        question.answer("Not now");
        wait_until(|| updated.declined() == 1);
        let question = next_question(&app);
        assert!(question.text.contains("Quitting stops it"));
        // Keep running is an answer to both, and a later update question doesn't quit.
        question.answer("Keep running");
        let quitting = app.state::<Arc<Quitting>>();
        wait_until(|| !quitting.has_begun());
        let again = request(&app);
        next_question(&app).answer("Not now");
        wait_until(|| again.declined() == 1);
        assert!(!quitting.has_begun());
        assert!(asked(&app).is_empty());
        std::fs::remove_dir_all(data).unwrap();
    }

    /// Not now lets the owner try again at once. A try that has its package before the app is done
    /// with Not now is asked about, and doesn't wait for an answer that never comes.
    #[test]
    fn a_retry_that_comes_as_the_owner_says_not_now_is_asked_about() {
        let (app, data) = mock_app("update-retry-on-not-now");
        run_sessions(&app, 1);
        let retried = Arc::new(Updated::default());
        let (handle, retry) = (app.handle().clone(), Arc::clone(&retried));
        request_update(
            app.handle(),
            |_| {},
            // The retry's download finishes just as this update is declined.
            move || {
                let (installing, declining) = (Arc::clone(&retry), Arc::clone(&retry));
                request_update(
                    &handle,
                    move |_| {
                        installing.installed.fetch_add(1, Ordering::SeqCst);
                    },
                    move || {
                        declining.declined.fetch_add(1, Ordering::SeqCst);
                    },
                );
            },
        );
        next_question(&app).answer("Not now");

        let question = next_question(&app);
        assert!(question.text.contains("Installing the update"));
        question.answer("Not now");
        wait_until(|| retried.declined() == 1);
        assert_eq!(retried.installed(), 0);
        assert!(!app.state::<Arc<Quitting>>().has_begun());
        std::fs::remove_dir_all(data).unwrap();
    }
}
