//! Authenticated loopback control channel between `factory-runner run`, CLI subcommands, and the
//! embedded local web UI.
//!
//! Security boundaries:
//! - Binds strictly on `127.0.0.1:0` (ephemeral loopback port).
//! - Rejects any request without an exact loopback `Host` header (`127.0.0.1:<port>` or
//!   `localhost:<port>`) with `403 Forbidden` (DNS rebinding guard).
//! - Requires `Authorization: Bearer <token>` compared in constant time with
//!   [`subtle::ConstantTimeEq`], returning `401 Unauthorized` otherwise.
//! - Stores `<data>/control.json` via [`crate::atomic::write_private_atomic`] (mode `0600` on
//!   Unix) and redacts `token` in [`fmt::Debug`].

use std::{
    convert::Infallible,
    fmt, fs,
    io::{self, Read},
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bytes::Bytes;
use http::{HeaderMap, Method, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, Empty, Full, Limited};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use thiserror::Error;
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{Mutex, RwLock, watch},
    task::{JoinHandle, JoinSet},
    time::timeout,
};
use zeroize::Zeroizing;

use crate::{
    atomic,
    keystore::KeyStore,
    link_client::{LinkSnapshot, UnpairOutcome, unpair_runner_cancellable},
};

/// Filename for the private loopback control descriptor inside `<data>`.
pub const CONTROL_FILE: &str = "control.json";

const TOKEN_BYTES: usize = 32;
const CLIENT_CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
const CLIENT_REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const CLIENT_UNPAIR_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const SERVER_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(5);
const SERVER_DRAIN_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_CONTROL_FILE_BYTES: usize = 16 * 1024;
const MAX_RESPONSE_BODY_BYTES: usize = 64 * 1024;

/// Errors returned while starting the control server or reading/writing `control.json`.
#[derive(Debug, Error)]
pub enum ControlError {
    #[error("could not generate control bearer token: {0}")]
    Random(String),
    #[error("could not bind loopback control server: {0}")]
    Bind(#[source] io::Error),
    #[error("could not read {}: {source}", .path.display())]
    ReadFile { path: PathBuf, source: io::Error },
    #[error("could not write {}: {source}", .path.display())]
    WriteFile { path: PathBuf, source: io::Error },
    #[error("could not remove {}: {source}", .path.display())]
    RemoveFile { path: PathBuf, source: io::Error },
    #[error("{} is invalid: {reason}", .path.display())]
    InvalidFile { path: PathBuf, reason: String },
}

/// Persisted loopback control endpoint descriptor stored in `<data>/control.json`.
///
/// [`fmt::Debug`] redacts `token` so bearer credentials never appear in logs or errors.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlFile {
    pub pid: u32,
    pub addr: String,
    pub token: String,
}

impl fmt::Debug for ControlFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ControlFile")
            .field("pid", &self.pid)
            .field("addr", &self.addr)
            .field("token", &"[REDACTED]")
            .finish()
    }
}

impl ControlFile {
    /// Returns the path of `control.json` inside `data_dir`.
    pub fn path(data_dir: &Path) -> PathBuf {
        data_dir.join(CONTROL_FILE)
    }

    /// Loads `<data>/control.json`, returning `Ok(None)` when absent.
    pub fn load(data_dir: &Path) -> Result<Option<ControlFile>, ControlError> {
        let path = Self::path(data_dir);
        let Some(file) = open_control_file(&path).map_err(|source| ControlError::ReadFile {
            path: path.clone(),
            source,
        })?
        else {
            return Ok(None);
        };

        let metadata = file.metadata().map_err(|source| ControlError::ReadFile {
            path: path.clone(),
            source,
        })?;
        if !metadata.is_file() {
            return Err(ControlError::InvalidFile {
                path,
                reason: "control.json is not a regular file".to_owned(),
            });
        }

        let mut raw = Zeroizing::new(Vec::new());
        file.take((MAX_CONTROL_FILE_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .map_err(|source| ControlError::ReadFile {
                path: path.clone(),
                source,
            })?;
        if raw.len() > MAX_CONTROL_FILE_BYTES {
            return Err(ControlError::InvalidFile {
                path,
                reason: format!("control.json exceeds {MAX_CONTROL_FILE_BYTES} bytes"),
            });
        }

        serde_json::from_slice(&raw)
            .map(Some)
            .map_err(|err| ControlError::InvalidFile {
                path,
                reason: err.to_string(),
            })
    }

    /// Atomically writes `<data>/control.json` with private (`0600` on Unix) permissions.
    pub fn save(&self, data_dir: &Path) -> Result<(), ControlError> {
        let path = Self::path(data_dir);
        let mut bytes = Zeroizing::new(serde_json::to_vec_pretty(self).map_err(|err| {
            ControlError::InvalidFile {
                path: path.clone(),
                reason: err.to_string(),
            }
        })?);
        bytes.push(b'\n');
        atomic::write_private_atomic(&path, &bytes)
            .map_err(|source| ControlError::WriteFile { path, source })
    }

    /// Removes `<data>/control.json`. Succeeds idempotently when the file is already absent.
    pub fn remove(data_dir: &Path) -> Result<(), ControlError> {
        let path = Self::path(data_dir);
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(source) => Err(ControlError::RemoveFile { path, source }),
        }
    }
}

/// Result of requesting an unpair from a running local daemon via [`ControlClient::notify_unpair`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlUnpairOutcome {
    /// The running daemon executed unpair and returned its outcome.
    Handled(UnpairOutcome),
    /// The running daemon authenticated the request but failed while unpairing.
    DaemonError(String),
    /// No live daemon was reachable (or `control.json` was missing, stale, or unauthenticated).
    NotRunning,
}

#[derive(Deserialize)]
struct ControlErrorBody {
    error: Option<String>,
}

/// Short-timeout client for querying and signaling a local `factory-runner run` daemon.
pub struct ControlClient;

impl ControlClient {
    /// Reads the live [`LinkSnapshot`] from a running daemon, or returns `None` when no daemon is
    /// running or `control.json` is missing, invalid, or stale.
    pub async fn query_status(data_dir: &Path) -> Option<LinkSnapshot> {
        let SendOutcome::Response(status, body) = send_request(
            data_dir,
            Method::GET,
            "/control/status",
            CLIENT_REQUEST_TIMEOUT,
        )
        .await
        else {
            return None;
        };
        if status != StatusCode::OK {
            return None;
        }
        serde_json::from_slice(&body).ok()
    }

    /// Signals a running daemon to reload `settings.json` and `pairing.json`.
    ///
    /// Returns `true` only when a live daemon authenticated and accepted the request.
    pub async fn notify_reload(data_dir: &Path) -> bool {
        matches!(
            send_request(
                data_dir,
                Method::POST,
                "/control/reload",
                CLIENT_REQUEST_TIMEOUT,
            )
            .await,
            SendOutcome::Response(status, _) if status.is_success()
        )
    }

    /// Signals a running daemon to execute a clean unpair and reload back to idle `unpaired`.
    ///
    /// Uses a longer request timeout than status/reload so the daemon's best-effort gateway unpair
    /// notification (`UNPAIR_TIMEOUT` + `ENDPOINT_CLOSE_TIMEOUT`) can finish when the gateway is
    /// offline, while keeping the 1 s connect timeout so stale `control.json` files fail fast.
    ///
    /// Returns [`ControlUnpairOutcome::Handled`] with the daemon's [`UnpairOutcome`] on success,
    /// [`ControlUnpairOutcome::DaemonError`] when an authenticated daemon fails the unpair or a
    /// delivered request times out/disconnects before replying (so callers never race a live
    /// daemon with a local fallback), and [`ControlUnpairOutcome::NotRunning`] only when no
    /// matching daemon could be reached.
    pub async fn notify_unpair(data_dir: &Path) -> ControlUnpairOutcome {
        Self::notify_unpair_with_timeout(data_dir, CLIENT_UNPAIR_REQUEST_TIMEOUT).await
    }

    pub(crate) async fn notify_unpair_with_timeout(
        data_dir: &Path,
        request_timeout: Duration,
    ) -> ControlUnpairOutcome {
        let (status, body) =
            match send_request(data_dir, Method::POST, "/control/unpair", request_timeout).await {
                SendOutcome::Response(status, body) => (status, body),
                SendOutcome::NotReachable => return ControlUnpairOutcome::NotRunning,
                SendOutcome::InFlightUncertain(msg) => {
                    return ControlUnpairOutcome::DaemonError(msg.to_owned());
                }
            };

        if status.is_success() {
            return match serde_json::from_slice::<UnpairOutcome>(&body) {
                Ok(outcome) => ControlUnpairOutcome::Handled(outcome),
                Err(_) => ControlUnpairOutcome::DaemonError(
                    "daemon returned an invalid unpair response".to_owned(),
                ),
            };
        }

        if status.is_server_error() {
            let message = serde_json::from_slice::<ControlErrorBody>(&body)
                .ok()
                .and_then(|payload| payload.error)
                .filter(|msg| !msg.trim().is_empty())
                .unwrap_or_else(|| format!("daemon unpair failed with HTTP {}", status.as_u16()));
            return ControlUnpairOutcome::DaemonError(message);
        }

        ControlUnpairOutcome::NotRunning
    }
}

enum SendOutcome {
    Response(StatusCode, Bytes),
    NotReachable,
    InFlightUncertain(&'static str),
}

async fn send_request(
    data_dir: &Path,
    method: Method,
    path: &'static str,
    request_timeout: Duration,
) -> SendOutcome {
    let Ok(Some(control)) = ControlFile::load(data_dir) else {
        return SendOutcome::NotReachable;
    };
    let Ok(addr) = control.addr.parse::<SocketAddr>() else {
        return SendOutcome::NotReachable;
    };
    if !addr.ip().is_loopback() || addr.port() == 0 || control.token.is_empty() {
        return SendOutcome::NotReachable;
    }

    let token = Zeroizing::new(control.token);
    let host = addr.to_string();

    let Ok(Ok(stream)) = timeout(CLIENT_CONNECT_TIMEOUT, TcpStream::connect(addr)).await else {
        return SendOutcome::NotReachable;
    };
    let Ok(Ok((mut sender, conn))) = timeout(
        CLIENT_CONNECT_TIMEOUT,
        hyper::client::conn::http1::handshake(TokioIo::new(stream)),
    )
    .await
    else {
        return SendOutcome::NotReachable;
    };
    let _conn_guard = AbortOnDrop(tokio::spawn(async move {
        let _ = conn.await;
    }));

    let auth = Zeroizing::new(format!("Bearer {}", token.as_str()));
    let Ok(req) = Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, &host)
        .header(header::AUTHORIZATION, auth.as_str())
        .header(header::CONNECTION, "close")
        .body(Empty::<Bytes>::new())
    else {
        return SendOutcome::NotReachable;
    };

    // From this point on, the request may have been delivered to the live daemon.
    let response_result = timeout(request_timeout, async move {
        let resp = sender.send_request(req).await.map_err(|_| {
            "running daemon closed the connection before completing the request; check status before retrying"
        })?;
        let status = resp.status();
        let body = Limited::new(resp.into_body(), MAX_RESPONSE_BODY_BYTES)
            .collect()
            .await
            .map_err(|_| {
                "running daemon response was interrupted before completing; check status before retrying"
            })?
            .to_bytes();
        Ok::<(StatusCode, Bytes), &'static str>((status, body))
    })
    .await;

    match response_result {
        Ok(Ok((status, body))) => SendOutcome::Response(status, body),
        Ok(Err(msg)) => SendOutcome::InFlightUncertain(msg),
        Err(_) => SendOutcome::InFlightUncertain(
            "timed out waiting for running daemon to finish; check status before retrying",
        ),
    }
}

struct ControlState {
    data_dir: PathBuf,
    key_store: KeyStore,
    status: Arc<RwLock<LinkSnapshot>>,
    reload_tx: watch::Sender<u64>,
    shutdown_tx: watch::Sender<bool>,
    unpair_lock: Arc<Mutex<()>>,
    token: Zeroizing<String>,
    expected_ip_host: String,
    expected_localhost_host: String,
}

/// Loopback HTTP/1.1 control server hosted by `factory-runner run`.
pub struct ControlServer {
    addr: SocketAddr,
    token: Zeroizing<String>,
    shutdown_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl fmt::Debug for ControlServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ControlServer")
            .field("addr", &self.addr)
            .field("token", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

impl ControlServer {
    /// Binds on `127.0.0.1:0` with a fresh 256-bit random bearer token and starts serving
    /// `GET /control/status`, `POST /control/reload`, and `POST /control/unpair`.
    pub async fn start(
        data_dir: PathBuf,
        key_store: KeyStore,
        status: Arc<RwLock<LinkSnapshot>>,
        reload_tx: watch::Sender<u64>,
    ) -> Result<Self, ControlError> {
        let token = generate_bearer_token()?;
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .map_err(ControlError::Bind)?;
        let addr = listener.local_addr().map_err(ControlError::Bind)?;

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        let state = Arc::new(ControlState {
            data_dir,
            key_store,
            status,
            reload_tx,
            shutdown_tx: shutdown_tx.clone(),
            unpair_lock: Arc::new(Mutex::new(())),
            token: token.clone(),
            expected_ip_host: format!("127.0.0.1:{}", addr.port()),
            expected_localhost_host: format!("localhost:{}", addr.port()),
        });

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

            // Stop accepting new connections and drain in-flight HTTP handlers.
            drop(listener);
            let _ = timeout(SERVER_DRAIN_TIMEOUT, async {
                while connections.join_next().await.is_some() {}
            })
            .await;
            connections.abort_all();
            while connections.join_next().await.is_some() {}

            // Wait unconditionally for any active unpair mutation to finish (queued unpairs waiting
            // for `pairing.lock` cancel immediately on `shutdown_tx`; active ones finish within
            // `UNPAIR_TIMEOUT + ENDPOINT_CLOSE_TIMEOUT`) so `runner.lock` is never released while
            // a background credential mutation is still running.
            let _ = state.unpair_lock.lock().await;
        });

        Ok(Self {
            addr,
            token,
            shutdown_tx,
            task: Some(task),
        })
    }

    /// Loopback socket address this server is listening on.
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Builds the [`ControlFile`] descriptor matching this running server instance.
    pub fn control_file(&self) -> ControlFile {
        ControlFile {
            pid: std::process::id(),
            addr: self.addr.to_string(),
            token: self.token.as_str().to_owned(),
        }
    }

    /// Gracefully stops accepting connections and drains or cancels any in-flight unpair before
    /// returning so the caller can safely release `runner.lock`.
    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for ControlServer {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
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

async fn handle_request(req: Request<Incoming>, state: Arc<ControlState>) -> Response<Full<Bytes>> {
    if req.uri().authority().is_some()
        || !has_valid_loopback_host(
            req.headers(),
            &state.expected_ip_host,
            &state.expected_localhost_host,
        )
    {
        return json_error(StatusCode::FORBIDDEN, "forbidden host");
    }

    if !has_valid_bearer_token(req.headers(), state.token.as_str()) {
        return json_error(StatusCode::UNAUTHORIZED, "unauthorized");
    }

    match (req.method(), req.uri().path()) {
        (&Method::GET, "/control/status") => {
            let snapshot = state.status.read().await.clone();
            match serde_json::to_vec(&snapshot) {
                Ok(body) => json_response(StatusCode::OK, Bytes::from(body)),
                Err(_) => json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "could not serialize status snapshot",
                ),
            }
        }
        (&Method::POST, "/control/reload") => {
            trigger_reload(&state.reload_tx);
            json_response(StatusCode::OK, Bytes::from_static(br#"{"ok":true}"#))
        }
        (&Method::POST, "/control/unpair") => handle_unpair(state).await,
        (_, "/control/status" | "/control/reload" | "/control/unpair") => {
            json_error(StatusCode::METHOD_NOT_ALLOWED, "method not allowed")
        }
        _ => json_error(StatusCode::NOT_FOUND, "not found"),
    }
}

async fn handle_unpair(state: Arc<ControlState>) -> Response<Full<Bytes>> {
    let mut shutdown_rx = state.shutdown_tx.subscribe();
    if *shutdown_rx.borrow() {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "daemon is shutting down");
    }

    // Acquire the unpair lock (cancellable if shutdown begins while queued behind another unpair)
    // before spawning so `ControlServer::shutdown()` reliably tracks every active mutation.
    let guard = tokio::select! {
        biased;
        _ = wait_for_shutdown(&mut shutdown_rx) => {
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "daemon is shutting down");
        }
        guard = state.unpair_lock.clone().lock_owned() => guard,
    };
    if *shutdown_rx.borrow() {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "daemon is shutting down");
    }

    let unpair_task = tokio::spawn(async move {
        let _guard = guard;
        let result =
            unpair_runner_cancellable(&state.data_dir, &state.key_store, &mut shutdown_rx).await;
        if matches!(result, Ok(Some(_))) {
            trigger_reload(&state.reload_tx);
        }
        result
    });

    match unpair_task.await {
        Ok(Ok(Some(outcome))) => match serde_json::to_vec(&outcome) {
            Ok(body) => json_response(StatusCode::OK, Bytes::from(body)),
            Err(_) => json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "could not serialize unpair outcome",
            ),
        },
        Ok(Ok(None)) => json_error(StatusCode::SERVICE_UNAVAILABLE, "daemon is shutting down"),
        Ok(Err(err)) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string()),
        Err(_) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "unpair task terminated unexpectedly",
        ),
    }
}

fn trigger_reload(reload_tx: &watch::Sender<u64>) {
    reload_tx.send_modify(|generation| *generation = generation.wrapping_add(1));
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

fn has_valid_bearer_token(headers: &HeaderMap, expected_token: &str) -> bool {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let Some(first) = values.next() else {
        return false;
    };
    if values.next().is_some() {
        return false;
    }
    let Ok(raw) = first.to_str() else {
        return false;
    };
    let Some(provided) = raw.strip_prefix("Bearer ") else {
        return false;
    };
    bool::from(provided.as_bytes().ct_eq(expected_token.as_bytes()))
}

fn generate_bearer_token() -> Result<Zeroizing<String>, ControlError> {
    let mut raw = Zeroizing::new([0u8; TOKEN_BYTES]);
    getrandom::fill(raw.as_mut()).map_err(|err| ControlError::Random(err.to_string()))?;
    Ok(Zeroizing::new(hex::encode(raw.as_ref())))
}

fn json_error(status: StatusCode, message: &str) -> Response<Full<Bytes>> {
    let body = serde_json::to_vec(&serde_json::json!({ "error": message }))
        .unwrap_or_else(|_| br#"{"error":"internal error"}"#.to_vec());
    json_response(status, Bytes::from(body))
}

fn json_response(status: StatusCode, body: Bytes) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Full::new(body))
        .expect("static response headers are valid")
}

struct AbortOnDrop(JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[cfg(unix)]
fn open_control_file(path: &Path) -> io::Result<Option<fs::File>> {
    use rustix::fs::{Mode, OFlags, open};

    match open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(fd) => Ok(Some(fs::File::from(fd))),
        Err(errno) => {
            let err = io::Error::from(errno);
            if err.kind() == io::ErrorKind::NotFound {
                Ok(None)
            } else {
                Err(err)
            }
        }
    }
}

#[cfg(not(unix))]
fn open_control_file(path: &Path) -> io::Result<Option<fs::File>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "control.json must not be a symlink",
            ));
        }
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    }

    match fs::File::open(path) {
        Ok(file) => Ok(Some(file)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests;
