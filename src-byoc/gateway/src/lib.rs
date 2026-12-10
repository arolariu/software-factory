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

use factory_link::{LinkAddr, LinkConnection, LinkEndpoint, LinkError, PathKind, RelayChoice};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{mpsc, watch},
};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

/// Hard cap on incoming QUIC stream lines (1 MiB).
pub const MAX_LINE_BYTES: usize = 1 << 20;

/// Maximum concurrent unauthenticated pairing connections admitted at once.
pub const MAX_UNAUTHENTICATED_CONNS: usize = 8;

/// Idle deadline applied to unauthenticated pairing connections.
pub const PAIRING_IDLE_TIMEOUT: Duration = Duration::from_secs(15);

const READ_CHUNK_BYTES: usize = 8192;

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
        if self.allow_pairing && self.unauth_active < MAX_UNAUTHENTICATED_CONNS {
            self.unauth_active += 1;
            return Admit::Pairing;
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

enum ConnCommand {
    Send(String),
    Close { refused: bool },
}

type ConnectionMap = Arc<Mutex<HashMap<String, mpsc::UnboundedSender<ConnCommand>>>>;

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
) -> std::io::Result<()> {
    let mut line = serde_json::to_string(event)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    line.push('\n');
    writer.write_all(line.as_bytes()).await?;
    writer.flush().await
}

async fn wait_shutdown(shutdown_rx: &mut watch::Receiver<bool>) {
    if *shutdown_rx.borrow() {
        return;
    }
    let _ = shutdown_rx.wait_for(|&shutting_down| shutting_down).await;
}

fn dispatch_command(
    mut raw_line: Vec<u8>,
    policy: &Arc<Mutex<PolicyState>>,
    connections: &ConnectionMap,
    events: &mpsc::UnboundedSender<GatewayEvent>,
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
            let _ = events.send(GatewayEvent::Error {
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
            let sender = connections
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&conn_id)
                .cloned();
            match sender {
                Some(tx) if tx.send(ConnCommand::Send(line)).is_ok() => {}
                _ => {
                    let _ = events.send(GatewayEvent::Error {
                        message: format!("unknown connection: {conn_id}"),
                    });
                }
            }
            false
        }
        Ok(GatewayCommand::Close { conn_id, refused }) => {
            let sender = connections
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&conn_id)
                .cloned();
            if let Some(tx) = sender {
                let _ = tx.send(ConnCommand::Close { refused });
            }
            false
        }
        Ok(GatewayCommand::Shutdown) => true,
        Err(err) => {
            let _ = events.send(GatewayEvent::Error {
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

#[allow(clippy::too_many_arguments)]
async fn handle_connection(
    conn: LinkConnection,
    conn_id: String,
    authenticated: bool,
    _pairing_guard: Option<PairingSlotGuard>,
    pairing_timeout: Duration,
    connections: ConnectionMap,
    events: mpsc::UnboundedSender<GatewayEvent>,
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

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<ConnCommand>();
    connections
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(conn_id.clone(), cmd_tx);

    let _ = events.send(GatewayEvent::ConnOpened {
        conn_id: conn_id.clone(),
        remote_key: conn.remote_id(),
        path: path_label(conn.path()),
        authenticated,
    });

    let mut line_reader = BoundedLineReader::new(recv_stream, MAX_LINE_BYTES);
    let mut idle_deadline = tokio::time::Instant::now() + pairing_timeout;

    let reason = loop {
        let deadline_sleep = async {
            if authenticated {
                std::future::pending::<()>().await;
            } else {
                tokio::time::sleep_until(idle_deadline).await;
            }
        };

        tokio::select! {
            biased;
            _ = wait_shutdown(&mut shutdown_rx) => {
                conn.close_graceful();
                break "shutdown".to_owned();
            }
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(ConnCommand::Send(line)) => {
                        let mut payload = Vec::with_capacity(line.len() + 1);
                        payload.extend_from_slice(line.as_bytes());
                        payload.push(b'\n');
                        if send_stream.write_all(&payload).await.is_err()
                            || send_stream.flush().await.is_err()
                        {
                            conn.close_graceful();
                            break "write_error".to_owned();
                        }
                    }
                    Some(ConnCommand::Close { refused }) => {
                        if refused {
                            conn.close_refused();
                            break "refused".to_owned();
                        }
                        conn.close_graceful();
                        break "closed".to_owned();
                    }
                    None => {
                        conn.close_graceful();
                        break "closed".to_owned();
                    }
                }
            }
            _ = deadline_sleep => {
                conn.close_graceful();
                break "pairing_timeout".to_owned();
            }
            next = line_reader.next_line() => {
                match next {
                    Ok(Some(line)) => {
                        if !authenticated {
                            idle_deadline = tokio::time::Instant::now() + pairing_timeout;
                        }
                        let _ = events.send(GatewayEvent::Frame {
                            conn_id: conn_id.clone(),
                            line,
                        });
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

    connections
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&conn_id);
    let _ = events.send(GatewayEvent::ConnClosed { conn_id, reason });
}

pub async fn run_gateway<R, W>(mut reader: R, mut writer: W, pairing_timeout: Duration) -> ExitCode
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
                        let _ = write_event(
                            &mut writer,
                            &GatewayEvent::Fatal {
                                code: "invalid_init".to_owned(),
                                message: "first command must be init".to_owned(),
                            },
                        )
                        .await;
                        return ExitCode::FAILURE;
                    }
                    Err(err) => {
                        let _ = write_event(
                            &mut writer,
                            &GatewayEvent::Fatal {
                                code: "invalid_init".to_owned(),
                                message: format!(
                                    "failed to parse init command ({:?})",
                                    err.classify()
                                ),
                            },
                        )
                        .await;
                        return ExitCode::FAILURE;
                    }
                }
            }
            Err(err) => {
                let _ = write_event(
                    &mut writer,
                    &GatewayEvent::Fatal {
                        code: "stdin_read_error".to_owned(),
                        message: err.to_string(),
                    },
                )
                .await;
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
            let _ = write_event(
                &mut writer,
                &GatewayEvent::Fatal {
                    code: "invalid_secret".to_owned(),
                    message,
                },
            )
            .await;
            return ExitCode::FAILURE;
        }
    };

    let bind_result = LinkEndpoint::bind_on(*secret, relay.into(), direct_paths, bind_addr).await;
    drop(secret);

    let endpoint = match bind_result {
        Ok(endpoint) => endpoint,
        Err(err) => {
            let _ = write_event(
                &mut writer,
                &GatewayEvent::Fatal {
                    code: "bind_failed".to_owned(),
                    message: err.to_string(),
                },
            )
            .await;
            return ExitCode::FAILURE;
        }
    };

    let addr = match endpoint.addr().await {
        Ok(addr) => addr,
        Err(err) => {
            endpoint.close().await;
            let _ = write_event(
                &mut writer,
                &GatewayEvent::Fatal {
                    code: "addr_failed".to_owned(),
                    message: err.to_string(),
                },
            )
            .await;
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
    let connections: ConnectionMap = Arc::new(Mutex::new(HashMap::new()));
    let (event_tx, mut event_rx) = mpsc::unbounded_channel::<GatewayEvent>();
    let (shutdown_tx, mut accept_shutdown_rx) = watch::channel(false);

    let accept_policy = Arc::clone(&policy);
    let accept_conns = Arc::clone(&connections);
    let accept_events = event_tx.clone();

    let accept_handle = tokio::spawn(async move {
        loop {
            let decision: Mutex<Option<(Admit, Option<PairingSlotGuard>)>> = Mutex::new(None);
            let allow = |remote_id: &str| {
                let (admit, guard) = admit_with_guard(&accept_policy, remote_id);
                match admit {
                    Admit::Reject => false,
                    Admit::Authenticated | Admit::Pairing => {
                        *decision.lock().unwrap_or_else(|e| e.into_inner()) = Some((admit, guard));
                        true
                    }
                }
            };
            let accepted = tokio::select! {
                _ = wait_shutdown(&mut accept_shutdown_rx) => break,
                res = endpoint.accept(&allow) => res,
            };

            let conn = match accepted {
                Ok(conn) => conn,
                Err(LinkError::Closed) => break,
                Err(err) => {
                    let _ = accept_events.send(GatewayEvent::Error {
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
    loop {
        tokio::select! {
            maybe_event = event_rx.recv() => {
                match maybe_event {
                    Some(event) => {
                        if write_event(&mut writer, &event).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
            read_res = reader.read_until(b'\n', &mut stdin_buf) => {
                match read_res {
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
        }
    }

    let _ = shutdown_tx.send(true);
    let _ = accept_handle.await;

    drop(event_tx);
    while let Some(event) = event_rx.recv().await {
        if write_event(&mut writer, &event).await.is_err() {
            break;
        }
    }

    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests;
