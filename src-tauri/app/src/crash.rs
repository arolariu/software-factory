//! Brings the page back when the process that shows it ends. It can crash or run out of memory, and the
//! window would stay empty then.

use std::{
    sync::{Arc, Mutex, PoisonError},
    thread,
    time::{Duration, Instant},
};

#[cfg(not(target_os = "macos"))]
use tauri::WebviewWindow;
use tauri::{AppHandle, Manager as _, Runtime};

use crate::{
    adapter::DesktopAdapter,
    issue::StartupIssue,
    page::PageEvents,
    questions,
    start_screen::StartScreen,
    window::{self, MAIN},
};

/// What the process took with it.
#[derive(Clone, Copy)]
pub enum Lost {
    /// The window can load it again.
    Page,
    /// Everything in the window. Only another one can show a page.
    #[cfg_attr(not(windows), allow(dead_code, reason = "only WebView2 can lose it"))]
    Window,
}

/// The crashes of the last minutes.
#[derive(Default)]
pub struct Crashes(Mutex<Vec<Instant>>);

impl Crashes {
    /// How long the page stays away. One that keeps crashing would keep the computer busy otherwise.
    fn pause(&self, now: Instant) -> Duration {
        let mut crashes = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        crashes.retain(|crash| now.duration_since(*crash) < Duration::from_secs(300));
        crashes.push(now);
        Duration::from_secs(match crashes.len() {
            1 => 0,
            2 => 1,
            3 => 5,
            _ => 15,
        })
    }
}

/// Brings it back after a pause. Any thread can call this, because it doesn't wait.
pub fn recover<R: Runtime>(app: &AppHandle<R>, lost: Lost) {
    // What comes now would get lost with it.
    let crashed = app.state::<Arc<PageEvents>>().page_started();
    let pause = app.state::<Arc<Crashes>>().pause(Instant::now());
    let what = match lost {
        Lost::Page => "page",
        Lost::Window => "window",
    };
    let seconds = pause.as_secs();
    log::error!("The {what} has crashed. It comes back in {seconds} s.");
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(pause);
        let recovered = match lost {
            Lost::Page => reload(&app, crashed),
            Lost::Window => replace_window(&app),
        };
        if let Err(error) = recovered {
            log::error!("It can't come back: {error}.");
            questions::tell(&app, StartupIssue::Window, || {});
        }
    });
}

fn reload<R: Runtime>(app: &AppHandle<R>, crashed: u64) -> tauri::Result<()> {
    if app.state::<Arc<PageEvents>>().is_past(crashed) {
        // The owner was faster.
        return Ok(());
    }
    app.get_webview_window(MAIN)
        .map_or(Ok(()), |window| window.reload())
}

/// Puts another window in the place of this one. If it's hidden, the next one can wait until the owner
/// asks for it. It takes until the portal is there, so never call this on the main thread.
fn replace_window<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let start = app.state::<Arc<StartScreen>>();
    let turn = start.turn();
    let Some(window) = app.get_webview_window(MAIN) else {
        return Ok(());
    };
    let was_visible = window.is_visible().unwrap_or(true);
    let was_minimized = window.is_minimized().unwrap_or(false);
    window::close_to_reopen(app)?;
    if !was_visible {
        return Ok(());
    }
    window::open(app)?;
    if was_minimized && let Some(window) = app.get_webview_window(MAIN) {
        window.minimize()?;
    }
    drop(turn);
    if app.state::<Arc<DesktopAdapter>>().has_server() {
        // It opened on a blank page. Without a server, it's on the start screen.
        crate::enter_portal(app);
    }
    Ok(())
}

/// Watches the processes of this window. On macOS the app hears of them from Tauri.
#[cfg(windows)]
pub fn watch<R: Runtime>(window: &WebviewWindow<R>) {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_PROCESS_FAILED_KIND,
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        },
        ProcessFailedEventHandler,
    };

    let app = window.app_handle().clone();
    let watched = window.with_webview(move |webview| {
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, event| {
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            if let Some(event) = event {
                // SAFETY: The event lives until this returns, and it writes to a value of its own type.
                unsafe { event.ProcessFailedKind(&raw mut kind)? };
                match kind {
                    COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => {
                        recover(&app, Lost::Window);
                    }
                    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => {
                        recover(&app, Lost::Page);
                    }
                    // WebView2 starts the others again itself.
                    _ => {}
                }
            }
            Ok(())
        }));
        let mut token = 0;
        // SAFETY: This is the window's thread, which WebView2 belongs to. The token isn't needed again,
        // because the handler stays for as long as the window.
        let added = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|webview| webview.add_ProcessFailed(&handler, &raw mut token))
        };
        if let Err(error) = added {
            log::warn!("The app won't notice if the page crashes: {error}.");
        }
    });
    if let Err(error) = watched {
        log::warn!("The app won't notice if the page crashes: {error}.");
    }
}

/// Watches the process of this window's page.
#[cfg(target_os = "linux")]
pub fn watch<R: Runtime>(window: &WebviewWindow<R>) {
    use webkit2gtk::WebViewExt as _;

    let app = window.app_handle().clone();
    let watched = window.with_webview(move |webview| {
        webview
            .inner()
            .connect_web_process_terminated(move |_, _| recover(&app, Lost::Page));
    });
    if let Err(error) = watched {
        log::warn!("The app won't notice if the page crashes: {error}.");
    }
}

#[cfg(test)]
mod tests {
    use factory_desktop_protocol::PageEvent;
    use tauri_plugin_window_state::AppHandleExt as _;

    use super::*;
    use crate::tests::{next_question, started_app};

    #[test]
    fn events_wait_until_a_page_that_crashed_is_back() {
        let (app, data) = started_app("crashed");
        let events = app.state::<Arc<PageEvents>>();
        events.page_finished();
        recover(app.handle(), Lost::Page);
        let href = "/runs/3f".to_owned().try_into().unwrap();
        assert_eq!(events.deliver(&PageEvent::Open { href }), None);
        assert_eq!(events.page_finished().len(), 1);
        std::fs::remove_dir_all(data).unwrap();
    }

    /// WebView2 can report the end of what was still loading after the crash.
    #[test]
    fn only_a_new_page_counts_as_back() {
        let events = PageEvents::default();
        let crashed = events.page_started();
        events.page_finished();
        assert!(!events.is_past(crashed));
        events.page_started();
        assert!(!events.is_past(crashed));
        events.page_finished();
        assert!(events.is_past(crashed));
    }

    /// A mock window never says that it's gone, so there's no room for another one.
    #[test]
    fn an_owner_whose_window_cannot_come_back_hears_of_it() {
        let (app, data) = started_app("no-way-back");
        recover(app.handle(), Lost::Window);
        assert_eq!(next_question(&app).text, StartupIssue::Window.message());
        // It would have the same size and place.
        assert!(data.join(app.handle().filename()).exists());
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn a_page_that_keeps_crashing_takes_longer_to_come_back() {
        let crashes = Crashes::default();
        let began = Instant::now();
        let pause = |seconds| {
            crashes
                .pause(began + Duration::from_secs(seconds))
                .as_secs()
        };
        assert_eq!([0, 1, 3, 9, 25].map(pause), [0, 1, 5, 15, 15]);
        // Long after that, it's a new problem.
        assert_eq!(pause(1_000), 0);
    }
}
