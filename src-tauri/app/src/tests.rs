use std::{
    io::{self, ErrorKind},
    mem,
    path::PathBuf,
    process::ExitStatus,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use factory_desktop_protocol::{Outcome, PipeMessage, Status};
use factory_desktop_supervisor::EndedBeforeReady;
use http::{HeaderMap, StatusCode};
use serde_json::{Value, json};
use tauri::{
    App, AppHandle, Manager as _, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
    async_runtime::block_on,
    ipc::{CallbackFn, InvokeBody},
    test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder, mock_context, noop_assets},
    utils::config::AppDirectoriesOverride,
    webview::InvokeRequest,
};
use tauri_plugin_dialog::MessageDialogResult;
use url::{Position, Url};
use zeroize::Zeroizing;

use crate::{
    adapter::{DesktopAdapter, DesktopOrigin},
    crash::Crashes,
    enter_portal, follow_app, follow_focus, follow_server,
    issue::{StartupFailure, StartupIssue},
    notify::{Notice, Notices, Notifier, tests::ended},
    page::PageEvents,
    proxy::tests::{FakeNative, fake_server, send, temp_dir},
    questions::Questions,
    quit::Quitting,
    saved::SavedFiles,
    server::{RestartPolicy, RunningServer, ServerEvent, ServerKeeper},
    settings::SettingsStore,
    start_screen::{self, StartScreen, start_script},
    status::{StatusBoard, tests::many_waiting},
    try_again,
    window::{self, MAIN},
};

/// A question that a test answers for the owner.
pub(crate) struct Asked {
    pub text: String,
    pub over_window: bool,
    then: Box<dyn FnOnce(MessageDialogResult) + Send>,
}

impl Asked {
    /// Presses the button with this label.
    pub fn answer(self, label: &str) {
        (self.then)(MessageDialogResult::Custom(label.into()));
    }
}

/// What a mock app would have shown outside its window.
#[derive(Default)]
struct Shown {
    questions: Mutex<Vec<Asked>>,
    notices: Mutex<Vec<Notice>>,
}

/// The questions since the last time.
pub(crate) fn asked(app: &App<MockRuntime>) -> Vec<Asked> {
    mem::take(&mut *app.state::<Arc<Shown>>().questions.lock().unwrap())
}

/// The notifications since the last time.
pub(crate) fn noticed(app: &App<MockRuntime>) -> Vec<Notice> {
    mem::take(&mut *app.state::<Arc<Shown>>().notices.lock().unwrap())
}

/// Waits for a question that comes from another thread.
pub(crate) fn next_question(app: &App<MockRuntime>) -> Asked {
    let shown = app.state::<Arc<Shown>>();
    wait_until(|| !shown.questions.lock().unwrap().is_empty());
    asked(app).remove(0)
}

/// An app with mock windows and a data folder of its own, so no test comes near the owner's.
pub(crate) fn mock_app(name: &str) -> (App<MockRuntime>, PathBuf) {
    let data = temp_dir(name);
    let mut context = mock_context(noop_assets());
    context.config_mut().app.app_directories_override =
        Some(AppDirectoriesOverride::Root(data.clone()));
    let app = mock_builder()
        .plugin(window::plugin())
        .build(context)
        .unwrap();
    app.manage(Arc::new(PageEvents::default()));
    app.manage(Arc::new(Crashes::default()));
    app.manage(Arc::new(DesktopAdapter::default()));
    let start = StartScreen::default();
    // Its setup did nothing.
    start.set_up();
    app.manage(Arc::new(start));
    app.manage(Arc::new(StatusBoard::default()));
    app.manage(Arc::new(Quitting::default()));
    app.manage(Arc::new(SavedFiles::default()));
    let shown = Arc::new(Shown::default());
    app.manage(Arc::clone(&shown));
    let questions = Arc::clone(&shown);
    app.manage(Questions::<MockRuntime>(Box::new(
        move |_, over, question, then| {
            questions.questions.lock().unwrap().push(Asked {
                text: question.text,
                over_window: over.is_some(),
                then,
            });
        },
    )));
    app.manage(Notices::<MockRuntime>(Box::new(move |_, notice| {
        shown.notices.lock().unwrap().push(notice.clone());
    })));
    (app, data)
}

/// The app with its data folder open and its window on the start screen, which has loaded.
pub(crate) fn started_app(name: &str) -> (App<MockRuntime>, PathBuf) {
    let (app, data) = mock_app(name);
    app.state::<Arc<DesktopAdapter>>()
        .open(&data, FakeNative::none())
        .unwrap();
    window::open(app.handle()).unwrap();
    app.state::<Arc<StartScreen>>().page_finished();
    (app, data)
}

/// Stops what a test has started. On macOS that can be no server at all: there Tauri looks for the app's
/// files in a folder that the tests don't have.
fn stop(app: &App<MockRuntime>) {
    app.state::<Arc<DesktopAdapter>>().stop();
    if let Some(server) = app.try_state::<Arc<ServerKeeper>>() {
        server.stop();
    }
}

pub(crate) fn wait_until(reached: impl Fn() -> bool) {
    let began = Instant::now();
    while !reached() {
        assert!(began.elapsed() < Duration::from_secs(30), "waited too long");
        thread::sleep(Duration::from_millis(1));
    }
}

/// What the start screen says about this problem.
fn says(issue: StartupIssue) -> String {
    start_script(Some(issue.message()))
}

#[test]
fn only_the_start_screen_can_call_the_app() {
    let folder = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities");
    let files: Vec<_> = std::fs::read_dir(folder)
        .unwrap()
        .map(|file| file.unwrap().path())
        .collect();
    assert_eq!(files.len(), 1);
    let capability: Value = serde_json::from_slice(&std::fs::read(&files[0]).unwrap()).unwrap();
    assert!(capability.get("remote").is_none());
    assert_eq!(capability["windows"], json!(["main"]));
    assert_eq!(
        capability["permissions"],
        json!(["allow-retry", "allow-show-logs", "allow-quit"])
    );
    let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    assert_eq!(
        config["app"]["security"]["capabilities"],
        json!(["start-screen"])
    );
    assert!(config["app"].get("withGlobalTauri").is_none());
}

/// ADR 0039 point 3. The updater's commands are commands too, so no page may be allowed one. The
/// app uses the updater from Rust, once the server has approved.
#[test]
fn no_capability_lets_a_window_call_the_updater() {
    let folder = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities");
    for file in std::fs::read_dir(folder).unwrap() {
        let path = file.unwrap().path();
        let capability: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        for permission in capability["permissions"].as_array().unwrap() {
            let name = permission["identifier"]
                .as_str()
                .or_else(|| permission.as_str())
                .unwrap();
            assert!(!name.starts_with("updater:"), "{path:?} lists {name}");
        }
    }
}

const COMMANDS: [&str; 3] = ["retry", "show_logs", "quit"];

/// An app with the real configuration and a window. Only its commands do nothing here.
fn app_with_commands(name: &str) -> (App<MockRuntime>, PathBuf) {
    #[tauri::command]
    fn retry() -> &'static str {
        "retry"
    }
    #[tauri::command]
    fn show_logs() -> &'static str {
        "show_logs"
    }
    #[tauri::command]
    fn quit() -> &'static str {
        "quit"
    }

    let data = temp_dir(name);
    let mut context = crate::context();
    context.config_mut().app.app_directories_override =
        Some(AppDirectoriesOverride::Root(data.clone()));
    let app = mock_builder()
        .invoke_handler(start_screen::only_here(tauri::generate_handler![
            retry, show_logs, quit
        ]))
        .build(context)
        .unwrap();
    app.manage(Arc::new(StartScreen::default()));
    WebviewWindowBuilder::new(&app, MAIN, WebviewUrl::default())
        .build()
        .unwrap();
    (app, data)
}

/// What a page at this address gets from Tauri itself.
fn call(app: &App<MockRuntime>, page: &str, command: &str) -> Result<String, Value> {
    let window = app.get_webview_window(MAIN).unwrap();
    let request = InvokeRequest {
        cmd: command.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: url(page),
        body: InvokeBody::default(),
        headers: HeaderMap::new(),
        invoke_key: INVOKE_KEY.into(),
    };
    get_ipc_response(&window, request).map(|answer| answer.deserialize().unwrap())
}

#[test]
fn the_portal_cannot_call_the_app() {
    let (app, data) = app_with_commands("commands");
    for command in COMMANDS {
        assert_eq!(call(&app, start_screen::ADDRESS, command).unwrap(), command);
    }
    for page in [
        "http://127.0.0.1:27419/",
        "http://127.0.0.1:27419/index.html",
        "https://tauri.localhost/",
        "http://tauri.localhost.example/",
    ] {
        for command in COMMANDS {
            let refusal = call(&app, page, command).unwrap_err().to_string();
            assert!(refusal.contains("not allowed"), "{page}: {refusal}");
        }
    }
    // What comes with Tauri and its plugins isn't open to any page.
    for command in ["plugin:dialog|message", "plugin:window|close"] {
        let refusal = call(&app, start_screen::ADDRESS, command)
            .unwrap_err()
            .to_string();
        assert!(refusal.contains("not allowed"), "{refusal}");
    }
    std::fs::remove_dir_all(data).unwrap();
}

/// On Windows, Tauri's script also runs in frames, and Tauri takes any port of `tauri.localhost` for
/// the start screen. A script in the portal could put such a frame into the page.
#[test]
fn nothing_can_call_the_app_once_the_portal_is_in_the_window() {
    let (app, data) = app_with_commands("frames");
    app.state::<Arc<StartScreen>>().portal_started();
    for page in ["http://tauri.localhost:27419/", start_screen::ADDRESS] {
        for command in COMMANDS {
            let answer = call(&app, page, command);
            assert!(answer.is_err(), "{page} got {answer:?}");
        }
    }
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn nothing_can_frame_the_start_screen() {
    let (app, data) = app_with_commands("framed");
    let page = app.asset_resolver().get("index.html".into()).unwrap();
    let policy = page.csp_header.unwrap();
    assert!(policy.contains("frame-ancestors 'none'"), "{policy}");
    std::fs::remove_dir_all(data).unwrap();
}

/// The portal draws its charts with d3, which gives plain objects a constructor of their own. With a
/// frozen prototype that throws, and Insights doesn't open.
#[test]
fn the_portal_can_draw_charts() {
    let context = crate::context::<MockRuntime>();
    assert!(!context.config().app.security.freeze_prototype);
}

#[test]
fn the_app_comes_with_its_runtime_and_one_page() {
    let context = crate::context::<MockRuntime>();
    let mut files: Vec<_> = context
        .assets()
        .iter()
        .map(|(name, _)| name.into_owned())
        .collect();
    files.sort();
    assert_eq!(files, ["/index.html", "/start.css", "/start.js"]);
    assert!(context.config().app.windows.is_empty());
    assert!(context.config().bundle.active);

    let package: Value = serde_json::from_str(include_str!("../tauri.package.conf.json")).unwrap();
    assert_eq!(
        package["bundle"]["resources"]["../target/desktop-resources"],
        "runtime"
    );
}

/// The window comes first, and another color would flash. The portal's tests compare the start screen
/// with the portal, because pull requests don't run these.
#[test]
fn the_window_and_its_other_pages_have_the_start_screens_colors() {
    let start_screen = include_str!("../start-screen/start.css");
    let tauri::window::Color(red, green, blue, opacity) = window::CANVAS;
    let canvas = format!("--canvas: #{red:02x}{green:02x}{blue:02x};");
    assert_eq!(opacity, 255);
    let ink = start_screen
        .lines()
        .find(|line| line.contains("--ink:"))
        .unwrap();
    for color in [canvas.as_str(), ink.trim()] {
        assert!(start_screen.contains(color), "{color}");
        assert!(crate::proxy::STARTING_AGAIN.contains(color), "{color}");
    }
}

#[test]
fn production_has_no_test_driver_dependencies() {
    let manifest = include_str!("../Cargo.toml");
    assert!(!manifest.contains("desktop-e2e"));
    assert!(!manifest.contains("tauri-plugin-wdio"));
}

#[test]
fn development_builds_keep_their_own_data() {
    let dev: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.dev.conf.json")).unwrap();
    assert_eq!(
        dev,
        serde_json::json!({
            "productName": "Software Factory Dev",
            "identifier": "dev.arolariu.softwarefactory.dev"
        })
    );
    let script = include_str!("../../../scripts/package-desktop-sidecar.sh");
    let (before, rest) = script
        .split_once("\nif [[ $mode == dev ]]; then\n")
        .unwrap();
    let (development, after) = rest.split_once("\nfi\n").unwrap();
    assert!(development.contains("--config src-tauri/app/tauri.dev.conf.json"));
    // Anywhere else, a package could get the development build's identifier.
    for elsewhere in [before, after] {
        assert!(!elsewhere.contains("tauri.dev.conf.json"));
    }
}

#[test]
fn development_builds_start_on_the_same_page() {
    // Tauri's own server would give the page another address, where the window doesn't go.
    let script = include_str!("../../../scripts/package-desktop-sidecar.sh");
    assert!(script.contains("tauri.js\" dev --no-dev-server"));
}

#[cfg(unix)]
#[test]
fn creates_owner_only_desktop_data_directories() {
    use std::os::unix::fs::PermissionsExt;
    use std::time::{SystemTime, UNIX_EPOCH};

    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "software-factory-data-mode-{}-{unique}",
        std::process::id()
    ));
    let data = root.join("nested/data");
    crate::adapter::create_data_directory(&data).unwrap();

    assert_eq!(
        std::fs::metadata(data).unwrap().permissions().mode() & 0o777,
        0o700
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn declares_exact_cross_platform_bundle_targets() {
    let linux: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.linux.conf.json")).unwrap();
    let windows: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.windows.conf.json")).unwrap();
    let macos: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.macos.conf.json")).unwrap();

    assert_eq!(
        linux,
        serde_json::json!({ "bundle": { "targets": ["appimage"] } })
    );
    assert_eq!(
        windows,
        serde_json::json!({
            "bundle": {
                "targets": ["nsis"],
                "windows": {
                    "nsis": {
                        "installMode": "currentUser",
                        "installerHooks": "installer.nsh"
                    }
                }
            }
        })
    );
    assert_eq!(
        macos,
        serde_json::json!({
            "bundle": {
                "targets": ["dmg"],
                "macOS": {
                    "signingIdentity": "-",
                    "hardenedRuntime": true,
                    "minimumSystemVersion": "14.4"
                }
            }
        })
    );
}

fn url(value: &str) -> Url {
    Url::parse(value).unwrap()
}

#[test]
fn accepts_only_a_numeric_ipv4_loopback_origin() {
    let origin = DesktopOrigin::loopback(43123).unwrap();
    assert_eq!(origin.as_url().as_str(), "http://127.0.0.1:43123/");
    assert_eq!(
        DesktopOrigin::loopback(0).unwrap_err().kind(),
        ErrorKind::InvalidInput
    );

    for value in [
        "https://127.0.0.1:43123/",
        "http://localhost:43123/",
        "http://[::1]:43123/",
        "http://user@127.0.0.1:43123/",
        "http://127.0.0.1/",
        "http://127.0.0.1:43123/setup",
        "http://127.0.0.1:43123/?token=secret",
        "http://127.0.0.1:43123/#state",
    ] {
        assert!(
            DesktopOrigin::from_url(url(value)).is_err(),
            "accepted {value}"
        );
    }
}

#[test]
fn allows_navigation_only_within_the_supervised_origin() {
    let origin = DesktopOrigin::loopback(43123).unwrap();

    assert!(origin.allows_navigation(&url("http://127.0.0.1:43123/")));
    assert!(origin.allows_navigation(&url("http://127.0.0.1:43123/api/events?run=opaque-id")));
    assert!(!origin.allows_navigation(&url("https://127.0.0.1:43123/")));
    assert!(!origin.allows_navigation(&url("http://localhost:43123/")));
    assert!(!origin.allows_navigation(&url("http://127.0.0.1:43124/")));
    assert!(!origin.allows_navigation(&url("http://attacker@127.0.0.1:43123/")));
    // A file dropped on the page, away from a drop zone.
    assert!(!origin.allows_navigation(&url("file:///C:/Downloads/plugin.zip")));
    assert!(!origin.allows_navigation(&url("file://127.0.0.1/share/plugin.zip")));
}

#[test]
fn external_https_urls_open_outside_webview() {
    for value in [
        "https://github.com/login/device",
        "https://github.com/arolariu/software-factory/pull/36",
        "https://dev.azure.com/arolariu/software-factory/_workitems/edit/42",
        "https://arolariu.visualstudio.com/software-factory/_workitems/edit/42",
        "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
        "https://ci.example.com/builds/42?view=details#logs",
        "https://docs.example.org/guide",
    ] {
        assert!(
            crate::external::should_open_externally(&url(value)),
            "blocked {value}"
        );
    }
}

#[test]
fn startup_errors_select_actionable_sanitized_messages() {
    use std::io;

    let vault_recovery = "Software Factory could not open its credential vault. Unlock the secure store for the same desktop account. If the vault or key is missing or invalid, restore both databases from the same backup and use the matching vault key before restarting.";
    for (source, expected) in [
        (
            io::Error::new(
                io::ErrorKind::WouldBlock,
                "Desktop instance lock failed: operation would block at C:\\private\\factory",
            ),
            "Another Software Factory instance is already using its data directory. Close that instance and try again.",
        ),
        (
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Desktop instance lock failed: Access is denied for C:\\private\\factory",
            ),
            "Software Factory cannot access its data directory. Check that the folder is writable and that the operating system allows the app to use it.",
        ),
        (
            io::Error::other("Desktop vault key failed: protected data is invalid"),
            vault_recovery,
        ),
        (
            io::Error::other("Desktop readiness failed: The credential vault could not be opened."),
            vault_recovery,
        ),
        (
            io::Error::other(
                "Desktop runtime paths failed: missing C:\\private\\runtime\\node.exe",
            ),
            "The Software Factory installation is incomplete. Repair or reinstall the application, then try again.",
        ),
        (
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Desktop sidecar launch failed: execute access was denied",
            ),
            "The Software Factory installation is incomplete. Repair or reinstall the application, then try again.",
        ),
        (
            io::Error::other(
                "Desktop readiness failed: The GitHub App does not match the Factory owner. Restore the original app or rebind the owner.",
            ),
            "This desktop data directory belongs to a different GitHub App. Restore the original app configuration or rebind the owner, then try again.",
        ),
        (
            io::Error::other(
                "Desktop vault key failed: The Linux Secret Service is unavailable. Unlock the login keyring and try again.",
            ),
            StartupIssue::KeyStore.message(),
        ),
        (
            io::Error::other(
                "Desktop vault key failed: The macOS Keychain is unavailable. Unlock the login keychain and try again.",
            ),
            StartupIssue::KeyStore.message(),
        ),
        (
            io::Error::other("Desktop readiness failed: Database from a newer version."),
            "This version of Software Factory is older than your data. Start the newest version that you've used, or restore the backup from before its upgrade. Nothing was changed.",
        ),
        (
            io::Error::other("Desktop readiness failed: Database too old to upgrade."),
            "Software Factory can't upgrade this database, because it is from a much older version. Start a build of commit a87f8565f once, then start this one. Nothing was changed.",
        ),
        (
            io::Error::other("Desktop readiness failed: Database upgrade blocked."),
            "Some stored data doesn't fit this version, so nothing was changed. Keep using the previous version.",
        ),
        (
            io::Error::other("Desktop readiness failed: Credential cleanup failed."),
            "Credential cleanup failed. Check that both databases are writable. If the vault is missing or invalid, restore both databases from the same backup and use the matching vault key before restarting.",
        ),
        (
            io::Error::other("Desktop readiness failed: Git is not available."),
            "Software Factory needs Git and can't find it on this computer. Install Git 2.38 or later from git-scm.com. Then quit the app and start it again.",
        ),
        (
            io::Error::new(
                io::ErrorKind::InvalidData,
                "Desktop readiness failed: Invalid desktop readiness frame.",
            ),
            "The Software Factory installation is incomplete. Repair or reinstall the application, then try again.",
        ),
        (
            io::Error::other(EndedBeforeReady {
                status: ExitStatus::default(),
                reason: None,
            }),
            "Software Factory could not start. Verify the installation and data directory, then try again.",
        ),
        (
            io::Error::other(EndedBeforeReady {
                status: ExitStatus::default(),
                reason: Some("Packaged portal files are missing or invalid.".into()),
            }),
            "The Software Factory installation is incomplete. Repair or reinstall the application, then try again.",
        ),
        (
            io::Error::other("unclassified private failure C:\\private\\token"),
            "Software Factory could not start. Verify the installation and data directory, then try again.",
        ),
    ] {
        let issue = StartupIssue::from_error(&source);
        assert_eq!(issue.message(), expected);
        assert!(!issue.message().contains(r"C:\private"));
    }
}

#[test]
fn loopback_credentials_and_non_https_stay_blocked() {
    for value in [
        "http://github.com/login/device",
        "https://127.0.0.1/callback",
        "https://127.1/callback",
        "https://[::1]/callback",
        "https://192.0.2.42/callback",
        "https://[2001:db8::42]/callback",
        "https://localhost/callback",
        "https://desktop.localhost/callback",
        "https://LOCALHOST./callback",
        "https://printer.local/status",
        "https://intranet/admin",
        "https://owner@example.com/callback",
        "https://:secret@example.com/callback",
        "https://owner:secret@example.com/callback",
        "https://example.com:8443/callback",
        "file:///C:/Factory/callback",
        "javascript:alert('factory')",
        "data:text/html,factory",
        "custom://factory.example/callback",
    ] {
        assert!(
            !crate::external::should_open_externally(&url(value)),
            "accepted {value}"
        );
    }
}

#[test]
fn only_an_app_that_never_ran_shows_an_error_after_it_ended() {
    use std::cell::RefCell;

    use crate::finish_startup;

    for (failure, expected) in [
        (StartupFailure::Builder, vec!["stop", "dialog"]),
        // The app has said why itself.
        (StartupFailure::Run(7), vec!["stop"]),
    ] {
        let actions = RefCell::new(Vec::new());
        let exit_code = finish_startup(
            Err(failure),
            || actions.borrow_mut().push("stop"),
            |_| actions.borrow_mut().push("dialog"),
        );

        assert_eq!(exit_code, 1);
        assert_eq!(actions.into_inner(), expected);
    }
}

#[test]
fn successful_startup_does_not_repeat_cleanup_or_show_a_dialog() {
    use std::cell::RefCell;

    use crate::finish_startup;

    let actions = RefCell::new(Vec::new());
    let exit_code = finish_startup(
        Ok(()),
        || actions.borrow_mut().push("stop"),
        |_| actions.borrow_mut().push("dialog"),
    );

    assert_eq!(exit_code, 0);
    assert!(actions.into_inner().is_empty());
}

#[test]
fn stopped_adapter_rejects_late_startup() {
    let adapter = DesktopAdapter::default();
    adapter.stop();
    assert!(adapter.is_stopped());

    let root = temp_dir("stopped");
    let data = root.join("data");
    let error = adapter.open(&data, FakeNative::none()).unwrap_err();
    assert_eq!(error.kind(), ErrorKind::Interrupted);
    assert!(!data.exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_data_folder_that_cannot_be_written_is_noticed_before_the_window_needs_it() {
    let root = temp_dir("unwritable");
    let data = root.join("data");
    let adapter = DesktopAdapter::default();
    let problem = || {
        let error = adapter.open(&data, FakeNative::none()).unwrap_err();
        StartupIssue::from_error(&error)
    };
    // A file is where the folder should be.
    std::fs::write(&data, "").unwrap();
    assert_eq!(problem(), StartupIssue::DataDirectory);
    // The folder can be read, but no file can be saved in it.
    std::fs::remove_file(&data).unwrap();
    let in_the_way = data.join(crate::adapter::WRITE_TEST);
    std::fs::create_dir_all(&in_the_way).unwrap();
    assert_eq!(problem(), StartupIssue::DataDirectory);

    std::fs::remove_dir(&in_the_way).unwrap();
    adapter.open(&data, FakeNative::none()).unwrap();
    assert!(!in_the_way.exists());
    // Asking again changes nothing.
    let origin = adapter.binding().unwrap().origin;
    adapter.open(&data, FakeNative::none()).unwrap();
    assert_eq!(adapter.binding().unwrap().origin, origin);
    adapter.stop();
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn the_window_opens_even_if_the_data_folder_cannot_and_says_so() {
    let (app, data) = mock_app("no-folder");
    // The log can't be written there either. If it counts as open, nothing says so on the terminal.
    log::set_max_level(log::LevelFilter::Info);
    std::fs::remove_dir(&data).unwrap();
    std::fs::write(&data, "").unwrap();
    let start = app.state::<Arc<StartScreen>>();
    crate::start(app.handle(), false).unwrap();
    assert_eq!(start.page_finished(), says(StartupIssue::DataDirectory));
    // The file is still in the way.
    try_again(app.handle());
    assert_eq!(start.page_finished(), says(StartupIssue::DataDirectory));
    assert_eq!(app.webview_windows().len(), 1);
    std::fs::remove_file(data).unwrap();
}

#[test]
fn the_settings_open_without_the_data_folder_and_work_once_it_does() {
    let (app, data) = mock_app("settings");
    // The log would stay open in a folder that this test removes.
    log::set_max_level(log::LevelFilter::Info);
    // A file is where the folder should be.
    std::fs::remove_dir(&data).unwrap();
    std::fs::write(&data, "").unwrap();
    crate::start(app.handle(), false).unwrap();
    let settings = app.state::<Arc<SettingsStore>>();
    let change = || settings.change(|settings| settings.keep_awake = false);
    assert!(settings.problem().is_some());
    assert!(change().is_err());

    std::fs::remove_file(&data).unwrap();
    std::fs::create_dir(&data).unwrap();
    change().unwrap();
    assert_eq!(settings.problem(), None);
    assert!(!SettingsStore::open(&data).get().keep_awake);
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn the_very_first_start_has_no_problem_with_the_settings() {
    let (app, data) = mock_app("first-start");
    // The log would stay open in a folder that this test removes.
    log::set_max_level(log::LevelFilter::Info);
    std::fs::remove_dir(&data).unwrap();
    crate::start(app.handle(), false).unwrap();
    assert_eq!(app.state::<Arc<SettingsStore>>().problem(), None);
    stop(&app);
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn settings_that_could_not_be_read_get_another_chance() {
    // The log would stay open in a folder that this test removes.
    log::set_max_level(log::LevelFilter::Info);
    let channel = || Zeroizing::new("ab".repeat(32));
    for chance in ["a ready server", "a retry with a server", "a retry"] {
        let (app, data) = started_app("another-chance");
        let adapter = app.state::<Arc<DesktopAdapter>>();
        let file = data.join("desktop-settings.json");
        // Reading a folder fails too.
        std::fs::create_dir(&file).unwrap();
        app.manage(Arc::new(SettingsStore::open(&data)));
        let settings = app.state::<Arc<SettingsStore>>();
        assert!(settings.problem().is_some());
        std::fs::remove_dir(&file).unwrap();
        std::fs::write(&file, r#"{"v":1,"keepAwake":false}"#).unwrap();

        match chance {
            "a ready server" => {
                follow_server(app.handle().clone(), Notifier::new(false))(ServerEvent::Ready {
                    port: 43123,
                    channel: channel(),
                })
            }
            "a retry with a server" => {
                adapter.attach(43123, channel());
                try_again(app.handle());
            }
            _ => try_again(app.handle()),
        }
        assert!(!settings.get().keep_awake, "{chance}");
        assert_eq!(settings.problem(), None, "{chance}");
        stop(&app);
        std::fs::remove_dir_all(data).unwrap();
    }
}

#[test]
fn trying_again_keeps_a_window_that_knows_the_portal() {
    let (app, data) = started_app("same-window");
    // The log would stay open in a folder that this test removes.
    log::set_max_level(log::LevelFilter::Info);
    let window = app.get_webview_window(MAIN).unwrap();
    let mark = url(start_screen::ADDRESS).join("#the-same").unwrap();
    window.navigate(mark.clone()).unwrap();
    // Only the server is missing. There's none beside the tests, so it can't start either.
    try_again(app.handle());
    let start = app.state::<Arc<StartScreen>>();
    wait_until(|| start.page_finished() == says(StartupIssue::Runtime));
    let window = app.get_webview_window(MAIN).unwrap();
    assert_eq!(window.url().unwrap(), mark);
    stop(&app);
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn a_restart_changes_the_server_and_not_the_window() {
    let (app, data) = started_app("restart");
    let adapter = app.state::<Arc<DesktopAdapter>>();
    let start = app.state::<Arc<StartScreen>>();
    let first = adapter.binding().unwrap();

    let report = follow_server(app.handle().clone(), Notifier::new(false));
    let ready = || {
        let (port, _) = block_on(fake_server(|_| StatusCode::OK));
        ServerEvent::Ready {
            port,
            channel: Zeroizing::new("ab".repeat(32)),
        }
    };
    let status = || {
        let authority = &first.origin.as_url()[Position::BeforeHost..Position::AfterPort];
        let proof = format!("Cookie: {}\r\n", first.proof.stripped());
        let answer = block_on(send(authority, "GET", "/api/build", &proof, ""));
        answer.split(' ').nth(1).unwrap().to_owned()
    };
    assert_eq!(status(), "503");
    report(ready());
    assert_eq!(status(), "200");
    // The window tries to go to the portal. A mock window keeps no cookie, so it stays and says so.
    wait_until(|| start.page_finished() == says(StartupIssue::Window));

    let window = app.get_webview_window(MAIN).unwrap();
    start.portal_started();
    let run = first.origin.as_url().join("/runs/3f").unwrap();
    window.navigate(run.clone()).unwrap();
    let events = app.state::<Arc<PageEvents>>();
    assert!(events.page_finished().is_empty());
    // The page would only find out with its next request.
    let gave_up = ServerEvent::GaveUp(StartupIssue::RuntimeExited);
    for (change, answer) in [
        (ServerEvent::Restarting, "503"),
        (ready(), "200"),
        (gave_up, "503"),
        (ready(), "200"),
    ] {
        events.page_started();
        report(change);
        assert_eq!(status(), answer);
        let heard = events.page_finished();
        assert_eq!(heard.len(), 1);
        assert!(heard[0].contains(r#""type":"server""#));
    }
    enter_portal(app.handle());

    assert_eq!(window.url().unwrap(), run);
    assert_eq!(app.webview_windows().len(), 1);
    let second = adapter.binding().unwrap();
    assert_eq!(second.origin, first.origin);
    assert_eq!(second.proof, first.proof);
    adapter.stop();
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn trying_again_starts_the_server_or_only_opens_the_portal() {
    struct Running;
    impl RunningServer for Running {
        fn port(&self) -> u16 {
            43123
        }

        fn channel(&self) -> Zeroizing<String> {
            Zeroizing::new("ab".repeat(32))
        }

        fn stop(&mut self) -> io::Result<ExitStatus> {
            Ok(ExitStatus::default())
        }
    }

    let (app, data) = started_app("try-again");
    let start = app.state::<Arc<StartScreen>>();
    let starts = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&starts);
    let (go_on, goes_on) = mpsc::channel();
    let server = ServerKeeper::spawn(
        Box::new(move |mut signals| {
            if count.fetch_add(1, Ordering::Relaxed) == 0 {
                return Err(io::Error::other("Desktop vault key failed: invented"));
            }
            goes_on.recv().unwrap();
            (signals.on_message)(PipeMessage::Status(Status {
                signed_in: false,
                waiting: Vec::new(),
                waiting_total: 0,
                in_progress: 0,
                local_sessions: 0,
            }));
            Ok(Box::new(Running))
        }),
        RestartPolicy::default(),
        follow_server(app.handle().clone(), Notifier::new(false)),
    )
    .unwrap();
    app.manage(Arc::new(server));
    wait_until(|| start.page_finished() == says(StartupIssue::Vault));

    try_again(app.handle());
    assert_eq!(start.page_finished(), start_script(None));
    go_on.send(()).unwrap();
    // The server runs, but a mock window keeps no cookie.
    wait_until(|| start.page_finished() == says(StartupIssue::Window));
    assert_eq!(starts.load(Ordering::Relaxed), 2);

    try_again(app.handle());
    assert_eq!(start.page_finished(), says(StartupIssue::Window));
    assert_eq!(starts.load(Ordering::Relaxed), 2);

    // While one try is under way, another press does nothing.
    let trying = start.try_alone().unwrap();
    start_screen::show(app.handle(), None);
    try_again(app.handle());
    assert_eq!(start.page_finished(), start_script(None));
    drop(trying);
    app.state::<Arc<DesktopAdapter>>().stop();
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn the_tray_goes_by_what_the_server_does_and_says() {
    let (app, data) = started_app("tray");
    let board = app.state::<Arc<StatusBoard>>();
    let report = follow_server(app.handle().clone(), Notifier::new(false));
    let heading = || board.view().heading;
    assert_eq!(heading(), "Starting");
    report(ServerEvent::Upgrading);
    let page = app.state::<Arc<StartScreen>>().script();
    assert_eq!(page, "window.startScreen?.show(null, true)");
    assert_eq!(heading(), "Starting");
    report(ServerEvent::Ready {
        port: 43123,
        channel: Zeroizing::new("ab".repeat(32)),
    });
    report(ServerEvent::Message(PipeMessage::Status(many_waiting(
        2, 2,
    ))));
    assert_eq!((heading(), board.view().waiting), ("Needs you", 2));
    // It's on the tray, the badge and the title already.
    assert!(board.news().is_none());
    report(ServerEvent::Restarting);
    assert_eq!((heading(), board.view().waiting), ("Restarting", 0));
    for stopped in [ServerEvent::Failed, ServerEvent::GaveUp] {
        report(stopped(StartupIssue::RuntimeExited));
        assert_eq!(heading(), "Stopped working");
        // There's no server beside the tests, so this one can't start either.
        try_again(app.handle());
        assert_ne!(heading(), "Needs you");
        wait_until(|| heading() == "Stopped working");
    }
    stop(&app);
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn the_owner_hears_only_what_the_window_does_not_show() {
    let (app, data) = started_app("notices");
    let report = follow_server(app.handle().clone(), Notifier::new(false));
    let lead_to = || -> Vec<_> {
        let notices = noticed(&app).into_iter();
        notices
            .map(|notice| notice.href.unwrap().as_str().to_owned())
            .collect()
    };
    let failed = || ServerEvent::Message(PipeMessage::Ended(ended("run:a", Outcome::Failed)));
    // It can come before the first status.
    report(failed());
    assert_eq!(lead_to(), ["/runs/3f"]);

    follow_focus(app.handle(), &WindowEvent::Focused(true));
    report(failed());
    assert!(lead_to().is_empty());
    for gone in [WindowEvent::Focused(false), WindowEvent::Destroyed] {
        follow_focus(app.handle(), &WindowEvent::Focused(true));
        follow_focus(app.handle(), &gone);
        report(failed());
        assert_eq!(lead_to().len(), 1);
    }

    // What waits is announced once, also if the server starts again.
    let status = |count: usize| {
        let status = many_waiting(count, count as u32);
        ServerEvent::Message(PipeMessage::Status(status))
    };
    report(status(1));
    report(ServerEvent::Restarting);
    report(status(2));
    report(status(2));
    assert_eq!(lead_to(), ["/runs/1"]);
    app.state::<Arc<DesktopAdapter>>().stop();
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn an_app_that_gives_up_early_says_so_on_the_start_screen() {
    let (app, data) = started_app("gave-up");
    let start = app.state::<Arc<StartScreen>>();
    let report = follow_server(app.handle().clone(), Notifier::new(false));
    let problem = says(StartupIssue::RuntimeExited);
    report(ServerEvent::GaveUp(StartupIssue::RuntimeExited));
    assert_eq!(start.page_finished(), problem);
    enter_portal(app.handle());
    assert_eq!(start.page_finished(), problem);
    // A server that's ready ends the problem. A mock window keeps no cookie, so there's another one.
    report(ServerEvent::Ready {
        port: 43123,
        channel: Zeroizing::new("ab".repeat(32)),
    });
    wait_until(|| start.page_finished() == says(StartupIssue::Window));
    app.state::<Arc<DesktopAdapter>>().stop();
    std::fs::remove_dir_all(data).unwrap();

    // The same goes for a window that opens later. The one before it had the portal in it.
    let (app, data) = mock_app("gave-up-later");
    let start = app.state::<Arc<StartScreen>>();
    start.portal_started();
    follow_server(app.handle().clone(), Notifier::new(false))(ServerEvent::GaveUp(
        StartupIssue::RuntimeExited,
    ));
    window::open(app.handle()).unwrap();
    assert_eq!(start.page_finished(), problem);
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn an_address_from_the_portal_never_leaves_it() {
    let origin = DesktopOrigin::loopback(43123).unwrap();
    for (path, address) in [
        ("/", "http://127.0.0.1:43123/"),
        ("/runs/3f", "http://127.0.0.1:43123/runs/3f"),
        (
            "/jobs?job=a%3Ab#top",
            "http://127.0.0.1:43123/jobs?job=a%3Ab#top",
        ),
        ("/.//evil.example", "http://127.0.0.1:43123//evil.example"),
    ] {
        let page = origin.page(&path.to_owned().try_into().unwrap());
        assert_eq!(page.as_str(), address);
        assert!(origin.allows_navigation(&page));
    }
}

/// What a mock app that runs reports, one line per event. Each step happens in a round of its own.
fn run_steps(app: App<MockRuntime>, steps: Vec<fn(&AppHandle<MockRuntime>)>) -> Vec<&'static str> {
    let (report, reports) = mpsc::channel();
    let mut steps = steps.into_iter();
    app.run_return(move |app, event| {
        match &event {
            RunEvent::Ready | RunEvent::MainEventsCleared => {
                if let Some(step) = steps.next() {
                    step(app);
                }
            }
            RunEvent::WindowEvent {
                event: WindowEvent::CloseRequested { .. },
                ..
            } => report.send("closing").unwrap(),
            RunEvent::ExitRequested { .. } => report.send("last window gone").unwrap(),
            RunEvent::Exit => report.send("ended").unwrap(),
            _ => {}
        }
        follow_app(app, event);
    });
    reports.try_iter().collect()
}

fn main_window(app: &AppHandle<MockRuntime>) -> WebviewWindow<MockRuntime> {
    app.get_webview_window(MAIN).unwrap()
}

/// Whoever starts the app looks at its window. At sign-in nobody may.
#[test]
fn a_start_that_fails_is_told_where_the_owner_looks() {
    // The log would stay open in a folder that this test removes.
    log::set_max_level(log::LevelFilter::Info);
    for (at_sign_in, notices) in [(false, 0), (true, 1)] {
        let (app, data) = mock_app("start-fails");
        std::fs::remove_dir(&data).unwrap();
        std::fs::write(&data, "").unwrap();
        crate::start(app.handle(), at_sign_in).unwrap();
        let start = app.state::<Arc<StartScreen>>();
        assert_eq!(start.page_finished(), says(StartupIssue::DataDirectory));
        assert_eq!(noticed(&app).len(), notices);
        std::fs::remove_file(data).unwrap();
    }
}

/// Without a tray, the taskbar has to show that the app runs. The mock app has none.
#[test]
fn at_sign_in_the_app_opens_its_window_only_if_there_is_no_tray() {
    let (app, data) = mock_app("at-sign-in");
    // The log would stay open in a folder that this test removes.
    log::set_max_level(log::LevelFilter::Info);
    assert!(crate::start(app.handle(), true).unwrap().is_some());
    assert_eq!(app.webview_windows().len(), 1);
    stop(&app);
    std::fs::remove_dir_all(data).unwrap();
}
#[test]
fn closing_the_window_keeps_it_and_the_app() {
    let (app, data) = started_app("closed");
    let close = |app: &AppHandle<MockRuntime>| main_window(app).close().unwrap();
    let seen = run_steps(
        app,
        vec![
            close,
            // The window couldn't open the portal, but the server may be at work.
            |app| {
                let adapter = app.state::<Arc<DesktopAdapter>>();
                assert!(!adapter.is_stopped());
                adapter.attach(43123, Zeroizing::new("ab".repeat(32)));
                start_screen::show(app, Some(StartupIssue::Window));
            },
            close,
            // Nothing keeps an app that can't start.
            |app| {
                let adapter = app.state::<Arc<DesktopAdapter>>();
                assert!(!adapter.is_stopped());
                adapter.detach();
                start_screen::show(app, Some(StartupIssue::Vault));
            },
            close,
        ],
    );
    assert_eq!(
        seen,
        ["closing", "closing", "closing", "last window gone", "ended"]
    );
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn the_app_runs_without_a_window_until_it_quits() {
    let (app, data) = started_app("no-window-left");
    let seen = run_steps(
        app,
        vec![|app| main_window(app).destroy().unwrap(), |app| {
            app.state::<Arc<DesktopAdapter>>().stop();
            WebviewWindowBuilder::new(app, "second", WebviewUrl::default())
                .build()
                .unwrap()
                .destroy()
                .unwrap();
        }],
    );
    assert_eq!(seen, ["last window gone", "last window gone", "ended"]);
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn an_app_that_exits_opens_nothing_any_more() {
    let (app, data) = mock_app("exiting");
    app.state::<Arc<DesktopAdapter>>().stop();
    let report = follow_server(app.handle().clone(), Notifier::new(false));
    report(ServerEvent::GaveUp(StartupIssue::RuntimeExited));
    window::open(app.handle()).unwrap();
    enter_portal(app.handle());
    assert!(app.webview_windows().is_empty());
    assert!(asked(&app).is_empty());
    std::fs::remove_dir_all(data).unwrap();

    // The owner closes the window while the app starts. That's no problem to show or to log.
    let (app, data) = started_app("closing");
    app.state::<Arc<DesktopAdapter>>().stop();
    enter_portal(app.handle());
    let start = app.state::<Arc<StartScreen>>();
    assert_eq!(start.page_finished(), start_script(None));
    std::fs::remove_dir_all(data).unwrap();
}
