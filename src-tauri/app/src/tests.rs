use std::{io::ErrorKind, process::ExitStatus, sync::Arc, time::Instant};

use factory_desktop_supervisor::EndedBeforeReady;
use http::StatusCode;
use log::{Level, Log, Metadata, Record};
use tauri::{Manager as _, async_runtime::block_on};
use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogResult};
use url::{Position, Url};
use zeroize::Zeroizing;

use crate::{
    Choice, Forgiving,
    adapter::{DesktopAdapter, DesktopOrigin},
    choices, chosen,
    issue::{StartupFailure, StartupIssue},
    log_folder, logger, open_log,
    page::PageEvents,
    proxy::tests::{FakeNative, fake_server, send, temp_dir},
    server::ServerEvent,
    window::MAIN,
};

#[test]
fn production_capability_has_no_native_permissions() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    assert_eq!(config["app"]["windows"], serde_json::json!([]));
    assert_eq!(config["bundle"]["active"], true);
    assert_eq!(config["app"]["security"]["freezePrototype"], true);

    let package: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.package.conf.json")).unwrap();
    assert_eq!(
        package["bundle"]["resources"]["../target/desktop-resources"],
        "runtime"
    );

    let capability: serde_json::Value =
        serde_json::from_str(include_str!("../capabilities/desktop-minimal.json")).unwrap();
    assert_eq!(capability["permissions"], serde_json::json!([]));
    assert_eq!(
        capability["windows"],
        serde_json::json!([crate::window::MAIN])
    );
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
    assert!(
        include_str!("../../../scripts/package-desktop-sidecar.sh")
            .contains("--config src-tauri/app/tauri.dev.conf.json")
    );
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
                        "installMode": "currentUser"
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
            io::Error::other("Desktop readiness failed: Database upgrade blocked."),
            "Database upgrade blocked. Keep using the previous version for unsupported run or job history. If only pending writes block the upgrade, reconcile them there and retry. If the previous version no longer starts, first restore both databases from the newest backups/pre-migration-vN-... folder, where N is that version's schema number.",
        ),
        (
            io::Error::other("Desktop readiness failed: Credential cleanup failed."),
            "Credential cleanup failed. Check that both databases are writable. If the vault is missing or invalid, restore both databases from the same backup and use the matching vault key before restarting.",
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
        // The app has shown these itself.
        (StartupFailure::Setup(StartupIssue::Vault), vec!["stop"]),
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
fn a_restart_changes_the_server_and_not_the_window() {
    let app = tauri::test::mock_app();
    app.manage(Arc::new(PageEvents::default()));
    app.manage(Arc::new(DesktopAdapter::default()));
    let data = temp_dir("restart");
    let adapter = app.state::<Arc<DesktopAdapter>>();
    adapter.open(&data, FakeNative::none()).unwrap();
    let first = adapter.binding().unwrap();

    let report = crate::follow_server(app.handle().clone(), Instant::now());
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
    assert!(app.get_webview_window(MAIN).is_none());
    report(ready());
    assert_eq!(status(), "200");

    let window = app.get_webview_window(MAIN).unwrap();
    let run = first.origin.as_url().join("/runs/3f").unwrap();
    window.navigate(run.clone()).unwrap();
    report(ServerEvent::Restarting);
    assert_eq!(status(), "503");
    report(ready());
    assert_eq!(status(), "200");

    assert_eq!(window.url().unwrap(), run);
    assert_eq!(app.webview_windows().len(), 1);
    let second = adapter.binding().unwrap();
    assert_eq!(second.origin, first.origin);
    assert_eq!(second.proof, first.proof);
    adapter.stop();
    std::fs::remove_dir_all(data).unwrap();
}

#[test]
fn an_app_that_exits_opens_nothing_any_more() {
    let app = tauri::test::mock_app();
    let adapter = Arc::new(DesktopAdapter::default());
    adapter.stop();
    app.manage(adapter);
    let report = crate::follow_server(app.handle().clone(), Instant::now());
    // Either would panic here, because this app has no portal and no dialogs.
    report(ServerEvent::Ready {
        port: 43123,
        channel: Zeroizing::new("ab".repeat(32)),
    });
    report(ServerEvent::GaveUp(StartupIssue::RuntimeExited));
    assert!(app.webview_windows().is_empty());
}

#[test]
fn neither_enter_nor_escape_quits_an_app_that_gave_up() {
    let MessageDialogButtons::YesNoCancelCustom(enter, _, escape) = choices() else {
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
fn the_log_has_our_details_and_only_the_warnings_of_others() {
    let app = tauri::test::mock_app();
    let folder = log_folder(&temp_dir("log"));
    let (_, _, logger) = logger(app.handle(), &folder).unwrap();
    for (target, level, message) in [
        ("software_factory::server", Level::Info, "ours"),
        ("factory_desktop_supervisor", Level::Info, "ours too"),
        ("software_factory", Level::Debug, "too much"),
        ("tao::window", Level::Info, "theirs"),
        ("tauri", Level::Warn, "their warning"),
    ] {
        logger.log(
            &Record::builder()
                .target(target)
                .level(level)
                .args(format_args!("{message}"))
                .build(),
        );
    }
    drop(logger);

    let text = std::fs::read_to_string(folder.join("desktop.log")).unwrap();
    let messages: Vec<_> = text
        .lines()
        .map(|line| line.rsplit_once("] ").unwrap().1)
        .collect();
    assert_eq!(messages, ["ours", "ours too", "their warning"]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&folder).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
    }
    std::fs::remove_dir_all(folder.parent().unwrap()).unwrap();
}

#[test]
fn old_logs_go_and_the_servers_record_stays() {
    let app = tauri::test::mock_app();
    let folder = log_folder(&temp_dir("old-logs"));
    std::fs::create_dir_all(&folder).unwrap();
    let old = |day: u8| format!("desktop_2026-01-0{day}_08-00-00.log");
    for name in [old(1), old(2), old(3), old(4), "otel.ndjson".into()] {
        std::fs::write(folder.join(name), "").unwrap();
    }
    drop(logger(app.handle(), &folder).unwrap());

    let mut left: Vec<_> = std::fs::read_dir(&folder)
        .unwrap()
        .map(|file| file.unwrap().file_name().into_string().unwrap())
        .collect();
    left.sort();
    assert_eq!(
        left,
        ["desktop.log", &old(2), &old(3), &old(4), "otel.ndjson"]
    );
    std::fs::remove_dir_all(folder.parent().unwrap()).unwrap();
}

#[test]
fn a_log_that_cannot_be_written_only_means_no_log() {
    let app = tauri::test::mock_app();
    for (in_the_way, is_folder) in [("telemetry", false), ("telemetry/desktop.log", true)] {
        let data = temp_dir("no-log");
        let path = data.join(in_the_way);
        if is_folder {
            std::fs::create_dir_all(path).unwrap();
        } else {
            std::fs::write(path, "").unwrap();
        }
        let mut terminal = Vec::new();
        open_log(app.handle(), &data, &mut terminal);
        let said = String::from_utf8(terminal).unwrap();
        assert!(
            said.starts_with("Software Factory can't write its log: "),
            "{said}"
        );
        std::fs::remove_dir_all(data).unwrap();
    }
}

#[test]
fn a_log_that_breaks_later_does_not_stop_the_app() {
    struct Broken;
    impl Log for Broken {
        fn enabled(&self, _: &Metadata) -> bool {
            true
        }

        fn log(&self, _: &Record) {
            panic!("the disk is full and the terminal is gone");
        }

        fn flush(&self) {}
    }

    Forgiving(Box::new(Broken)).log(&Record::builder().build());
}
