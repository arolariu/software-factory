//! Questions to the owner, each in a window of the system's own.

use tauri::{AppHandle, Manager as _, Runtime, WebviewWindow};
use tauri_plugin_dialog::{
    DialogExt as _, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};

use crate::issue::StartupIssue;

pub struct Question {
    /// The app's name, if there's none.
    pub title: Option<&'static str>,
    pub text: String,
    pub kind: MessageDialogKind,
    pub buttons: MessageDialogButtons,
}

type Answer = Box<dyn FnOnce(MessageDialogResult) + Send>;
type Show<R> =
    Box<dyn Fn(&AppHandle<R>, Option<&WebviewWindow<R>>, Question, Answer) + Send + Sync>;

/// How the app asks. The tests answer for the owner, so nothing opens on their desktop.
pub struct Questions<R: Runtime>(pub Show<R>);

impl<R: Runtime> Default for Questions<R> {
    fn default() -> Self {
        Self(Box::new(show))
    }
}

/// Asks over this window, or in a place of its own. It doesn't wait: the answer comes on another thread.
pub fn ask<R: Runtime>(
    app: &AppHandle<R>,
    over: Option<&WebviewWindow<R>>,
    question: Question,
    then: impl FnOnce(MessageDialogResult) + Send + 'static,
) {
    (app.state::<Questions<R>>().0)(app, over, question, Box::new(then));
}

/// Says what's wrong when there's no window for it.
pub fn tell<R: Runtime>(
    app: &AppHandle<R>,
    issue: StartupIssue,
    then: impl FnOnce() + Send + 'static,
) {
    let message = Question {
        title: None,
        text: issue.message().into(),
        kind: MessageDialogKind::Error,
        buttons: MessageDialogButtons::Ok,
    };
    ask(app, None, message, |_| then());
}

fn show<R: Runtime>(
    app: &AppHandle<R>,
    over: Option<&WebviewWindow<R>>,
    question: Question,
    then: Answer,
) {
    let dialog = app.dialog().message(question.text);
    let mut dialog = dialog.kind(question.kind).buttons(question.buttons);
    if let Some(title) = question.title {
        dialog = dialog.title(title);
    }
    if let Some(window) = over {
        dialog = dialog.parent(window);
    }
    dialog.show_with_result(then);
    #[cfg(target_os = "macos")]
    if let Some(window) = over {
        let_the_computer_shut_down(window);
    }
}

/// While a question like this hangs on a window, macOS neither shuts down nor signs the owner out. This
/// one is only about the app, so it mustn't be in the way.
#[cfg(target_os = "macos")]
fn let_the_computer_shut_down<R: Runtime>(window: &WebviewWindow<R>) {
    use objc2_app_kit::NSWindow;

    let target = window.clone();
    // The question opens there too, and before this.
    let _ = window.run_on_main_thread(move || {
        let Ok(window) = target.ns_window() else {
            return;
        };
        // SAFETY: It's this window's `NSWindow`, which lives as long as `target`, and this is the main
        // thread.
        let window = unsafe { &*window.cast::<NSWindow>() };
        // One question at a time shows. The others wait until it's answered.
        for question in window.sheets() {
            question.setPreventsApplicationTerminationWhenModal(false);
        }
    });
}
