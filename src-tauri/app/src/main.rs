#![cfg_attr(all(not(debug_assertions), windows), windows_subsystem = "windows")]
#[cfg(not(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(target_os = "windows", target_arch = "x86_64"),
    all(target_os = "macos", target_arch = "aarch64")
)))]
compile_error!(
    "The Software Factory desktop application supports Linux x64, Windows x64 and macOS Apple Silicon."
);

pub mod adapter;
mod external;
mod issue;
mod native;
mod page;
mod proxy;
mod server;
mod storage;
mod window;

use std::{
    error::Error,
    io,
    panic::{AssertUnwindSafe, catch_unwind},
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};

use log::{LevelFilter, Log, Metadata, Record};
use tauri::{AppHandle, Manager as _, RunEvent, Runtime, plugin::TauriPlugin};
use tauri_plugin_dialog::{
    DialogExt as _, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use tauri_plugin_log::{RotationStrategy, Target, TargetKind};
use tauri_plugin_window_state::StateFlags;

use adapter::DesktopAdapter;
use issue::{StartupFailure, StartupIssue};
use server::{RestartPolicy, ServerEvent, ServerKeeper};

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
    let failure = Arc::new(OnceLock::new());
    let app = tauri::Builder::default()
        // Keep this first: a second copy has to end before it touches anything.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            window::bring_forward(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                // Not `VISIBLE`: the plugin would show the window before it's ready, or keep it hidden
                // because it was hidden when the app last ended.
                .with_state_flags(
                    StateFlags::SIZE
                        | StateFlags::POSITION
                        | StateFlags::MAXIMIZED
                        | StateFlags::FULLSCREEN,
                )
                .build(),
        )
        .manage(adapter)
        .manage(Arc::new(page::PageEvents::default()))
        .manage(Arc::clone(&failure))
        .setup(move |app| {
            // Returning the error would end the app without a word.
            if let Err(error) = set_up(app.handle(), launched) {
                fail(app.handle(), StartupIssue::from_error(error.as_ref()));
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .map_err(|_| StartupFailure::Builder)?;
    let exit_code = app.run_return(|app, event| {
        let stop = match event {
            RunEvent::Exit | RunEvent::ExitRequested { .. } => true,
            RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::CloseRequested { .. },
                ..
            } => label == window::MAIN,
            _ => false,
        };
        if stop {
            app.state::<Arc<DesktopAdapter>>().stop();
            if let Some(server) = app.try_state::<Arc<ServerKeeper>>() {
                server.stop();
            }
        }
    });
    if let Some(issue) = failure.get() {
        Err(StartupFailure::Setup(*issue))
    } else if exit_code == 0 {
        Ok(())
    } else {
        Err(StartupFailure::Run(exit_code))
    }
}

/// Opens the log and the portal's address, then starts the server. The window opens once there's a
/// portal to show.
fn set_up(app: &AppHandle, launched: Instant) -> Result<(), Box<dyn Error>> {
    let stage = app.path().resource_dir()?.join("runtime");
    let data = app.path().app_local_data_dir()?;
    open_log(app, &data, &mut io::stderr());
    let native = native::AppNative::new(app.clone());
    app.state::<Arc<DesktopAdapter>>()
        .open(&data, Arc::new(native))?;
    let client_id = std::env::var("FACTORY_GITHUB_CLIENT_ID").ok();
    let server = ServerKeeper::spawn(
        server::packaged_server(stage, data, client_id),
        RestartPolicy::default(),
        follow_server(app.clone(), launched),
    )?;
    app.manage(Arc::new(server));
    Ok(())
}

/// Connects the portal to whichever server runs. This is called on the server's thread, so nothing
/// here may wait for the owner or the window.
fn follow_server<R: Runtime>(
    app: AppHandle<R>,
    launched: Instant,
) -> impl Fn(ServerEvent) + Send + 'static {
    move |event| {
        let adapter = app.state::<Arc<DesktopAdapter>>();
        match event {
            ServerEvent::Ready { port, channel } => {
                adapter.attach(port, channel);
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || open_portal(&handle, launched));
            }
            ServerEvent::Restarting => adapter.detach(),
            ServerEvent::Failed(issue) => fail(&app, issue),
            ServerEvent::GaveUp(issue) => {
                adapter.detach();
                ask_what_next(&app, issue);
            }
        }
    }
}

/// Opens the portal's window. After a restart it's still there, and the page finds the new server by
/// itself.
fn open_portal<R: Runtime>(app: &AppHandle<R>, launched: Instant) {
    let adapter = app.state::<Arc<DesktopAdapter>>();
    if adapter.is_stopped() || app.get_webview_window(window::MAIN).is_some() {
        return;
    }
    let opened = adapter
        .binding()
        .map_err(Into::into)
        .and_then(|binding| window::open_window(app, binding));
    match opened {
        Ok(()) => log::info!(
            "The window opened {:.1?} after the app started.",
            launched.elapsed()
        ),
        Err(error) => fail(app, StartupIssue::from_error(error.as_ref())),
    }
}

/// Tells the owner why the app can't start, then ends it.
fn fail<R: Runtime>(app: &AppHandle<R>, issue: StartupIssue) {
    log::error!("The app can't start: {issue:?}.");
    let told = app.state::<Arc<OnceLock<StartupIssue>>>();
    if told.set(issue).is_err() {
        // The owner is still reading about the first issue.
        return;
    }
    let handle = app.clone();
    app.dialog()
        .message(issue.message())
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

/// Asks what to do with a server that keeps stopping. The page stays open behind the question.
fn ask_what_next<R: Runtime>(app: &AppHandle<R>, issue: StartupIssue) {
    static ASKING: AtomicBool = AtomicBool::new(false);

    let handle = app.clone();
    // Any other thread would have to wait for the window here.
    let _ = app.run_on_main_thread(move || {
        if handle.state::<Arc<DesktopAdapter>>().is_stopped()
            || ASKING.swap(true, Ordering::Relaxed)
        {
            return;
        }
        let mut question = handle
            .dialog()
            .message(issue.message())
            .kind(MessageDialogKind::Error)
            .buttons(choices());
        if let Some(window) = handle.get_webview_window(window::MAIN) {
            question = question.parent(&window);
        }
        question.show_with_result(move |answer| {
            ASKING.store(false, Ordering::Relaxed);
            match chosen(&answer) {
                Choice::TryAgain => handle.state::<Arc<ServerKeeper>>().retry(),
                Choice::ShowLogs => {
                    show_logs(&handle);
                    ask_what_next(&handle, issue);
                }
                Choice::Quit => handle.exit(0),
            }
        });
    });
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

/// Where the app and its server say what went wrong, in `desktop.log` and `otel.ndjson`.
fn log_folder(data: &Path) -> PathBuf {
    data.join("telemetry")
}

/// Opens that folder. If it can't, it stays quiet, because the owner is already reading an error.
fn show_logs<R: Runtime>(app: &AppHandle<R>) {
    if let Ok(data) = app.path().app_local_data_dir() {
        let folder = log_folder(&data);
        let _ = adapter::create_data_directory(&folder);
        let _ = tauri_plugin_opener::open_path(folder, None::<&str>);
    }
}

/// Starts the app's log. If it can't be written, the terminal gets the reason and the app runs
/// without one.
fn open_log<R: Runtime>(app: &AppHandle<R>, data: &Path, terminal: &mut impl io::Write) {
    let opened = logger(app, &log_folder(data)).and_then(|(plugin, level, logger)| {
        app.plugin(plugin)?;
        tauri_plugin_log::attach_logger(level, Box::new(Forgiving(logger)))?;
        Ok(())
    });
    if let Err(error) = opened {
        let _ = writeln!(terminal, "Software Factory can't write its log: {error}");
    }
}

type Logger<R> = (TauriPlugin<R>, LevelFilter, Box<dyn Log>);

/// The log holds issues, exit codes, times and counts. Never add a title, a token, or a path or
/// address from the owner's work.
fn logger<R: Runtime>(app: &AppHandle<R>, folder: &Path) -> Result<Logger<R>, Box<dyn Error>> {
    // The plugin would create a folder that others can read.
    adapter::create_data_directory(folder)?;
    let target = Target::new(TargetKind::Folder {
        path: folder.into(),
        file_name: Some("desktop".into()),
    });
    let mut builder = tauri_plugin_log::Builder::new()
        .targets([target])
        .max_file_size(2_000_000)
        .rotation_strategy(RotationStrategy::KeepSome(3))
        .level(LevelFilter::Warn);
    for ours in [
        env!("CARGO_CRATE_NAME"),
        "factory_desktop_protocol",
        "factory_desktop_supervisor",
        "factory_desktop_vault_key",
    ] {
        builder = builder.level_for(ours, LevelFilter::Info);
    }
    Ok(builder.split(app)?)
}

/// Loses a line that can't be written. The plugin's own logger then turns to the terminal, and panics
/// if that's gone too.
struct Forgiving(Box<dyn Log>);

impl Log for Forgiving {
    fn enabled(&self, metadata: &Metadata) -> bool {
        self.0.enabled(metadata)
    }

    fn log(&self, record: &Record) {
        let _ = catch_unwind(AssertUnwindSafe(|| self.0.log(record)));
    }

    fn flush(&self) {
        self.0.flush();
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
