use std::{
    collections::HashMap,
    net::{Ipv4Addr, SocketAddr},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use factory_link::{LinkEndpoint, RelayChoice, generate_secret};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::{RwLock, watch},
    time::timeout,
};
use zeroize::Zeroizing;

use super::{CONTROL_FILE, ControlClient, ControlFile, ControlServer, ControlUnpairOutcome};
use crate::{
    keystore::{KeyStore, KeyringProbeError, OsKeyringAdapter, RunnerSecretKey},
    link_client::{LinkSnapshot, LinkState, UnpairOutcome},
    pairing::{PAIRING_VERSION, PairingRecord, PairingState},
    protocol::{JsonRpcMessage, METHOD_RUNNER_UNPAIR, read_frame, write_frame},
};

#[derive(Clone, Default)]
struct MemoryKeyring {
    entries: Arc<Mutex<HashMap<String, RunnerSecretKey>>>,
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
        self.entries.lock().unwrap().remove(account);
        Ok(())
    }
}

fn test_key_store(dir: &Path) -> KeyStore {
    KeyStore::with_adapter(dir, true, false, Box::new(MemoryKeyring::default()))
}

async fn raw_http_status(addr: SocketAddr, request: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.unwrap();
    let text = String::from_utf8(buf).unwrap();
    let status = text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("valid HTTP status line");
    (status, text)
}

#[tokio::test]
async fn rejects_missing_or_wrong_bearer_token_and_foreign_host() {
    let dir = tempfile::tempdir().unwrap();
    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, _reload_rx) = watch::channel(0u64);

    let server = ControlServer::start(
        dir.path().to_path_buf(),
        test_key_store(dir.path()),
        status,
        reload_tx,
    )
    .await
    .unwrap();
    let addr = server.addr();
    let cf = server.control_file();

    // Debug output must redact the bearer token.
    let debug = format!("{cf:?}");
    assert!(
        !debug.contains(&cf.token),
        "ControlFile Debug leaked bearer token: {debug}"
    );
    assert!(debug.contains("[REDACTED]"));

    // Missing Authorization header -> 401.
    let (code, _) = raw_http_status(
        addr,
        &format!("GET /control/status HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"),
    )
    .await;
    assert_eq!(code, 401);

    // Wrong bearer token (same length) -> 401.
    let mut wrong_token = cf.token.clone();
    let replacement = if wrong_token.starts_with('a') {
        'b'
    } else {
        'a'
    };
    wrong_token.replace_range(0..1, &replacement.to_string());
    let (code, _) = raw_http_status(
        addr,
        &format!(
            "GET /control/status HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {wrong_token}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(code, 401);

    // Wrong bearer token (different length) -> 401.
    let (code, _) = raw_http_status(
        addr,
        &format!(
            "GET /control/status HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer short\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(code, 401);

    // Non-Bearer scheme -> 401.
    let (code, _) = raw_http_status(
        addr,
        &format!(
            "GET /control/status HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Basic {}\r\nConnection: close\r\n\r\n",
            cf.token
        ),
    )
    .await;
    assert_eq!(code, 401);

    // Foreign Host header (even with valid bearer token) -> 403.
    let (code, _) = raw_http_status(
        addr,
        &format!(
            "GET /control/status HTTP/1.1\r\nHost: evil.example:{}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            addr.port(),
            cf.token
        ),
    )
    .await;
    assert_eq!(code, 403);

    // Loopback Host with mismatched port -> 403.
    let wrong_port = if addr.port() == 65535 {
        addr.port() - 1
    } else {
        addr.port() + 1
    };
    let (code, _) = raw_http_status(
        addr,
        &format!(
            "GET /control/status HTTP/1.1\r\nHost: 127.0.0.1:{wrong_port}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            cf.token
        ),
    )
    .await;
    assert_eq!(code, 403);

    // Valid localhost:<port> Host + valid bearer token -> 200.
    let (code, _) = raw_http_status(
        addr,
        &format!(
            "GET /control/status HTTP/1.1\r\nHost: localhost:{}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            addr.port(),
            cf.token
        ),
    )
    .await;
    assert_eq!(code, 200);

    // Wrong method on known path -> 405, unknown path -> 404.
    let (code, _) = raw_http_status(
        addr,
        &format!(
            "GET /control/reload HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            cf.token
        ),
    )
    .await;
    assert_eq!(code, 405);

    let (code, _) = raw_http_status(
        addr,
        &format!(
            "GET /control/unknown HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            cf.token
        ),
    )
    .await;
    assert_eq!(code, 404);

    server.shutdown().await;
}

#[tokio::test]
async fn stale_control_json_returns_none_without_hanging() {
    let dir = tempfile::tempdir().unwrap();

    // Missing control.json returns immediately.
    assert!(ControlClient::query_status(dir.path()).await.is_none());
    assert!(!ControlClient::notify_reload(dir.path()).await);
    assert_eq!(
        ControlClient::notify_unpair(dir.path()).await,
        ControlUnpairOutcome::NotRunning
    );

    // Reserve an ephemeral loopback port and drop it immediately so the port is closed.
    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .unwrap();
    let closed_addr = listener.local_addr().unwrap();
    drop(listener);

    let stale = ControlFile {
        pid: 999_999,
        addr: closed_addr.to_string(),
        token: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_owned(),
    };
    stale.save(dir.path()).unwrap();
    assert!(dir.path().join(CONTROL_FILE).exists());

    let started = Instant::now();
    let status = ControlClient::query_status(dir.path()).await;
    let elapsed = started.elapsed();
    assert!(status.is_none());
    assert!(
        elapsed < Duration::from_secs(2),
        "stale control.json query_status took {elapsed:?}, expected < 2s"
    );

    let started = Instant::now();
    let reloaded = ControlClient::notify_reload(dir.path()).await;
    let elapsed = started.elapsed();
    assert!(!reloaded);
    assert!(
        elapsed < Duration::from_secs(2),
        "stale control.json notify_reload took {elapsed:?}, expected < 2s"
    );

    let started = Instant::now();
    let unpaired = ControlClient::notify_unpair(dir.path()).await;
    let elapsed = started.elapsed();
    assert_eq!(unpaired, ControlUnpairOutcome::NotRunning);
    assert!(
        elapsed < Duration::from_secs(2),
        "stale control.json notify_unpair took {elapsed:?}, expected < 2s"
    );

    // Non-loopback address in control.json is rejected immediately without dialing.
    let foreign = ControlFile {
        pid: 1,
        addr: "198.51.100.10:9999".to_owned(),
        token: stale.token.clone(),
    };
    foreign.save(dir.path()).unwrap();
    let started = Instant::now();
    assert!(ControlClient::query_status(dir.path()).await.is_none());
    assert!(started.elapsed() < Duration::from_millis(200));
}

#[tokio::test]
async fn authenticated_client_reads_status_and_triggers_reload() {
    let dir = tempfile::tempdir().unwrap();
    let expected = LinkSnapshot {
        state: LinkState::Connected,
        path: Some("direct".to_owned()),
        capacity: Some(4),
        last_heartbeat_at: Some("2026-12-10T12:00:00Z".to_owned()),
        last_error: None,
        pairing_state: Some(PairingState::Paired),
        running_sessions: 0,
        engine_available: None,
    };
    let status = Arc::new(RwLock::new(expected.clone()));
    let (reload_tx, reload_rx) = watch::channel(0u64);

    let server = ControlServer::start(
        dir.path().to_path_buf(),
        test_key_store(dir.path()),
        status,
        reload_tx,
    )
    .await
    .unwrap();
    server.control_file().save(dir.path()).unwrap();

    let got = ControlClient::query_status(dir.path())
        .await
        .expect("live server returns snapshot");
    assert_eq!(got, expected);

    assert_eq!(*reload_rx.borrow(), 0);
    assert!(ControlClient::notify_reload(dir.path()).await);
    assert_eq!(*reload_rx.borrow(), 1);

    server.shutdown().await;
}

#[tokio::test]
async fn unpair_endpoint_notifies_gateway_wipes_local_state_and_triggers_reload() {
    let dir = tempfile::tempdir().unwrap();
    let key_store = test_key_store(dir.path());

    // Start a loopback mock gateway expecting `runner.unpair`.
    let gateway_secret = generate_secret();
    let gateway_endpoint = LinkEndpoint::bind_on(
        gateway_secret,
        RelayChoice::None,
        true,
        Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))),
    )
    .await
    .unwrap();
    let gateway_addr = gateway_endpoint.addr().await.unwrap();

    let runner_secret = Zeroizing::new(generate_secret());
    key_store.store(&runner_secret).unwrap();
    let record = PairingRecord {
        version: PAIRING_VERSION,
        runner_id: "runner-control-unpair".to_owned(),
        instance_name: "Test Factory".to_owned(),
        runner_name: "workstation".to_owned(),
        gateway: gateway_addr,
        paired_at: "2026-12-10T12:00:00Z".to_owned(),
        state: PairingState::Paired,
    };
    record.save(dir.path()).unwrap();

    let gateway_task = tokio::spawn(async move {
        let conn = gateway_endpoint.accept(&|_| true).await.unwrap();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);
        let msg = read_frame(&mut reader).await.unwrap().unwrap();
        let id = match msg {
            JsonRpcMessage::Request { id, method, .. } => {
                assert_eq!(method, METHOD_RUNNER_UNPAIR);
                id
            }
            other => panic!("expected runner.unpair request, got {other:?}"),
        };
        let reply = JsonRpcMessage::response(id, &serde_json::json!({ "ok": true })).unwrap();
        write_frame(&mut send, &reply).await.unwrap();
        let _ = send.finish();
        let _ = timeout(Duration::from_secs(2), read_frame(&mut reader)).await;
        let _ = timeout(Duration::from_secs(2), gateway_endpoint.close()).await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, reload_rx) = watch::channel(0u64);
    let server = ControlServer::start(
        dir.path().to_path_buf(),
        key_store.clone(),
        status,
        reload_tx,
    )
    .await
    .unwrap();
    server.control_file().save(dir.path()).unwrap();

    assert_eq!(
        ControlClient::notify_unpair(dir.path()).await,
        ControlUnpairOutcome::Handled(UnpairOutcome {
            notified_factory: true,
            was_paired: true,
        })
    );
    timeout(Duration::from_secs(5), gateway_task)
        .await
        .unwrap()
        .unwrap();

    assert_eq!(PairingRecord::load(dir.path()).unwrap(), None);
    assert!(key_store.load().unwrap().is_none());
    assert_eq!(*reload_rx.borrow(), 1);

    // Calling notify_unpair again when already unpaired still succeeds and triggers reload.
    assert_eq!(
        ControlClient::notify_unpair(dir.path()).await,
        ControlUnpairOutcome::Handled(UnpairOutcome {
            notified_factory: false,
            was_paired: false,
        })
    );
    assert_eq!(*reload_rx.borrow(), 2);

    server.shutdown().await;
}

#[tokio::test]
async fn notify_unpair_succeeds_against_unreachable_gateway_and_fails_fast_on_stale_port() {
    let dir = tempfile::tempdir().unwrap();
    let key_store = test_key_store(dir.path());

    // Bind a loopback gateway endpoint, capture its address, and close it so the gateway is
    // offline/unreachable when `unpair_runner` attempts its 5 s best-effort notification.
    let gateway_endpoint = LinkEndpoint::bind_on(
        generate_secret(),
        RelayChoice::None,
        true,
        Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))),
    )
    .await
    .unwrap();
    let offline_addr = gateway_endpoint.addr().await.unwrap();
    gateway_endpoint.close().await;

    let runner_secret = Zeroizing::new(generate_secret());
    key_store.store(&runner_secret).unwrap();
    let record = PairingRecord {
        version: PAIRING_VERSION,
        runner_id: "runner-offline-unpair".to_owned(),
        instance_name: "Test Factory".to_owned(),
        runner_name: "workstation".to_owned(),
        gateway: offline_addr,
        paired_at: "2026-12-10T12:00:00Z".to_owned(),
        state: PairingState::Paired,
    };
    record.save(dir.path()).unwrap();

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, reload_rx) = watch::channel(0u64);
    let server = ControlServer::start(
        dir.path().to_path_buf(),
        key_store.clone(),
        status,
        reload_tx,
    )
    .await
    .unwrap();
    server.control_file().save(dir.path()).unwrap();

    assert_eq!(
        ControlClient::notify_unpair(dir.path()).await,
        ControlUnpairOutcome::Handled(UnpairOutcome {
            notified_factory: false,
            was_paired: true,
        }),
        "notify_unpair must wait long enough for offline gateway unpair to finish and propagate outcome"
    );
    assert_eq!(PairingRecord::load(dir.path()).unwrap(), None);
    assert!(key_store.load().unwrap().is_none());
    assert_eq!(*reload_rx.borrow(), 1);

    // After the server shuts down, `control.json` points to a stale closed loopback port and
    // `notify_unpair` must still fail fast via the 1 s connect timeout.
    server.shutdown().await;

    let started = Instant::now();
    let unpaired = ControlClient::notify_unpair(dir.path()).await;
    let elapsed = started.elapsed();
    assert_eq!(unpaired, ControlUnpairOutcome::NotRunning);
    assert!(
        elapsed < Duration::from_secs(2),
        "stale control.json notify_unpair took {elapsed:?}, expected < 2s"
    );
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
            "os keyring is locked".to_owned(),
        ))
    }
}

#[tokio::test]
async fn notify_unpair_returns_daemon_error_on_server_500() {
    let dir = tempfile::tempdir().unwrap();
    let key_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(FailingDeleteKeyring));
    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, _reload_rx) = watch::channel(0u64);

    let server = ControlServer::start(dir.path().to_path_buf(), key_store, status, reload_tx)
        .await
        .unwrap();
    server.control_file().save(dir.path()).unwrap();

    match ControlClient::notify_unpair(dir.path()).await {
        ControlUnpairOutcome::DaemonError(msg) => {
            assert!(
                msg.contains("os keyring is locked"),
                "expected daemon error detail, got: {msg}"
            );
        }
        other => panic!("expected DaemonError, got: {other:?}"),
    }

    server.shutdown().await;
}

#[tokio::test]
async fn notify_unpair_returns_daemon_error_on_post_delivery_timeout_instead_of_not_running() {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();

    // Accept the request and read headers, then stall before responding.
    let slow_server = tokio::spawn(async move {
        if let Ok((mut stream, _)) = listener.accept().await {
            let mut buf = [0u8; 512];
            let _ = stream.read(&mut buf).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    });

    let control = ControlFile {
        pid: std::process::id(),
        addr: addr.to_string(),
        token: "ab".repeat(32),
    };
    control.save(dir.path()).unwrap();

    match ControlClient::notify_unpair_with_timeout(dir.path(), Duration::from_millis(200)).await {
        ControlUnpairOutcome::DaemonError(msg) => {
            assert!(
                msg.contains("timed out"),
                "expected timeout guidance, got: {msg}"
            );
        }
        other => panic!("expected DaemonError (not NotRunning) after delivery, got: {other:?}"),
    }

    slow_server.abort();
}

#[tokio::test]
async fn server_shutdown_drains_in_flight_unpair_before_returning() {
    let dir = tempfile::tempdir().unwrap();
    let key_store = test_key_store(dir.path());

    // Seed a pairing against a closed loopback gateway so `unpair_runner` takes a moment to
    // notice the unreachable peer while we trigger `server.shutdown()`.
    let gw = LinkEndpoint::bind_on(
        generate_secret(),
        RelayChoice::None,
        true,
        Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))),
    )
    .await
    .unwrap();
    let offline_addr = gw.addr().await.unwrap();
    gw.close().await;

    let secret = Zeroizing::new(generate_secret());
    key_store.store(&secret).unwrap();
    PairingRecord {
        version: PAIRING_VERSION,
        runner_id: "runner-drain-unpair".to_owned(),
        instance_name: "Test Factory".to_owned(),
        runner_name: "workstation".to_owned(),
        gateway: offline_addr,
        paired_at: "2026-12-10T12:00:00Z".to_owned(),
        state: PairingState::Paired,
    }
    .save(dir.path())
    .unwrap();

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, _reload_rx) = watch::channel(0u64);
    let server = ControlServer::start(
        dir.path().to_path_buf(),
        key_store.clone(),
        status,
        reload_tx,
    )
    .await
    .unwrap();
    server.control_file().save(dir.path()).unwrap();

    let unpair_dir = dir.path().to_path_buf();
    let unpair_call = tokio::spawn(async move { ControlClient::notify_unpair(&unpair_dir).await });
    // Let the client deliver POST /control/unpair before initiating server shutdown.
    tokio::time::sleep(Duration::from_millis(150)).await;

    server.shutdown().await;

    // By the time `ControlServer::shutdown()` returns (before `daemon.rs` drops `runner.lock`),
    // local credential cleanup must already be complete.
    assert_eq!(PairingRecord::load(dir.path()).unwrap(), None);
    assert!(key_store.load().unwrap().is_none());
    let outcome = unpair_call.await.unwrap();
    assert_eq!(
        outcome,
        ControlUnpairOutcome::Handled(UnpairOutcome {
            notified_factory: false,
            was_paired: true,
        })
    );
}

#[tokio::test]
async fn server_shutdown_cancels_queued_unpair_blocked_on_pairing_lock() {
    let dir = tempfile::tempdir().unwrap();
    let key_store = test_key_store(dir.path());
    let secret = Zeroizing::new(generate_secret());
    key_store.store(&secret).unwrap();
    let record = PairingRecord {
        version: PAIRING_VERSION,
        runner_id: "runner-queued-unpair".to_owned(),
        instance_name: "Test Factory".to_owned(),
        runner_name: "workstation".to_owned(),
        gateway: factory_link::LinkAddr {
            id: factory_link::public_id_from_secret(&generate_secret()),
            direct: vec![SocketAddr::from((Ipv4Addr::LOCALHOST, 41111))],
            relay: None,
        },
        paired_at: "2026-12-10T12:00:00Z".to_owned(),
        state: PairingState::Paired,
    };
    record.save(dir.path()).unwrap();

    // Simulate a concurrent `pair.claim` holding `pairing.lock`.
    let external_lock = crate::atomic::acquire_lock(&dir.path().join("pairing.lock")).unwrap();

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, _reload_rx) = watch::channel(0u64);
    let server = ControlServer::start(
        dir.path().to_path_buf(),
        key_store.clone(),
        status,
        reload_tx,
    )
    .await
    .unwrap();
    server.control_file().save(dir.path()).unwrap();

    let unpair_dir = dir.path().to_path_buf();
    let unpair_call = tokio::spawn(async move { ControlClient::notify_unpair(&unpair_dir).await });
    tokio::time::sleep(Duration::from_millis(150)).await;

    let started = Instant::now();
    server.shutdown().await;
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "shutdown must cancel queued unpair promptly instead of timing out"
    );

    // Release the external pairing lock and confirm no lingering unpair task deletes credentials.
    drop(external_lock);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        PairingRecord::load(dir.path()).unwrap().as_ref(),
        Some(&record)
    );
    assert!(key_store.load().unwrap().is_some());
    assert!(matches!(
        unpair_call.await.unwrap(),
        ControlUnpairOutcome::DaemonError(_)
    ));
}

#[tokio::test]
async fn hung_control_server_times_out_within_client_bound() {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .unwrap();
    let blackhole_addr = listener.local_addr().unwrap();

    // Accept the TCP connection and hold it open without replying.
    let blackhole = tokio::spawn(async move {
        if let Ok((_stream, _)) = listener.accept().await {
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    });

    let cf = ControlFile {
        pid: 42,
        addr: blackhole_addr.to_string(),
        token: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_owned(),
    };
    cf.save(dir.path()).unwrap();

    let started = Instant::now();
    let status = ControlClient::query_status(dir.path()).await;
    let elapsed = started.elapsed();
    blackhole.abort();

    assert!(status.is_none());
    assert!(
        elapsed >= Duration::from_millis(1800) && elapsed < Duration::from_secs(4),
        "expected ~2s client request timeout on hung socket, got {elapsed:?}"
    );
}

#[test]
fn link_snapshot_deserializes_legacy_json_and_carries_session_telemetry() {
    let legacy_json = r#"{
        "state": "connected",
        "path": "direct",
        "capacity": 4,
        "lastHeartbeatAt": "2026-12-14T12:00:00Z",
        "lastError": null,
        "pairingState": "paired"
    }"#;
    let parsed: LinkSnapshot = serde_json::from_str(legacy_json).unwrap();
    assert_eq!(parsed.running_sessions, 0);
    assert_eq!(parsed.engine_available, None);

    let full = LinkSnapshot {
        state: LinkState::Connected,
        path: Some("relay".to_owned()),
        capacity: Some(3),
        last_heartbeat_at: Some("2026-12-14T12:00:00Z".to_owned()),
        last_error: None,
        pairing_state: Some(PairingState::Paired),
        running_sessions: 2,
        engine_available: Some(true),
    };
    let encoded = serde_json::to_value(&full).unwrap();
    assert_eq!(encoded["runningSessions"], 2);
    assert_eq!(encoded["engineAvailable"], true);
    let roundtrip: LinkSnapshot = serde_json::from_value(encoded).unwrap();
    assert_eq!(roundtrip, full);
}
