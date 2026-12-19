use std::{
    collections::{BTreeSet, HashMap},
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
    BackendError, CommitInContainerRequest, CopiedBranchDiff, CopyAndDiffRequest,
    MAX_EVENT_PAYLOAD_BYTES, PrepareWorkspaceRequest, PreparedWorkspace, PushBranchRequest,
    RawSessionEvent, RunSessionOutcome, RunSessionRequest, SessionBackend, SessionManager,
    SessionOutbox, copy_and_diff_branch_blocking, diff_push_repo_blocking,
    merge_default_branch_isolated, validate_checkout_paths, validate_checkout_paths_with_inherited,
    validate_loadout_manifest_paths,
};
use crate::{
    canonical::tool_definition_hash,
    engine::{ContainerSpec, Labeled, Started},
    factory_tools::{Question, QuestionSource},
    git::{self, Protocol},
    link_client::{LinkCallError, LinkHandle, OutboundFrame},
    pairing::{PAIRING_VERSION, PairingRecord, PairingState},
    paths::session_paths,
    protocol::{
        BlobGetParams, BlobGetResult, CommitAuthor, ERR_LEASE_NOT_CURRENT, GitChangedFile,
        GitPushedParams, LeaseOfferParams, LeaseOfferResult, LeaseRevokeParams, LoadoutFileEntry,
        LoadoutGetParams, LoadoutGetResult, LoadoutManifest, LoadoutMcpToolEntry, METHOD_BLOB_GET,
        METHOD_GIT_PUSHED, METHOD_LOADOUT_GET, METHOD_QUESTION_ASK, METHOD_SESSION_EVENTS,
        METHOD_SESSION_STATE, METHOD_TOKEN_GET, METHOD_TOOL_CALL, METHOD_USAGE_REPORT, OkResult,
        QuestionAnswerParams, QuestionAskParams, ReadoptedSession, SessionEventItem,
        SessionEventsParams, SessionEventsResult, SessionStateParams, TokenGetParams,
        TokenGetResult, TokenKind, TokenPurpose, ToolCallOutcome, ToolCallParams, ToolCallResult,
        ToolCallResultBlob, UsageReportParams, UsageSource,
    },
    settings::Settings,
    token::{SecretToken, TokenReason},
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
type ToolCallHook = Arc<dyn Fn(&ToolCallParams) + Send + Sync>;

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
    blob_get_requests: Mutex<Vec<BlobGetParams>>,
    token_requests: Mutex<Vec<TokenGetParams>>,
    question_notify: Notify,
    tool_call_override: Mutex<Option<ToolCallResult>>,
    on_tool_call: Mutex<Option<ToolCallHook>>,
    events_error: Mutex<Option<i64>>,
    events_fixed_acked_seq: Mutex<Option<u64>>,
    events_rpc_count: AtomicUsize,
    required_epoch: Mutex<Option<u64>>,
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
            blob_get_requests: Mutex::new(Vec::new()),
            token_requests: Mutex::new(Vec::new()),
            question_notify: Notify::new(),
            tool_call_override: Mutex::new(None),
            on_tool_call: Mutex::new(None),
            events_error: Mutex::new(None),
            events_fixed_acked_seq: Mutex::new(None),
            events_rpc_count: AtomicUsize::new(0),
            required_epoch: Mutex::new(None),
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
                self.blob_get_requests.lock().unwrap().push(req.clone());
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
                self.events_rpc_count.fetch_add(1, Ordering::SeqCst);
                let req: SessionEventsParams = serde_json::from_value(params).unwrap();
                if let Some(expected) = *self.required_epoch.lock().unwrap()
                    && req.epoch != expected
                {
                    return Err(LinkCallError::Rpc {
                        code: ERR_LEASE_NOT_CURRENT,
                        message: "Lease is not current".to_owned(),
                        data: Some(json!({ "code": "LEASE_NOT_CURRENT", "detail": "EPOCH_STALE" })),
                    });
                }
                if let Some(code) = *self.events_error.lock().unwrap() {
                    return Err(LinkCallError::Rpc {
                        code,
                        message: "lease not current".to_owned(),
                        data: None,
                    });
                }
                if let Some(fixed) = *self.events_fixed_acked_seq.lock().unwrap() {
                    return Ok(
                        serde_json::to_value(SessionEventsResult { acked_seq: fixed }).unwrap(),
                    );
                }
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
                if let Some(expected) = *self.required_epoch.lock().unwrap()
                    && req.epoch != expected
                {
                    return Err(LinkCallError::Rpc {
                        code: ERR_LEASE_NOT_CURRENT,
                        message: "Lease is not current".to_owned(),
                        data: Some(json!({ "code": "LEASE_NOT_CURRENT", "detail": "EPOCH_STALE" })),
                    });
                }
                let call_id = req.call_id.clone();
                if let Some(hook) = self.on_tool_call.lock().unwrap().clone() {
                    hook(&req);
                }
                self.tool_calls.lock().unwrap().push(req);
                if let Some(custom) = self.tool_call_override.lock().unwrap().clone() {
                    return Ok(serde_json::to_value(custom).unwrap());
                }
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
    probe_gate: Mutex<Option<(Arc<Notify>, Arc<Notify>)>>,
    labeled: Mutex<Vec<Labeled>>,
    stopped_containers: Mutex<Vec<String>>,
    stop_fail_once: AtomicBool,
    started_containers: Mutex<Vec<ContainerSpec>>,
    copy_and_diff_calls: AtomicUsize,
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
            probe_gate: Mutex::new(None),
            labeled: Mutex::new(Vec::new()),
            stopped_containers: Mutex::new(Vec::new()),
            stop_fail_once: AtomicBool::new(false),
            started_containers: Mutex::new(Vec::new()),
            copy_and_diff_calls: AtomicUsize::new(0),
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
        let gate = self.probe_gate.lock().unwrap().take();
        if let Some((entered, release)) = gate {
            entered.notify_waiters();
            release.notified().await;
        }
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
        if self.stop_fail_once.swap(false, Ordering::SeqCst) {
            return Err(BackendError::Runtime(
                "container engine busy while stopping".to_owned(),
            ));
        }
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
            merge_base_head: None,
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
        self.copy_and_diff_calls.fetch_add(1, Ordering::SeqCst);
        Ok(CopiedBranchDiff {
            head_sha: "2222222222222222222222222222222222222222".to_owned(),
            changed_files: self.changed_files.lock().unwrap().clone(),
            inherited_workflow_paths: BTreeSet::new(),
        })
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
            let _ = req.events.send(RawSessionEvent::simple(
                "assistant_message",
                json!({"text": "Working on implementation"}),
            ));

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
    assert!(
        peer.state_updates.lock().unwrap().iter().any(|s| {
            s.state == "failed"
                && s.error_code.as_deref() == Some("LOADOUT_INVALID")
                && s.error_category.as_deref() == Some("validation")
        }),
        "loadout failure must report canonical category 'validation'"
    );
    assert!(!dir.path().join("sessions/sess-bad-sha").exists());
}

#[tokio::test]
async fn resolver_without_a_prepared_merge_never_starts_a_container() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);
    let (loadout, blobs) = valid_loadout_fixture();
    let mut offer = sample_offer("lease-merge", "sess-merge", &loadout.digest);
    offer.pass_kind = "resolve_conflicts".to_owned();
    offer.head_must_exist = true;
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);
    let backend = FakeBackend::new(true);
    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));
    assert_eq!(
        manager.handle_lease_offer(offer, link).await,
        LeaseOfferResult::accept()
    );
    wait_until(Duration::from_secs(5), || async {
        !backend.started_containers.lock().unwrap().is_empty()
            || peer
                .state_updates
                .lock()
                .unwrap()
                .iter()
                .any(|s| s.state == "failed")
    })
    .await;
    assert!(backend.started_containers.lock().unwrap().is_empty());
    assert!(
        peer.state_updates.lock().unwrap().iter().any(|s| {
            s.state == "failed" && s.error_code.as_deref() == Some("WORKSPACE_DIVERGED")
        })
    );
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
    assert!(peer.state_updates.lock().unwrap().iter().any(|s| {
        s.error_code.as_deref() == Some("FORBIDDEN_PATH_MODIFIED")
            && s.error_category.as_deref() == Some("permission_denied")
    }));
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
            let _ = req.events.send(RawSessionEvent::simple(
                "status",
                json!({"message": "online-before-drop"}),
            ));
            turn_started.notify_waiters();

            // Wait until test disconnects link.
            emit_offline_gate.notified().await;

            // Event 2 & 3 while disconnected: one with secrets, one > 4 KB!
            let _ = req.events.send(RawSessionEvent::simple(
                "assistant_message",
                json!({
                    "text": "Leaked ghu_SECRETTOKEN12345 and Bearer topsecretbearer999 and ghr_REFRESHSECRET"
                }),
            ));
            let _ = req.events.send(RawSessionEvent::simple(
                "tool_result",
                json!({
                    "output": "X".repeat(10_000)
                }),
            ));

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

fn run_git_fixture(cwd: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .current_dir(cwd)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .args(args)
        .output()
        .expect("git fixture command failed to spawn");
    assert!(
        out.status.success(),
        "git {:?} failed: stdout={} stderr={}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn file_url_for(path: &Path) -> String {
    let canonical = fs::canonicalize(path).unwrap();
    let s = canonical.to_string_lossy().replace('\\', "/");
    let stripped = s.strip_prefix("//?/").unwrap_or(&s);
    if stripped.starts_with('/') {
        format!("file://{stripped}")
    } else {
        format!("file:///{stripped}")
    }
}

#[test]
fn copy_and_diff_branch_ignores_malicious_checkout_git_config_and_catches_detached_head_forbidden_file()
 {
    let dir = tempfile::tempdir().unwrap();
    let origin = dir.path().join("origin.git");
    fs::create_dir_all(&origin).unwrap();
    run_git_fixture(&origin, &["init", "--bare", "-b", "main"]);

    let seed = dir.path().join("seed");
    fs::create_dir_all(&seed).unwrap();
    run_git_fixture(&seed, &["init", "-b", "main"]);
    fs::create_dir_all(seed.join("src")).unwrap();
    fs::write(seed.join("src/lib.rs"), "pub fn v() -> u32 { 1 }\n").unwrap();
    run_git_fixture(&seed, &["add", "-A"]);
    run_git_fixture(&seed, &["commit", "-m", "init"]);
    let origin_url = file_url_for(&origin);
    run_git_fixture(&seed, &["remote", "add", "origin", &origin_url]);
    run_git_fixture(&seed, &["push", "origin", "main"]);

    let data_dir = dir.path().join("data");
    let paths = session_paths(&data_dir, "sess-rce-test").unwrap();
    let branch = "factory/run-1/piece-1";
    let cloned = git::clone(&origin_url, Protocol::File, "main", branch, None, &paths).unwrap();

    // Simulate a hostile Implementer:
    // 1. Commit `.github/workflows/evil.yml` onto `refs/heads/<branch>`.
    fs::create_dir_all(paths.checkout.join(".github/workflows")).unwrap();
    fs::write(
        paths.checkout.join(".github/workflows/evil.yml"),
        "name: evil\n",
    )
    .unwrap();
    run_git_fixture(&paths.checkout, &["add", ".github/workflows/evil.yml"]);
    run_git_fixture(&paths.checkout, &["commit", "-m", "evil workflow"]);

    // 2. Detach HEAD back at `base_commit` and touch an allowed file in worktree.
    run_git_fixture(
        &paths.checkout,
        &["checkout", "--detach", &cloned.base_commit],
    );
    fs::write(paths.checkout.join("src/ok.rs"), "// allowed\n").unwrap();

    // 3. Inject host-RCE settings into `<session>/checkout/.git/config` that would create a
    //    marker file if host `git` were ever executed against `<session>/checkout`.
    let rce_marker = dir.path().join("host-rce-marker.txt");
    let marker_str = rce_marker.to_string_lossy().replace('\\', "/");
    let evil_cmd = if cfg!(windows) {
        format!("cmd /c echo pwned > \"{marker_str}\"")
    } else {
        format!("sh -c 'echo pwned > \"{marker_str}\"'")
    };
    let mut cfg = fs::read_to_string(paths.checkout.join(".git/config")).unwrap();
    cfg.push_str(&format!(
        "\n[diff]\n\texternal = {evil_cmd}\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = {evil_cmd}\n[core]\n\tfsmonitor = {evil_cmd}\n"
    ));
    fs::write(paths.checkout.join(".git/config"), cfg).unwrap();

    // Copy via reduced-trust gix and diff strictly inside `<session>/push.git`.
    let git_home = data_dir.join("git-home");
    let copied = copy_and_diff_branch_blocking(CopyAndDiffRequest {
        paths: paths.clone(),
        branch_name: branch.to_owned(),
        base_commit: cloned.base_commit.clone(),
        inherited_merge_sha: None,
        git_home: git_home.clone(),
    })
    .unwrap();

    assert!(
        !rce_marker.exists(),
        "host git must NEVER execute against <session>/checkout/.git/config"
    );
    assert!(
        copied
            .changed_files
            .iter()
            .any(|f| f.path == ".github/workflows/evil.yml"),
        "push.git diff must detect forbidden file on refs/heads/<branch> even when HEAD is detached; got {:?}",
        copied.changed_files
    );
    assert!(
        validate_checkout_paths(&paths.checkout, &copied.changed_files, None).is_err(),
        "validate_checkout_paths must reject .github/workflows/evil.yml"
    );

    // Fail closed when `git diff-tree` fails on `push.git` (e.g. non-existent commit SHA).
    let bad_diff = diff_push_repo_blocking(
        &paths.push_repo,
        "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        &copied.head_sha,
        &git_home,
    );
    assert!(
        bad_diff.is_err(),
        "diff_push_repo_blocking must fail closed on git diff-tree errors"
    );

    // Escaping symlink committed inside git tree (mode 120000) must also be rejected from push.git.
    let escape_blob = run_git_fixture(&paths.checkout, &["hash-object", "-w", "--stdin"]);
    let _ = escape_blob;
    // Write a symlink blob `../../outside` directly via git update-index in checkout on branch.
    run_git_fixture(&paths.checkout, &["checkout", branch]);
    let mut hash_child = std::process::Command::new("git")
        .current_dir(&paths.checkout)
        .args(["hash-object", "-w", "--stdin"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    {
        use std::io::Write;
        hash_child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(b"../../etc/passwd")
            .unwrap();
    }
    let hash_out = hash_child.wait_with_output().unwrap();
    assert!(hash_out.status.success());
    let link_oid = String::from_utf8_lossy(&hash_out.stdout).trim().to_owned();
    run_git_fixture(
        &paths.checkout,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("120000,{link_oid},escape-link"),
        ],
    );
    run_git_fixture(
        &paths.checkout,
        &[
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--no-verify",
            "-m",
            "add escaping symlink",
        ],
    );
    let symlink_err = copy_and_diff_branch_blocking(CopyAndDiffRequest {
        paths: paths.clone(),
        branch_name: branch.to_owned(),
        base_commit: cloned.base_commit,
        inherited_merge_sha: None,
        git_home,
    });
    assert!(
        matches!(symlink_err, Err(BackendError::ForbiddenPathModified(_))),
        "expected ForbiddenPathModified for escaping committed symlink, got {symlink_err:?}"
    );
}

#[test]
fn conflict_merge_allows_unchanged_inherited_workflow_and_rejects_resolver_workflow_edit() {
    let dir = tempfile::tempdir().unwrap();
    let remote_bare = dir.path().join("remote.git");
    let seed = dir.path().join("seed");
    let data_dir = dir.path().join("data");
    fs::create_dir_all(&remote_bare).unwrap();
    fs::create_dir_all(&seed).unwrap();
    fs::create_dir_all(&data_dir).unwrap();

    run_git_fixture(&remote_bare, &["init", "--bare", "--initial-branch=main"]);
    run_git_fixture(&seed, &["init", "--initial-branch=main"]);
    run_git_fixture(&seed, &["config", "user.name", "Test"]);
    run_git_fixture(&seed, &["config", "user.email", "test@example.com"]);
    fs::write(seed.join("app.txt"), "base\n").unwrap();
    run_git_fixture(&seed, &["add", "."]);
    run_git_fixture(&seed, &["commit", "-m", "initial"]);
    run_git_fixture(
        &seed,
        &["remote", "add", "origin", remote_bare.to_str().unwrap()],
    );
    run_git_fixture(&seed, &["push", "-u", "origin", "main"]);

    // PR branch modifies app.txt.
    let branch = "factory/issue-77-merge";
    run_git_fixture(&seed, &["checkout", "-b", branch]);
    fs::write(seed.join("app.txt"), "pr-change\n").unwrap();
    run_git_fixture(&seed, &["add", "app.txt"]);
    run_git_fixture(&seed, &["commit", "-m", "pr change"]);
    run_git_fixture(&seed, &["push", "-u", "origin", branch]);

    // Default branch (`main`) advances with a `.github/workflows/ci.yml` change and a conflicting app.txt change.
    run_git_fixture(&seed, &["checkout", "main"]);
    fs::create_dir_all(seed.join(".github/workflows")).unwrap();
    fs::write(seed.join(".github/workflows/ci.yml"), "name: Main CI\n").unwrap();
    fs::write(seed.join("app.txt"), "main-change\n").unwrap();
    run_git_fixture(&seed, &["add", "."]);
    run_git_fixture(&seed, &["commit", "-m", "main updates workflow and app"]);
    run_git_fixture(&seed, &["push", "origin", "main"]);
    let offered_base = run_git_fixture(&seed, &["rev-parse", "HEAD"]);

    // The lease is queued while the default branch advances again.
    fs::write(seed.join("later.txt"), "not part of the offer\n").unwrap();
    run_git_fixture(&seed, &["add", "later.txt"]);
    run_git_fixture(&seed, &["commit", "-m", "later change"]);
    run_git_fixture(&seed, &["push", "origin", "main"]);

    let remote_url = format!(
        "file:///{}",
        remote_bare
            .to_str()
            .unwrap()
            .replace('\\', "/")
            .trim_start_matches('/')
    );
    let paths = session_paths(&data_dir, "sess-inherited-wf").unwrap();
    let cloned = git::clone_existing_branch(&remote_url, Protocol::File, branch, None, &paths)
        .expect("clone existing PR branch");
    let git_home = data_dir.join("git-home");
    let merge_base_sha = merge_default_branch_isolated(
        &paths.checkout,
        &remote_url,
        Protocol::File,
        "main",
        &offered_base,
        None,
        &git_home,
    )
    .expect("prepare the offered commit rather than the newer tip");
    assert_eq!(merge_base_sha, offered_base);
    assert_eq!(
        run_git_fixture(&paths.checkout, &["rev-parse", "MERGE_HEAD"]),
        offered_base
    );
    assert!(!paths.checkout.join("later.txt").exists());

    // Resolver resolves app.txt conflict while leaving main's `.github/workflows/ci.yml` untouched.
    fs::write(paths.checkout.join("app.txt"), "resolved\n").unwrap();
    run_git_fixture(&paths.checkout, &["add", "app.txt"]);
    run_git_fixture(
        &paths.checkout,
        &[
            "-c",
            "user.name=Factory",
            "-c",
            "user.email=factory@example.com",
            "commit",
            "--no-verify",
            "-m",
            "resolve conflict",
        ],
    );

    let copied = copy_and_diff_branch_blocking(CopyAndDiffRequest {
        paths: paths.clone(),
        branch_name: branch.to_owned(),
        base_commit: cloned.base_commit.clone(),
        inherited_merge_sha: Some(merge_base_sha.clone()),
        git_home: git_home.clone(),
    })
    .expect("copy and diff resolved merge");
    assert!(
        copied
            .inherited_workflow_paths
            .contains(".github/workflows/ci.yml"),
        "expected unchanged inherited workflow path, got {:?}",
        copied.inherited_workflow_paths
    );
    validate_checkout_paths_with_inherited(
        &paths.checkout,
        &copied.changed_files,
        &copied.inherited_workflow_paths,
        None,
    )
    .expect("unchanged inherited workflow from verified merge base must be allowed");

    // If the resolver modifies `.github/workflows/ci.yml`, validation MUST still reject it!
    fs::write(
        paths.checkout.join(".github/workflows/ci.yml"),
        "name: Tampered CI\n",
    )
    .unwrap();
    run_git_fixture(&paths.checkout, &["add", ".github/workflows/ci.yml"]);
    run_git_fixture(
        &paths.checkout,
        &[
            "-c",
            "user.name=Factory",
            "-c",
            "user.email=factory@example.com",
            "commit",
            "--no-verify",
            "-m",
            "tamper workflow",
        ],
    );
    let tampered = copy_and_diff_branch_blocking(CopyAndDiffRequest {
        paths: paths.clone(),
        branch_name: branch.to_owned(),
        base_commit: cloned.base_commit,
        inherited_merge_sha: Some(merge_base_sha),
        git_home,
    })
    .expect("copy tampered branch");
    assert!(
        !tampered
            .inherited_workflow_paths
            .contains(".github/workflows/ci.yml"),
        "modified workflow must not be marked inherited"
    );
    assert!(
        validate_checkout_paths_with_inherited(
            &paths.checkout,
            &tampered.changed_files,
            &tampered.inherited_workflow_paths,
            None,
        )
        .is_err(),
        "resolver edit to .github/workflows/ci.yml must still be rejected"
    );
}

#[tokio::test]
async fn cancelled_lease_offer_releases_capacity_and_leaves_no_phantom_held_session() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);
    Settings {
        capacity: Some(1),
        ..Settings::default()
    }
    .save(dir.path())
    .unwrap();

    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let probe_entered = Arc::new(Notify::new());
    let probe_release = Arc::new(Notify::new());
    *backend.probe_gate.lock().unwrap() =
        Some((Arc::clone(&probe_entered), Arc::clone(&probe_release)));

    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));

    // Spawn `handle_lease_offer` and abort it while suspended inside `probe_engine()`.
    let mgr_cancel = Arc::clone(&manager);
    let link_cancel = link.clone();
    let offer_cancel = sample_offer("lease-cancelled", "sess-cancelled", &digest);
    let offer_task = tokio::spawn(async move {
        mgr_cancel
            .handle_lease_offer(offer_cancel, link_cancel)
            .await
    });

    probe_entered.notified().await;
    // Un-admitted reservation must NOT be advertised in `heldSessions`.
    assert!(
        manager.held_sessions().await.is_empty(),
        "un-admitted lease reservation must not appear in hello.heldSessions"
    );

    // Abort the offer mid-probe (simulating stream drop / future cancellation).
    offer_task.abort();
    let _ = offer_task.await;

    // RAII guard must immediately release capacity and leave zero phantom held sessions.
    assert!(manager.held_sessions().await.is_empty());
    assert_eq!(manager.telemetry().await.running_sessions, 0);

    // A subsequent offer on this capacity=1 runner must succeed!
    let res = manager
        .handle_lease_offer(sample_offer("lease-after", "sess-after", &digest), link)
        .await;
    assert_eq!(res, LeaseOfferResult::accept());

    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
    })
    .await;
}

#[tokio::test]
async fn tool_call_result_blob_fetch_error_propagates_forward_error() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);

    let (loadout, mut blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    // Insert a blob whose stored bytes do NOT match its declared SHA-256 key.
    let bad_sha = sha256_hex(b"expected-tool-output");
    blobs.insert(bad_sha.clone(), b"corrupted-tool-output".to_vec());

    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let missing_err = Arc::new(Mutex::new(None::<String>));
    let missing_err_hook = Arc::clone(&missing_err);
    let sha_err = Arc::new(Mutex::new(None::<String>));
    let sha_err_hook = Arc::clone(&sha_err);
    let peer_hook = Arc::clone(&peer);

    backend.set_turn_hook(move |req| {
        let missing_err = Arc::clone(&missing_err_hook);
        let sha_err = Arc::clone(&sha_err_hook);
        let peer = Arc::clone(&peer_hook);
        let bad_sha = bad_sha.clone();
        async move {
            // Case 1: missing blob on Factory -> must return Err(ForwardError), not Ok(content: None).
            *peer.tool_call_override.lock().unwrap() = Some(ToolCallResult {
                call_id: "call-missing".to_owned(),
                outcome: ToolCallOutcome::Ok,
                code: None,
                message: None,
                content: None,
                structured_content: None,
                result_blob: Some(ToolCallResultBlob {
                    sha256: sha256_hex(b"does-not-exist"),
                    size: 16,
                }),
            });
            let res1 = req
                .forwarder
                .call_tool(
                    &req.plan.session_id,
                    "call-missing",
                    "docs__search",
                    json!({}),
                )
                .await;
            *missing_err.lock().unwrap() = res1.err().map(|e| e.0);

            // Case 2: SHA-256 mismatch on fetched resultBlob -> must return Err(ForwardError).
            *peer.tool_call_override.lock().unwrap() = Some(ToolCallResult {
                call_id: "call-bad-sha".to_owned(),
                outcome: ToolCallOutcome::Ok,
                code: None,
                message: None,
                content: None,
                structured_content: None,
                result_blob: Some(ToolCallResultBlob {
                    sha256: bad_sha,
                    size: b"corrupted-tool-output".len() as u64,
                }),
            });
            let res2 = req
                .forwarder
                .call_tool(
                    &req.plan.session_id,
                    "call-bad-sha",
                    "docs__search",
                    json!({}),
                )
                .await;
            *sha_err.lock().unwrap() = res2.err().map(|e| e.0);

            Ok(RunSessionOutcome::default())
        }
    });

    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));
    let res = manager
        .handle_lease_offer(
            sample_offer("lease-blob-err", "sess-blob-err", &digest),
            link,
        )
        .await;
    assert_eq!(res, LeaseOfferResult::accept());

    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
    })
    .await;

    assert!(
        missing_err.lock().unwrap().is_some(),
        "missing resultBlob must propagate ForwardError"
    );
    assert!(
        sha_err
            .lock()
            .unwrap()
            .as_deref()
            .is_some_and(|m| m.contains("SHA-256")),
        "SHA-256 mismatch on resultBlob must propagate ForwardError, got {:?}",
        *sha_err.lock().unwrap()
    );
}

#[tokio::test]
async fn lease_not_current_self_revokes_even_after_epoch_bumped_by_question_answer() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);

    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let peer_hook = Arc::clone(&peer);
    let turn_aborted = Arc::new(AtomicBool::new(false));
    let turn_aborted_hook = Arc::clone(&turn_aborted);

    backend.set_turn_hook(move |mut req| {
        let peer = Arc::clone(&peer_hook);
        let turn_aborted = Arc::clone(&turn_aborted_hook);
        async move {
            // Ask a question so the test can reply with a bumped epoch (epoch: 2).
            let ans = req
                .questions
                .ask(Question {
                    session_id: req.plan.session_id.clone(),
                    question_id: "q-bump".to_owned(),
                    text: "Bump epoch?".to_owned(),
                    choices: vec![],
                    source: QuestionSource::AskOwner,
                })
                .await
                .unwrap();
            assert_eq!(ans, "bumped");

            // Now configure Factory to return `-32010 LEASE_NOT_CURRENT` on `session.events` and
            // emit an event to trigger a flush.
            *peer.events_error.lock().unwrap() = Some(ERR_LEASE_NOT_CURRENT);
            let _ = req.events.send(RawSessionEvent::simple(
                "status",
                json!({"step": "trigger-not-current"}),
            ));

            // Wait for flusher_task to self-revoke this lease despite epoch having been bumped!
            let _ = req.cancel.changed().await;
            turn_aborted.store(true, Ordering::SeqCst);
            Err(BackendError::Aborted("LEASE_NOT_CURRENT".to_owned()))
        }
    });

    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));
    let res = manager
        .handle_lease_offer(sample_offer("lease-bump", "sess-bump", &digest), link)
        .await;
    assert_eq!(res, LeaseOfferResult::accept());

    wait_until(Duration::from_secs(5), || async {
        !peer.questions_asked.lock().unwrap().is_empty()
    })
    .await;

    // Answer with bumped epoch = 2 (initial offer epoch was 1).
    manager
        .handle_question_answer(QuestionAnswerParams {
            lease_id: "lease-bump".to_owned(),
            epoch: 2,
            session_id: "sess-bump".to_owned(),
            question_id: "q-bump".to_owned(),
            answer: "bumped".to_owned(),
        })
        .await;

    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
    })
    .await;

    assert!(
        turn_aborted.load(Ordering::SeqCst),
        "flusher_task must self-revoke even after active.epoch was bumped"
    );
    assert_eq!(backend.pushed_branches.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn outbox_flush_breaks_without_spinning_when_acked_seq_does_not_advance() {
    let dir = tempfile::tempdir().unwrap();
    let (loadout, blobs) = valid_loadout_fixture();
    let peer = MockRpcPeer::new(loadout, blobs);
    // Always return ackedSeq = 0 (< batch[0].seq = 1) to simulate non-advancing ack.
    *peer.events_fixed_acked_seq.lock().unwrap() = Some(0);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let manager = Arc::new(SessionManager::new(dir.path().to_path_buf(), backend));
    let session_root = dir.path().join("sessions/sess-spin");
    fs::create_dir_all(&session_root).unwrap();
    let outbox = SessionOutbox::new(
        session_root.join("outbox.jsonl"),
        "lease-spin".to_owned(),
        "sess-spin".to_owned(),
        1,
        Zeroizing::new("tok".to_owned()),
        manager,
        session_root,
    );
    outbox
        .enqueue(RawSessionEvent::simple("status", json!({"msg": "hello"})))
        .await;

    let lease_gone = tokio::time::timeout(Duration::from_secs(2), outbox.flush(&link))
        .await
        .expect("outbox.flush must not busy-spin when ackedSeq fails to advance");
    assert!(!lease_gone);
    assert_eq!(
        peer.events_rpc_count.load(Ordering::SeqCst),
        1,
        "flush must break immediately after a single non-advancing ackedSeq response"
    );
}

#[test]
fn clone_existing_branch_and_merge_default_branch_hardening() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let git_home = data_dir.join("git-home");

    // 1. Embedded credentials rejected by `clone_existing_branch` & `merge_default_branch_isolated`.
    let dummy_paths = session_paths(&data_dir, "sess-cred-check").unwrap();
    let cred_err = git::clone_existing_branch(
        "https://user:secret@github.com/example/repo.git",
        Protocol::Https,
        "main",
        None,
        &dummy_paths,
    );
    assert!(cred_err.is_err());

    // 2. Token, Base64(token), and Base64("x-access-token:" + token) are all scrubbed.
    let secret = SecretToken::new("gho_SUPERSECRETTOKEN_987654".to_owned(), 3600);
    let bare_b64 = STANDARD.encode(secret.expose().as_bytes());
    let basic_b64 = STANDARD.encode(format!("x-access-token:{}", secret.expose()).as_bytes());
    let raw_msg = format!(
        "failed raw={} bare={} basic={}",
        secret.expose(),
        bare_b64,
        basic_b64
    );
    let scrubbed = git::scrub_secret_text(Some(&secret), &raw_msg);
    assert!(!scrubbed.contains(secret.expose()));
    assert!(!scrubbed.contains(&bare_b64));
    assert!(!scrubbed.contains(&basic_b64));

    // 3. Real local bare repo with conflicting `main` and `feature` branches (loose objects).
    let origin = dir.path().join("origin-conflict.git");
    fs::create_dir_all(&origin).unwrap();
    run_git_fixture(&origin, &["init", "--bare", "-b", "main"]);
    let origin_url = file_url_for(&origin);

    let seed = dir.path().join("seed-conflict");
    fs::create_dir_all(&seed).unwrap();
    run_git_fixture(&seed, &["init", "-b", "main"]);
    fs::write(seed.join("shared.txt"), "line-1\n").unwrap();
    run_git_fixture(&seed, &["add", "-A"]);
    run_git_fixture(&seed, &["commit", "-m", "base"]);
    run_git_fixture(&seed, &["remote", "add", "origin", &origin_url]);
    run_git_fixture(&seed, &["push", "origin", "main"]);

    // Create `feature` branch with one change to `shared.txt`.
    run_git_fixture(&seed, &["checkout", "-b", "feature"]);
    fs::write(seed.join("shared.txt"), "feature-change\n").unwrap();
    run_git_fixture(&seed, &["add", "-A"]);
    run_git_fixture(&seed, &["commit", "-m", "feature edit"]);
    run_git_fixture(&seed, &["push", "origin", "feature"]);

    // Advance `main` with a conflicting change to `shared.txt`.
    run_git_fixture(&seed, &["checkout", "main"]);
    fs::write(seed.join("shared.txt"), "main-change\n").unwrap();
    run_git_fixture(&seed, &["add", "-A"]);
    run_git_fixture(&seed, &["commit", "-m", "main edit"]);
    run_git_fixture(&seed, &["push", "origin", "main"]);

    // Clone existing `feature` branch via `git::clone_existing_branch`: verifies push.git has head.
    let paths = session_paths(&data_dir, "sess-existing").unwrap();
    let cloned =
        git::clone_existing_branch(&origin_url, Protocol::File, "feature", None, &paths).unwrap();
    let push_repo = gix::open::Options::isolated()
        .open(&paths.push_repo)
        .unwrap();
    let head_oid = gix::ObjectId::from_hex(cloned.base_commit.as_bytes()).unwrap();
    assert!(
        push_repo.has_object(head_oid),
        "push.git must contain cloned head commit"
    );

    let base_sha = run_git_fixture(&seed, &["rev-parse", "main"]);
    let integrated = run_git_fixture(&seed, &["rev-parse", "main^"]);
    for invalid_base in ["main", &cloned.base_commit, &integrated] {
        assert!(
            merge_default_branch_isolated(
                &paths.checkout,
                &origin_url,
                Protocol::File,
                "main",
                invalid_base,
                None,
                &git_home,
            )
            .is_err()
        );
    }

    // Merge conflicting `main` before container starts -> succeeds because real unmerged entries exist.
    merge_default_branch_isolated(
        &paths.checkout,
        &origin_url,
        Protocol::File,
        "main",
        &base_sha,
        None,
        &git_home,
    )
    .expect("real merge conflict should be tolerated for resolve_conflicts");
    let unmerged = run_git_fixture(&paths.checkout, &["ls-files", "-u"]);
    assert!(
        unmerged.contains("shared.txt"),
        "expected unmerged conflict entry for shared.txt"
    );

    // Non-conflict error (missing default branch / bad URL) must fail closed.
    let bad_branch = merge_default_branch_isolated(
        &paths.checkout,
        &origin_url,
        Protocol::File,
        "does-not-exist",
        &base_sha,
        None,
        &git_home,
    );
    assert!(bad_branch.is_err());

    let bad_proto = merge_default_branch_isolated(
        &paths.checkout,
        "https://user:pass@github.com/example/repo.git",
        Protocol::Https,
        "main",
        &base_sha,
        None,
        &git_home,
    );
    assert!(bad_proto.is_err());
}

#[tokio::test]
async fn post_turn_push_and_terminal_state_wait_for_transient_link_reconnect() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);

    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let peer_task_1 = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let turn_finishing = Arc::new(Notify::new());
    let turn_finishing_hook = Arc::clone(&turn_finishing);
    let allow_finish = Arc::new(Notify::new());
    let allow_finish_hook = Arc::clone(&allow_finish);

    backend.set_turn_hook(move |_req| {
        let turn_finishing = Arc::clone(&turn_finishing_hook);
        let allow_finish = Arc::clone(&allow_finish_hook);
        async move {
            turn_finishing.notify_waiters();
            allow_finish.notified().await;
            Ok(RunSessionOutcome {
                ai_credits: Some(1.5),
                premium_requests: Some(2),
            })
        }
    });

    let manager = Arc::new(
        SessionManager::new(dir.path().to_path_buf(), backend.clone())
            .with_reconnect_wait_timeout(Duration::from_secs(5)),
    );
    let res = manager
        .handle_lease_offer(
            sample_offer("lease-reconn-post", "sess-reconn-post", &digest),
            link.clone(),
        )
        .await;
    assert_eq!(res, LeaseOfferResult::accept());

    // Wait for turn to be running, then DROP the link right before the turn finishes!
    turn_finishing.notified().await;
    link.detach();
    peer_task_1.abort();
    allow_finish.notify_waiters();

    // Keep the link down for 120ms while post-turn push waits on `wait_connected()`.
    sleep(Duration::from_millis(120)).await;
    assert_eq!(
        backend.pushed_branches.load(Ordering::SeqCst),
        0,
        "push must wait while link is disconnected"
    );

    // Reconnect link: post-turn `token.get(push)`, `git::push`, `git.pushed`, `usage.report`,
    // and terminal `session.state: ended` must all complete!
    let _peer_task_2 = peer.attach(&link);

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

    assert_eq!(backend.pushed_branches.load(Ordering::SeqCst), 1);
    assert_eq!(peer.git_pushes.lock().unwrap().len(), 1);
    assert_eq!(peer.usage_reports.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn apply_readopted_sessions_bumps_epoch_persists_lease_json_and_prevents_epoch_stale() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);

    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let peer_task_1 = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let entered_turn = Arc::new(Notify::new());
    let entered_turn_hook = Arc::clone(&entered_turn);
    let proceed_after_reconnect = Arc::new(Notify::new());
    let proceed_hook = Arc::clone(&proceed_after_reconnect);
    let tool_outcome = Arc::new(Mutex::new(None::<ToolCallOutcome>));
    let tool_outcome_hook = Arc::clone(&tool_outcome);

    backend.set_turn_hook(move |req| {
        let entered_turn = Arc::clone(&entered_turn_hook);
        let proceed = Arc::clone(&proceed_hook);
        let tool_outcome = Arc::clone(&tool_outcome_hook);
        async move {
            entered_turn.notify_waiters();
            proceed.notified().await;

            // Emit an event (flushed by flusher_task) and execute tool.call after reconnect.
            let _ = req.events.send(RawSessionEvent::simple(
                "status",
                json!({ "step": "post-readopt" }),
            ));
            let res = req
                .forwarder
                .call_tool(
                    &req.plan.session_id,
                    "call-readopt",
                    "get_run_context",
                    json!({}),
                )
                .await
                .expect("post-reconnect tool.call must succeed with bumped epoch 2");
            *tool_outcome.lock().unwrap() = Some(res.outcome);
            Ok(RunSessionOutcome::default())
        }
    });

    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));
    let res = manager
        .handle_lease_offer(
            sample_offer("lease-readopt", "sess-readopt", &digest),
            link.clone(),
        )
        .await;
    assert_eq!(res, LeaseOfferResult::accept());
    entered_turn.notified().await;

    // Simulate disconnect, then Factory welcome with bumped epoch = 2.
    link.detach();
    peer_task_1.abort();

    // Lower/equal epochs and unknown lease IDs are ignored; higher epoch updates in-memory & disk.
    manager.apply_readopted_sessions(&[
        ReadoptedSession {
            lease_id: "lease-unknown".to_owned(),
            epoch: 9,
        },
        ReadoptedSession {
            lease_id: "lease-readopt".to_owned(),
            epoch: 1,
        },
        ReadoptedSession {
            lease_id: "lease-readopt".to_owned(),
            epoch: 2,
        },
    ]);

    let held = manager.held_sessions().await;
    assert_eq!(held.len(), 1);
    assert_eq!(held[0].epoch, 2);

    let lease_json: Value = serde_json::from_slice(
        &fs::read(dir.path().join("sessions/sess-readopt/lease.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(lease_json["epoch"], 2);

    // Enforce epoch == 2 strictly on the reconnected peer BEFORE attaching link.
    *peer.required_epoch.lock().unwrap() = Some(2);
    let _peer_task_2 = peer.attach(&link);
    proceed_after_reconnect.notify_waiters();

    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
    })
    .await;

    assert_eq!(*tool_outcome.lock().unwrap(), Some(ToolCallOutcome::Ok));
    assert!(
        peer.tool_calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.call_id == "call-readopt" && c.epoch == 2),
        "tool.call must carry bumped epoch 2"
    );
    assert!(
        peer.received_events.lock().unwrap().iter().any(|e| e
            .payload
            .get("step")
            .and_then(|v| v.as_str())
            == Some("post-readopt")),
        "post-reconnect session.events must flush without EPOCH_STALE"
    );
    assert_eq!(backend.pushed_branches.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn tool_call_result_blob_unwraps_ok_and_tool_error_and_uses_bumped_epoch_on_blob_get() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);

    let (loadout, mut blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();

    let ok_payload = serde_json::to_vec(&json!({
        "content": [{"type": "text", "text": "oversized ok output"}],
        "structuredContent": {"count": 7}
    }))
    .unwrap();
    let ok_sha = sha256_hex(&ok_payload);
    blobs.insert(ok_sha.clone(), ok_payload.clone());

    let err_payload = serde_json::to_vec(&json!({
        "content": [{"type": "text", "text": "oversized tool error detail"}]
    }))
    .unwrap();
    let err_sha = sha256_hex(&err_payload);
    blobs.insert(err_sha.clone(), err_payload.clone());

    let non_object_payload = b"[1,2,3]".to_vec();
    let non_object_sha = sha256_hex(&non_object_payload);
    blobs.insert(non_object_sha.clone(), non_object_payload.clone());

    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));

    let ok_res_slot = Arc::new(Mutex::new(None::<ToolCallResult>));
    let err_res_slot = Arc::new(Mutex::new(None::<ToolCallResult>));
    let non_obj_err_slot = Arc::new(Mutex::new(None::<String>));

    let ok_res_hook = Arc::clone(&ok_res_slot);
    let err_res_hook = Arc::clone(&err_res_slot);
    let non_obj_err_hook = Arc::clone(&non_obj_err_slot);
    let peer_hook = Arc::clone(&peer);
    let manager_hook = Arc::clone(&manager);
    let expected_ok_sha = ok_sha.clone();

    backend.set_turn_hook(move |req| {
        let ok_res_slot = Arc::clone(&ok_res_hook);
        let err_res_slot = Arc::clone(&err_res_hook);
        let non_obj_err_slot = Arc::clone(&non_obj_err_hook);
        let peer = Arc::clone(&peer_hook);
        let manager = Arc::clone(&manager_hook);
        let ok_sha = ok_sha.clone();
        let err_sha = err_sha.clone();
        let non_object_sha = non_object_sha.clone();
        let ok_len = ok_payload.len() as u64;
        let err_len = err_payload.len() as u64;
        let non_obj_len = non_object_payload.len() as u64;
        async move {
            // Case 1: Ok resultBlob unwraps {content, structuredContent} cleanly, normalizes Null input -> {},
            // and re-reads current_epoch before blob.get when readoption bumps epoch during tool.call.
            *peer.tool_call_override.lock().unwrap() = Some(ToolCallResult {
                call_id: "call-ok-blob".to_owned(),
                outcome: ToolCallOutcome::Ok,
                code: None,
                message: None,
                content: None,
                structured_content: None,
                result_blob: Some(ToolCallResultBlob {
                    sha256: ok_sha,
                    size: ok_len,
                }),
            });
            let mgr_bump = Arc::clone(&manager);
            *peer.on_tool_call.lock().unwrap() = Some(Arc::new(move |params| {
                if params.call_id == "call-ok-blob" {
                    mgr_bump.apply_readopted_sessions(&[ReadoptedSession {
                        lease_id: params.lease_id.clone(),
                        epoch: 2,
                    }]);
                }
            }));
            let res_ok = req
                .forwarder
                .call_tool(
                    &req.plan.session_id,
                    "call-ok-blob",
                    "docs__search",
                    Value::Null,
                )
                .await
                .expect("ok resultBlob must unwrap cleanly");
            *ok_res_slot.lock().unwrap() = Some(res_ok);

            // Case 2: ToolError resultBlob unwraps content & clears result_blob.
            *peer.on_tool_call.lock().unwrap() = None;
            *peer.tool_call_override.lock().unwrap() = Some(ToolCallResult {
                call_id: "call-err-blob".to_owned(),
                outcome: ToolCallOutcome::ToolError,
                code: None,
                message: None,
                content: None,
                structured_content: None,
                result_blob: Some(ToolCallResultBlob {
                    sha256: err_sha,
                    size: err_len,
                }),
            });
            let res_err = req
                .forwarder
                .call_tool(
                    &req.plan.session_id,
                    "call-err-blob",
                    "docs__search",
                    json!({}),
                )
                .await
                .expect("tool_error resultBlob must unwrap cleanly");
            *err_res_slot.lock().unwrap() = Some(res_err);

            // Case 3: Non-object JSON blob must fail with ForwardError.
            *peer.tool_call_override.lock().unwrap() = Some(ToolCallResult {
                call_id: "call-non-obj".to_owned(),
                outcome: ToolCallOutcome::Ok,
                code: None,
                message: None,
                content: None,
                structured_content: None,
                result_blob: Some(ToolCallResultBlob {
                    sha256: non_object_sha,
                    size: non_obj_len,
                }),
            });
            let res_non_obj = req
                .forwarder
                .call_tool(
                    &req.plan.session_id,
                    "call-non-obj",
                    "docs__search",
                    json!({}),
                )
                .await;
            *non_obj_err_slot.lock().unwrap() = res_non_obj.err().map(|e| e.0);

            Ok(RunSessionOutcome::default())
        }
    });

    let res = manager
        .handle_lease_offer(
            sample_offer("lease-blob-unwrap", "sess-blob-unwrap", &digest),
            link,
        )
        .await;
    assert_eq!(res, LeaseOfferResult::accept());

    wait_until(Duration::from_secs(5), || async {
        manager.telemetry().await.running_sessions == 0
    })
    .await;

    let ok_res = ok_res_slot.lock().unwrap().clone().expect("ok result");
    assert_eq!(ok_res.outcome, ToolCallOutcome::Ok);
    assert_eq!(
        ok_res.content,
        Some(json!([{"type": "text", "text": "oversized ok output"}]))
    );
    assert_eq!(ok_res.structured_content, Some(json!({"count": 7})));
    assert!(ok_res.result_blob.is_none());

    let err_res = err_res_slot.lock().unwrap().clone().expect("err result");
    assert_eq!(err_res.outcome, ToolCallOutcome::ToolError);
    assert_eq!(
        err_res.content,
        Some(json!([{"type": "text", "text": "oversized tool error detail"}]))
    );
    assert!(err_res.structured_content.is_none());
    assert!(err_res.result_blob.is_none());

    assert!(
        non_obj_err_slot
            .lock()
            .unwrap()
            .as_deref()
            .is_some_and(|m| m.contains("JSON object")),
        "non-object resultBlob must return ForwardError, got {:?}",
        *non_obj_err_slot.lock().unwrap()
    );

    // Confirm Value::Null was normalized to {} on tool.call, and blob.get used bumped epoch 2!
    let tool_calls = peer.tool_calls.lock().unwrap();
    let ok_call = tool_calls
        .iter()
        .find(|c| c.call_id == "call-ok-blob")
        .expect("ok call recorded");
    assert_eq!(ok_call.epoch, 1);
    assert_eq!(ok_call.arguments, json!({}));

    let blob_reqs = peer.blob_get_requests.lock().unwrap();
    let ok_blob_req = blob_reqs
        .iter()
        .find(|r| r.sha256 == expected_ok_sha)
        .expect("blob.get recorded for ok resultBlob");
    assert_eq!(
        ok_blob_req.epoch, 2,
        "blob.get must re-read current_epoch and use bumped epoch 2"
    );
}

#[tokio::test]
async fn container_stop_failure_fails_closed_before_copy_and_retries_cleanup_on_teardown() {
    let dir = tempfile::tempdir().unwrap();
    seed_paired(dir.path(), PairingState::Paired);

    let (loadout, blobs) = valid_loadout_fixture();
    let digest = loadout.digest.clone();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    backend.stop_fail_once.store(true, Ordering::SeqCst);

    let manager = Arc::new(SessionManager::new(
        dir.path().to_path_buf(),
        backend.clone(),
    ));
    let res = manager
        .handle_lease_offer(
            sample_offer("lease-stop-fail", "sess-stop-fail", &digest),
            link,
        )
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

    assert_eq!(
        backend.copy_and_diff_calls.load(Ordering::SeqCst),
        0,
        "copy_and_diff_branch must never run when container stop fails"
    );
    assert_eq!(backend.pushed_branches.load(Ordering::SeqCst), 0);
    assert!(peer.git_pushes.lock().unwrap().is_empty());
    assert_eq!(
        backend.stopped_containers.lock().unwrap().len(),
        2,
        "teardown must retry stop_and_remove_container after pre-copy stop failure"
    );
    assert!(
        backend.labeled.lock().unwrap().is_empty(),
        "retry cleanup must remove container on teardown"
    );
    assert!(
        peer.state_updates.lock().unwrap().iter().any(|s| {
            s.state == "failed"
                && s.error_code.as_deref() == Some("CONTAINER_STOP_FAILED")
                && s.error_category.as_deref() == Some("process_exit")
        }),
        "terminal state must report CONTAINER_STOP_FAILED with canonical category 'process_exit'"
    );
}

#[test]
fn map_backend_error_emits_only_canonical_factory_error_categories() {
    const CANONICAL_CATEGORIES: &[&str] = &[
        "startup",
        "auth",
        "timeout",
        "stalled",
        "process_exit",
        "tool_error",
        "permission_denied",
        "validation",
        "interrupted",
        "unknown",
    ];
    let cases = [
        (
            BackendError::EngineUnavailable("down".to_owned()),
            "startup",
        ),
        (
            BackendError::WorkspaceDiverged("diverged".to_owned()),
            "validation",
        ),
        (
            BackendError::ForbiddenPathModified(".git/config".to_owned()),
            "permission_denied",
        ),
        (BackendError::Git("exit 128".to_owned()), "process_exit"),
        (BackendError::Runtime("crash".to_owned()), "process_exit"),
        (BackendError::Aborted("revoked".to_owned()), "interrupted"),
        (BackendError::TimedOut { secs: 60 }, "timeout"),
    ];
    for (err, expected_cat) in cases {
        let failure = super::map_backend_error(err);
        assert_eq!(failure.category, expected_cat);
        assert!(
            CANONICAL_CATEGORIES.contains(&failure.category),
            "non-canonical category: {}",
            failure.category
        );
    }
}

#[tokio::test]
async fn map_sdk_event_forwards_full_sdk_metadata_and_drops_streaming_deltas() {
    use copilot_sdk::SessionEvent;

    assert_eq!(
        super::parse_role("merger"),
        Some(crate::policy::Role::Merger)
    );

    let make_event = |id: &str, parent_id: Option<&str>, event_type: &str, data: Value| {
        let mut raw = json!({
            "id": id,
            "timestamp": "2026-12-14T20:00:00Z",
            "parentId": parent_id,
            "type": event_type,
            "data": data,
        });
        if parent_id.is_none() {
            raw.as_object_mut().unwrap().remove("parentId");
        }
        serde_json::from_value::<SessionEvent>(raw).expect("valid SessionEvent")
    };

    // Per-token streaming deltas are dropped before outbox ingestion.
    for delta in [
        "assistant.message_delta",
        "assistant.reasoning_delta",
        "assistant.tool_call_delta",
        "assistant.streaming_delta",
    ] {
        let ev = make_event("ev-delta", None, delta, json!({"deltaContent": "hi"}));
        assert!(
            super::map_sdk_event(&ev).is_none(),
            "{delta} must be dropped"
        );
    }

    // All non-delta SDK events preserve raw sdk_type, event_id, parent_event_id, and backward-compatible kind.
    for (sdk_type, expected_kind) in [
        ("assistant.message", "assistant_message"),
        ("tool.execution_start", "tool_start"),
        ("tool.execution_complete", "tool_result"),
        ("permission.requested", "permission"),
        ("assistant.usage", "usage"),
        ("session.error", "error"),
        ("subagent.started", "status"),
        ("skill.invoked", "status"),
        ("assistant.reasoning", "status"),
    ] {
        let ev = make_event(
            "ev-42",
            Some("ev-41"),
            sdk_type,
            json!({"detail": "ghu_SECRET_TOKEN_123"}),
        );
        let mapped = super::map_sdk_event(&ev).expect("non-delta event forwarded");
        assert_eq!(mapped.kind, expected_kind, "{sdk_type}");
        assert_eq!(mapped.sdk_type.as_deref(), Some(sdk_type));
        assert_eq!(mapped.event_id.as_deref(), Some("ev-42"));
        assert_eq!(mapped.parent_event_id.as_deref(), Some("ev-41"));
    }

    // Verify SessionOutbox preserves sdkType/eventId/parentEventId while redacting payload secrets.
    let dir = tempfile::tempdir().unwrap();
    let (loadout, blobs) = valid_loadout_fixture();
    let peer = MockRpcPeer::new(loadout, blobs);
    let link = LinkHandle::disconnected();
    let _peer_task = peer.attach(&link);

    let backend = FakeBackend::new(true);
    let manager = Arc::new(SessionManager::new(dir.path().to_path_buf(), backend));
    let session_root = dir.path().join("sessions/sess-sdk-ev");
    fs::create_dir_all(&session_root).unwrap();
    let outbox = SessionOutbox::new(
        session_root.join("outbox.jsonl"),
        "lease-sdk-ev".to_owned(),
        "sess-sdk-ev".to_owned(),
        1,
        Zeroizing::new("tok".to_owned()),
        manager,
        session_root,
    );

    let ev = make_event(
        "ev-sub-1",
        Some("ev-root-0"),
        "subagent.started",
        json!({"agentName": "explore", "note": "leaked ghu_TOPSECRET999"}),
    );
    outbox
        .enqueue(super::map_sdk_event(&ev).expect("mapped"))
        .await;
    assert!(!outbox.flush(&link).await);

    let received = peer.received_events.lock().unwrap();
    assert_eq!(received.len(), 1);
    assert_eq!(received[0].kind, "status");
    assert_eq!(received[0].sdk_type.as_deref(), Some("subagent.started"));
    assert_eq!(received[0].event_id.as_deref(), Some("ev-sub-1"));
    assert_eq!(received[0].parent_event_id.as_deref(), Some("ev-root-0"));
    let payload_str = received[0].payload.to_string();
    assert!(!payload_str.contains("ghu_TOPSECRET999"));
    assert!(payload_str.contains("explore"));
}
