use std::io::ErrorKind;

use url::Url;

use crate::adapter::DesktopOrigin;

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

    use crate::StartupIssue;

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
fn startup_failures_stop_before_showing_one_dialog_and_exit_failure() {
    use std::cell::RefCell;

    use crate::{StartupFailure, finish_startup};

    for failure in [
        StartupFailure::Builder,
        StartupFailure::Setup(crate::StartupIssue::Unknown),
        StartupFailure::Run(7),
    ] {
        let actions = RefCell::new(Vec::new());
        let exit_code = finish_startup(
            Err(failure),
            || actions.borrow_mut().push("stop"),
            |_| actions.borrow_mut().push("dialog"),
        );

        assert_eq!(exit_code, 1);
        assert_eq!(actions.into_inner(), ["stop", "dialog"]);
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
fn runtime_failures_stop_and_show_a_sanitized_dialog() {
    use std::cell::RefCell;

    use crate::{StartupFailure, StartupIssue, finish_startup};

    let actions = RefCell::new(Vec::new());
    let exit_code = finish_startup(
        Err(StartupFailure::Runtime(2)),
        || actions.borrow_mut().push("stop"),
        |issue| {
            assert_eq!(issue, StartupIssue::RuntimeExited);
            assert!(issue.message().contains("background service stopped"));
            actions.borrow_mut().push("dialog");
        },
    );

    assert_eq!(exit_code, crate::RUNTIME_EXIT_CODE);
    assert_eq!(actions.into_inner(), ["stop", "dialog"]);
}

#[test]
fn stopped_adapter_rejects_late_startup() {
    let adapter = crate::adapter::DesktopAdapter::default();
    adapter.stop();
    assert!(adapter.is_stopped());

    let error = adapter
        .start(
            std::path::Path::new("."),
            std::path::Path::new("."),
            None,
            crate::proxy::tests::FakeNative::none(),
            || {},
        )
        .err()
        .expect("stopped adapter must reject start");
    assert_eq!(error.kind(), ErrorKind::Interrupted);
}
