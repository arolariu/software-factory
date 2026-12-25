//! What the app says and asks once it has given up on its server.

use std::sync::Arc;

use tauri::{AppHandle, Manager as _, Runtime, WebviewWindow};
use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind, MessageDialogResult};

use crate::{
    adapter::DesktopAdapter,
    issue::StartupIssue,
    logging, notify,
    page::PageEvents,
    questions::{self, Question},
    quit::{self, Quitting},
    server::ServerKeeper,
    start_screen::{self, StartScreen},
    status::Phase,
    window::MAIN,
};

const SHOW_LOGS: &str = "Show logs";
const QUIT: &str = "Quit";
const TRY_AGAIN: &str = "Try again";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Choice {
    TryAgain,
    ShowLogs,
    Quit,
}

/// Says that the server won't start again by itself: with a question over the portal, or on the start
/// screen. An owner who isn't looking gets a notification, and the question once they look.
pub fn say<R: Runtime>(app: &AppHandle<R>, issue: StartupIssue) {
    if app.state::<Arc<DesktopAdapter>>().is_stopped() {
        return;
    }
    start_screen::show(app, Some(issue));
    if app.state::<Arc<PageEvents>>().is_in_front() {
        ask(app);
    } else {
        notify::show(app, &notify::stopped_notice());
    }
}

/// Asks what to do, unless the owner is looking elsewhere. Then it's asked once they come back.
pub fn ask_if_seen<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    // That's where the window says whether they look at it.
    let _ = app.run_on_main_thread(move || {
        if handle.state::<Arc<PageEvents>>().is_in_front() {
            ask(&handle);
        }
    });
}

/// Asks what to do if the app has given up and nobody has asked yet. The portal stays open behind the
/// question. Without it, the start screen says the same. Any thread can call this, because it never
/// waits.
pub fn ask<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    // Any other thread would have to wait for the window here.
    let _ = app.run_on_main_thread(move || {
        let start = handle.state::<Arc<StartScreen>>();
        let may_ask = start.has_portal()
            && !handle.state::<Arc<Quitting>>().has_begun()
            && !handle.state::<Arc<DesktopAdapter>>().is_stopped();
        let is_visible = |window: &WebviewWindow<R>| window.is_visible().unwrap_or(true);
        let window = handle.get_webview_window(MAIN);
        let window = window.filter(|window| may_ask && is_visible(window));
        if let (Some(window), Some(issue)) = (window, start.problem()) {
            // From here on, the question has it.
            start_screen::show(&handle, None);
            let app = handle.clone();
            questions::ask(&handle, Some(&window), question(issue), move |answer| {
                follow(&app, issue, chosen(&answer));
            });
        }
    });
}

fn follow<R: Runtime>(app: &AppHandle<R>, issue: StartupIssue, choice: Choice) {
    match choice {
        Choice::TryAgain => {
            crate::set_phase(app, Phase::Starting);
            app.state::<Arc<ServerKeeper>>().retry();
        }
        Choice::ShowLogs => {
            logging::show_logs(app);
            // The window may have lost the portal since the question came.
            start_screen::show(app, Some(issue));
            ask(app);
        }
        Choice::Quit => {
            // First, or this would ask again as soon as the window has the focus.
            quit::request_quit(app);
            // The owner may still decide to stay, and then nothing has started the server.
            start_screen::show(app, Some(issue));
        }
    }
}

fn question(issue: StartupIssue) -> Question {
    let problem = issue.message();
    Question {
        title: None,
        text: format!("{problem} Your page is still open, so nothing you typed is lost."),
        kind: MessageDialogKind::Error,
        // Enter presses the first button. Escape and closing count as the last one. The question can
        // come up while the owner is typing, so neither of them quits.
        buttons: MessageDialogButtons::YesNoCancelCustom(
            SHOW_LOGS.into(),
            QUIT.into(),
            TRY_AGAIN.into(),
        ),
    }
}

fn chosen(answer: &MessageDialogResult) -> Choice {
    match answer {
        MessageDialogResult::Custom(label) if label == SHOW_LOGS => Choice::ShowLogs,
        MessageDialogResult::Custom(label) if label == QUIT => Choice::Quit,
        _ => Choice::TryAgain,
    }
}

#[cfg(test)]
mod tests {
    use tauri::WindowEvent;

    use super::*;
    use crate::{
        follow_focus, follow_server,
        notify::Notifier,
        server::ServerEvent,
        tests::{asked, mock_app, next_question, noticed, started_app},
    };

    const ISSUE: StartupIssue = StartupIssue::RuntimeExited;

    #[test]
    fn only_the_question_says_that_the_page_is_still_open() {
        let promise = "Your page is still open, so nothing you typed is lost.";
        assert!(!ISSUE.message().contains(promise));
        let question = question(ISSUE);
        assert!(question.text.starts_with(ISSUE.message()));
        assert!(question.text.ends_with(promise));
    }

    #[test]
    fn neither_enter_nor_escape_quits() {
        let MessageDialogButtons::YesNoCancelCustom(enter, _, escape) = question(ISSUE).buttons
        else {
            panic!("the question has three answers");
        };
        let label = |label: &str| MessageDialogResult::Custom(label.into());
        for (answer, choice) in [
            (label(&enter), Choice::ShowLogs),
            (label(&escape), Choice::TryAgain),
            (MessageDialogResult::Cancel, Choice::TryAgain),
            (label("Try again"), Choice::TryAgain),
            (label("Show logs"), Choice::ShowLogs),
            (label("Quit"), Choice::Quit),
        ] {
            assert_eq!(chosen(&answer), choice, "{answer:?}");
        }
    }

    #[test]
    fn an_owner_who_looks_elsewhere_gets_a_notice_and_the_question_later() {
        let (app, data) = started_app("gave-up-unseen");
        let start = app.state::<Arc<StartScreen>>();
        let report = follow_server(app.handle().clone(), Notifier::new(false));
        // They click on the window, or open it from the tray.
        let looks = |app: &AppHandle<_>| follow_focus(app, &WindowEvent::Focused(true));
        let opens = |app: &AppHandle<_>| ask(app);
        for (stopped, comes_back) in [
            (ServerEvent::Failed(ISSUE), looks as fn(&_)),
            (ServerEvent::GaveUp(ISSUE), opens),
        ] {
            follow_focus(app.handle(), &WindowEvent::Focused(false));
            start.portal_started();
            report(stopped);
            let notice = noticed(&app).pop().unwrap();
            assert_eq!(notice.title, "Software Factory has stopped working");
            assert!(asked(&app).is_empty());

            comes_back(app.handle());
            assert_eq!(asked(&app).len(), 1);
            // It's open until they answer, whatever they look at.
            follow_focus(app.handle(), &WindowEvent::Focused(false));
            follow_focus(app.handle(), &WindowEvent::Focused(true));
            assert!(asked(&app).is_empty() && noticed(&app).is_empty());
        }
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn an_app_without_a_window_keeps_the_problem_for_the_next_one() {
        let (app, data) = mock_app("gave-up-closed");
        let start = app.state::<Arc<StartScreen>>();
        start.portal_started();
        say(app.handle(), ISSUE);
        ask(app.handle());
        assert_eq!(noticed(&app).len(), 1);
        assert!(asked(&app).is_empty());
        assert_eq!(start.problem(), Some(ISSUE));
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn an_owner_who_looks_at_the_portal_is_asked_at_once() {
        let (app, data) = started_app("gave-up-seen");
        let start = app.state::<Arc<StartScreen>>();
        follow_focus(app.handle(), &WindowEvent::Focused(true));
        start.portal_started();
        let report = follow_server(app.handle().clone(), Notifier::new(false));
        report(ServerEvent::GaveUp(ISSUE));
        assert!(noticed(&app).is_empty());
        let question = asked(&app).pop().unwrap();
        assert!(question.text.starts_with(ISSUE.message()));
        assert!(question.over_window);
        std::fs::remove_dir_all(data).unwrap();
    }

    /// A question over a page that says "Starting" would contradict it, and that page has the same
    /// three buttons.
    #[test]
    fn the_start_screen_needs_no_question() {
        let (app, data) = started_app("gave-up-early");
        follow_focus(app.handle(), &WindowEvent::Focused(true));
        say(app.handle(), ISSUE);
        assert!(asked(&app).is_empty() && noticed(&app).is_empty());
        let shown = app.state::<Arc<StartScreen>>().page_finished();
        assert!(shown.contains(ISSUE.message()));
        std::fs::remove_dir_all(data).unwrap();
    }

    /// The question is over once the owner chose **Quit** in it. If they keep the app running then,
    /// nothing else could start the server again.
    #[test]
    fn an_owner_who_stays_after_all_is_asked_again() {
        let (app, data) = started_app("stays");
        app.state::<Arc<StartScreen>>().portal_started();
        follow_focus(app.handle(), &WindowEvent::Focused(true));
        say(app.handle(), ISSUE);
        asked(&app).pop().unwrap().answer(QUIT);
        let quitting = next_question(&app);
        assert!(quitting.text.contains("The page isn't answering"));

        // The window has the focus again, but one question at a time is enough.
        follow_focus(app.handle(), &WindowEvent::Focused(true));
        assert!(asked(&app).is_empty());
        quitting.answer("Keep running");
        let question = asked(&app).pop().unwrap();
        assert!(question.text.starts_with(ISSUE.message()));
        std::fs::remove_dir_all(data).unwrap();
    }
}
