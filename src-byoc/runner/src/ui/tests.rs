use std::{
    collections::HashMap,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use factory_link::{LinkAddr, generate_secret, public_id_from_secret};
use serde_json::Value;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::{RwLock, watch},
    time::timeout,
};
use zeroize::Zeroizing;

use super::{RunningUi, UiOptions, start_ui};
use crate::{
    control::ControlServer,
    keystore::{KeyStore, KeyringProbeError, OsKeyringAdapter, RunnerSecretKey},
    link_client::LinkSnapshot,
    pairing::{PAIRING_VERSION, PairingRecord, PairingState},
    service::{InstallResult, ServiceController, ServiceError, ServiceManager, ServiceStatus},
    settings::Settings,
    ticket::PairingTicket,
};

#[derive(Clone, Default)]
struct MemoryKeyring {
    entries: Arc<Mutex<HashMap<String, RunnerSecretKey>>>,
    delete_calls: Arc<AtomicUsize>,
}

impl OsKeyringAdapter for MemoryKeyring {
    fn load(&self, account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError> {
        Ok(self.entries.lock().unwrap().get(account).cloned())
    }

    fn store(&self, account: &str, key: &[u8; 32]) -> Result<(), KeyringProbeError> {
        self.entries
            .lock()
            .unwrap()
            .insert(account.to_owned(), Zeroizing::new(*key));
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), KeyringProbeError> {
        self.delete_calls.fetch_add(1, Ordering::SeqCst);
        self.entries.lock().unwrap().remove(account);
        Ok(())
    }
}

#[derive(Clone)]
struct FakeServiceManager {
    state: Arc<Mutex<ServiceStatus>>,
    actions: Arc<Mutex<Vec<String>>>,
}

impl FakeServiceManager {
    fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(ServiceStatus {
                supported: true,
                installed: false,
                running: false,
                binary_path: None,
                detail: "not installed".to_owned(),
                warnings: Vec::new(),
            })),
            actions: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn recorded_actions(&self) -> Vec<String> {
        self.actions.lock().unwrap().clone()
    }
}

impl ServiceManager for FakeServiceManager {
    fn install(&self, in_place: bool) -> Result<InstallResult, ServiceError> {
        self.actions
            .lock()
            .unwrap()
            .push(format!("install:{in_place}"));
        let mut guard = self.state.lock().unwrap();
        guard.installed = true;
        guard.running = true;
        guard.binary_path = Some(PathBuf::from("/usr/local/bin/factory-runner"));
        guard.detail = "installed and running".to_owned();
        Ok(InstallResult {
            status: guard.clone(),
            warnings: Vec::new(),
        })
    }

    fn uninstall(&self) -> Result<ServiceStatus, ServiceError> {
        self.actions.lock().unwrap().push("uninstall".to_owned());
        let mut guard = self.state.lock().unwrap();
        guard.installed = false;
        guard.running = false;
        guard.binary_path = None;
        guard.detail = "not installed".to_owned();
        Ok(guard.clone())
    }

    fn start(&self) -> Result<ServiceStatus, ServiceError> {
        self.actions.lock().unwrap().push("start".to_owned());
        let mut guard = self.state.lock().unwrap();
        guard.running = true;
        guard.detail = "running".to_owned();
        Ok(guard.clone())
    }

    fn stop(&self) -> Result<ServiceStatus, ServiceError> {
        self.actions.lock().unwrap().push("stop".to_owned());
        let mut guard = self.state.lock().unwrap();
        guard.running = false;
        guard.detail = "stopped".to_owned();
        Ok(guard.clone())
    }

    fn restart(&self) -> Result<ServiceStatus, ServiceError> {
        self.actions.lock().unwrap().push("restart".to_owned());
        let mut guard = self.state.lock().unwrap();
        guard.running = true;
        guard.detail = "restarted".to_owned();
        Ok(guard.clone())
    }

    fn status(&self) -> Result<ServiceStatus, ServiceError> {
        Ok(self.state.lock().unwrap().clone())
    }
}

struct RawResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl RawResponse {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    fn json(&self) -> Value {
        serde_json::from_str(&self.body).expect("response body is valid JSON")
    }
}

async fn send_raw(addr: SocketAddr, request: &str) -> RawResponse {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.unwrap();
    let text = String::from_utf8(buf).expect("UTF-8 HTTP response");
    let (head, body) = text.split_once("\r\n\r\n").expect("HTTP header/body split");
    let mut lines = head.lines();
    let status_line = lines.next().expect("HTTP status line");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .expect("numeric HTTP status");
    let headers = lines
        .filter_map(|line| {
            let (k, v) = line.split_once(':')?;
            Some((k.trim().to_owned(), v.trim().to_owned()))
        })
        .collect();
    RawResponse {
        status,
        headers,
        body: body.to_owned(),
    }
}

fn test_key_store(dir: &Path) -> (KeyStore, MemoryKeyring) {
    let keyring = MemoryKeyring::default();
    let store = KeyStore::with_adapter(dir, true, false, Box::new(keyring.clone()));
    (store, keyring)
}

async fn start_test_ui(dir: &Path) -> (RunningUi, KeyStore, MemoryKeyring, FakeServiceManager) {
    let (key_store, keyring) = test_key_store(dir);
    let fake_service = FakeServiceManager::new();
    let ui = start_ui(
        dir.to_path_buf(),
        key_store.clone(),
        ServiceController::new(fake_service.clone()),
        UiOptions {
            port: 0,
            open_browser: false,
        },
    )
    .await
    .expect("start_ui should succeed");
    (ui, key_store, keyring, fake_service)
}

fn auth_path_from_url(auth_url: &str) -> &str {
    let after_scheme = auth_url
        .strip_prefix("http://")
        .expect("auth_url starts with http://");
    let slash = after_scheme.find('/').expect("auth_url has path");
    &after_scheme[slash..]
}

async fn authenticate(ui: &RunningUi) -> (String, String) {
    authenticate_at(ui.addr, &ui.auth_url).await
}

fn extract_session_token_from_html(body: &str) -> String {
    let marker = "<meta name=\"sf-runner-session\" content=\"";
    let start = body
        .find(marker)
        .expect("auth HTML must contain sf-runner-session meta tag")
        + marker.len();
    let end = body[start..]
        .find('"')
        .expect("closing quote on session token meta")
        + start;
    body[start..end].to_owned()
}

async fn authenticate_at(addr: SocketAddr, auth_url: &str) -> (String, String) {
    let auth_path = auth_path_from_url(auth_url);
    let resp = send_raw(
        addr,
        &format!("GET {auth_path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"),
    )
    .await;
    assert_eq!(resp.status, 200);
    assert!(
        resp.header("set-cookie").is_none(),
        "UI must not emit localhost cookies that cross port boundaries"
    );
    let session_token = extract_session_token_from_html(&resp.body);
    assert_eq!(session_token.len(), 64);

    let state_resp = send_raw(
        addr,
        &format!(
            "GET /api/state HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {session_token}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(state_resp.status, 200);
    let csrf = state_resp.json()["csrfToken"]
        .as_str()
        .expect("csrfToken string")
        .to_owned();
    (session_token, csrf)
}

fn assert_security_headers(resp: &RawResponse) {
    let csp = resp
        .header("content-security-policy")
        .expect("Content-Security-Policy header");
    assert!(
        csp.contains("default-src 'self'"),
        "missing default-src 'self' in CSP: {csp}"
    );
    assert!(
        csp.contains("script-src 'self'"),
        "missing script-src 'self' in CSP: {csp}"
    );
    assert!(
        csp.contains("style-src 'self'"),
        "missing style-src 'self' in CSP: {csp}"
    );
    assert!(
        csp.contains("frame-ancestors 'none'"),
        "missing frame-ancestors 'none' in CSP: {csp}"
    );
    assert!(
        csp.contains("base-uri 'none'"),
        "missing base-uri 'none' in CSP: {csp}"
    );
    assert!(
        csp.contains("form-action 'self'"),
        "missing form-action 'self' in CSP: {csp}"
    );
    assert_eq!(
        resp.header("x-content-type-options"),
        Some("nosniff"),
        "missing X-Content-Type-Options: nosniff"
    );
    assert_eq!(
        resp.header("referrer-policy"),
        Some("no-referrer"),
        "missing Referrer-Policy: no-referrer"
    );
    assert_eq!(
        resp.header("cache-control"),
        Some("no-store"),
        "missing Cache-Control: no-store"
    );
}

#[tokio::test]
async fn rejects_foreign_host_header_with_403() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, _, _, _) = start_test_ui(dir.path()).await;

    let foreign = send_raw(
        ui.addr,
        "GET /api/state HTTP/1.1\r\nHost: evil.example:1234\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(foreign.status, 403);
    assert_security_headers(&foreign);

    let wrong_port = send_raw(
        ui.addr,
        "GET / HTTP/1.1\r\nHost: 127.0.0.1:1\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(wrong_port.status, 403);

    let missing_host = send_raw(ui.addr, "GET / HTTP/1.1\r\nConnection: close\r\n\r\n").await;
    assert_eq!(missing_host.status, 403);

    ui.shutdown();
    ui.wait().await.unwrap();
}

#[tokio::test]
async fn unauthenticated_api_returns_401_and_auth_token_is_single_use() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, _, _, _) = start_test_ui(dir.path()).await;

    // Debug representation must not expose the launch token.
    let token_part = ui
        .auth_url
        .split("token=")
        .nth(1)
        .expect("token query param");
    let debug = format!("{ui:?}");
    assert!(
        !debug.contains(token_part),
        "RunningUi Debug leaked launch token: {debug}"
    );

    // Unauthenticated /api/state -> 401.
    let unauth_api = send_raw(
        ui.addr,
        &format!(
            "GET /api/state HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(unauth_api.status, 401);

    // GET / returns the plain static HTML shell without any session token or cookie.
    let unauth_root = send_raw(
        ui.addr,
        &format!(
            "GET / HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(unauth_root.status, 200);
    assert!(unauth_root.header("set-cookie").is_none());
    assert!(!unauth_root.body.contains("sf-runner-session"));

    // Wrong token must return 401 without burning the legitimate launch token.
    let bad_token_resp = send_raw(
        ui.addr,
        &format!(
            "GET /auth?token=0000000000000000000000000000000000000000000000000000000000000000 HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(bad_token_resp.status, 401);

    // First /auth?token=<t> -> 200 with origin-scoped session bearer meta tag and zero Set-Cookie.
    let auth_path = auth_path_from_url(&ui.auth_url);
    let auth_resp = send_raw(
        ui.addr,
        &format!(
            "GET {auth_path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(auth_resp.status, 200);
    assert!(auth_resp.header("set-cookie").is_none());
    assert!(auth_resp.body.contains("Software Factory Runner"));
    let session_token = extract_session_token_from_html(&auth_resp.body);
    assert_eq!(session_token.len(), 64);

    // Bearer token authenticates /api/state cleanly.
    let api_resp = send_raw(
        ui.addr,
        &format!(
            "GET /api/state HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {session_token}\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(api_resp.status, 200);

    // Second GET /auth?token=<t> -> 401 (single-use burned).
    let replay_resp = send_raw(
        ui.addr,
        &format!(
            "GET {auth_path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(replay_resp.status, 401);

    ui.shutdown();
    ui.wait().await.unwrap();
}

#[tokio::test]
async fn mutating_routes_require_matching_origin_and_csrf_token() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, _, _, _) = start_test_ui(dir.path()).await;
    let (cookie, csrf) = authenticate(&ui).await;

    let body = r#"{"capacity":4}"#;
    let origin = format!("http://{}", ui.addr);

    // Missing Origin -> 403.
    let no_origin = send_raw(
        ui.addr,
        &format!(
            "PUT /api/settings HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nX-CSRF-Token: {csrf}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            ui.addr,
            body.len()
        ),
    )
    .await;
    assert_eq!(no_origin.status, 403);

    // Foreign Origin -> 403.
    let bad_origin = send_raw(
        ui.addr,
        &format!(
            "PUT /api/settings HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: https://evil.example\r\nX-CSRF-Token: {csrf}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            ui.addr,
            body.len()
        ),
    )
    .await;
    assert_eq!(bad_origin.status, 403);

    // Wrong X-CSRF-Token -> 403.
    let bad_csrf = send_raw(
        ui.addr,
        &format!(
            "PUT /api/settings HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: 0000000000000000000000000000000000000000000000000000000000000000\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            ui.addr,
            body.len()
        ),
    )
    .await;
    assert_eq!(bad_csrf.status, 403);

    // Valid cookie + Origin + X-CSRF-Token -> 200.
    let ok = send_raw(
        ui.addr,
        &format!(
            "PUT /api/settings HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            ui.addr,
            body.len()
        ),
    )
    .await;
    assert_eq!(ok.status, 200);

    ui.shutdown();
    ui.wait().await.unwrap();
}

#[tokio::test]
async fn responses_carry_strict_csp_and_security_headers() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, _, _, _) = start_test_ui(dir.path()).await;
    let (cookie, _) = authenticate(&ui).await;

    for path in ["/", "/app.css", "/app.js", "/api/state"] {
        let resp = send_raw(
            ui.addr,
            &format!(
                "GET {path} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nConnection: close\r\n\r\n",
                ui.addr
            ),
        )
        .await;
        assert_eq!(resp.status, 200, "expected 200 for {path}");
        assert_security_headers(&resp);
    }

    let missing = send_raw(
        ui.addr,
        &format!(
            "GET /does-not-exist HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(missing.status, 404);
    assert_security_headers(&missing);

    ui.shutdown();
    ui.wait().await.unwrap();
}

#[tokio::test]
async fn settings_put_validates_and_rejects_bad_values_with_400() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, _, _, _) = start_test_ui(dir.path()).await;
    let (cookie, csrf) = authenticate(&ui).await;
    let origin = format!("http://{}", ui.addr);

    // Invalid capacity: 0 -> 400 with field error and settings.json untouched.
    let bad_body = r#"{"capacity":0}"#;
    let bad = send_raw(
        ui.addr,
        &format!(
            "PUT /api/settings HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{bad_body}",
            ui.addr,
            bad_body.len()
        ),
    )
    .await;
    assert_eq!(bad.status, 400);
    let bad_json = bad.json();
    assert_eq!(bad_json["field"].as_str(), Some("capacity"));
    assert!(bad_json["error"].as_str().is_some());
    assert!(
        !Settings::path(dir.path()).exists(),
        "settings.json must remain untouched after validation failure"
    );

    // Valid payload writes settings.json and reflects in GET /api/state.
    let good_body =
        r#"{"capacity":6,"cpusPerSession":2.5,"memoryGibPerSession":4,"mountPaths":"native"}"#;
    let good = send_raw(
        ui.addr,
        &format!(
            "PUT /api/settings HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{good_body}",
            ui.addr,
            good_body.len()
        ),
    )
    .await;
    assert_eq!(good.status, 200);
    assert!(Settings::path(dir.path()).exists());

    let state = send_raw(
        ui.addr,
        &format!(
            "GET /api/state HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(state.status, 200);
    let state_json = state.json();
    assert_eq!(state_json["settings"]["capacity"], 6);
    assert_eq!(state_json["settings"]["cpusPerSession"], 2.5);
    assert_eq!(state_json["settings"]["memoryGibPerSession"], 4);
    assert_eq!(state_json["settings"]["mountPaths"], "native");

    // Reset removes settings.json and reverts to defaults.
    let reset = send_raw(
        ui.addr,
        &format!(
            "POST /api/settings/reset HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(reset.status, 200);
    assert!(!Settings::path(dir.path()).exists());

    ui.shutdown();
    ui.wait().await.unwrap();
}

#[tokio::test]
async fn api_state_and_pair_errors_never_expose_secrets() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, key_store, _, _) = start_test_ui(dir.path()).await;
    let (cookie, csrf) = authenticate(&ui).await;
    let origin = format!("http://{}", ui.addr);

    // Store a canary runner private key and a valid pairing record.
    let secret_key = generate_secret();
    let secret_hex = hex::encode(secret_key);
    let secret_b64 = STANDARD.encode(secret_key);
    let secret_b64url = URL_SAFE_NO_PAD.encode(secret_key);
    let expected_public_id = public_id_from_secret(&secret_key);

    key_store.store(&secret_key).unwrap();
    let gateway_id = public_id_from_secret(&generate_secret());
    let record = PairingRecord {
        version: PAIRING_VERSION,
        runner_id: "runner-canary".to_owned(),
        instance_name: "Canary Factory".to_owned(),
        runner_name: "workstation".to_owned(),
        gateway: LinkAddr {
            id: gateway_id,
            direct: vec![SocketAddr::from((Ipv4Addr::LOCALHOST, 41234))],
            relay: None,
        },
        paired_at: "2026-12-10T12:00:00Z".to_owned(),
        state: PairingState::NeedsCopilot,
    };
    record.save(dir.path()).unwrap();

    // GET /api/state must include publicKeyId and keyBackend, and NEVER any encoding of secret_key.
    let state_resp = send_raw(
        ui.addr,
        &format!(
            "GET /api/state HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(state_resp.status, 200);
    let state_json = state_resp.json();
    assert_eq!(
        state_json["publicKeyId"].as_str(),
        Some(expected_public_id.as_str())
    );
    assert_eq!(state_json["keyBackend"].as_str(), Some("os-keyring"));
    assert!(!state_resp.body.contains(&secret_hex));
    assert!(!state_resp.body.contains(&secret_b64));
    assert!(!state_resp.body.contains(&secret_b64url));

    // Clear pairing so POST /api/pair exercises ticket parsing and error reporting.
    PairingRecord::remove(dir.path()).unwrap();
    key_store.delete().unwrap();

    let canary_secret = "CANARY_SECRET_TOKEN_7a9b3c5d";
    let bad_ticket_with_canary = format!("sf-pair-1.not-valid-base64-{canary_secret}");
    let pair_body = serde_json::json!({ "ticket": bad_ticket_with_canary }).to_string();
    let pair_err = send_raw(
        ui.addr,
        &format!(
            "POST /api/pair HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{pair_body}",
            ui.addr,
            pair_body.len()
        ),
    )
    .await;
    assert_eq!(pair_err.status, 400);
    assert!(
        !pair_err.body.contains(canary_secret),
        "error JSON leaked canary ticket secret: {}",
        pair_err.body
    );

    // Valid ticket encoding but unroutable gateway -> 400, still zero canary leakage.
    let bad_gateway_ticket = PairingTicket::encode_for_test(
        &LinkAddr {
            id: "not-a-valid-endpoint-id".to_owned(),
            direct: Vec::new(),
            relay: None,
        },
        canary_secret,
        Some("Canary"),
    );
    let pair_body2 = serde_json::json!({ "ticket": bad_gateway_ticket }).to_string();
    let pair_err2 = send_raw(
        ui.addr,
        &format!(
            "POST /api/pair HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{pair_body2}",
            ui.addr,
            pair_body2.len()
        ),
    )
    .await;
    assert_eq!(pair_err2.status, 400);
    assert!(
        !pair_err2.body.contains(canary_secret),
        "error JSON leaked canary ticket secret: {}",
        pair_err2.body
    );

    ui.shutdown();
    ui.wait().await.unwrap();
}

#[tokio::test]
async fn private_launch_redirect_file_hides_token_from_path_and_cleans_up_on_auth_and_shutdown() {
    let dir1 = tempfile::tempdir().unwrap();
    let (ui1, _, _, _) = start_test_ui(dir1.path()).await;

    let token_part = ui1.auth_url.split("token=").nth(1).unwrap();
    let launch_path1 = super::create_private_launch_redirect(dir1.path(), &ui1.auth_url).unwrap();
    assert!(launch_path1.is_file());
    assert!(
        !launch_path1.to_string_lossy().contains(token_part),
        "launch file path must not contain the launch token"
    );
    let html = std::fs::read_to_string(&launch_path1).unwrap();
    assert!(html.contains(&format!("content=\"0;url={}\"", ui1.auth_url)));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&launch_path1)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    // Register the redirect file on the running UI and verify redeeming `/auth` removes it.
    *ui1.launch_redirect_file.lock().unwrap() = Some(launch_path1.clone());
    let _ = authenticate(&ui1).await;
    assert!(
        !launch_path1.exists(),
        "launch redirect file must be removed immediately after token redemption"
    );
    ui1.shutdown();
    ui1.wait().await.unwrap();

    // Unredeemed redirect file must also be removed on UI shutdown.
    let dir2 = tempfile::tempdir().unwrap();
    let (ui2, _, _, _) = start_test_ui(dir2.path()).await;
    let launch_path2 = super::create_private_launch_redirect(dir2.path(), &ui2.auth_url).unwrap();
    assert!(launch_path2.is_file());
    *ui2.launch_redirect_file.lock().unwrap() = Some(launch_path2.clone());
    ui2.shutdown();
    ui2.wait().await.unwrap();
    assert!(
        !launch_path2.exists(),
        "unredeemed launch redirect file must be removed on shutdown"
    );
}

#[tokio::test]
async fn concurrent_ui_instances_use_isolated_origin_scoped_bearer_tokens() {
    let dir1 = tempfile::tempdir().unwrap();
    let dir2 = tempfile::tempdir().unwrap();
    let (ui1, _, _, _) = start_test_ui(dir1.path()).await;
    let (ui2, _, _, _) = start_test_ui(dir2.path()).await;
    assert_ne!(ui1.addr.port(), ui2.addr.port());

    let (token1, _) = authenticate(&ui1).await;
    let (token2, _) = authenticate(&ui2).await;
    assert_ne!(token1, token2);

    // Each bearer token authenticates only its own UI instance and is rejected by the other.
    let r1 = send_raw(
        ui1.addr,
        &format!(
            "GET /api/state HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {token1}\r\nConnection: close\r\n\r\n",
            ui1.addr
        ),
    )
    .await;
    let cross = send_raw(
        ui2.addr,
        &format!(
            "GET /api/state HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {token1}\r\nConnection: close\r\n\r\n",
            ui2.addr
        ),
    )
    .await;
    let r2 = send_raw(
        ui2.addr,
        &format!(
            "GET /api/state HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {token2}\r\nConnection: close\r\n\r\n",
            ui2.addr
        ),
    )
    .await;
    assert_eq!(r1.status, 200);
    assert_eq!(cross.status, 401);
    assert_eq!(r2.status, 200);

    ui1.shutdown();
    ui2.shutdown();
    ui1.wait().await.unwrap();
    ui2.wait().await.unwrap();
}

#[tokio::test]
async fn post_shutdown_stops_ui_server_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let server_dir = dir.path().to_path_buf();
    let (ready_tx, ready_rx) = mpsc::channel::<(SocketAddr, String)>();

    // Run the UI server on its own multi-threaded runtime that awaits `ui.wait()` concurrently
    // and tears the runtime down immediately on return (matching `factory-runner ui` exiting).
    let server_thread = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("dedicated UI runtime");
        let wait_result = rt.block_on(async move {
            let (ui, _, _, _) = start_test_ui(&server_dir).await;
            ready_tx
                .send((ui.addr, ui.auth_url.clone()))
                .expect("send UI address");
            ui.wait().await
        });
        rt.shutdown_background();
        wait_result
    });

    let (addr, auth_url) = ready_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("UI server should start");
    let (cookie, csrf) = authenticate_at(addr, &auth_url).await;
    let origin = format!("http://{addr}");

    let resp = send_raw(
        addr,
        &format!(
            "POST /api/shutdown HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.json(), serde_json::json!({ "ok": true }));
    assert_security_headers(&resp);

    let wait_result = timeout(
        Duration::from_secs(3),
        tokio::task::spawn_blocking(move || server_thread.join().expect("server thread panicked")),
    )
    .await
    .expect("UI server should stop promptly after POST /api/shutdown")
    .expect("join task should succeed");
    wait_result.expect("UI server should exit cleanly");
}

#[tokio::test]
async fn post_shutdown_drains_response_and_bounds_stalled_sockets() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, _, _, _) = start_test_ui(dir.path()).await;
    let addr = ui.addr;

    // Park a stalled idle socket sending an incomplete HTTP request (whose header read timeout is
    // 5s) before authenticating so the accept loop has already spawned its connection task.
    let mut stalled = TcpStream::connect(addr).await.unwrap();
    stalled.write_all(b"GET / HTTP/1.1\r\n").await.unwrap();

    let (cookie, csrf) = authenticate(&ui).await;
    let origin = format!("http://{addr}");
    let shutdown_req = format!(
        "POST /api/shutdown HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );

    let started = Instant::now();
    let ((resp, resp_elapsed), (wait_res, wait_elapsed)) = tokio::join!(
        async {
            let resp = send_raw(addr, &shutdown_req).await;
            (resp, started.elapsed())
        },
        async {
            let res = timeout(Duration::from_secs(4), ui.wait()).await;
            (res, started.elapsed())
        }
    );

    assert_eq!(resp.status, 200);
    assert_eq!(resp.json(), serde_json::json!({ "ok": true }));
    assert_security_headers(&resp);
    assert!(
        resp_elapsed < Duration::from_millis(1500),
        "POST /api/shutdown response should flush before drain timeout, took {resp_elapsed:?}"
    );

    wait_res
        .expect("stalled socket must not block shutdown beyond drain timeout")
        .expect("UI server should exit cleanly");
    assert!(
        wait_elapsed >= Duration::from_millis(1500),
        "UI server should wait for active connections up to drain timeout, exited in {wait_elapsed:?}"
    );
    assert!(
        wait_elapsed < Duration::from_secs(4),
        "UI server should abort stalled socket at drain timeout rather than header timeout, took {wait_elapsed:?}"
    );

    drop(stalled);
}

#[test]
fn embedded_assets_contain_no_external_urls_or_inner_html() {
    let html = include_str!("assets/index.html");
    let css = include_str!("assets/app.css");
    let js = include_str!("assets/app.js");

    for (name, content) in [("index.html", html), ("app.css", css), ("app.js", js)] {
        let lower = content.to_ascii_lowercase();
        assert!(
            !lower.contains("http://") && !lower.contains("https://"),
            "{name} must not contain external http:// or https:// URLs"
        );
        assert!(
            !lower.contains(".innerhtml")
                && !lower.contains(".outerhtml")
                && !lower.contains("insertadjacenthtml")
                && !lower.contains("document.write"),
            "{name} must not use innerHTML or unsafe HTML injection sinks"
        );
    }

    let html_lower = html.to_ascii_lowercase();
    assert!(
        !html_lower.contains(" style=")
            && !html_lower.contains("<style")
            && !html_lower.contains(" onclick=")
            && !html_lower.contains(" onchange="),
        "index.html must comply with strict script-src 'self' and style-src 'self' CSP"
    );
}

#[tokio::test]
async fn post_service_dispatches_actions_and_rejects_invalid_action() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, _, _, fake_service) = start_test_ui(dir.path()).await;
    let (cookie, csrf) = authenticate(&ui).await;
    let origin = format!("http://{}", ui.addr);

    for action in ["install", "restart", "stop", "start", "uninstall"] {
        let body = serde_json::json!({ "action": action }).to_string();
        let resp = send_raw(
            ui.addr,
            &format!(
                "POST /api/service HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                ui.addr,
                body.len()
            ),
        )
        .await;
        assert_eq!(resp.status, 200, "action {action} should succeed");
    }

    assert_eq!(
        fake_service.recorded_actions(),
        vec!["install:false", "restart", "stop", "start", "uninstall"]
    );

    let bad_body = r#"{"action":"destroy"}"#;
    let bad = send_raw(
        ui.addr,
        &format!(
            "POST /api/service HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{bad_body}",
            ui.addr,
            bad_body.len()
        ),
    )
    .await;
    assert_eq!(bad.status, 400);

    ui.shutdown();
    ui.wait().await.unwrap();
}

#[tokio::test]
async fn post_unpair_delegates_to_daemon_when_running_and_falls_back_when_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, _ui_key_store, ui_keyring, _) = start_test_ui(dir.path()).await;
    let (cookie, csrf) = authenticate(&ui).await;
    let origin = format!("http://{}", ui.addr);

    // Start a live ControlServer with its own MemoryKeyring so we can prove UI does NOT call
    // its local `unpair_runner` when `ControlClient::notify_unpair` handles unpair.
    let (daemon_key_store, daemon_keyring) = test_key_store(dir.path());
    daemon_key_store.store(&generate_secret()).unwrap();
    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, _reload_rx) = watch::channel(0u64);
    let control = ControlServer::start(
        dir.path().to_path_buf(),
        daemon_key_store,
        status,
        reload_tx,
    )
    .await
    .unwrap();
    control.control_file().save(dir.path()).unwrap();

    let resp = send_raw(
        ui.addr,
        &format!(
            "POST /api/unpair HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(resp.status, 200);
    let body = resp.json();
    assert_eq!(body["ok"], true);
    assert_eq!(body["daemonHandled"], true);
    assert_eq!(body["wasPaired"], true);
    assert_eq!(body["notifiedFactory"], false);
    assert_eq!(
        daemon_keyring.delete_calls.load(Ordering::SeqCst),
        1,
        "daemon should have executed unpair once"
    );
    assert_eq!(
        ui_keyring.delete_calls.load(Ordering::SeqCst),
        0,
        "UI must not run local unpair_runner when live daemon already handled unpair"
    );

    // Stop the daemon and remove control.json -> UI must fall back to local unpair_runner.
    control.shutdown().await;
    crate::control::ControlFile::remove(dir.path()).unwrap();

    let resp2 = send_raw(
        ui.addr,
        &format!(
            "POST /api/unpair HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(resp2.status, 200);
    let body2 = resp2.json();
    assert_eq!(body2["ok"], true);
    assert_eq!(body2["daemonHandled"], false);
    assert_eq!(body2["wasPaired"], false);
    assert_eq!(body2["notifiedFactory"], false);
    assert_eq!(
        ui_keyring.delete_calls.load(Ordering::SeqCst),
        1,
        "UI should fall back to local unpair_runner when no daemon is running"
    );

    ui.shutdown();
    ui.wait().await.unwrap();
}

struct FailingDeleteKeyring;

impl OsKeyringAdapter for FailingDeleteKeyring {
    fn load(&self, _account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError> {
        Ok(None)
    }

    fn store(&self, _account: &str, _key: &[u8; 32]) -> Result<(), KeyringProbeError> {
        Ok(())
    }

    fn delete(&self, _account: &str) -> Result<(), KeyringProbeError> {
        Err(KeyringProbeError::LockedOrFailed(
            "daemon keyring locked".to_owned(),
        ))
    }
}

#[tokio::test]
async fn post_unpair_returns_500_without_local_fallback_on_daemon_error() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, _ui_key_store, ui_keyring, _) = start_test_ui(dir.path()).await;
    let (cookie, csrf) = authenticate(&ui).await;
    let origin = format!("http://{}", ui.addr);

    let daemon_key_store =
        KeyStore::with_adapter(dir.path(), true, false, Box::new(FailingDeleteKeyring));
    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, _reload_rx) = watch::channel(0u64);
    let control = ControlServer::start(
        dir.path().to_path_buf(),
        daemon_key_store,
        status,
        reload_tx,
    )
    .await
    .unwrap();
    control.control_file().save(dir.path()).unwrap();

    let resp = send_raw(
        ui.addr,
        &format!(
            "POST /api/unpair HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            ui.addr
        ),
    )
    .await;
    assert_eq!(resp.status, 500);
    assert!(
        resp.json()["error"]
            .as_str()
            .is_some_and(|msg| msg.contains("daemon keyring locked")),
        "expected daemon error detail in 500 response: {}",
        resp.body
    );
    assert_eq!(
        ui_keyring.delete_calls.load(Ordering::SeqCst),
        0,
        "UI must not run local unpair_runner when daemon returned an error"
    );

    control.shutdown().await;
    ui.shutdown();
    ui.wait().await.unwrap();
}

#[tokio::test]
async fn shutdown_handle_stops_ui_while_wait_is_awaited() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, _, _, _) = start_test_ui(dir.path()).await;
    let handle = ui.shutdown_handle();

    let trigger = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        handle.shutdown();
    });

    timeout(Duration::from_secs(3), ui.wait())
        .await
        .expect("shutdown_handle should stop UI promptly")
        .expect("UI server should exit cleanly");
    trigger.await.unwrap();
}

#[tokio::test]
async fn rejects_oversized_request_body_with_413() {
    let dir = tempfile::tempdir().unwrap();
    let (ui, _, _, _) = start_test_ui(dir.path()).await;
    let (cookie, csrf) = authenticate(&ui).await;
    let origin = format!("http://{}", ui.addr);

    let big_body = "x".repeat(32 * 1024);
    let resp = send_raw(
        ui.addr,
        &format!(
            "PUT /api/settings HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {cookie}\r\nOrigin: {origin}\r\nX-CSRF-Token: {csrf}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{big_body}",
            ui.addr,
            big_body.len()
        ),
    )
    .await;
    assert_eq!(resp.status, 413);
    assert_security_headers(&resp);

    ui.shutdown();
    ui.wait().await.unwrap();
}

#[test]
fn open_in_browser_rejects_unsafe_urls() {
    for bad in [
        "javascript:alert(1)",
        "file:///C:/Windows/System32/calc.exe",
        "http://127.0.0.1:8080/auth?token=abc&calc.exe",
        "http://127.0.0.1:8080/auth?token=abc|whoami",
        "http://127.0.0.1:8080/auth?token=abc\ncalc",
        "http://127.0.0.1:8080/auth?token=abc!PATH!",
        "http://127.0.0.1:8080/auth?token=(abc)",
        "http://127.0.0.1:8080/auth?token=abc)",
    ] {
        let err = super::open_in_browser(bad).expect_err("unsafe URL must be rejected");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
    }
}
