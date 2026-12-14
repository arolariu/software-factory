use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    sync::{Notify, mpsc, watch},
    time::{Instant, sleep},
};

use super::{
    BackendError, CommitAndCopyRequest, MAX_EVENT_PAYLOAD_BYTES, PrepareWorkspaceRequest,
    PreparedWorkspace, PushBranchRequest, RawSessionEvent, RunSessionOutcome, RunSessionRequest,
    SessionBackend, SessionManager, validate_checkout_paths, validate_loadout_manifest_paths,
};
use crate::{
    canonical::tool_definition_hash,
    engine::{ContainerSpec, Labeled, Started},
    factory_tools::{Question, QuestionSource},
    link_client::{LinkCallError, LinkHandle, OutboundFrame},
    pairing::{PAIRING_VERSION, PairingRecord, PairingState},
    paths::SessionPaths,
    protocol::{
        BlobGetParams, BlobGetResult, CommitAuthor, GitChangedFile, GitPushedParams,
        LeaseOfferParams, LeaseOfferResult, LeaseRevokeParams, LoadoutFileEntry, LoadoutGetParams,
        LoadoutGetResult, LoadoutManifest, LoadoutMcpToolEntry, METHOD_BLOB_GET, METHOD_GIT_PUSHED,
        METHOD_LOADOUT_GET, METHOD_QUESTION_ASK, METHOD_SESSION_EVENTS, METHOD_SESSION_STATE,
        METHOD_TOKEN_GET, METHOD_TOOL_CALL, METHOD_USAGE_REPORT, OkResult, QuestionAnswerParams,
        QuestionAskParams, SessionEventItem, SessionEventsParams, SessionEventsResult,
        SessionStateParams, TokenGetParams, TokenGetResult, TokenKind, TokenPurpose,
        ToolCallOutcome, ToolCallParams, ToolCallResult, UsageReportParams, UsageSource,
    },
    settings::Settings,
    token::TokenReason,
};
use factory_link::{LinkAddr, generate_secret, public_id_from_secret};
use zeroize::Zeroizing;

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn seed_paired(dir: &Path, state: PairingState) {
    let record = PairingRecord {
        version: PAIRING_VERSION,
        runner_id: "runner-test-1".to_owned(),
        instance_name: "Test Factory".to_owned(),
        runner_name: "test-runner".to_owned(),
        gateway: LinkAddr {
            id: public_id_from_secret(&generate_secret()),
            direct: vec!["127.0.0.1:41234".parse().unwrap()],
            relay: None,
        },
        paired_at: "2026-12-14T12:00:00Z".to_owned(),
        state,
    };
    record.save(dir).unwrap();
}

fn sample_offer(lease_id: &str, session_id: &str, digest: &str) -> LeaseOfferParams {
    LeaseOfferParams {
        lease_id: lease_id.to_owned(),
        epoch: 1,
        run_id: "run-1".to_owned(),
        session_id: session_id.to_owned(),
        role: "implementer".to_owned(),
        pass_kind: "implement".to_owned(),
        repo_url: "https://github.com/example/repo.git".to_owned(),
        default_branch: "main".to_owned(),
        branch_name: "factory/run-1/piece-1".to_owned(),
        base_sha: "1111111111111111111111111111111111111111".to_owned(),
        expected_head_sha: Some("1111111111111111111111111111111111111111".to_owned()),
        head_must_exist: false,
        allowed_write_prefixes: None,
        model: "claude-sonnet-4".to_owned(),
        reasoning_effort: "medium".to_owned(),
        instructions: "Follow repo rules.".to_owned(),
        prompt: "Implement the feature.".to_owned(),
        loadout_digest: digest.to_owned(),
        author: CommitAuthor {
            name: "Factory Bot".to_owned(),
            email: "bot@example.com".to_owned(),
        },
        commit_message: "feat: implement piece".to_owned(),
        push_branch: true,
        timeout_secs: 300,
    }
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
        sleep(Duration::from_millis(20)).await;
    }
}

/// Deterministic in-memory RPC peer attached to a [`LinkHandle`].
struct MockRpcPeer {
    manifest: Mutex<LoadoutGetResult>,
    blobs: Mutex<HashMap<String, Vec<u8>>>,
    calls: Mutex<Vec<(String, Value)>>,
    received_events: Mutex<Vec<SessionEventItem>>,
    acked_seq: Mutex<u64>,
    state_updates: Mutex<Vec<SessionStateParams>>,
    git_pushes: Mutex<Vec<GitPushedParams>>,
    usage_reports: Mutex<Vec<UsageReportParams>>,
    questions_asked: Mutex<Vec<QuestionAskParams>>,
    tool_calls: Mutex<Vec<ToolCallParams>>,
    token_requests: Mutex<Vec<TokenGetParams>>,
    question_notify: Notify,
}

impl MockRpcPeer {
    fn new(manifest: LoadoutGetResult, blobs: HashMap<String, Vec<u8>>) -> Arc<Self> {
        Arc::new(Self {
            manifest: Mutex::new(manifest),
            blobs: Mutex::new(blobs),
            calls: Mutex::new(Vec::new()),
            received_events: Mutex::new(Vec::new()),
            acked_seq: Mutex::new(0),
            state_updates: Mutex::new(Vec::new()),
            git_pushes: Mutex::new(Vec::new()),
            usage_reports: Mutex::new(Vec::new()),
            questions_asked: Mutex::new(Vec::new()),
            tool_calls: Mutex::new(Vec::new()),
            token_requests: Mutex::new(Vec::new()),
            question_notify: Notify::new(),
        })
    }

    fn attach(self: &Arc<Self>, handle: &LinkHandle) -> tokio::task::JoinHandle<()> {
        let (tx, mut rx) = mpsc::channel::<OutboundFrame>(128);
        handle.attach_for_test(tx);
        let peer = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if let OutboundFrame::Request {
                    method,
                    params,
                    reply,
                } = frame
                {
                    let res = peer.dispatch(&method, params);
                    let _ = reply.send(res);
                }
            }
        })
    }

    fn dispatch(&self, method: &str, params: Value) -> Result<Value, LinkCallError> {
        self.calls
            .lock()
            .unwrap()
            .push((method.to_owned(), params.clone()));
        match method {
            METHOD_LOADOUT_GET => {
                let _req: LoadoutGetParams = serde_json::from_value(params).unwrap();
                Ok(serde_json::to_value(self.manifest.lock().unwrap().clone()).unwrap())
            }
            METHOD_BLOB_GET => {
                let req: BlobGetParams = serde_json::from_value(params).unwrap();
                let blobs = self.blobs.lock().unwrap();
                let data = blobs.get(&req.sha256).ok_or_else(|| LinkCallError::Rpc {
                    code: -32004,
                    message: "blob not found".to_owned(),
                    data: None,
                })?;
                let start = req.offset as usize;
                let end = (start + req.length as usize).min(data.len());
                let slice = if start < data.len() {
                    &data[start..end]
                } else {
                    &[]
                };
                let eof = end >= data.len();
                Ok(serde_json::to_value(BlobGetResult {
                    data_base64: STANDARD.encode(slice),
                    total_size: data.len() as u64,
                    eof,
                })
                .unwrap())
            }
            METHOD_TOKEN_GET => {
                let req: TokenGetParams = serde_json::from_value(params).unwrap();
                let token_value = match (req.kind, req.purpose) {
                    (TokenKind::Copilot, Some(TokenPurpose::Refresh)) => {
                        "ghu_REFRESHED_COPILOT_TOKEN_999"
                    }
                    (TokenKind::Copilot, _) => "ghu_INITIAL_COPILOT_TOKEN_111",
                    (TokenKind::Repository, Some(TokenPurpose::Push)) => "gho_PUSH_TOKEN_222",
                    (TokenKind::Repository, _) => "gho_CLONE_TOKEN_333",
                };
                self.token_requests.lock().unwrap().push(req);
                Ok(serde_json::to_value(TokenGetResult {
                    token: Zeroizing::new(token_value.to_owned()),
                    expires_in_secs: 3600,
                })
                .unwrap())
            }
            METHOD_SESSION_STATE => {
                let req: SessionStateParams = serde_json::from_value(params).unwrap();
                self.state_updates.lock().unwrap().push(req);
                Ok(serde_json::to_value(OkResult { ok: true }).unwrap())
            }
            METHOD_SESSION_EVENTS => {
                let req: SessionEventsParams = serde_json::from_value(params).unwrap();
                let mut ack = self.acked_seq.lock().unwrap();
                let mut received = self.received_events.lock().unwrap();
                for ev in req.events {
                    if ev.seq > *ack {
                        *ack = ev.seq;
                        received.push(ev);
                    }
                }
                Ok(serde_json::to_value(SessionEventsResult { acked_seq: *ack }).unwrap())
            }
            METHOD_TOOL_CALL => {
                let req: ToolCallParams = serde_json::from_value(params).unwrap();
                let call_id = req.call_id.clone();
                self.tool_calls.lock().unwrap().push(req);
                Ok(serde_json::to_value(ToolCallResult {
                    call_id,
                    outcome: ToolCallOutcome::Ok,
                    code: None,
                    message: None,
                    content: Some(json!([{"type": "text", "text": "tool-ok"}])),
                    structured_content: None,
                    result_blob: None,
                })
                .unwrap())
            }
            METHOD_QUESTION_ASK => {
                let req: QuestionAskParams = serde_json::from_value(params).unwrap();
                self.questions_asked.lock().unwrap().push(req);
                self.question_notify.notify_waiters();
                Ok(serde_json::to_value(OkResult { ok: true }).unwrap())
            }
            METHOD_GIT_PUSHED => {
                let req: GitPushedParams = serde_json::from_value(params).unwrap();
                self.git_pushes.lock().unwrap().push(req);
                Ok(serde_json::to_value(OkResult { ok: true }).unwrap())
            }
            METHOD_USAGE_REPORT => {
                let req: UsageReportParams = serde_json::from_value(params).unwrap();
                self.usage_reports.lock().unwrap().push(req);
                Ok(serde_json::to_value(OkResult { ok: true }).unwrap())
            }
            other => Err(LinkCallError::Rpc {
                code: -32601,
                message: format!("unexpected method: {other}"),
                data: None,
            }),
        }
    }
}

type TurnHook = Arc<
    dyn Fn(
            RunSessionRequest,
        ) -> std::pin::Pin<
            Box<dyn Future<Output = Result<RunSessionOutcome, BackendError>> + Send>,
        > + Send
        + Sync,
>;
type CheckoutSetup = Arc<dyn Fn(&Path) + Send + Sync>;

struct FakeBackend {
    engine_available: AtomicBool,
    labeled: Mutex<Vec<Labeled>>,
    stopped_containers: Mutex<Vec<String>>,
    started_containers: Mutex<Vec<ContainerSpec>>,
    pushed_branches: AtomicUsize,
    changed_files: Mutex<Vec<GitChangedFile>>,
    turn_hook: Mutex<Option<TurnHook>>,
    checkout_setup: Mutex<Option<CheckoutSetup>>,
    loadout_checked: Mutex<Option<PathBuf>>,
}

impl FakeBackend {
    fn new(engine_available: bool) -> Arc<Self> {
        Arc::new(Self {
            engine_available: AtomicBool::new(engine_available),
            labeled: Mutex::new(Vec::new()),
            stopped_containers: Mutex::new(Vec::new()),
            started_containers: Mutex::new(Vec::new()),
            pushed_branches: AtomicUsize::new(0),
            changed_files: Mutex::new(vec![GitChangedFile {
                path: "src/feature.rs".to_owned(),
                status: "M".to_owned(),
            }]),
            turn_hook: Mutex::new(None),
            checkout_setup: Mutex::new(None),
            loadout_checked: Mutex::new(None),
        })
    }

    fn set_turn_hook<F, Fut>(&self, hook: F)
    where
        F: Fn(RunSessionRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<RunSessionOutcome, BackendError>> + Send + 'static,
    {
        *self.turn_hook.lock().unwrap() = Some(Arc::new(move |req| Box::pin(hook(req))));
    }
}

#[async_trait]
impl SessionBackend for FakeBackend {
    async fn probe_engine(&self) -> bool {
        self.engine_available.load(Ordering::SeqCst)
    }

    async fn list_labeled(&self, _runner_ids: &[String]) -> Result<Vec<Labeled>, BackendError> {
        Ok(self.labeled.lock().unwrap().clone())
    }

    async fn stop_and_remove_container(&self, container_id: &str) -> Result<(), BackendError> {
        self.stopped_containers
            .lock()
            .unwrap()
            .push(container_id.to_owned());
        self.labeled
            .lock()
            .unwrap()
            .retain(|c| c.id != container_id);
        Ok(())
    }

    async fn ensure_image(
        &self,
        on_progress: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<String, BackendError> {
        on_progress("Step 1/1 : using test image".to_owned());
        Ok("factory-runner-session:test".to_owned())
    }

    async fn prepare_workspace(
        &self,
        req: PrepareWorkspaceRequest,
    ) -> Result<PreparedWorkspace, BackendError> {
        fs::create_dir_all(&req.paths.checkout).unwrap();
        fs::create_dir_all(req.paths.checkout.join(".git")).unwrap();
        fs::create_dir_all(&req.paths.push_repo).unwrap();
        if let Some(setup) = self.checkout_setup.lock().unwrap().clone() {
            setup(&req.paths.checkout);
        }
        Ok(PreparedWorkspace {
            base_commit: req.base_sha.clone(),
            head_sha: req.base_sha,
        })
    }

    async fn start_container(&self, spec: ContainerSpec) -> Result<Started, BackendError> {
        *self.loadout_checked.lock().unwrap() = Some(spec.paths.loadout.clone());
        let id = format!("ctr-{}", spec.session_id);
        self.started_containers.lock().unwrap().push(spec.clone());
        self.labeled.lock().unwrap().push(Labeled {
            id: id.clone(),
            session_id: spec.session_id,
            lease_id: spec.lease_id,
            epoch: spec.epoch,
            running: true,
        });
        Ok(Started { id, port: 44321 })
    }

    async fn run_session(&self, req: RunSessionRequest) -> Result<RunSessionOutcome, BackendError> {
        let hook = self.turn_hook.lock().unwrap().clone();
        if let Some(hook) = hook {
            hook(req).await
        } else {
            Ok(RunSessionOutcome {
                ai_credits: Some(1.25),
                premium_requests: Some(2),
            })
        }
    }

    async fn inspect_checkout_changes(
        &self,
        _paths: &SessionPaths,
        _base_commit: &str,
    ) -> Result<Vec<GitChangedFile>, BackendError> {
        Ok(self.changed_files.lock().unwrap().clone())
    }

    async fn commit_and_copy(&self, _req: CommitAndCopyRequest) -> Result<String, BackendError> {
        Ok("2222222222222222222222222222222222222222".to_owned())
    }

    async fn push_branch(&self, _req: PushBranchRequest) -> Result<(), BackendError> {
        self.pushed_branches.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

fn valid_loadout_fixture() -> (LoadoutGetResult, HashMap<String, Vec<u8>>) {
    let skill_bytes = b"# Skill\nUse strict types.\n".to_vec();
    let plugin_manifest =
        br#"{"name":"factory-loadout","skills":"./skills","agents":"./agents","rules":"./rules"}"#
            .to_vec();
    let skill_hash = sha256_hex(&skill_bytes);
    let plugin_hash = sha256_hex(&plugin_manifest);
    let tool_schema = json!({"type": "object", "properties": {"q": {"type": "string"}}});
    let tool_hash = tool_definition_hash("docs__search", "Search docs", &tool_schema);
    let digest = sha256_hex(b"loadout-v1");
    let manifest = LoadoutGetResult {
        digest: digest.clone(),
        manifest: LoadoutManifest {
            digest: Some(digest),
            files: vec![
                LoadoutFileEntry {
                    path: "skills/strict-types/SKILL.md".to_owned(),
                    sha256: skill_hash.clone(),
                    size: skill_bytes.len() as u64,
                    mode: "0644".to_owned(),
                },
                LoadoutFileEntry {
                    path: "plugin/.claude-plugin/plugin.json".to_owned(),
                    sha256: plugin_hash.clone(),
                    size: plugin_manifest.len() as u64,
                    mode: "0644".to_owned(),
                },
            ],
            mcp_tools: vec![LoadoutMcpToolEntry {
                name: "docs__search".to_owned(),
                description: "Search docs".to_owned(),
                input_schema: tool_schema,
                schema_hash: tool_hash,
            }],
            builtin_tools: vec!["get_run_context".to_owned()],
        },
    };
    let mut blobs = HashMap::new();
    blobs.insert(skill_hash, skill_bytes);
    blobs.insert(plugin_hash, plugin_manifest);
    (manifest, blobs)
}

#[tokio::test]
async fn full_lease_lifecycle_materializes_loadout_runs_turn_forwards_tools_and_pushes() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);

    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let saw_loadout_dirs = Arc::new(AtomicBool::new(false));
    let saw_loadout_dirs_hook = Arc::clone(&saw_loadout_dirs);
    let saw_answer = Arc::new(Mutex::new(None::<String>));
    let saw_answer_hook = Arc::clone(&saw_answer);
    let saw_tool_ok = Arc::new(AtomicBool::new(false));
    let saw_tool_ok_hook = Arc::clone(&saw_tool_ok);
    let data_dir = dir.path().to_path_buf();

    backend.set_turn_hook(move |req| {
        let saw_loadout_dirs = Arc::clone(&saw_loadout_dirs_hook);
        let saw_answer = Arc::clone(&saw_answer_hook);
        let saw_tool_ok = Arc::clone(&saw_tool_ok_hook);
        let loadout_root = data_dir
            .join("sessions")
            .join(&req.plan.session_id)
            .join("loadout");
        let lease_json_path = data_dir
            .join("sessions")
            .join(&req.plan.session_id)
            .join("lease.json");
        async move {
            // Verify Task 2 plugin subdirectories & materialized skill exist during turn.
            let dirs_ok = loadout_root.join("skills/strict-types/SKILL.md").is_file()
                && loadout_root
                    .join("plugin/.claude-plugin/plugin.json")
                    .is_file()
                && loadout_root.join("plugin/skills").is_dir()
                && loadout_root.join("plugin/agents").is_dir()
                && loadout_root.join("plugin/rules").is_dir();
            saw_loadout_dirs.store(dirs_ok, Ordering::SeqCst);

            // Verify lease.json never stores connection_token.
            let lease_raw = fs::read_to_string(&lease_json_path).unwrap();
            assert!(!lease_raw.contains(req.connection_token.as_str()));

            // Request Copilot token via TokenSource.
            let tok = req
                .tokens
                .copilot_token(&req.plan.session_id, TokenReason::Initial)
                .await
                .unwrap();
            assert_eq!(tok.expose(), "ghu_INITIAL_COPILOT_TOKEN_111");

            // Forward MCP shim tool call via ToolForwarder.
            let tool_res = req
                .forwarder
                .call_tool(
                    &req.plan.session_id,
                    "call-1",
                    "docs__search",
                    json!({"q": "rust"}),
                )
                .await
                .unwrap();
            saw_tool_ok.store(tool_res.outcome == ToolCallOutcome::Ok, Ordering::SeqCst);

            // Emit a console event.
            let _ = req.events.send(RawSessionEvent {
                kind: "assistant_message".to_owned(),
                payload: json!({"text": "Working on implementation"}),
            });

            // Ask owner a question and await answer.
            let answer = req
                .questions
                .ask(Question {
                    session_id: req.plan.session_id.clone(),
                    question_id: "q-1".to_owned(),
                    text: "Use option A or B?".to_owned(),
                    choices: vec!["A".to_owned(), "B".to_owned()],
                    source: QuestionSource::AskOwner,
                })
                .await
                .unwrap();
            *saw_answer.lock().unwrap() = Some(answer);

            Ok(RunSessionOutcome {
                ai_credits: Some(2.5),
                premium_requests: Some(3),
            })
        }
    });

    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));
    let offer = sample_offer("lease-1", "sess-1", &digest);
    let result = manager.handle_lease_offer(offer, link.clone()).await;
    assert_eq!(result, LeaseOfferResult::accept());

    // Wait for question.ask to arrive at mock factory, then answer it.
    wait_until(Duration::from_secs(5), || async {
        !peer.questions_asked.lock().unwrap().is_empty()
    })
    .await;
    manager
        .handle_question_answer(QuestionAnswerParams {
            lease_id: "lease-1".to_owned(),
            epoch: 1,
            session_id: "sess-1".to_owned(),
            question_id: "q-1".to_owned(),
            answer: "Option A".to_owned(),
        })
        .await;

    // Wait for session teardown to complete.
    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
            && peer
                .state_updates
                .lock()
                .unwrap()
                .iter()
                .any(|s| s.state == "ended")
    })
    .await;

    assert!(saw_loadout_dirs.load(Ordering::SeqCst));
    assert!(saw_tool_ok.load(Ordering::SeqCst));
    assert_eq!(saw_answer.lock().unwrap().as_deref(), Some("Option A"));
    assert_eq!(backend.pushed_branches.load(Ordering::SeqCst), 1);
    assert_eq!(peer.git_pushes.lock().unwrap().len(), 1);
    assert_eq!(
        peer.git_pushes.lock().unwrap()[0].head_sha,
        "2222222222222222222222222222222222222222"
    );
    assert_eq!(peer.usage_reports.lock().unwrap().len(), 1);
    assert_eq!(
        peer.usage_reports.lock().unwrap()[0].source,
        UsageSource::Sdk
    );
    assert_eq!(peer.usage_reports.lock().unwrap()[0].ai_credits, Some(2.5));
    assert_eq!(
        peer.usage_reports.lock().unwrap()[0].premium_requests,
        Some(3)
    );
    assert!(
        backend
            .stopped_containers
            .lock()
            .unwrap()
            .contains(&"ctr-sess-1".to_owned())
    );
    assert!(
        !dir.path().join("sessions/sess-1").exists(),
        "session directory must be deleted on teardown"
    );
    assert!(
        dir.path().join("loadout-cache").exists(),
        "verified loadout blobs should be cached"
    );
}

#[tokio::test]
async fn loadout_materialization_rejects_traversal_symlinks_hooks_lsp_and_bad_sha256() {
    // 1. Direct path validator checks.
    for bad_path in [
        "../escape.md",
        "skills/../../etc/passwd",
        "/abs/path.md",
        "\\win\\abs.md",
        "C:/drive.md",
        "hooks/pre-tool.sh",
        "plugin/hooks/run.sh",
        "plugin/.lsp.json",
        "plugin/lsp.json",
        "skills/foo/lsp.json",
    ] {
        let entry = LoadoutFileEntry {
            path: bad_path.to_owned(),
            sha256: sha256_hex(b"x"),
            size: 1,
            mode: "0644".to_owned(),
        };
        assert!(
            validate_loadout_manifest_paths(&[entry]).is_err(),
            "expected manifest path {bad_path:?} to be rejected"
        );
    }

    // Symlink mode in manifest must be rejected.
    let symlink_entry = LoadoutFileEntry {
        path: "skills/ok/SKILL.md".to_owned(),
        sha256: sha256_hex(b"x"),
        size: 1,
        mode: "120000".to_owned(),
    };
    assert!(validate_loadout_manifest_paths(&[symlink_entry]).is_err());

    // 2. End-to-end SHA-256 mismatch fails the lease cleanly before container start.
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);

    let (mut loadout, mut blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let expected_hash = loadout.manifest.files[0].sha256.clone();
    // Tamper blob bytes so SHA-256 doesn't match manifest!
    blobs.insert(expected_hash, b"# Tampered content with same? no".to_vec());
    loadout.manifest.files[0].size = blobs[&loadout.manifest.files[0].sha256].len() as u64;

    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);
    let backend = FakeBackend::new(true);
    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));

    let res = manager
        .handle_lease_offer(sample_offer("lease-bad-sha", "sess-bad-sha", &digest), link)
        .await;
    assert_eq!(res, LeaseOfferResult::accept());

    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
            && peer
                .state_updates
                .lock()
                .unwrap()
                .iter()
                .any(|s| s.state == "failed")
    })
    .await;

    assert!(
        backend.started_containers.lock().unwrap().is_empty(),
        "container must never start when loadout SHA-256 fails"
    );
    assert!(!dir.path().join("sessions/sess-bad-sha").exists());
}

#[tokio::test]
async fn post_turn_checkout_validation_blocks_forbidden_paths_and_outside_prefixes() {
    let dir = tempfile::tempdir().unwrap();
    let checkout = dir.path().join("checkout");
    fs::create_dir_all(checkout.join(".git")).unwrap();

    // `.git` path is always forbidden.
    assert!(
        validate_checkout_paths(
            &checkout,
            &[GitChangedFile {
                path: ".git/config".to_owned(),
                status: "M".to_owned()
            }],
            None,
        )
        .is_err()
    );

    // `.github/workflows` is always forbidden.
    assert!(
        validate_checkout_paths(
            &checkout,
            &[GitChangedFile {
                path: ".github/workflows/ci.yml".to_owned(),
                status: "M".to_owned()
            }],
            None,
        )
        .is_err()
    );

    // Path outside allowed_write_prefixes is forbidden.
    let prefixes = vec!["docs/plans/issue-42/".to_owned()];
    assert!(
        validate_checkout_paths(
            &checkout,
            &[GitChangedFile {
                path: "src/main.rs".to_owned(),
                status: "M".to_owned()
            }],
            Some(&prefixes),
        )
        .is_err()
    );

    // Path inside allowed_write_prefixes is allowed.
    assert!(
        validate_checkout_paths(
            &checkout,
            &[GitChangedFile {
                path: "docs/plans/issue-42/plan.md".to_owned(),
                status: "A".to_owned()
            }],
            Some(&prefixes),
        )
        .is_ok()
    );

    // End-to-end lease with forbidden modified path fails with FORBIDDEN_PATH_MODIFIED and never pushes.
    seed_paired(dir.path(), PairingState::Paired);
    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    *backend.changed_files.lock().unwrap() = vec![GitChangedFile {
        path: ".github/workflows/release.yml".to_owned(),
        status: "M".to_owned(),
    }];
    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));
    let res = manager
        .handle_lease_offer(sample_offer("lease-forbid", "sess-forbid", &digest), link)
        .await;
    assert_eq!(res, LeaseOfferResult::accept());

    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
            && peer
                .state_updates
                .lock()
                .unwrap()
                .iter()
                .any(|s| s.state == "failed")
    })
    .await;

    assert_eq!(backend.pushed_branches.load(Ordering::SeqCst), 0);
    assert!(peer.git_pushes.lock().unwrap().is_empty());
    assert!(
        peer.state_updates
            .lock()
            .unwrap()
            .iter()
            .any(|s| s.error_code.as_deref() == Some("FORBIDDEN_PATH_MODIFIED"))
    );
}

#[tokio::test]
async fn capacity_and_engine_and_pairing_refusals() {
    let dir = tempfile::tempdir().unwrap();
    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    // 1. Unpaired -> NOT_PAIRED.
    let backend = FakeBackend::new(true);
    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));
    let res = manager
        .handle_lease_offer(
            sample_offer("l-unpaired", "s-unpaired", &digest),
            link.clone(),
        )
        .await;
    assert_eq!(res, LeaseOfferResult::decline("NOT_PAIRED"));

    // 2. Engine unavailable -> ENGINE_UNAVAILABLE.
    seed_paired(dir.path(), PairingState::Paired);
    backend.engine_available.store(false, Ordering::SeqCst);
    let res = manager
        .handle_lease_offer(sample_offer("l-no-eng", "s-no-eng", &digest), link.clone())
        .await;
    assert_eq!(res, LeaseOfferResult::decline("ENGINE_UNAVAILABLE"));

    // 3. Capacity full -> CAPACITY_FULL.
    backend.engine_available.store(true, Ordering::SeqCst);
    Settings {
        capacity: Some(1),
        ..Settings::default()
    }
    .save(dir.path())
    .unwrap();

    let (release_tx, release_rx) = watch::channel(false);
    backend.set_turn_hook(move |mut req| {
        let mut rx = release_rx.clone();
        async move {
            tokio::select! {
                _ = rx.changed() => {}
                _ = req.cancel.changed() => return Err(BackendError::Aborted("cancelled".to_owned())),
            }
            Ok(RunSessionOutcome::default())
        }
    });

    let first = manager
        .handle_lease_offer(sample_offer("l-1", "s-1", &digest), link.clone())
        .await;
    assert_eq!(first, LeaseOfferResult::accept());

    let second = manager
        .handle_lease_offer(sample_offer("l-2", "s-2", &digest), link.clone())
        .await;
    assert_eq!(second, LeaseOfferResult::decline("CAPACITY_FULL"));

    let _ = release_tx.send(true);
    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
    })
    .await;
}

#[tokio::test]
async fn disconnect_buffers_redacted_outbox_and_readopts_on_reconnect_with_late_question_answer() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);

    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let peer_task_1 = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let turn_started = Arc::new(Notify::new());
    let turn_started_hook = Arc::clone(&turn_started);
    let emit_offline_gate = Arc::new(Notify::new());
    let emit_offline_gate_hook = Arc::clone(&emit_offline_gate);
    let got_answer = Arc::new(Mutex::new(None::<String>));
    let got_answer_hook = Arc::clone(&got_answer);

    backend.set_turn_hook(move |req| {
        let turn_started = Arc::clone(&turn_started_hook);
        let emit_offline_gate = Arc::clone(&emit_offline_gate_hook);
        let got_answer = Arc::clone(&got_answer_hook);
        async move {
            // Event 1 while connected.
            let _ = req.events.send(RawSessionEvent {
                kind: "status".to_owned(),
                payload: json!({"message": "online-before-drop"}),
            });
            turn_started.notify_waiters();

            // Wait until test disconnects link.
            emit_offline_gate.notified().await;

            // Event 2 & 3 while disconnected: one with secrets, one > 4 KB!
            let _ = req.events.send(RawSessionEvent {
                kind: "assistant_message".to_owned(),
                payload: json!({
                    "text": "Leaked ghu_SECRETTOKEN12345 and Bearer topsecretbearer999 and ghr_REFRESHSECRET"
                }),
            });
            let _ = req.events.send(RawSessionEvent {
                kind: "tool_result".to_owned(),
                payload: json!({
                    "output": "X".repeat(10_000)
                }),
            });

            // Ask question while disconnected; must survive disconnect & receive late answer!
            let answer = req
                .questions
                .ask(Question {
                    session_id: req.plan.session_id.clone(),
                    question_id: "q-reconnect".to_owned(),
                    text: "Continue after reconnect?".to_owned(),
                    choices: vec!["yes".to_owned()],
                    source: QuestionSource::AskOwner,
                })
                .await
                .unwrap();
            *got_answer.lock().unwrap() = Some(answer);
            Ok(RunSessionOutcome::default())
        }
    });

    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));
    let res = manager
        .handle_lease_offer(
            sample_offer("lease-drop", "sess-drop", &digest),
            link.clone(),
        )
        .await;
    assert_eq!(res, LeaseOfferResult::accept());

    // Wait for first event to be acked online.
    turn_started.notified().await;
    wait_until(Duration::from_secs(5), || async {
        *peer.acked_seq.lock().unwrap() >= 1
    })
    .await;
    let acked_before_drop = *peer.acked_seq.lock().unwrap();

    // Simulate transient QUIC disconnect!
    link.detach();
    peer_task_1.abort();

    // Let turn emit offline events + ask question.
    emit_offline_gate.notify_waiters();

    // Verify outbox.jsonl has buffered redacted events while offline.
    let outbox_path = dir.path().join("sessions/sess-drop/outbox.jsonl");
    wait_until(Duration::from_secs(5), || {
        let outbox_path = outbox_path.clone();
        async move {
            fs::read_to_string(&outbox_path)
                .map(|text| text.lines().count() >= 2)
                .unwrap_or(false)
        }
    })
    .await;
    let outbox_raw = fs::read_to_string(&outbox_path).unwrap();
    assert!(!outbox_raw.contains("ghu_SECRETTOKEN12345"));
    assert!(!outbox_raw.contains("topsecretbearer999"));
    assert!(!outbox_raw.contains("ghr_REFRESHSECRET"));

    // Verify held_sessions reports live (leaseId, epoch, sessionId, lastAckedSeq).
    let held = manager.held_sessions().await;
    assert_eq!(held.len(), 1);
    assert_eq!(held[0].lease_id, "lease-drop");
    assert_eq!(held[0].epoch, 1);
    assert_eq!(held[0].session_id, "sess-drop");
    assert_eq!(held[0].last_acked_seq, acked_before_drop);

    // Reconnect: attach fresh channel to LinkHandle!
    let _peer_task_2 = peer.attach(&link);

    // Buffered events flush monotonically and question.ask is delivered!
    wait_until(Duration::from_secs(5), || async {
        *peer.acked_seq.lock().unwrap() >= acked_before_drop + 2
            && !peer.questions_asked.lock().unwrap().is_empty()
    })
    .await;

    // Verify every flushed event payload is <= 4 KB and strictly monotonic.
    {
        let received = peer.received_events.lock().unwrap();
        let mut prev_seq = 0;
        for ev in received.iter() {
            assert_eq!(ev.seq, prev_seq + 1, "event seq must be gapless");
            prev_seq = ev.seq;
            let payload_bytes = serde_json::to_vec(&ev.payload).unwrap();
            assert!(
                payload_bytes.len() <= MAX_EVENT_PAYLOAD_BYTES,
                "event payload exceeded 4 KB: {} bytes",
                payload_bytes.len()
            );
            let as_str = String::from_utf8_lossy(&payload_bytes);
            assert!(!as_str.contains("ghu_SECRETTOKEN12345"));
            assert!(!as_str.contains("topsecretbearer999"));
            assert!(!as_str.contains("ghr_REFRESHSECRET"));
        }
    }

    // Deliver late question.answer on reconnected link!
    manager
        .handle_question_answer(QuestionAnswerParams {
            lease_id: "lease-drop".to_owned(),
            epoch: 1,
            session_id: "sess-drop".to_owned(),
            question_id: "q-reconnect".to_owned(),
            answer: "yes-after-reconnect".to_owned(),
        })
        .await;

    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
    })
    .await;
    assert_eq!(
        got_answer.lock().unwrap().as_deref(),
        Some("yes-after-reconnect")
    );
}

#[tokio::test]
async fn recover_on_boot_reaps_surviving_containers_and_session_dirs() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);

    // Pre-populate stale session directory and lease.json (no connection_token).
    let old_dir = dir.path().join("sessions/old-1");
    fs::create_dir_all(&old_dir).unwrap();
    fs::write(
        old_dir.join("lease.json"),
        serde_json::to_vec_pretty(&json!({
            "runnerId": "runner-test-1",
            "leaseId": "lease-old-1",
            "epoch": 2,
            "runId": "run-old",
            "sessionId": "old-1",
            "role": "implementer",
            "passKind": "implement",
            "state": "running",
            "lastAckedSeq": 4,
            "containerId": "ctr-old-1"
        }))
        .unwrap(),
    )
    .unwrap();

    let backend = FakeBackend::new(true);
    backend.labeled.lock().unwrap().push(Labeled {
        id: "ctr-old-1".to_owned(),
        session_id: "old-1".to_owned(),
        lease_id: "lease-old-1".to_owned(),
        epoch: 2,
        running: true,
    });

    let manager = SessionManager::new(dir.path().to_path_buf(), backend.clone());
    manager.recover_on_boot().await;

    assert!(
        backend
            .stopped_containers
            .lock()
            .unwrap()
            .contains(&"ctr-old-1".to_owned()),
        "surviving labeled container must be stopped and removed on boot"
    );
    assert!(
        !old_dir.exists(),
        "<data>/sessions/old-1 must be deleted on boot"
    );
    assert!(manager.held_sessions().await.is_empty());
}

#[tokio::test]
async fn revoke_and_unpair_abort_turn_skip_push_and_remove_container() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);
    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let entered_turn = Arc::new(Notify::new());
    let entered_turn_hook = Arc::clone(&entered_turn);
    backend.set_turn_hook(move |mut req| {
        let entered_turn = Arc::clone(&entered_turn_hook);
        async move {
            entered_turn.notify_waiters();
            let _ = req.cancel.changed().await;
            Err(BackendError::Aborted("revoked".to_owned()))
        }
    });

    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));

    // Part 1: lease.revoke aborts immediately, skips push, removes container & dir.
    let res = manager
        .handle_lease_offer(sample_offer("lease-rev", "sess-rev", &digest), link.clone())
        .await;
    assert_eq!(res, LeaseOfferResult::accept());
    entered_turn.notified().await;

    manager
        .handle_lease_revoke(LeaseRevokeParams {
            lease_id: "lease-rev".to_owned(),
            epoch: 1,
            reason: "owner stopped run".to_owned(),
        })
        .await;

    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
    })
    .await;
    assert_eq!(backend.pushed_branches.load(Ordering::SeqCst), 0);
    assert!(peer.git_pushes.lock().unwrap().is_empty());
    assert!(
        backend
            .stopped_containers
            .lock()
            .unwrap()
            .contains(&"ctr-sess-rev".to_owned())
    );
    assert!(!dir.path().join("sessions/sess-rev").exists());

    // Part 2: abort_all_and_cleanup (called on runner.unpaired / Refused) aborts & cleans up.
    let res2 = manager
        .handle_lease_offer(sample_offer("lease-unp", "sess-unp", &digest), link.clone())
        .await;
    assert_eq!(res2, LeaseOfferResult::accept());
    entered_turn.notified().await;

    manager.abort_all_and_cleanup().await;

    assert_eq!(manager.telemetry().await.running_sessions, 0);
    assert_eq!(backend.pushed_branches.load(Ordering::SeqCst), 0);
    assert!(
        backend
            .stopped_containers
            .lock()
            .unwrap()
            .contains(&"ctr-sess-unp".to_owned())
    );
    assert!(!dir.path().join("sessions/sess-unp").exists());
}

#[tokio::test]
async fn token_rotated_fetches_refreshed_copilot_token_and_delivers_to_active_sessions() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);
    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let entered = Arc::new(Notify::new());
    let entered_hook = Arc::clone(&entered);
    let received_refreshed = Arc::new(Mutex::new(None::<String>));
    let received_refreshed_hook = Arc::clone(&received_refreshed);

    backend.set_turn_hook(move |mut req| {
        let entered = Arc::clone(&entered_hook);
        let received_refreshed = Arc::clone(&received_refreshed_hook);
        async move {
            entered.notify_waiters();
            if let Some(tok) = req.token_refresh_rx.recv().await {
                *received_refreshed.lock().unwrap() = Some(tok.expose().to_owned());
            }
            Ok(RunSessionOutcome::default())
        }
    });

    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));
    let res = manager
        .handle_lease_offer(sample_offer("lease-rot", "sess-rot", &digest), link)
        .await;
    assert_eq!(res, LeaseOfferResult::accept());
    entered.notified().await;

    manager.handle_token_rotated().await;

    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
    })
    .await;

    assert_eq!(
        received_refreshed.lock().unwrap().as_deref(),
        Some("ghu_REFRESHED_COPILOT_TOKEN_999")
    );
    assert!(
        peer.token_requests
            .lock()
            .unwrap()
            .iter()
            .any(|r| { r.kind == TokenKind::Copilot && r.purpose == Some(TokenPurpose::Refresh) })
    );
}

#[tokio::test]
async fn question_ask_times_out_cleanly_when_unanswered() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);
    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let question_err = Arc::new(Mutex::new(None::<String>));
    let question_err_hook = Arc::clone(&question_err);
    backend.set_turn_hook(move |req| {
        let question_err = Arc::clone(&question_err_hook);
        async move {
            let res = req
                .questions
                .ask(Question {
                    session_id: req.plan.session_id.clone(),
                    question_id: "q-timeout".to_owned(),
                    text: "Anyone there?".to_owned(),
                    choices: Vec::new(),
                    source: QuestionSource::AskOwner,
                })
                .await;
            *question_err.lock().unwrap() = res.err().map(|e| e.to_string());
            Ok(RunSessionOutcome::default())
        }
    });

    let manager = Arc::new(
        SessionManager::new(dir.path().to_path_buf(), backend.clone())
            .with_question_timeout(Duration::from_millis(80)),
    );
    let res = manager
        .handle_lease_offer(sample_offer("lease-qto", "sess-qto", &digest), link)
        .await;
    assert_eq!(res, LeaseOfferResult::accept());

    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
    })
    .await;

    assert!(
        question_err
            .lock()
            .unwrap()
            .as_deref()
            .is_some_and(|m| m.contains("timed out")),
        "expected question timeout error, got {:?}",
        *question_err.lock().unwrap()
    );
}

#[test]
fn workspace_prefixed_allowed_write_prefix_and_lexical_symlink_escape_checks() {
    let dir = tempfile::tempdir().unwrap();
    let checkout = dir.path().join("checkout");
    fs::create_dir_all(checkout.join(".git")).unwrap();

    let prefixes = vec!["/workspace/docs/plans/issue-7/".to_owned()];
    assert!(
        validate_checkout_paths(
            &checkout,
            &[GitChangedFile {
                path: "docs/plans/issue-7/adr.md".to_owned(),
                status: "A".to_owned(),
            }],
            Some(&prefixes),
        )
        .is_ok()
    );
    assert!(
        validate_checkout_paths(
            &checkout,
            &[GitChangedFile {
                path: "docs/plans/issue-70/adr.md".to_owned(),
                status: "A".to_owned(),
            }],
            Some(&prefixes),
        )
        .is_err()
    );

    let joined = super::normalize_lexical_join(&checkout.join("sub"), Path::new("../../outside"));
    assert!(!joined.starts_with(&checkout));
}
