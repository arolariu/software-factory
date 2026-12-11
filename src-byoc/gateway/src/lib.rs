//! Child-process iroh QUIC gateway spawned by the Fastify server over private stdin/stdout NDJSON
//! pipes.

use std::{
    collections::{HashMap, HashSet},
    fmt,
    net::SocketAddr,
    process::ExitCode,
    sync::{Arc, Mutex},
    time::Duration,
};

use factory_link::{
    AcceptDecision, LinkAddr, LinkConnection, LinkEndpoint, LinkError, PathKind, RelayChoice,
    SendStream,
};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{mpsc, oneshot, watch},
};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

/// Hard cap on incoming QUIC stream lines (1 MiB).
pub const MAX_LINE_BYTES: usize = 1 << 20;

/// Hard cap on serialized NDJSON gateway stdout events: worst-case JSON-escaped 1 MiB link frame
/// plus `frame` event envelope overhead.
pub const MAX_STDOUT_EVENT_BYTES: usize = 6 * MAX_LINE_BYTES + 4096;

/// Bounded capacity for the internal event channel feeding gateway stdout.
pub const EVENT_QUEUE_CAPACITY: usize = 64;

/// Maximum concurrent unauthenticated pairing connections admitted at once.
pub const MAX_UNAUTHENTICATED_CONNS: usize = 8;

/// Idle deadline applied to unauthenticated pairing connections.
pub const PAIRING_IDLE_TIMEOUT: Duration = Duration::from_secs(15);

const READ_CHUNK_BYTES: usize = 8192;
const CONN_CLOSED_SEND_TIMEOUT: Duration = Duration::from_millis(250);
const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum RelaySetting {
    None,
    N0,
    Url { url: String },
}

impl From<RelaySetting> for RelayChoice {
    fn from(setting: RelaySetting) -> Self {
        match setting {
            RelaySetting::None => RelayChoice::None,
            RelaySetting::N0 => RelayChoice::N0,
            RelaySetting::Url { url } => RelayChoice::Url(url),
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum GatewayCommand {
    Init {
        secret_hex: String,
        #[serde(default)]
        bind_addr: Option<SocketAddr>,
        direct_paths: bool,
        relay: RelaySetting,
        #[serde(default)]
        allowed_keys: Vec<String>,
        #[serde(default)]
        revoked_keys: Vec<String>,
        #[serde(default)]
        allow_pairing: bool,
    },
    Policy {
        allowed_keys: Vec<String>,
        revoked_keys: Vec<String>,
        allow_pairing: bool,
    },
    Send {
        conn_id: String,
        line: String,
    },
    Close {
        conn_id: String,
        #[serde(default)]
        refused: bool,
    },
    Shutdown,
}

impl fmt::Debug for GatewayCommand {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Init {
                secret_hex: _,
                bind_addr,
                direct_paths,
                relay,
                allowed_keys,
                revoked_keys,
                allow_pairing,
            } => f
                .debug_struct("Init")
                .field("secret_hex", &"[REDACTED]")
                .field("bind_addr", bind_addr)
                .field("direct_paths", direct_paths)
                .field("relay", relay)
                .field("allowed_keys", allowed_keys)
                .field("revoked_keys", revoked_keys)
                .field("allow_pairing", allow_pairing)
                .finish(),
            Self::Policy {
                allowed_keys,
                revoked_keys,
                allow_pairing,
            } => f
                .debug_struct("Policy")
                .field("allowed_keys", allowed_keys)
                .field("revoked_keys", revoked_keys)
                .field("allow_pairing", allow_pairing)
                .finish(),
            Self::Send { conn_id, line } => f
                .debug_struct("Send")
                .field("conn_id", conn_id)
                .field("line_bytes", &line.len())
                .finish(),
            Self::Close { conn_id, refused } => f
                .debug_struct("Close")
                .field("conn_id", conn_id)
                .field("refused", refused)
                .finish(),
            Self::Shutdown => f.write_str("Shutdown"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum GatewayEvent {
    Ready {
        addr: LinkAddr,
        bound_port: u16,
    },
    Fatal {
        code: String,
        message: String,
    },
    ConnOpened {
        conn_id: String,
        remote_key: String,
        path: Option<String>,
        authenticated: bool,
    },
    Frame {
        conn_id: String,
        line: String,
    },
    ConnClosed {
        conn_id: String,
        reason: String,
    },
    Error {
        message: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Admit {
    Authenticated,
    Pairing,
    Busy,
    Reject,
}

#[derive(Debug)]
pub struct PolicyState {
    allowed_keys: HashSet<String>,
    revoked_keys: HashSet<String>,
    allow_pairing: bool,
    unauth_active: usize,
}

impl PolicyState {
    pub fn new(
        allowed_keys: impl IntoIterator<Item = String>,
        revoked_keys: impl IntoIterator<Item = String>,
        allow_pairing: bool,
    ) -> Self {
        Self {
            allowed_keys: allowed_keys.into_iter().collect(),
            revoked_keys: revoked_keys.into_iter().collect(),
            allow_pairing,
            unauth_active: 0,
        }
    }

    pub fn update(
        &mut self,
        allowed_keys: impl IntoIterator<Item = String>,
        revoked_keys: impl IntoIterator<Item = String>,
        allow_pairing: bool,
    ) {
        self.allowed_keys = allowed_keys.into_iter().collect();
        self.revoked_keys = revoked_keys.into_iter().collect();
        self.allow_pairing = allow_pairing;
    }

    pub fn admit(&mut self, key: &str) -> Admit {
        if self.revoked_keys.contains(key) {
            return Admit::Reject;
        }
        if self.allowed_keys.contains(key) {
            return Admit::Authenticated;
        }
        if self.allow_pairing {
            if self.unauth_active < MAX_UNAUTHENTICATED_CONNS {
                self.unauth_active += 1;
                return Admit::Pairing;
            }
            return Admit::Busy;
        }
        Admit::Reject
    }

    pub fn release_unauth(&mut self) {
        self.unauth_active = self.unauth_active.saturating_sub(1);
    }

    pub fn unauth_active(&self) -> usize {
        self.unauth_active
    }
}

struct PairingSlotGuard {
    policy: Arc<Mutex<PolicyState>>,
}

impl Drop for PairingSlotGuard {
    fn drop(&mut self) {
        let mut state = self.policy.lock().unwrap_or_else(|e| e.into_inner());
        state.release_unauth();
    }
}

fn admit_with_guard(
    policy: &Arc<Mutex<PolicyState>>,
    key: &str,
) -> (Admit, Option<PairingSlotGuard>) {
    let admit = {
        let mut state = policy.lock().unwrap_or_else(|e| e.into_inner());
        state.admit(key)
    };
    match admit {
        Admit::Pairing => (
            Admit::Pairing,
            Some(PairingSlotGuard {
                policy: Arc::clone(policy),
            }),
        ),
        other => (other, None),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReadLineError {
    TooLarge,
    InvalidUtf8,
    Io(String),
}

pub struct BoundedLineReader<R> {
    reader: R,
    max_bytes: usize,
    pending: Vec<u8>,
}

impl<R: AsyncRead + Unpin> BoundedLineReader<R> {
    pub fn new(reader: R, max_bytes: usize) -> Self {
        Self {
            reader,
            max_bytes,
            pending: Vec::new(),
        }
    }

    pub async fn next_line(&mut self) -> Result<Option<String>, ReadLineError> {
        loop {
            if let Some(nl_idx) = self.pending.iter().position(|&b| b == b'\n') {
                if nl_idx > self.max_bytes {
                    return Err(ReadLineError::TooLarge);
                }
                let mut line: Vec<u8> = self.pending.drain(..=nl_idx).collect();
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                let text = String::from_utf8(line).map_err(|_| ReadLineError::InvalidUtf8)?;
                return Ok(Some(text));
            }

            if self.pending.len() > self.max_bytes {
                return Err(ReadLineError::TooLarge);
            }

            let mut chunk = [0u8; READ_CHUNK_BYTES];
            let n = self
                .reader
                .read(&mut chunk)
                .await
                .map_err(|err| ReadLineError::Io(err.to_string()))?;

            if n == 0 {
                if self.pending.is_empty() {
                    return Ok(None);
                }
                let mut line = std::mem::take(&mut self.pending);
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                let text = String::from_utf8(line).map_err(|_| ReadLineError::InvalidUtf8)?;
                return Ok(Some(text));
            }

            let slice = &chunk[..n];
            if let Some(rel_nl) = slice.iter().position(|&b| b == b'\n') {
                if self.pending.len() + rel_nl > self.max_bytes {
                    return Err(ReadLineError::TooLarge);
                }
                self.pending.extend_from_slice(slice);
            } else {
                if self.pending.len() + n > self.max_bytes {
                    return Err(ReadLineError::TooLarge);
                }
                self.pending.extend_from_slice(slice);
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CloseSignal {
    refused: bool,
    reason: &'static str,
}

#[derive(Clone)]
struct ConnectionHandle {
    send_tx: mpsc::UnboundedSender<String>,
    close_tx: watch::Sender<Option<CloseSignal>>,
}

impl ConnectionHandle {
    fn close(&self, refused: bool, reason: &'static str) {
        self.close_tx
            .send_replace(Some(CloseSignal { refused, reason }));
    }
}

type ConnectionMap = Arc<Mutex<HashMap<String, ConnectionHandle>>>;

#[derive(Debug, PartialEq, Eq)]
enum WriteEventError {
    Oversized,
    Io,
}

fn decode_secret_hex(mut secret_hex: String) -> Result<Zeroizing<[u8; 32]>, String> {
    let decoded_result = hex::decode(secret_hex.trim());
    secret_hex.zeroize();
    let decoded =
        Zeroizing::new(decoded_result.map_err(|_| "secretHex must be valid hex".to_owned())?);
    if decoded.len() != 32 {
        return Err(format!(
            "secretHex must decode to 32 bytes, got {}",
            decoded.len()
        ));
    }
    let mut key = Zeroizing::new([0u8; 32]);
    key.copy_from_slice(&decoded);
    Ok(key)
}

fn path_label(path: Option<PathKind>) -> Option<String> {
    match path {
        Some(PathKind::Direct) => Some("direct".to_owned()),
        Some(PathKind::Relay) => Some("relay".to_owned()),
        None => None,
    }
}

async fn write_event<W: AsyncWrite + Unpin>(
    writer: &mut W,
    event: &GatewayEvent,
) -> Result<(), WriteEventError> {
    let mut line = serde_json::to_string(event).map_err(|_| WriteEventError::Io)?;
    if line.len() > MAX_STDOUT_EVENT_BYTES {
        return Err(WriteEventError::Oversized);
    }
    line.push('\n');
    writer
        .write_all(line.as_bytes())
        .await
        .map_err(|_| WriteEventError::Io)?;
    writer.flush().await.map_err(|_| WriteEventError::Io)
}

async fn write_fatal_event<W: AsyncWrite + Unpin>(writer: &mut W, code: &str, message: String) {
    let event = GatewayEvent::Fatal {
        code: code.to_owned(),
        message,
    };
    let _ = tokio::time::timeout(SHUTDOWN_DRAIN_TIMEOUT, write_event(writer, &event)).await;
}

async fn wait_shutdown(shutdown_rx: &mut watch::Receiver<bool>) {
    if *shutdown_rx.borrow() {
        return;
    }
    let _ = shutdown_rx.wait_for(|&shutting_down| shutting_down).await;
}

async fn wait_close(close_rx: &mut watch::Receiver<Option<CloseSignal>>) -> CloseSignal {
    if let Some(signal) = *close_rx.borrow() {
        return signal;
    }
    match close_rx.wait_for(|signal| signal.is_some()).await {
        Ok(guard) => guard.expect("wait_for guarantees Some"),
        Err(_) => CloseSignal {
            refused: false,
            reason: "closed",
        },
    }
}

async fn wait_deadline(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending::<()>().await,
    }
}

fn apply_close(conn: &LinkConnection, signal: CloseSignal) -> String {
    if signal.refused {
        conn.close_refused();
    } else {
        conn.close_graceful();
    }
    signal.reason.to_owned()
}

fn dispatch_command(
    mut raw_line: Vec<u8>,
    policy: &Arc<Mutex<PolicyState>>,
    connections: &ConnectionMap,
    events: &mpsc::Sender<GatewayEvent>,
) -> bool {
    let trimmed = trim_ascii_whitespace(&raw_line);
    if trimmed.is_empty() {
        raw_line.zeroize();
        return false;
    }

    let parsed = serde_json::from_slice::<GatewayCommand>(trimmed);
    raw_line.zeroize();

    match parsed {
        Ok(GatewayCommand::Init { mut secret_hex, .. }) => {
            secret_hex.zeroize();
            let _ = events.try_send(GatewayEvent::Error {
                message: "gateway already initialized".to_owned(),
            });
            false
        }
        Ok(GatewayCommand::Policy {
            allowed_keys,
            revoked_keys,
            allow_pairing,
        }) => {
            policy.lock().unwrap_or_else(|e| e.into_inner()).update(
                allowed_keys,
                revoked_keys,
                allow_pairing,
            );
            false
        }
        Ok(GatewayCommand::Send { conn_id, line }) => {
            let handle = connections
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&conn_id)
                .cloned();
            match handle {
                Some(handle) if handle.send_tx.send(line).is_ok() => {}
                _ => {
                    let _ = events.try_send(GatewayEvent::Error {
                        message: format!("unknown connection: {conn_id}"),
                    });
                }
            }
            false
        }
        Ok(GatewayCommand::Close { conn_id, refused }) => {
            let handle = connections
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&conn_id)
                .cloned();
            if let Some(handle) = handle {
                let reason = if refused { "refused" } else { "closed" };
                handle.close(refused, reason);
            }
            false
        }
        Ok(GatewayCommand::Shutdown) => true,
        Err(err) => {
            let _ = events.try_send(GatewayEvent::Error {
                message: format!("invalid command ({:?})", err.classify()),
            });
            false
        }
    }
}

fn trim_ascii_whitespace(bytes: &[u8]) -> &[u8] {
    let start = bytes
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    let end = bytes[start..]
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map_or(start, |idx| start + idx + 1);
    &bytes[start..end]
}

async fn write_conn_line(send_stream: &mut SendStream, line: &str) -> Result<(), ()> {
    let mut payload = Vec::with_capacity(line.len() + 1);
    payload.extend_from_slice(line.as_bytes());
    payload.push(b'\n');
    if send_stream.write_all(&payload).await.is_err() || send_stream.flush().await.is_err() {
        return Err(());
    }
    Ok(())
}

async fn handle_send(
    line: Option<String>,
    conn: &LinkConnection,
    send_stream: &mut SendStream,
    shutdown_rx: &mut watch::Receiver<bool>,
    close_rx: &mut watch::Receiver<Option<CloseSignal>>,
    pairing_deadline: Option<tokio::time::Instant>,
) -> Result<(), String> {
    let Some(line) = line else {
        conn.close_graceful();
        return Err("closed".to_owned());
    };

    let write_res = tokio::select! {
        biased;
        _ = wait_shutdown(shutdown_rx) => {
            conn.close_graceful();
            return Err("shutdown".to_owned());
        }
        signal = wait_close(close_rx) => {
            return Err(apply_close(conn, signal));
        }
        _ = wait_deadline(pairing_deadline) => {
            conn.close_graceful();
            return Err("pairing_timeout".to_owned());
        }
        res = write_conn_line(send_stream, &line) => res,
    };
    if write_res.is_err() {
        conn.close_graceful();
        return Err("write_error".to_owned());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn send_conn_event(
    event: GatewayEvent,
    conn: &LinkConnection,
    send_stream: &mut SendStream,
    send_rx: &mut mpsc::UnboundedReceiver<String>,
    close_rx: &mut watch::Receiver<Option<CloseSignal>>,
    events: &mpsc::Sender<GatewayEvent>,
    shutdown_rx: &mut watch::Receiver<bool>,
    pairing_deadline: Option<tokio::time::Instant>,
) -> Result<(), String> {
    let mut pending = Some(event);
    loop {
        tokio::select! {
            biased;
            _ = wait_shutdown(shutdown_rx) => {
                conn.close_graceful();
                return Err("shutdown".to_owned());
            }
            signal = wait_close(close_rx) => {
                return Err(apply_close(conn, signal));
            }
            _ = wait_deadline(pairing_deadline) => {
                conn.close_graceful();
                return Err("pairing_timeout".to_owned());
            }
            permit = events.reserve() => {
                match permit {
                    Ok(permit) => {
                        if let Some(ev) = pending.take() {
                            permit.send(ev);
                        }
                        return Ok(());
                    }
                    Err(_) => {
                        conn.close_graceful();
                        return Err("shutdown".to_owned());
                    }
                }
            }
            maybe_line = send_rx.recv() => {
                handle_send(
                    maybe_line,
                    conn,
                    send_stream,
                    shutdown_rx,
                    close_rx,
                    pairing_deadline,
                )
                .await?;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_connection(
    conn: LinkConnection,
    conn_id: String,
    authenticated: bool,
    pairing_guard: Option<PairingSlotGuard>,
    pairing_timeout: Duration,
    connections: ConnectionMap,
    events: mpsc::Sender<GatewayEvent>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let stream_result = if authenticated {
        tokio::select! {
            _ = wait_shutdown(&mut shutdown_rx) => {
                conn.close_graceful();
                return;
            }
            res = conn.accept_stream() => Some(res),
        }
    } else {
        tokio::select! {
            _ = wait_shutdown(&mut shutdown_rx) => {
                conn.close_graceful();
                return;
            }
            timed = tokio::time::timeout(pairing_timeout, conn.accept_stream()) => {
                match timed {
                    Ok(res) => Some(res),
                    Err(_) => {
                        conn.close_graceful();
                        return;
                    }
                }
            }
        }
    };

    let (mut send_stream, recv_stream) = match stream_result {
        Some(Ok(streams)) => streams,
        Some(Err(_)) | None => {
            conn.close_graceful();
            return;
        }
    };

    let (send_tx, mut send_rx) = mpsc::unbounded_channel::<String>();
    let (close_tx, mut close_rx) = watch::channel::<Option<CloseSignal>>(None);
    connections
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(conn_id.clone(), ConnectionHandle { send_tx, close_tx });

    let mut pairing_deadline =
        (!authenticated).then(|| tokio::time::Instant::now() + pairing_timeout);

    if send_conn_event(
        GatewayEvent::ConnOpened {
            conn_id: conn_id.clone(),
            remote_key: conn.remote_id(),
            path: path_label(conn.path()),
            authenticated,
        },
        &conn,
        &mut send_stream,
        &mut send_rx,
        &mut close_rx,
        &events,
        &mut shutdown_rx,
        pairing_deadline,
    )
    .await
    .is_err()
    {
        drop(pairing_guard);
        connections
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&conn_id);
        return;
    }

    let mut line_reader = BoundedLineReader::new(recv_stream, MAX_LINE_BYTES);

    let reason = loop {
        tokio::select! {
            biased;
            _ = wait_shutdown(&mut shutdown_rx) => {
                conn.close_graceful();
                break "shutdown".to_owned();
            }
            signal = wait_close(&mut close_rx) => {
                break apply_close(&conn, signal);
            }
            _ = wait_deadline(pairing_deadline) => {
                conn.close_graceful();
                break "pairing_timeout".to_owned();
            }
            maybe_line = send_rx.recv() => {
                if let Err(close_reason) = handle_send(
                    maybe_line,
                    &conn,
                    &mut send_stream,
                    &mut shutdown_rx,
                    &mut close_rx,
                    pairing_deadline,
                )
                .await
                {
                    break close_reason;
                }
            }
            next = line_reader.next_line() => {
                match next {
                    Ok(Some(line)) => {
                        if !authenticated {
                            pairing_deadline = Some(tokio::time::Instant::now() + pairing_timeout);
                        }
                        if let Err(close_reason) = send_conn_event(
                            GatewayEvent::Frame {
                                conn_id: conn_id.clone(),
                                line,
                            },
                            &conn,
                            &mut send_stream,
                            &mut send_rx,
                            &mut close_rx,
                            &events,
                            &mut shutdown_rx,
                            pairing_deadline,
                        )
                        .await
                        {
                            break close_reason;
                        }
                    }
                    Ok(None) => {
                        conn.close_graceful();
                        break "eof".to_owned();
                    }
                    Err(ReadLineError::TooLarge) => {
                        conn.close_graceful();
                        break "frame_too_large".to_owned();
                    }
                    Err(ReadLineError::InvalidUtf8) => {
                        conn.close_graceful();
                        break "invalid_utf8".to_owned();
                    }
                    Err(ReadLineError::Io(_)) => {
                        conn.close_graceful();
                        break "connection_lost".to_owned();
                    }
                }
            }
        }
    };

    drop(pairing_guard);
    connections
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&conn_id);
    tokio::select! {
        biased;
        _ = wait_shutdown(&mut shutdown_rx) => {}
        _ = tokio::time::timeout(
            CONN_CLOSED_SEND_TIMEOUT,
            events.send(GatewayEvent::ConnClosed { conn_id, reason }),
        ) => {}
    };
}

pub async fn run_gateway<R, W>(reader: R, writer: W, pairing_timeout: Duration) -> ExitCode
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    run_gateway_inner(reader, writer, pairing_timeout, None).await
}

async fn run_gateway_inner<R, W>(
    mut reader: R,
    mut writer: W,
    pairing_timeout: Duration,
    policy_observer: Option<oneshot::Sender<Arc<Mutex<PolicyState>>>>,
) -> ExitCode
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let init_cmd = loop {
        let mut raw_line = Vec::new();
        match reader.read_until(b'\n', &mut raw_line).await {
            Ok(0) => return ExitCode::SUCCESS,
            Ok(_) => {
                let trimmed = trim_ascii_whitespace(&raw_line);
                if trimmed.is_empty() {
                    raw_line.zeroize();
                    continue;
                }
                let parsed = serde_json::from_slice::<GatewayCommand>(trimmed);
                raw_line.zeroize();
                match parsed {
                    Ok(GatewayCommand::Shutdown) => return ExitCode::SUCCESS,
                    Ok(cmd @ GatewayCommand::Init { .. }) => break cmd,
                    Ok(_) => {
                        write_fatal_event(
                            &mut writer,
                            "invalid_init",
                            "first command must be init".to_owned(),
                        )
                        .await;
                        return ExitCode::FAILURE;
                    }
                    Err(err) => {
                        write_fatal_event(
                            &mut writer,
                            "invalid_init",
                            format!("failed to parse init command ({:?})", err.classify()),
                        )
                        .await;
                        return ExitCode::FAILURE;
                    }
                }
            }
            Err(err) => {
                write_fatal_event(&mut writer, "stdin_read_error", err.to_string()).await;
                return ExitCode::FAILURE;
            }
        }
    };

    let GatewayCommand::Init {
        secret_hex,
        bind_addr,
        direct_paths,
        relay,
        allowed_keys,
        revoked_keys,
        allow_pairing,
    } = init_cmd
    else {
        unreachable!("loop only breaks on GatewayCommand::Init");
    };

    let secret = match decode_secret_hex(secret_hex) {
        Ok(secret) => secret,
        Err(message) => {
            write_fatal_event(&mut writer, "invalid_secret", message).await;
            return ExitCode::FAILURE;
        }
    };

    let bind_result = LinkEndpoint::bind_on(*secret, relay.into(), direct_paths, bind_addr).await;
    drop(secret);

    let endpoint = match bind_result {
        Ok(endpoint) => endpoint,
        Err(err) => {
            write_fatal_event(&mut writer, "bind_failed", err.to_string()).await;
            return ExitCode::FAILURE;
        }
    };

    let addr = match endpoint.addr().await {
        Ok(addr) => addr,
        Err(err) => {
            endpoint.close().await;
            write_fatal_event(&mut writer, "addr_failed", err.to_string()).await;
            return ExitCode::FAILURE;
        }
    };

    let bound_port = addr.direct.first().map_or(0, SocketAddr::port);
    if write_event(&mut writer, &GatewayEvent::Ready { addr, bound_port })
        .await
        .is_err()
    {
        endpoint.close().await;
        return ExitCode::FAILURE;
    }

    let policy = Arc::new(Mutex::new(PolicyState::new(
        allowed_keys,
        revoked_keys,
        allow_pairing,
    )));
    if let Some(observer) = policy_observer {
        let _ = observer.send(Arc::clone(&policy));
    }
    let connections: ConnectionMap = Arc::new(Mutex::new(HashMap::new()));
    let (event_tx, mut event_rx) = mpsc::channel::<GatewayEvent>(EVENT_QUEUE_CAPACITY);
    let (shutdown_tx, mut accept_shutdown_rx) = watch::channel(false);

    let accept_policy = Arc::clone(&policy);
    let accept_conns = Arc::clone(&connections);
    let accept_events = event_tx.clone();

    let accept_handle = tokio::spawn(async move {
        loop {
            let decision: Mutex<Option<(Admit, Option<PairingSlotGuard>)>> = Mutex::new(None);
            let decide = |remote_id: &str| {
                let (admit, guard) = admit_with_guard(&accept_policy, remote_id);
                match admit {
                    Admit::Reject => AcceptDecision::Refuse,
                    Admit::Busy => AcceptDecision::CloseGraceful,
                    Admit::Authenticated | Admit::Pairing => {
                        *decision.lock().unwrap_or_else(|e| e.into_inner()) = Some((admit, guard));
                        AcceptDecision::Allow
                    }
                }
            };
            let accepted = tokio::select! {
                _ = wait_shutdown(&mut accept_shutdown_rx) => break,
                res = endpoint.accept_with(&decide) => res,
            };

            let conn = match accepted {
                Ok(conn) => conn,
                Err(LinkError::Closed) => break,
                Err(err) => {
                    let _ = accept_events.try_send(GatewayEvent::Error {
                        message: format!("accept failed: {err}"),
                    });
                    continue;
                }
            };

            let Some((admit, pairing_guard)) =
                decision.lock().unwrap_or_else(|e| e.into_inner()).take()
            else {
                conn.close_graceful();
                continue;
            };

            let authenticated = matches!(admit, Admit::Authenticated);
            let conn_id = Uuid::new_v4().to_string();
            let conns = Arc::clone(&accept_conns);
            let events = accept_events.clone();
            let conn_shutdown = accept_shutdown_rx.clone();

            tokio::spawn(async move {
                handle_connection(
                    conn,
                    conn_id,
                    authenticated,
                    pairing_guard,
                    pairing_timeout,
                    conns,
                    events,
                    conn_shutdown,
                )
                .await;
            });
        }

        endpoint.close().await;
    });

    let mut stdin_buf = Vec::new();
    let mut write_in_progress = false;
    let mut stdout_failed = false;

    {
        let stdin_loop = async {
            loop {
                match reader.read_until(b'\n', &mut stdin_buf).await {
                    Ok(0) => break,
                    Ok(_) => {
                        let line_bytes = std::mem::take(&mut stdin_buf);
                        if dispatch_command(line_bytes, &policy, &connections, &event_tx) {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        };

        let stdout_loop = async {
            while let Some(event) = event_rx.recv().await {
                write_in_progress = true;
                let res = write_event(&mut writer, &event).await;
                write_in_progress = false;
                match res {
                    Ok(()) => {}
                    Err(WriteEventError::Oversized) => {
                        if let GatewayEvent::Frame { conn_id, .. } = &event {
                            let handle = connections
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .get(conn_id)
                                .cloned();
                            if let Some(handle) = handle {
                                handle.close(false, "frame_too_large");
                            }
                        }
                    }
                    Err(WriteEventError::Io) => {
                        stdout_failed = true;
                        break;
                    }
                }
            }
        };

        tokio::select! {
            _ = stdin_loop => {}
            _ = stdout_loop => {}
        }
    }

    let _ = shutdown_tx.send(true);
    let _ = accept_handle.await;

    drop(event_tx);
    if !stdout_failed && !write_in_progress {
        let _ = tokio::time::timeout(SHUTDOWN_DRAIN_TIMEOUT, async {
            while let Some(event) = event_rx.recv().await {
                match write_event(&mut writer, &event).await {
                    Ok(()) | Err(WriteEventError::Oversized) => {}
                    Err(WriteEventError::Io) => break,
                }
            }
        })
        .await;
    }

    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests;
