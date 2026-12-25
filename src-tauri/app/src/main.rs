#![cfg_attr(all(not(debug_assertions), windows), windows_subsystem = "windows")]
#[cfg(not(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(target_os = "windows", target_arch = "x86_64"),
    all(target_os = "macos", target_arch = "aarch64")
)))]
compile_error!(
    "The Software Factory desktop application supports Linux x64, Windows x64 and macOS Apple Silicon."
);

mod actions;
pub mod adapter;
mod awake;
#[cfg(any(not(target_os = "macos"), test))]
mod badge;
#[cfg(target_os = "macos")]
mod dock;
mod external;
mod issue;
mod logging;
mod login;
// Windows builds it only in its tests, so that a mistake shows before anyone gets to a Mac.
#[cfg(any(target_os = "macos", all(test, windows)))]
mod menu;
mod native;
mod notify;
#[cfg(windows)]
mod notify_windows;
mod page;
mod proxy;
mod quit;
mod reach;
mod saved;
mod server;
mod settings;
mod start_screen;
mod status;
mod storage;
mod tray;
mod window;

use std::{
    error::Error,
    io,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Instant,
};

use factory_desktop_protocol::PipeMessage;
use tauri::{AppHandle, Context, Manager as _, RunEvent, Runtime, WindowEvent};
use tauri_plugin_dialog::{
    DialogExt as _, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use tauri_plugin_window_state::StateFlags;

use adapter::DesktopAdapter;
use issue::{StartupFailure, StartupIssue};
use notify::{Notice, Notifier};
use page::PageEvents;
use quit::Quitting;
use saved::SavedFiles;
use server::{RestartPolicy, ServerEvent, ServerKeeper};
use settings::SettingsStore;
use start_screen::StartScreen;
use status::{Phase, StatusBoard};

const STARTUP_EXIT_CODE: i32 = 1;

fn main() {
    let adapter = Arc::new(DesktopAdapter::default());
    let exit_code = finish_startup(
        run(Arc::clone(&adapter)),
        || adapter.stop(),
        show_startup_error,
    );
    if exit_code != 0 {
        std::process::exit(exit_code);
    }
}

fn finish_startup(
    result: Result<(), StartupFailure>,
    stop: impl FnOnce(),
    show_error: impl FnOnce(StartupIssue),
) -> i32 {
    let Err(failure) = result else {
        return 0;
    };
    stop();
    eprintln!("Software Factory stopped: {failure}");
    // Once the app runs, it shows its errors itself.
    if failure == StartupFailure::Builder {
        show_error(StartupIssue::Unknown);
    }
    STARTUP_EXIT_CODE
}

fn run(adapter: Arc<DesktopAdapter>) -> Result<(), StartupFailure> {
    let launched = Instant::now();
    let at_sign_in = login::is_at_sign_in(std::env::args());
    let builder = tauri::Builder::default()
        // Keep this first: a second copy has to end before it touches anything.
        .plugin(tauri_plugin_single_instance::init(|app, arguments, _| {
            // Nobody asked for a window at sign-in.
            if !login::is_at_sign_in(arguments) {
                quit::launched_again(app);
            }
        }))
        .plugin(login::plugin())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                // Not `VISIBLE`: the plugin would show the window before it's ready.
                .with_state_flags(
                    StateFlags::SIZE
                        | StateFlags::POSITION
                        | StateFlags::MAXIMIZED
                        | StateFlags::FULLSCREEN,
                )
                .build(),
        )
        .manage(adapter)
        .manage(Arc::new(PageEvents::default()))
        .manage(Arc::new(StartScreen::default()))
        .manage(Arc::new(StatusBoard::default()))
        .manage(Arc::new(Quitting::default()))
        .manage(Arc::new(SavedFiles::default()))
        .invoke_handler(start_screen::only_here(tauri::generate_handler![
            start_screen::retry,
            start_screen::show_logs,
            start_screen::quit
        ]))
        .setup(move |app| {
            set_up(app.handle(), launched, at_sign_in);
            Ok(())
        });
    #[cfg(not(windows))]
    let builder = builder.plugin(notify::plugin());
    let app = builder
        .build(context())
        .map_err(|_| StartupFailure::Builder)?;
    let (env, quitting) = (app.env(), Arc::clone(&app.state::<Arc<Quitting>>()));
    let exit_code = app.run_return(follow_app);
    quitting.finish(&env);
    match exit_code {
        0 => Ok(()),
        exit_code => Err(StartupFailure::Run(exit_code)),
    }
}

/// The app's configuration, permissions and pages. On macOS a program can hold only one copy of what
/// this macro makes, so the tests come here too.
fn context<R: Runtime>() -> Context<R> {
    tauri::generate_context!()
}

fn set_up(app: &AppHandle, launched: Instant, at_sign_in: bool) {
    #[cfg(not(windows))]
    notify::follow_clicks(app);
    if at_sign_in {
        // First, so that it can say why there's no tray.
        logging::open_log(app);
        tray::create(app);
    }
    match start(app, at_sign_in) {
        Ok(Some(opened)) => log::info!(
            "The window opened {:.1?} after the app started.",
            opened - launched
        ),
        Ok(None) => log::info!("The app started in the tray."),
        Err(error) => fail_without_window(app, &error),
    }
    app.state::<Arc<StartScreen>>().set_up();
    #[cfg(target_os = "macos")]
    {
        if let Err(error) = menu::create(app) {
            log::warn!("The app keeps the system's own menu: {error}.");
        }
        dock::ask_before_quitting(app);
    }
    if !at_sign_in {
        // After the window, which the owner is waiting for.
        tray::create(app);
    }
    login::renew(app);
}

/// Opens the window and starts the server. Only what the window needs comes before it. If that fails,
/// the window opens all the same, and says so. Returns the time when it was open.
///
/// At sign-in nobody is waiting for the window, so the tray is enough. Without one, the window starts
/// out minimized.
fn start<R: Runtime>(app: &AppHandle<R>, at_sign_in: bool) -> tauri::Result<Option<Instant>> {
    let had_portal = app.state::<Arc<DesktopAdapter>>().binding().is_ok();
    let portal = open_portal(app);
    // After the data folder. Without one, nobody can tell whether there are settings.
    open_settings(app);
    if portal.is_ok() && !had_portal {
        // If there's a window already, it was made without the portal's address.
        window::close_to_reopen(app)?;
    }
    let opened = if at_sign_in && tray::is_available(app) {
        None
    } else {
        window::open(app)?;
        Some(Instant::now())
    };
    if at_sign_in && let Some(window) = app.get_webview_window(window::MAIN) {
        let _ = window.minimize();
    }
    logging::open_log(app);
    let settings = app.try_state::<Arc<SettingsStore>>();
    if let Some(problem) = settings.and_then(|settings| settings.problem()) {
        log::warn!("The defaults apply for now, because the settings file {problem}.");
    }
    if let Err(issue) = portal.and_then(|()| start_server(app, at_sign_in)) {
        set_phase(app, Phase::Stopped);
        say_it_stopped(app, issue, &notify::show_notice);
    }
    Ok(opened)
}

/// Opens the app's own settings, or gives a file that couldn't be used another chance. If the system
/// can't say where the data folder is, the window opens without them and says what's wrong.
fn open_settings<R: Runtime>(app: &AppHandle<R>) {
    if let Some(settings) = app.try_state::<Arc<SettingsStore>>() {
        settings.read_again();
    } else if let Ok(data) = app.path().app_local_data_dir() {
        app.manage(Arc::new(SettingsStore::open(&data)));
    }
}

/// Opens the data folder, with the page's saved storage, and takes the portal's address.
fn open_portal<R: Runtime>(app: &AppHandle<R>) -> Result<(), StartupIssue> {
    let data = app.path().app_local_data_dir();
    data.map_err(io::Error::other)
        .and_then(|data| {
            let native = native::AppNative::new(app.clone());
            app.state::<Arc<DesktopAdapter>>()
                .open(&data, Arc::new(native))
        })
        .map_err(|error| StartupIssue::from_error(&error))
}

fn start_server<R: Runtime>(app: &AppHandle<R>, at_sign_in: bool) -> Result<(), StartupIssue> {
    // On macOS this fails if the folder isn't there.
    let resources = app.path().resource_dir();
    let resources = resources.map_err(|_| StartupIssue::Runtime)?;
    let spawn = || -> Result<_, Box<dyn Error>> {
        let data = app.path().app_local_data_dir()?;
        let client_id = std::env::var("FACTORY_GITHUB_CLIENT_ID").ok();
        Ok(ServerKeeper::spawn(
            server::packaged_server(resources.join("runtime"), data, client_id),
            RestartPolicy::default(),
            follow_server(app.clone(), Notifier::new(at_sign_in), notify::show_notice),
        )?)
    };
    let server = spawn().map_err(|error| StartupIssue::from_error(error.as_ref()))?;
    app.manage(Arc::new(server));
    Ok(())
}

/// Does once more what didn't work. It waits for the window, so never call it on the main thread.
fn try_again<R: Runtime>(app: &AppHandle<R>) {
    let start_screen = app.state::<Arc<StartScreen>>();
    let Some(_alone) = start_screen.try_alone() else {
        return;
    };
    start_screen::show(app, None);
    open_settings(app);
    if app.state::<Arc<DesktopAdapter>>().has_server() {
        enter_portal(app);
        return;
    }
    set_phase(app, Phase::Starting);
    if let Some(server) = app.try_state::<Arc<ServerKeeper>>() {
        server.retry();
    } else {
        let turn = start_screen.turn();
        let started = start(app, false);
        drop(turn);
        if let Err(error) = started {
            fail_without_window(app, &error);
        }
    }
}

/// Lets the tray say how the server is. Until it reports again, nothing else does.
fn set_phase<R: Runtime>(app: &AppHandle<R>, phase: Phase) {
    tray::tell(app, |board| board.set_phase(phase));
}

/// Connects the portal to whichever server runs, and takes what the server says. This is called on the
/// server's thread, so nothing here may wait for the owner or the window, or for a lock that the
/// window's thread can hold for long.
///
/// The tests bring their own `show_notice`, so that nothing shows up on this desktop.
fn follow_server<R: Runtime>(
    app: AppHandle<R>,
    notifier: Notifier,
    show_notice: impl Fn(&AppHandle<R>, &Notice) + Send + Sync + 'static,
) -> impl Fn(ServerEvent) + Send + 'static {
    let show_notice = Arc::new(show_notice);
    let notifier = Mutex::new(notifier);
    let show_news = Arc::clone(&show_notice);
    let notify = move |app: &AppHandle<R>, message: &PipeMessage| {
        let settings = app.try_state::<Arc<SettingsStore>>();
        let settings = settings.map(|settings| settings.get()).unwrap_or_default();
        let in_front = app.state::<Arc<PageEvents>>().is_in_front();
        let mut notifier = notifier.lock().unwrap_or_else(PoisonError::into_inner);
        let notice = match message {
            PipeMessage::Status(status) => notifier.on_status(status, &settings, in_front),
            PipeMessage::Ended(ended) => notifier.on_ended(ended, &settings, in_front),
        };
        if let Some(notice) = notice {
            show_news(app, &notice);
        }
    };
    let stopped = move |app: &AppHandle<R>, issue: StartupIssue| {
        set_phase(app, Phase::Stopped);
        let (handle, show_notice) = (app.clone(), Arc::clone(&show_notice));
        let _ = app.run_on_main_thread(move || say_it_stopped(&handle, issue, &*show_notice));
    };
    move |event| {
        let adapter = app.state::<Arc<DesktopAdapter>>();
        match event {
            ServerEvent::Ready { port, channel } => {
                open_settings(&app);
                // Whatever kept the app from starting is over.
                start_screen::show(&app, None);
                adapter.attach(port, channel);
                set_phase(&app, Phase::Running);
                let app = app.clone();
                thread::spawn(move || enter_portal(&app));
            }
            ServerEvent::Message(message) => {
                notify(&app, &message);
                if let PipeMessage::Status(status) = message {
                    tray::tell(&app, |board| board.set_status(status));
                }
            }
            ServerEvent::Restarting => {
                adapter.detach();
                set_phase(&app, Phase::Restarting);
            }
            ServerEvent::Failed(issue) => stopped(&app, issue),
            ServerEvent::GaveUp(issue) => {
                adapter.detach();
                stopped(&app, issue);
            }
        }
    }
}

/// Tells the owner that the server won't start again by itself: with a question over the portal, on
/// the start screen, or in a notification if there's no window to see. Call it on the main thread.
fn say_it_stopped<R: Runtime>(
    app: &AppHandle<R>,
    issue: StartupIssue,
    show_notice: &impl Fn(&AppHandle<R>, &Notice),
) {
    if app.state::<Arc<DesktopAdapter>>().is_stopped() {
        return;
    }
    let window = app.get_webview_window(window::MAIN);
    if !window.as_ref().is_some_and(window::is_visible) {
        show_notice(app, &notify::stopped_notice());
    }
    if window.is_some() && app.state::<Arc<StartScreen>>().has_left() {
        ask_what_next(app, issue);
    } else {
        start_screen::show(app, Some(issue));
    }
}

/// Sends the window to the portal. If that fails, the start screen says so.
fn enter_portal<R: Runtime>(app: &AppHandle<R>) {
    if let Err(error) = window::show_portal(app)
        && !app.state::<Arc<DesktopAdapter>>().is_stopped()
    {
        start_screen::show_portal_problem(app, &error);
    }
}

/// Remembers whether the owner is looking at the window.
fn follow_focus<R: Runtime>(app: &AppHandle<R>, event: &WindowEvent) {
    let in_front = match event {
        WindowEvent::Focused(focused) => *focused,
        WindowEvent::Destroyed => false,
        _ => return,
    };
    app.state::<Arc<PageEvents>>().set_in_front(in_front);
    if in_front && let Some(window) = app.get_webview_window(window::MAIN) {
        // Windows makes a new taskbar button shortly after a hidden window shows.
        tray::mark(&window, &app.state::<Arc<StatusBoard>>().view());
    }
}

/// Follows the app to its end, and stops what it started.
fn follow_app<R: Runtime>(app: &AppHandle<R>, event: RunEvent) {
    match event {
        RunEvent::WindowEvent {
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } => {
            if app.state::<Arc<StartScreen>>().shows_problem() {
                // The app can't start, so nothing is lost with the window.
                stop(app);
            } else {
                api.prevent_close();
                let app = app.clone();
                thread::spawn(move || window::put_away(&app));
            }
        }
        RunEvent::WindowEvent { event, .. } => follow_focus(app, &event),
        // The last window is gone. The app lives on in the tray.
        RunEvent::ExitRequested {
            code: None, api, ..
        } if !app.state::<Arc<DesktopAdapter>>().is_stopped() => api.prevent_exit(),
        // A click on the app in the Dock.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => window::show(app, None),
        RunEvent::Exit | RunEvent::ExitRequested { .. } => stop(app),
        _ => {}
    }
}

/// Stops the server, and what connects the window to it. Waits for that, up to 10 seconds.
fn stop<R: Runtime>(app: &AppHandle<R>) {
    app.state::<Arc<DesktopAdapter>>().stop();
    if let Some(server) = app.try_state::<Arc<ServerKeeper>>() {
        server.stop();
    }
}

/// Without a window there's no start screen either, so a plain dialog says that the app can't start.
fn fail_without_window<R: Runtime>(app: &AppHandle<R>, error: &tauri::Error) {
    if app.state::<Arc<DesktopAdapter>>().is_stopped() {
        return;
    }
    logging::open_log(app);
    log::error!("The app can't open its window: {error}.");
    let handle = app.clone();
    app.dialog()
        .message(StartupIssue::Unknown.message())
        .kind(MessageDialogKind::Error)
        .show(move |_| handle.exit(STARTUP_EXIT_CODE));
}

const SHOW_LOGS: &str = "Show logs";
const QUIT: &str = "Quit";
const TRY_AGAIN: &str = "Try again";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Choice {
    TryAgain,
    ShowLogs,
    Quit,
}

/// Asks what to do with a server that keeps stopping. The page stays open behind the question. If the
/// window is hidden, [`window::show`] asks once the owner looks.
fn ask_what_next<R: Runtime>(app: &AppHandle<R>, issue: StartupIssue) {
    static ASKING: AtomicBool = AtomicBool::new(false);

    let handle = app.clone();
    // Any other thread would have to wait for the window here.
    let _ = app.run_on_main_thread(move || {
        if handle.state::<Arc<DesktopAdapter>>().is_stopped() {
            return;
        }
        let Some(window) = handle
            .get_webview_window(window::MAIN)
            .filter(window::is_visible)
        else {
            return start_screen::show(&handle, Some(issue));
        };
        if ASKING.swap(true, Ordering::Relaxed) {
            return;
        }
        // From here on, the question has it.
        start_screen::show(&handle, None);
        let question = handle
            .dialog()
            .message(question(issue))
            .kind(MessageDialogKind::Error)
            .buttons(choices())
            .parent(&window);
        question.show_with_result(move |answer| {
            ASKING.store(false, Ordering::Relaxed);
            follow_choice(&handle, issue, chosen(&answer));
        });
    });
}

fn follow_choice<R: Runtime>(app: &AppHandle<R>, issue: StartupIssue, choice: Choice) {
    match choice {
        Choice::TryAgain => {
            set_phase(app, Phase::Starting);
            app.state::<Arc<ServerKeeper>>().retry();
        }
        Choice::ShowLogs => {
            logging::show_logs(app);
            ask_what_next(app, issue);
        }
        Choice::Quit => {
            // The owner may still decide to stay, and then nothing has started the server.
            app.state::<Arc<StartScreen>>().keep(issue);
            quit::request_quit(app);
        }
    }
}

fn question(issue: StartupIssue) -> String {
    let problem = issue.message();
    format!("{problem} Your page is still open, so nothing you typed is lost.")
}

/// Enter presses the first button. Escape and closing count as the last one. The question can come up
/// while the owner is typing, so neither of them quits.
fn choices() -> MessageDialogButtons {
    MessageDialogButtons::YesNoCancelCustom(SHOW_LOGS.into(), QUIT.into(), TRY_AGAIN.into())
}

fn chosen(answer: &MessageDialogResult) -> Choice {
    match answer {
        MessageDialogResult::Custom(label) if label == SHOW_LOGS => Choice::ShowLogs,
        MessageDialogResult::Custom(label) if label == QUIT => Choice::Quit,
        _ => Choice::TryAgain,
    }
}

/// Says that the app couldn't be built. Without a running app, `rfd` would wait for GTK forever.
#[cfg(target_os = "linux")]
fn show_startup_error(issue: StartupIssue) {
    eprintln!("{}", issue.message());
}

#[cfg(not(target_os = "linux"))]
fn show_startup_error(issue: StartupIssue) {
    let _ = rfd::MessageDialog::new()
        .set_title("Software Factory")
        .set_description(issue.message())
        .set_level(rfd::MessageLevel::Error)
        .set_buttons(rfd::MessageButtons::Ok)
        .show();
}

#[cfg(test)]
mod tests;
