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
mod proxy;

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::{fs::OpenOptions, io::Write as _, path::Path};

const STARTUP_EXIT_CODE: i32 = 1;
const STARTUP_ERROR_MESSAGE: &str = "Software Factory could not start. Close any other running instance, verify that the installation is complete and that the data directory is writable, then try again.";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StartupFailure {
    Builder,
    Setup,
    Run(i32),
}

impl std::fmt::Display for StartupFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Builder => formatter.write_str("the desktop application could not be built"),
            Self::Setup => formatter.write_str("desktop startup failed"),
            Self::Run(code) => {
                write!(formatter, "the desktop application exited with code {code}")
            }
        }
    }
}

fn main() {
    let adapter = Arc::new(adapter::DesktopAdapter::default());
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
    show_error: impl FnOnce(),
) -> i32 {
    match result {
        Ok(()) => 0,
        Err(failure) => {
            stop();
            eprintln!("Software Factory could not start: {failure}");
            show_error();
            STARTUP_EXIT_CODE
        }
    }
}

fn run(adapter: Arc<adapter::DesktopAdapter>) -> Result<(), StartupFailure> {
    use tauri::{Manager as _, RunEvent};

    let setup_failed = Arc::new(AtomicBool::new(false));
    let setup_failed_for_hook = Arc::clone(&setup_failed);
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::clone(&adapter));
    #[cfg(feature = "desktop-e2e")]
    let builder = builder
        .plugin(tauri_plugin_wdio::init())
        .plugin(tauri_plugin_wdio_webdriver::init());

    let app = builder
        .setup(move |app| {
            if let Err(error) = start_shell(app) {
                if std::env::var_os("FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS").is_some() {
                    eprintln!("[ERROR] Software Factory desktop startup failed: {error}");
                }
                app.state::<Arc<adapter::DesktopAdapter>>().stop();
                setup_failed_for_hook.store(true, Ordering::Release);
                app.handle().exit(STARTUP_EXIT_CODE);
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
            } => label == "main",
            _ => false,
        };
        if stop {
            app.state::<Arc<adapter::DesktopAdapter>>().stop();
        }
    });
    if setup_failed.load(Ordering::Acquire) {
        Err(StartupFailure::Setup)
    } else if exit_code == 0 {
        Ok(())
    } else {
        Err(StartupFailure::Run(exit_code))
    }
}

fn start_shell<R: tauri::Runtime>(
    app: &mut tauri::App<R>,
) -> Result<(), Box<dyn std::error::Error>> {
    use std::path::PathBuf;

    use tauri::{
        Manager, WebviewUrl,
        webview::{NewWindowResponse, WebviewWindowBuilder},
    };

    let stage_dir = std::env::var_os("FACTORY_DESKTOP_STAGE")
        .map(PathBuf::from)
        .unwrap_or(app.path().resource_dir()?.join("runtime"));
    let data_dir = desktop_data_dir(
        app.path().app_data_dir()?,
        std::env::var_os("FACTORY_DESKTOP_SMOKE_DATA_DIR"),
    );
    let github_client_id = std::env::var("FACTORY_GITHUB_CLIENT_ID").ok();
    let binding = app.state::<Arc<adapter::DesktopAdapter>>().start(
        &stage_dir,
        &data_dir,
        github_client_id.as_deref(),
    )?;
    let origin = binding.origin.clone();
    let navigation_origin = origin.clone();
    let new_window_origin = origin.clone();
    let page_ready_origin = origin.clone();
    let smoke_ready_file =
        std::env::var_os("FACTORY_DESKTOP_SMOKE_READY_FILE").map(std::path::PathBuf::from);
    let window_builder =
        WebviewWindowBuilder::new(app, "main", WebviewUrl::External("about:blank".parse()?))
            .title("Software Factory")
            .visible(false)
            .on_navigation(move |url| {
                if url.as_str() == "about:blank" || navigation_origin.allows_navigation(url) {
                    return true;
                }
                open_external(url);
                false
            })
            .on_new_window(move |url, _| {
                if !new_window_origin.allows_navigation(&url) {
                    open_external(&url);
                }
                NewWindowResponse::Deny
            })
            .on_page_load(move |_window, payload| {
                if !matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                    || payload.url() != page_ready_origin.as_url()
                {
                    return;
                }
                let Some(file) = smoke_ready_file.as_deref() else {
                    return;
                };
                if let Err(error) = publish_smoke_ready(file, page_ready_origin.as_url()) {
                    eprintln!("[ERROR] Could not publish desktop page readiness: {error}");
                }
            });
    let window = window_builder.build()?;
    window.set_cookie(binding.proof)?;
    window.navigate(origin.as_url().clone())?;
    window.show()?;
    Ok(())
}

fn publish_smoke_ready(file: &Path, origin: &url::Url) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(file) {
        Ok(mut output) => {
            writeln!(output, "{}", origin.as_str())?;
            output.sync_all()
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error),
    }
}

fn desktop_data_dir(
    default: std::path::PathBuf,
    smoke_override: Option<std::ffi::OsString>,
) -> std::path::PathBuf {
    smoke_override
        .map(std::path::PathBuf::from)
        .unwrap_or(default)
}

fn show_startup_error() {
    let _ = rfd::MessageDialog::new()
        .set_title("Software Factory")
        .set_description(STARTUP_ERROR_MESSAGE)
        .set_level(rfd::MessageLevel::Error)
        .set_buttons(rfd::MessageButtons::Ok)
        .show();
}

fn open_external(url: &url::Url) {
    if external::should_open_externally(url) {
        let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    }
}

#[cfg(test)]
mod tests;
