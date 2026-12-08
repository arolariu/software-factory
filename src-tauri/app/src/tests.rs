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
    assert_eq!(capability["windows"], serde_json::json!(["main"]));
}

#[test]
#[cfg(feature = "desktop-e2e")]
fn smoke_profile_selects_only_the_explicit_data_directory_override() {
    let default = std::path::PathBuf::from("default-data");
    let selected = crate::desktop_data_dir(
        default.clone(),
        Some(std::ffi::OsString::from("isolated-data")),
    );
    assert_eq!(selected, std::path::PathBuf::from("isolated-data"));
    assert_eq!(crate::desktop_data_dir(default.clone(), None), default);
}

#[test]
fn production_paths_ignore_smoke_environment_overrides() {
    let default = std::path::PathBuf::from("default-path");
    let override_path = Some(std::ffi::OsString::from("smoke-path"));
    assert_eq!(
        crate::desktop_path(default.clone(), override_path, false),
        default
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
                "targets": ["msi"],
                "windows": {
                    "wix": {
                        "upgradeCode": "d170233e-c048-5c19-9bc4-8fe8196b1eb9",
                        "template": "./windows/msi-per-user.wxs"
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
                    "minimumSystemVersion": "11"
                }
            }
        })
    );
}

#[test]
fn keeps_e2e_capability_out_of_production() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    assert_eq!(config["app"]["windows"], serde_json::json!([]));
    assert_eq!(config["bundle"].get("targets"), None);
    assert_eq!(config["bundle"].get("windows"), None);
    assert_eq!(
        config["app"]["security"]["capabilities"],
        serde_json::json!(["desktop-minimal"])
    );

    let capability: serde_json::Value =
        serde_json::from_str(include_str!("../capabilities/desktop-minimal.json")).unwrap();
    assert_eq!(capability["permissions"], serde_json::json!([]));

    let app_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let e2e_config: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(app_dir.join("tauri.e2e.conf.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        e2e_config,
        serde_json::json!({
            "app": {
                "withGlobalTauri": true,
                "security": {
                    "capabilities": ["desktop-e2e"]
                }
            }
        })
    );
    let e2e_capability: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(app_dir.join("capabilities/desktop-e2e.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(e2e_capability["identifier"], "desktop-e2e");
    assert_eq!(e2e_capability["windows"], serde_json::json!(["main"]));
    assert_eq!(
        e2e_capability["permissions"],
        serde_json::json!(["wdio:default"])
    );
    assert_eq!(
        e2e_capability["remote"],
        serde_json::json!({
            "urls": ["http://127.0.0.1:*"]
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
}

#[test]
fn external_https_urls_open_outside_webview() {
    for value in [
        "https://github.com/login/device",
        "https://github.com/arolariu/software-factory/pull/36",
        "https://dev.azure.com/arolariu/software-factory/_workitems/edit/42",
        "https://arolariu.visualstudio.com/software-factory/_workitems/edit/42",
        "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    ] {
        assert!(
            crate::external::should_open_externally(&url(value)),
            "blocked {value}"
        );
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
        "https://owner@example.com/callback",
        "https://:secret@example.com/callback",
        "https://owner:secret@example.com/callback",
        "https://example.com:8443/callback",
        "https://example.com/work-items/42?view=details#activity",
        "https://github.com.attacker.example/callback",
        "https://visualstudio.com.attacker.example/callback",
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
        StartupFailure::Setup,
        StartupFailure::Run(7),
    ] {
        let actions = RefCell::new(Vec::new());
        let exit_code = finish_startup(
            Err(failure),
            || actions.borrow_mut().push("stop"),
            || actions.borrow_mut().push("dialog"),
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
        || actions.borrow_mut().push("dialog"),
    );

    assert_eq!(exit_code, 0);
    assert!(actions.into_inner().is_empty());
}

#[test]
fn runtime_failures_stop_without_showing_a_startup_dialog() {
    use std::cell::RefCell;

    use crate::{StartupFailure, finish_startup};

    let actions = RefCell::new(Vec::new());
    let exit_code = finish_startup(
        Err(StartupFailure::Runtime(2)),
        || actions.borrow_mut().push("stop"),
        || actions.borrow_mut().push("dialog"),
    );

    assert_eq!(exit_code, crate::RUNTIME_EXIT_CODE);
    assert_eq!(actions.into_inner(), ["stop"]);
}
