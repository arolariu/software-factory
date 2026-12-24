//! Quitting. The app asks first if that would interrupt or lose something, and doesn't wait for a page
//! that hangs.

use std::{
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

use factory_desktop_protocol::{Answer, Read, read};
use tauri::{AppHandle, Env, Manager as _, Runtime};
use tauri_plugin_dialog::{DialogExt as _, MessageDialogButtons, MessageDialogKind};

use crate::{
    adapter::DesktopAdapter,
    issue::StartupIssue,
    start_screen::StartScreen,
    status::StatusBoard,
    window::{self, MAIN},
};

/// How long the page may take to say whether something is unsaved.
const PATIENCE: Duration = Duration::from_secs(1);
/// `src/web/shell/desktop.ts` answers this once the portal is there.
const ASK_DRAFTS: &str = "window.__factoryDesktop?.drafts?.() ?? null";

/// Whether text on the page would be lost.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Unsaved {
    No,
    Yes,
    /// The page didn't answer.
    Unknown,
}

/// What to ask before quitting. None if quitting interrupts nothing.
pub fn quit_question(local_sessions: u32, unsaved: Unsaved) -> Option<String> {
    let sessions = match local_sessions {
        0 => None,
        1 => Some("One local session is running. Quitting stops it partway, and you may have to retry that step.".to_owned()),
        count => Some(format!("{count} local sessions are running. Quitting stops them partway, and you may have to retry those steps.")),
    };
    let drafts = match unsaved {
        Unsaved::No => None,
        Unsaved::Yes => Some("You have unsaved changes. Quitting discards them."),
        Unsaved::Unknown => Some("The page isn't answering, so some changes may not be saved."),
    };
    let parts: Vec<_> = sessions
        .into_iter()
        .chain(drafts.map(str::to_owned))
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n\n"))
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
    /// The owner is asked, or has agreed.
    has_begun: AtomicBool,
    /// The owner started the app again while it was stopping.
    starts_again: AtomicBool,
}

impl Quitting {
    /// Starts the app once more, if the owner asked for that too late for this one. Only call it once
    /// the app has ended, because two copies can't run.
    pub fn finish(&self, env: &Env) {
        if self.starts_again.load(Ordering::Relaxed)
            && let Ok(program) = tauri::process::current_binary(env)
        {
            // Not with this app's arguments: the owner wants to see a window.
            let _ = Command::new(program).spawn();
        }
    }
}

/// The owner started the app while it runs.
pub fn launched_again<R: Runtime>(app: &AppHandle<R>) {
    if app.state::<Arc<DesktopAdapter>>().is_stopped() {
        let quitting = app.state::<Arc<Quitting>>();
        quitting.starts_again.store(true, Ordering::Relaxed);
    } else {
        window::show(app, None);
    }
}

/// Quits, and asks first if that interrupts something. Does nothing if it's asking already. Any thread
/// can call it, because it never waits.
pub fn request_quit<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    thread::spawn(move || {
        let quitting = Arc::clone(&app.state::<Arc<Quitting>>());
        if quitting.has_begun.swap(true, Ordering::Relaxed) {
            return;
        }
        let sessions = app.state::<Arc<StatusBoard>>().local_sessions();
        let Some(question) = quit_question(sessions, drafts(&app)) else {
            return quit(&app);
        };
        let mut dialog = app
            .dialog()
            .message(question)
            .title("Quit Software Factory?")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Quit".into(),
                "Keep running".into(),
            ));
        if let Some(window) = app.get_webview_window(MAIN).filter(window::is_visible) {
            dialog = dialog.parent(&window);
        }
        let handle = app.clone();
        dialog.show(move |quits| {
            if quits {
                thread::spawn(move || quit(&handle));
            } else {
                keep_running(&handle, crate::ask_what_next);
            }
        });
    });
}

/// The owner stays after all. If the app had given up on its server, that question is still open.
fn keep_running<R: Runtime>(
    app: &AppHandle<R>,
    ask_what_next: impl FnOnce(&AppHandle<R>, StartupIssue),
) {
    let quitting = app.state::<Arc<Quitting>>();
    quitting.has_begun.store(false, Ordering::Relaxed);
    let start = app.state::<Arc<StartScreen>>();
    if start.has_left()
        && let Some(issue) = start.problem()
    {
        ask_what_next(app, issue);
    }
}

/// Whether the portal in the window has something unsaved.
fn drafts<R: Runtime>(app: &AppHandle<R>) -> Unsaved {
    let has_portal = app.state::<Arc<StartScreen>>().has_left();
    match app.get_webview_window(MAIN) {
        Some(window) if has_portal => ask_drafts(|answer| {
            let _ = window.eval_with_callback(ASK_DRAFTS, answer);
        }),
        _ => Unsaved::No,
    }
}

/// Ends the app. The window goes first, because the server can take a few seconds.
fn quit<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN) {
        window::hide(&window);
    }
    crate::stop(app);
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use std::{cell::Cell, time::Instant};

    use super::*;
    use crate::{issue::StartupIssue, tests::mock_app};

    #[test]
    fn asks_only_when_quitting_interrupts_something() {
        const ONE: &str = "One local session is running. Quitting stops it partway, and you may have to retry that step.";
        for (sessions, unsaved, expected) in [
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
            assert_eq!(quit_question(sessions, unsaved), expected);
        }
    }

    /// The question about the server is over once the owner chose **Quit** there. If they then keep the
    /// app running, nothing else could start the server again.
    #[test]
    fn an_owner_who_keeps_the_app_running_is_asked_about_its_server_again() {
        let (app, data) = mock_app("keep-running");
        let start = app.state::<Arc<StartScreen>>();
        start.portal_started();
        let asked = Cell::new(None);
        let ask = |_: &AppHandle<_>, issue| asked.set(Some(issue));
        // Nothing is wrong yet.
        keep_running(app.handle(), ask);
        assert_eq!(asked.take(), None);

        // It asks about quitting already, so no dialog opens here.
        let quitting = app.state::<Arc<Quitting>>();
        quitting.has_begun.store(true, Ordering::Relaxed);
        let issue = StartupIssue::RuntimeExited;
        crate::follow_choice(app.handle(), issue, crate::Choice::Quit);
        keep_running(app.handle(), ask);
        assert_eq!(asked.take(), Some(issue));
        assert!(!quitting.has_begun.load(Ordering::Relaxed));
        std::fs::remove_dir_all(data).unwrap();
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
        let (app, data) = mock_app("launched-again");
        let quitting = app.state::<Arc<Quitting>>();
        app.state::<Arc<DesktopAdapter>>().stop();
        launched_again(app.handle());
        assert!(quitting.starts_again.load(Ordering::Relaxed));
        assert!(app.webview_windows().is_empty());
        std::fs::remove_dir_all(data).unwrap();
    }
}
