use std::{
    collections::HashMap,
    fs,
    net::{Ipv4Addr, SocketAddr},
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use factory_link::{LinkEndpoint, RelayChoice, generate_secret};
use serde_json::json;
use tokio::{
    io::BufReader,
    net::TcpListener,
    sync::watch,
    time::{Instant, sleep, timeout},
};
use zeroize::Zeroizing;

use super::{DaemonError, LOCK_FILE, acquire_daemon_lock, run_daemon};
use crate::{
    control::{CONTROL_FILE, ControlClient, ControlFile, ControlUnpairOutcome},
    keystore::{KeyStore, KeyringProbeError, OsKeyringAdapter, RunnerSecretKey},
    link_client::{LinkSnapshot, LinkState, UnpairOutcome},
    pairing::{PAIRING_VERSION, PairingRecord, PairingState},
    protocol::{
        JsonRpcMessage, METHOD_HELLO, METHOD_RUNNER_UNPAIR, PROTOCOL_VERSION, WelcomeResult,
        read_frame, write_frame,
    },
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

async fn wait_until<F, Fut>(timeout_dur: Duration, mut predicate: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    let deadline = Instant::now() + timeout_dur;
    loop {
        if predicate().await {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out after {timeout_dur:?} waiting for condition"
        );
        sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn second_daemon_fails_fast_without_clobbering_control_json() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().to_path_buf();
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let first = tokio::spawn(run_daemon(
        data_dir.clone(),
        test_key_store(&data_dir),
        shutdown_rx,
    ));

    wait_until(Duration::from_secs(5), || async {
        ControlClient::query_status(&data_dir).await.is_some()
    })
    .await;

    assert!(data_dir.join(LOCK_FILE).exists());
    let control_path = data_dir.join(CONTROL_FILE);
    let original_bytes = fs::read(&control_path).unwrap();
    let original_control = ControlFile::load(&data_dir).unwrap().unwrap();
    assert_eq!(original_control.pid, std::process::id());

    // Direct lock acquisition fails with AlreadyRunning.
    let lock_err = acquire_daemon_lock(&data_dir).unwrap_err();
    assert!(
        matches!(lock_err, DaemonError::AlreadyRunning),
        "expected AlreadyRunning, got {lock_err:?}"
    );

    // A second run_daemon invocation fails fast without clobbering control.json.
    let (_shutdown_tx2, shutdown_rx2) = watch::channel(false);
    let second_err = run_daemon(data_dir.clone(), test_key_store(&data_dir), shutdown_rx2)
        .await
        .unwrap_err();
    assert!(
        matches!(second_err, DaemonError::AlreadyRunning),
        "expected AlreadyRunning, got {second_err:?}"
    );

    assert_eq!(fs::read(&control_path).unwrap(), original_bytes);
    assert_eq!(
        ControlClient::query_status(&data_dir).await,
        Some(LinkSnapshot::unpaired())
    );

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), first)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn daemon_overwrites_stale_control_json_and_removes_it_on_clean_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().to_path_buf();

    // Seed a stale control.json pointing to a closed loopback port.
    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .unwrap();
    let closed_addr = listener.local_addr().unwrap();
    drop(listener);

    let stale = ControlFile {
        pid: 999_999,
        addr: closed_addr.to_string(),
        token: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef".to_owned(),
    };
    stale.save(&data_dir).unwrap();
    assert!(ControlClient::query_status(&data_dir).await.is_none());

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let daemon = tokio::spawn(run_daemon(
        data_dir.clone(),
        test_key_store(&data_dir),
        shutdown_rx,
    ));

    wait_until(Duration::from_secs(5), || async {
        ControlClient::query_status(&data_dir).await.is_some()
    })
    .await;

    let live = ControlFile::load(&data_dir).unwrap().unwrap();
    assert_eq!(live.pid, std::process::id());
    assert_ne!(live.token, stale.token);
    assert_eq!(live.token.len(), 64);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(data_dir.join(CONTROL_FILE))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Clean shutdown removes control.json and releases runner.lock.
    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), daemon)
        .await
        .unwrap()
        .unwrap()
        .unwrap();

    assert!(
        !data_dir.join(CONTROL_FILE).exists(),
        "control.json must be removed on clean shutdown"
    );
    assert!(ControlClient::query_status(&data_dir).await.is_none());
    let _relock = acquire_daemon_lock(&data_dir).expect("runner.lock released on shutdown");
}

#[tokio::test]
async fn daemon_control_unpair_disconnects_worker_and_transitions_to_unpaired() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().to_path_buf();
    let key_store = test_key_store(&data_dir);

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
        runner_id: "runner-daemon-unpair".to_owned(),
        instance_name: "Test Factory".to_owned(),
        runner_name: "daemon-box".to_owned(),
        gateway: gateway_addr,
        paired_at: "2026-12-10T12:00:00Z".to_owned(),
        state: PairingState::Paired,
    };
    record.save(&data_dir).unwrap();

    let (gw_stop_tx, mut gw_stop_rx) = watch::channel(false);
    let gateway_task = tokio::spawn(async move {
        let mut saw_unpair = false;
        loop {
            let conn = tokio::select! {
                _ = gw_stop_rx.changed() => break,
                res = gateway_endpoint.accept(&|_| true) => match res {
                    Ok(conn) => conn,
                    Err(_) => break,
                }
            };
            let (mut send, recv) = match conn.accept_stream().await {
                Ok(streams) => streams,
                Err(_) => continue,
            };
            let mut reader = BufReader::new(recv);
            if let Ok(Some(JsonRpcMessage::Request { id, method, .. })) =
                read_frame(&mut reader).await
            {
                if method == METHOD_HELLO {
                    let welcome = WelcomeResult {
                        protocol_version: PROTOCOL_VERSION,
                        pairing_state: PairingState::Paired,
                        heartbeat_interval_secs: 30,
                        runner_id: None,
                        capabilities: None,
                        gateway_addr: None,
                        readopted_sessions: None,
                    };
                    let reply = JsonRpcMessage::response(id, &welcome).unwrap();
                    let _ = write_frame(&mut send, &reply).await;
                    // Keep the hello connection alive in the background while accepting unpair.
                    let mut stop = gw_stop_rx.clone();
                    tokio::spawn(async move {
                        let _ = stop.changed().await;
                        drop(send);
                        drop(conn);
                    });
                } else if method == METHOD_RUNNER_UNPAIR {
                    let reply = JsonRpcMessage::response(id, &json!({ "ok": true })).unwrap();
                    let _ = write_frame(&mut send, &reply).await;
                    let _ = send.finish();
                    let _ = timeout(Duration::from_secs(2), read_frame(&mut reader)).await;
                    saw_unpair = true;
                    break;
                }
            }
        }
        let _ = timeout(Duration::from_secs(2), gateway_endpoint.close()).await;
        saw_unpair
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let daemon = tokio::spawn(run_daemon(data_dir.clone(), key_store.clone(), shutdown_rx));

    wait_until(Duration::from_secs(10), || async {
        matches!(
            ControlClient::query_status(&data_dir).await,
            Some(snap) if snap.state == LinkState::Connected
        )
    })
    .await;

    assert_eq!(
        ControlClient::notify_unpair(&data_dir).await,
        ControlUnpairOutcome::Handled(UnpairOutcome {
            notified_factory: true,
            was_paired: true,
        })
    );

    wait_until(Duration::from_secs(5), || async {
        matches!(
            ControlClient::query_status(&data_dir).await,
            Some(snap) if snap.state == LinkState::Unpaired
        )
    })
    .await;

    assert_eq!(PairingRecord::load(&data_dir).unwrap(), None);
    assert!(key_store.load().unwrap().is_none());

    let _ = gw_stop_tx.send(true);
    let saw_unpair = timeout(Duration::from_secs(5), gateway_task)
        .await
        .unwrap()
        .unwrap();
    assert!(saw_unpair, "gateway should have received runner.unpair");

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), daemon)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(!data_dir.join(CONTROL_FILE).exists());
}

#[tokio::test]
async fn daemon_boot_reaps_stale_sessions_directory() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().to_path_buf();
    let stale_session = data_dir.join("sessions").join("stale-boot-1");
    fs::create_dir_all(&stale_session).unwrap();
    fs::write(
        stale_session.join("lease.json"),
        br#"{"runnerId":"runner-stale","leaseId":"l-stale","epoch":1,"runId":"r-1","sessionId":"stale-boot-1","role":"implementer","passKind":"implement","state":"running","lastAckedSeq":0}"#,
    )
    .unwrap();

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let daemon = tokio::spawn(run_daemon(
        data_dir.clone(),
        test_key_store(&data_dir),
        shutdown_rx,
    ));

    wait_until(Duration::from_secs(5), || {
        let stale_session = stale_session.clone();
        async move { !stale_session.exists() }
    })
    .await;

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), daemon)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}
