use std::{
    collections::HashMap,
    fs,
    net::{Ipv4Addr, SocketAddr},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use factory_link::{LinkAddr, LinkEndpoint, RelayChoice, generate_secret, public_id_from_secret};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::{
    io::BufReader,
    sync::{Notify, RwLock, watch},
    time::{Instant, sleep, timeout},
};
use zeroize::Zeroizing;

use super::{
    LinkClientError, LinkSnapshot, LinkState, LinkWorker, UnpairOutcome, default_runner_name,
    format_unix_rfc3339, pair_with_gateway, sanitize_runner_name, unpair_runner,
};
use crate::{
    engine::{ContainerSpec, Labeled, Started},
    factory_tools::{Question, QuestionSource},
    keystore::{KeyStore, KeyringProbeError, OsKeyringAdapter, RunnerSecretKey},
    pairing::{PAIRING_FILE, PAIRING_VERSION, PairingRecord, PairingState},
    protocol::{
        BlobGetParams, BlobGetResult, CommitAuthor, ERR_METHOD_NOT_FOUND, GitChangedFile,
        HeartbeatParams, HeartbeatResult, HelloParams, JsonRpcId, JsonRpcMessage,
        LeaseNotCurrentDetail, LeaseOfferParams, LeaseOfferResult, LeaseRevokeParams,
        LoadoutFileEntry, LoadoutGetResult, LoadoutManifest, METHOD_BLOB_GET, METHOD_GIT_PUSHED,
        METHOD_HEARTBEAT, METHOD_HELLO, METHOD_LEASE_OFFER, METHOD_LEASE_REVOKE,
        METHOD_LOADOUT_GET, METHOD_PAIR_CLAIM, METHOD_PAIRING_UPDATED, METHOD_QUESTION_ANSWER,
        METHOD_QUESTION_ASK, METHOD_RUNNER_UNPAIR, METHOD_RUNNER_UNPAIRED, METHOD_SESSION_EVENTS,
        METHOD_SESSION_STATE, METHOD_TOKEN_GET, METHOD_TOKEN_ROTATED, METHOD_TOOL_CALL,
        METHOD_USAGE_REPORT, OkResult, PROTOCOL_VERSION, PairClaimParams, PairClaimResult,
        PairingUpdatedParams, QuestionAnswerParams, ReadoptedSession, SessionEventsParams,
        SessionEventsResult, TokenGetParams, TokenGetResult, TokenKind, TokenPurpose,
        TokenRotatedKind, TokenRotatedParams, ToolCallOutcome, ToolCallParams, ToolCallResult,
        UnpairParams, WelcomeResult, host_arch, host_platform, read_frame, write_frame,
    },
    session_manager::{
        BackendError, CommitInContainerRequest, CopiedBranchDiff, CopyAndDiffRequest,
        PrepareWorkspaceRequest, PreparedWorkspace, PushBranchRequest, RawSessionEvent,
        RunSessionOutcome, RunSessionRequest, SessionBackend, SessionManager,
    },
    settings::Settings,
    ticket::PairingTicket,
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

struct IdleTestBackend;

#[async_trait]
impl SessionBackend for IdleTestBackend {
    async fn probe_engine(&self) -> bool {
        true
    }
    async fn list_labeled(&self, _runner_ids: &[String]) -> Result<Vec<Labeled>, BackendError> {
        Ok(Vec::new())
    }
    async fn stop_and_remove_container(&self, _container_id: &str) -> Result<(), BackendError> {
        Ok(())
    }
    async fn ensure_image(
        &self,
        _on_progress: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<String, BackendError> {
        Ok("factory-runner-session:test".to_owned())
    }
    async fn prepare_workspace(
        &self,
        req: PrepareWorkspaceRequest,
    ) -> Result<PreparedWorkspace, BackendError> {
        fs::create_dir_all(&req.paths.checkout).unwrap();
        fs::create_dir_all(req.paths.checkout.join(".git")).unwrap();
        fs::create_dir_all(&req.paths.push_repo).unwrap();
        Ok(PreparedWorkspace {
            base_commit: req.base_sha.clone(),
            head_sha: req.base_sha,
            merge_base_head: None,
        })
    }
    async fn start_container(&self, spec: ContainerSpec) -> Result<Started, BackendError> {
        Ok(Started {
            id: format!("ctr-{}", spec.session_id),
            port: 44111,
        })
    }
    async fn run_session(
        &self,
        _req: RunSessionRequest,
    ) -> Result<RunSessionOutcome, BackendError> {
        Ok(RunSessionOutcome::default())
    }
    async fn commit_uncommitted_in_container(
        &self,
        _req: CommitInContainerRequest,
    ) -> Result<(), BackendError> {
        Ok(())
    }
    async fn copy_and_diff_branch(
        &self,
        req: CopyAndDiffRequest,
    ) -> Result<CopiedBranchDiff, BackendError> {
        Ok(CopiedBranchDiff {
            head_sha: req.base_commit,
            changed_files: Vec::new(),
            inherited_workflow_paths: std::collections::BTreeSet::new(),
        })
    }
    async fn push_branch(&self, _req: PushBranchRequest) -> Result<(), BackendError> {
        Ok(())
    }
}

fn test_session_manager(dir: &Path) -> Arc<SessionManager> {
    Arc::new(SessionManager::new(
        dir.to_path_buf(),
        Arc::new(IdleTestBackend),
    ))
}

async fn bind_loopback_gateway(secret: [u8; 32], addr: Option<SocketAddr>) -> LinkEndpoint {
    let bind = addr.unwrap_or_else(|| SocketAddr::from((Ipv4Addr::LOCALHOST, 0)));
    LinkEndpoint::bind_on(secret, RelayChoice::None, true, Some(bind))
        .await
        .expect("binds loopback mock gateway")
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

fn seed_pairing(
    dir: &Path,
    key_store: &KeyStore,
    gateway: LinkAddr,
    state: PairingState,
) -> (PairingRecord, RunnerSecretKey, String) {
    let secret = Zeroizing::new(generate_secret());
    key_store.store(&secret).unwrap();
    let runner_public_id = public_id_from_secret(&secret);
    let record = PairingRecord {
        version: PAIRING_VERSION,
        runner_id: "runner-42".to_owned(),
        instance_name: "Test Factory".to_owned(),
        runner_name: "test-box".to_owned(),
        gateway,
        paired_at: "2026-12-10T12:00:00Z".to_owned(),
        state,
    };
    record.save(dir).unwrap();
    (record, secret, runner_public_id)
}

#[tokio::test]
async fn pair_succeeds_writes_pairing_json_and_never_leaks_secret_or_key() {
    const CANARY_SECRET: &str = "CANARY-PAIR-SECRET-987654321";

    let dir = tempfile::tempdir().unwrap();
    let key_store = test_key_store(dir.path());
    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let ticket =
        PairingTicket::encode_for_test(&gateway_addr, CANARY_SECRET, Some("My Local Factory"));

    let gw_task = tokio::spawn(async move {
        let conn = gateway.accept(&|_| true).await.unwrap();
        let remote_id = conn.remote_id();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);

        let req = read_frame(&mut reader)
            .await
            .unwrap()
            .expect("pair.claim frame");
        let (id, params) = match req {
            JsonRpcMessage::Request { id, method, params } => {
                assert_eq!(method, METHOD_PAIR_CLAIM);
                (
                    id,
                    serde_json::from_value::<PairClaimParams>(params).unwrap(),
                )
            }
            other => panic!("expected pair.claim request, got {other:?}"),
        };
        assert_eq!(params.secret.as_str(), CANARY_SECRET);
        assert_eq!(params.runner_name, "workstation-1");
        assert_eq!(params.platform, host_platform());
        assert_eq!(params.arch, host_arch());
        assert_eq!(params.protocol_versions, vec![PROTOCOL_VERSION]);

        let resp = JsonRpcMessage::response(
            id,
            &PairClaimResult {
                instance_name: "My Local Factory".to_owned(),
                runner_id: "runner-007".to_owned(),
                state: PairingState::NeedsCopilot,
            },
        )
        .unwrap();
        write_frame(&mut send, &resp).await.unwrap();
        let _ = send.finish();

        // Keep endpoint alive until client drops its connection.
        sleep(Duration::from_millis(50)).await;
        gateway.close().await;
        remote_id
    });

    let record = timeout(
        Duration::from_secs(10),
        pair_with_gateway(
            dir.path(),
            &key_store,
            &ticket,
            Some("workstation-1".to_owned()),
        ),
    )
    .await
    .expect("pair completes within 10s")
    .expect("pair succeeds");

    let remote_id_seen = gw_task.await.unwrap();

    assert_eq!(record.version, PAIRING_VERSION);
    assert_eq!(record.runner_id, "runner-007");
    assert_eq!(record.instance_name, "My Local Factory");
    assert_eq!(record.runner_name, "workstation-1");
    assert_eq!(record.state, PairingState::NeedsCopilot);
    assert_eq!(record.gateway, gateway_addr);
    assert!(record.paired_at.ends_with('Z'));

    let loaded = PairingRecord::load(dir.path())
        .unwrap()
        .expect("pairing.json written");
    assert_eq!(loaded, record);

    let (stored_key, _) = key_store.load().unwrap().expect("runner key stored");
    assert_eq!(public_id_from_secret(&stored_key), remote_id_seen);

    // Review Focus #5: canary secret and runner private key hex/base64 must never leak.
    let raw_pairing_json = fs::read_to_string(dir.path().join(PAIRING_FILE)).unwrap();
    let key_hex = hex::encode(*stored_key);
    let key_b64_url = URL_SAFE_NO_PAD.encode(*stored_key);
    let key_b64_std = STANDARD.encode(*stored_key);
    let record_debug = format!("{record:?}");
    let store_debug = format!("{key_store:?}");

    for surface in [&raw_pairing_json, &record_debug, &store_debug] {
        assert!(!surface.contains(CANARY_SECRET), "leaked ticket secret");
        assert!(!surface.contains(&key_hex), "leaked private key hex");
        assert!(
            !surface.contains(&key_b64_url),
            "leaked private key base64url"
        );
        assert!(
            !surface.contains(&key_b64_std),
            "leaked private key base64std"
        );
    }
}

#[tokio::test]
async fn pair_refuses_when_already_paired() {
    let dir = tempfile::tempdir().unwrap();
    let key_store = test_key_store(dir.path());
    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (existing_record, existing_key, _) = seed_pairing(
        dir.path(),
        &key_store,
        gateway_addr.clone(),
        PairingState::Paired,
    );

    let accepted_count = Arc::new(AtomicUsize::new(0));
    let accepted_clone = Arc::clone(&accepted_count);
    let gw_task = tokio::spawn(async move {
        if gateway.accept(&|_| true).await.is_ok() {
            accepted_clone.fetch_add(1, Ordering::SeqCst);
        }
        gateway.close().await;
    });

    let ticket = PairingTicket::encode_for_test(&gateway_addr, "fresh-secret", Some("Other"));
    let err = pair_with_gateway(dir.path(), &key_store, &ticket, None)
        .await
        .expect_err("must refuse when already paired");
    assert!(matches!(err, LinkClientError::AlreadyPaired), "{err:?}");

    // No network dial occurred and existing pairing + key are untouched.
    assert_eq!(accepted_count.load(Ordering::SeqCst), 0);
    assert_eq!(
        PairingRecord::load(dir.path()).unwrap(),
        Some(existing_record)
    );
    assert_eq!(*key_store.load().unwrap().unwrap().0, *existing_key);

    gw_task.abort();
}

#[tokio::test]
async fn pair_failure_leaves_no_pairing_json_or_orphan_key() {
    const CANARY_SECRET: &str = "CANARY-BAD-SECRET-12345";

    let dir = tempfile::tempdir().unwrap();
    let key_store = test_key_store(dir.path());
    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let ticket = PairingTicket::encode_for_test(&gateway_addr, CANARY_SECRET, Some("My Factory"));

    let gw_task = tokio::spawn(async move {
        let conn = gateway.accept(&|_| true).await.unwrap();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);
        let req = read_frame(&mut reader).await.unwrap().unwrap();
        let id = match req {
            JsonRpcMessage::Request { id, .. } => id,
            other => panic!("unexpected {other:?}"),
        };
        let err_msg = JsonRpcMessage::error(Some(id), -32001, "INVALID_SECRET", None);
        write_frame(&mut send, &err_msg).await.unwrap();
        let _ = send.finish();
        sleep(Duration::from_millis(50)).await;
        gateway.close().await;
    });

    let err = timeout(
        Duration::from_secs(10),
        pair_with_gateway(dir.path(), &key_store, &ticket, None),
    )
    .await
    .expect("pair failure completes within 10s")
    .expect_err("pair must fail on INVALID_SECRET");

    assert!(
        matches!(
            err,
            LinkClientError::GatewayError {
                code: -32001,
                ref message,
            } if message == "INVALID_SECRET"
        ),
        "{err:?}"
    );
    assert!(!format!("{err}").contains(CANARY_SECRET));
    assert!(!format!("{err:?}").contains(CANARY_SECRET));

    gw_task.await.unwrap();

    assert_eq!(PairingRecord::load(dir.path()).unwrap(), None);
    assert!(!dir.path().join(PAIRING_FILE).exists());
    assert_eq!(key_store.load().unwrap(), None);
}

#[tokio::test]
async fn worker_connects_exchanges_hello_welcome_updates_state_and_heartbeats() {
    let dir = tempfile::tempdir().unwrap();
    let key_store = test_key_store(dir.path());
    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (record, _, runner_public_id) = seed_pairing(
        dir.path(),
        &key_store,
        gateway_addr,
        PairingState::NeedsCopilot,
    );

    let expected_runner_id = record.runner_id.clone();
    let expected_public_id = runner_public_id.clone();
    let gw_task = tokio::spawn(async move {
        let conn = gateway
            .accept(&|id| id == expected_public_id)
            .await
            .unwrap();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);

        // 1. Expect hello
        let hello_frame = read_frame(&mut reader).await.unwrap().expect("hello frame");
        let (hello_id, hello_params) = match hello_frame {
            JsonRpcMessage::Request { id, method, params } => {
                assert_eq!(method, METHOD_HELLO);
                (id, serde_json::from_value::<HelloParams>(params).unwrap())
            }
            other => panic!("expected hello request, got {other:?}"),
        };
        assert_eq!(hello_params.runner_id, expected_runner_id);
        assert_eq!(hello_params.protocol_versions, vec![PROTOCOL_VERSION]);
        assert!(hello_params.capacity >= 1);

        // 2. Reply welcome with pairingState = paired and 1s heartbeat interval
        let welcome = JsonRpcMessage::response(
            hello_id,
            &WelcomeResult {
                protocol_version: PROTOCOL_VERSION,
                pairing_state: PairingState::Paired,
                heartbeat_interval_secs: 1,
                runner_id: None,
                capabilities: None,
                gateway_addr: None,
                readopted_sessions: None,
            },
        )
        .unwrap();
        write_frame(&mut send, &welcome).await.unwrap();

        // 3. Wait for heartbeat
        let hb_frame = timeout(Duration::from_secs(5), read_frame(&mut reader))
            .await
            .expect("heartbeat arrives within 5s")
            .unwrap()
            .expect("heartbeat frame");
        let (hb_id, hb_params) = match hb_frame {
            JsonRpcMessage::Request { id, method, params } => {
                assert_eq!(method, METHOD_HEARTBEAT);
                (
                    id,
                    serde_json::from_value::<HeartbeatParams>(params).unwrap(),
                )
            }
            other => panic!("expected heartbeat request, got {other:?}"),
        };
        assert!(hb_params.capacity >= 1);
        assert_eq!(hb_params.path.as_deref(), Some("direct"));

        let hb_resp = JsonRpcMessage::response(hb_id, &HeartbeatResult::default()).unwrap();
        write_frame(&mut send, &hb_resp).await.unwrap();

        // 4. Send unknown incoming request and verify -32601 response
        let unknown_req = JsonRpcMessage::request(99u64, "session.unknown", &json!({})).unwrap();
        write_frame(&mut send, &unknown_req).await.unwrap();

        let unknown_resp = loop {
            let msg = timeout(Duration::from_secs(5), read_frame(&mut reader))
                .await
                .expect("unknown method error arrives")
                .unwrap()
                .expect("frame");
            match msg {
                JsonRpcMessage::Error {
                    id: Some(JsonRpcId::Number(99)),
                    error,
                } => break error,
                JsonRpcMessage::Request { id, method, .. } if method == METHOD_HEARTBEAT => {
                    let ack = JsonRpcMessage::response(id, &HeartbeatResult::default()).unwrap();
                    write_frame(&mut send, &ack).await.unwrap();
                }
                other => panic!("unexpected frame while awaiting -32601: {other:?}"),
            }
        };
        assert_eq!(unknown_resp.code, ERR_METHOD_NOT_FOUND);

        // 5. Push pairing.updated notification -> needs_copilot
        let updated = JsonRpcMessage::notification(
            METHOD_PAIRING_UPDATED,
            &PairingUpdatedParams {
                state: PairingState::NeedsCopilot,
            },
        )
        .unwrap();
        write_frame(&mut send, &updated).await.unwrap();

        // Hold stream open briefly so the runner processes the notification cleanly.
        sleep(Duration::from_millis(300)).await;
        gateway.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        test_key_store_clone_from(&key_store, dir.path()),
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        test_session_manager(dir.path()),
    ));

    // Wait until connected and heartbeat acknowledged.
    wait_until(Duration::from_secs(10), || {
        let status = Arc::clone(&status);
        async move {
            let snap = status.read().await.clone();
            snap.state == LinkState::Connected
                && snap.last_heartbeat_at.is_some()
                && snap.path.as_deref() == Some("direct")
                && snap.capacity.unwrap_or(0) >= 1
        }
    })
    .await;

    // Wait until pairing.updated flips pairing.json back to needs_copilot.
    wait_until(Duration::from_secs(10), || {
        let dir_path = dir.path().to_path_buf();
        let status = Arc::clone(&status);
        async move {
            let on_disk = PairingRecord::load(&dir_path)
                .ok()
                .flatten()
                .map(|r| r.state);
            let in_mem = status.read().await.pairing_state;
            on_disk == Some(PairingState::NeedsCopilot)
                && in_mem == Some(PairingState::NeedsCopilot)
        }
    })
    .await;

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .expect("worker stops cleanly on shutdown")
        .unwrap();
    gw_task.await.unwrap();
}

#[tokio::test]
async fn worker_wipes_pairing_on_runner_unpaired_and_on_key_refused() {
    // Part 1: factory-pushed `runner.unpaired` notification.
    {
        let dir = tempfile::tempdir().unwrap();
        let adapter = MemoryKeyring::default();
        let key_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));
        let worker_store =
            KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));

        let gateway = bind_loopback_gateway(generate_secret(), None).await;
        let gateway_addr = gateway.addr().await.unwrap();
        let (_, _, runner_public_id) =
            seed_pairing(dir.path(), &key_store, gateway_addr, PairingState::Paired);

        let gw_task = tokio::spawn(async move {
            let conn = gateway.accept(&|id| id == runner_public_id).await.unwrap();
            let (mut send, recv) = conn.accept_stream().await.unwrap();
            let mut reader = BufReader::new(recv);

            let hello = read_frame(&mut reader).await.unwrap().unwrap();
            let hello_id = match hello {
                JsonRpcMessage::Request { id, .. } => id,
                other => panic!("expected hello, got {other:?}"),
            };
            let welcome = JsonRpcMessage::response(
                hello_id,
                &WelcomeResult {
                    protocol_version: PROTOCOL_VERSION,
                    pairing_state: PairingState::Paired,
                    heartbeat_interval_secs: 30,
                    runner_id: None,
                    capabilities: None,
                    gateway_addr: None,
                    readopted_sessions: None,
                },
            )
            .unwrap();
            write_frame(&mut send, &welcome).await.unwrap();

            let unpaired =
                JsonRpcMessage::notification(METHOD_RUNNER_UNPAIRED, &json!({})).unwrap();
            write_frame(&mut send, &unpaired).await.unwrap();
            sleep(Duration::from_millis(100)).await;
            gateway.close().await;
        });

        let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
        let (_reload_tx, reload_rx) = watch::channel(0u64);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let worker = tokio::spawn(LinkWorker::run(
            dir.path().to_path_buf(),
            worker_store,
            Arc::clone(&status),
            reload_rx,
            shutdown_rx,
            test_session_manager(dir.path()),
        ));

        wait_until(Duration::from_secs(10), || {
            let dir_path = dir.path().to_path_buf();
            let status = Arc::clone(&status);
            let adapter = adapter.clone();
            async move {
                if status.read().await.state != LinkState::Unpaired {
                    return false;
                }
                let store = KeyStore::with_adapter(&dir_path, true, false, Box::new(adapter));
                PairingRecord::load(&dir_path).unwrap().is_none() && store.load().unwrap().is_none()
            }
        })
        .await;

        shutdown_tx.send(true).unwrap();
        timeout(Duration::from_secs(5), worker)
            .await
            .expect("worker stops cleanly")
            .unwrap();
        gw_task.await.unwrap();
    }

    // Part 2: QUIC `LinkError::Refused` (NOT_ALLOWED) after handshake.
    {
        let dir = tempfile::tempdir().unwrap();
        let adapter = MemoryKeyring::default();
        let key_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));
        let worker_store =
            KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));

        let gateway = bind_loopback_gateway(generate_secret(), None).await;
        let gateway_addr = gateway.addr().await.unwrap();
        seed_pairing(dir.path(), &key_store, gateway_addr, PairingState::Paired);

        let gw_task = tokio::spawn(async move {
            // Refuses every key with NOT_ALLOWED (code 1).
            let _ = timeout(Duration::from_secs(5), gateway.accept(&|_| false)).await;
            gateway.close().await;
        });

        let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
        let (_reload_tx, reload_rx) = watch::channel(0u64);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let worker = tokio::spawn(LinkWorker::run(
            dir.path().to_path_buf(),
            worker_store,
            Arc::clone(&status),
            reload_rx,
            shutdown_rx,
            test_session_manager(dir.path()),
        ));

        wait_until(Duration::from_secs(10), || {
            let dir_path = dir.path().to_path_buf();
            let status = Arc::clone(&status);
            let adapter = adapter.clone();
            async move {
                if status.read().await.state != LinkState::Unpaired {
                    return false;
                }
                let store = KeyStore::with_adapter(&dir_path, true, false, Box::new(adapter));
                PairingRecord::load(&dir_path).unwrap().is_none() && store.load().unwrap().is_none()
            }
        })
        .await;

        shutdown_tx.send(true).unwrap();
        timeout(Duration::from_secs(5), worker)
            .await
            .expect("worker stops cleanly")
            .unwrap();
        gw_task.abort();
    }
}

#[tokio::test]
async fn worker_preserves_pairing_on_unsupported_protocol_error() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MemoryKeyring::default();
    let key_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));
    let worker_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));

    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (record, key, runner_public_id) =
        seed_pairing(dir.path(), &key_store, gateway_addr, PairingState::Paired);

    let gw_task = tokio::spawn(async move {
        let conn = gateway.accept(&|id| id == runner_public_id).await.unwrap();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);
        let hello = read_frame(&mut reader).await.unwrap().unwrap();
        let hello_id = match hello {
            JsonRpcMessage::Request { id, .. } => id,
            other => panic!("expected hello, got {other:?}"),
        };
        let err_msg = JsonRpcMessage::error(
            Some(hello_id),
            -32010,
            "UNSUPPORTED_PROTOCOL",
            Some(json!({ "supported": [2] })),
        );
        write_frame(&mut send, &err_msg).await.unwrap();
        let _ = send.finish();
        sleep(Duration::from_millis(100)).await;
        gateway.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        test_session_manager(dir.path()),
    ));

    wait_until(Duration::from_secs(10), || {
        let status = Arc::clone(&status);
        async move { status.read().await.state == LinkState::UpdateRequired }
    })
    .await;

    // Pairing metadata and runner secret key must remain completely intact!
    assert_eq!(PairingRecord::load(dir.path()).unwrap(), Some(record));
    assert_eq!(*key_store.load().unwrap().unwrap().0, *key);
    assert!(status.read().await.last_error.is_some());

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .expect("worker stops cleanly")
        .unwrap();
    gw_task.await.unwrap();
}

#[tokio::test]
async fn worker_reconnects_after_gateway_drop() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MemoryKeyring::default();
    let key_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));
    let worker_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));

    let gw_secret = generate_secret();
    let gateway1 = bind_loopback_gateway(gw_secret, None).await;
    let gateway_addr = gateway1.addr().await.unwrap();
    let gw_socket_addr = gateway_addr.direct[0];
    let (_, _, runner_public_id) =
        seed_pairing(dir.path(), &key_store, gateway_addr, PairingState::Paired);

    let (drop_tx, drop_rx) = tokio::sync::oneshot::channel::<()>();
    let (reconnected_tx, reconnected_rx) = tokio::sync::oneshot::channel::<()>();

    let expected_pub = runner_public_id.clone();
    let gw_task = tokio::spawn(async move {
        // First connection
        let conn1 = gateway1.accept(&|id| id == expected_pub).await.unwrap();
        let (mut send1, recv1) = conn1.accept_stream().await.unwrap();
        let mut reader1 = BufReader::new(recv1);
        let hello1 = read_frame(&mut reader1).await.unwrap().unwrap();
        let id1 = match hello1 {
            JsonRpcMessage::Request { id, .. } => id,
            other => panic!("expected hello1, got {other:?}"),
        };
        let welcome1 = JsonRpcMessage::response(
            id1,
            &WelcomeResult {
                protocol_version: PROTOCOL_VERSION,
                pairing_state: PairingState::Paired,
                heartbeat_interval_secs: 30,
                runner_id: None,
                capabilities: None,
                gateway_addr: None,
                readopted_sessions: None,
            },
        )
        .unwrap();
        write_frame(&mut send1, &welcome1).await.unwrap();

        // Wait for signal to drop gateway1
        let _ = drop_rx.await;
        drop(send1);
        drop(reader1);
        drop(conn1);
        gateway1.close().await;

        // Re-bind gateway2 with the same identity and loopback socket address.
        let gateway2 = bind_loopback_gateway(gw_secret, Some(gw_socket_addr)).await;
        let conn2 = gateway2.accept(&|id| id == expected_pub).await.unwrap();
        let (mut send2, recv2) = conn2.accept_stream().await.unwrap();
        let mut reader2 = BufReader::new(recv2);
        let hello2 = read_frame(&mut reader2).await.unwrap().unwrap();
        let id2 = match hello2 {
            JsonRpcMessage::Request { id, .. } => id,
            other => panic!("expected hello2, got {other:?}"),
        };
        let welcome2 = JsonRpcMessage::response(
            id2,
            &WelcomeResult {
                protocol_version: PROTOCOL_VERSION,
                pairing_state: PairingState::Paired,
                heartbeat_interval_secs: 30,
                runner_id: None,
                capabilities: None,
                gateway_addr: None,
                readopted_sessions: None,
            },
        )
        .unwrap();
        write_frame(&mut send2, &welcome2).await.unwrap();
        let _ = reconnected_tx.send(());

        sleep(Duration::from_millis(200)).await;
        gateway2.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        test_session_manager(dir.path()),
    ));

    // Wait for first connection.
    wait_until(Duration::from_secs(10), || {
        let status = Arc::clone(&status);
        async move { status.read().await.state == LinkState::Connected }
    })
    .await;

    // Trigger gateway drop and verify reconnect succeeds.
    drop_tx.send(()).unwrap();
    timeout(Duration::from_secs(15), reconnected_rx)
        .await
        .expect("worker reconnects within 15s")
        .unwrap();

    wait_until(Duration::from_secs(10), || {
        let status = Arc::clone(&status);
        async move { status.read().await.state == LinkState::Connected }
    })
    .await;

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .expect("worker stops cleanly")
        .unwrap();
    gw_task.await.unwrap();
}

#[tokio::test]
async fn unpair_notifies_reachable_gateway_and_succeeds_locally_when_offline() {
    // Case 1: reachable gateway receives `runner.unpair`.
    {
        let dir = tempfile::tempdir().unwrap();
        let key_store = test_key_store(dir.path());
        let gateway = bind_loopback_gateway(generate_secret(), None).await;
        let gateway_addr = gateway.addr().await.unwrap();
        let (record, _, runner_public_id) =
            seed_pairing(dir.path(), &key_store, gateway_addr, PairingState::Paired);

        let expected_runner_id = record.runner_id.clone();
        let gw_task = tokio::spawn(async move {
            let conn = gateway.accept(&|id| id == runner_public_id).await.unwrap();
            let (mut send, recv) = conn.accept_stream().await.unwrap();
            let mut reader = BufReader::new(recv);
            let req = read_frame(&mut reader)
                .await
                .unwrap()
                .expect("unpair frame");
            let (id, params) = match req {
                JsonRpcMessage::Request { id, method, params } => {
                    assert_eq!(method, METHOD_RUNNER_UNPAIR);
                    (id, serde_json::from_value::<UnpairParams>(params).unwrap())
                }
                other => panic!("expected runner.unpair request, got {other:?}"),
            };
            assert_eq!(params.runner_id, expected_runner_id);
            let resp = JsonRpcMessage::response(id, &json!({ "ok": true })).unwrap();
            write_frame(&mut send, &resp).await.unwrap();
            let _ = send.finish();
            sleep(Duration::from_millis(50)).await;
            gateway.close().await;
        });

        let outcome = timeout(
            Duration::from_secs(10),
            unpair_runner(dir.path(), &key_store),
        )
        .await
        .expect("unpair completes within 10s")
        .unwrap();
        assert_eq!(
            outcome,
            UnpairOutcome {
                notified_factory: true,
                was_paired: true,
            }
        );
        assert_eq!(PairingRecord::load(dir.path()).unwrap(), None);
        assert_eq!(key_store.load().unwrap(), None);
        gw_task.await.unwrap();
    }

    // Case 2: offline gateway -> local state wiped cleanly within 5s timeout, notified_factory = false.
    {
        let dir = tempfile::tempdir().unwrap();
        let key_store = test_key_store(dir.path());
        let gateway = bind_loopback_gateway(generate_secret(), None).await;
        let offline_addr = gateway.addr().await.unwrap();
        gateway.close().await;

        seed_pairing(dir.path(), &key_store, offline_addr, PairingState::Paired);

        let outcome = timeout(
            Duration::from_secs(10),
            unpair_runner(dir.path(), &key_store),
        )
        .await
        .expect("offline unpair completes within bounded timeout")
        .unwrap();
        assert_eq!(
            outcome,
            UnpairOutcome {
                notified_factory: false,
                was_paired: true,
            }
        );
        assert_eq!(PairingRecord::load(dir.path()).unwrap(), None);
        assert_eq!(key_store.load().unwrap(), None);

        // Case 3: already unpaired is idempotent.
        let again = unpair_runner(dir.path(), &key_store).await.unwrap();
        assert_eq!(
            again,
            UnpairOutcome {
                notified_factory: false,
                was_paired: false,
            }
        );
    }
}

#[tokio::test]
async fn worker_handles_reload_from_unpaired_to_paired_and_settings_update() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MemoryKeyring::default();
    let key_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));
    let worker_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        test_session_manager(dir.path()),
    ));

    // Starts unpaired.
    wait_until(Duration::from_secs(2), || {
        let status = Arc::clone(&status);
        async move { status.read().await.state == LinkState::Unpaired }
    })
    .await;

    // Now spin up a gateway, seed pairing, and notify reload.
    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (_, _, runner_public_id) =
        seed_pairing(dir.path(), &key_store, gateway_addr, PairingState::Paired);

    let (cap_tx, cap_rx) = tokio::sync::oneshot::channel::<u32>();
    let gw_task = tokio::spawn(async move {
        let conn = gateway.accept(&|id| id == runner_public_id).await.unwrap();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);
        let hello = read_frame(&mut reader).await.unwrap().unwrap();
        let id = match hello {
            JsonRpcMessage::Request { id, .. } => id,
            other => panic!("expected hello, got {other:?}"),
        };
        let welcome = JsonRpcMessage::response(
            id,
            &WelcomeResult {
                protocol_version: PROTOCOL_VERSION,
                pairing_state: PairingState::Paired,
                heartbeat_interval_secs: 60,
                runner_id: None,
                capabilities: None,
                gateway_addr: None,
                readopted_sessions: None,
            },
        )
        .unwrap();
        write_frame(&mut send, &welcome).await.unwrap();

        // Wait for settings-triggered heartbeat with updated capacity = 7.
        let hb = timeout(Duration::from_secs(5), read_frame(&mut reader))
            .await
            .expect("heartbeat after settings reload")
            .unwrap()
            .expect("heartbeat frame");
        let (hb_id, params) = match hb {
            JsonRpcMessage::Request { id, method, params } => {
                assert_eq!(method, METHOD_HEARTBEAT);
                (
                    id,
                    serde_json::from_value::<HeartbeatParams>(params).unwrap(),
                )
            }
            other => panic!("expected heartbeat, got {other:?}"),
        };
        let _ = cap_tx.send(params.capacity);
        let resp = JsonRpcMessage::response(hb_id, &HeartbeatResult::default()).unwrap();
        write_frame(&mut send, &resp).await.unwrap();
        sleep(Duration::from_millis(100)).await;
        gateway.close().await;
    });

    reload_tx.send(1).unwrap();
    wait_until(Duration::from_secs(10), || {
        let status = Arc::clone(&status);
        async move { status.read().await.state == LinkState::Connected }
    })
    .await;

    // Update settings.json capacity override to 7 and trigger reload.
    Settings {
        capacity: Some(7),
        ..Settings::default()
    }
    .save(dir.path())
    .unwrap();
    reload_tx.send(2).unwrap();

    let reported_cap = timeout(Duration::from_secs(5), cap_rx)
        .await
        .expect("gateway received updated capacity")
        .unwrap();
    assert_eq!(reported_cap, 7);
    assert_eq!(status.read().await.capacity, Some(7));

    // Remove pairing externally and reload -> worker cleanly returns to Unpaired idle.
    PairingRecord::remove(dir.path()).unwrap();
    key_store.delete().unwrap();
    reload_tx.send(3).unwrap();
    wait_until(Duration::from_secs(5), || {
        let status = Arc::clone(&status);
        async move { status.read().await.state == LinkState::Unpaired }
    })
    .await;

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .expect("worker shuts down cleanly")
        .unwrap();
    gw_task.await.unwrap();
}

#[derive(Clone, Default)]
struct FailingDeleteKeyring {
    inner: MemoryKeyring,
}

impl OsKeyringAdapter for FailingDeleteKeyring {
    fn load(&self, account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError> {
        self.inner.load(account)
    }

    fn store(&self, account: &str, key: &[u8; 32]) -> Result<(), KeyringProbeError> {
        self.inner.store(account, key)
    }

    fn delete(&self, _account: &str) -> Result<(), KeyringProbeError> {
        Err(KeyringProbeError::LockedOrFailed(
            "simulated keyring delete failure".to_owned(),
        ))
    }
}

#[tokio::test]
async fn worker_unpaired_preserves_cleanup_error_and_stops_reconnecting() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FailingDeleteKeyring::default();
    let key_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));
    let worker_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));

    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (_, _, runner_public_id) =
        seed_pairing(dir.path(), &key_store, gateway_addr, PairingState::Paired);

    let accept_count = Arc::new(AtomicUsize::new(0));
    let accept_count_gw = Arc::clone(&accept_count);
    let (gw_stop_tx, mut gw_stop_rx) = watch::channel(false);

    let gw_task = tokio::spawn(async move {
        let allow = |id: &str| id == runner_public_id;
        let mut held = Vec::new();
        loop {
            let conn = tokio::select! {
                _ = gw_stop_rx.changed() => break,
                res = gateway.accept(&allow) => match res {
                    Ok(conn) => conn,
                    Err(_) => break,
                },
            };
            let seen = accept_count_gw.fetch_add(1, Ordering::SeqCst) + 1;
            if seen == 1 {
                let (mut send, recv) = conn.accept_stream().await.unwrap();
                let mut reader = BufReader::new(recv);
                let hello = read_frame(&mut reader).await.unwrap().unwrap();
                let hello_id = match hello {
                    JsonRpcMessage::Request { id, .. } => id,
                    other => panic!("expected hello, got {other:?}"),
                };
                let welcome = JsonRpcMessage::response(
                    hello_id,
                    &WelcomeResult {
                        protocol_version: PROTOCOL_VERSION,
                        pairing_state: PairingState::Paired,
                        heartbeat_interval_secs: 30,
                        runner_id: None,
                        capabilities: None,
                        gateway_addr: None,
                        readopted_sessions: None,
                    },
                )
                .unwrap();
                write_frame(&mut send, &welcome).await.unwrap();
                let unpaired =
                    JsonRpcMessage::notification(METHOD_RUNNER_UNPAIRED, &json!({})).unwrap();
                write_frame(&mut send, &unpaired).await.unwrap();
                held.push((conn, send, reader));
            }
        }
        drop(held);
        gateway.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        test_session_manager(dir.path()),
    ));

    // Wait for `runner.unpaired` to remove pairing.json and transition to Unpaired with error.
    wait_until(Duration::from_secs(10), || {
        let dir_path = dir.path().to_path_buf();
        let status = Arc::clone(&status);
        async move {
            PairingRecord::load(&dir_path).unwrap().is_none()
                && status.read().await.state == LinkState::Unpaired
                && status.read().await.last_error.is_some()
        }
    })
    .await;

    // Wait briefly to confirm the worker stays parked instead of looping/clobbering or reconnecting.
    sleep(Duration::from_millis(250)).await;
    let snap = status.read().await.clone();
    assert_eq!(snap.state, LinkState::Unpaired);
    assert!(
        snap.last_error
            .as_deref()
            .is_some_and(|err| err.contains("simulated keyring delete failure")),
        "expected cleanup error to be preserved, got: {:?}",
        snap.last_error
    );
    assert_eq!(
        accept_count.load(Ordering::SeqCst),
        1,
        "worker must not reconnect after runner.unpaired"
    );

    // An explicit reload wakes the parked worker and re-evaluates disk state cleanly.
    reload_tx.send(1).unwrap();
    wait_until(Duration::from_secs(5), || {
        let status = Arc::clone(&status);
        async move {
            let s = status.read().await;
            s.state == LinkState::Unpaired && s.last_error.is_none()
        }
    })
    .await;

    let _ = gw_stop_tx.send(true);
    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .expect("worker stops cleanly")
        .unwrap();
    gw_task.await.unwrap();
}

#[tokio::test]
async fn worker_welcome_preserves_pairing_save_error() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MemoryKeyring::default();
    let key_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));
    let worker_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));

    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (_, _, runner_public_id) = seed_pairing(
        dir.path(),
        &key_store,
        gateway_addr,
        PairingState::NeedsCopilot,
    );

    let pairing_path = dir.path().join(PAIRING_FILE);
    let gw_task = tokio::spawn(async move {
        let conn = gateway.accept(&|id| id == runner_public_id).await.unwrap();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);
        let hello = read_frame(&mut reader).await.unwrap().unwrap();
        let hello_id = match hello {
            JsonRpcMessage::Request { id, .. } => id,
            other => panic!("expected hello, got {other:?}"),
        };

        // Replace `pairing.json` with a directory after `hello` so `pairing.save()` fails when
        // applying `welcome.pairing_state`.
        fs::remove_file(&pairing_path).unwrap();
        fs::create_dir(&pairing_path).unwrap();

        let welcome = JsonRpcMessage::response(
            hello_id,
            &WelcomeResult {
                protocol_version: PROTOCOL_VERSION,
                pairing_state: PairingState::Paired,
                heartbeat_interval_secs: 30,
                runner_id: None,
                capabilities: None,
                gateway_addr: None,
                readopted_sessions: None,
            },
        )
        .unwrap();
        write_frame(&mut send, &welcome).await.unwrap();

        sleep(Duration::from_millis(300)).await;
        gateway.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        test_session_manager(dir.path()),
    ));

    wait_until(Duration::from_secs(10), || {
        let status = Arc::clone(&status);
        async move { status.read().await.state == LinkState::Connected }
    })
    .await;

    let snap = status.read().await.clone();
    assert_eq!(snap.state, LinkState::Connected);
    assert_eq!(snap.pairing_state, Some(PairingState::Paired));
    assert!(
        snap.last_error
            .as_deref()
            .is_some_and(|err| err.contains("could not write")),
        "expected welcome pairing.save error to be preserved, got: {:?}",
        snap.last_error
    );

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .expect("worker stops cleanly")
        .unwrap();
    gw_task.await.unwrap();
}

#[tokio::test]
async fn stale_session_save_and_wipe_do_not_clobber_replacement_pairing() {
    let dir = tempfile::tempdir().unwrap();
    let key_store = test_key_store(dir.path());

    let old_secret = Zeroizing::new(generate_secret());
    let new_secret = Zeroizing::new(generate_secret());
    let gw_old = LinkAddr {
        id: public_id_from_secret(&generate_secret()),
        direct: vec![SocketAddr::from((Ipv4Addr::LOCALHOST, 41001))],
        relay: None,
    };
    let gw_new = LinkAddr {
        id: public_id_from_secret(&generate_secret()),
        direct: vec![SocketAddr::from((Ipv4Addr::LOCALHOST, 41002))],
        relay: None,
    };

    // Disk now holds a replacement PendingClaim pairing with `new_secret`.
    key_store.store(&new_secret).unwrap();
    let replacement = PairingRecord {
        version: PAIRING_VERSION,
        runner_id: String::new(),
        instance_name: "New Factory".to_owned(),
        runner_name: "box".to_owned(),
        gateway: gw_new.clone(),
        paired_at: "2026-12-11T12:00:00Z".to_owned(),
        state: PairingState::PendingClaim,
    };
    replacement.save(dir.path()).unwrap();

    // A delayed state save from the old session must NOT overwrite `replacement`.
    let old_record = PairingRecord {
        version: PAIRING_VERSION,
        runner_id: "old-runner-id".to_owned(),
        instance_name: "Old Factory".to_owned(),
        runner_name: "box".to_owned(),
        gateway: gw_old.clone(),
        paired_at: "2026-12-10T12:00:00Z".to_owned(),
        state: PairingState::Paired,
    };
    super::save_pairing_locked(dir.path(), &key_store, &old_secret, &old_record)
        .await
        .unwrap();
    assert_eq!(
        PairingRecord::load(dir.path()).unwrap().as_ref(),
        Some(&replacement),
        "stale session save must not overwrite replacement PendingClaim record"
    );

    // A late revocation from the old session must NOT delete `replacement` or `new_secret`.
    let outcome =
        super::wipe_if_current_session(dir.path(), &key_store, &old_secret, &gw_old.id).await;
    assert!(matches!(outcome, super::SessionOutcome::Reload));
    assert_eq!(
        PairingRecord::load(dir.path()).unwrap().as_ref(),
        Some(&replacement),
        "stale session wipe must not delete replacement pairing.json"
    );
    let (disk_key, _) = key_store.load().unwrap().unwrap();
    assert_eq!(
        *disk_key, *new_secret,
        "stale session wipe must not delete replacement key"
    );
}

#[tokio::test]
async fn worker_keeps_pending_claim_when_welcome_omits_runner_id() {
    let dir = tempfile::tempdir().unwrap();
    let shared_adapter = MemoryKeyring::default();
    let key_store =
        KeyStore::with_adapter(dir.path(), true, false, Box::new(shared_adapter.clone()));
    let worker_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(shared_adapter));

    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let runner_secret = Zeroizing::new(generate_secret());
    key_store.store(&runner_secret).unwrap();
    let runner_pub = public_id_from_secret(&runner_secret);

    PairingRecord {
        version: PAIRING_VERSION,
        runner_id: String::new(),
        instance_name: "Factory".to_owned(),
        runner_name: "workstation".to_owned(),
        gateway: gateway_addr,
        paired_at: "2026-12-10T12:00:00Z".to_owned(),
        state: PairingState::PendingClaim,
    }
    .save(dir.path())
    .unwrap();

    let (welcomed_tx, welcomed_rx) = tokio::sync::oneshot::channel();
    let gw_task = tokio::spawn(async move {
        let allow = |id: &str| id == runner_pub;
        let conn = gateway.accept(&allow).await.unwrap();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);
        if let Some(JsonRpcMessage::Request { id, .. }) = read_frame(&mut reader).await.unwrap() {
            let welcome = JsonRpcMessage::response(
                id,
                &WelcomeResult {
                    protocol_version: PROTOCOL_VERSION,
                    pairing_state: PairingState::Paired,
                    heartbeat_interval_secs: 30,
                    runner_id: None,
                    capabilities: None,
                    gateway_addr: None,
                    readopted_sessions: None,
                },
            )
            .unwrap();
            write_frame(&mut send, &welcome).await.unwrap();
            let _ = welcomed_tx.send(());
        }
        sleep(Duration::from_millis(150)).await;
        gateway.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        test_session_manager(dir.path()),
    ));

    timeout(Duration::from_secs(5), welcomed_rx)
        .await
        .unwrap()
        .unwrap();
    wait_until(Duration::from_secs(5), || {
        let status = Arc::clone(&status);
        async move { status.read().await.state == LinkState::Connected }
    })
    .await;

    let still_pending = PairingRecord::load(dir.path()).unwrap().unwrap();
    assert_eq!(still_pending.state, PairingState::PendingClaim);
    assert!(
        still_pending.runner_id.is_empty(),
        "runner_id must not be synthesized from public key when welcome omits runnerId"
    );
    assert!(
        status
            .read()
            .await
            .last_error
            .as_deref()
            .is_some_and(|e| e.contains("runnerId"))
    );

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .unwrap()
        .unwrap();
    gw_task.await.unwrap();
}

#[tokio::test]
async fn pair_timeout_after_send_keeps_provisional_identity_and_worker_reconciles_on_welcome() {
    let dir = tempfile::tempdir().unwrap();
    let shared_adapter = MemoryKeyring::default();
    let key_store =
        KeyStore::with_adapter(dir.path(), true, false, Box::new(shared_adapter.clone()));
    let worker_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(shared_adapter));

    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let ticket =
        PairingTicket::encode_for_test(&gateway_addr, "single-use-secret", Some("Factory"));

    let (reconciled_tx, reconciled_rx) = tokio::sync::oneshot::channel();
    let gw_task = tokio::spawn(async move {
        let allow_all = |_: &str| true;
        // 1. Accept pair.claim, consume the single-use ticket, bind peer key, then stall past timeout.
        let conn1 = gateway.accept(&allow_all).await.unwrap();
        let bound_peer = conn1.remote_id();
        let (_send1, recv1) = conn1.accept_stream().await.unwrap();
        let mut reader1 = BufReader::new(recv1);
        let claim = read_frame(&mut reader1).await.unwrap().unwrap();
        assert!(
            matches!(claim, JsonRpcMessage::Request { ref method, .. } if method == METHOD_PAIR_CLAIM)
        );

        // 2. When the runner daemon connects using the provisional key, accept and reconcile via welcome.
        let allow_bound = |id: &str| id == bound_peer;
        let conn2 = timeout(Duration::from_secs(10), gateway.accept(&allow_bound))
            .await
            .expect("worker connected with provisional key")
            .unwrap();
        let (mut send2, recv2) = conn2.accept_stream().await.unwrap();
        let mut reader2 = BufReader::new(recv2);
        let hello = read_frame(&mut reader2).await.unwrap().unwrap();
        if let JsonRpcMessage::Request { id, method, .. } = hello {
            assert_eq!(method, METHOD_HELLO);
            let welcome = JsonRpcMessage::response(
                id,
                &serde_json::json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "pairingState": "paired",
                    "heartbeatIntervalSecs": 30,
                    "runnerId": "runner-reconciled-42"
                }),
            )
            .unwrap();
            write_frame(&mut send2, &welcome).await.unwrap();
            let _ = reconciled_tx.send(());
        }
        sleep(Duration::from_millis(100)).await;
        drop(conn1);
        drop(conn2);
        gateway.close().await;
    });

    let err = super::pair_with_gateway_with_timeout(
        dir.path(),
        &key_store,
        &ticket,
        Some("workstation".to_owned()),
        Duration::from_millis(300),
    )
    .await
    .expect_err("stalled pair.claim must return UncertainClaim");
    assert!(
        matches!(err, LinkClientError::UncertainClaim(_)),
        "got {err:?}"
    );

    // Provisional key and PendingClaim record remain on disk so the single-use claim is not stranded.
    let provisional = PairingRecord::load(dir.path()).unwrap().unwrap();
    assert_eq!(provisional.state, PairingState::PendingClaim);
    assert!(key_store.load().unwrap().is_some());

    // Start LinkWorker: it connects with the provisional key and reconciles pairing.json.
    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        test_session_manager(dir.path()),
    ));

    timeout(Duration::from_secs(10), reconciled_rx)
        .await
        .expect("gateway received hello")
        .unwrap();
    wait_until(Duration::from_secs(5), || async {
        matches!(
            PairingRecord::load(dir.path()),
            Ok(Some(rec)) if rec.state == PairingState::Paired && rec.runner_id == "runner-reconciled-42"
        )
    })
    .await;

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .unwrap()
        .unwrap();
    gw_task.await.unwrap();
}

#[tokio::test]
async fn worker_reconnects_when_gateway_stops_acknowledging_heartbeats() {
    let dir = tempfile::tempdir().unwrap();
    let key_store = test_key_store(dir.path());
    let worker_store = test_key_store(dir.path());

    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (_, _, runner_public_id) =
        seed_pairing(dir.path(), &key_store, gateway_addr, PairingState::Paired);

    // Sync the worker's in-memory keyring with the seeded key.
    let (seeded_key, _) = key_store.load().unwrap().unwrap();
    worker_store.store(&seeded_key).unwrap();

    let (reconnected_tx, reconnected_rx) = tokio::sync::oneshot::channel();
    let gw_task = tokio::spawn(async move {
        let allow = |id: &str| id == runner_public_id;
        // First connection: complete hello/welcome, then swallow heartbeats without replying.
        let conn1 = gateway.accept(&allow).await.unwrap();
        let (mut send1, recv1) = conn1.accept_stream().await.unwrap();
        let mut reader1 = BufReader::new(recv1);
        let hello1 = read_frame(&mut reader1).await.unwrap().unwrap();
        if let JsonRpcMessage::Request { id, .. } = hello1 {
            let welcome = JsonRpcMessage::response(
                id,
                &WelcomeResult {
                    protocol_version: PROTOCOL_VERSION,
                    pairing_state: PairingState::Paired,
                    heartbeat_interval_secs: 1,
                    runner_id: None,
                    capabilities: None,
                    gateway_addr: None,
                    readopted_sessions: None,
                },
            )
            .unwrap();
            write_frame(&mut send1, &welcome).await.unwrap();
        }
        // Hold first connection open while ignoring heartbeats until the runner reconnects.
        let conn2 = timeout(Duration::from_secs(10), gateway.accept(&allow))
            .await
            .expect("worker must reconnect after unacknowledged heartbeat timeout")
            .unwrap();
        let _ = reconnected_tx.send(());
        drop(conn1);
        drop(conn2);
        gateway.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        test_session_manager(dir.path()),
    ));

    timeout(Duration::from_secs(10), reconnected_rx)
        .await
        .expect("worker reconnected after missed heartbeat deadline")
        .unwrap();

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .expect("worker stops cleanly")
        .unwrap();
    gw_task.await.unwrap();
}

#[tokio::test]
async fn concurrent_pair_attempts_serialize_via_pairing_lock() {
    let dir = tempfile::tempdir().unwrap();
    let gw1 = bind_loopback_gateway(generate_secret(), None).await;
    let gw1_addr = gw1.addr().await.unwrap();
    let gw2 = bind_loopback_gateway(generate_secret(), None).await;
    let gw2_addr = gw2.addr().await.unwrap();

    let ticket1 = PairingTicket::encode_for_test(&gw1_addr, "secret-one", Some("Factory 1"));
    let ticket2 = PairingTicket::encode_for_test(&gw2_addr, "secret-two", Some("Factory 2"));

    let (stop_tx, stop_rx1) = watch::channel(false);
    let stop_rx2 = stop_tx.subscribe();

    let serve = |gw: LinkEndpoint,
                 runner_id: &'static str,
                 instance: &'static str,
                 mut stop: watch::Receiver<bool>| {
        tokio::spawn(async move {
            let allow_all = |_: &str| true;
            let conn = tokio::select! {
                _ = stop.changed() => {
                    gw.close().await;
                    return None;
                }
                res = gw.accept(&allow_all) => res.ok()?,
            };
            let peer_id = conn.remote_id();
            let (mut send, recv) = conn.accept_stream().await.ok()?;
            let mut reader = BufReader::new(recv);
            let frame = read_frame(&mut reader).await.ok()??;
            if let JsonRpcMessage::Request { id, .. } = frame {
                sleep(Duration::from_millis(80)).await;
                let reply = JsonRpcMessage::response(
                    id,
                    &PairClaimResult {
                        runner_id: runner_id.to_owned(),
                        instance_name: instance.to_owned(),
                        state: PairingState::Paired,
                    },
                )
                .unwrap();
                let _ = write_frame(&mut send, &reply).await;
            }
            sleep(Duration::from_millis(50)).await;
            gw.close().await;
            Some((runner_id, peer_id))
        })
    };

    let t_gw1 = serve(gw1, "runner-1", "Factory 1", stop_rx1);
    let t_gw2 = serve(gw2, "runner-2", "Factory 2", stop_rx2);

    let shared_adapter = MemoryKeyring::default();
    let ks1 = KeyStore::with_adapter(dir.path(), true, false, Box::new(shared_adapter.clone()));
    let ks2 = KeyStore::with_adapter(dir.path(), true, false, Box::new(shared_adapter.clone()));
    let p1 = dir.path().to_path_buf();
    let p2 = dir.path().to_path_buf();

    let (r1, r2) = tokio::join!(
        pair_with_gateway(&p1, &ks1, &ticket1, Some("box-1".to_owned())),
        pair_with_gateway(&p2, &ks2, &ticket2, Some("box-2".to_owned())),
    );
    let _ = stop_tx.send(true);
    let peer1 = t_gw1.await.unwrap();
    let peer2 = t_gw2.await.unwrap();

    let winner = match (r1, r2) {
        (Ok(rec), Err(LinkClientError::AlreadyPaired)) => rec,
        (Err(LinkClientError::AlreadyPaired), Ok(rec)) => rec,
        (a, b) => panic!("expected one winner and one AlreadyPaired, got ({a:?}, {b:?})"),
    };
    let stored = PairingRecord::load(dir.path()).unwrap().unwrap();
    assert_eq!(stored, winner);
    let (stored_key, _) = ks1.load().unwrap().unwrap();
    let stored_pub = public_id_from_secret(&stored_key);
    let expected_peer = [peer1, peer2]
        .into_iter()
        .flatten()
        .find(|(rid, _)| *rid == stored.runner_id)
        .map(|(_, pid)| pid)
        .expect("winner gateway must have seen the claim");
    assert_eq!(
        stored_pub, expected_peer,
        "stored private key must match the gateway that accepted pairing.json"
    );
}

#[test]
fn checked_heartbeat_schedule_rejects_overflowing_intervals() {
    let now = Instant::now();
    assert!(super::checked_heartbeat_schedule(now, u64::MAX).is_none());
    assert!(super::checked_heartbeat_schedule(now, 86_401).is_none());
    let (first, interval, ack) = super::checked_heartbeat_schedule(now, 30).unwrap();
    assert!(first >= now);
    assert_eq!(interval, Duration::from_secs(30));
    assert_eq!(ack, Duration::from_secs(15));
}

#[test]
fn default_runner_name_is_non_empty_and_sanitized() {
    let name = default_runner_name();
    assert!(!name.trim().is_empty());
    assert!(name.len() <= 64);
    assert!(name.chars().all(|ch| !ch.is_control()));

    assert_eq!(
        sanitize_runner_name("  My Workstation\r\n "),
        Some("My-Workstation".to_owned())
    );
    assert_eq!(sanitize_runner_name("   \0\t\n  "), None);
}

#[test]
fn rfc3339_formatting_and_snapshot_wire_serialization() {
    assert_eq!(format_unix_rfc3339(0), "1970-01-01T00:00:00Z");
    assert_eq!(format_unix_rfc3339(1_709_251_199), "2024-02-29T23:59:59Z");
    assert_eq!(format_unix_rfc3339(1_796_904_000), "2026-12-10T12:00:00Z");

    let snap = LinkSnapshot {
        state: LinkState::UpdateRequired,
        path: Some("direct".to_owned()),
        capacity: Some(4),
        last_heartbeat_at: Some("2026-12-10T12:00:00Z".to_owned()),
        last_error: Some("UNSUPPORTED_PROTOCOL".to_owned()),
        pairing_state: Some(PairingState::NeedsCopilot),
        running_sessions: 0,
        engine_available: None,
    };
    let val = serde_json::to_value(&snap).unwrap();
    assert_eq!(val["state"], "update_required");
    assert_eq!(val["lastHeartbeatAt"], "2026-12-10T12:00:00Z");
    assert_eq!(val["lastError"], "UNSUPPORTED_PROTOCOL");
    assert_eq!(val["pairingState"], "needs_copilot");
}

/// Helper to create a second `KeyStore` handle sharing the same file/keyring dir when a test
/// created an isolated `MemoryKeyring` via `test_key_store`.
fn test_key_store_clone_from(existing: &KeyStore, dir: &Path) -> KeyStore {
    let adapter = MemoryKeyring::default();
    if let Ok(Some((key, _))) = existing.load() {
        adapter.store(existing.account(), &key).unwrap();
    }
    KeyStore::with_adapter(dir, true, false, Box::new(adapter))
}

struct UnavailableKeyring;

impl OsKeyringAdapter for UnavailableKeyring {
    fn load(&self, _account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError> {
        Err(KeyringProbeError::Unavailable("disabled".to_owned()))
    }

    fn store(&self, _account: &str, _key: &[u8; 32]) -> Result<(), KeyringProbeError> {
        Err(KeyringProbeError::Unavailable("disabled".to_owned()))
    }

    fn delete(&self, _account: &str) -> Result<(), KeyringProbeError> {
        Err(KeyringProbeError::Unavailable("disabled".to_owned()))
    }
}

struct LockedKeyring;

impl OsKeyringAdapter for LockedKeyring {
    fn load(&self, _account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError> {
        Err(KeyringProbeError::LockedOrFailed(
            "keyring locked".to_owned(),
        ))
    }

    fn store(&self, _account: &str, _key: &[u8; 32]) -> Result<(), KeyringProbeError> {
        Err(KeyringProbeError::LockedOrFailed(
            "keyring locked".to_owned(),
        ))
    }

    fn delete(&self, _account: &str) -> Result<(), KeyringProbeError> {
        Err(KeyringProbeError::LockedOrFailed(
            "keyring locked".to_owned(),
        ))
    }
}

#[tokio::test]
async fn unpair_cleans_up_corrupt_pairing_and_runner_key_files() {
    let dir = tempfile::tempdir().unwrap();
    let key_store = KeyStore::with_adapter(dir.path(), false, true, Box::new(UnavailableKeyring));

    let pairing_path = dir.path().join(PAIRING_FILE);
    let key_path = dir.path().join("runner.key");
    fs::write(&pairing_path, b"{not-valid-json").unwrap();
    fs::write(&key_path, b"corrupt-short-key").unwrap();

    assert!(PairingRecord::load(dir.path()).is_err());
    assert!(key_store.load().is_err());

    let outcome = unpair_runner(dir.path(), &key_store)
        .await
        .expect("unpair must recover from corrupt local files");
    assert_eq!(
        outcome,
        UnpairOutcome {
            notified_factory: false,
            was_paired: true,
        }
    );
    assert!(
        !pairing_path.exists(),
        "corrupt pairing.json should be removed"
    );
    assert!(!key_path.exists(), "corrupt runner.key should be removed");
    assert_eq!(PairingRecord::load(dir.path()).unwrap(), None);
    assert_eq!(key_store.load().unwrap(), None);

    // Locked OS keyrings must still surface an error from key_store.delete() while still
    // cleaning up pairing.json.
    fs::write(&pairing_path, b"{also-corrupt").unwrap();
    let locked_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(LockedKeyring));
    let err = unpair_runner(dir.path(), &locked_store)
        .await
        .expect_err("locked OS keyring must error on delete");
    assert!(matches!(err, LinkClientError::KeyStore(_)));
    assert!(!pairing_path.exists());
}

#[tokio::test]
async fn worker_updates_pairing_on_welcome_gateway_addr_and_relay_updated_notification() {
    use crate::protocol::{
        CAPABILITY_MCP_SHIM_V1, CAPABILITY_SESSIONS_V1, GatewayRelayUpdatedParams,
        METHOD_GATEWAY_RELAY_UPDATED,
    };

    let dir = tempfile::tempdir().unwrap();
    let key_store = test_key_store(dir.path());
    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (_record, _, runner_public_id) = seed_pairing(
        dir.path(),
        &key_store,
        gateway_addr.clone(),
        PairingState::Paired,
    );

    let refreshed_addr = LinkAddr {
        id: gateway_addr.id.clone(),
        direct: gateway_addr.direct.clone(),
        relay: Some("https://welcome-relay.example.com".to_owned()),
    };
    let refreshed_for_gw = refreshed_addr.clone();
    let expected_public_id = runner_public_id.clone();

    let gw_task = tokio::spawn(async move {
        let conn = gateway
            .accept(&|id| id == expected_public_id)
            .await
            .unwrap();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);

        let hello_frame = read_frame(&mut reader).await.unwrap().expect("hello frame");
        let (hello_id, hello_params) = match hello_frame {
            JsonRpcMessage::Request { id, method, params } => {
                assert_eq!(method, METHOD_HELLO);
                (id, serde_json::from_value::<HelloParams>(params).unwrap())
            }
            other => panic!("expected hello request, got {other:?}"),
        };
        assert_eq!(
            hello_params.capabilities.as_deref(),
            Some(
                &[
                    CAPABILITY_SESSIONS_V1.to_owned(),
                    CAPABILITY_MCP_SHIM_V1.to_owned()
                ][..]
            )
        );

        let welcome = JsonRpcMessage::response(
            hello_id,
            &WelcomeResult {
                protocol_version: PROTOCOL_VERSION,
                pairing_state: PairingState::Paired,
                heartbeat_interval_secs: 30,
                runner_id: None,
                capabilities: Some(vec![
                    CAPABILITY_SESSIONS_V1.to_owned(),
                    CAPABILITY_MCP_SHIM_V1.to_owned(),
                ]),
                gateway_addr: Some(refreshed_for_gw),
                readopted_sessions: None,
            },
        )
        .unwrap();
        write_frame(&mut send, &welcome).await.unwrap();

        // Wait briefly so the runner persists welcome.gatewayAddr, then push gateway.relay_updated.
        sleep(Duration::from_millis(200)).await;
        let relay_notif = JsonRpcMessage::notification(
            METHOD_GATEWAY_RELAY_UPDATED,
            &GatewayRelayUpdatedParams {
                relay: Some("https://migrated-relay.example.com".to_owned()),
            },
        )
        .unwrap();
        write_frame(&mut send, &relay_notif).await.unwrap();

        // Invalid relay URL notification must be ignored without clobbering pairing.json.
        let invalid_notif = JsonRpcMessage::notification(
            METHOD_GATEWAY_RELAY_UPDATED,
            &GatewayRelayUpdatedParams {
                relay: Some("not a valid url".to_owned()),
            },
        )
        .unwrap();
        write_frame(&mut send, &invalid_notif).await.unwrap();

        sleep(Duration::from_millis(300)).await;
        gateway.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        test_key_store_clone_from(&key_store, dir.path()),
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        test_session_manager(dir.path()),
    ));

    // First verify welcome.gatewayAddr persisted the welcome relay URL.
    wait_until(Duration::from_secs(10), || {
        let dir_path = dir.path().to_path_buf();
        async move {
            PairingRecord::load(&dir_path)
                .ok()
                .flatten()
                .and_then(|r| r.gateway.relay)
                .is_some_and(|relay| {
                    relay == "https://welcome-relay.example.com"
                        || relay == "https://migrated-relay.example.com"
                })
        }
    })
    .await;

    // Then verify gateway.relay_updated persisted the migrated relay URL before reconnect.
    wait_until(Duration::from_secs(10), || {
        let dir_path = dir.path().to_path_buf();
        async move {
            PairingRecord::load(&dir_path)
                .ok()
                .flatten()
                .and_then(|r| r.gateway.relay)
                .as_deref()
                == Some("https://migrated-relay.example.com")
        }
    })
    .await;

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .expect("worker stops cleanly on shutdown")
        .unwrap();
    gw_task.await.unwrap();
}

#[tokio::test]
async fn worker_keeps_pending_claim_error_when_welcome_updates_gateway_addr_without_runner_id() {
    let dir = tempfile::tempdir().unwrap();
    let shared_adapter = MemoryKeyring::default();
    let key_store =
        KeyStore::with_adapter(dir.path(), true, false, Box::new(shared_adapter.clone()));
    let worker_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(shared_adapter));

    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let runner_secret = Zeroizing::new(generate_secret());
    key_store.store(&runner_secret).unwrap();
    let runner_pub = public_id_from_secret(&runner_secret);

    PairingRecord {
        version: PAIRING_VERSION,
        runner_id: String::new(),
        instance_name: "Factory".to_owned(),
        runner_name: "workstation".to_owned(),
        gateway: gateway_addr.clone(),
        paired_at: "2026-12-10T12:00:00Z".to_owned(),
        state: PairingState::PendingClaim,
    }
    .save(dir.path())
    .unwrap();

    let updated_addr = LinkAddr {
        id: gateway_addr.id.clone(),
        direct: gateway_addr.direct.clone(),
        relay: Some("https://updated-relay.example.com".to_owned()),
    };
    let updated_addr_for_gw = updated_addr.clone();

    let (welcomed_tx, welcomed_rx) = tokio::sync::oneshot::channel();
    let gw_task = tokio::spawn(async move {
        let allow = |id: &str| id == runner_pub;
        let conn = gateway.accept(&allow).await.unwrap();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);
        if let Some(JsonRpcMessage::Request { id, .. }) = read_frame(&mut reader).await.unwrap() {
            let welcome = JsonRpcMessage::response(
                id,
                &WelcomeResult {
                    protocol_version: PROTOCOL_VERSION,
                    pairing_state: PairingState::Paired,
                    heartbeat_interval_secs: 30,
                    runner_id: None,
                    capabilities: None,
                    gateway_addr: Some(updated_addr_for_gw),
                    readopted_sessions: None,
                },
            )
            .unwrap();
            write_frame(&mut send, &welcome).await.unwrap();
            let _ = welcomed_tx.send(());
        }
        sleep(Duration::from_millis(150)).await;
        gateway.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        test_session_manager(dir.path()),
    ));

    timeout(Duration::from_secs(5), welcomed_rx)
        .await
        .unwrap()
        .unwrap();
    wait_until(Duration::from_secs(5), || {
        let status = Arc::clone(&status);
        async move { status.read().await.state == LinkState::Connected }
    })
    .await;

    let still_pending = PairingRecord::load(dir.path()).unwrap().unwrap();
    assert_eq!(still_pending.state, PairingState::PendingClaim);
    assert!(
        still_pending.runner_id.is_empty(),
        "runner_id must remain empty when welcome omits runnerId"
    );
    assert_eq!(
        still_pending.gateway, updated_addr,
        "welcome.gatewayAddr update should still be persisted"
    );
    let last_error = status.read().await.last_error.clone();
    assert!(
        last_error
            .as_deref()
            .is_some_and(|e| e.contains("runnerId")),
        "expected pending-claim runnerId error to be preserved after saving gatewayAddr, got: {last_error:?}"
    );

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .unwrap()
        .unwrap();
    gw_task.await.unwrap();
}

type LinkTurnHook = Arc<
    dyn Fn(
            RunSessionRequest,
        ) -> std::pin::Pin<
            Box<dyn Future<Output = Result<RunSessionOutcome, BackendError>> + Send>,
        > + Send
        + Sync,
>;

struct DuplexTestBackend {
    hook: Mutex<Option<LinkTurnHook>>,
    stopped: Mutex<Vec<String>>,
    pushed: AtomicUsize,
}

impl DuplexTestBackend {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            hook: Mutex::new(None),
            stopped: Mutex::new(Vec::new()),
            pushed: AtomicUsize::new(0),
        })
    }

    fn set_hook<F, Fut>(&self, hook: F)
    where
        F: Fn(RunSessionRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<RunSessionOutcome, BackendError>> + Send + 'static,
    {
        *self.hook.lock().unwrap() = Some(Arc::new(move |req| Box::pin(hook(req))));
    }
}

#[async_trait]
impl SessionBackend for DuplexTestBackend {
    async fn probe_engine(&self) -> bool {
        true
    }
    async fn list_labeled(&self, _runner_ids: &[String]) -> Result<Vec<Labeled>, BackendError> {
        Ok(Vec::new())
    }
    async fn stop_and_remove_container(&self, container_id: &str) -> Result<(), BackendError> {
        self.stopped.lock().unwrap().push(container_id.to_owned());
        Ok(())
    }
    async fn ensure_image(
        &self,
        _on_progress: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<String, BackendError> {
        Ok("factory-runner-session:test".to_owned())
    }
    async fn prepare_workspace(
        &self,
        req: PrepareWorkspaceRequest,
    ) -> Result<PreparedWorkspace, BackendError> {
        fs::create_dir_all(&req.paths.checkout).unwrap();
        fs::create_dir_all(req.paths.checkout.join(".git")).unwrap();
        fs::create_dir_all(&req.paths.push_repo).unwrap();
        Ok(PreparedWorkspace {
            base_commit: req.base_sha.clone(),
            head_sha: req.base_sha,
            merge_base_head: None,
        })
    }
    async fn start_container(&self, spec: ContainerSpec) -> Result<Started, BackendError> {
        Ok(Started {
            id: format!("ctr-{}", spec.session_id),
            port: 44112,
        })
    }
    async fn run_session(&self, req: RunSessionRequest) -> Result<RunSessionOutcome, BackendError> {
        let hook = self.hook.lock().unwrap().clone();
        if let Some(hook) = hook {
            hook(req).await
        } else {
            Ok(RunSessionOutcome::default())
        }
    }
    async fn commit_uncommitted_in_container(
        &self,
        _req: CommitInContainerRequest,
    ) -> Result<(), BackendError> {
        Ok(())
    }
    async fn copy_and_diff_branch(
        &self,
        _req: CopyAndDiffRequest,
    ) -> Result<CopiedBranchDiff, BackendError> {
        Ok(CopiedBranchDiff {
            head_sha: "3333333333333333333333333333333333333333".to_owned(),
            changed_files: vec![GitChangedFile {
                path: "README.md".to_owned(),
                status: "M".to_owned(),
            }],
            inherited_workflow_paths: std::collections::BTreeSet::new(),
        })
    }
    async fn push_branch(&self, _req: PushBranchRequest) -> Result<(), BackendError> {
        self.pushed.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

fn duplex_sample_offer(lease_id: &str, session_id: &str, digest: &str) -> LeaseOfferParams {
    LeaseOfferParams {
        lease_id: lease_id.to_owned(),
        epoch: 1,
        run_id: "run-duplex".to_owned(),
        session_id: session_id.to_owned(),
        role: "implementer".to_owned(),
        pass_kind: "implement".to_owned(),
        repo_url: "https://github.com/example/repo.git".to_owned(),
        default_branch: "main".to_owned(),
        branch_name: "factory/run-duplex/piece-1".to_owned(),
        base_sha: "1111111111111111111111111111111111111111".to_owned(),
        expected_head_sha: Some("1111111111111111111111111111111111111111".to_owned()),
        head_must_exist: false,
        allowed_write_prefixes: None,
        model: "claude-sonnet-4".to_owned(),
        reasoning_effort: "medium".to_owned(),
        instructions: "Work carefully.".to_owned(),
        prompt: "Do the task.".to_owned(),
        loadout_digest: digest.to_owned(),
        author: CommitAuthor {
            name: "Bot".to_owned(),
            email: "bot@example.com".to_owned(),
        },
        commit_message: "feat: duplex".to_owned(),
        push_branch: true,
        timeout_secs: 120,
    }
}

#[tokio::test]
async fn worker_multiplexes_lease_offer_without_blocking_and_reports_held_sessions_on_reconnect() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MemoryKeyring::default();
    let key_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));
    let worker_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));

    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (_, _, runner_public_id) =
        seed_pairing(dir.path(), &key_store, gateway_addr, PairingState::Paired);

    let skill_bytes = b"# Skill\n".to_vec();
    let skill_hash = hex::encode(Sha256::digest(&skill_bytes));
    let digest = hex::encode(Sha256::digest(b"duplex-loadout"));
    let manifest = LoadoutGetResult {
        digest: digest.clone(),
        manifest: LoadoutManifest {
            digest: Some(digest.clone()),
            files: vec![LoadoutFileEntry {
                path: "skills/s1/SKILL.md".to_owned(),
                sha256: skill_hash.clone(),
                size: skill_bytes.len() as u64,
                mode: "0644".to_owned(),
            }],
            mcp_tools: Vec::new(),
            builtin_tools: vec!["get_run_context".to_owned()],
        },
    };

    let backend = DuplexTestBackend::new();
    let emit_after_drop = Arc::new(Notify::new());
    let emit_after_drop_hook = Arc::clone(&emit_after_drop);
    let got_answer = Arc::new(Mutex::new(None::<String>));
    let got_answer_hook = Arc::clone(&got_answer);

    backend.set_hook(move |req| {
        let emit_after_drop = Arc::clone(&emit_after_drop_hook);
        let got_answer = Arc::clone(&got_answer_hook);
        async move {
            let _ = req.events.send(RawSessionEvent::simple(
                "status",
                json!({"step": "online-1"}),
            ));
            emit_after_drop.notified().await;
            let _ = req.events.send(RawSessionEvent::simple(
                "status",
                json!({"step": "buffered-while-offline"}),
            ));
            let ans = req
                .questions
                .ask(Question {
                    session_id: req.plan.session_id.clone(),
                    question_id: "q-quic-1".to_owned(),
                    text: "Proceed?".to_owned(),
                    choices: vec!["yes".to_owned()],
                    source: QuestionSource::AskOwner,
                })
                .await
                .unwrap();
            *got_answer.lock().unwrap() = Some(ans);
            let tool_res = req
                .forwarder
                .call_tool(
                    &req.plan.session_id,
                    "call-quic-reconn",
                    "get_run_context",
                    json!({}),
                )
                .await
                .expect("post-reconnect tool.call must use bumped epoch 2");
            assert_eq!(tool_res.outcome, ToolCallOutcome::Ok);
            Ok(RunSessionOutcome {
                ai_credits: Some(0.5),
                premium_requests: Some(1),
            })
        }
    });

    let session_manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));

    let emit_after_drop_gw = Arc::clone(&emit_after_drop);
    let digest_gw = digest.clone();
    let gw_task = tokio::spawn(async move {
        let allow = |id: &str| id == runner_public_id;
        let mut acked_seq: u64 = 0;

        // --- Connection 1: offer lease, handle loadout/token/events, then drop QUIC stream ---
        {
            let conn = gateway.accept(&allow).await.unwrap();
            let (mut send, recv) = conn.accept_stream().await.unwrap();
            let mut reader = BufReader::new(recv);

            let hello = read_frame(&mut reader).await.unwrap().unwrap();
            let (hello_id, hello_params) = match hello {
                JsonRpcMessage::Request { id, method, params } => {
                    assert_eq!(method, METHOD_HELLO);
                    (id, serde_json::from_value::<HelloParams>(params).unwrap())
                }
                other => panic!("expected hello, got {other:?}"),
            };
            assert_eq!(hello_params.engine_available, Some(true));
            assert_eq!(hello_params.held_sessions.as_deref(), Some(&[][..]));

            let welcome = JsonRpcMessage::response(
                hello_id,
                &WelcomeResult {
                    protocol_version: PROTOCOL_VERSION,
                    pairing_state: PairingState::Paired,
                    heartbeat_interval_secs: 1,
                    runner_id: None,
                    capabilities: None,
                    gateway_addr: None,
                    readopted_sessions: None,
                },
            )
            .unwrap();
            write_frame(&mut send, &welcome).await.unwrap();

            // Offer lease from factory -> runner.
            let offer = duplex_sample_offer("lease-q1", "sess-q1", &digest_gw);
            let offer_req = JsonRpcMessage::request(100u64, METHOD_LEASE_OFFER, &offer).unwrap();
            write_frame(&mut send, &offer_req).await.unwrap();

            let mut saw_offer_accepted = false;
            let mut saw_heartbeat_running = false;
            while !(saw_offer_accepted && acked_seq >= 1 && saw_heartbeat_running) {
                let frame = read_frame(&mut reader).await.unwrap().unwrap();
                match frame {
                    JsonRpcMessage::Response {
                        id: JsonRpcId::Number(100),
                        result,
                    } => {
                        let parsed: LeaseOfferResult = serde_json::from_value(result).unwrap();
                        assert!(parsed.accepted);
                        saw_offer_accepted = true;
                    }
                    JsonRpcMessage::Request { id, method, params } => {
                        let reply = match method.as_str() {
                            METHOD_LOADOUT_GET => JsonRpcMessage::response(id, &manifest).unwrap(),
                            METHOD_BLOB_GET => {
                                let req: BlobGetParams = serde_json::from_value(params).unwrap();
                                assert_eq!(req.sha256, skill_hash);
                                JsonRpcMessage::response(
                                    id,
                                    &BlobGetResult {
                                        data_base64: STANDARD.encode(&skill_bytes),
                                        total_size: skill_bytes.len() as u64,
                                        eof: true,
                                    },
                                )
                                .unwrap()
                            }
                            METHOD_TOKEN_GET => JsonRpcMessage::response(
                                id,
                                &TokenGetResult {
                                    token: Zeroizing::new("gho_CLONE_TOK".to_owned()),
                                    expires_in_secs: 3600,
                                },
                            )
                            .unwrap(),
                            METHOD_SESSION_STATE => {
                                JsonRpcMessage::response(id, &OkResult { ok: true }).unwrap()
                            }
                            METHOD_SESSION_EVENTS => {
                                let ev: SessionEventsParams =
                                    serde_json::from_value(params).unwrap();
                                for item in ev.events {
                                    acked_seq = acked_seq.max(item.seq);
                                }
                                JsonRpcMessage::response(id, &SessionEventsResult { acked_seq })
                                    .unwrap()
                            }
                            METHOD_HEARTBEAT => {
                                let hb: HeartbeatParams = serde_json::from_value(params).unwrap();
                                assert_eq!(hb.engine_available, Some(true));
                                if hb.running_sessions == Some(1) {
                                    saw_heartbeat_running = true;
                                }
                                JsonRpcMessage::response(
                                    id,
                                    &HeartbeatResult {
                                        ok: Some(true),
                                        pairing_state: None,
                                    },
                                )
                                .unwrap()
                            }
                            other => panic!("unexpected rpc on conn 1: {other}"),
                        };
                        write_frame(&mut send, &reply).await.unwrap();
                    }
                    other => panic!("unexpected frame on conn 1: {other:?}"),
                }
            }
            // Drop connection 1 abruptly!
            drop(send);
            drop(reader);
            drop(conn);
        }

        // Let active session buffer offline events & ask its question while disconnected.
        emit_after_drop_gw.notify_waiters();

        // --- Connection 2: verify `hello.heldSessions`, flush buffered events, deliver answer ---
        let conn2 = gateway.accept(&allow).await.unwrap();
        let (mut send2, recv2) = conn2.accept_stream().await.unwrap();
        let mut reader2 = BufReader::new(recv2);

        let hello2 = read_frame(&mut reader2).await.unwrap().unwrap();
        let (hello2_id, hello2_params) = match hello2 {
            JsonRpcMessage::Request { id, method, params } => {
                assert_eq!(method, METHOD_HELLO);
                (id, serde_json::from_value::<HelloParams>(params).unwrap())
            }
            other => panic!("expected reconnect hello, got {other:?}"),
        };
        let held = hello2_params
            .held_sessions
            .expect("hello2 must include heldSessions");
        assert_eq!(held.len(), 1);
        assert_eq!(held[0].lease_id, "lease-q1");
        assert_eq!(held[0].epoch, 1);
        assert_eq!(held[0].session_id, "sess-q1");
        assert_eq!(held[0].last_acked_seq, acked_seq);

        let welcome2 = JsonRpcMessage::response(
            hello2_id,
            &WelcomeResult {
                protocol_version: PROTOCOL_VERSION,
                pairing_state: PairingState::Paired,
                heartbeat_interval_secs: 30,
                runner_id: None,
                capabilities: None,
                gateway_addr: None,
                readopted_sessions: Some(vec![ReadoptedSession {
                    lease_id: "lease-q1".to_owned(),
                    epoch: 2,
                }]),
            },
        )
        .unwrap();
        write_frame(&mut send2, &welcome2).await.unwrap();

        let mut saw_buffered_event = false;
        let mut saw_tool_call = false;
        let mut saw_git_pushed = false;
        let mut saw_usage = false;
        let mut saw_ended = false;
        let mut answered_question = false;

        while !saw_ended {
            let frame = read_frame(&mut reader2).await.unwrap().unwrap();
            match frame {
                JsonRpcMessage::Request { id, method, params } => {
                    // Every post-reconnect session RPC must use the bumped readoption epoch = 2.
                    if method != METHOD_HEARTBEAT
                        && params.get("epoch").and_then(|v| v.as_u64()) != Some(2)
                    {
                        let err = JsonRpcMessage::lease_not_current_error(
                            Some(id),
                            LeaseNotCurrentDetail::EpochStale,
                            "Epoch stale on reconnected link",
                        );
                        write_frame(&mut send2, &err).await.unwrap();
                        panic!(
                            "post-reconnect {method} used stale epoch {:?} instead of 2",
                            params.get("epoch")
                        );
                    }
                    match method.as_str() {
                        METHOD_SESSION_EVENTS => {
                            let ev: SessionEventsParams = serde_json::from_value(params).unwrap();
                            assert_eq!(ev.epoch, 2);
                            for item in ev.events {
                                if item.payload.get("step").and_then(|v| v.as_str())
                                    == Some("buffered-while-offline")
                                {
                                    saw_buffered_event = true;
                                }
                                acked_seq = acked_seq.max(item.seq);
                            }
                            let reply =
                                JsonRpcMessage::response(id, &SessionEventsResult { acked_seq })
                                    .unwrap();
                            write_frame(&mut send2, &reply).await.unwrap();
                        }
                        METHOD_TOOL_CALL => {
                            let tc: ToolCallParams = serde_json::from_value(params).unwrap();
                            assert_eq!(tc.epoch, 2);
                            saw_tool_call = true;
                            let reply = JsonRpcMessage::response(
                                id,
                                &ToolCallResult {
                                    call_id: tc.call_id,
                                    outcome: ToolCallOutcome::Ok,
                                    code: None,
                                    message: None,
                                    content: Some(json!([{"type": "text", "text": "ok"}])),
                                    structured_content: None,
                                    result_blob: None,
                                },
                            )
                            .unwrap();
                            write_frame(&mut send2, &reply).await.unwrap();
                        }
                        METHOD_QUESTION_ASK => {
                            let reply =
                                JsonRpcMessage::response(id, &OkResult { ok: true }).unwrap();
                            write_frame(&mut send2, &reply).await.unwrap();
                            if !answered_question {
                                answered_question = true;
                                let answer_req = JsonRpcMessage::request(
                                    200u64,
                                    METHOD_QUESTION_ANSWER,
                                    &QuestionAnswerParams {
                                        lease_id: "lease-q1".to_owned(),
                                        epoch: 2,
                                        session_id: "sess-q1".to_owned(),
                                        question_id: "q-quic-1".to_owned(),
                                        answer: "yes-quic".to_owned(),
                                    },
                                )
                                .unwrap();
                                write_frame(&mut send2, &answer_req).await.unwrap();
                            }
                        }
                        METHOD_TOKEN_GET => {
                            let reply = JsonRpcMessage::response(
                                id,
                                &TokenGetResult {
                                    token: Zeroizing::new("gho_PUSH_TOK".to_owned()),
                                    expires_in_secs: 3600,
                                },
                            )
                            .unwrap();
                            write_frame(&mut send2, &reply).await.unwrap();
                        }
                        METHOD_GIT_PUSHED => {
                            saw_git_pushed = true;
                            let reply =
                                JsonRpcMessage::response(id, &OkResult { ok: true }).unwrap();
                            write_frame(&mut send2, &reply).await.unwrap();
                        }
                        METHOD_USAGE_REPORT => {
                            saw_usage = true;
                            let reply =
                                JsonRpcMessage::response(id, &OkResult { ok: true }).unwrap();
                            write_frame(&mut send2, &reply).await.unwrap();
                        }
                        METHOD_SESSION_STATE => {
                            if params.get("state").and_then(|v| v.as_str()) == Some("ended") {
                                saw_ended = true;
                            }
                            let reply =
                                JsonRpcMessage::response(id, &OkResult { ok: true }).unwrap();
                            write_frame(&mut send2, &reply).await.unwrap();
                        }
                        METHOD_HEARTBEAT => {
                            let reply = JsonRpcMessage::response(
                                id,
                                &HeartbeatResult {
                                    ok: Some(true),
                                    pairing_state: None,
                                },
                            )
                            .unwrap();
                            write_frame(&mut send2, &reply).await.unwrap();
                        }
                        other => panic!("unexpected rpc on conn 2: {other}"),
                    }
                }
                JsonRpcMessage::Response {
                    id: JsonRpcId::Number(200),
                    ..
                } => {}
                other => panic!("unexpected frame on conn 2: {other:?}"),
            }
        }

        assert!(
            saw_buffered_event,
            "buffered offline event must flush on reconnect"
        );
        assert!(
            saw_tool_call,
            "post-reconnect tool.call must succeed with bumped epoch 2"
        );
        assert!(saw_git_pushed, "git.pushed must be sent");
        assert!(saw_usage, "usage.report must be sent");
        // Allow the QUIC reply frame for `session.state: ended` to be delivered before
        // sending `CONNECTION_CLOSE` via `gateway.close()`.
        sleep(Duration::from_millis(150)).await;
        gateway.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        Arc::clone(&session_manager),
    ));

    timeout(Duration::from_secs(15), gw_task)
        .await
        .expect("duplex reconnect test timed out")
        .unwrap();

    wait_until(Duration::from_secs(5), || async {
        session_manager.telemetry().await.running_sessions == 0
    })
    .await;

    assert_eq!(got_answer.lock().unwrap().as_deref(), Some("yes-quic"));
    assert_eq!(backend.pushed.load(Ordering::SeqCst), 1);
    assert!(
        backend
            .stopped
            .lock()
            .unwrap()
            .contains(&"ctr-sess-q1".to_owned())
    );

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn worker_routes_token_rotated_and_lease_revoke_and_aborts_on_runner_unpaired() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MemoryKeyring::default();
    let key_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));
    let worker_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));

    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (_, _, runner_public_id) =
        seed_pairing(dir.path(), &key_store, gateway_addr, PairingState::Paired);

    let digest = hex::encode(Sha256::digest(b"empty-loadout"));
    let manifest = LoadoutGetResult {
        digest: digest.clone(),
        manifest: LoadoutManifest {
            digest: Some(digest.clone()),
            files: Vec::new(),
            mcp_tools: Vec::new(),
            builtin_tools: Vec::new(),
        },
    };

    let backend = DuplexTestBackend::new();
    let saw_refreshed = Arc::new(Notify::new());
    let saw_refreshed_hook = Arc::clone(&saw_refreshed);
    let entered_turn = Arc::new(Notify::new());
    let entered_turn_hook = Arc::clone(&entered_turn);

    backend.set_hook(move |mut req| {
        let saw_refreshed = Arc::clone(&saw_refreshed_hook);
        let entered_turn = Arc::clone(&entered_turn_hook);
        async move {
            entered_turn.notify_waiters();
            loop {
                tokio::select! {
                    biased;
                    _ = req.cancel.changed() => {
                        return Err(BackendError::Aborted("cancelled".to_owned()));
                    }
                    Some(tok) = req.token_refresh_rx.recv() => {
                        assert_eq!(tok.expose(), "ghu_ROTATED_LIVE");
                        saw_refreshed.notify_waiters();
                    }
                }
            }
        }
    });

    let session_manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));

    let entered_gw = Arc::clone(&entered_turn);
    let saw_refreshed_gw = Arc::clone(&saw_refreshed);
    let digest_gw = digest.clone();
    let gw_task = tokio::spawn(async move {
        let conn = gateway.accept(&|id| id == runner_public_id).await.unwrap();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);

        let hello = read_frame(&mut reader).await.unwrap().unwrap();
        let hello_id = match hello {
            JsonRpcMessage::Request { id, .. } => id,
            other => panic!("expected hello, got {other:?}"),
        };
        write_frame(
            &mut send,
            &JsonRpcMessage::response(
                hello_id,
                &WelcomeResult {
                    protocol_version: PROTOCOL_VERSION,
                    pairing_state: PairingState::Paired,
                    heartbeat_interval_secs: 30,
                    runner_id: None,
                    capabilities: None,
                    gateway_addr: None,
                    readopted_sessions: None,
                },
            )
            .unwrap(),
        )
        .await
        .unwrap();

        // Offer lease 1 -> rotate token -> revoke lease 1.
        let offer1 = duplex_sample_offer("lease-r1", "sess-r1", &digest_gw);
        write_frame(
            &mut send,
            &JsonRpcMessage::request(10u64, METHOD_LEASE_OFFER, &offer1).unwrap(),
        )
        .await
        .unwrap();

        let mut sent_rotate = false;
        let mut sent_revoke = false;
        let mut saw_revoke_ok = false;

        while !saw_revoke_ok {
            tokio::select! {
                _ = entered_gw.notified(), if !sent_rotate => {
                    sent_rotate = true;
                    write_frame(
                        &mut send,
                        &JsonRpcMessage::notification(
                            METHOD_TOKEN_ROTATED,
                            &TokenRotatedParams { kind: TokenRotatedKind::Copilot },
                        ).unwrap(),
                    ).await.unwrap();
                }
                _ = saw_refreshed_gw.notified(), if sent_rotate && !sent_revoke => {
                    sent_revoke = true;
                    write_frame(
                        &mut send,
                        &JsonRpcMessage::request(
                            11u64,
                            METHOD_LEASE_REVOKE,
                            &LeaseRevokeParams {
                                lease_id: "lease-r1".to_owned(),
                                epoch: 1,
                                reason: "stop".to_owned(),
                            },
                        ).unwrap(),
                    ).await.unwrap();
                }
                frame = read_frame(&mut reader) => {
                    let frame = frame.unwrap().unwrap();
                    match frame {
                        JsonRpcMessage::Request { id, method, params } => {
                            let reply = match method.as_str() {
                                METHOD_LOADOUT_GET => JsonRpcMessage::response(id, &manifest).unwrap(),
                                METHOD_TOKEN_GET => {
                                    let req: TokenGetParams = serde_json::from_value(params).unwrap();
                                    let tok = if req.kind == TokenKind::Copilot && req.purpose == Some(TokenPurpose::Refresh) {
                                        "ghu_ROTATED_LIVE"
                                    } else {
                                        "gho_CLONE_TOK"
                                    };
                                    JsonRpcMessage::response(
                                        id,
                                        &TokenGetResult {
                                            token: Zeroizing::new(tok.to_owned()),
                                            expires_in_secs: 3600,
                                        },
                                    ).unwrap()
                                }
                                METHOD_SESSION_STATE => JsonRpcMessage::response(id, &OkResult { ok: true }).unwrap(),
                                METHOD_SESSION_EVENTS => JsonRpcMessage::response(id, &SessionEventsResult { acked_seq: 1 }).unwrap(),
                                other => panic!("unexpected rpc: {other}"),
                            };
                            write_frame(&mut send, &reply).await.unwrap();
                        }
                        JsonRpcMessage::Response { id: JsonRpcId::Number(11), .. } => {
                            saw_revoke_ok = true;
                        }
                        JsonRpcMessage::Response { id: JsonRpcId::Number(10), .. } => {}
                        other => panic!("unexpected frame: {other:?}"),
                    }
                }
            }
        }

        // Offer lease 2, then push `runner.unpaired` -> must abort & clean up.
        let offer2 = duplex_sample_offer("lease-r2", "sess-r2", &digest_gw);
        write_frame(
            &mut send,
            &JsonRpcMessage::request(12u64, METHOD_LEASE_OFFER, &offer2).unwrap(),
        )
        .await
        .unwrap();

        let mut sent_unpaired = false;
        while !sent_unpaired {
            tokio::select! {
                _ = entered_gw.notified() => {
                    sent_unpaired = true;
                    write_frame(
                        &mut send,
                        &JsonRpcMessage::notification(METHOD_RUNNER_UNPAIRED, &json!({})).unwrap(),
                    ).await.unwrap();
                }
                frame = read_frame(&mut reader) => {
                    let frame = frame.unwrap().unwrap();
                    if let JsonRpcMessage::Request { id, method, .. } = frame {
                        let reply = match method.as_str() {
                            METHOD_LOADOUT_GET => JsonRpcMessage::response(id, &manifest).unwrap(),
                            METHOD_TOKEN_GET => JsonRpcMessage::response(
                                id,
                                &TokenGetResult {
                                    token: Zeroizing::new("gho_CLONE_TOK".to_owned()),
                                    expires_in_secs: 3600,
                                },
                            ).unwrap(),
                            METHOD_SESSION_STATE => JsonRpcMessage::response(id, &OkResult { ok: true }).unwrap(),
                            METHOD_SESSION_EVENTS => JsonRpcMessage::response(id, &SessionEventsResult { acked_seq: 1 }).unwrap(),
                            other => panic!("unexpected rpc during lease 2: {other}"),
                        };
                        write_frame(&mut send, &reply).await.unwrap();
                    }
                }
            }
        }

        sleep(Duration::from_millis(150)).await;
        gateway.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        Arc::clone(&session_manager),
    ));

    timeout(Duration::from_secs(15), gw_task)
        .await
        .expect("revoke/unpair test timed out")
        .unwrap();

    wait_until(Duration::from_secs(5), || {
        let status = Arc::clone(&status);
        let session_manager = Arc::clone(&session_manager);
        async move {
            status.read().await.state == LinkState::Unpaired
                && session_manager.telemetry().await.running_sessions == 0
        }
    })
    .await;

    assert_eq!(backend.pushed.load(Ordering::SeqCst), 0);
    assert!(
        backend
            .stopped
            .lock()
            .unwrap()
            .contains(&"ctr-sess-r1".to_owned())
    );
    assert!(
        backend
            .stopped
            .lock()
            .unwrap()
            .contains(&"ctr-sess-r2".to_owned())
    );
    assert!(PairingRecord::load(dir.path()).unwrap().is_none());

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn inbound_revoke_applies_even_when_stream_drops_immediately() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MemoryKeyring::default();
    let key_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));
    let worker_store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter.clone()));

    let gateway = bind_loopback_gateway(generate_secret(), None).await;
    let gateway_addr = gateway.addr().await.unwrap();
    let (_, _, runner_public_id) =
        seed_pairing(dir.path(), &key_store, gateway_addr, PairingState::Paired);

    let digest = hex::encode(Sha256::digest(b"revoke-eof-loadout"));
    let manifest = LoadoutGetResult {
        digest: digest.clone(),
        manifest: LoadoutManifest {
            digest: Some(digest.clone()),
            files: Vec::new(),
            mcp_tools: Vec::new(),
            builtin_tools: Vec::new(),
        },
    };

    let entered = Arc::new(Notify::new());
    let entered_hook = Arc::clone(&entered);
    let backend = DuplexTestBackend::new();
    backend.set_hook(move |mut req| {
        let entered = Arc::clone(&entered_hook);
        async move {
            entered.notify_waiters();
            let _ = req.cancel.changed().await;
            Err(BackendError::Aborted("revoked".to_owned()))
        }
    });
    let session_manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));

    let entered_gw = Arc::clone(&entered);
    let digest_gw = digest.clone();
    let gw_task = tokio::spawn(async move {
        let conn = gateway.accept(&|id| id == runner_public_id).await.unwrap();
        let (mut send, recv) = conn.accept_stream().await.unwrap();
        let mut reader = BufReader::new(recv);

        let hello = read_frame(&mut reader).await.unwrap().unwrap();
        let hello_id = match hello {
            JsonRpcMessage::Request { id, method, .. } => {
                assert_eq!(method, METHOD_HELLO);
                id
            }
            other => panic!("expected hello, got {other:?}"),
        };
        write_frame(
            &mut send,
            &JsonRpcMessage::response(
                hello_id,
                &WelcomeResult {
                    protocol_version: PROTOCOL_VERSION,
                    pairing_state: PairingState::Paired,
                    heartbeat_interval_secs: 30,
                    runner_id: None,
                    capabilities: None,
                    gateway_addr: None,
                    readopted_sessions: None,
                },
            )
            .unwrap(),
        )
        .await
        .unwrap();

        let offer = duplex_sample_offer("lease-drop-rev", "sess-drop-rev", &digest_gw);
        write_frame(
            &mut send,
            &JsonRpcMessage::request(10u64, METHOD_LEASE_OFFER, &offer).unwrap(),
        )
        .await
        .unwrap();

        loop {
            tokio::select! {
                _ = entered_gw.notified() => break,
                frame = read_frame(&mut reader) => {
                    if let Ok(Some(JsonRpcMessage::Request { id, method, .. })) = frame {
                        let reply = match method.as_str() {
                            METHOD_LOADOUT_GET => JsonRpcMessage::response(id, &manifest).unwrap(),
                            METHOD_TOKEN_GET => JsonRpcMessage::response(
                                id,
                                &TokenGetResult {
                                    token: Zeroizing::new("gho_CLONE_TOK".to_owned()),
                                    expires_in_secs: 3600,
                                },
                            )
                            .unwrap(),
                            METHOD_SESSION_STATE => {
                                JsonRpcMessage::response(id, &OkResult { ok: true }).unwrap()
                            }
                            METHOD_SESSION_EVENTS => {
                                JsonRpcMessage::response(id, &SessionEventsResult { acked_seq: 1 })
                                    .unwrap()
                            }
                            other => panic!("unexpected rpc: {other}"),
                        };
                        write_frame(&mut send, &reply).await.unwrap();
                    }
                }
            }
        }

        // Write `lease.revoke` and IMMEDIATELY finish the QUIC stream (FIN right after the frame)
        // without waiting for the response, triggering immediate stream EOF teardown on the
        // runner. Keep the QUIC connection open briefly so the `lease.revoke + FIN` packet is
        // delivered instead of being aborted in-flight by `CONNECTION_CLOSE`.
        write_frame(
            &mut send,
            &JsonRpcMessage::request(
                11u64,
                METHOD_LEASE_REVOKE,
                &LeaseRevokeParams {
                    lease_id: "lease-drop-rev".to_owned(),
                    epoch: 1,
                    reason: "revoke-then-eof".to_owned(),
                },
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let _ = send.finish();
        drop(send);
        drop(reader);
        sleep(Duration::from_millis(250)).await;
        drop(conn);
        gateway.close().await;
    });

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (_reload_tx, reload_rx) = watch::channel(0u64);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let worker = tokio::spawn(LinkWorker::run(
        dir.path().to_path_buf(),
        worker_store,
        Arc::clone(&status),
        reload_rx,
        shutdown_rx,
        Arc::clone(&session_manager),
    ));

    timeout(Duration::from_secs(15), gw_task)
        .await
        .expect("revoke-then-eof test timed out")
        .unwrap();

    wait_until(Duration::from_secs(5), || async {
        session_manager.telemetry().await.running_sessions == 0
    })
    .await;

    assert_eq!(backend.pushed.load(Ordering::SeqCst), 0);
    assert!(
        backend
            .stopped
            .lock()
            .unwrap()
            .contains(&"ctr-sess-drop-rev".to_owned())
    );

    shutdown_tx.send(true).unwrap();
    timeout(Duration::from_secs(5), worker)
        .await
        .unwrap()
        .unwrap();
}
