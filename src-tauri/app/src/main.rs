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
mod storage;

use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
};

const STARTUP_EXIT_CODE: i32 = 1;
const RUNTIME_EXIT_CODE: i32 = 2;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum StartupIssue {
    AlreadyRunning,
    DataDirectory,
    Owner,
    Vault,
    UpgradeTooOld,
    UpgradeBlocked,
    CredentialCleanup,
    Runtime,
    RuntimeExited,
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
            if text.contains("Database too old to upgrade") {
                return Self::UpgradeTooOld;
            }
            if text.contains("Database upgrade blocked") {
                return Self::UpgradeBlocked;
            }
            if text.contains("Credential cleanup failed") {
                return Self::CredentialCleanup;
            }
            if text.contains("Desktop vault key")
                || text.contains("credential vault")
                || text.contains("native credential vault")
            {
                return Self::Vault;
            }
            if text.contains("Desktop runtime paths")
                || text.contains("Desktop sidecar launch")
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
                "Software Factory could not open its credential vault. Unlock the secure store for the same desktop account. If the vault or key is missing or invalid, restore both databases from the same backup and use the matching vault key before restarting."
            }
            Self::UpgradeTooOld => {
                "Software Factory can't upgrade this database, because it is from a much older version. Start the build tagged schema-v56 once, then start this one. Nothing was changed."
            }
            Self::UpgradeBlocked => {
                "Database upgrade blocked. Keep using the previous version for unsupported run or job history. If only pending writes block the upgrade, reconcile them there and retry. If the previous version no longer starts, first restore both databases from the newest backups/pre-migration-vN-... folder, where N is that version's schema number."
            }
            Self::CredentialCleanup => {
                "Credential cleanup failed. Check that both databases are writable. If the vault is missing or invalid, restore both databases from the same backup and use the matching vault key before restarting."
            }
            Self::Runtime => {
                "The Software Factory installation is incomplete. Repair or reinstall the application, then try again."
            }
            Self::RuntimeExited => {
                "The Software Factory background service stopped unexpectedly. Restart the application to continue."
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
            let (exit_code, issue) = match failure {
                StartupFailure::Setup(issue) => (STARTUP_EXIT_CODE, issue),
                StartupFailure::Runtime(_) => (RUNTIME_EXIT_CODE, StartupIssue::RuntimeExited),
                StartupFailure::Builder | StartupFailure::Run(_) => {
                    (STARTUP_EXIT_CODE, StartupIssue::Unknown)
                }
            };
            stop();
            eprintln!("Software Factory stopped: {failure}");
            show_error(issue);
            exit_code
        }
    }
}

fn run(adapter: Arc<adapter::DesktopAdapter>) -> Result<(), StartupFailure> {
    use tauri::{Manager as _, RunEvent};

    let setup_failure = Arc::new(Mutex::new(None));
    let setup_failure_for_hook = Arc::clone(&setup_failure);
    let builder = tauri::Builder::default().manage(adapter);

    let app = builder
        .setup(move |app| {
            let paths = (|| -> Result<(PathBuf, PathBuf), Box<dyn std::error::Error>> {
                Ok((
                    app.path().resource_dir()?.join("runtime"),
                    app.path().app_local_data_dir()?,
                ))
            })();
            let (stage_dir, data_dir) = match paths {
                Ok(paths) => paths,
                Err(error) => {
                    record_setup_failure(app.handle(), &setup_failure_for_hook, error.as_ref());
                    return Ok(());
                }
            };
            let handle = app.handle().clone();
            let failure_slot = Arc::clone(&setup_failure_for_hook);
            let spawn_result = thread::Builder::new()
                .name("factory-desktop-startup".into())
                .spawn(move || {
                    let github_client_id = std::env::var("FACTORY_GITHUB_CLIENT_ID").ok();
                    let exit_handle = handle.clone();
                    let adapter = handle.state::<Arc<adapter::DesktopAdapter>>();
                    match adapter.start(
                        &stage_dir,
                        &data_dir,
                        github_client_id.as_deref(),
                        move || {
                            exit_handle.exit(RUNTIME_EXIT_CODE);
                        },
                    ) {
                        Ok(binding) => {
                            let window_handle = handle.clone();
                            let window_failure = Arc::clone(&failure_slot);
                            if handle
                                .run_on_main_thread(move || {
                                    if window_handle
                                        .state::<Arc<adapter::DesktopAdapter>>()
                                        .is_stopped()
                                    {
                                        return;
                                    }
                                    if let Err(error) = open_window(&window_handle, binding) {
                                        record_setup_failure(
                                            &window_handle,
                                            &window_failure,
                                            error.as_ref(),
                                        );
                                    }
                                })
                                .is_err()
                            {
                                adapter.stop();
                            }
                        }
                        Err(error) => {
                            if !adapter.is_stopped() {
                                record_setup_failure(&handle, &failure_slot, &error);
                            }
                        }
                    }
                });
            if let Err(error) = spawn_result {
                record_setup_failure(app.handle(), &setup_failure_for_hook, &error);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .map_err(|_| StartupFailure::Builder)?;
    let exit_code = app.run_return(move |app, event| {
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

fn record_setup_failure<R: tauri::Runtime>(
    handle: &tauri::AppHandle<R>,
    slot: &Mutex<Option<StartupIssue>>,
    error: &(dyn std::error::Error + 'static),
) {
    use tauri::Manager as _;

    let issue = StartupIssue::from_error(error);
    eprintln!(
        "Software Factory desktop startup failed: {}",
        issue.message()
    );
    handle.state::<Arc<adapter::DesktopAdapter>>().stop();
    if let Ok(mut failure) = slot.lock() {
        *failure = Some(issue);
    }
    handle.exit(STARTUP_EXIT_CODE);
}

fn open_window<R: tauri::Runtime>(
    handle: &tauri::AppHandle<R>,
    binding: adapter::WindowBinding,
) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::{
        WebviewUrl,
        webview::{NewWindowResponse, WebviewWindowBuilder},
    };

    let origin = binding.origin;
    let navigation_origin = origin.clone();
    let new_window_origin = origin.clone();
    let window_builder =
        WebviewWindowBuilder::new(handle, "main", WebviewUrl::External("about:blank".parse()?))
            .title("Software Factory")
            .inner_size(1280.0, 840.0)
            .min_inner_size(960.0, 640.0)
            .visible(false)
            .initialization_script(&binding.init_script)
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
