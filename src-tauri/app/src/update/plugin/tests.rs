use std::{
    fs,
    io::{Read, Write},
    net::TcpListener,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
    thread,
};

use serde_json::{Value, json};
use tauri::{
    App,
    test::{MockRuntime, mock_builder, mock_context, noop_assets},
};

use super::*;
use crate::proxy::tests::temp_dir;

/// Valid base64, and not a signature.
const NOT_A_SIGNATURE: &str = "bm90IGEgc2lnbmF0dXJl";
const PACKAGE_BYTES: usize = 4096;

/// Answers requests for these files from another thread, for as long as the test binary runs.
fn serve(listener: TcpListener, files: Vec<(&'static str, Vec<u8>)>) {
    serve_saying_length(listener, files, true);
}

/// Like [`serve`]. Without `says_length`, the answers end when the connection closes, so only the body
/// tells how long they are.
fn serve_saying_length(
    listener: TcpListener,
    files: Vec<(&'static str, Vec<u8>)>,
    says_length: bool,
) {
    answer(listener, move |path| response(&files, path, says_length));
}

/// Answers each request with what `answer` gives for its path, from another thread, for as long as
/// the test binary runs.
fn answer(listener: TcpListener, answer: impl Fn(&str) -> Vec<u8> + Send + 'static) {
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut request = [0_u8; 2048];
            let read = stream.read(&mut request).unwrap_or(0);
            let request = String::from_utf8_lossy(&request[..read]);
            let path = request.split_whitespace().nth(1).unwrap_or("/");
            let _ = stream.write_all(&answer(path));
        }
    });
}

/// The file at `path`, or that there's none.
fn response(files: &[(&'static str, Vec<u8>)], path: &str, says_length: bool) -> Vec<u8> {
    let found = files.iter().find(|(name, _)| path.starts_with(name));
    let (status, body) = match found {
        Some((_, body)) => ("200 OK", body.as_slice()),
        None => ("404 Not Found", &b""[..]),
    };
    let length = if says_length {
        format!("Content-Length: {}\r\n", body.len())
    } else {
        String::new()
    };
    let mut response =
        format!("HTTP/1.1 {status}\r\n{length}Connection: close\r\n\r\n").into_bytes();
    response.extend_from_slice(body);
    response
}

/// That the file is at `location`.
fn redirect_to(location: &str) -> Vec<u8> {
    format!(
        "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
    .into_bytes()
}

/// What the release's update file says: this version, with notes this long, for the three systems
/// that the app runs on.
fn manifest(version: &str, port: u16, notes: usize) -> Vec<u8> {
    manifest_naming(version, &format!("http://127.0.0.1:{port}/package"), notes)
}

/// Like [`manifest`], with the package at this address.
fn manifest_naming(version: &str, package: &str, notes: usize) -> Vec<u8> {
    let platform = json!({
        "url": package,
        "signature": NOT_A_SIGNATURE,
    });
    json!({
        "version": version,
        "notes": "n".repeat(notes),
        "platforms": {
            "linux-x86_64": platform,
            "windows-x86_64": platform,
            "darwin-aarch64": platform,
        },
    })
    .to_string()
    .into_bytes()
}

/// A release on this computer, and an app that looks for it with its own updater configuration.
fn app_looking_at(version: &str, file: &'static str) -> (App<MockRuntime>, PathBuf) {
    app_serving(version, file, true, 0)
}

fn app_serving(
    version: &str,
    file: &'static str,
    says_length: bool,
    notes: usize,
) -> (App<MockRuntime>, PathBuf) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let files = vec![
        (file, manifest(version, port, notes)),
        ("/package", vec![7; PACKAGE_BYTES]),
    ];
    serve_saying_length(listener, files, says_length);
    app_with_endpoint(&format!("http://127.0.0.1:{port}{file}"))
}

fn app_with_endpoint(endpoint: &str) -> (App<MockRuntime>, PathBuf) {
    let configuration: Value =
        serde_json::from_str(include_str!("../../../tauri.conf.json")).unwrap();
    let mut updater = configuration["plugins"]["updater"].clone();
    updater["endpoints"] = json!([endpoint]);
    let mut context = mock_context(noop_assets());
    context
        .config_mut()
        .plugins
        .0
        .insert("updater".into(), updater);
    let app = mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)
        .unwrap();
    // Tests that start at once can get the same time, and remove each other's folder.
    static APPS: AtomicUsize = AtomicUsize::new(0);
    let app_number = APPS.fetch_add(1, Ordering::Relaxed);
    (app, temp_dir(&format!("update-plugin-{app_number}")))
}

fn source_of(app: &App<MockRuntime>, folder: &Path) -> PluginSource<MockRuntime> {
    let executable = folder.join("software-factory");
    let machine = SystemMachine::new("dev.arolariu.softwarefactory", None, Some(executable));
    PluginSource::new(app.handle().clone(), machine)
}

#[test]
fn finds_a_release_that_is_newer() {
    let (app, folder) = app_looking_at("99.0.0", "/latest.json");
    let found = source_of(&app, &folder).find().unwrap().unwrap();
    assert_eq!(found.version(), "99.0.0");
    // The endpoint doesn't say how big the package is. The download does.
    assert_eq!(found.size(), None);
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn finds_nothing_in_a_release_that_is_not_newer() {
    let (app, folder) = app_looking_at("0.0.0", "/latest.json");
    assert!(source_of(&app, &folder).find().unwrap().is_none());
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn a_download_with_the_wrong_signature_is_refused_after_the_whole_package_came() {
    let (app, folder) = app_looking_at("99.0.0", "/latest.json");
    let mut found = source_of(&app, &folder).find().unwrap().unwrap();
    let mut shown = Vec::new();
    let outcome = found.download(&mut |percent| shown.push(percent));
    assert_eq!(outcome, Err(Failure::Signature));
    assert_eq!(shown.last(), Some(&100), "{shown:?}");
    assert!(shown.iter().all(|percent| *percent <= 100));
    // Nothing is left to install.
    assert_eq!(found.install(), Err(Failure::Install));
    fs::remove_dir_all(folder).unwrap();
}

/// The updater keeps the whole package in memory until it checks the signature, so whoever serves the
/// update file could otherwise fill the memory with an endless package.
#[test]
fn a_package_longer_than_any_release_is_dropped_as_it_comes() {
    // With the length in the header, and without it, when only the body tells.
    for says_length in [true, false] {
        let (app, folder) = app_serving("99.0.0", "/latest.json", says_length, 0);
        let source = PluginSource {
            limit: PACKAGE_BYTES as u64 - 1,
            ..source_of(&app, &folder)
        };
        let mut found = source.find().unwrap().unwrap();
        assert_eq!(
            found.download(&mut |_| {}),
            Err(Failure::Download),
            "{says_length}"
        );
        assert_eq!(found.install(), Err(Failure::Install));
        // A package of the limit's length is downloaded, and only then refused for its signature.
        let source = PluginSource {
            limit: PACKAGE_BYTES as u64,
            ..source_of(&app, &folder)
        };
        let mut found = source.find().unwrap().unwrap();
        assert_eq!(found.download(&mut |_| {}), Err(Failure::Signature));
        fs::remove_dir_all(folder).unwrap();
    }
}

/// The updater would read an update file of any length into memory, so the app reads it itself, and
/// no more of it than a release needs.
#[test]
fn an_update_file_longer_than_any_release_needs_is_not_read() {
    for says_length in [true, false] {
        for (notes, expected) in [
            (MANIFEST_LIMIT - 1024, Ok(true)),
            (MANIFEST_LIMIT, Err(Failure::Download)),
        ] {
            let (app, folder) = app_serving("99.0.0", "/latest.json", says_length, notes);
            let found = source_of(&app, &folder).find().map(|found| found.is_some());
            assert_eq!(found, expected, "{says_length} {notes}");
            fs::remove_dir_all(folder).unwrap();
        }
    }
}

/// The update file isn't signed, so whoever can serve it could send the app to a service on this
/// computer or its network. The package has to come from where the file did.
#[test]
fn a_package_that_is_not_beside_the_update_file_is_not_asked_for() {
    let elsewhere = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let other_port = elsewhere.local_addr().unwrap().port();
    elsewhere.set_nonblocking(true).unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    serve(
        listener,
        vec![
            (
                "/port.json",
                manifest_naming(
                    "99.0.0",
                    &format!("http://127.0.0.1:{other_port}/package"),
                    0,
                ),
            ),
            (
                "/host.json",
                manifest_naming("99.0.0", &format!("http://localhost:{port}/package"), 0),
            ),
        ],
    );
    for file in ["/port.json", "/host.json"] {
        let (app, folder) = app_with_endpoint(&format!("http://127.0.0.1:{port}{file}"));
        assert_eq!(
            source_of(&app, &folder).find().err(),
            Some(Failure::Download),
            "{file}"
        );
        fs::remove_dir_all(folder).unwrap();
    }
    assert!(elsewhere.accept().is_err(), "nothing asked the other port");
}

#[test]
fn a_package_of_a_release_comes_from_the_releases_of_the_same_repository() {
    let endpoint = Url::parse(
        "https://github.com/arolariu/software-factory/releases/latest/download/latest.json",
    )
    .unwrap();
    for (package, beside) in [
        (
            "https://github.com/arolariu/software-factory/releases/download/v0.4.0/app.tar.gz",
            true,
        ),
        (
            "https://github.com/someone/else/releases/download/v0.4.0/app.tar.gz",
            false,
        ),
        (
            "https://github.com/arolariu/software-factory/releases/download/../../../someone/else/app",
            false,
        ),
        (
            "http://github.com/arolariu/software-factory/releases/download/v0.4.0/app.tar.gz",
            false,
        ),
        (
            "https://github.com:8443/arolariu/software-factory/releases/download/v0.4.0/app",
            false,
        ),
        (
            "https://127.0.0.1/arolariu/software-factory/releases/download/v0.4.0/app",
            false,
        ),
    ] {
        let package = Url::parse(package).unwrap();
        assert_eq!(is_beside(&package, &endpoint), beside, "{package}");
    }
    // Where the update file isn't a release's, as in the proof, anything on its server will do.
    let proof = Url::parse("http://127.0.0.1:18765/latest.json").unwrap();
    let package = |address: &str| Url::parse(address).unwrap();
    assert!(is_beside(
        &package("http://127.0.0.1:18765/app.tar.gz"),
        &proof
    ));
    assert!(!is_beside(
        &package("http://127.0.0.1:18766/app.tar.gz"),
        &proof
    ));
}

/// GitHub sends a download on to where it keeps its files. Whatever sends the app on, the app doesn't
/// follow it to a service on this computer or its network, nor off https.
#[test]
fn a_redirect_off_the_public_https_web_is_not_followed() {
    let first = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = first.local_addr().unwrap().port();
    let elsewhere = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let other = format!(
        "http://127.0.0.1:{}",
        elsewhere.local_addr().unwrap().port()
    );
    // Elsewhere has a newer release, so an app that followed would find it, and its package.
    serve(
        elsewhere,
        vec![
            ("/latest.json", manifest("99.0.0", port, 0)),
            ("/package", vec![7; PACKAGE_BYTES]),
        ],
    );
    let files = vec![("/sends-on.json", manifest("99.0.0", port, 0))];
    answer(first, move |path| {
        if path.starts_with("/sends-on.json") {
            response(&files, path, true)
        } else {
            redirect_to(&format!("{other}{path}"))
        }
    });

    let (app, folder) = app_with_endpoint(&format!("http://127.0.0.1:{port}/latest.json"));
    assert_eq!(
        source_of(&app, &folder).find().err(),
        Some(Failure::Download)
    );
    fs::remove_dir_all(folder).unwrap();

    let (app, folder) = app_with_endpoint(&format!("http://127.0.0.1:{port}/sends-on.json"));
    let mut found = source_of(&app, &folder).find().unwrap().unwrap();
    assert_eq!(found.download(&mut |_| {}), Err(Failure::Download));
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn a_redirect_to_where_github_keeps_its_files_is_followed() {
    for (address, followed) in [
        (
            "https://release-assets.githubusercontent.com/github-production-release-asset/1/2",
            true,
        ),
        ("https://objects.githubusercontent.com/x", true),
        ("http://objects.githubusercontent.com/x", false),
        ("https://localhost/x", false),
        ("https://localhost./x", false),
        ("https://updates.localhost/x", false),
        ("https://127.0.0.1/x", false),
        ("https://0x7f000001/x", false),
        ("https://192.168.1.10/x", false),
        ("https://[::1]/x", false),
    ] {
        let url = Url::parse(address).unwrap();
        assert_eq!(is_public_https(&url), followed, "{address}");
    }
}

#[test]
fn an_endpoint_that_does_not_answer_is_a_failed_download() {
    let closed = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = closed.local_addr().unwrap().port();
    drop(closed);
    let (app, folder) = app_with_endpoint(&format!("http://127.0.0.1:{port}/latest.json"));
    assert_eq!(
        source_of(&app, &folder).find().err(),
        Some(Failure::Download)
    );
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn an_endpoint_that_answers_with_something_else_is_a_failed_download() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    serve(
        listener,
        vec![("/latest.json", b"<html>Not here</html>".to_vec())],
    );
    let (app, folder) = app_with_endpoint(&format!("http://127.0.0.1:{port}/latest.json"));
    assert_eq!(
        source_of(&app, &folder).find().err(),
        Some(Failure::Download)
    );
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn a_build_that_runs_from_the_source_is_a_development_build() {
    for (identifier, expected) in [
        ("dev.arolariu.softwarefactory.dev", true),
        ("dev.arolariu.softwarefactory", false),
        ("dev.arolariu.softwarefactory.device", false),
    ] {
        let machine = SystemMachine::new(identifier, None, None);
        assert_eq!(machine.is_development_build(), expected, "{identifier}");
    }
}

#[test]
fn the_folder_of_a_macos_app_is_the_one_that_holds_the_bundle() {
    let inside = Path::new("/Applications/Software Factory.app/Contents/MacOS/software-factory");
    assert_eq!(app_bundle_folder(inside), Some(Path::new("/Applications")));
    // A program that isn't in a bundle can't be replaced.
    assert_eq!(
        app_bundle_folder(Path::new("/tmp/target/debug/software-factory")),
        None
    );
}

#[cfg(target_os = "linux")]
#[test]
fn an_appimage_is_replaced_in_its_own_folder() {
    let inside = Some(PathBuf::from("/tmp/.mount_abc/usr/bin/software-factory"));
    let appimage = Some(PathBuf::from("/home/sam/Apps/Software Factory.AppImage"));
    let machine = SystemMachine::new("dev.arolariu.softwarefactory", appimage, inside.clone());
    assert_eq!(
        machine.installed_in(),
        Some(PathBuf::from("/home/sam/Apps"))
    );
    // Without an AppImage there's nothing that can be replaced, whatever else runs.
    let machine = SystemMachine::new("dev.arolariu.softwarefactory", None, inside);
    assert_eq!(machine.installed_in(), None);
}

#[cfg(windows)]
#[test]
fn the_installer_replaces_the_folder_of_the_program() {
    let program =
        PathBuf::from(r"C:\Users\sam\AppData\Local\Software Factory\software-factory.exe");
    let machine = SystemMachine::new("dev.arolariu.softwarefactory", None, Some(program));
    assert_eq!(
        machine.installed_in(),
        Some(PathBuf::from(
            r"C:\Users\sam\AppData\Local\Software Factory"
        ))
    );
    assert_eq!(SystemMachine::new("a.b", None, None).installed_in(), None);
}

#[cfg(target_os = "macos")]
#[test]
fn a_mac_is_replaced_in_the_folder_that_holds_the_bundle() {
    let program =
        PathBuf::from("/Applications/Software Factory.app/Contents/MacOS/software-factory");
    let machine = SystemMachine::new("dev.arolariu.softwarefactory", None, Some(program));
    assert_eq!(machine.installed_in(), Some(PathBuf::from("/Applications")));
}

#[test]
fn knows_whether_a_folder_can_be_written_and_leaves_nothing_in_it() {
    let folder = temp_dir("update-writable");
    let machine = SystemMachine::new("a.b", None, None);
    assert!(machine.is_writable(&folder));
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);
    assert!(!machine.is_writable(&folder.join("missing")));
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn reads_the_free_space_of_a_folder() {
    let folder = temp_dir("update-free");
    let machine = SystemMachine::new("a.b", None, None);
    assert!(machine.free_bytes(&folder).is_some_and(|free| free > 0));
    assert_eq!(machine.free_bytes(&folder.join("missing")), None);
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn counts_whole_percent_of_what_came() {
    assert_eq!(percent_of(0, 200), 0);
    assert_eq!(percent_of(1, 200), 0);
    assert_eq!(percent_of(100, 200), 50);
    assert_eq!(percent_of(200, 200), 100);
    // A body that is longer than the header said.
    assert_eq!(percent_of(300, 200), 100);
    assert_eq!(percent_of(u64::MAX, 1), 100);
}
