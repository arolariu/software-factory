//! Pairing client, unpair flow, and background `LinkWorker` over `factory-link`.
//!
//! All runner-to-gateway traffic runs on one bidirectional QUIC stream per connection using
//! newline-delimited JSON-RPC 2.0 frames ([`crate::protocol`]). Secret ticket material and runner
//! Ed25519 private keys are held in [`Zeroizing`] containers and never logged or written to
//! `pairing.json`.

use std::{
    collections::{BTreeMap, HashMap},
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, RwLock as StdRwLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use factory_link::{
    LinkAddr, LinkConnection, LinkEndpoint, LinkError, PathKind, RecvStream, RelayChoice, backoff,
    generate_secret, validate_relay_url,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use thiserror::Error;
use tokio::{
    io::BufReader,
    sync::{RwLock, mpsc, oneshot, watch},
    task::JoinHandle,
    time::{Instant, MissedTickBehavior, interval_at, timeout},
};
use zeroize::Zeroizing;

use crate::{
    atomic, capacity,
    keystore::{KeyStore, KeyStoreError, RunnerSecretKey},
    pairing::{PAIRING_VERSION, PairingError, PairingRecord, PairingState},
    protocol::{
        CAPABILITY_MCP_SHIM_V1, CAPABILITY_SESSIONS_V1, ERR_INVALID_PARAMS, ERR_LEASE_NOT_CURRENT,
        ERR_METHOD_NOT_FOUND, GatewayRelayUpdatedParams, HeartbeatParams, HeartbeatResult,
        HelloParams, JsonRpcErrorObject, JsonRpcId, JsonRpcMessage, LeaseOfferParams,
        LeaseRevokeParams, METHOD_GATEWAY_RELAY_UPDATED, METHOD_HEARTBEAT, METHOD_HELLO,
        METHOD_LEASE_OFFER, METHOD_LEASE_REVOKE, METHOD_PAIR_CLAIM, METHOD_PAIRING_UPDATED,
        METHOD_QUESTION_ANSWER, METHOD_RUNNER_UNPAIR, METHOD_RUNNER_UNPAIRED, METHOD_TOKEN_ROTATED,
        OkResult, PROTOCOL_VERSION, PairClaimParams, PairClaimResult, PairingUpdatedParams,
        ProtocolError, QuestionAnswerParams, TokenRotatedKind, TokenRotatedParams, UnpairParams,
        WelcomeResult, host_arch, host_platform, read_frame, write_frame,
    },
    session_manager::{RunnerTelemetry, SessionManager},
    settings::Settings,
    ticket::{PairingTicket, TicketError},
};

const PAIRING_LOCK_FILE: &str = "pairing.lock";
const PAIR_TIMEOUT: Duration = Duration::from_secs(15);
const UNPAIR_TIMEOUT: Duration = Duration::from_secs(5);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const HELLO_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_RPC_CALL_TIMEOUT: Duration = Duration::from_secs(60);
const OUTBOUND_QUEUE_CAPACITY: usize = 256;
const ENDPOINT_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const REFUSAL_PROBE_TIMEOUT: Duration = Duration::from_millis(200);
const MAX_PENDING_HEARTBEATS: usize = 3;
const MAX_HEARTBEAT_INTERVAL_SECS: u64 = 86_400;
const MIN_HEARTBEAT_ACK_TIMEOUT_SECS: u64 = 2;
const MAX_HEARTBEAT_ACK_TIMEOUT_SECS: u64 = 15;
const DEFAULT_RUNNER_NAME: &str = "factory-runner";
const MAX_RUNNER_NAME_LEN: usize = 64;
const RUNNER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Errors returned by [`LinkHandle::call`] when invoking a runner->factory JSON-RPC method.
#[derive(Debug, Error)]
pub enum LinkCallError {
    #[error("runner link is disconnected")]
    Disconnected,
    #[error("runner link call timed out after {secs} seconds")]
    Timeout { secs: u64 },
    #[error("gateway returned JSON-RPC error ({code}): {message}")]
    Rpc {
        code: i64,
        message: String,
        data: Option<serde_json::Value>,
    },
    #[error("protocol serialization error: {0}")]
    Protocol(String),
}

impl LinkCallError {
    /// Whether the gateway rejected the call with `-32010 LEASE_NOT_CURRENT`.
    pub fn is_lease_not_current(&self) -> bool {
        matches!(self, Self::Rpc { code, .. } if *code == ERR_LEASE_NOT_CURRENT)
    }
}

pub(crate) enum OutboundFrame {
    Request {
        method: String,
        params: serde_json::Value,
        reply: oneshot::Sender<Result<serde_json::Value, LinkCallError>>,
    },
    Raw(JsonRpcMessage),
}

struct LinkHandleInner {
    active: StdRwLock<Option<mpsc::Sender<OutboundFrame>>>,
    generation_tx: watch::Sender<u64>,
}

/// Cloneable handle to the runner's live duplex JSON-RPC stream.
///
/// Survives transient QUIC disconnects: while disconnected, [`LinkHandle::call`] fails fast with
/// [`LinkCallError::Disconnected`]; once [`LinkWorker`] reconnects and exchanges `hello`/`welcome`,
/// the active stream sender is swapped in atomically and subscribers to
/// [`LinkHandle::subscribe_reconnect`] wake immediately to flush buffered outbox events.
#[derive(Clone)]
pub struct LinkHandle {
    inner: Arc<LinkHandleInner>,
}

impl LinkHandle {
    /// Creates an initially disconnected [`LinkHandle`].
    pub fn disconnected() -> Self {
        let (generation_tx, _) = watch::channel(0u64);
        Self {
            inner: Arc::new(LinkHandleInner {
                active: StdRwLock::new(None),
                generation_tx,
            }),
        }
    }

    /// Returns `true` when an active stream sender is currently attached.
    pub fn is_connected(&self) -> bool {
        self.inner.active.read().is_ok_and(|guard| guard.is_some())
    }

    /// Subscribes to reconnect notifications (generation increments whenever a live stream is
    /// attached).
    pub fn subscribe_reconnect(&self) -> watch::Receiver<u64> {
        self.inner.generation_tx.subscribe()
    }

    /// Waits until an active stream sender is attached to this handle.
    ///
    /// Returns `true` as soon as connected (immediately if already connected), or `false` if the
    /// handle's reconnect channel is closed while still disconnected.
    pub async fn wait_connected(&self) -> bool {
        if self.is_connected() {
            return true;
        }
        let mut rx = self.subscribe_reconnect();
        loop {
            if self.is_connected() {
                return true;
            }
            if rx.changed().await.is_err() {
                return self.is_connected();
            }
        }
    }

    pub(crate) fn attach(&self, tx: mpsc::Sender<OutboundFrame>) {
        if let Ok(mut guard) = self.inner.active.write() {
            *guard = Some(tx);
        }
        self.inner
            .generation_tx
            .send_modify(|generation| *generation = generation.wrapping_add(1));
    }

    #[cfg(test)]
    pub(crate) fn attach_for_test(&self, tx: mpsc::Sender<OutboundFrame>) {
        self.attach(tx);
    }

    pub(crate) fn detach(&self) {
        if let Ok(mut guard) = self.inner.active.write() {
            *guard = None;
        }
    }

    /// Sends one runner->factory JSON-RPC request over the active QUIC stream and awaits its
    /// decoded response, failing fast with [`LinkCallError::Disconnected`] when the link is down.
    pub async fn call<P: Serialize, R: DeserializeOwned>(
        &self,
        method: &str,
        params: &P,
    ) -> Result<R, LinkCallError> {
        self.call_with_timeout(method, params, DEFAULT_RPC_CALL_TIMEOUT)
            .await
    }

    /// Like [`Self::call`], with an explicit per-call timeout.
    pub async fn call_with_timeout<P: Serialize, R: DeserializeOwned>(
        &self,
        method: &str,
        params: &P,
        call_timeout: Duration,
    ) -> Result<R, LinkCallError> {
        let sender = {
            let guard = self
                .inner
                .active
                .read()
                .map_err(|_| LinkCallError::Disconnected)?;
            guard.clone().ok_or(LinkCallError::Disconnected)?
        };

        let params_val =
            serde_json::to_value(params).map_err(|err| LinkCallError::Protocol(err.to_string()))?;
        let (reply_tx, reply_rx) = oneshot::channel();
        sender
            .send(OutboundFrame::Request {
                method: method.to_owned(),
                params: params_val,
                reply: reply_tx,
            })
            .await
            .map_err(|_| LinkCallError::Disconnected)?;

        let value = match timeout(call_timeout, reply_rx).await {
            Ok(Ok(res)) => res?,
            Ok(Err(_)) => return Err(LinkCallError::Disconnected),
            Err(_) => {
                return Err(LinkCallError::Timeout {
                    secs: call_timeout.as_secs(),
                });
            }
        };

        serde_json::from_value(value).map_err(|err| LinkCallError::Protocol(err.to_string()))
    }
}

struct LinkDetachGuard {
    handle: LinkHandle,
}

impl Drop for LinkDetachGuard {
    fn drop(&mut self) {
        self.handle.detach();
    }
}

/// High-level connection state reported by [`LinkWorker`] to the local daemon control server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkState {
    Unpaired,
    Connecting,
    Connected,
    Reconnecting,
    UpdateRequired,
    Error,
}

/// Live snapshot of the runner's `factory-link` connection state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkSnapshot {
    pub state: LinkState,
    pub path: Option<String>,
    pub capacity: Option<u32>,
    pub last_heartbeat_at: Option<String>,
    pub last_error: Option<String>,
    pub pairing_state: Option<PairingState>,
    #[serde(default)]
    pub running_sessions: u32,
    #[serde(default)]
    pub engine_available: Option<bool>,
}

impl Default for LinkSnapshot {
    fn default() -> Self {
        Self::unpaired()
    }
}

impl LinkSnapshot {
    /// Returns a clean `unpaired` snapshot with no active connection metadata.
    pub fn unpaired() -> Self {
        Self {
            state: LinkState::Unpaired,
            path: None,
            capacity: None,
            last_heartbeat_at: None,
            last_error: None,
            pairing_state: None,
            running_sessions: 0,
            engine_available: None,
        }
    }
}

/// Result of [`unpair_runner`], indicating whether local state existed and whether the gateway
/// acknowledged `runner.unpair`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnpairOutcome {
    pub notified_factory: bool,
    pub was_paired: bool,
}

/// Errors returned by pairing and unpair operations.
///
/// None of these variants retain raw pairing tickets, ticket secrets, or runner private keys.
#[derive(Debug, Error)]
pub enum LinkClientError {
    #[error("runner is already paired; unpair first before pairing with another factory")]
    AlreadyPaired,
    #[error(transparent)]
    InvalidTicket(#[from] TicketError),
    #[error(transparent)]
    KeyStore(#[from] KeyStoreError),
    #[error(transparent)]
    Pairing(#[from] PairingError),
    #[error(transparent)]
    Link(#[from] LinkError),
    #[error(transparent)]
    Protocol(#[from] ProtocolError),
    #[error("{operation} timed out after {secs} seconds")]
    Timeout { operation: &'static str, secs: u64 },
    #[error("gateway rejected request ({code}): {message}")]
    GatewayError { code: i64, message: String },
    #[error("runner protocol version is not supported by the gateway: {0}")]
    UnsupportedProtocol(String),
    #[error("unexpected response from gateway: {0}")]
    UnexpectedResponse(String),
    #[error(
        "pairing claim outcome is uncertain ({0}); provisional runner identity was kept locally so `factory-runner run` can reconcile on connect (or run `factory-runner unpair` to discard)"
    )]
    UncertainClaim(String),
    #[error("runner is paired in pairing.json, but its private key is missing from the key store")]
    MissingRunnerKey,
    #[error("could not acquire pairing lock: {0}")]
    Lock(std::io::Error),
}

/// Returns a sanitized default runner name derived from the host's hostname, falling back to
/// `"factory-runner"`.
pub fn default_runner_name() -> String {
    let raw = sysinfo::System::host_name()
        .ok()
        .or_else(|| std::env::var("COMPUTERNAME").ok())
        .or_else(|| std::env::var("HOSTNAME").ok());
    raw.and_then(|name| sanitize_runner_name(&name))
        .unwrap_or_else(|| DEFAULT_RUNNER_NAME.to_owned())
}

/// Pairs this runner with a Software Factory gateway using a single-use pairing ticket.
///
/// Refuses without touching the network if `pairing.json` already exists. Persists a provisional
/// runner identity (`key_store` + `PendingClaim` `pairing.json`) before sending `pair.claim`:
/// - On acceptance, promotes `pairing.json` to the confirmed `runner_id` and `state`.
/// - On definite rejection or pre-send failure, removes the provisional `pairing.json` and key.
/// - On uncertain post-send timeout/disconnect, keeps the provisional identity so `LinkWorker` can
///   reconcile it on next `hello`/`welcome` (or wipe it if the gateway refuses the key).
pub async fn pair_with_gateway(
    data_dir: &Path,
    key_store: &KeyStore,
    raw_ticket: &str,
    runner_name: Option<String>,
) -> Result<PairingRecord, LinkClientError> {
    pair_with_gateway_with_timeout(data_dir, key_store, raw_ticket, runner_name, PAIR_TIMEOUT).await
}

pub(crate) async fn pair_with_gateway_with_timeout(
    data_dir: &Path,
    key_store: &KeyStore,
    raw_ticket: &str,
    runner_name: Option<String>,
    pair_timeout: Duration,
) -> Result<PairingRecord, LinkClientError> {
    let _pairing_lock = acquire_pairing_lock(data_dir).await?;
    if PairingRecord::load(data_dir)?.is_some() {
        return Err(LinkClientError::AlreadyPaired);
    }

    let ticket = PairingTicket::parse(raw_ticket)?;
    let runner_name = runner_name
        .and_then(|name| sanitize_runner_name(&name))
        .unwrap_or_else(default_runner_name);

    let secret_key = Zeroizing::new(generate_secret());
    key_store.store(&secret_key)?;
    let provisional = PairingRecord {
        version: PAIRING_VERSION,
        runner_id: String::new(),
        instance_name: ticket.display_instance_name(),
        runner_name: runner_name.clone(),
        gateway: ticket.gateway.clone(),
        paired_at: now_rfc3339(),
        state: PairingState::PendingClaim,
    };
    if let Err(err) = provisional.save(data_dir) {
        let _ = key_store.delete();
        return Err(LinkClientError::Pairing(err));
    }

    let endpoint = match LinkEndpoint::bind_on(
        *secret_key,
        relay_choice_for(&ticket.gateway),
        true,
        bind_addr_for(&ticket.gateway),
    )
    .await
    {
        Ok(endpoint) => endpoint,
        Err(err) => {
            let _ = PairingRecord::remove(data_dir);
            let _ = key_store.delete();
            return Err(LinkClientError::Link(err));
        }
    };

    let claim_sent = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let claim_result = match timeout(
        pair_timeout,
        exchange_pair_claim(&endpoint, &ticket, &runner_name, Arc::clone(&claim_sent)),
    )
    .await
    {
        Ok(res) => res,
        Err(_) => Err(LinkClientError::Timeout {
            operation: "pairing handshake",
            secs: pair_timeout.as_secs(),
        }),
    };

    close_endpoint_bounded(endpoint).await;

    let claim = match claim_result {
        Ok(claim) => claim,
        Err(err) => {
            let sent = claim_sent.load(std::sync::atomic::Ordering::SeqCst);
            let definite_rejection = matches!(
                &err,
                LinkClientError::Link(LinkError::Refused)
                    | LinkClientError::GatewayError { .. }
                    | LinkClientError::UnsupportedProtocol(_)
            );
            if !sent || definite_rejection {
                let _ = PairingRecord::remove(data_dir);
                let _ = key_store.delete();
                return Err(err);
            }
            // The single-use ticket may already have been consumed by the gateway; keep the
            // provisional key + `PendingClaim` record so `LinkWorker` can reconcile it.
            return Err(LinkClientError::UncertainClaim(err.to_string()));
        }
    };

    let instance_name = if claim.instance_name.trim().is_empty() {
        ticket.display_instance_name()
    } else {
        claim.instance_name.trim().to_owned()
    };

    let record = PairingRecord {
        version: PAIRING_VERSION,
        runner_id: claim.runner_id,
        instance_name,
        runner_name,
        gateway: ticket.gateway.clone(),
        paired_at: now_rfc3339(),
        state: claim.state,
    };

    if let Err(err) = record.save(data_dir) {
        return Err(LinkClientError::Pairing(err));
    }

    Ok(record)
}

/// Unpairs this runner locally after making a best-effort attempt (bounded to 5 seconds) to send
/// `runner.unpair` to the gateway if currently paired.
///
/// Treats unreadable or corrupt `pairing.json` and key loads as best-effort so local cleanup
/// (`PairingRecord::remove` and `key_store.delete`) always runs, while genuinely locked OS
/// keyrings still surface an error from `key_store.delete()`.
pub async fn unpair_runner(
    data_dir: &Path,
    key_store: &KeyStore,
) -> Result<UnpairOutcome, LinkClientError> {
    let _pairing_lock = acquire_pairing_lock(data_dir).await?;
    unpair_runner_locked(data_dir, key_store).await
}

/// Like [`unpair_runner`], but cancels cleanly without modifying credentials if `shutdown_rx`
/// signals before `pairing.lock` is acquired (so daemon shutdown never leaks a queued mutation).
/// Once `pairing.lock` is acquired, the unpair finishes completely.
pub(crate) async fn unpair_runner_cancellable(
    data_dir: &Path,
    key_store: &KeyStore,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<Option<UnpairOutcome>, LinkClientError> {
    if *shutdown_rx.borrow_and_update() {
        return Ok(None);
    }
    let _pairing_lock = tokio::select! {
        biased;
        _ = wait_for_shutdown(shutdown_rx) => return Ok(None),
        res = acquire_pairing_lock(data_dir) => res?,
    };
    if *shutdown_rx.borrow_and_update() {
        return Ok(None);
    }
    unpair_runner_locked(data_dir, key_store).await.map(Some)
}

async fn unpair_runner_locked(
    data_dir: &Path,
    key_store: &KeyStore,
) -> Result<UnpairOutcome, LinkClientError> {
    let (pairing, had_pairing) = match PairingRecord::load(data_dir) {
        Ok(Some(record)) => (Some(record), true),
        Ok(None) => (None, false),
        Err(_) => (None, true),
    };
    let (stored_key, had_key) = match key_store.load() {
        Ok(Some(key)) => (Some(key), true),
        Ok(None) => (None, false),
        Err(_) => (None, true),
    };
    let was_paired = had_pairing || had_key;

    let notified_factory = match (&pairing, &stored_key) {
        (Some(record), Some((secret_key, _))) => notify_gateway_unpair(record, secret_key).await,
        _ => false,
    };

    let pairing_res = PairingRecord::remove(data_dir);
    let key_res = key_store.delete();
    pairing_res?;
    key_res?;

    Ok(UnpairOutcome {
        notified_factory,
        was_paired,
    })
}

/// Long-running background worker that maintains the `factory-link` connection, heartbeats, and
/// pairing state updates.
pub struct LinkWorker;

impl LinkWorker {
    /// Drives the runner link lifecycle until `shutdown_rx` signals `true` (or its sender drops).
    ///
    /// - When unpaired, idles cleanly until `reload_rx` notifies of a new pairing.
    /// - When paired, connects to the gateway, exchanges `hello`/`welcome`, sends periodic
    ///   `heartbeat` requests, handles `pairing.updated` and `runner.unpaired`, and reconnects
    ///   using [`factory_link::backoff`] on transient disconnects.
    /// - On `runner.unpaired` or QUIC [`LinkError::Refused`] (`NOT_ALLOWED`), wipes `pairing.json`
    ///   and the stored key and returns to idle `Unpaired`.
    /// - On JSON-RPC `UNSUPPORTED_PROTOCOL`, transitions to [`LinkState::UpdateRequired`] while
    ///   keeping `pairing.json` and the runner key intact.
    pub async fn run(
        data_dir: PathBuf,
        key_store: KeyStore,
        status: Arc<RwLock<LinkSnapshot>>,
        mut reload_rx: watch::Receiver<u64>,
        mut shutdown_rx: watch::Receiver<bool>,
        session_manager: Arc<SessionManager>,
    ) {
        let link_handle = LinkHandle::disconnected();
        let mut backoff_attempt: u32 = 0;

        loop {
            if *shutdown_rx.borrow_and_update() {
                break;
            }

            // Mark the current reload generation as observed before reading disk state so any
            // reload triggered concurrently while reading or connecting is not missed.
            let _ = reload_rx.borrow_and_update();

            // Load pairing.json and runner key together under `pairing.lock` (releasing the lock
            // before dialing) so the worker cannot observe an in-progress `pair.claim` provisional
            // record or an interleaved key/record pair.
            let loaded = tokio::select! {
                _ = wait_for_shutdown(&mut shutdown_rx) => break,
                res = load_pairing_and_key_locked(&data_dir, &key_store) => res,
            };
            let (pairing, secret_key) = match loaded {
                Ok(None) => {
                    backoff_attempt = 0;
                    if !session_manager.held_sessions().await.is_empty() {
                        session_manager.abort_all_and_cleanup().await;
                    }
                    set_snapshot(&status, LinkSnapshot::unpaired()).await;
                    tokio::select! {
                        _ = wait_for_shutdown(&mut shutdown_rx) => break,
                        _ = wait_for_reload(&mut reload_rx) => continue,
                    }
                }
                Ok(Some((pairing, secret_key))) => (pairing, secret_key),
                Err((err_msg, pairing_state)) => {
                    set_snapshot(
                        &status,
                        LinkSnapshot {
                            state: LinkState::Error,
                            path: None,
                            capacity: None,
                            last_heartbeat_at: None,
                            last_error: Some(err_msg),
                            pairing_state,
                            running_sessions: 0,
                            engine_available: None,
                        },
                    )
                    .await;
                    let delay = backoff(backoff_attempt);
                    backoff_attempt = backoff_attempt.saturating_add(1);
                    tokio::select! {
                        _ = wait_for_shutdown(&mut shutdown_rx) => break,
                        _ = wait_for_reload(&mut reload_rx) => {
                            backoff_attempt = 0;
                            continue;
                        }
                        _ = tokio::time::sleep(delay) => continue,
                    }
                }
            };

            let initial_capacity = compute_effective_capacity(&data_dir);
            {
                let mut guard = status.write().await;
                guard.state = if backoff_attempt == 0 {
                    LinkState::Connecting
                } else {
                    LinkState::Reconnecting
                };
                guard.capacity = Some(initial_capacity);
                guard.pairing_state = Some(pairing.state);
                if backoff_attempt == 0 {
                    guard.last_error = None;
                }
            }

            let outcome = run_connection_session(
                &data_dir,
                &key_store,
                pairing,
                secret_key,
                &status,
                &mut reload_rx,
                &mut shutdown_rx,
                &session_manager,
                &link_handle,
            )
            .await;

            match outcome {
                SessionOutcome::Shutdown => break,
                SessionOutcome::Reload => {
                    backoff_attempt = 0;
                }
                SessionOutcome::Unpaired(cleanup_error) => {
                    backoff_attempt = 0;
                    session_manager.abort_all_and_cleanup().await;
                    let mut snap = LinkSnapshot::unpaired();
                    snap.last_error = cleanup_error;
                    set_snapshot(&status, snap).await;
                    tokio::select! {
                        _ = wait_for_shutdown(&mut shutdown_rx) => break,
                        _ = wait_for_reload(&mut reload_rx) => continue,
                    }
                }
                SessionOutcome::UpdateRequired(message) => {
                    backoff_attempt = 0;
                    {
                        let mut guard = status.write().await;
                        guard.state = LinkState::UpdateRequired;
                        guard.path = None;
                        guard.last_error = Some(message);
                    }
                    tokio::select! {
                        _ = wait_for_shutdown(&mut shutdown_rx) => break,
                        _ = wait_for_reload(&mut reload_rx) => continue,
                    }
                }
                SessionOutcome::Disconnected {
                    was_connected,
                    error,
                } => {
                    if was_connected {
                        backoff_attempt = 0;
                    }
                    {
                        let mut guard = status.write().await;
                        guard.state = LinkState::Reconnecting;
                        guard.path = None;
                        guard.last_error = Some(error);
                    }
                    let delay = backoff(backoff_attempt);
                    backoff_attempt = backoff_attempt.saturating_add(1);
                    tokio::select! {
                        _ = wait_for_shutdown(&mut shutdown_rx) => break,
                        _ = wait_for_reload(&mut reload_rx) => {
                            backoff_attempt = 0;
                            continue;
                        }
                        _ = tokio::time::sleep(delay) => continue,
                    }
                }
            }
        }

        link_handle.detach();
        session_manager.shutdown_active_sessions().await;
    }
}

enum SessionOutcome {
    Shutdown,
    Reload,
    Unpaired(Option<String>),
    UpdateRequired(String),
    Disconnected { was_connected: bool, error: String },
}

enum FrameEvent {
    Message(JsonRpcMessage),
    Eof,
    Error(ProtocolError),
}

async fn exchange_pair_claim(
    endpoint: &LinkEndpoint,
    ticket: &PairingTicket,
    runner_name: &str,
    claim_sent: Arc<std::sync::atomic::AtomicBool>,
) -> Result<PairClaimResult, LinkClientError> {
    let conn = endpoint.dial(&ticket.gateway).await?;
    let (mut send, recv) = conn.open().await?;
    let mut reader = BufReader::new(recv);

    let params = PairClaimParams {
        secret: ticket.secret.clone(),
        runner_name: runner_name.to_owned(),
        platform: host_platform().to_owned(),
        arch: host_arch().to_owned(),
        version: RUNNER_VERSION.to_owned(),
        protocol_versions: vec![PROTOCOL_VERSION],
    };
    let request = JsonRpcMessage::request(1u64, METHOD_PAIR_CLAIM, &params)?;
    claim_sent.store(true, std::sync::atomic::Ordering::SeqCst);
    if let Err(err) = write_frame(&mut send, &request).await {
        return Err(map_stream_error(&conn, err).await);
    }

    loop {
        let frame = match read_frame(&mut reader).await {
            Ok(Some(msg)) => msg,
            Ok(None) => {
                if check_if_refused(&conn).await {
                    return Err(LinkClientError::Link(LinkError::Refused));
                }
                return Err(LinkClientError::UnexpectedResponse(
                    "gateway closed stream before responding to pair.claim".to_owned(),
                ));
            }
            Err(err) => return Err(map_stream_error(&conn, err).await),
        };

        match frame {
            JsonRpcMessage::Response {
                id: JsonRpcId::Number(1),
                result,
            } => {
                let parsed: PairClaimResult = serde_json::from_value(result).map_err(|err| {
                    LinkClientError::UnexpectedResponse(format!("invalid pair.claim result: {err}"))
                })?;
                return Ok(parsed);
            }
            JsonRpcMessage::Error { id, error }
                if id.is_none() || id == Some(JsonRpcId::Number(1)) =>
            {
                if is_unsupported_protocol(&error) {
                    return Err(LinkClientError::UnsupportedProtocol(error.message));
                }
                return Err(LinkClientError::GatewayError {
                    code: error.code,
                    message: error.message,
                });
            }
            JsonRpcMessage::Notification { .. } => {
                // Ignore any unsolicited notifications while awaiting the pair.claim response.
            }
            JsonRpcMessage::Request { .. } => {
                return Err(LinkClientError::UnexpectedResponse(
                    "gateway sent a request instead of a pair.claim response".to_owned(),
                ));
            }
            JsonRpcMessage::Response { .. } | JsonRpcMessage::Error { .. } => {
                return Err(LinkClientError::UnexpectedResponse(
                    "gateway replied with a mismatched JSON-RPC id during pair.claim".to_owned(),
                ));
            }
        }
    }
}

async fn notify_gateway_unpair(record: &PairingRecord, secret_key: &RunnerSecretKey) -> bool {
    let endpoint = match LinkEndpoint::bind_on(
        **secret_key,
        relay_choice_for(&record.gateway),
        true,
        bind_addr_for(&record.gateway),
    )
    .await
    {
        Ok(endpoint) => endpoint,
        Err(_) => return false,
    };

    let notified = timeout(UNPAIR_TIMEOUT, async {
        let conn = endpoint.dial(&record.gateway).await.ok()?;
        let (mut send, recv) = conn.open().await.ok()?;
        let mut reader = BufReader::new(recv);

        let request = JsonRpcMessage::request(
            1u64,
            METHOD_RUNNER_UNPAIR,
            &UnpairParams {
                runner_id: record.runner_id.clone(),
            },
        )
        .ok()?;
        write_frame(&mut send, &request).await.ok()?;

        loop {
            match read_frame(&mut reader).await.ok()? {
                Some(JsonRpcMessage::Response {
                    id: JsonRpcId::Number(1),
                    ..
                }) => {
                    return Some(true);
                }
                Some(JsonRpcMessage::Error { id, .. })
                    if id.is_none() || id == Some(JsonRpcId::Number(1)) =>
                {
                    return Some(false);
                }
                Some(JsonRpcMessage::Notification { .. }) => {}
                _ => return Some(false),
            }
        }
    })
    .await
    .ok()
    .flatten()
    .unwrap_or(false);

    close_endpoint_bounded(endpoint).await;
    notified
}

#[allow(clippy::too_many_arguments)]
async fn run_connection_session(
    data_dir: &Path,
    key_store: &KeyStore,
    mut pairing: PairingRecord,
    secret_key: RunnerSecretKey,
    status: &Arc<RwLock<LinkSnapshot>>,
    reload_rx: &mut watch::Receiver<u64>,
    shutdown_rx: &mut watch::Receiver<bool>,
    session_manager: &Arc<SessionManager>,
    link_handle: &LinkHandle,
) -> SessionOutcome {
    let endpoint = tokio::select! {
        _ = wait_for_shutdown(shutdown_rx) => return SessionOutcome::Shutdown,
        _ = wait_for_reload(reload_rx) => return SessionOutcome::Reload,
        res = LinkEndpoint::bind_on(
            *secret_key,
            relay_choice_for(&pairing.gateway),
            true,
            bind_addr_for(&pairing.gateway),
        ) => match res {
            Ok(endpoint) => endpoint,
            Err(err) => {
                return SessionOutcome::Disconnected {
                    was_connected: false,
                    error: err.to_string(),
                };
            }
        }
    };

    let outcome = drive_endpoint_session(
        data_dir,
        key_store,
        &endpoint,
        &mut pairing,
        &secret_key,
        status,
        reload_rx,
        shutdown_rx,
        session_manager,
        link_handle,
    )
    .await;

    close_endpoint_bounded(endpoint).await;
    outcome
}

#[allow(clippy::too_many_arguments)]
async fn drive_endpoint_session(
    data_dir: &Path,
    key_store: &KeyStore,
    endpoint: &LinkEndpoint,
    pairing: &mut PairingRecord,
    active_secret: &RunnerSecretKey,
    status: &Arc<RwLock<LinkSnapshot>>,
    reload_rx: &mut watch::Receiver<u64>,
    shutdown_rx: &mut watch::Receiver<bool>,
    session_manager: &Arc<SessionManager>,
    link_handle: &LinkHandle,
) -> SessionOutcome {
    let conn = tokio::select! {
        _ = wait_for_shutdown(shutdown_rx) => return SessionOutcome::Shutdown,
        _ = wait_for_reload(reload_rx) => return SessionOutcome::Reload,
        res = timeout(CONNECT_TIMEOUT, endpoint.dial(&pairing.gateway)) => match res {
            Ok(Ok(conn)) => conn,
            Ok(Err(LinkError::Refused)) => {
                return wipe_if_current_session(
                    data_dir,
                    key_store,
                    active_secret,
                    &pairing.gateway.id,
                )
                .await;
            }
            Ok(Err(err)) => {
                return SessionOutcome::Disconnected {
                    was_connected: false,
                    error: err.to_string(),
                };
            }
            Err(_) => {
                return SessionOutcome::Disconnected {
                    was_connected: false,
                    error: format!("connect timed out after {} seconds", CONNECT_TIMEOUT.as_secs()),
                };
            }
        }
    };

    let (mut send, recv) = tokio::select! {
        _ = wait_for_shutdown(shutdown_rx) => return SessionOutcome::Shutdown,
        _ = wait_for_reload(reload_rx) => return SessionOutcome::Reload,
        res = timeout(CONNECT_TIMEOUT, conn.open()) => match res {
            Ok(Ok(streams)) => streams,
            Ok(Err(LinkError::Refused)) => {
                return wipe_if_current_session(
                    data_dir,
                    key_store,
                    active_secret,
                    &pairing.gateway.id,
                )
                .await;
            }
            Ok(Err(err)) => {
                return SessionOutcome::Disconnected {
                    was_connected: false,
                    error: err.to_string(),
                };
            }
            Err(_) => {
                return SessionOutcome::Disconnected {
                    was_connected: false,
                    error: format!("opening stream timed out after {} seconds", CONNECT_TIMEOUT.as_secs()),
                };
            }
        }
    };

    // Dedicated frame reader task ensures `read_frame` is never cancelled mid-line by
    // `tokio::select!`.
    let (mut frame_rx, reader_task) = spawn_frame_reader(recv);

    let outcome = run_stream_protocol(
        data_dir,
        key_store,
        &conn,
        &mut send,
        &mut frame_rx,
        pairing,
        active_secret,
        status,
        reload_rx,
        shutdown_rx,
        session_manager,
        link_handle,
    )
    .await;

    reader_task.abort();
    drop(send);
    drop(conn);
    outcome
}

#[allow(clippy::too_many_arguments)]
async fn run_stream_protocol(
    data_dir: &Path,
    key_store: &KeyStore,
    conn: &LinkConnection,
    send: &mut factory_link::SendStream,
    frame_rx: &mut mpsc::Receiver<FrameEvent>,
    pairing: &mut PairingRecord,
    active_secret: &RunnerSecretKey,
    status: &Arc<RwLock<LinkSnapshot>>,
    reload_rx: &mut watch::Receiver<u64>,
    shutdown_rx: &mut watch::Receiver<bool>,
    session_manager: &Arc<SessionManager>,
    link_handle: &LinkHandle,
) -> SessionOutcome {
    let initial_capacity = compute_effective_capacity(data_dir);
    let initial_telemetry = session_manager.telemetry().await;
    let held_sessions = session_manager.held_sessions().await;
    let hello = HelloParams {
        runner_id: pairing.runner_id.clone(),
        runner_name: pairing.runner_name.clone(),
        version: RUNNER_VERSION.to_owned(),
        platform: host_platform().to_owned(),
        arch: host_arch().to_owned(),
        protocol_versions: vec![PROTOCOL_VERSION],
        capacity: initial_capacity,
        capabilities: Some(vec![
            CAPABILITY_SESSIONS_V1.to_owned(),
            CAPABILITY_MCP_SHIM_V1.to_owned(),
        ]),
        engine_available: Some(initial_telemetry.engine_available),
        held_sessions: Some(held_sessions),
    };
    let hello_msg = match JsonRpcMessage::request(1u64, METHOD_HELLO, &hello) {
        Ok(msg) => msg,
        Err(err) => {
            return SessionOutcome::Disconnected {
                was_connected: false,
                error: err.to_string(),
            };
        }
    };
    if let Err(err) = write_frame(send, &hello_msg).await {
        return classify_stream_disconnect(
            data_dir,
            key_store,
            active_secret,
            &pairing.gateway.id,
            conn,
            false,
            err.to_string(),
        )
        .await;
    }

    // Wait for `welcome` response to `hello` (id = 1).
    let hello_deadline = tokio::time::sleep(HELLO_TIMEOUT);
    tokio::pin!(hello_deadline);

    let welcome = loop {
        tokio::select! {
            _ = wait_for_shutdown(shutdown_rx) => return SessionOutcome::Shutdown,
            _ = wait_for_reload(reload_rx) => return SessionOutcome::Reload,
            _ = &mut hello_deadline => {
                return SessionOutcome::Disconnected {
                    was_connected: false,
                    error: format!("hello handshake timed out after {} seconds", HELLO_TIMEOUT.as_secs()),
                };
            }
            event = frame_rx.recv() => match event {
                Some(FrameEvent::Message(JsonRpcMessage::Response {
                    id: JsonRpcId::Number(1),
                    result,
                })) => {
                    match serde_json::from_value::<WelcomeResult>(result) {
                        Ok(welcome) => break welcome,
                        Err(err) => {
                            return SessionOutcome::Disconnected {
                                was_connected: false,
                                error: format!("invalid welcome response: {err}"),
                            };
                        }
                    }
                }
                Some(FrameEvent::Message(JsonRpcMessage::Error { id, error }))
                    if id.is_none() || id == Some(JsonRpcId::Number(1)) =>
                {
                    if is_unsupported_protocol(&error) {
                        return SessionOutcome::UpdateRequired(error.message);
                    }
                    return SessionOutcome::Disconnected {
                        was_connected: false,
                        error: format!("gateway rejected hello ({}): {}", error.code, error.message),
                    };
                }
                Some(FrameEvent::Message(JsonRpcMessage::Notification { method, params })) => {
                    if method == METHOD_RUNNER_UNPAIRED {
                        return wipe_if_current_session(
                            data_dir,
                            key_store,
                            active_secret,
                            &pairing.gateway.id,
                        )
                        .await;
                    }
                    if method == METHOD_PAIRING_UPDATED {
                        apply_pairing_updated(
                            data_dir,
                            key_store,
                            active_secret,
                            pairing,
                            status,
                            params,
                        )
                        .await;
                    } else if method == METHOD_GATEWAY_RELAY_UPDATED {
                        apply_gateway_relay_updated(
                            data_dir,
                            key_store,
                            active_secret,
                            pairing,
                            status,
                            params,
                        )
                        .await;
                    }
                }
                Some(FrameEvent::Message(JsonRpcMessage::Request { id, method, .. })) => {
                    let reply = JsonRpcMessage::error(
                        Some(id),
                        ERR_METHOD_NOT_FOUND,
                        format!("Method not found: {method}"),
                        None,
                    );
                    if let Err(err) = write_frame(send, &reply).await {
                        return classify_stream_disconnect(
                            data_dir,
                            key_store,
                            active_secret,
                            &pairing.gateway.id,
                            conn,
                            false,
                            err.to_string(),
                        )
                        .await;
                    }
                }
                Some(FrameEvent::Message(_)) => {}
                Some(FrameEvent::Eof) | None => {
                    return classify_stream_disconnect(
                        data_dir,
                        key_store,
                        active_secret,
                        &pairing.gateway.id,
                        conn,
                        false,
                        "gateway closed stream during hello".to_owned(),
                    )
                    .await;
                }
                Some(FrameEvent::Error(err)) => {
                    return classify_stream_disconnect(
                        data_dir,
                        key_store,
                        active_secret,
                        &pairing.gateway.id,
                        conn,
                        false,
                        err.to_string(),
                    )
                    .await;
                }
            }
        }
    };

    if welcome.protocol_version != PROTOCOL_VERSION {
        return SessionOutcome::UpdateRequired(format!(
            "gateway selected unsupported protocol version {}",
            welcome.protocol_version
        ));
    }

    // When reconciling a provisional `PendingClaim` pairing, require an authoritative `runnerId`
    // from `welcome` before promoting out of `PendingClaim`; never synthesize one from the public
    // key (which could diverge from the gateway-assigned ID).
    let mut changed = false;
    let mut save_error = None;
    if pairing.runner_id.trim().is_empty() {
        if let Some(authoritative_id) = welcome
            .runner_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            pairing.runner_id = authoritative_id.to_owned();
            if welcome.pairing_state != pairing.state {
                pairing.state = welcome.pairing_state;
            }
            changed = true;
        } else {
            save_error = Some(
                "gateway welcome omitted authoritative runnerId; pairing claim remains pending"
                    .to_owned(),
            );
        }
    } else if welcome.pairing_state != pairing.state {
        pairing.state = welcome.pairing_state;
        changed = true;
    }
    if let Some(next_addr) = welcome.gateway_addr
        && next_addr.id == pairing.gateway.id
        && (!next_addr.direct.is_empty() || next_addr.relay.is_some())
        && next_addr
            .relay
            .as_deref()
            .is_none_or(|url| validate_relay_url(url).is_ok())
        && next_addr != pairing.gateway
    {
        pairing.gateway = next_addr;
        changed = true;
    }
    if changed
        && let Err(err) = save_pairing_locked(data_dir, key_store, active_secret, pairing).await
    {
        save_error = Some(err);
    }

    let Some((first_heartbeat_at, heartbeat_interval, heartbeat_ack_timeout)) =
        checked_heartbeat_schedule(Instant::now(), welcome.heartbeat_interval_secs)
    else {
        return SessionOutcome::Disconnected {
            was_connected: false,
            error: format!(
                "gateway returned unrepresentable heartbeat interval {} seconds",
                welcome.heartbeat_interval_secs
            ),
        };
    };

    {
        let mut guard = status.write().await;
        guard.state = LinkState::Connected;
        guard.path = conn.path().map(path_kind_str);
        guard.capacity = Some(initial_capacity);
        guard.last_error = save_error;
        guard.pairing_state = Some(pairing.state);
        guard.running_sessions = initial_telemetry.running_sessions;
        guard.engine_available = Some(initial_telemetry.engine_available);
    }

    // Apply bumped readoption epochs from `welcome.readoptedSessions` BEFORE attaching
    // `link_handle` so `flusher_task` and subsequent RPCs immediately use the bumped epoch.
    if let Some(readopted) = welcome.readopted_sessions.as_deref() {
        session_manager.apply_readopted_sessions(readopted);
    }

    // Activate duplex multiplexing on `link_handle`; guaranteed to detach on any return path.
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<OutboundFrame>(OUTBOUND_QUEUE_CAPACITY);
    link_handle.attach(outbound_tx.clone());
    let _detach_guard = LinkDetachGuard {
        handle: link_handle.clone(),
    };

    let mut telemetry_rx = session_manager.subscribe_telemetry();
    let _ = telemetry_rx.borrow_and_update();

    let mut heartbeat_ticker = interval_at(first_heartbeat_at, heartbeat_interval);
    heartbeat_ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);

    let mut next_request_id: u64 = 2;
    let mut pending_heartbeats: BTreeMap<u64, Instant> = BTreeMap::new();
    let mut pending_calls: HashMap<u64, oneshot::Sender<Result<serde_json::Value, LinkCallError>>> =
        HashMap::new();

    loop {
        let earliest_deadline = pending_heartbeats
            .values()
            .copied()
            .min()
            .and_then(|sent| sent.checked_add(heartbeat_ack_timeout));

        tokio::select! {
            _ = wait_for_shutdown(shutdown_rx) => return SessionOutcome::Shutdown,
            Ok(()) = telemetry_rx.changed() => {
                let live = *telemetry_rx.borrow_and_update();
                let mut guard = status.write().await;
                guard.running_sessions = live.running_sessions;
                guard.engine_available = Some(live.engine_available);
            }
            _ = sleep_until_deadline(earliest_deadline), if earliest_deadline.is_some() => {
                return SessionOutcome::Disconnected {
                    was_connected: true,
                    error: format!(
                        "gateway did not acknowledge heartbeat within {} seconds",
                        heartbeat_ack_timeout.as_secs()
                    ),
                };
            }
            _ = wait_for_reload(reload_rx) => {
                // Re-read pairing.json and key store together under `pairing.lock`: reconnect/idle
                // if identity or pairing changed, otherwise push updated settings/capacity now.
                let (disk_pairing, disk_key) =
                    match load_pairing_and_key_locked(data_dir, key_store).await {
                        Ok(Some(pair)) => pair,
                        Ok(None) | Err(_) => return SessionOutcome::Reload,
                    };
                if *disk_key != **active_secret
                    || disk_pairing.runner_id != pairing.runner_id
                    || disk_pairing.runner_name != pairing.runner_name
                    || disk_pairing.gateway != pairing.gateway
                {
                    return SessionOutcome::Reload;
                }
                pairing.state = disk_pairing.state;
                let updated_capacity = compute_effective_capacity(data_dir);
                let telemetry = session_manager.telemetry().await;
                let path = conn.path().map(path_kind_str);
                {
                    let mut guard = status.write().await;
                    guard.capacity = Some(updated_capacity);
                    guard.path = path.clone();
                    guard.pairing_state = Some(pairing.state);
                    guard.running_sessions = telemetry.running_sessions;
                    guard.engine_available = Some(telemetry.engine_available);
                }
                if pending_heartbeats.len() >= MAX_PENDING_HEARTBEATS {
                    return SessionOutcome::Disconnected {
                        was_connected: true,
                        error: "gateway stopped acknowledging heartbeats".to_owned(),
                    };
                }
                let req_id = alloc_request_id(
                    &mut next_request_id,
                    &pending_heartbeats,
                    &pending_calls,
                );
                if let Err(err) =
                    send_heartbeat(send, req_id, updated_capacity, path, telemetry).await
                {
                    return classify_stream_disconnect(
                        data_dir,
                        key_store,
                        active_secret,
                        &pairing.gateway.id,
                        conn,
                        true,
                        err.to_string(),
                    )
                    .await;
                }
                pending_heartbeats.insert(req_id, Instant::now());
            }
            _ = heartbeat_ticker.tick() => {
                if pending_heartbeats.len() >= MAX_PENDING_HEARTBEATS {
                    return SessionOutcome::Disconnected {
                        was_connected: true,
                        error: "gateway stopped acknowledging heartbeats".to_owned(),
                    };
                }
                let cap = compute_effective_capacity(data_dir);
                let telemetry = session_manager.telemetry().await;
                let path = conn.path().map(path_kind_str);
                let req_id = alloc_request_id(
                    &mut next_request_id,
                    &pending_heartbeats,
                    &pending_calls,
                );
                if let Err(err) =
                    send_heartbeat(send, req_id, cap, path.clone(), telemetry).await
                {
                    return classify_stream_disconnect(
                        data_dir,
                        key_store,
                        active_secret,
                        &pairing.gateway.id,
                        conn,
                        true,
                        err.to_string(),
                    )
                    .await;
                }
                pending_heartbeats.insert(req_id, Instant::now());
                let mut guard = status.write().await;
                guard.capacity = Some(cap);
                guard.path = path;
                guard.running_sessions = telemetry.running_sessions;
                guard.engine_available = Some(telemetry.engine_available);
            }
            Some(outbound) = outbound_rx.recv() => {
                match outbound {
                    OutboundFrame::Request { method, params, reply } => {
                        let req_id = alloc_request_id(
                            &mut next_request_id,
                            &pending_heartbeats,
                            &pending_calls,
                        );
                        let msg = JsonRpcMessage::Request {
                            id: JsonRpcId::Number(req_id),
                            method,
                            params,
                        };
                        if let Err(err) = write_frame(send, &msg).await {
                            let _ = reply.send(Err(LinkCallError::Disconnected));
                            return classify_stream_disconnect(
                                data_dir,
                                key_store,
                                active_secret,
                                &pairing.gateway.id,
                                conn,
                                true,
                                err.to_string(),
                            )
                            .await;
                        }
                        pending_calls.insert(req_id, reply);
                    }
                    OutboundFrame::Raw(msg) => {
                        if let Err(err) = write_frame(send, &msg).await {
                            return classify_stream_disconnect(
                                data_dir,
                                key_store,
                                active_secret,
                                &pairing.gateway.id,
                                conn,
                                true,
                                err.to_string(),
                            )
                            .await;
                        }
                    }
                }
            }
            event = frame_rx.recv() => match event {
                Some(FrameEvent::Message(msg)) => match msg {
                    JsonRpcMessage::Response { id, result } => {
                        if let JsonRpcId::Number(num) = id {
                            if pending_heartbeats.remove(&num).is_some() {
                                let hb_res = if result.is_null() {
                                    Ok(HeartbeatResult::default())
                                } else {
                                    serde_json::from_value::<HeartbeatResult>(result)
                                };
                                if let Ok(hb) = hb_res
                                    && let Some(new_state) = hb.pairing_state
                                    && new_state != pairing.state
                                {
                                    pairing.state = new_state;
                                    let _ = save_pairing_locked(
                                        data_dir,
                                        key_store,
                                        active_secret,
                                        pairing,
                                    )
                                    .await;
                                }
                                let mut guard = status.write().await;
                                guard.last_heartbeat_at = Some(now_rfc3339());
                                guard.path = conn.path().map(path_kind_str);
                                guard.pairing_state = Some(pairing.state);
                            } else if let Some(reply_tx) = pending_calls.remove(&num) {
                                let _ = reply_tx.send(Ok(result));
                            }
                        }
                    }
                    JsonRpcMessage::Error { id, error } => {
                        if let Some(JsonRpcId::Number(num)) = id {
                            if let Some(reply_tx) = pending_calls.remove(&num) {
                                let _ = reply_tx.send(Err(LinkCallError::Rpc {
                                    code: error.code,
                                    message: error.message.clone(),
                                    data: error.data.clone(),
                                }));
                                if is_unsupported_protocol(&error) {
                                    return SessionOutcome::UpdateRequired(error.message);
                                }
                                continue;
                            }
                            pending_heartbeats.remove(&num);
                        }
                        if is_unsupported_protocol(&error) {
                            return SessionOutcome::UpdateRequired(error.message);
                        }
                        let mut guard = status.write().await;
                        guard.last_error = Some(format!(
                            "gateway error ({}): {}",
                            error.code, error.message
                        ));
                    }
                    JsonRpcMessage::Notification { method, params } => {
                        if method == METHOD_RUNNER_UNPAIRED {
                            return wipe_if_current_session(
                                data_dir,
                                key_store,
                                active_secret,
                                &pairing.gateway.id,
                            )
                            .await;
                        }
                        if method == METHOD_PAIRING_UPDATED {
                            apply_pairing_updated(
                                data_dir,
                                key_store,
                                active_secret,
                                pairing,
                                status,
                                params,
                            )
                            .await;
                        } else if method == METHOD_GATEWAY_RELAY_UPDATED {
                            apply_gateway_relay_updated(
                                data_dir,
                                key_store,
                                active_secret,
                                pairing,
                                status,
                                params,
                            )
                            .await;
                        } else if method == METHOD_TOKEN_ROTATED
                            && let Ok(rot) = serde_json::from_value::<TokenRotatedParams>(params)
                            && rot.kind == TokenRotatedKind::Copilot
                        {
                            // Detach from stream teardown so an already-received rotation finishes.
                            let mgr = Arc::clone(session_manager);
                            tokio::spawn(async move {
                                mgr.handle_token_rotated().await;
                            });
                        }
                    }
                    JsonRpcMessage::Request { id, method, params } => {
                        // Dispatch detached from stream teardown so already-received state-mutating
                        // RPCs (`lease.offer`, `lease.revoke`, `question.answer`) always finish
                        // applying even if the QUIC stream drops immediately afterward, while
                        // never blocking the frame reader loop.
                        let mgr = Arc::clone(session_manager);
                        let handle = link_handle.clone();
                        let reply_tx = outbound_tx.clone();
                        tokio::spawn(async move {
                            let reply =
                                dispatch_inbound_request(id, method, params, mgr, handle).await;
                            let _ = timeout(
                                Duration::from_secs(5),
                                reply_tx.send(OutboundFrame::Raw(reply)),
                            )
                            .await;
                        });
                    }
                },
                Some(FrameEvent::Eof) | None => {
                    return classify_stream_disconnect(
                        data_dir,
                        key_store,
                        active_secret,
                        &pairing.gateway.id,
                        conn,
                        true,
                        "gateway closed the link".to_owned(),
                    )
                    .await;
                }
                Some(FrameEvent::Error(err)) => {
                    return classify_stream_disconnect(
                        data_dir,
                        key_store,
                        active_secret,
                        &pairing.gateway.id,
                        conn,
                        true,
                        err.to_string(),
                    )
                    .await;
                }
            }
        }
    }
}

fn alloc_request_id(
    next_request_id: &mut u64,
    pending_heartbeats: &BTreeMap<u64, Instant>,
    pending_calls: &HashMap<u64, oneshot::Sender<Result<serde_json::Value, LinkCallError>>>,
) -> u64 {
    loop {
        let id = *next_request_id;
        *next_request_id = next_request_id.wrapping_add(1).max(2);
        if !pending_heartbeats.contains_key(&id) && !pending_calls.contains_key(&id) {
            return id;
        }
    }
}

async fn dispatch_inbound_request(
    id: JsonRpcId,
    method: String,
    params: serde_json::Value,
    session_manager: Arc<SessionManager>,
    link_handle: LinkHandle,
) -> JsonRpcMessage {
    match method.as_str() {
        METHOD_LEASE_OFFER => match serde_json::from_value::<LeaseOfferParams>(params) {
            Ok(offer) => {
                let res = session_manager.handle_lease_offer(offer, link_handle).await;
                JsonRpcMessage::response(id.clone(), &res).unwrap_or_else(|err| {
                    JsonRpcMessage::error(
                        Some(id),
                        crate::protocol::ERR_INTERNAL_ERROR,
                        err.to_string(),
                        None,
                    )
                })
            }
            Err(err) => JsonRpcMessage::error(
                Some(id),
                ERR_INVALID_PARAMS,
                format!("Invalid lease.offer params: {err}"),
                None,
            ),
        },
        METHOD_LEASE_REVOKE => match serde_json::from_value::<LeaseRevokeParams>(params) {
            Ok(revoke) => {
                session_manager.handle_lease_revoke(revoke).await;
                JsonRpcMessage::response(id.clone(), &OkResult { ok: true }).unwrap_or_else(|err| {
                    JsonRpcMessage::error(
                        Some(id),
                        crate::protocol::ERR_INTERNAL_ERROR,
                        err.to_string(),
                        None,
                    )
                })
            }
            Err(err) => JsonRpcMessage::error(
                Some(id),
                ERR_INVALID_PARAMS,
                format!("Invalid lease.revoke params: {err}"),
                None,
            ),
        },
        METHOD_QUESTION_ANSWER => match serde_json::from_value::<QuestionAnswerParams>(params) {
            Ok(answer) => {
                session_manager.handle_question_answer(answer).await;
                JsonRpcMessage::response(id.clone(), &OkResult { ok: true }).unwrap_or_else(|err| {
                    JsonRpcMessage::error(
                        Some(id),
                        crate::protocol::ERR_INTERNAL_ERROR,
                        err.to_string(),
                        None,
                    )
                })
            }
            Err(err) => JsonRpcMessage::error(
                Some(id),
                ERR_INVALID_PARAMS,
                format!("Invalid question.answer params: {err}"),
                None,
            ),
        },
        _ => JsonRpcMessage::error(
            Some(id),
            ERR_METHOD_NOT_FOUND,
            format!("Method not found: {method}"),
            None,
        ),
    }
}

fn checked_heartbeat_schedule(
    now: Instant,
    raw_interval_secs: u64,
) -> Option<(Instant, Duration, Duration)> {
    let clamped = raw_interval_secs.max(1);
    if clamped > MAX_HEARTBEAT_INTERVAL_SECS {
        return None;
    }
    let interval = Duration::from_secs(clamped);
    let first_tick = now.checked_add(interval)?;
    let ack_timeout = Duration::from_secs(clamped.clamp(
        MIN_HEARTBEAT_ACK_TIMEOUT_SECS,
        MAX_HEARTBEAT_ACK_TIMEOUT_SECS,
    ));
    Some((first_tick, interval, ack_timeout))
}

async fn sleep_until_deadline(deadline: Option<Instant>) {
    match deadline {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

async fn send_heartbeat(
    send: &mut factory_link::SendStream,
    id: u64,
    capacity: u32,
    path: Option<String>,
    telemetry: RunnerTelemetry,
) -> Result<(), ProtocolError> {
    let request = JsonRpcMessage::request(
        id,
        METHOD_HEARTBEAT,
        &HeartbeatParams {
            capacity,
            running_sessions: Some(telemetry.running_sessions),
            parked_sessions: Some(telemetry.parked_sessions),
            path,
            engine_available: Some(telemetry.engine_available),
        },
    )?;
    write_frame(send, &request).await
}

async fn save_pairing_locked(
    data_dir: &Path,
    key_store: &KeyStore,
    active_secret: &RunnerSecretKey,
    pairing: &PairingRecord,
) -> Result<(), String> {
    let _lock = acquire_pairing_lock(data_dir)
        .await
        .map_err(|err| err.to_string())?;
    let dir = data_dir.to_path_buf();
    let ks = key_store.clone();
    let expected_key = active_secret.clone();
    let updated = pairing.clone();
    tokio::task::spawn_blocking(move || {
        // Verify the active session's key is still the stored key before mutating `pairing.json`
        // so a delayed update from a stale connection cannot overwrite a replacement pairing.
        let key_matches =
            matches!(ks.load(), Ok(Some((disk_key, _))) if *disk_key == *expected_key);
        if !key_matches {
            return Ok(());
        }
        match PairingRecord::load(&dir) {
            Ok(Some(existing))
                if existing.gateway.id == updated.gateway.id
                    && (existing.runner_id == updated.runner_id
                        || existing.state == PairingState::PendingClaim) =>
            {
                updated.save(&dir).map_err(|err| err.to_string())
            }
            Ok(_) => Ok(()),
            Err(_) => updated.save(&dir).map_err(|err| err.to_string()),
        }
    })
    .await
    .map_err(|_| "pairing save task panicked".to_owned())?
}

async fn apply_pairing_updated(
    data_dir: &Path,
    key_store: &KeyStore,
    active_secret: &RunnerSecretKey,
    pairing: &mut PairingRecord,
    status: &Arc<RwLock<LinkSnapshot>>,
    params: serde_json::Value,
) {
    let Ok(updated) = serde_json::from_value::<PairingUpdatedParams>(params) else {
        return;
    };
    if updated.state != pairing.state {
        pairing.state = updated.state;
        if let Err(err) = save_pairing_locked(data_dir, key_store, active_secret, pairing).await {
            let mut guard = status.write().await;
            guard.last_error = Some(err);
        }
    }
    let mut guard = status.write().await;
    guard.pairing_state = Some(pairing.state);
}

async fn apply_gateway_relay_updated(
    data_dir: &Path,
    key_store: &KeyStore,
    active_secret: &RunnerSecretKey,
    pairing: &mut PairingRecord,
    status: &Arc<RwLock<LinkSnapshot>>,
    params: serde_json::Value,
) {
    let Ok(updated) = serde_json::from_value::<GatewayRelayUpdatedParams>(params) else {
        return;
    };
    if let Some(ref relay) = updated.relay
        && validate_relay_url(relay).is_err()
    {
        return;
    }
    if updated.relay.is_none() && pairing.gateway.direct.is_empty() {
        return;
    }
    if updated.relay != pairing.gateway.relay {
        pairing.gateway.relay = updated.relay;
        if let Err(err) = save_pairing_locked(data_dir, key_store, active_secret, pairing).await {
            let mut guard = status.write().await;
            guard.last_error = Some(err);
        }
    }
}

fn spawn_frame_reader(recv: RecvStream) -> (mpsc::Receiver<FrameEvent>, JoinHandle<()>) {
    let (tx, rx) = mpsc::channel(16);
    let handle = tokio::spawn(async move {
        let mut reader = BufReader::new(recv);
        loop {
            let event = match read_frame(&mut reader).await {
                Ok(Some(msg)) => FrameEvent::Message(msg),
                Ok(None) => FrameEvent::Eof,
                Err(err) => FrameEvent::Error(err),
            };
            let is_terminal = !matches!(event, FrameEvent::Message(_));
            if tx.send(event).await.is_err() || is_terminal {
                break;
            }
        }
    });
    (rx, handle)
}

async fn classify_stream_disconnect(
    data_dir: &Path,
    key_store: &KeyStore,
    active_secret: &RunnerSecretKey,
    expected_gateway_id: &str,
    conn: &LinkConnection,
    was_connected: bool,
    fallback_error: String,
) -> SessionOutcome {
    if check_if_refused(conn).await {
        return wipe_if_current_session(data_dir, key_store, active_secret, expected_gateway_id)
            .await;
    }
    SessionOutcome::Disconnected {
        was_connected,
        error: fallback_error,
    }
}

async fn map_stream_error(conn: &LinkConnection, err: ProtocolError) -> LinkClientError {
    if check_if_refused(conn).await {
        return LinkClientError::Link(LinkError::Refused);
    }
    LinkClientError::Protocol(err)
}

/// Checks whether the underlying QUIC connection was closed by the peer with `NOT_ALLOWED`
/// ([`LinkError::Refused`]). Called only after the single bidirectional stream has already ended.
async fn check_if_refused(conn: &LinkConnection) -> bool {
    matches!(
        timeout(REFUSAL_PROBE_TIMEOUT, conn.accept_stream()).await,
        Ok(Err(LinkError::Refused))
    )
}

async fn close_endpoint_bounded(endpoint: LinkEndpoint) {
    let _ = timeout(ENDPOINT_CLOSE_TIMEOUT, endpoint.close()).await;
}

async fn load_pairing_and_key_locked(
    data_dir: &Path,
    key_store: &KeyStore,
) -> Result<Option<(PairingRecord, RunnerSecretKey)>, (String, Option<PairingState>)> {
    let _lock = acquire_pairing_lock(data_dir)
        .await
        .map_err(|err| (err.to_string(), None))?;
    let dir = data_dir.to_path_buf();
    let ks = key_store.clone();
    tokio::task::spawn_blocking(move || {
        let pairing = match PairingRecord::load(&dir) {
            Ok(Some(record)) => record,
            Ok(None) => return Ok(None),
            Err(err) => return Err((err.to_string(), None)),
        };
        let key = match ks.load() {
            Ok(Some((key, _backend))) => key,
            Ok(None) => {
                return Err((
                    LinkClientError::MissingRunnerKey.to_string(),
                    Some(pairing.state),
                ));
            }
            Err(err) => return Err((err.to_string(), Some(pairing.state))),
        };
        Ok(Some((pairing, key)))
    })
    .await
    .map_err(|_| ("pairing load task panicked".to_owned(), None))?
}

async fn acquire_pairing_lock(data_dir: &Path) -> Result<std::fs::File, LinkClientError> {
    let lock_path = data_dir.join(PAIRING_LOCK_FILE);
    tokio::task::spawn_blocking(move || atomic::acquire_lock(&lock_path))
        .await
        .map_err(|_| LinkClientError::Lock(std::io::Error::other("pairing lock task panicked")))?
        .map_err(LinkClientError::Lock)
}

async fn wipe_if_current_session(
    data_dir: &Path,
    key_store: &KeyStore,
    active_secret: &RunnerSecretKey,
    expected_gateway_id: &str,
) -> SessionOutcome {
    match wipe_local_pairing(data_dir, key_store, active_secret, expected_gateway_id).await {
        WipeResult::Wiped(cleanup_error) => SessionOutcome::Unpaired(cleanup_error),
        WipeResult::StaleSession => SessionOutcome::Reload,
    }
}

enum WipeResult {
    Wiped(Option<String>),
    StaleSession,
}

async fn wipe_local_pairing(
    data_dir: &Path,
    key_store: &KeyStore,
    active_secret: &RunnerSecretKey,
    expected_gateway_id: &str,
) -> WipeResult {
    let _lock = match acquire_pairing_lock(data_dir).await {
        Ok(lock) => lock,
        Err(err) => return WipeResult::Wiped(Some(err.to_string())),
    };
    let dir = data_dir.to_path_buf();
    let ks = key_store.clone();
    let expected_key = active_secret.clone();
    let expected_gw = expected_gateway_id.to_owned();
    match tokio::task::spawn_blocking(move || {
        // Guard against a late revocation from an older session after unpair + re-pair: if the
        // stored key or pairing gateway has already been replaced, leave the replacement intact.
        match ks.load() {
            Ok(Some((disk_key, _))) if *disk_key != *expected_key => {
                return WipeResult::StaleSession;
            }
            Ok(None) => {
                if let Ok(Some(existing)) = PairingRecord::load(&dir)
                    && existing.gateway.id != expected_gw
                {
                    return WipeResult::StaleSession;
                }
            }
            _ => {}
        }
        if let Ok(Some(existing)) = PairingRecord::load(&dir)
            && existing.gateway.id != expected_gw
        {
            return WipeResult::StaleSession;
        }
        let pairing_err = PairingRecord::remove(&dir).err();
        let key_err = ks.delete().err();
        let err = match (pairing_err, key_err) {
            (None, None) => None,
            (Some(p), None) => Some(p.to_string()),
            (None, Some(k)) => Some(k.to_string()),
            (Some(p), Some(k)) => Some(format!("{p}; {k}")),
        };
        WipeResult::Wiped(err)
    })
    .await
    {
        Ok(res) => res,
        Err(_) => WipeResult::Wiped(Some("pairing cleanup task panicked".to_owned())),
    }
}

fn compute_effective_capacity(data_dir: &Path) -> u32 {
    let settings = Settings::load(data_dir).unwrap_or_default();
    let resources = capacity::probe(data_dir);
    capacity::capacity(&settings, &resources)
}

fn relay_choice_for(gateway: &LinkAddr) -> RelayChoice {
    match &gateway.relay {
        Some(url) => RelayChoice::Url(url.clone()),
        None => RelayChoice::None,
    }
}

/// Binds on loopback alone when the gateway has no relay and only loopback direct addresses.
/// This avoids opening non-loopback UDP sockets (and Windows Firewall prompts) in local tests
/// and loopback deployments.
fn bind_addr_for(gateway: &LinkAddr) -> Option<SocketAddr> {
    if gateway.relay.is_some() || gateway.direct.is_empty() {
        return None;
    }
    if gateway
        .direct
        .iter()
        .all(|addr| addr.is_ipv4() && addr.ip().is_loopback())
    {
        return Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)));
    }
    if gateway
        .direct
        .iter()
        .all(|addr| addr.is_ipv6() && addr.ip().is_loopback())
    {
        return Some(SocketAddr::from((Ipv6Addr::LOCALHOST, 0)));
    }
    None
}

fn path_kind_str(kind: PathKind) -> String {
    match kind {
        PathKind::Direct => "direct".to_owned(),
        PathKind::Relay => "relay".to_owned(),
    }
}

fn is_unsupported_protocol(error: &JsonRpcErrorObject) -> bool {
    if error
        .message
        .to_ascii_uppercase()
        .contains("UNSUPPORTED_PROTOCOL")
    {
        return true;
    }
    if let Some(data) = &error.data {
        if data
            .get("code")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|code| code.eq_ignore_ascii_case("UNSUPPORTED_PROTOCOL"))
        {
            return true;
        }
        if data
            .as_str()
            .is_some_and(|text| text.eq_ignore_ascii_case("UNSUPPORTED_PROTOCOL"))
        {
            return true;
        }
    }
    false
}

fn sanitize_runner_name(raw: &str) -> Option<String> {
    let mut sanitized = String::new();
    let mut last_dash = false;

    for ch in raw.trim().chars() {
        if ch.is_control() {
            continue;
        }
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.') {
            sanitized.push(ch);
            last_dash = false;
        } else if (ch == '-' || ch.is_whitespace()) && !sanitized.is_empty() && !last_dash {
            sanitized.push('-');
            last_dash = true;
        }
        if sanitized.len() >= MAX_RUNNER_NAME_LEN {
            break;
        }
    }

    let trimmed = sanitized.trim_matches(|ch| matches!(ch, '-' | '.'));
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

async fn set_snapshot(status: &Arc<RwLock<LinkSnapshot>>, snapshot: LinkSnapshot) {
    *status.write().await = snapshot;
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

async fn wait_for_reload(reload_rx: &mut watch::Receiver<u64>) {
    if reload_rx.changed().await.is_ok() {
        let _ = *reload_rx.borrow_and_update();
    } else {
        std::future::pending::<()>().await;
    }
}

fn now_rfc3339() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format_unix_rfc3339(secs)
}

/// Formats Unix epoch seconds as an RFC 3339 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) using
/// Howard Hinnant's civil-from-days algorithm.
fn format_unix_rfc3339(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

#[cfg(test)]
mod tests;
