//! Hardened embedded loopback web UI (`factory-runner ui`).
//!
//! Security boundaries:
//! - Binds strictly on `127.0.0.1:<port>` (ephemeral `0` by default).
//! - Rejects any request without an exact loopback `Host` header (`127.0.0.1:<port>` or
//!   `localhost:<port>`) with `403 Forbidden` (DNS rebinding guard).
//! - Authenticates via a single-use 256-bit `GET /auth?token=<hex>` launch URL that burns on
//!   first valid use and redirects `303 See Other` to `/` with an `HttpOnly; SameSite=Strict`
//!   session cookie.
//! - Requires the session cookie on `/` and `/api/*`, and additionally requires a matching
//!   loopback `Origin` and constant-time `X-CSRF-Token` on all mutating routes.
//! - Applies strict CSP (`frame-ancestors 'none'`, `default-src 'self'`), `nosniff`,
//!   `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` to every response.
//! - Caps request bodies and never exposes private keys, control tokens, or pairing secrets.

use std::{
    convert::Infallible,
    fmt, io,
    net::{Ipv4Addr, SocketAddr},
    path::PathBuf,
    process::Command,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use bytes::Bytes;
use factory_link::public_id_from_secret;
use http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use subtle::ConstantTimeEq;
use thiserror::Error;
use tokio::{
    net::TcpListener,
    sync::{Mutex, watch},
    task::{JoinHandle, JoinSet},
    time::timeout,
};
use zeroize::Zeroizing;

use crate::{
    control::{ControlClient, ControlUnpairOutcome},
    doctor,
    keystore::{KeyBackendKind, KeyStore},
    link_client::{
        LinkClientError, LinkSnapshot, default_runner_name, pair_with_gateway, unpair_runner,
    },
    pairing::PairingRecord,
    service::{ServiceController, ServiceError, ServiceStatus},
    settings::{Settings, SettingsError, SettingsPatch},
};

const COOKIE_NAME_PREFIX: &str = "sf_runner_ui";
const TOKEN_BYTES: usize = 32;
const MAX_REQUEST_BODY_BYTES: usize = 16 * 1024;
const SERVER_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(5);
const SERVER_BODY_READ_TIMEOUT: Duration = Duration::from_secs(10);
const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const RUNNER_VERSION: &str = env!("CARGO_PKG_VERSION");

const CSP_HEADER: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const INDEX_HTML: &str = include_str!("ui/assets/index.html");
const APP_CSS: &str = include_str!("ui/assets/app.css");
const APP_JS: &str = include_str!("ui/assets/app.js");

const UNAUTHENTICATED_HTML: &str = r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Software Factory Runner — Session Required</title>
  <link rel="stylesheet" href="/app.css">
</head>
<body>
  <main class="auth-notice">
    <h1>Session required</h1>
    <p>This link is missing, expired, or has already been used. Restart <code>factory-runner ui</code> for a fresh link.</p>
  </main>
</body>
</html>
"#;

/// Configuration for [`start_ui`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UiOptions {
    pub port: u16,
    pub open_browser: bool,
}

impl Default for UiOptions {
    fn default() -> Self {
        Self {
            port: 0,
            open_browser: true,
        }
    }
}

/// Errors returned while starting or waiting on the embedded loopback UI server.
#[derive(Debug, Error)]
pub enum UiError {
    #[error("could not generate UI security token: {0}")]
    Random(String),
    #[error("could not bind loopback UI server on 127.0.0.1:{port}: {source}")]
    Bind {
        port: u16,
        #[source]
        source: io::Error,
    },
    #[error("could not open browser: {0}")]
    OpenBrowser(#[source] io::Error),
    #[error("UI server task terminated unexpectedly")]
    TaskJoin,
}

/// Cloneable handle that triggers graceful shutdown of a [`RunningUi`] server.
#[derive(Clone, Debug)]
pub struct UiShutdownHandle {
    shutdown_tx: watch::Sender<bool>,
}

impl UiShutdownHandle {
    /// Signals the UI server to stop accepting new connections and drain active connections.
    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }
}

/// Handle to a running embedded loopback UI server.
///
/// [`fmt::Debug`] redacts the one-time launch token in `auth_url`.
pub struct RunningUi {
    pub addr: SocketAddr,
    pub auth_url: String,
    shutdown_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
    launch_redirect_file: Arc<StdMutex<Option<PathBuf>>>,
}

impl fmt::Debug for RunningUi {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RunningUi")
            .field("addr", &self.addr)
            .field(
                "auth_url",
                &format!("http://{}/auth?token=[REDACTED]", self.addr),
            )
            .finish_non_exhaustive()
    }
}

impl RunningUi {
    /// Returns a cloneable handle that triggers graceful shutdown while [`Self::wait`] is awaited.
    pub fn shutdown_handle(&self) -> UiShutdownHandle {
        UiShutdownHandle {
            shutdown_tx: self.shutdown_tx.clone(),
        }
    }

    /// Signals the UI server to stop accepting new connections and exit cleanly.
    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }

    /// Waits for the UI server to shut down (via [`Self::shutdown`], [`UiShutdownHandle::shutdown`],
    /// or `POST /api/shutdown`).
    pub async fn wait(mut self) -> Result<(), UiError> {
        if let Some(task) = self.task.take() {
            task.await.map_err(|_| UiError::TaskJoin)?;
        }
        Ok(())
    }
}

impl Drop for RunningUi {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        remove_launch_redirect_file(&self.launch_redirect_file);
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

struct UiState {
    data_dir: PathBuf,
    key_store: KeyStore,
    service: ServiceController,
    launch_token: StdMutex<Option<Zeroizing<String>>>,
    launch_redirect_file: Arc<StdMutex<Option<PathBuf>>>,
    cookie_name: String,
    session_id: Zeroizing<String>,
    csrf_token: Zeroizing<String>,
    expected_ip_host: String,
    expected_localhost_host: String,
    expected_ip_origin: String,
    expected_localhost_origin: String,
    shutdown_tx: watch::Sender<bool>,
    pairing_lock: Mutex<()>,
    service_lock: Mutex<()>,
    doctor_build_lock: Mutex<()>,
}

impl UiState {
    fn consume_launch_token(&self, provided: &str) -> bool {
        let mut guard = self
            .launch_token
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(expected) = guard.as_ref() else {
            return false;
        };
        if bool::from(provided.as_bytes().ct_eq(expected.as_bytes())) {
            let _burned = guard.take();
            drop(guard);
            remove_launch_redirect_file(&self.launch_redirect_file);
            true
        } else {
            false
        }
    }
}

/// Starts the embedded loopback web UI server on `127.0.0.1:<options.port>`.
pub async fn start_ui(
    data_dir: PathBuf,
    key_store: KeyStore,
    service: ServiceController,
    options: UiOptions,
) -> Result<RunningUi, UiError> {
    let launch_token = generate_random_hex()?;
    let session_id = generate_random_hex()?;
    let csrf_token = generate_random_hex()?;

    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, options.port)))
        .await
        .map_err(|source| UiError::Bind {
            port: options.port,
            source,
        })?;
    let addr = listener.local_addr().map_err(|source| UiError::Bind {
        port: options.port,
        source,
    })?;

    let auth_url = format!("http://{addr}/auth?token={}", launch_token.as_str());
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let launch_redirect_file = Arc::new(StdMutex::new(None));

    let state = Arc::new(UiState {
        data_dir: data_dir.clone(),
        key_store,
        service,
        launch_token: StdMutex::new(Some(launch_token)),
        launch_redirect_file: Arc::clone(&launch_redirect_file),
        cookie_name: format!("{COOKIE_NAME_PREFIX}_{}", addr.port()),
        session_id,
        csrf_token,
        expected_ip_host: format!("127.0.0.1:{}", addr.port()),
        expected_localhost_host: format!("localhost:{}", addr.port()),
        expected_ip_origin: format!("http://127.0.0.1:{}", addr.port()),
        expected_localhost_origin: format!("http://localhost:{}", addr.port()),
        shutdown_tx: shutdown_tx.clone(),
        pairing_lock: Mutex::new(()),
        service_lock: Mutex::new(()),
        doctor_build_lock: Mutex::new(()),
    });

    let server_redirect_file = Arc::clone(&launch_redirect_file);
    let task = tokio::spawn(async move {
        let mut connections = JoinSet::new();
        loop {
            let stream = tokio::select! {
                biased;
                _ = wait_for_shutdown(&mut shutdown_rx) => break,
                Some(_) = connections.join_next(), if !connections.is_empty() => continue,
                accepted = listener.accept() => match accepted {
                    Ok((stream, _peer)) => stream,
                    Err(_) => continue,
                },
            };

            let conn_state = Arc::clone(&state);
            connections.spawn(async move {
                let service = service_fn(move |req: Request<Incoming>| {
                    let req_state = Arc::clone(&conn_state);
                    async move { Ok::<_, Infallible>(handle_request(req, req_state).await) }
                });
                let _ = http1::Builder::new()
                    .keep_alive(false)
                    .timer(TokioTimer::new())
                    .header_read_timeout(SERVER_HEADER_READ_TIMEOUT)
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }

        drop(listener);

        if !connections.is_empty() {
            let _ = timeout(SHUTDOWN_DRAIN_TIMEOUT, async {
                while connections.join_next().await.is_some() {}
            })
            .await;
            connections.abort_all();
            while connections.join_next().await.is_some() {}
        }
        remove_launch_redirect_file(&server_redirect_file);
    });

    if options.open_browser {
        // Write a private (`0600` in the `0700` data dir) redirect file so the one-time launch
        // token is never exposed in `xdg-open` / browser process arguments (`/proc`).
        let redirect_path = match create_private_launch_redirect(&data_dir, &auth_url) {
            Ok(path) => path,
            Err(err) => {
                let _ = shutdown_tx.send(true);
                task.abort();
                return Err(UiError::OpenBrowser(err));
            }
        };
        {
            let mut guard = launch_redirect_file
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = Some(redirect_path.clone());
        }
        if let Err(err) = open_launch_file(&redirect_path) {
            remove_launch_redirect_file(&launch_redirect_file);
            let _ = shutdown_tx.send(true);
            task.abort();
            return Err(UiError::OpenBrowser(err));
        }
    }

    Ok(RunningUi {
        addr,
        auth_url,
        shutdown_tx,
        task: Some(task),
        launch_redirect_file,
    })
}

pub(crate) fn create_private_launch_redirect(
    data_dir: &std::path::Path,
    auth_url: &str,
) -> io::Result<PathBuf> {
    validate_browser_url(auth_url)?;
    let mut rand_bytes = [0u8; 16];
    getrandom::fill(&mut rand_bytes).map_err(|err| io::Error::other(err.to_string()))?;
    let path = data_dir.join(format!("ui-launch-{}.html", hex::encode(rand_bytes)));
    let html = Zeroizing::new(format!(
        "<!DOCTYPE html>\n\
         <html lang=\"en\">\n\
         <head>\n\
           <meta charset=\"utf-8\">\n\
           <meta http-equiv=\"refresh\" content=\"0;url={auth_url}\">\n\
           <title>Opening Software Factory Runner</title>\n\
         </head>\n\
         <body><p>Opening Software Factory Runner…</p></body>\n\
         </html>\n"
    ));
    crate::atomic::write_private_atomic(&path, html.as_bytes())?;
    Ok(path)
}

fn remove_launch_redirect_file(slot: &StdMutex<Option<PathBuf>>) {
    let path = slot
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();
    if let Some(path) = path {
        let _ = std::fs::remove_file(path);
    }
}

fn open_launch_file(path: &std::path::Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        Command::new("rundll32.exe")
            .arg("url.dll,FileProtocolHandler")
            .arg(path)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(path).spawn().map(|_| ())
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open").arg(path).spawn().map(|_| ())
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = path;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "opening a browser is not supported on this operating system",
        ))
    }
}

/// Opens `url` in the system's default browser (`cmd /c start "" <url>` on Windows, `open <url>`
/// on macOS, `xdg-open <url>` on Linux).
pub fn open_in_browser(url: &str) -> io::Result<()> {
    validate_browser_url(url)?;

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        Command::new("cmd")
            .args(["/c", "start", "", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(url).spawn().map(|_| ())
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open").arg(url).spawn().map(|_| ())
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "opening a browser is not supported on this operating system",
        ))
    }
}

fn validate_browser_url(url: &str) -> io::Result<()> {
    let valid_scheme = url.starts_with("http://") || url.starts_with("https://");
    let safe_chars = !url.is_empty()
        && url.chars().all(|ch| {
            !ch.is_control()
                && !ch.is_whitespace()
                && !matches!(
                    ch,
                    '&' | '|'
                        | ';'
                        | '<'
                        | '>'
                        | '^'
                        | '"'
                        | '\''
                        | '`'
                        | '$'
                        | '%'
                        | '\\'
                        | '!'
                        | '('
                        | ')'
                )
        });
    if !valid_scheme || !safe_chars {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "refusing to open unsafe browser URL",
        ));
    }
    Ok(())
}

async fn wait_for_shutdown(shutdown_rx: &mut watch::Receiver<bool>) {
    loop {
        if *shutdown_rx.borrow_and_update() {
            return;
        }
        if shutdown_rx.changed().await.is_err() {
            return;
        }
    }
}

async fn handle_request(req: Request<Incoming>, state: Arc<UiState>) -> Response<Full<Bytes>> {
    if req.uri().authority().is_some()
        || !has_valid_loopback_host(
            req.headers(),
            &state.expected_ip_host,
            &state.expected_localhost_host,
        )
    {
        return json_error(StatusCode::FORBIDDEN, "forbidden host");
    }

    let method = req.method().clone();
    let path = req.uri().path().to_owned();

    match (method.clone(), path.as_str()) {
        (Method::GET, "/auth") => handle_auth(req, state),
        (Method::GET, "/") => handle_index(req, state),
        (Method::GET, "/app.css") => {
            static_response(StatusCode::OK, "text/css; charset=utf-8", APP_CSS)
        }
        (Method::GET, "/app.js") => {
            static_response(StatusCode::OK, "text/javascript; charset=utf-8", APP_JS)
        }
        (_, p) if p.starts_with("/api/") => handle_api(req, method, p, state).await,
        (_, "/auth" | "/" | "/app.css" | "/app.js") => {
            json_error(StatusCode::METHOD_NOT_ALLOWED, "method not allowed")
        }
        _ => json_error(StatusCode::NOT_FOUND, "not found"),
    }
}

fn handle_auth(req: Request<Incoming>, state: Arc<UiState>) -> Response<Full<Bytes>> {
    let Some(token) = extract_single_token_query(req.uri().query()) else {
        return static_response(
            StatusCode::UNAUTHORIZED,
            "text/html; charset=utf-8",
            UNAUTHENTICATED_HTML,
        );
    };

    if !state.consume_launch_token(token) {
        return static_response(
            StatusCode::UNAUTHORIZED,
            "text/html; charset=utf-8",
            UNAUTHENTICATED_HTML,
        );
    }

    let cookie_value = format!(
        "{}={}; HttpOnly; SameSite=Strict; Path=/",
        state.cookie_name,
        state.session_id.as_str()
    );
    let mut builder = Response::builder()
        .status(StatusCode::SEE_OTHER)
        .header(header::LOCATION, "/")
        .header(header::SET_COOKIE, cookie_value);
    builder = with_security_headers(builder);
    builder
        .body(Full::new(Bytes::new()))
        .expect("static redirect headers are valid")
}

fn handle_index(req: Request<Incoming>, state: Arc<UiState>) -> Response<Full<Bytes>> {
    if !has_valid_session_cookie(req.headers(), &state.cookie_name, state.session_id.as_str()) {
        return static_response(
            StatusCode::UNAUTHORIZED,
            "text/html; charset=utf-8",
            UNAUTHENTICATED_HTML,
        );
    }
    static_response(StatusCode::OK, "text/html; charset=utf-8", INDEX_HTML)
}

async fn handle_api(
    req: Request<Incoming>,
    method: Method,
    path: &str,
    state: Arc<UiState>,
) -> Response<Full<Bytes>> {
    if !has_valid_session_cookie(req.headers(), &state.cookie_name, state.session_id.as_str()) {
        return json_error(StatusCode::UNAUTHORIZED, "unauthorized");
    }

    if is_mutating_method(&method) {
        if !has_valid_origin(
            req.headers(),
            &state.expected_ip_origin,
            &state.expected_localhost_origin,
        ) {
            return json_error(StatusCode::FORBIDDEN, "forbidden origin");
        }
        if !has_valid_csrf_token(req.headers(), state.csrf_token.as_str()) {
            return json_error(StatusCode::FORBIDDEN, "invalid CSRF token");
        }
    }

    match (method, path) {
        (Method::GET, "/api/state") => handle_api_state(state).await,
        (Method::POST, "/api/doctor") => handle_api_doctor(req, state).await,
        (Method::PUT, "/api/settings") => handle_api_settings_put(req, state).await,
        (Method::POST, "/api/settings/reset") => handle_api_settings_reset(req, state).await,
        (Method::POST, "/api/pair") => handle_api_pair(req, state).await,
        (Method::POST, "/api/unpair") => handle_api_unpair(req, state).await,
        (Method::POST, "/api/service") => handle_api_service(req, state).await,
        (Method::POST, "/api/shutdown") => handle_api_shutdown(req, state).await,
        (
            _,
            "/api/state"
            | "/api/doctor"
            | "/api/settings"
            | "/api/settings/reset"
            | "/api/pair"
            | "/api/unpair"
            | "/api/service"
            | "/api/shutdown",
        ) => json_error(StatusCode::METHOD_NOT_ALLOWED, "method not allowed"),
        _ => json_error(StatusCode::NOT_FOUND, "not found"),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DaemonUiState {
    running: bool,
    snapshot: Option<LinkSnapshot>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ApiStateResponse {
    csrf_token: String,
    version: &'static str,
    public_key_id: Option<String>,
    key_backend: Option<KeyBackendKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    key_store_error: Option<String>,
    pairing: Option<PairingRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pairing_error: Option<String>,
    daemon: DaemonUiState,
    service: ServiceStatus,
    settings: Settings,
    #[serde(skip_serializing_if = "Option::is_none")]
    settings_error: Option<String>,
    settings_path: String,
    data_dir: String,
    default_runner_name: String,
}

async fn handle_api_state(state: Arc<UiState>) -> Response<Full<Bytes>> {
    let key_store = state.key_store.clone();
    let key_info = tokio::task::spawn_blocking(move || match key_store.load() {
        Ok(Some((secret_key, backend))) => {
            let public_id = public_id_from_secret(&secret_key);
            drop(secret_key);
            (Some(public_id), Some(backend), None)
        }
        Ok(None) => (None, None, None),
        Err(err) => (None, None, Some(err.to_string())),
    })
    .await
    .unwrap_or_else(|_| (None, None, Some("could not query key store".to_owned())));

    let service_ctrl = state.service.clone();
    let service_status = tokio::task::spawn_blocking(move || match service_ctrl.status() {
        Ok(status) => status,
        Err(err) => ServiceStatus {
            supported: false,
            installed: false,
            running: false,
            binary_path: None,
            detail: err.to_string(),
            warnings: Vec::new(),
        },
    })
    .await
    .unwrap_or_else(|_| ServiceStatus {
        supported: false,
        installed: false,
        running: false,
        binary_path: None,
        detail: "could not query background service status".to_owned(),
        warnings: Vec::new(),
    });

    let (pairing, pairing_error) = match PairingRecord::load(&state.data_dir) {
        Ok(record) => (record, None),
        Err(err) => (None, Some(err.to_string())),
    };

    let (settings, settings_error) = match Settings::load(&state.data_dir) {
        Ok(settings) => (settings, None),
        Err(err) => (Settings::default(), Some(err.to_string())),
    };

    let daemon_snapshot = ControlClient::query_status(&state.data_dir).await;
    let daemon = DaemonUiState {
        running: daemon_snapshot.is_some(),
        snapshot: daemon_snapshot,
    };

    let response = ApiStateResponse {
        csrf_token: state.csrf_token.as_str().to_owned(),
        version: RUNNER_VERSION,
        public_key_id: key_info.0,
        key_backend: key_info.1,
        key_store_error: key_info.2,
        pairing,
        pairing_error,
        daemon,
        service: service_status,
        settings,
        settings_error,
        settings_path: Settings::path(&state.data_dir).display().to_string(),
        data_dir: state.data_dir.display().to_string(),
        default_runner_name: default_runner_name(),
    };

    json_ok(&response)
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DoctorRequest {
    #[serde(default)]
    build: bool,
}

async fn handle_api_doctor(req: Request<Incoming>, state: Arc<UiState>) -> Response<Full<Bytes>> {
    let body = match read_bounded_body(req).await {
        Ok(body) => body,
        Err((status, msg)) => return json_error(status, msg),
    };

    let parsed: DoctorRequest = if body.is_empty() {
        DoctorRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(val) => val,
            Err(_) => {
                return json_error(StatusCode::BAD_REQUEST, "invalid doctor request payload");
            }
        }
    };

    let _build_guard = if parsed.build {
        match state.doctor_build_lock.try_lock() {
            Ok(guard) => Some(guard),
            Err(_) => {
                return json_error(
                    StatusCode::CONFLICT,
                    "a session image build is already in progress",
                );
            }
        }
    } else {
        None
    };

    let report = doctor::run(parsed.build).await;
    json_ok(&report)
}

async fn handle_api_settings_put(
    req: Request<Incoming>,
    state: Arc<UiState>,
) -> Response<Full<Bytes>> {
    let body = match read_bounded_body(req).await {
        Ok(body) => body,
        Err((status, msg)) => return json_error(status, msg),
    };

    let patch = match parse_settings_patch(&body) {
        Ok(patch) => patch,
        Err((field, problem)) => {
            return settings_validation_error(field, &problem);
        }
    };

    let data_dir = state.data_dir.clone();
    let updated = tokio::task::spawn_blocking(move || Settings::update(&data_dir, patch)).await;
    let next = match updated {
        Ok(Ok(next)) => next,
        Ok(Err(SettingsError::Invalid { field, problem, .. })) => {
            return settings_validation_error(field, &problem);
        }
        Ok(Err(err)) => {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string());
        }
        Err(_) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "settings update task failed",
            );
        }
    };

    let reloaded = ControlClient::notify_reload(&state.data_dir).await;
    json_ok(&serde_json::json!({
        "settings": next,
        "reloaded": reloaded,
    }))
}

async fn handle_api_settings_reset(
    req: Request<Incoming>,
    state: Arc<UiState>,
) -> Response<Full<Bytes>> {
    if let Err((status, msg)) = read_bounded_body(req).await {
        return json_error(status, msg);
    }

    let data_dir = state.data_dir.clone();
    match tokio::task::spawn_blocking(move || Settings::reset(&data_dir)).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string());
        }
        Err(_) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "settings reset task failed",
            );
        }
    }

    let reloaded = ControlClient::notify_reload(&state.data_dir).await;
    json_ok(&serde_json::json!({
        "settings": Settings::default(),
        "reloaded": reloaded,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PairRequest {
    #[serde(deserialize_with = "deserialize_zeroizing_string")]
    ticket: Zeroizing<String>,
    #[serde(default)]
    name: Option<String>,
}

fn deserialize_zeroizing_string<'de, D>(deserializer: D) -> Result<Zeroizing<String>, D::Error>
where
    D: Deserializer<'de>,
{
    String::deserialize(deserializer).map(Zeroizing::new)
}

async fn handle_api_pair(req: Request<Incoming>, state: Arc<UiState>) -> Response<Full<Bytes>> {
    let body = match read_bounded_body(req).await {
        Ok(body) => body,
        Err((status, msg)) => return json_error(status, msg),
    };

    // Never include serde_json's error detail because it may echo fragments of the secret ticket.
    let payload: PairRequest = match serde_json::from_slice(&body) {
        Ok(val) => val,
        Err(_) => {
            return json_error(StatusCode::BAD_REQUEST, "invalid pairing request payload");
        }
    };
    drop(body);

    let _guard = state.pairing_lock.lock().await;
    let result = pair_with_gateway(
        &state.data_dir,
        &state.key_store,
        payload.ticket.as_str(),
        payload.name,
    )
    .await;

    match result {
        Ok(record) => {
            let reloaded = ControlClient::notify_reload(&state.data_dir).await;
            json_ok(&serde_json::json!({
                "pairing": record,
                "reloaded": reloaded,
            }))
        }
        Err(err) => {
            if matches!(err, LinkClientError::UncertainClaim(_)) {
                let _ = ControlClient::notify_reload(&state.data_dir).await;
            }
            let status = match &err {
                LinkClientError::AlreadyPaired => StatusCode::CONFLICT,
                LinkClientError::InvalidTicket(_) => StatusCode::BAD_REQUEST,
                LinkClientError::Timeout { .. } | LinkClientError::UncertainClaim(_) => {
                    StatusCode::GATEWAY_TIMEOUT
                }
                LinkClientError::GatewayError { .. }
                | LinkClientError::UnsupportedProtocol(_)
                | LinkClientError::UnexpectedResponse(_)
                | LinkClientError::Link(_)
                | LinkClientError::Protocol(_) => StatusCode::BAD_GATEWAY,
                LinkClientError::KeyStore(_)
                | LinkClientError::Pairing(_)
                | LinkClientError::MissingRunnerKey
                | LinkClientError::Lock(_) => StatusCode::INTERNAL_SERVER_ERROR,
            };
            // Defensive scrub in case an upstream gateway ever echoed the raw ticket or secret.
            let mut message = err.to_string();
            let raw_ticket = payload.ticket.trim();
            if !raw_ticket.is_empty() && message.contains(raw_ticket) {
                message = "pairing failed".to_owned();
            } else if let Ok(parsed) = crate::ticket::PairingTicket::parse(raw_ticket)
                && !parsed.secret.is_empty()
                && message.contains(parsed.secret.as_str())
            {
                message = "pairing failed".to_owned();
            }
            json_error(status, &message)
        }
    }
}

async fn handle_api_unpair(req: Request<Incoming>, state: Arc<UiState>) -> Response<Full<Bytes>> {
    if let Err((status, msg)) = read_bounded_body(req).await {
        return json_error(status, msg);
    }

    let _guard = state.pairing_lock.lock().await;

    // If a live daemon is running, delegate unpair to it and do NOT also run local unpair_runner.
    match ControlClient::notify_unpair(&state.data_dir).await {
        ControlUnpairOutcome::Handled(outcome) => json_ok(&serde_json::json!({
            "ok": true,
            "daemonHandled": true,
            "notifiedFactory": outcome.notified_factory,
            "wasPaired": outcome.was_paired,
        })),
        ControlUnpairOutcome::DaemonError(err) => {
            json_error(StatusCode::INTERNAL_SERVER_ERROR, &err)
        }
        ControlUnpairOutcome::NotRunning => {
            match unpair_runner(&state.data_dir, &state.key_store).await {
                Ok(outcome) => json_ok(&serde_json::json!({
                    "ok": true,
                    "daemonHandled": false,
                    "notifiedFactory": outcome.notified_factory,
                    "wasPaired": outcome.was_paired,
                })),
                Err(err) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServiceActionRequest {
    action: String,
    #[serde(default)]
    in_place: bool,
}

async fn handle_api_service(req: Request<Incoming>, state: Arc<UiState>) -> Response<Full<Bytes>> {
    let body = match read_bounded_body(req).await {
        Ok(body) => body,
        Err((status, msg)) => return json_error(status, msg),
    };

    let payload: ServiceActionRequest = match serde_json::from_slice(&body) {
        Ok(val) => val,
        Err(_) => {
            return json_error(StatusCode::BAD_REQUEST, "invalid service action payload");
        }
    };

    if !matches!(
        payload.action.as_str(),
        "install" | "uninstall" | "start" | "stop" | "restart"
    ) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "action must be one of install, uninstall, start, stop, or restart",
        );
    }

    let _guard = state.service_lock.lock().await;
    let service = state.service.clone();
    let action = payload.action;
    let in_place = payload.in_place;

    let result = tokio::task::spawn_blocking(move || match action.as_str() {
        "install" => service
            .install(in_place)
            .map(|res| (res.status, res.warnings)),
        "uninstall" => service.uninstall().map(|status| {
            let warnings = status.warnings.clone();
            (status, warnings)
        }),
        "start" => service.start().map(|status| {
            let warnings = status.warnings.clone();
            (status, warnings)
        }),
        "stop" => service.stop().map(|status| {
            let warnings = status.warnings.clone();
            (status, warnings)
        }),
        "restart" => service.restart().map(|status| {
            let warnings = status.warnings.clone();
            (status, warnings)
        }),
        _ => unreachable!("validated service action"),
    })
    .await;

    match result {
        Ok(Ok((status, warnings))) => json_ok(&serde_json::json!({
            "status": status,
            "warnings": warnings,
        })),
        Ok(Err(ServiceError::Unsupported(msg))) => json_error(StatusCode::BAD_REQUEST, &msg),
        Ok(Err(err @ ServiceError::ForegroundDaemonRunning { .. })) => {
            json_error(StatusCode::CONFLICT, &err.to_string())
        }
        Ok(Err(err)) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
        Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "service command task terminated unexpectedly",
        ),
    }
}

async fn handle_api_shutdown(req: Request<Incoming>, state: Arc<UiState>) -> Response<Full<Bytes>> {
    if let Err((status, msg)) = read_bounded_body(req).await {
        return json_error(status, msg);
    }

    let _ = state.shutdown_tx.send(true);
    json_ok(&serde_json::json!({ "ok": true }))
}

fn parse_settings_patch(raw: &[u8]) -> Result<SettingsPatch, (Option<String>, String)> {
    let fields: Map<String, Value> =
        serde_json::from_slice(raw).map_err(|err| (None, err.to_string()))?;
    for (name, value) in &fields {
        let alone = Map::from_iter([(name.clone(), value.clone())]);
        serde_json::from_value::<SettingsPatch>(Value::Object(alone))
            .map_err(|err| (Some(name.clone()), err.to_string()))?;
    }
    serde_json::from_value::<SettingsPatch>(Value::Object(fields))
        .map_err(|err| (None, err.to_string()))
}

fn settings_validation_error(field: Option<String>, problem: &str) -> Response<Full<Bytes>> {
    let message = match field.as_deref() {
        Some(name) => format!("{name}: {problem}"),
        None => problem.to_owned(),
    };
    let body = serde_json::to_vec(&serde_json::json!({
        "error": message,
        "field": field,
        "problem": problem,
    }))
    .unwrap_or_else(|_| br#"{"error":"invalid settings"}"#.to_vec());
    json_response(StatusCode::BAD_REQUEST, Bytes::from(body))
}

async fn read_bounded_body(
    req: Request<Incoming>,
) -> Result<Zeroizing<Vec<u8>>, (StatusCode, &'static str)> {
    let collected = timeout(
        SERVER_BODY_READ_TIMEOUT,
        Limited::new(req.into_body(), MAX_REQUEST_BODY_BYTES).collect(),
    )
    .await
    .map_err(|_| (StatusCode::REQUEST_TIMEOUT, "request body read timed out"))?;

    match collected {
        Ok(bytes) => Ok(Zeroizing::new(bytes.to_bytes().to_vec())),
        Err(err) => {
            if err
                .downcast_ref::<http_body_util::LengthLimitError>()
                .is_some()
            {
                Err((
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "request body exceeds maximum allowed size",
                ))
            } else {
                Err((StatusCode::BAD_REQUEST, "could not read request body"))
            }
        }
    }
}

fn extract_single_token_query(query: Option<&str>) -> Option<&str> {
    let query = query?;
    let mut found: Option<&str> = None;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=')?;
        if key != "token" || value.is_empty() || found.is_some() {
            return None;
        }
        found = Some(value);
    }
    found
}

fn is_mutating_method(method: &Method) -> bool {
    matches!(
        *method,
        Method::POST | Method::PUT | Method::DELETE | Method::PATCH
    )
}

fn has_valid_loopback_host(
    headers: &HeaderMap,
    expected_ip_host: &str,
    expected_localhost_host: &str,
) -> bool {
    let mut hosts = headers.get_all(header::HOST).iter();
    let Some(first) = hosts.next() else {
        return false;
    };
    if hosts.next().is_some() {
        return false;
    }
    let Ok(host) = first.to_str() else {
        return false;
    };
    host == expected_ip_host || host.eq_ignore_ascii_case(expected_localhost_host)
}

fn has_valid_origin(
    headers: &HeaderMap,
    expected_ip_origin: &str,
    expected_localhost_origin: &str,
) -> bool {
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let Some(first) = origins.next() else {
        return false;
    };
    if origins.next().is_some() {
        return false;
    }
    let Ok(origin) = first.to_str() else {
        return false;
    };
    origin == expected_ip_origin || origin.eq_ignore_ascii_case(expected_localhost_origin)
}

fn has_valid_csrf_token(headers: &HeaderMap, expected_csrf: &str) -> bool {
    let mut values = headers.get_all("x-csrf-token").iter();
    let Some(first) = values.next() else {
        return false;
    };
    if values.next().is_some() {
        return false;
    }
    let Ok(provided) = first.to_str() else {
        return false;
    };
    bool::from(provided.as_bytes().ct_eq(expected_csrf.as_bytes()))
}

fn has_valid_session_cookie(
    headers: &HeaderMap,
    cookie_name: &str,
    expected_session_id: &str,
) -> bool {
    let mut found: Option<&str> = None;
    for raw in headers.get_all(header::COOKIE) {
        let Ok(text) = raw.to_str() else {
            return false;
        };
        for pair in text.split(';') {
            let trimmed = pair.trim();
            if let Some((name, value)) = trimmed.split_once('=')
                && name.trim() == cookie_name
            {
                if found.is_some() {
                    return false;
                }
                found = Some(value.trim());
            }
        }
    }
    let Some(provided) = found else {
        return false;
    };
    bool::from(provided.as_bytes().ct_eq(expected_session_id.as_bytes()))
}

fn generate_random_hex() -> Result<Zeroizing<String>, UiError> {
    let mut raw = Zeroizing::new([0u8; TOKEN_BYTES]);
    getrandom::fill(raw.as_mut()).map_err(|err| UiError::Random(err.to_string()))?;
    Ok(Zeroizing::new(hex::encode(raw.as_ref())))
}

fn with_security_headers(builder: http::response::Builder) -> http::response::Builder {
    builder
        .header(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(CSP_HEADER),
        )
        .header(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        )
        .header(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        )
        .header(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))
}

fn static_response(
    status: StatusCode,
    content_type: &'static str,
    body: &'static str,
) -> Response<Full<Bytes>> {
    with_security_headers(
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, content_type),
    )
    .body(Full::new(Bytes::from_static(body.as_bytes())))
    .expect("static response headers are valid")
}

fn json_ok<T: Serialize>(value: &T) -> Response<Full<Bytes>> {
    match serde_json::to_vec(value) {
        Ok(body) => json_response(StatusCode::OK, Bytes::from(body)),
        Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "could not serialize JSON response",
        ),
    }
}

fn json_error(status: StatusCode, message: &str) -> Response<Full<Bytes>> {
    let body = serde_json::to_vec(&serde_json::json!({ "error": message }))
        .unwrap_or_else(|_| br#"{"error":"internal error"}"#.to_vec());
    json_response(status, Bytes::from(body))
}

fn json_response(status: StatusCode, body: Bytes) -> Response<Full<Bytes>> {
    with_security_headers(
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "application/json"),
    )
    .body(Full::new(body))
    .expect("static response headers are valid")
}

#[cfg(test)]
mod tests;
