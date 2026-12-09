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

use std::sync::{Arc, Mutex};

const STARTUP_EXIT_CODE: i32 = 1;
const RUNTIME_EXIT_CODE: i32 = 2;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StartupIssue {
    AlreadyRunning,
    DataDirectory,
    Owner,
    Vault,
    Runtime,
    Unknown,
}

impl StartupIssue {
    fn from_error(error: &(dyn std::error::Error + 'static)) -> Self {
        let mut error = Some(error);
        while let Some(current) = error {
            let text = current.to_string();
            let kind = current
                .downcast_ref::<std::io::Error>()
                .map(std::io::Error::kind);
            if text.contains("Another Factory process owns this data directory") {
                return Self::AlreadyRunning;
            }
            if text.contains("Desktop instance lock") {
                return if kind == Some(std::io::ErrorKind::WouldBlock) {
                    Self::AlreadyRunning
                } else {
                    Self::DataDirectory
                };
            }
            if text.contains("Desktop data directory")
                || text.contains("data directory is not writable")
            {
                return Self::DataDirectory;
            }
            if text.contains("GitHub App does not match the Factory owner") {
                return Self::Owner;
            }
            if text.contains("Desktop vault key")
                || text.contains("credential vault")
                || text.contains("native credential vault")
            {
                return Self::Vault;
            }
            if text.contains("Desktop runtime paths")
                || text.contains("Desktop guardian launch")
                || text.contains("Packaged portal files")
                || text.contains("Invalid desktop readiness")
            {
                return Self::Runtime;
            }
            if kind == Some(std::io::ErrorKind::PermissionDenied) {
                return Self::DataDirectory;
            }
            error = current.source();
        }
        Self::Unknown
    }

    fn message(self) -> &'static str {
        match self {
            Self::AlreadyRunning => {
                "Another Software Factory instance is already using its data directory. Close that instance and try again."
            }
            Self::DataDirectory => {
                "Software Factory cannot access its data directory. Check that the folder is writable and that the operating system allows the app to use it."
            }
            Self::Owner => {
                "This desktop data directory belongs to a different GitHub App. Restore the original app configuration or rebind the owner, then try again."
            }
            Self::Vault => {
                "Software Factory could not open its credential vault. Unlock the operating system's secure store for the same desktop account, then try again."
            }
            Self::Runtime => {
                "The Software Factory installation is incomplete. Repair or reinstall the application, then try again."
            }
            Self::Unknown => {
                "Software Factory could not start. Verify the installation and data directory, then try again."
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StartupFailure {
    Builder,
    Setup(StartupIssue),
    Run(i32),
    Runtime(i32),
}

impl std::fmt::Display for StartupFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Builder => formatter.write_str("the desktop application could not be built"),
            Self::Setup(issue) => {
                write!(formatter, "desktop startup failed: {}", issue.message())
            }
            Self::Run(code) => {
                write!(formatter, "the desktop application exited with code {code}")
            }
            Self::Runtime(code) => {
                write!(
                    formatter,
                    "the desktop runtime exited unexpectedly with code {code}"
                )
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
    show_error: impl FnOnce(StartupIssue),
) -> i32 {
    match result {
        Ok(()) => 0,
        Err(failure) => {
            let exit_code = if matches!(failure, StartupFailure::Runtime(_)) {
                RUNTIME_EXIT_CODE
            } else {
                STARTUP_EXIT_CODE
            };
            stop();
            eprintln!("Software Factory could not start: {failure}");
            if !matches!(failure, StartupFailure::Runtime(_)) {
                let issue = match failure {
                    StartupFailure::Setup(issue) => issue,
                    _ => StartupIssue::Unknown,
                };
                show_error(issue);
            }
            exit_code
        }
    }
}

fn run(adapter: Arc<adapter::DesktopAdapter>) -> Result<(), StartupFailure> {
    use tauri::{Manager as _, RunEvent};

    let setup_failure = Arc::new(Mutex::new(None));
    let setup_failure_for_hook = Arc::clone(&setup_failure);
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::clone(&adapter));

    let app = builder
        .setup(move |app| {
            if let Err(error) = start_shell(app) {
                let issue = StartupIssue::from_error(error.as_ref());
                eprintln!(
                    "Software Factory desktop startup failed: {}",
                    issue.message()
                );
                app.state::<Arc<adapter::DesktopAdapter>>().stop();
                if let Ok(mut failure) = setup_failure_for_hook.lock() {
                    *failure = Some(issue);
                }
                app.handle().exit(STARTUP_EXIT_CODE);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .map_err(|_| StartupFailure::Builder)?;
    let exit_code = app.run_return(move |app, event| {
        let sidecar_exited =
            matches!(&event, RunEvent::MainEventsCleared) && adapter.sidecar_exited();
        if sidecar_exited {
            app.exit(RUNTIME_EXIT_CODE);
        }
        let stop = sidecar_exited
            || match event {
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
    if let Some(issue) = setup_failure.lock().ok().and_then(|failure| *failure) {
        Err(StartupFailure::Setup(issue))
    } else if exit_code == 0 {
        Ok(())
    } else if exit_code == RUNTIME_EXIT_CODE {
        Err(StartupFailure::Runtime(exit_code))
    } else {
        Err(StartupFailure::Run(exit_code))
    }
}

fn start_shell<R: tauri::Runtime>(
    app: &mut tauri::App<R>,
) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::{
        Manager, WebviewUrl,
        webview::{NewWindowResponse, WebviewWindowBuilder},
    };

    let stage_dir = app.path().resource_dir()?.join("runtime");
    let data_dir = app.path().app_data_dir()?;
    let github_client_id = std::env::var("FACTORY_GITHUB_CLIENT_ID").ok();
    let binding = app.state::<Arc<adapter::DesktopAdapter>>().start(
        &stage_dir,
        &data_dir,
        github_client_id.as_deref(),
    )?;
    let origin = binding.origin.clone();
    let navigation_origin = origin.clone();
    let new_window_origin = origin.clone();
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
            });
    let window = window_builder.build()?;
    window.set_cookie(binding.proof)?;
    window.navigate(origin.as_url().clone())?;
    window.show()?;
    Ok(())
}

fn show_startup_error(issue: StartupIssue) {
    let _ = rfd::MessageDialog::new()
        .set_title("Software Factory")
        .set_description(issue.message())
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
