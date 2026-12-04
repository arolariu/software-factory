use std::io::ErrorKind;

use url::Url;

use crate::adapter::DesktopOrigin;

#[test]
fn configuration_exposes_no_window_before_readiness_or_native_permissions() {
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
        serde_json::json!({ "bundle": { "targets": ["msi"] } })
    );
    assert_eq!(
        macos,
        serde_json::json!({ "bundle": { "targets": ["dmg"] } })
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
fn opens_only_the_supported_provider_approval_url_in_the_system_browser() {
    assert!(crate::adapter::should_open_externally(&url(
        "https://github.com/login/device"
    )));
    assert!(!crate::adapter::should_open_externally(&url(
        "http://github.com/login/device"
    )));
    assert!(!crate::adapter::should_open_externally(&url(
        "https://127.0.0.1:43123/callback"
    )));
    assert!(!crate::adapter::should_open_externally(&url(
        "https://owner@example.com/callback"
    )));
    assert!(!crate::adapter::should_open_externally(&url(
        "file:///C:/Factory/callback"
    )));
    assert!(!crate::adapter::should_open_externally(&url(
        "https://example.com/login"
    )));
    assert!(!crate::adapter::should_open_externally(&url(
        "https://github.com/"
    )));
    assert!(!crate::adapter::should_open_externally(&url(
        "https://github.com/login/device?redirect=https://example.com"
    )));
    assert!(!crate::adapter::should_open_externally(&url(
        "https://github.com.evil.example/login/device"
    )));
}
