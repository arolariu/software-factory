//! Runner-side session orchestrator (`SessionManager`) and pluggable [`SessionBackend`].
//!
//! Coordinates admitted BYOC leases from `lease.offer` through loadout materialization, host git
//! clone/checkout, hardened container startup, Rust `copilot-sdk` turn execution, redacted
//! durable console outbox flushing (`<session>/outbox.jsonl`), post-turn path validation and push,
//! and cleanup on completion, revoke, unpair, or daemon boot recovery.

use std::{
    collections::{BTreeSet, HashMap, HashSet, VecDeque},
    env,
    ffi::OsStr,
    fs, io,
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, Mutex as StdMutex, RwLock as StdRwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use copilot_sdk::SessionEvent;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::{
    sync::{Mutex, Notify, mpsc, oneshot, watch},
    task::JoinHandle,
    time::timeout,
};
use zeroize::Zeroizing;

use crate::{
    atomic,
    capacity::{self, GIB},
    engine::{ContainerSpec, Engine, EngineKind, Labeled, Started, host_user},
    factory_tools::{ForwardError, Question, QuestionError, QuestionSink, ToolForwarder},
    gate::ToolGate,
    git::{self, Protocol, PushLimits},
    link_client::{LinkCallError, LinkHandle},
    pairing::{PairingRecord, PairingState},
    paths::{SessionPaths, session_paths},
    policy::{Role, WriteScope},
    protocol::{
        BlobGetParams, BlobGetResult, CommitAuthor, GitChangedFile, GitPushedParams,
        HeldSessionSummary, LeaseOfferParams, LeaseOfferResult, LeaseRevokeParams,
        LoadoutFileEntry, LoadoutGetParams, LoadoutGetResult, MAX_BLOB_CHUNK_BYTES,
        MAX_FRAME_BYTES, METHOD_BLOB_GET, METHOD_GIT_PUSHED, METHOD_LOADOUT_GET,
        METHOD_QUESTION_ASK, METHOD_SESSION_EVENTS, METHOD_SESSION_STATE, METHOD_TOKEN_GET,
        METHOD_TOOL_CALL, METHOD_USAGE_REPORT, OkResult, QuestionAnswerParams, QuestionAskParams,
        ReadoptedSession, SessionEventItem, SessionEventsParams, SessionEventsResult,
        SessionStateParams, TokenGetParams, TokenGetResult, TokenKind, TokenPurpose,
        ToolCallOutcome, ToolCallParams, ToolCallResult, UsageReportParams, UsageSource,
    },
    session::{
        LoadoutSpec, SessionPlan, SessionSpec, ShimToolSpec,
        adapter::{self, Handlers, READY_WITHIN, RuntimeAddress},
        plan_session,
    },
    settings::Settings,
    token::{SecretToken, TokenError, TokenReason, TokenSource, connection_token},
};

/// Maximum serialized JSON payload size for any single `session.events` item (4 KiB).
pub const MAX_EVENT_PAYLOAD_BYTES: usize = 4096;
/// Default timeout while waiting for an owner's `question.answer` (10 minutes).
pub const DEFAULT_QUESTION_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Default deadline to wait for link reconnection before giving up on post-turn push and terminal
/// session state reporting.
pub const DEFAULT_RECONNECT_WAIT_TIMEOUT: Duration = Duration::from_secs(60);
/// Maximum number of unacknowledged events retained per session outbox.
const MAX_OUTBOX_EVENTS: usize = 500;
/// Maximum events sent in a single `session.events` batch.
const MAX_EVENTS_PER_BATCH: usize = 50;
/// Maximum total bytes of a single fetched blob (32 MiB guard).
const MAX_BLOB_TOTAL_BYTES: u64 = 32 * 1024 * 1024;
/// How long container disconnect/stop waits during teardown.
const DISCONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long `abort_all_and_cleanup` waits for active session tasks to finish teardown.
const CLEANUP_JOIN_TIMEOUT: Duration = Duration::from_secs(15);
/// How long `probe_engine` is bounded when reporting telemetry.
const TELEMETRY_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// Empty git config filename used for isolated host git commands.
const EMPTY_GIT_CONFIG: &str = "empty.gitconfig";
/// Empty hooks directory name used for isolated host git commands.
const NO_GIT_HOOKS: &str = "no-hooks";
/// Truncation suffix appended to oversized event strings.
const TRUNCATED_SUFFIX: &str = "… (truncated)";

#[cfg(windows)]
const GIT_INHERITED_ENV: [&str; 3] = ["PATH", "SYSTEMROOT", "WINDIR"];
#[cfg(not(windows))]
const GIT_INHERITED_ENV: [&str; 1] = ["PATH"];

/// Live runner session and engine telemetry carried in `hello`, `heartbeat`, and `LinkSnapshot`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RunnerTelemetry {
    pub running_sessions: u32,
    pub parked_sessions: u32,
    pub engine_available: bool,
}

/// Errors produced by [`SessionBackend`] operations.
#[derive(Debug, Error)]
pub enum BackendError {
    #[error("container engine unavailable: {0}")]
    EngineUnavailable(String),
    #[error("workspace diverged: {0}")]
    WorkspaceDiverged(String),
    #[error("forbidden path modified: {0}")]
    ForbiddenPathModified(String),
    #[error("git error: {0}")]
    Git(String),
    #[error("session runtime error: {0}")]
    Runtime(String),
    #[error("session aborted: {0}")]
    Aborted(String),
    #[error("session timed out after {secs} seconds")]
    TimedOut { secs: u64 },
}

/// Parameters for [`SessionBackend::prepare_workspace`].
#[derive(Debug, Clone)]
pub struct PrepareWorkspaceRequest {
    pub repo_url: String,
    pub default_branch: String,
    pub branch_name: String,
    pub base_sha: String,
    pub expected_head_sha: Option<String>,
    pub head_must_exist: bool,
    pub pass_kind: String,
    pub token: Option<SecretToken>,
    pub paths: SessionPaths,
    pub git_home: PathBuf,
}

/// Result of [`SessionBackend::prepare_workspace`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PreparedWorkspace {
    pub base_commit: String,
    pub head_sha: String,
    /// Verified default-branch commit SHA merged during `resolve_conflicts` workspace preparation
    /// before any container started. Used inside trusted `<session>/push.git` to distinguish
    /// unchanged inherited `.github/workflows/**` files from resolver edits.
    pub merge_base_head: Option<String>,
}

/// Normalized unredacted console event emitted by a running session backend.
#[derive(Debug, Clone)]
pub struct RawSessionEvent {
    pub kind: String,
    pub payload: Value,
    pub sdk_type: Option<String>,
    pub event_id: Option<String>,
    pub parent_event_id: Option<String>,
}

impl RawSessionEvent {
    /// Constructs a runner-synthesized event without raw Copilot SDK metadata.
    pub fn simple(kind: impl Into<String>, payload: Value) -> Self {
        Self {
            kind: kind.into(),
            payload,
            sdk_type: None,
            event_id: None,
            parent_event_id: None,
        }
    }
}

/// Inputs passed to [`SessionBackend::run_session`].
pub struct RunSessionRequest {
    pub container: Started,
    pub connection_token: Zeroizing<String>,
    pub plan: SessionPlan,
    pub role: Role,
    pub write_scope: WriteScope,
    pub prompt: String,
    pub timeout_secs: u64,
    pub forwarder: Arc<dyn ToolForwarder>,
    pub questions: Arc<dyn QuestionSink>,
    pub tokens: Arc<dyn TokenSource>,
    pub events: mpsc::UnboundedSender<RawSessionEvent>,
    pub token_refresh_rx: mpsc::Receiver<SecretToken>,
    pub cancel: watch::Receiver<bool>,
}

/// Usage summary returned by [`SessionBackend::run_session`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunSessionOutcome {
    pub ai_credits: Option<f64>,
    pub premium_requests: Option<u64>,
}

/// Parameters for [`SessionBackend::commit_uncommitted_in_container`].
#[derive(Debug, Clone)]
pub struct CommitInContainerRequest {
    pub container_id: String,
    pub branch_name: String,
    pub author: CommitAuthor,
    pub commit_message: String,
}

/// Parameters for [`SessionBackend::copy_and_diff_branch`].
#[derive(Debug, Clone)]
pub struct CopyAndDiffRequest {
    pub paths: SessionPaths,
    pub branch_name: String,
    pub base_commit: String,
    /// Optional verified merge-base commit SHA fetched before container start for
    /// `resolve_conflicts` passes.
    pub inherited_merge_sha: Option<String>,
    pub git_home: PathBuf,
}

/// Result of copying `refs/heads/<branch_name>` into `<session>/push.git` and computing the exact
/// tree diff against `base_commit` inside the trusted `push.git`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CopiedBranchDiff {
    pub head_sha: String,
    pub changed_files: Vec<GitChangedFile>,
    /// Normalized lowercase `.github/workflows/**` paths verified inside `push.git` as unchanged
    /// relative to the verified merge base commit (inherited verbatim from the default branch).
    pub inherited_workflow_paths: BTreeSet<String>,
}

/// Parameters for [`SessionBackend::push_branch`].
#[derive(Debug, Clone)]
pub struct PushBranchRequest {
    pub paths: SessionPaths,
    pub repo_url: String,
    pub head_sha: String,
    pub branch_name: String,
    pub token: Option<SecretToken>,
    pub git_home: PathBuf,
}

/// Abstraction over external container engine, host git, and Copilot SDK session runtime so
/// [`SessionManager`] orchestration can be tested deterministically without Docker.
#[async_trait]
pub trait SessionBackend: Send + Sync {
    async fn probe_engine(&self) -> bool;
    async fn list_labeled(&self, runner_ids: &[String]) -> Result<Vec<Labeled>, BackendError>;
    async fn stop_and_remove_container(&self, container_id: &str) -> Result<(), BackendError>;
    async fn ensure_image(
        &self,
        on_progress: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<String, BackendError>;
    async fn prepare_workspace(
        &self,
        req: PrepareWorkspaceRequest,
    ) -> Result<PreparedWorkspace, BackendError>;
    async fn start_container(&self, spec: ContainerSpec) -> Result<Started, BackendError>;
    async fn run_session(&self, req: RunSessionRequest) -> Result<RunSessionOutcome, BackendError>;
    /// Stages and commits any uncommitted changes inside the running session container onto
    /// `refs/heads/<branch_name>` so host `git` never reads `<session>/checkout/.git/config`.
    async fn commit_uncommitted_in_container(
        &self,
        req: CommitInContainerRequest,
    ) -> Result<(), BackendError>;
    /// Copies `refs/heads/<branch_name>` from `<session>/checkout` into `<session>/push.git` via
    /// reduced-trust `gix`, then diffs `base_commit..head` strictly inside `<session>/push.git`.
    async fn copy_and_diff_branch(
        &self,
        req: CopyAndDiffRequest,
    ) -> Result<CopiedBranchDiff, BackendError>;
    async fn push_branch(&self, req: PushBranchRequest) -> Result<(), BackendError>;
}

/// Production [`SessionBackend`] backed by [`Engine`], [`crate::image`], [`crate::git`], and
/// [`crate::session::adapter`].
pub struct ContainerSessionBackend {
    data_dir: PathBuf,
}

impl ContainerSessionBackend {
    pub fn new(data_dir: PathBuf) -> Self {
        Self { data_dir }
    }

    async fn connect_engine(&self) -> Result<Engine, BackendError> {
        let settings = Settings::load(&self.data_dir).unwrap_or_default();
        let home = user_home_dir(&self.data_dir);
        Engine::connect(&settings, &home)
            .await
            .map_err(|err| BackendError::EngineUnavailable(err.to_string()))
    }
}

#[async_trait]
impl SessionBackend for ContainerSessionBackend {
    async fn probe_engine(&self) -> bool {
        matches!(
            timeout(TELEMETRY_PROBE_TIMEOUT, self.connect_engine()).await,
            Ok(Ok(_))
        )
    }

    async fn list_labeled(&self, runner_ids: &[String]) -> Result<Vec<Labeled>, BackendError> {
        if runner_ids.is_empty() {
            return Ok(Vec::new());
        }
        let engine = self.connect_engine().await?;
        let mut seen = HashSet::new();
        let mut results = Vec::new();
        for runner_id in runner_ids {
            if runner_id.is_empty() {
                continue;
            }
            if let Ok(list) = engine.list(runner_id).await {
                for item in list {
                    if seen.insert(item.id.clone()) {
                        results.push(item);
                    }
                }
            }
        }
        Ok(results)
    }

    async fn stop_and_remove_container(&self, container_id: &str) -> Result<(), BackendError> {
        let engine = self.connect_engine().await?;
        engine
            .stop_and_remove(container_id)
            .await
            .map_err(|err| BackendError::Runtime(err.to_string()))
    }

    async fn ensure_image(
        &self,
        on_progress: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<String, BackendError> {
        let engine = self.connect_engine().await?;
        engine
            .ensure_network()
            .await
            .map_err(|err| BackendError::Runtime(err.to_string()))?;
        engine
            .ensure_image(&|step| on_progress(step.to_owned()))
            .await
            .map_err(|err| BackendError::Runtime(err.to_string()))
    }

    async fn prepare_workspace(
        &self,
        req: PrepareWorkspaceRequest,
    ) -> Result<PreparedWorkspace, BackendError> {
        tokio::task::spawn_blocking(move || prepare_workspace_blocking(req))
            .await
            .map_err(|_| BackendError::Git("workspace preparation task panicked".to_owned()))?
    }

    async fn start_container(&self, mut spec: ContainerSpec) -> Result<Started, BackendError> {
        let engine = self.connect_engine().await?;
        engine
            .ensure_network()
            .await
            .map_err(|err| BackendError::Runtime(err.to_string()))?;
        if spec.user.is_some() && engine.kind() == EngineKind::Podman && engine.is_rootless() {
            spec.keep_id = true;
        }
        engine
            .start(&spec)
            .await
            .map_err(|err| BackendError::Runtime(err.to_string()))
    }

    async fn run_session(&self, req: RunSessionRequest) -> Result<RunSessionOutcome, BackendError> {
        // `copilot-sdk` borrows `&Client`/`&Session` across `.await` in ways that hit rustc's
        // higher-ranked `Send` inference limitation under `#[async_trait]`; running the session
        // future via `spawn_blocking` + `Handle::block_on` avoids blocking Tokio worker threads
        // while keeping `SessionBackend` cleanly `Send + Sync`.
        let handle = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || handle.block_on(run_container_session(req)))
            .await
            .map_err(|_| BackendError::Runtime("session runtime task panicked".to_owned()))?
    }

    async fn commit_uncommitted_in_container(
        &self,
        req: CommitInContainerRequest,
    ) -> Result<(), BackendError> {
        let expected_ref = format!("refs/heads/{}", req.branch_name);
        gix::refs::FullName::try_from(expected_ref.as_str()).map_err(|_| {
            BackendError::Git(format!("{:?} is not a valid branch name", req.branch_name))
        })?;

        let engine = self.connect_engine().await?;
        let status = engine
            .exec(
                &req.container_id,
                &[
                    "git",
                    "-C",
                    "/workspace",
                    "-c",
                    "safe.directory=/workspace",
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "core.fsmonitor=false",
                    "status",
                    "--porcelain=v1",
                ],
            )
            .await
            .map_err(|err| BackendError::Git(format!("container git status failed: {err}")))?;
        if status.exit_code != 0 {
            return Err(BackendError::Git(format!(
                "container git status exited with {}: {}",
                status.exit_code,
                status.stderr.trim()
            )));
        }
        if status.stdout.trim().is_empty() {
            return Ok(());
        }

        // Ensure uncommitted changes always land on `refs/heads/<branch_name>`, never on a
        // detached or foreign `HEAD`.
        let sym = engine
            .exec(
                &req.container_id,
                &[
                    "git",
                    "-C",
                    "/workspace",
                    "-c",
                    "safe.directory=/workspace",
                    "symbolic-ref",
                    "-q",
                    "HEAD",
                ],
            )
            .await
            .map_err(|err| {
                BackendError::Git(format!("container git symbolic-ref failed: {err}"))
            })?;
        if sym.exit_code != 0 || sym.stdout.trim() != expected_ref {
            let head_oid = engine
                .exec(
                    &req.container_id,
                    &[
                        "git",
                        "-C",
                        "/workspace",
                        "-c",
                        "safe.directory=/workspace",
                        "rev-parse",
                        "--verify",
                        "HEAD",
                    ],
                )
                .await
                .map_err(|err| {
                    BackendError::Git(format!("container git rev-parse HEAD failed: {err}"))
                })?;
            let branch_oid = engine
                .exec(
                    &req.container_id,
                    &[
                        "git",
                        "-C",
                        "/workspace",
                        "-c",
                        "safe.directory=/workspace",
                        "rev-parse",
                        "--verify",
                        &expected_ref,
                    ],
                )
                .await
                .map_err(|err| {
                    BackendError::Git(format!(
                        "container git rev-parse {expected_ref} failed: {err}"
                    ))
                })?;
            if head_oid.exit_code != 0
                || branch_oid.exit_code != 0
                || head_oid.stdout.trim().is_empty()
                || head_oid.stdout.trim() != branch_oid.stdout.trim()
            {
                return Err(BackendError::Git(format!(
                    "HEAD is not on {expected_ref}; refusing to commit uncommitted changes onto a detached or foreign HEAD"
                )));
            }
            let attach = engine
                .exec(
                    &req.container_id,
                    &[
                        "git",
                        "-C",
                        "/workspace",
                        "-c",
                        "safe.directory=/workspace",
                        "symbolic-ref",
                        "HEAD",
                        &expected_ref,
                    ],
                )
                .await
                .map_err(|err| {
                    BackendError::Git(format!("container git symbolic-ref attach failed: {err}"))
                })?;
            if attach.exit_code != 0 {
                return Err(BackendError::Git(format!(
                    "container git symbolic-ref attach failed ({}): {}",
                    attach.exit_code,
                    attach.stderr.trim()
                )));
            }
        }

        let add = engine
            .exec(
                &req.container_id,
                &[
                    "git",
                    "-C",
                    "/workspace",
                    "-c",
                    "safe.directory=/workspace",
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "core.fsmonitor=false",
                    "add",
                    "-A",
                ],
            )
            .await
            .map_err(|err| BackendError::Git(format!("container git add failed: {err}")))?;
        if add.exit_code != 0 {
            return Err(BackendError::Git(format!(
                "container git add -A exited with {}: {}",
                add.exit_code,
                add.stderr.trim()
            )));
        }

        let user_name = format!("user.name={}", req.author.name);
        let user_email = format!("user.email={}", req.author.email);
        let commit = engine
            .exec(
                &req.container_id,
                &[
                    "git",
                    "-C",
                    "/workspace",
                    "-c",
                    "safe.directory=/workspace",
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "core.fsmonitor=false",
                    "-c",
                    "commit.gpgsign=false",
                    "-c",
                    &user_name,
                    "-c",
                    &user_email,
                    "commit",
                    "--no-verify",
                    "-m",
                    &req.commit_message,
                ],
            )
            .await
            .map_err(|err| BackendError::Git(format!("container git commit failed: {err}")))?;
        if commit.exit_code != 0 {
            return Err(BackendError::Git(format!(
                "container git commit exited with {}: {}",
                commit.exit_code,
                commit.stderr.trim()
            )));
        }
        Ok(())
    }

    async fn copy_and_diff_branch(
        &self,
        req: CopyAndDiffRequest,
    ) -> Result<CopiedBranchDiff, BackendError> {
        tokio::task::spawn_blocking(move || copy_and_diff_branch_blocking(req))
            .await
            .map_err(|_| BackendError::Git("copy_and_diff_branch task panicked".to_owned()))?
    }

    async fn push_branch(&self, req: PushBranchRequest) -> Result<(), BackendError> {
        tokio::task::spawn_blocking(move || {
            git::push(
                &req.paths.push_repo,
                &req.repo_url,
                Protocol::Https,
                &req.head_sha,
                &req.branch_name,
                req.token.as_ref(),
                &req.git_home,
            )
            .map_err(|err| BackendError::Git(err.to_string()))
        })
        .await
        .map_err(|_| BackendError::Git("git push task panicked".to_owned()))?
    }
}

async fn run_container_session(
    mut req: RunSessionRequest,
) -> Result<RunSessionOutcome, BackendError> {
    let address = RuntimeAddress {
        port: req.container.port,
        connection_token: req.connection_token.clone(),
    };
    let client = tokio::select! {
        biased;
        _ = wait_cancelled(&mut req.cancel) => {
            return Err(BackendError::Aborted("lease revoked before runtime connected".to_owned()));
        }
        res = adapter::connect(&address, READY_WITHIN) => {
            res.map_err(|err| BackendError::Runtime(err.to_string()))?
        }
    };

    let gate = Arc::new(StdRwLock::new(ToolGate::new(
        req.role,
        req.plan.all_client_tool_names(),
        Vec::new(),
    )));
    let handlers = Handlers {
        role: req.role,
        write_scope: req.write_scope,
        forwarder: req.forwarder,
        questions: req.questions,
        tokens: req.tokens,
        gate,
        hooks: None,
    };

    let session = match adapter::create(&client, &req.plan, &handlers).await {
        Ok(session) => session,
        Err(err) => {
            stop_client_bounded(&client).await;
            return Err(BackendError::Runtime(err.to_string()));
        }
    };

    let mut events = session.subscribe();
    if let Err(err) = session.send(&req.prompt).await {
        disconnect_session_bounded(&session).await;
        stop_client_bounded(&client).await;
        return Err(BackendError::Runtime(err.to_string()));
    }

    let turn_timeout = Duration::from_secs(req.timeout_secs.max(1));
    let deadline = tokio::time::sleep(turn_timeout);
    tokio::pin!(deadline);

    let mut seen_turn_start = false;
    let mut premium_requests: u64 = 0;
    let mut ai_credits: Option<f64> = None;
    let mut turn_error: Option<BackendError> = None;

    loop {
        tokio::select! {
            biased;
            _ = wait_cancelled(&mut req.cancel) => {
                turn_error = Some(BackendError::Aborted("session cancelled".to_owned()));
                break;
            }
            _ = &mut deadline => {
                turn_error = Some(BackendError::TimedOut { secs: req.timeout_secs });
                break;
            }
            Some(fresh_token) = req.token_refresh_rx.recv() => {
                let _ = adapter::install_token(&session, &fresh_token).await;
            }
            ev = events.recv() => match ev {
                Ok(event) => {
                    match event.event_type.as_str() {
                        "user.message" | "assistant.turn_start" => {
                            seen_turn_start = true;
                        }
                        "assistant.usage" => {
                            premium_requests = premium_requests.saturating_add(1);
                            if let Some(cost) = event.data.get("cost").and_then(Value::as_f64) {
                                ai_credits = Some(ai_credits.unwrap_or(0.0) + cost);
                            }
                        }
                        "session.usage_checkpoint" => {
                            if let Some(nano) = event.data.get("totalNanoAiu").and_then(Value::as_f64) {
                                ai_credits = Some(nano / 1e9);
                            }
                        }
                        "session.error" => {
                            let msg = event
                                .data
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("Copilot session reported an error")
                                .to_owned();
                            if let Some(mut raw) = map_sdk_event(&event) {
                                if raw.payload.get("message").and_then(Value::as_str).is_none() {
                                    raw.payload = json!({ "message": msg });
                                }
                                let _ = req.events.send(raw);
                            }
                            turn_error = Some(BackendError::Runtime(msg));
                            break;
                        }
                        "session.idle" if seen_turn_start => {
                            if let Some(raw) = map_sdk_event(&event) {
                                let _ = req.events.send(raw);
                            }
                            break;
                        }
                        _ => {}
                    }
                    if let Some(raw) = map_sdk_event(&event) {
                        let _ = req.events.send(raw);
                    }
                }
                Err(err) if matches!(err.kind(), copilot_sdk::subscription::RecvErrorKind::Lagged(_)) => {}
                Err(_) => {
                    if !seen_turn_start {
                        turn_error = Some(BackendError::Runtime(
                            "Copilot session event stream closed unexpectedly".to_owned(),
                        ));
                    }
                    break;
                }
            }
        }
    }

    disconnect_session_bounded(&session).await;
    stop_client_bounded(&client).await;

    if let Some(err) = turn_error {
        return Err(err);
    }

    Ok(RunSessionOutcome {
        ai_credits,
        premium_requests: (premium_requests > 0).then_some(premium_requests),
    })
}

async fn disconnect_session_bounded(session: &copilot_sdk::session::Session) {
    tokio::select! {
        _ = session.disconnect() => {}
        _ = tokio::time::sleep(DISCONNECT_TIMEOUT) => {}
    }
}

async fn stop_client_bounded(client: &copilot_sdk::Client) {
    tokio::select! {
        _ = client.stop() => {}
        _ = tokio::time::sleep(DISCONNECT_TIMEOUT) => {}
    }
}

/// Non-secret on-disk lease record written to `<data>/sessions/<sessionId>/lease.json`.
/// Never contains `connection_token`, GitHub tokens, prompts, or instructions.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedLease {
    runner_id: String,
    lease_id: String,
    epoch: u64,
    run_id: String,
    session_id: String,
    role: String,
    pass_kind: String,
    state: String,
    last_acked_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    container_id: Option<String>,
}

struct ActiveSession {
    runner_id: String,
    lease_id: String,
    epoch: u64,
    run_id: String,
    session_id: String,
    role: String,
    pass_kind: String,
    state: String,
    last_acked_seq: u64,
    container_id: Option<String>,
    /// True only once `handle_lease_offer` has finished probing, persisted `lease.json`, and
    /// spawned the session task; prevents un-admitted reservations from leaking into
    /// `hello.heldSessions`.
    admitted: bool,
    revoked: Arc<AtomicBool>,
    cancel_tx: watch::Sender<bool>,
    token_refresh_tx: mpsc::Sender<SecretToken>,
    link: LinkHandle,
    task: Option<JoinHandle<()>>,
}

struct ManagerState {
    sessions: HashMap<String, ActiveSession>,
    questions: HashMap<(String, String), oneshot::Sender<String>>,
    engine_available: bool,
}

/// RAII guard that releases a reserved capacity slot in [`SessionManager`] if `handle_lease_offer`
/// returns early, panics, or is cancelled while awaiting `probe_engine()`.
struct LeaseReservationGuard {
    manager: Arc<SessionManager>,
    lease_id: Option<String>,
}

impl LeaseReservationGuard {
    fn new(manager: Arc<SessionManager>, lease_id: String) -> Self {
        Self {
            manager,
            lease_id: Some(lease_id),
        }
    }

    fn disarm(&mut self) {
        self.lease_id = None;
    }
}

impl Drop for LeaseReservationGuard {
    fn drop(&mut self) {
        if let Some(lease_id) = self.lease_id.take() {
            let mut guard = self.manager.lock_state();
            guard.sessions.remove(&lease_id);
            guard.questions.retain(|(lid, _), _| lid != &lease_id);
            self.manager.publish_telemetry_locked(&guard);
        }
    }
}

/// Orchestrates all active BYOC session leases on this runner.
pub struct SessionManager {
    data_dir: PathBuf,
    backend: Arc<dyn SessionBackend>,
    state: StdMutex<ManagerState>,
    telemetry_tx: watch::Sender<RunnerTelemetry>,
    question_timeout: Duration,
    reconnect_wait_timeout: Duration,
}

impl SessionManager {
    /// Creates a new [`SessionManager`] backed by `runtime_backend`.
    pub fn new(data_dir: PathBuf, runtime_backend: Arc<dyn SessionBackend>) -> Self {
        let (telemetry_tx, _) = watch::channel(RunnerTelemetry::default());
        Self {
            data_dir,
            backend: runtime_backend,
            state: StdMutex::new(ManagerState {
                sessions: HashMap::new(),
                questions: HashMap::new(),
                engine_available: false,
            }),
            telemetry_tx,
            question_timeout: DEFAULT_QUESTION_TIMEOUT,
            reconnect_wait_timeout: DEFAULT_RECONNECT_WAIT_TIMEOUT,
        }
    }

    /// Creates a production [`SessionManager`] using [`ContainerSessionBackend`].
    pub fn production(data_dir: PathBuf) -> Self {
        let backend = Arc::new(ContainerSessionBackend::new(data_dir.clone()));
        Self::new(data_dir, backend)
    }

    /// Overrides the `question.ask` answer wait timeout (defaults to 10 minutes).
    pub fn with_question_timeout(mut self, question_timeout: Duration) -> Self {
        self.question_timeout = question_timeout;
        self
    }

    /// Overrides how long post-turn push and terminal state RPCs wait for link reconnection
    /// (defaults to 60 seconds).
    pub fn with_reconnect_wait_timeout(mut self, reconnect_wait_timeout: Duration) -> Self {
        self.reconnect_wait_timeout = reconnect_wait_timeout;
        self
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, ManagerState> {
        self.state.lock().unwrap_or_else(|err| err.into_inner())
    }

    /// Subscribes to live [`RunnerTelemetry`] updates whenever sessions start/end or engine
    /// availability changes.
    pub fn subscribe_telemetry(&self) -> watch::Receiver<RunnerTelemetry> {
        self.telemetry_tx.subscribe()
    }

    /// Reaps any surviving labeled containers and `<data>/sessions/*` directories left behind by a
    /// previous daemon process (never persisting or reusing `connection_token`).
    pub async fn recover_on_boot(&self) {
        let (runner_ids, recorded_containers) = self.collect_disk_recovery_targets();
        let mut removed = HashSet::new();

        if let Ok(labeled) = self.backend.list_labeled(&runner_ids).await {
            for container in labeled {
                if removed.insert(container.id.clone()) {
                    let _ = self.backend.stop_and_remove_container(&container.id).await;
                }
            }
        }
        for container_id in recorded_containers {
            if removed.insert(container_id.clone()) {
                let _ = self.backend.stop_and_remove_container(&container_id).await;
            }
        }

        cleanup_sessions_root(&self.data_dir);
        let engine_available = self.backend.probe_engine().await;
        let mut guard = self.lock_state();
        guard.engine_available = engine_available;
        self.publish_telemetry_locked(&guard);
    }

    /// Evaluates an incoming `lease.offer`, admitting it if paired, under capacity, not a
    /// duplicate, and backed by an available container engine.
    pub async fn handle_lease_offer(
        self: &Arc<Self>,
        offer: LeaseOfferParams,
        link: LinkHandle,
    ) -> LeaseOfferResult {
        let Some(role) = parse_role(&offer.role) else {
            return LeaseOfferResult::decline("INVALID_ROLE");
        };

        let pairing = match PairingRecord::load(&self.data_dir) {
            Ok(Some(record)) if record.state == PairingState::Paired => record,
            _ => return LeaseOfferResult::decline("NOT_PAIRED"),
        };

        let paths = match session_paths(&self.data_dir, &offer.session_id) {
            Ok(paths) => paths,
            Err(_) => return LeaseOfferResult::decline("INVALID_SESSION_ID"),
        };

        let effective_capacity = compute_effective_capacity(&self.data_dir);
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let (token_refresh_tx, token_refresh_rx) = mpsc::channel(8);
        let revoked = Arc::new(AtomicBool::new(false));

        // Reserve capacity slot atomically before probing engine so concurrent offers never race.
        {
            let mut guard = self.lock_state();
            if guard.sessions.contains_key(&offer.lease_id)
                || guard
                    .sessions
                    .values()
                    .any(|s| s.session_id == offer.session_id)
            {
                return LeaseOfferResult::decline("DUPLICATE_LEASE");
            }
            if guard.sessions.len() >= effective_capacity as usize {
                return LeaseOfferResult::decline("CAPACITY_FULL");
            }
            guard.sessions.insert(
                offer.lease_id.clone(),
                ActiveSession {
                    runner_id: pairing.runner_id.clone(),
                    lease_id: offer.lease_id.clone(),
                    epoch: offer.epoch,
                    run_id: offer.run_id.clone(),
                    session_id: offer.session_id.clone(),
                    role: offer.role.clone(),
                    pass_kind: offer.pass_kind.clone(),
                    state: "starting".to_owned(),
                    last_acked_seq: 0,
                    container_id: None,
                    admitted: false,
                    revoked: Arc::clone(&revoked),
                    cancel_tx,
                    token_refresh_tx,
                    link: link.clone(),
                    task: None,
                },
            );
        }
        // RAII guard ensures the reserved slot is released immediately if this future is
        // cancelled or returns early before the session task is spawned.
        let mut reservation = LeaseReservationGuard::new(Arc::clone(self), offer.lease_id.clone());

        let engine_ok = self.backend.probe_engine().await;
        if !engine_ok {
            self.lock_state().engine_available = false;
            return LeaseOfferResult::decline("ENGINE_UNAVAILABLE");
        }

        if revoked.load(Ordering::SeqCst) {
            return LeaseOfferResult::decline("LEASE_REVOKED");
        }

        // Persist non-secret lease metadata atomically before replying `{ accepted: true }`.
        let persisted = PersistedLease {
            runner_id: pairing.runner_id.clone(),
            lease_id: offer.lease_id.clone(),
            epoch: offer.epoch,
            run_id: offer.run_id.clone(),
            session_id: offer.session_id.clone(),
            role: offer.role.clone(),
            pass_kind: offer.pass_kind.clone(),
            state: "starting".to_owned(),
            last_acked_seq: 0,
            container_id: None,
        };
        if write_persisted_lease(&paths.root, &persisted).is_err() {
            return LeaseOfferResult::decline("STORAGE_ERROR");
        }

        let manager = Arc::clone(self);
        let lease_id_key = offer.lease_id.clone();
        let runner_id = pairing.runner_id;
        let task = tokio::spawn(async move {
            manager
                .execute_lease(
                    runner_id,
                    offer,
                    role,
                    paths,
                    link,
                    revoked,
                    cancel_rx,
                    token_refresh_rx,
                )
                .await;
        });

        let mut guard = self.lock_state();
        guard.engine_available = true;
        if let Some(active) = guard.sessions.get_mut(&lease_id_key) {
            active.admitted = true;
            active.task = Some(task);
        }
        reservation.disarm();
        self.publish_telemetry_locked(&guard);
        LeaseOfferResult::accept()
    }

    /// Immediately aborts an active lease if `revoke.epoch >= active.epoch`, skipping push and
    /// tearing down its container and workspace.
    pub async fn handle_lease_revoke(&self, revoke: LeaseRevokeParams) {
        let mut guard = self.lock_state();
        if let Some(active) = guard.sessions.get_mut(&revoke.lease_id) {
            if revoke.epoch < active.epoch {
                return;
            }
            active.epoch = revoke.epoch;
            active.revoked.store(true, Ordering::SeqCst);
            let _ = active.cancel_tx.send(true);
        }
        guard
            .questions
            .retain(|(lease_id, _), _| lease_id != &revoke.lease_id);
    }

    /// Unconditionally revokes a local lease regardless of epoch (used when Factory replies
    /// `-32010 LEASE_NOT_CURRENT` to an outbox flush even if `active.epoch` was bumped earlier).
    fn force_revoke_local(&self, lease_id: &str) {
        let mut guard = self.lock_state();
        if let Some(active) = guard.sessions.get_mut(lease_id) {
            active.revoked.store(true, Ordering::SeqCst);
            let _ = active.cancel_tx.send(true);
        }
        guard.questions.retain(|(lid, _), _| lid != lease_id);
    }

    /// Resolves a waiting `question.ask` call on an active lease.
    pub async fn handle_question_answer(&self, answer: QuestionAnswerParams) {
        let waiter = {
            let mut guard = self.lock_state();
            if let Some(active) = guard.sessions.get_mut(&answer.lease_id) {
                if answer.epoch < active.epoch || active.session_id != answer.session_id {
                    return;
                }
                if answer.epoch > active.epoch {
                    active.epoch = answer.epoch;
                }
            }
            guard
                .questions
                .remove(&(answer.lease_id, answer.question_id))
        };
        if let Some(tx) = waiter {
            let _ = tx.send(answer.answer);
        }
    }

    /// Fetches a refreshed Copilot token for every active session and delivers it for live
    /// installation via `adapter::install_token`.
    pub async fn handle_token_rotated(&self) {
        let targets: Vec<(String, u64, String, mpsc::Sender<SecretToken>, LinkHandle)> = {
            let guard = self.lock_state();
            guard
                .sessions
                .values()
                .filter(|s| s.admitted)
                .map(|s| {
                    (
                        s.lease_id.clone(),
                        s.epoch,
                        s.session_id.clone(),
                        s.token_refresh_tx.clone(),
                        s.link.clone(),
                    )
                })
                .collect()
        };

        for (lease_id, epoch, session_id, tx, link) in targets {
            let params = TokenGetParams {
                lease_id,
                epoch,
                session_id,
                kind: TokenKind::Copilot,
                purpose: Some(TokenPurpose::Refresh),
                branch: None,
                head_sha: None,
            };
            if let Ok(res) = link
                .call::<TokenGetParams, TokenGetResult>(METHOD_TOKEN_GET, &params)
                .await
            {
                let token = SecretToken::new(
                    res.token.as_str().to_owned(),
                    u32::try_from(res.expires_in_secs).unwrap_or(u32::MAX),
                );
                let _ = tx.send(token).await;
            }
        }
    }

    /// Aborts all active sessions, stops and removes all labeled containers, and deletes
    /// `<data>/sessions/*`. Called on `runner.unpaired`, `LinkError::Refused`, or local unpair.
    pub async fn abort_all_and_cleanup(&self) {
        let tasks = self.cancel_active_sessions().await;
        let _ = timeout(CLEANUP_JOIN_TIMEOUT, async {
            for task in tasks {
                let _ = task.await;
            }
        })
        .await;

        let (runner_ids, recorded_containers) = self.collect_disk_recovery_targets();
        let mut removed = HashSet::new();
        if let Ok(labeled) = self.backend.list_labeled(&runner_ids).await {
            for container in labeled {
                if removed.insert(container.id.clone()) {
                    let _ = self.backend.stop_and_remove_container(&container.id).await;
                }
            }
        }
        for container_id in recorded_containers {
            if removed.insert(container_id.clone()) {
                let _ = self.backend.stop_and_remove_container(&container_id).await;
            }
        }
        cleanup_sessions_root(&self.data_dir);

        let guard = self.lock_state();
        self.publish_telemetry_locked(&guard);
    }

    /// Cancels and awaits any in-memory active sessions cleanly on daemon shutdown without
    /// touching Docker when no sessions are running.
    pub(crate) async fn shutdown_active_sessions(&self) {
        let tasks = self.cancel_active_sessions().await;
        if tasks.is_empty() {
            return;
        }
        let _ = timeout(CLEANUP_JOIN_TIMEOUT, async {
            for task in tasks {
                let _ = task.await;
            }
        })
        .await;
    }

    async fn cancel_active_sessions(&self) -> Vec<JoinHandle<()>> {
        let mut guard = self.lock_state();
        guard.questions.clear();
        let mut tasks = Vec::new();
        for active in guard.sessions.values_mut() {
            active.revoked.store(true, Ordering::SeqCst);
            let _ = active.cancel_tx.send(true);
            if let Some(task) = active.task.take() {
                tasks.push(task);
            }
        }
        tasks
    }

    /// Returns the live summary of all currently held admitted leases for `hello.heldSessions`.
    pub async fn held_sessions(&self) -> Vec<HeldSessionSummary> {
        let guard = self.lock_state();
        let mut items: Vec<HeldSessionSummary> = guard
            .sessions
            .values()
            .filter(|s| s.admitted)
            .map(|s| HeldSessionSummary {
                lease_id: s.lease_id.clone(),
                epoch: s.epoch,
                session_id: s.session_id.clone(),
                state: s.state.clone(),
                last_acked_seq: s.last_acked_seq,
            })
            .collect();
        items.sort_by(|a, b| a.lease_id.cmp(&b.lease_id));
        items
    }

    /// Applies bumped lease epochs returned by Factory in `WelcomeResult::readopted_sessions`,
    /// updating `ActiveSession.epoch` (when strictly greater) and atomically persisting each
    /// updated `lease.json` before outbound RPCs resume on the new connection.
    pub fn apply_readopted_sessions(&self, readopted: &[ReadoptedSession]) {
        if readopted.is_empty() {
            return;
        }
        let to_persist: Vec<(PathBuf, PersistedLease)> = {
            let mut guard = self.lock_state();
            let mut updates = Vec::new();
            for item in readopted {
                let Some(active) = guard.sessions.get_mut(&item.lease_id) else {
                    continue;
                };
                if item.epoch <= active.epoch {
                    continue;
                }
                active.epoch = item.epoch;
                if let Ok(paths) = session_paths(&self.data_dir, &active.session_id) {
                    updates.push((
                        paths.root,
                        PersistedLease {
                            runner_id: active.runner_id.clone(),
                            lease_id: active.lease_id.clone(),
                            epoch: active.epoch,
                            run_id: active.run_id.clone(),
                            session_id: active.session_id.clone(),
                            role: active.role.clone(),
                            pass_kind: active.pass_kind.clone(),
                            state: active.state.clone(),
                            last_acked_seq: active.last_acked_seq,
                            container_id: active.container_id.clone(),
                        },
                    ));
                }
            }
            updates
        };
        for (session_root, persisted) in to_persist {
            let _ = write_persisted_lease(&session_root, &persisted);
        }
    }

    /// Probes engine availability and returns live runner telemetry.
    pub async fn telemetry(&self) -> RunnerTelemetry {
        let engine_available = self.backend.probe_engine().await;
        let mut guard = self.lock_state();
        guard.engine_available = engine_available;
        self.publish_telemetry_locked(&guard)
    }

    fn publish_telemetry_locked(&self, guard: &ManagerState) -> RunnerTelemetry {
        let running = guard.sessions.values().filter(|s| s.admitted).count();
        let telemetry = RunnerTelemetry {
            running_sessions: u32::try_from(running).unwrap_or(u32::MAX),
            parked_sessions: 0,
            engine_available: guard.engine_available,
        };
        let _ = self.telemetry_tx.send(telemetry);
        telemetry
    }

    fn collect_disk_recovery_targets(&self) -> (Vec<String>, Vec<String>) {
        let mut runner_ids = BTreeSet::new();
        let mut containers = BTreeSet::new();

        if let Ok(Some(pairing)) = PairingRecord::load(&self.data_dir)
            && !pairing.runner_id.trim().is_empty()
        {
            runner_ids.insert(pairing.runner_id);
        }

        let sessions_root = self.data_dir.join("sessions");
        if let Ok(entries) = fs::read_dir(&sessions_root) {
            for entry in entries.flatten() {
                let lease_path = entry.path().join("lease.json");
                if let Ok(raw) = fs::read(&lease_path)
                    && let Ok(lease) = serde_json::from_slice::<PersistedLease>(&raw)
                {
                    if !lease.runner_id.trim().is_empty() {
                        runner_ids.insert(lease.runner_id);
                    }
                    if let Some(cid) = lease.container_id.filter(|id| !id.is_empty()) {
                        containers.insert(cid);
                    }
                }
            }
        }

        (
            runner_ids.into_iter().collect(),
            containers.into_iter().collect(),
        )
    }

    async fn update_session_state(
        &self,
        lease_id: &str,
        session_root: &Path,
        new_state: &str,
        container_id: Option<String>,
    ) {
        let persisted = {
            let mut guard = self.lock_state();
            let Some(active) = guard.sessions.get_mut(lease_id) else {
                return;
            };
            active.state = new_state.to_owned();
            if let Some(cid) = container_id {
                active.container_id = Some(cid);
            }
            PersistedLease {
                runner_id: active.runner_id.clone(),
                lease_id: active.lease_id.clone(),
                epoch: active.epoch,
                run_id: active.run_id.clone(),
                session_id: active.session_id.clone(),
                role: active.role.clone(),
                pass_kind: active.pass_kind.clone(),
                state: active.state.clone(),
                last_acked_seq: active.last_acked_seq,
                container_id: active.container_id.clone(),
            }
        };
        let _ = write_persisted_lease(session_root, &persisted);
    }

    async fn update_last_acked_seq(&self, lease_id: &str, session_root: &Path, acked_seq: u64) {
        let persisted = {
            let mut guard = self.lock_state();
            let Some(active) = guard.sessions.get_mut(lease_id) else {
                return;
            };
            if acked_seq <= active.last_acked_seq {
                return;
            }
            active.last_acked_seq = acked_seq;
            PersistedLease {
                runner_id: active.runner_id.clone(),
                lease_id: active.lease_id.clone(),
                epoch: active.epoch,
                run_id: active.run_id.clone(),
                session_id: active.session_id.clone(),
                role: active.role.clone(),
                pass_kind: active.pass_kind.clone(),
                state: active.state.clone(),
                last_acked_seq: active.last_acked_seq,
                container_id: active.container_id.clone(),
            }
        };
        let _ = write_persisted_lease(session_root, &persisted);
    }

    async fn current_epoch(&self, lease_id: &str, fallback: u64) -> u64 {
        let guard = self.lock_state();
        guard
            .sessions
            .get(lease_id)
            .map_or(fallback, |active| active.epoch)
    }

    async fn register_question_waiter(
        &self,
        lease_id: String,
        question_id: String,
    ) -> oneshot::Receiver<String> {
        let (tx, rx) = oneshot::channel();
        let mut guard = self.lock_state();
        guard.questions.insert((lease_id, question_id), tx);
        rx
    }

    async fn remove_question_waiter(&self, lease_id: &str, question_id: &str) {
        let mut guard = self.lock_state();
        guard
            .questions
            .remove(&(lease_id.to_owned(), question_id.to_owned()));
    }

    async fn wait_link_connected_until(
        &self,
        link: &LinkHandle,
        deadline: tokio::time::Instant,
        revoked: &AtomicBool,
        cancel_rx: &watch::Receiver<bool>,
    ) -> bool {
        if revoked.load(Ordering::SeqCst) || *cancel_rx.borrow() {
            return false;
        }
        if link.is_connected() {
            return true;
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return false;
        }
        let mut cancel = cancel_rx.clone();
        tokio::select! {
            biased;
            _ = wait_cancelled(&mut cancel) => false,
            _ = tokio::time::sleep(remaining) => false,
            connected = link.wait_connected() => connected && !revoked.load(Ordering::SeqCst),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn call_waiting_reconnect_until<P, R, F>(
        &self,
        link: &LinkHandle,
        lease_id: &str,
        fallback_epoch: u64,
        method: &str,
        make_params: F,
        deadline: tokio::time::Instant,
        revoked: &AtomicBool,
        cancel_rx: &watch::Receiver<bool>,
    ) -> Result<R, LinkCallError>
    where
        P: Serialize,
        R: serde::de::DeserializeOwned,
        F: Fn(u64) -> P,
    {
        loop {
            if !self
                .wait_link_connected_until(link, deadline, revoked, cancel_rx)
                .await
            {
                return Err(LinkCallError::Disconnected);
            }
            let epoch = self.current_epoch(lease_id, fallback_epoch).await;
            let params = make_params(epoch);
            match link.call::<P, R>(method, &params).await {
                Ok(res) => return Ok(res),
                Err(LinkCallError::Disconnected) => {
                    if tokio::time::Instant::now() >= deadline {
                        return Err(LinkCallError::Disconnected);
                    }
                }
                Err(err) => return Err(err),
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_lease(
        self: Arc<Self>,
        runner_id: String,
        offer: LeaseOfferParams,
        role: Role,
        paths: SessionPaths,
        link: LinkHandle,
        revoked: Arc<AtomicBool>,
        cancel_rx: watch::Receiver<bool>,
        token_refresh_rx: mpsc::Receiver<SecretToken>,
    ) {
        let conn_token = connection_token();
        let outbox = Arc::new(SessionOutbox::new(
            paths.root.join("outbox.jsonl"),
            offer.lease_id.clone(),
            offer.session_id.clone(),
            offer.epoch,
            conn_token.clone(),
            Arc::clone(&self),
            paths.root.clone(),
        ));

        let (event_tx, mut event_rx) = mpsc::unbounded_channel::<RawSessionEvent>();
        let outbox_ingest = Arc::clone(&outbox);
        let ingest_task = tokio::spawn(async move {
            while let Some(ev) = event_rx.recv().await {
                outbox_ingest.enqueue(ev).await;
            }
        });

        let outbox_flush = Arc::clone(&outbox);
        let link_flush = link.clone();
        let mut flush_cancel = cancel_rx.clone();
        let manager_flush = Arc::clone(&self);
        let lease_id_flush = offer.lease_id.clone();
        let flusher_task = tokio::spawn(async move {
            let mut reconnect_rx = link_flush.subscribe_reconnect();
            loop {
                let lease_gone = outbox_flush.flush(&link_flush).await;
                if lease_gone {
                    manager_flush.force_revoke_local(&lease_id_flush);
                    break;
                }
                tokio::select! {
                    biased;
                    _ = wait_cancelled(&mut flush_cancel) => break,
                    _ = outbox_flush.notified() => {}
                    res = reconnect_rx.changed() => {
                        if res.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        let mut container_id: Option<String> = None;
        let run_result = self
            .run_lease_steps(
                &runner_id,
                &offer,
                role,
                &paths,
                &link,
                &conn_token,
                &revoked,
                cancel_rx.clone(),
                token_refresh_rx,
                &event_tx,
                &mut container_id,
            )
            .await;

        // Finish ingesting any queued events and do a final outbox flush (waiting for transient
        // reconnect up to `reconnect_wait_timeout`) before reporting terminal session state.
        drop(event_tx);
        let _ = ingest_task.await;
        flusher_task.abort();
        let _ = flusher_task.await;

        let terminal_deadline = tokio::time::Instant::now() + self.reconnect_wait_timeout;
        let mut lease_not_current = false;
        if !revoked.load(Ordering::SeqCst)
            && self
                .wait_link_connected_until(&link, terminal_deadline, &revoked, &cancel_rx)
                .await
        {
            lease_not_current = outbox.flush(&link).await;
        }

        // Report terminal state unless revoked/unpaired or Factory reported LEASE_NOT_CURRENT.
        if !revoked.load(Ordering::SeqCst) && !lease_not_current {
            match run_result {
                Ok(outcome) => {
                    if outcome.ai_credits.is_some() || outcome.premium_requests.is_some() {
                        let _ = self
                            .call_waiting_reconnect_until::<UsageReportParams, OkResult, _>(
                                &link,
                                &offer.lease_id,
                                offer.epoch,
                                METHOD_USAGE_REPORT,
                                |epoch| UsageReportParams {
                                    lease_id: offer.lease_id.clone(),
                                    epoch,
                                    session_id: offer.session_id.clone(),
                                    ai_credits: outcome.ai_credits,
                                    premium_requests: outcome.premium_requests,
                                    source: UsageSource::Sdk,
                                },
                                terminal_deadline,
                                &revoked,
                                &cancel_rx,
                            )
                            .await;
                    }
                    let _ = self
                        .call_waiting_reconnect_until::<SessionStateParams, OkResult, _>(
                            &link,
                            &offer.lease_id,
                            offer.epoch,
                            METHOD_SESSION_STATE,
                            |epoch| SessionStateParams {
                                lease_id: offer.lease_id.clone(),
                                epoch,
                                session_id: offer.session_id.clone(),
                                state: "ended".to_owned(),
                                head_sha: outcome.result_sha.clone(),
                                base_sha: Some(outcome.base_sha.clone()),
                                result_sha: outcome.result_sha.clone(),
                                error_code: None,
                                error_category: None,
                                error_note: None,
                                exit_code: Some(0),
                            },
                            terminal_deadline,
                            &revoked,
                            &cancel_rx,
                        )
                        .await;
                }
                Err(failure) => {
                    let redacted_note = redact_text(&failure.note, Some(&conn_token));
                    let _ = self
                        .call_waiting_reconnect_until::<SessionStateParams, OkResult, _>(
                            &link,
                            &offer.lease_id,
                            offer.epoch,
                            METHOD_SESSION_STATE,
                            |epoch| SessionStateParams {
                                lease_id: offer.lease_id.clone(),
                                epoch,
                                session_id: offer.session_id.clone(),
                                state: "failed".to_owned(),
                                head_sha: None,
                                base_sha: Some(offer.base_sha.clone()),
                                result_sha: None,
                                error_code: Some(failure.code.to_owned()),
                                error_category: Some(failure.category.to_owned()),
                                error_note: Some(redacted_note.clone()),
                                exit_code: Some(1),
                            },
                            terminal_deadline,
                            &revoked,
                            &cancel_rx,
                        )
                        .await;
                }
            }
        }

        // Always stop/remove the container, delete `<data>/sessions/<id>`, and release capacity.
        if let Some(cid) = container_id {
            let _ = self.backend.stop_and_remove_container(&cid).await;
        }
        let _ = remove_dir_best_effort(&paths.root);

        let mut guard = self.lock_state();
        guard.sessions.remove(&offer.lease_id);
        guard
            .questions
            .retain(|(lease_id, _), _| lease_id != &offer.lease_id);
        self.publish_telemetry_locked(&guard);
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_lease_steps(
        self: &Arc<Self>,
        runner_id: &str,
        offer: &LeaseOfferParams,
        role: Role,
        paths: &SessionPaths,
        link: &LinkHandle,
        conn_token: &Zeroizing<String>,
        revoked: &Arc<AtomicBool>,
        cancel_rx: watch::Receiver<bool>,
        token_refresh_rx: mpsc::Receiver<SecretToken>,
        event_tx: &mpsc::UnboundedSender<RawSessionEvent>,
        container_id_slot: &mut Option<String>,
    ) -> Result<LeaseCompletion, LeaseFailure> {
        let check_revoked = || {
            if revoked.load(Ordering::SeqCst) || *cancel_rx.borrow() {
                Err(LeaseFailure::new(
                    "LEASE_REVOKED",
                    "interrupted",
                    "lease was revoked",
                ))
            } else {
                Ok(())
            }
        };

        // 1. Report starting state (best-effort).
        let epoch = self.current_epoch(&offer.lease_id, offer.epoch).await;
        let _ = link
            .call::<SessionStateParams, OkResult>(
                METHOD_SESSION_STATE,
                &SessionStateParams {
                    lease_id: offer.lease_id.clone(),
                    epoch,
                    session_id: offer.session_id.clone(),
                    state: "starting".to_owned(),
                    head_sha: None,
                    base_sha: Some(offer.base_sha.clone()),
                    result_sha: None,
                    error_code: None,
                    error_category: None,
                    error_note: None,
                    exit_code: None,
                },
            )
            .await;

        check_revoked()?;

        // 2. Ensure session image.
        let progress_tx = event_tx.clone();
        let image = self
            .backend
            .ensure_image(Box::new(move |step| {
                let _ = progress_tx.send(RawSessionEvent::simple(
                    "status",
                    json!({ "message": step }),
                ));
            }))
            .await
            .map_err(|err| LeaseFailure::new("IMAGE_UNAVAILABLE", "startup", err.to_string()))?;

        check_revoked()?;

        // 3. Fetch, verify, and materialize pinned loadout.
        let (shim_tools, builtin_tools) = self
            .fetch_and_materialize_loadout(offer, &paths.loadout, link)
            .await?;

        check_revoked()?;

        // 4. Plan & validate session (verifies every shim tool schema hash and name uniqueness).
        let plan = plan_session(&SessionSpec {
            session_id: offer.session_id.clone(),
            role,
            model: (!offer.model.trim().is_empty()).then(|| offer.model.clone()),
            reasoning_effort: (!offer.reasoning_effort.trim().is_empty())
                .then(|| offer.reasoning_effort.clone()),
            instructions: offer.instructions.clone(),
            loadout: LoadoutSpec {
                shim_tools,
                builtin_tools: Some(builtin_tools),
                ..LoadoutSpec::default()
            },
        })
        .map_err(|err| LeaseFailure::new("LOADOUT_INVALID", "validation", err.to_string()))?;

        // 5. Request clone token and prepare workspace.
        let epoch = self.current_epoch(&offer.lease_id, offer.epoch).await;
        let clone_token_res = link
            .call::<TokenGetParams, TokenGetResult>(
                METHOD_TOKEN_GET,
                &TokenGetParams {
                    lease_id: offer.lease_id.clone(),
                    epoch,
                    session_id: offer.session_id.clone(),
                    kind: TokenKind::Repository,
                    purpose: Some(TokenPurpose::Clone),
                    branch: Some(offer.branch_name.clone()),
                    head_sha: None,
                },
            )
            .await
            .map_err(|err| LeaseFailure::new("TOKEN_UNAVAILABLE", "auth", err.to_string()))?;
        let clone_token = SecretToken::new(
            clone_token_res.token.as_str().to_owned(),
            u32::try_from(clone_token_res.expires_in_secs).unwrap_or(u32::MAX),
        );

        let git_home = self.data_dir.join("git-home");
        let workspace = self
            .backend
            .prepare_workspace(PrepareWorkspaceRequest {
                repo_url: offer.repo_url.clone(),
                default_branch: offer.default_branch.clone(),
                branch_name: offer.branch_name.clone(),
                base_sha: offer.base_sha.clone(),
                expected_head_sha: offer.expected_head_sha.clone(),
                head_must_exist: offer.head_must_exist,
                pass_kind: offer.pass_kind.clone(),
                token: Some(clone_token),
                paths: paths.clone(),
                git_home: git_home.clone(),
            })
            .await
            .map_err(map_backend_error)?;

        if let Some(expected) = offer.expected_head_sha.as_deref().filter(|s| !s.is_empty())
            && workspace.head_sha != expected
        {
            return Err(LeaseFailure::new(
                "WORKSPACE_DIVERGED",
                "validation",
                format!(
                    "expected HEAD {expected}, but cloned HEAD is {}",
                    workspace.head_sha
                ),
            ));
        }
        if offer.pass_kind == "resolve_conflicts"
            && workspace.merge_base_head.as_deref() != Some(offer.base_sha.as_str())
        {
            return Err(LeaseFailure::new(
                "WORKSPACE_DIVERGED",
                "validation",
                "The prepared merge does not match the offered base commit.",
            ));
        }

        check_revoked()?;

        // 6. Create session copilot-home and start hardened container.
        fs::create_dir_all(&paths.copilot_home).map_err(|err| {
            LeaseFailure::new(
                "STORAGE_ERROR",
                "startup",
                format!("could not create copilot-home: {err}"),
            )
        })?;
        let settings = Settings::load(&self.data_dir).unwrap_or_default();
        let spec = ContainerSpec {
            runner_id: runner_id.to_owned(),
            session_id: offer.session_id.clone(),
            lease_id: offer.lease_id.clone(),
            epoch: offer.epoch,
            image,
            paths: paths.clone(),
            cpus: settings.cpus(),
            memory_bytes: u64::from(settings.memory_gib()) * GIB,
            connection_token: conn_token.clone(),
            user: host_user(),
            keep_id: false,
        };
        let started = self
            .backend
            .start_container(spec)
            .await
            .map_err(map_backend_error)?;
        *container_id_slot = Some(started.id.clone());
        self.update_session_state(
            &offer.lease_id,
            &paths.root,
            "running",
            Some(started.id.clone()),
        )
        .await;

        let epoch = self.current_epoch(&offer.lease_id, offer.epoch).await;
        let _ = link
            .call::<SessionStateParams, OkResult>(
                METHOD_SESSION_STATE,
                &SessionStateParams {
                    lease_id: offer.lease_id.clone(),
                    epoch,
                    session_id: offer.session_id.clone(),
                    state: "running".to_owned(),
                    head_sha: Some(workspace.head_sha.clone()),
                    base_sha: Some(workspace.base_commit.clone()),
                    result_sha: None,
                    error_code: None,
                    error_category: None,
                    error_note: None,
                    exit_code: None,
                },
            )
            .await;

        check_revoked()?;

        // 7. Drive Copilot SDK session turn.
        let forwarder = Arc::new(LinkToolForwarder {
            manager: Arc::clone(self),
            lease_id: offer.lease_id.clone(),
            fallback_epoch: offer.epoch,
            link: link.clone(),
        });
        let questions = Arc::new(LinkQuestionSink {
            manager: Arc::clone(self),
            lease_id: offer.lease_id.clone(),
            fallback_epoch: offer.epoch,
            link: link.clone(),
            cancel: cancel_rx.clone(),
            timeout: self.question_timeout,
        });
        let tokens = Arc::new(LinkTokenSource {
            manager: Arc::clone(self),
            lease_id: offer.lease_id.clone(),
            fallback_epoch: offer.epoch,
            link: link.clone(),
        });
        let write_scope = WriteScope {
            allowed_prefixes: offer.allowed_write_prefixes.clone().unwrap_or_default(),
        };

        let turn_outcome = self
            .backend
            .run_session(RunSessionRequest {
                container: started,
                connection_token: conn_token.clone(),
                plan,
                role,
                write_scope,
                prompt: offer.prompt.clone(),
                timeout_secs: offer.timeout_secs,
                forwarder,
                questions,
                tokens,
                events: event_tx.clone(),
                token_refresh_rx,
                cancel: cancel_rx.clone(),
            })
            .await
            .map_err(map_backend_error)?;

        check_revoked()?;

        // 8. Post-turn commit (inside container), container stop, reduced-trust copy into
        // `<session>/push.git`, exact tree-diff validation on `push.git`, push, and `git.pushed`.
        let mut result_sha = Some(workspace.head_sha.clone());
        if offer.push_branch {
            if let Some(cid) = container_id_slot.as_deref() {
                self.backend
                    .commit_uncommitted_in_container(CommitInContainerRequest {
                        container_id: cid.to_owned(),
                        branch_name: offer.branch_name.clone(),
                        author: offer.author.clone(),
                        commit_message: offer.commit_message.clone(),
                    })
                    .await
                    .map_err(map_backend_error)?;
            }

            // Stop container before reading checkout objects to prevent any TOCTOU race.
            if let Some(cid) = container_id_slot.clone() {
                self.backend
                    .stop_and_remove_container(&cid)
                    .await
                    .map_err(|err| {
                        LeaseFailure::new(
                            "CONTAINER_STOP_FAILED",
                            "process_exit",
                            format!("failed to stop container {cid} before copying branch: {err}"),
                        )
                    })?;
                *container_id_slot = None;
            }

            check_revoked()?;
            let copied = self
                .backend
                .copy_and_diff_branch(CopyAndDiffRequest {
                    paths: paths.clone(),
                    branch_name: offer.branch_name.clone(),
                    base_commit: workspace.base_commit.clone(),
                    inherited_merge_sha: workspace.merge_base_head.clone(),
                    git_home: git_home.clone(),
                })
                .await
                .map_err(map_backend_error)?;

            // Review Focus #1: verify the exact tree diff copied into `<session>/push.git`
            // (and checkout symlinks) BEFORE requesting a push token or calling `git::push`.
            validate_checkout_paths_with_inherited(
                &paths.checkout,
                &copied.changed_files,
                &copied.inherited_workflow_paths,
                offer.allowed_write_prefixes.as_deref(),
            )
            .map_err(|reason| {
                LeaseFailure::new("FORBIDDEN_PATH_MODIFIED", "permission_denied", reason)
            })?;

            if !copied.changed_files.is_empty() {
                check_revoked()?;
                let push_deadline = tokio::time::Instant::now() + self.reconnect_wait_timeout;
                let new_head = copied.head_sha;
                let push_token_res = self
                    .call_waiting_reconnect_until::<TokenGetParams, TokenGetResult, _>(
                        link,
                        &offer.lease_id,
                        offer.epoch,
                        METHOD_TOKEN_GET,
                        |epoch| TokenGetParams {
                            lease_id: offer.lease_id.clone(),
                            epoch,
                            session_id: offer.session_id.clone(),
                            kind: TokenKind::Repository,
                            purpose: Some(TokenPurpose::Push),
                            branch: Some(offer.branch_name.clone()),
                            head_sha: Some(new_head.clone()),
                        },
                        push_deadline,
                        revoked,
                        &cancel_rx,
                    )
                    .await
                    .map_err(|err| {
                        LeaseFailure::new("TOKEN_UNAVAILABLE", "auth", err.to_string())
                    })?;
                let push_token = SecretToken::new(
                    push_token_res.token.as_str().to_owned(),
                    u32::try_from(push_token_res.expires_in_secs).unwrap_or(u32::MAX),
                );

                check_revoked()?;
                self.backend
                    .push_branch(PushBranchRequest {
                        paths: paths.clone(),
                        repo_url: offer.repo_url.clone(),
                        head_sha: new_head.clone(),
                        branch_name: offer.branch_name.clone(),
                        token: Some(push_token),
                        git_home,
                    })
                    .await
                    .map_err(map_backend_error)?;

                self.call_waiting_reconnect_until::<GitPushedParams, OkResult, _>(
                    link,
                    &offer.lease_id,
                    offer.epoch,
                    METHOD_GIT_PUSHED,
                    |epoch| GitPushedParams {
                        lease_id: offer.lease_id.clone(),
                        epoch,
                        session_id: offer.session_id.clone(),
                        branch: offer.branch_name.clone(),
                        base_sha: workspace.base_commit.clone(),
                        head_sha: new_head.clone(),
                        changed_files: copied.changed_files.clone(),
                    },
                    push_deadline,
                    revoked,
                    &cancel_rx,
                )
                .await
                .map_err(|err| {
                    LeaseFailure::new("GIT_PUSH_ACK_FAILED", "interrupted", err.to_string())
                })?;

                result_sha = Some(new_head);
            }
        }

        Ok(LeaseCompletion {
            base_sha: workspace.base_commit,
            result_sha,
            ai_credits: turn_outcome.ai_credits,
            premium_requests: turn_outcome.premium_requests,
        })
    }

    async fn fetch_and_materialize_loadout(
        &self,
        offer: &LeaseOfferParams,
        loadout_root: &Path,
        link: &LinkHandle,
    ) -> Result<(Vec<ShimToolSpec>, Vec<String>), LeaseFailure> {
        let epoch = self.current_epoch(&offer.lease_id, offer.epoch).await;
        let loadout = link
            .call::<LoadoutGetParams, LoadoutGetResult>(
                METHOD_LOADOUT_GET,
                &LoadoutGetParams {
                    lease_id: offer.lease_id.clone(),
                    epoch,
                    loadout_digest: offer.loadout_digest.clone(),
                },
            )
            .await
            .map_err(|err| LeaseFailure::new("LOADOUT_FETCH_FAILED", "startup", err.to_string()))?;

        if loadout.digest != offer.loadout_digest
            || loadout
                .manifest
                .digest
                .as_deref()
                .is_some_and(|d| d != offer.loadout_digest)
        {
            return Err(LeaseFailure::new(
                "LOADOUT_INVALID",
                "validation",
                "loadout digest mismatch between offer and manifest",
            ));
        }

        // Security Focus #1: validate ALL manifest paths & modes BEFORE writing anything.
        validate_loadout_manifest_paths(&loadout.manifest.files)
            .map_err(|msg| LeaseFailure::new("LOADOUT_INVALID", "validation", msg))?;

        let mut shim_tools = Vec::with_capacity(loadout.manifest.mcp_tools.len());
        for entry in loadout.manifest.mcp_tools {
            let spec = ShimToolSpec::from(entry);
            spec.verify().map_err(|err| {
                LeaseFailure::new("LOADOUT_INVALID", "validation", err.to_string())
            })?;
            shim_tools.push(spec);
        }

        // Task 2 requirement: always ensure `skills/` and `plugin/{skills,agents,rules}` exist
        // so Copilot CLI never hits ENOENT when loading generated plugin.json.
        for dir in [
            loadout_root.join("skills"),
            loadout_root.join("plugin").join("skills"),
            loadout_root.join("plugin").join("agents"),
            loadout_root.join("plugin").join("rules"),
        ] {
            fs::create_dir_all(&dir).map_err(|err| {
                LeaseFailure::new(
                    "STORAGE_ERROR",
                    "startup",
                    format!(
                        "could not create loadout directory {}: {err}",
                        dir.display()
                    ),
                )
            })?;
        }

        let cache_dir = self.data_dir.join("loadout-cache");
        for entry in &loadout.manifest.files {
            let bytes = self
                .fetch_verified_blob(offer, &entry.sha256, entry.size, &cache_dir, link)
                .await?;
            write_loadout_file_safely(loadout_root, entry, &bytes)
                .map_err(|msg| LeaseFailure::new("LOADOUT_INVALID", "validation", msg))?;
        }

        Ok((shim_tools, loadout.manifest.builtin_tools))
    }

    async fn fetch_verified_blob(
        &self,
        offer: &LeaseOfferParams,
        expected_sha256: &str,
        expected_size: u64,
        cache_dir: &Path,
        link: &LinkHandle,
    ) -> Result<Vec<u8>, LeaseFailure> {
        if expected_size > MAX_BLOB_TOTAL_BYTES {
            return Err(LeaseFailure::new(
                "LOADOUT_INVALID",
                "validation",
                format!("blob {expected_sha256} exceeds max size {MAX_BLOB_TOTAL_BYTES}"),
            ));
        }

        let cache_path = cache_dir.join(expected_sha256);
        if let Ok(meta) = fs::symlink_metadata(&cache_path)
            && meta.is_file()
            && !meta.file_type().is_symlink()
            && let Ok(cached) = fs::read(&cache_path)
            && cached.len() as u64 == expected_size
            && sha256_hex(&cached) == expected_sha256
        {
            return Ok(cached);
        }

        let bytes = fetch_blob_chunks(
            &offer.lease_id,
            self.current_epoch(&offer.lease_id, offer.epoch).await,
            expected_sha256,
            expected_size,
            link,
        )
        .await?;

        let _ = atomic::write_private_atomic(&cache_path, &bytes);
        Ok(bytes)
    }
}

async fn fetch_blob_chunks(
    lease_id: &str,
    epoch: u64,
    expected_sha256: &str,
    expected_size: u64,
    link: &LinkHandle,
) -> Result<Vec<u8>, LeaseFailure> {
    if expected_size > MAX_BLOB_TOTAL_BYTES {
        return Err(LeaseFailure::new(
            "LOADOUT_INVALID",
            "validation",
            format!("blob {expected_sha256} exceeds max size {MAX_BLOB_TOTAL_BYTES}"),
        ));
    }

    let mut buffer = Vec::with_capacity(usize::try_from(expected_size).unwrap_or(0));
    let mut offset: u64 = 0;

    loop {
        let res = link
            .call::<BlobGetParams, BlobGetResult>(
                METHOD_BLOB_GET,
                &BlobGetParams {
                    lease_id: lease_id.to_owned(),
                    epoch,
                    sha256: expected_sha256.to_owned(),
                    offset,
                    length: MAX_BLOB_CHUNK_BYTES as u32,
                },
            )
            .await
            .map_err(|err| LeaseFailure::new("LOADOUT_FETCH_FAILED", "startup", err.to_string()))?;

        if res.total_size != expected_size {
            return Err(LeaseFailure::new(
                "LOADOUT_INVALID",
                "validation",
                format!(
                    "blob {expected_sha256} total_size {} did not match expected {expected_size}",
                    res.total_size
                ),
            ));
        }

        let chunk = STANDARD.decode(&res.data_base64).map_err(|err| {
            LeaseFailure::new(
                "LOADOUT_INVALID",
                "validation",
                format!("blob {expected_sha256} invalid base64: {err}"),
            )
        })?;

        if !res.eof && chunk.is_empty() {
            return Err(LeaseFailure::new(
                "LOADOUT_INVALID",
                "validation",
                format!("blob {expected_sha256} returned empty non-EOF chunk"),
            ));
        }

        let next_len = (buffer.len() as u64).saturating_add(chunk.len() as u64);
        if next_len > expected_size {
            return Err(LeaseFailure::new(
                "LOADOUT_INVALID",
                "validation",
                format!("blob {expected_sha256} exceeded declared size {expected_size}"),
            ));
        }

        buffer.extend_from_slice(&chunk);
        offset = offset.saturating_add(chunk.len() as u64);

        if res.eof {
            break;
        }
    }

    if buffer.len() as u64 != expected_size {
        return Err(LeaseFailure::new(
            "LOADOUT_INVALID",
            "validation",
            format!(
                "blob {expected_sha256} truncated: got {} bytes, expected {expected_size}",
                buffer.len()
            ),
        ));
    }

    let actual_hash = sha256_hex(&buffer);
    if actual_hash != expected_sha256 {
        return Err(LeaseFailure::new(
            "LOADOUT_INVALID",
            "validation",
            format!("blob SHA-256 mismatch: expected {expected_sha256}, computed {actual_hash}"),
        ));
    }

    Ok(buffer)
}

struct LeaseCompletion {
    base_sha: String,
    result_sha: Option<String>,
    ai_credits: Option<f64>,
    premium_requests: Option<u64>,
}

struct LeaseFailure {
    code: &'static str,
    category: &'static str,
    note: String,
}

impl LeaseFailure {
    fn new(code: &'static str, category: &'static str, note: impl Into<String>) -> Self {
        Self {
            code,
            category,
            note: note.into(),
        }
    }
}

fn map_backend_error(err: BackendError) -> LeaseFailure {
    match err {
        BackendError::EngineUnavailable(msg) => {
            LeaseFailure::new("ENGINE_UNAVAILABLE", "startup", msg)
        }
        BackendError::WorkspaceDiverged(msg) => {
            LeaseFailure::new("WORKSPACE_DIVERGED", "validation", msg)
        }
        BackendError::ForbiddenPathModified(msg) => {
            LeaseFailure::new("FORBIDDEN_PATH_MODIFIED", "permission_denied", msg)
        }
        BackendError::Git(msg) => LeaseFailure::new("GIT_FAILED", "process_exit", msg),
        BackendError::Runtime(msg) => LeaseFailure::new("SESSION_FAILED", "process_exit", msg),
        BackendError::Aborted(msg) => LeaseFailure::new("LEASE_REVOKED", "interrupted", msg),
        BackendError::TimedOut { secs } => LeaseFailure::new(
            "SESSION_TIMEOUT",
            "timeout",
            format!("session timed out after {secs} seconds"),
        ),
    }
}

/// Link-backed [`TokenSource`] calling `token.get { kind: "copilot" }`.
struct LinkTokenSource {
    manager: Arc<SessionManager>,
    lease_id: String,
    fallback_epoch: u64,
    link: LinkHandle,
}

#[async_trait]
impl TokenSource for LinkTokenSource {
    async fn copilot_token(
        &self,
        session_id: &str,
        reason: TokenReason,
    ) -> Result<SecretToken, TokenError> {
        let epoch = self
            .manager
            .current_epoch(&self.lease_id, self.fallback_epoch)
            .await;
        let purpose = match reason {
            TokenReason::Initial => TokenPurpose::Initial,
            TokenReason::Refresh => TokenPurpose::Refresh,
        };
        let res = self
            .link
            .call::<TokenGetParams, TokenGetResult>(
                METHOD_TOKEN_GET,
                &TokenGetParams {
                    lease_id: self.lease_id.clone(),
                    epoch,
                    session_id: session_id.to_owned(),
                    kind: TokenKind::Copilot,
                    purpose: Some(purpose),
                    branch: None,
                    head_sha: None,
                },
            )
            .await
            .map_err(|err| TokenError(err.to_string()))?;
        Ok(SecretToken::new(
            res.token.as_str().to_owned(),
            u32::try_from(res.expires_in_secs).unwrap_or(u32::MAX),
        ))
    }
}

/// Link-backed [`ToolForwarder`] calling `tool.call` (and fetching `resultBlob` via `blob.get`
/// when oversized results are returned by reference).
struct LinkToolForwarder {
    manager: Arc<SessionManager>,
    lease_id: String,
    fallback_epoch: u64,
    link: LinkHandle,
}

#[async_trait]
impl ToolForwarder for LinkToolForwarder {
    async fn call_tool(
        &self,
        session_id: &str,
        call_id: &str,
        tool_name: &str,
        input: Value,
    ) -> Result<ToolCallResult, ForwardError> {
        let arguments = match input {
            Value::Null => Value::Object(serde_json::Map::new()),
            other => other,
        };
        let epoch = self
            .manager
            .current_epoch(&self.lease_id, self.fallback_epoch)
            .await;
        let mut res = self
            .link
            .call::<ToolCallParams, ToolCallResult>(
                METHOD_TOOL_CALL,
                &ToolCallParams {
                    lease_id: self.lease_id.clone(),
                    epoch,
                    session_id: session_id.to_owned(),
                    call_id: call_id.to_owned(),
                    tool: tool_name.to_owned(),
                    arguments,
                },
            )
            .await
            .map_err(|err| ForwardError(err.to_string()))?;

        if matches!(
            res.outcome,
            ToolCallOutcome::Ok | ToolCallOutcome::ToolError
        ) && let Some(blob) = res.result_blob.clone()
        {
            let blob_epoch = self.manager.current_epoch(&self.lease_id, epoch).await;
            let bytes = fetch_blob_chunks(
                &self.lease_id,
                blob_epoch,
                &blob.sha256,
                blob.size,
                &self.link,
            )
            .await
            .map_err(|err| {
                ForwardError(format!(
                    "failed to fetch tool result blob {}: {}",
                    blob.sha256, err.note
                ))
            })?;
            let parsed: Value = serde_json::from_slice(&bytes).map_err(|err| {
                ForwardError(format!(
                    "tool result blob {} is not valid JSON: {err}",
                    blob.sha256
                ))
            })?;
            let mut obj = match parsed {
                Value::Object(map) => map,
                _ => {
                    return Err(ForwardError(format!(
                        "tool result blob {} must be a JSON object",
                        blob.sha256
                    )));
                }
            };
            res.content = obj.remove("content").filter(|v| !v.is_null());
            res.structured_content = obj.remove("structuredContent").filter(|v| !v.is_null());
            res.result_blob = None;
        }

        Ok(res)
    }
}

/// Link-backed [`QuestionSink`] calling `question.ask` and awaiting `question.answer` across
/// transient link disconnects up to `timeout` (10 minutes by default).
struct LinkQuestionSink {
    manager: Arc<SessionManager>,
    lease_id: String,
    fallback_epoch: u64,
    link: LinkHandle,
    cancel: watch::Receiver<bool>,
    timeout: Duration,
}

#[async_trait]
impl QuestionSink for LinkQuestionSink {
    async fn ask(&self, question: Question) -> Result<String, QuestionError> {
        let mut answer_rx = self
            .manager
            .register_question_waiter(self.lease_id.clone(), question.question_id.clone())
            .await;
        let deadline = tokio::time::sleep(self.timeout);
        tokio::pin!(deadline);
        let mut cancel = self.cancel.clone();
        let mut reconnect_rx = self.link.subscribe_reconnect();

        // Deliver `question.ask`, retrying across transient disconnects until accepted or answered.
        loop {
            let epoch = self
                .manager
                .current_epoch(&self.lease_id, self.fallback_epoch)
                .await;
            let params = QuestionAskParams {
                lease_id: self.lease_id.clone(),
                epoch,
                session_id: question.session_id.clone(),
                question_id: question.question_id.clone(),
                question: question.text.clone(),
                choices: (!question.choices.is_empty()).then(|| question.choices.clone()),
            };

            match self
                .link
                .call::<QuestionAskParams, OkResult>(METHOD_QUESTION_ASK, &params)
                .await
            {
                Ok(_) => break,
                Err(LinkCallError::Disconnected) => {
                    tokio::select! {
                        biased;
                        _ = wait_cancelled(&mut cancel) => {
                            self.manager.remove_question_waiter(&self.lease_id, &question.question_id).await;
                            return Err(QuestionError("session was cancelled".to_owned()));
                        }
                        ans = &mut answer_rx => {
                            return ans.map_err(|_| QuestionError("question waiter dropped".to_owned()));
                        }
                        _ = &mut deadline => {
                            self.manager.remove_question_waiter(&self.lease_id, &question.question_id).await;
                            return Err(QuestionError("timed out waiting for owner answer".to_owned()));
                        }
                        res = reconnect_rx.changed() => {
                            if res.is_err() {
                                self.manager.remove_question_waiter(&self.lease_id, &question.question_id).await;
                                return Err(QuestionError("runner link closed".to_owned()));
                            }
                        }
                    }
                }
                Err(err) => {
                    self.manager
                        .remove_question_waiter(&self.lease_id, &question.question_id)
                        .await;
                    return Err(QuestionError(err.to_string()));
                }
            }
        }

        // Wait for `question.answer` while surviving transient disconnects.
        let result = tokio::select! {
            biased;
            _ = wait_cancelled(&mut cancel) => Err(QuestionError("session was cancelled".to_owned())),
            ans = &mut answer_rx => ans.map_err(|_| QuestionError("question waiter dropped".to_owned())),
            _ = &mut deadline => Err(QuestionError("timed out waiting for owner answer".to_owned())),
        };
        if result.is_err() {
            self.manager
                .remove_question_waiter(&self.lease_id, &question.question_id)
                .await;
        }
        result
    }
}

/// Durable, bounded, redacted per-session event outbox backed by `<session>/outbox.jsonl`.
struct SessionOutbox {
    path: PathBuf,
    lease_id: String,
    session_id: String,
    fallback_epoch: u64,
    conn_token: Zeroizing<String>,
    manager: Arc<SessionManager>,
    session_root: PathBuf,
    inner: Mutex<OutboxInner>,
    notify: Notify,
}

struct OutboxInner {
    next_seq: u64,
    last_acked_seq: u64,
    queue: VecDeque<SessionEventItem>,
}

impl SessionOutbox {
    fn new(
        path: PathBuf,
        lease_id: String,
        session_id: String,
        fallback_epoch: u64,
        conn_token: Zeroizing<String>,
        manager: Arc<SessionManager>,
        session_root: PathBuf,
    ) -> Self {
        Self {
            path,
            lease_id,
            session_id,
            fallback_epoch,
            conn_token,
            manager,
            session_root,
            inner: Mutex::new(OutboxInner {
                next_seq: 1,
                last_acked_seq: 0,
                queue: VecDeque::new(),
            }),
            notify: Notify::new(),
        }
    }

    async fn notified(&self) {
        self.notify.notified().await;
    }

    async fn enqueue(&self, event: RawSessionEvent) {
        let redacted = redact_and_bound_payload(event.payload, Some(&self.conn_token));
        let mut guard = self.inner.lock().await;
        let seq = guard.next_seq;
        guard.next_seq = guard.next_seq.saturating_add(1);
        guard.queue.push_back(SessionEventItem {
            seq,
            kind: event.kind,
            payload: redacted,
            occurred_at: now_rfc3339(),
            sdk_type: event.sdk_type,
            event_id: event.event_id,
            parent_event_id: event.parent_event_id,
        });
        while guard.queue.len() > MAX_OUTBOX_EVENTS {
            guard.queue.pop_front();
        }
        let _ = persist_outbox(&self.path, &guard.queue);
        drop(guard);
        self.notify.notify_one();
    }

    /// Flushes queued events while connected. Returns `true` only if Factory replied with
    /// `LEASE_NOT_CURRENT`.
    async fn flush(&self, link: &LinkHandle) -> bool {
        loop {
            let batch: Vec<SessionEventItem> = {
                let guard = self.inner.lock().await;
                if guard.queue.is_empty() {
                    return false;
                }
                let mut batch = Vec::new();
                let mut est_bytes = 256usize;
                for item in guard.queue.iter().take(MAX_EVENTS_PER_BATCH) {
                    let item_len = serde_json::to_vec(item).map_or(0, |b| b.len());
                    if !batch.is_empty() && est_bytes + item_len > MAX_FRAME_BYTES / 2 {
                        break;
                    }
                    est_bytes += item_len + 2;
                    batch.push(item.clone());
                }
                batch
            };

            if batch.is_empty() {
                return false;
            }

            let epoch = self
                .manager
                .current_epoch(&self.lease_id, self.fallback_epoch)
                .await;
            let params = SessionEventsParams {
                lease_id: self.lease_id.clone(),
                epoch,
                session_id: self.session_id.clone(),
                events: batch,
            };

            match link
                .call::<SessionEventsParams, SessionEventsResult>(METHOD_SESSION_EVENTS, &params)
                .await
            {
                Ok(res) => {
                    let (new_acked, removed_any) = {
                        let mut guard = self.inner.lock().await;
                        let before_len = guard.queue.len();
                        guard.last_acked_seq = guard.last_acked_seq.max(res.acked_seq);
                        let ack = guard.last_acked_seq;
                        while guard.queue.front().is_some_and(|item| item.seq <= ack) {
                            guard.queue.pop_front();
                        }
                        let removed_any = guard.queue.len() < before_len;
                        let _ = persist_outbox(&self.path, &guard.queue);
                        (ack, removed_any)
                    };
                    self.manager
                        .update_last_acked_seq(&self.lease_id, &self.session_root, new_acked)
                        .await;
                    if !removed_any {
                        return false;
                    }
                }
                Err(err) if err.is_lease_not_current() => return true,
                Err(_) => return false,
            }
        }
    }
}

fn persist_outbox(path: &Path, queue: &VecDeque<SessionEventItem>) -> io::Result<()> {
    let mut bytes = Vec::new();
    for item in queue {
        if let Ok(line) = serde_json::to_vec(item) {
            bytes.extend_from_slice(&line);
            bytes.push(b'\n');
        }
    }
    atomic::write_private_atomic(path, &bytes)
}

/// Validates every file entry in a `LoadoutManifest` before any file is fetched or written.
///
/// Rejects path traversal (`..`), leading `/` or `\`, drive prefixes, backslashes, NUL bytes,
/// symlink modes, `hooks/` segments, `.lsp.json`/`lsp.json`, `.git`, duplicate paths, and
/// malformed SHA-256 hashes.
pub fn validate_loadout_manifest_paths(files: &[LoadoutFileEntry]) -> Result<(), String> {
    let mut seen = HashSet::new();
    for entry in files {
        if !is_sha256_hex(&entry.sha256) {
            return Err(format!("invalid sha256 digest for {:?}", entry.path));
        }
        if is_symlink_mode(&entry.mode) {
            return Err(format!(
                "manifest entry {:?} declares forbidden symlink mode {:?}",
                entry.path, entry.mode
            ));
        }
        let normalized = validate_single_loadout_path(&entry.path)?;
        if !seen.insert(normalized) {
            return Err(format!("duplicate loadout manifest path {:?}", entry.path));
        }
    }
    Ok(())
}

fn validate_single_loadout_path(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("loadout file path must not be empty".to_owned());
    }
    if raw.contains('\0') {
        return Err(format!("loadout path {raw:?} contains NUL byte"));
    }
    if raw.starts_with('/') || raw.starts_with('\\') || raw.contains('\\') {
        return Err(format!(
            "loadout path {raw:?} must be a relative POSIX path without leading slash or backslash"
        ));
    }

    // Reject Windows drive prefixes (e.g. `C:...`) or anything Rust parses as a Prefix/RootDir.
    for comp in Path::new(raw).components() {
        if matches!(comp, Component::Prefix(_) | Component::RootDir) {
            return Err(format!(
                "loadout path {raw:?} contains a root or drive prefix"
            ));
        }
    }
    if raw
        .split('/')
        .next()
        .is_some_and(|first| first.contains(':'))
    {
        return Err(format!("loadout path {raw:?} contains a drive prefix"));
    }

    let segments: Vec<&str> = raw.split('/').collect();
    for seg in &segments {
        if seg.is_empty() || *seg == "." || *seg == ".." {
            return Err(format!(
                "loadout path {raw:?} contains forbidden segment {seg:?}"
            ));
        }
        if seg.eq_ignore_ascii_case("hooks") {
            return Err(format!(
                "loadout path {raw:?} targets forbidden hooks/ directory"
            ));
        }
        if seg.eq_ignore_ascii_case(".git") {
            return Err(format!(
                "loadout path {raw:?} targets forbidden .git directory"
            ));
        }
        if is_windows_device_name(seg) {
            return Err(format!(
                "loadout path {raw:?} contains reserved device name {seg:?}"
            ));
        }
    }

    if let Some(file_name) = segments.last()
        && (file_name.eq_ignore_ascii_case(".lsp.json")
            || file_name.eq_ignore_ascii_case("lsp.json"))
    {
        return Err(format!(
            "loadout path {raw:?} targets forbidden LSP configuration file"
        ));
    }

    Ok(segments.join("/").to_ascii_lowercase())
}

fn is_symlink_mode(mode: &str) -> bool {
    let trimmed = mode.trim();
    if trimmed.to_ascii_lowercase().contains("link") || trimmed.starts_with("120") {
        return true;
    }
    if let Ok(octal) = u32::from_str_radix(trimmed.trim_start_matches("0o"), 8)
        && (octal & 0o170_000) == 0o120_000
    {
        return true;
    }
    false
}

fn write_loadout_file_safely(
    loadout_root: &Path,
    entry: &LoadoutFileEntry,
    bytes: &[u8],
) -> Result<(), String> {
    let mut current = loadout_root.to_path_buf();
    let segments: Vec<&str> = entry.path.split('/').collect();
    for dir_seg in &segments[..segments.len() - 1] {
        current.push(dir_seg);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(format!(
                    "loadout path {:?} traverses a symlink at {}",
                    entry.path,
                    current.display()
                ));
            }
            Ok(meta) if !meta.is_dir() => {
                return Err(format!(
                    "loadout path {:?} parent {} is not a directory",
                    entry.path,
                    current.display()
                ));
            }
            Ok(_) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(|e| {
                    format!(
                        "could not create loadout directory {}: {e}",
                        current.display()
                    )
                })?;
            }
            Err(err) => {
                return Err(format!(
                    "could not inspect loadout directory {}: {err}",
                    current.display()
                ));
            }
        }
    }

    current.push(segments[segments.len() - 1]);
    if let Ok(meta) = fs::symlink_metadata(&current)
        && meta.file_type().is_symlink()
    {
        return Err(format!("loadout target {} is a symlink", current.display()));
    }

    fs::write(&current, bytes)
        .map_err(|err| format!("could not write loadout file {}: {err}", current.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let executable = u32::from_str_radix(entry.mode.trim().trim_start_matches("0o"), 8)
            .is_ok_and(|mode| (mode & 0o111) != 0);
        let perm = if executable { 0o755 } else { 0o644 };
        let _ = fs::set_permissions(&current, fs::Permissions::from_mode(perm));
    }

    Ok(())
}

/// Verifies post-turn checkout changes before committing or pushing.
///
/// Rejects:
/// - Any changed path touching `.git` or `.github/workflows` (case-insensitive).
/// - Any changed path containing `..`, absolute roots, drive prefixes, or NUL bytes.
/// - Any changed path outside `allowed_write_prefixes` when `allowed_write_prefixes` is `Some` and
///   non-empty.
/// - Any symlink inside `checkout` whose target resolves outside `checkout`.
pub fn validate_checkout_paths(
    checkout: &Path,
    changed_files: &[GitChangedFile],
    allowed_write_prefixes: Option<&[String]>,
) -> Result<(), String> {
    validate_checkout_paths_with_inherited(
        checkout,
        changed_files,
        &BTreeSet::new(),
        allowed_write_prefixes,
    )
}

pub fn validate_checkout_paths_with_inherited(
    checkout: &Path,
    changed_files: &[GitChangedFile],
    inherited_workflow_paths: &BTreeSet<String>,
    allowed_write_prefixes: Option<&[String]>,
) -> Result<(), String> {
    // 1. Walk checkout for symlinks escaping the checkout root.
    if checkout.exists() {
        check_checkout_symlinks(checkout)?;
    }

    let prefixes = allowed_write_prefixes.filter(|list| !list.is_empty());

    // 2. Validate every changed/untracked path.
    for file in changed_files {
        let normalized_rel = normalize_checkout_relative_path(&file.path)?;
        let normalized_lower = normalized_rel.join("/").to_ascii_lowercase();
        let is_git_meta = normalized_rel
            .iter()
            .any(|s| s.eq_ignore_ascii_case(".git"));
        let is_workflow = is_workflow_repo_path(&normalized_rel);
        if is_git_meta || (is_workflow && !inherited_workflow_paths.contains(&normalized_lower)) {
            return Err(format!(
                "modified forbidden repository path {:?}",
                file.path
            ));
        }
        if let Some(allowed) = prefixes
            && !matches_any_allowed_prefix(&normalized_rel, allowed)
        {
            return Err(format!(
                "modified path {:?} is outside allowed write prefixes",
                file.path
            ));
        }
    }

    Ok(())
}

fn check_checkout_symlinks(checkout: &Path) -> Result<(), String> {
    let canonical_root = fs::canonicalize(checkout)
        .map_err(|err| format!("could not canonicalize checkout: {err}"))?;
    let mut stack = vec![checkout.to_path_buf()];
    let mut visited_entries: usize = 0;

    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir)
            .map_err(|err| format!("could not read checkout dir {}: {err}", dir.display()))?;
        for entry in entries {
            let entry = entry.map_err(|err| format!("could not read checkout entry: {err}"))?;
            visited_entries += 1;
            if visited_entries > 250_000 {
                return Err("checkout contains too many entries to verify".to_owned());
            }
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)
                .map_err(|err| format!("could not stat {}: {err}", path.display()))?;
            let is_dot_git = dir == checkout
                && entry
                    .file_name()
                    .to_string_lossy()
                    .eq_ignore_ascii_case(".git");

            if meta.file_type().is_symlink() {
                if is_dot_git {
                    return Err(".git is a symlink".to_owned());
                }
                let target = fs::read_link(&path)
                    .map_err(|err| format!("could not read symlink {}: {err}", path.display()))?;
                if target.is_absolute() {
                    return Err(format!(
                        "symlink {} points to absolute path {}",
                        path.display(),
                        target.display()
                    ));
                }
                let resolved_parent = fs::canonicalize(&dir)
                    .map_err(|err| format!("could not resolve parent of symlink: {err}"))?;
                let joined = normalize_lexical_join(&resolved_parent, &target);
                if !joined.starts_with(&canonical_root) {
                    return Err(format!("symlink {} escapes checkout root", path.display()));
                }
                if let Ok(resolved) = fs::canonicalize(&path)
                    && !resolved.starts_with(&canonical_root)
                {
                    return Err(format!(
                        "symlink {} resolves outside checkout root",
                        path.display()
                    ));
                }
            } else if meta.is_dir() && !is_dot_git {
                stack.push(path);
            }
        }
    }

    Ok(())
}

fn normalize_lexical_join(base: &Path, rel: &Path) -> PathBuf {
    let mut out = base.to_path_buf();
    for comp in rel.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(seg) => out.push(seg),
            Component::RootDir | Component::Prefix(_) => return rel.to_path_buf(),
        }
    }
    out
}

fn normalize_checkout_relative_path(raw: &str) -> Result<Vec<String>, String> {
    if raw.is_empty() || raw.contains('\0') {
        return Err(format!("invalid changed path {raw:?}"));
    }
    let replaced = raw.replace('\\', "/");
    if replaced.starts_with('/') {
        return Err(format!("changed path {raw:?} must be relative"));
    }
    let mut segments = Vec::new();
    for seg in replaced.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.contains(':') {
            return Err(format!("changed path {raw:?} escapes checkout"));
        }
        segments.push(seg.to_owned());
    }
    if segments.is_empty() {
        return Err(format!("invalid changed path {raw:?}"));
    }
    Ok(segments)
}

fn is_workflow_repo_path(segments: &[String]) -> bool {
    segments.len() >= 2
        && segments[0].eq_ignore_ascii_case(".github")
        && segments[1].eq_ignore_ascii_case("workflows")
}

fn matches_any_allowed_prefix(rel: &[String], allowed_prefixes: &[String]) -> bool {
    allowed_prefixes.iter().any(|prefix| {
        if prefix.is_empty() || prefix.contains('\\') || prefix.contains('\0') {
            return false;
        }
        let dir_only = prefix.ends_with('/');
        let norm: Vec<&str> = if let Some(rest) = prefix.strip_prefix('/') {
            let mut segs = rest.split('/').filter(|s| !matches!(*s, "" | "."));
            if segs.next() != Some("workspace") {
                return false;
            }
            segs.collect()
        } else {
            prefix
                .split('/')
                .filter(|s| !matches!(*s, "" | "."))
                .collect()
        };
        if norm.is_empty() || norm.contains(&"..") {
            return false;
        }
        if dir_only {
            rel.len() > norm.len() && rel.iter().zip(norm.iter()).all(|(a, b)| a == b)
        } else {
            rel.len() >= norm.len() && rel.iter().zip(norm.iter()).all(|(a, b)| a == b)
        }
    })
}

/// Scrubs GitHub/bearer/basic tokens and `extra_secret` from `payload` and enforces a strict
/// `<= MAX_EVENT_PAYLOAD_BYTES` (4 KiB) serialized JSON bound.
pub(crate) fn redact_and_bound_payload(
    payload: Value,
    extra_secret: Option<&Zeroizing<String>>,
) -> Value {
    let mut scrubbed = redact_value(payload, extra_secret);
    if serde_json::to_vec(&scrubbed).is_ok_and(|b| b.len() <= MAX_EVENT_PAYLOAD_BYTES) {
        return scrubbed;
    }

    // Progressively shrink string values until the JSON fits within 4 KiB.
    for max_str in [2048usize, 1024, 512, 256, 128] {
        truncate_strings_in_value(&mut scrubbed, max_str);
        if serde_json::to_vec(&scrubbed).is_ok_and(|b| b.len() <= MAX_EVENT_PAYLOAD_BYTES) {
            return scrubbed;
        }
    }

    // Final fallback: compact excerpt guaranteed to fit well inside 4 KiB.
    let raw = serde_json::to_string(&scrubbed).unwrap_or_default();
    let excerpt = truncate_utf8(&raw, 1024);
    json!({
        "truncated": true,
        "excerpt": excerpt,
    })
}

fn redact_value(value: Value, extra_secret: Option<&Zeroizing<String>>) -> Value {
    match value {
        Value::String(s) => Value::String(redact_text(&s, extra_secret)),
        Value::Array(items) => Value::Array(
            items
                .into_iter()
                .map(|v| redact_value(v, extra_secret))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                if lower == "token"
                    || lower == "secret"
                    || lower == "authorization"
                    || lower.ends_with("_token")
                    || lower.ends_with("_secret")
                {
                    out.insert(k, Value::String("<redacted>".to_owned()));
                } else {
                    out.insert(k, redact_value(v, extra_secret));
                }
            }
            Value::Object(out)
        }
        other => other,
    }
}

/// Scrubs GitHub token prefixes (`ghu_`, `ghr_`, `gho_`, `ghp_`, `ghs_`, `github_pat_`),
/// `Bearer`/`Basic` auth tokens, and any exact runtime secret from `text`.
pub(crate) fn redact_text(text: &str, extra_secret: Option<&Zeroizing<String>>) -> String {
    let mut out = text.to_owned();
    if let Some(secret) = extra_secret
        && !secret.is_empty()
    {
        out = out.replace(secret.as_str(), "<redacted>");
    }

    for prefix in ["github_pat_", "ghu_", "ghr_", "gho_", "ghp_", "ghs_"] {
        out = scrub_prefixed_token(&out, prefix);
    }
    out = scrub_auth_scheme(&out, "bearer ");
    out = scrub_auth_scheme(&out, "basic ");
    out
}

fn scrub_prefixed_token(input: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find(prefix) {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + prefix.len()..];
        let token_len = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
            .count();
        if token_len > 0 {
            out.push_str("<redacted>");
            rest = &after[token_len..];
        } else {
            out.push_str(prefix);
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn scrub_auth_scheme(input: &str, scheme_lower: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut idx = 0usize;
    while let Some(rel) = lower[idx..].find(scheme_lower) {
        let start = idx + rel;
        let scheme_end = start + scheme_lower.len();
        out.push_str(&input[idx..scheme_end]);
        let after = &input[scheme_end..];
        let token_len = after
            .bytes()
            .take_while(|b| {
                !b.is_ascii_whitespace() && !matches!(*b, b'"' | b'\'' | b',' | b'}' | b']')
            })
            .count();
        if token_len > 0 {
            out.push_str("<redacted>");
            idx = scheme_end + token_len;
        } else {
            idx = scheme_end;
        }
    }
    out.push_str(&input[idx..]);
    out
}

fn truncate_strings_in_value(value: &mut Value, max_bytes: usize) {
    match value {
        Value::String(s) => {
            if s.len() > max_bytes {
                *s = truncate_utf8(s, max_bytes);
            }
        }
        Value::Array(items) => {
            for item in items {
                truncate_strings_in_value(item, max_bytes);
            }
        }
        Value::Object(map) => {
            for v in map.values_mut() {
                truncate_strings_in_value(v, max_bytes);
            }
        }
        _ => {}
    }
}

fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let keep = max_bytes.saturating_sub(TRUNCATED_SUFFIX.len());
    let mut end = keep.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = String::with_capacity(end + TRUNCATED_SUFFIX.len());
    out.push_str(&text[..end]);
    out.push_str(TRUNCATED_SUFFIX);
    out
}

fn map_sdk_event(event: &SessionEvent) -> Option<RawSessionEvent> {
    if event.event_type.ends_with("_delta") {
        return None;
    }
    let kind = match event.event_type.as_str() {
        "assistant.message" => "assistant_message",
        "tool.execution_start" | "external_tool.requested" | "tool.user_requested" => "tool_start",
        "tool.execution_complete" | "external_tool.completed" => "tool_result",
        "permission.requested" | "permission.completed" => "permission",
        "assistant.usage" | "session.usage_checkpoint" => "usage",
        "session.error" | "model.call_failure" | "abort" => "error",
        _ => "status",
    };
    let event_id = (!event.id.is_empty()).then(|| event.id.clone());
    let parent_event_id = event
        .parent_id
        .as_ref()
        .filter(|id| !id.is_empty())
        .cloned();
    Some(RawSessionEvent {
        kind: kind.to_owned(),
        payload: event.data.clone(),
        sdk_type: Some(event.event_type.clone()),
        event_id,
        parent_event_id,
    })
}

fn parse_role(raw: &str) -> Option<Role> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "planner" => Some(Role::Planner),
        "implementer" | "resolver" => Some(Role::Implementer),
        "reviewer" => Some(Role::Reviewer),
        "merger" => Some(Role::Merger),
        _ => None,
    }
}

fn compute_effective_capacity(data_dir: &Path) -> u32 {
    let settings = Settings::load(data_dir).unwrap_or_default();
    let resources = capacity::probe(data_dir);
    capacity::capacity(&settings, &resources)
}

fn write_persisted_lease(session_root: &Path, lease: &PersistedLease) -> io::Result<()> {
    let path = session_root.join("lease.json");
    let mut bytes = serde_json::to_vec_pretty(lease)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    bytes.push(b'\n');
    atomic::write_private_atomic(&path, &bytes)
}

fn cleanup_sessions_root(data_dir: &Path) {
    let sessions_root = data_dir.join("sessions");
    let Ok(entries) = fs::read_dir(&sessions_root) else {
        return;
    };
    for entry in entries.flatten() {
        let _ = remove_dir_best_effort(&entry.path());
    }
}

fn remove_dir_best_effort(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(err) => Err(err),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn is_sha256_hex(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_windows_device_name(name: &str) -> bool {
    let stem = name.split_once('.').map_or(name, |(stem, _)| stem);
    matches!(
        stem.to_ascii_uppercase().as_bytes(),
        b"CON"
            | b"PRN"
            | b"AUX"
            | b"NUL"
            | [b'C', b'O', b'M', b'1'..=b'9']
            | [b'L', b'P', b'T', b'1'..=b'9']
    )
}

fn user_home_dir(fallback: &Path) -> PathBuf {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| fallback.to_path_buf())
}

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

fn now_rfc3339() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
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

// --- Production blocking git helpers for ContainerSessionBackend ---

fn prepare_workspace_blocking(
    req: PrepareWorkspaceRequest,
) -> Result<PreparedWorkspace, BackendError> {
    if !req.head_must_exist {
        let cloned = git::clone(
            &req.repo_url,
            Protocol::Https,
            &req.default_branch,
            &req.branch_name,
            req.token.as_ref(),
            &req.paths,
        )
        .map_err(|err| BackendError::Git(err.to_string()))?;
        return Ok(PreparedWorkspace {
            base_commit: cloned.base_commit.clone(),
            head_sha: cloned.base_commit,
            merge_base_head: None,
        });
    }

    // Existing branch: clone `branch_name` directly using isolated gitoxide (validating URL,
    // scrubbing token + Base64 forms from errors, and seeding packs + loose objects into
    // `push.git` with `has_object` verification).
    let cloned = git::clone_existing_branch(
        &req.repo_url,
        Protocol::Https,
        &req.branch_name,
        req.token.as_ref(),
        &req.paths,
    )
    .map_err(|err| BackendError::Git(err.to_string()))?;

    // Conflict-resolution merge runs strictly here during workspace preparation BEFORE any
    // container is created, while `<session>/checkout` is freshly cloned and untouched by any
    // agent.
    let merge_base_head = if req.pass_kind == "resolve_conflicts" {
        Some(merge_default_branch_isolated(
            &req.paths.checkout,
            &req.repo_url,
            Protocol::Https,
            &req.default_branch,
            &req.base_sha,
            req.token.as_ref(),
            &req.git_home,
        )?)
    } else {
        None
    };

    Ok(PreparedWorkspace {
        base_commit: cloned.base_commit.clone(),
        head_sha: cloned.base_commit,
        merge_base_head,
    })
}

fn prepare_isolated_git_home(git_home: &Path) -> Result<(), BackendError> {
    fs::create_dir_all(git_home.join(NO_GIT_HOOKS))
        .map_err(|err| BackendError::Git(format!("could not prepare git home: {err}")))?;
    let empty_cfg = git_home.join(EMPTY_GIT_CONFIG);
    if !empty_cfg.exists() {
        fs::write(&empty_cfg, b"")
            .map_err(|err| BackendError::Git(format!("could not write empty gitconfig: {err}")))?;
    }
    Ok(())
}

fn isolated_git_command(git_home: &Path, extra_configs: &[(&str, &OsStr)]) -> Command {
    let mut cmd = Command::new("git");
    cmd.env_clear();
    for var in GIT_INHERITED_ENV {
        if let Some(val) = env::var_os(var) {
            cmd.env(var, val);
        }
    }
    let no_hooks = git_home.join(NO_GIT_HOOKS);
    let mut configs: Vec<(&str, &OsStr)> = vec![
        ("core.hooksPath", no_hooks.as_os_str()),
        ("core.fsmonitor", OsStr::new("false")),
        ("credential.helper", OsStr::new("")),
        ("http.followRedirects", OsStr::new("false")),
    ];
    configs.extend_from_slice(extra_configs);

    cmd.env("HOME", git_home)
        .env("XDG_CONFIG_HOME", git_home)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", git_home.join(EMPTY_GIT_CONFIG))
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_COUNT", configs.len().to_string());
    for (idx, (key, val)) in configs.iter().enumerate() {
        cmd.env(format!("GIT_CONFIG_KEY_{idx}"), key)
            .env(format!("GIT_CONFIG_VALUE_{idx}"), val);
    }
    cmd
}

/// Fetch the default branch for reachability, but merge only the commit named in the lease.
fn merge_default_branch_isolated(
    checkout: &Path,
    repo_url: &str,
    protocol: Protocol,
    default_branch: &str,
    base_sha: &str,
    token: Option<&SecretToken>,
    git_home: &Path,
) -> Result<String, BackendError> {
    protocol
        .check(repo_url)
        .map_err(|err| BackendError::Git(err.to_string()))?;
    let remote_ref = format!("refs/heads/{default_branch}");
    gix::refs::FullName::try_from(remote_ref.as_str())
        .map_err(|_| BackendError::Git(format!("{default_branch:?} is not a valid branch name")))?;
    gix::ObjectId::from_hex(base_sha.as_bytes())
        .map_err(|_| BackendError::Git("invalid conflict base commit".to_owned()))?;

    prepare_isolated_git_home(git_home)?;
    let allowed_key = format!("protocol.{}.allow", protocol.scheme());
    let header = match (protocol, token) {
        (Protocol::Https, Some(tok)) => {
            let raw = Zeroizing::new(format!("x-access-token:{}", tok.expose()));
            Some(Zeroizing::new(format!(
                "Authorization: Basic {}",
                STANDARD.encode(raw.as_bytes())
            )))
        }
        _ => None,
    };
    let mut fetch_configs: Vec<(&str, &OsStr)> = vec![
        ("protocol.allow", OsStr::new("never")),
        (allowed_key.as_str(), OsStr::new("always")),
    ];
    if let Some(ref hdr) = header {
        fetch_configs.push(("http.extraHeader", OsStr::new(hdr.as_str())));
    }

    let fetch_out = isolated_git_command(git_home, &fetch_configs)
        .current_dir(checkout)
        .args([
            "fetch",
            "--no-tags",
            repo_url,
            &format!("{remote_ref}:refs/remotes/origin/{default_branch}"),
        ])
        .stdin(Stdio::null())
        .output()
        .map_err(|err| {
            BackendError::Git(git::scrub_secret_text(
                token,
                &format!("git fetch failed: {err}"),
            ))
        })?;
    if !fetch_out.status.success() {
        let stderr = String::from_utf8_lossy(&fetch_out.stderr);
        return Err(BackendError::Git(git::scrub_secret_text(
            token,
            &format!(
                "git fetch default branch for conflict resolution failed: {}",
                stderr.trim()
            ),
        )));
    }

    let ancestry = isolated_git_command(git_home, &[])
        .current_dir(checkout)
        .args(["merge-base", "--is-ancestor", base_sha, "FETCH_HEAD"])
        .stdin(Stdio::null())
        .output()
        .map_err(|err| BackendError::Git(format!("git merge-base failed: {err}")))?;
    if !ancestry.status.success() {
        return Err(BackendError::WorkspaceDiverged(
            "The fetched default branch does not contain the offered base commit.".to_owned(),
        ));
    }

    let merge_out = isolated_git_command(git_home, &[])
        .current_dir(checkout)
        .args(["merge", "--no-commit", "--no-ff", base_sha])
        .stdin(Stdio::null())
        .output()
        .map_err(|err| BackendError::Git(format!("git merge failed: {err}")))?;
    if !merge_out.status.success() {
        // Only tolerate a non-zero merge exit when git recorded actual unmerged conflict entries
        // in the index; fail closed on any other git error.
        let unmerged = isolated_git_command(git_home, &[])
            .current_dir(checkout)
            .args(["ls-files", "-u"])
            .stdin(Stdio::null())
            .output()
            .map_err(|err| BackendError::Git(format!("git ls-files -u failed: {err}")))?;
        if !unmerged.status.success() || unmerged.stdout.iter().all(u8::is_ascii_whitespace) {
            let stderr = String::from_utf8_lossy(&merge_out.stderr);
            return Err(BackendError::Git(format!(
                "git merge default branch failed without conflict entries: {}",
                stderr.trim()
            )));
        }
    }
    let merge_head = isolated_git_command(git_home, &[])
        .current_dir(checkout)
        .args(["rev-parse", "--verify", "MERGE_HEAD"])
        .stdin(Stdio::null())
        .output()
        .map_err(|err| BackendError::Git(format!("git rev-parse MERGE_HEAD failed: {err}")))?;
    if !merge_head.status.success() {
        return Err(BackendError::WorkspaceDiverged(
            "Git did not prepare an active merge for the offered base commit.".to_owned(),
        ));
    }
    Ok(String::from_utf8_lossy(&merge_head.stdout)
        .trim()
        .to_owned())
}

/// Copies `refs/heads/<branch_name>` from `<session>/checkout` into `<session>/push.git` via
/// reduced-trust `gix` (`git::copy_new_objects`, never invoking host `git` on `<session>/checkout`),
/// then computes the exact tree diff `base_commit..head` strictly inside the trusted
/// `<session>/push.git` bare repository, failing closed on any diff error or escaping symlink.
fn copy_and_diff_branch_blocking(
    req: CopyAndDiffRequest,
) -> Result<CopiedBranchDiff, BackendError> {
    let copied = git::copy_new_objects(
        &req.paths,
        &req.branch_name,
        &req.base_commit,
        PushLimits::default(),
    )
    .map_err(|err| BackendError::Git(err.to_string()))?;

    let changed_files = diff_push_repo_blocking(
        &req.paths.push_repo,
        &req.base_commit,
        &copied.head,
        &req.git_home,
    )?;

    let inherited_workflow_paths = match req.inherited_merge_sha.as_deref() {
        Some(merge_sha) => inherited_workflow_paths_blocking(
            &req.paths.push_repo,
            merge_sha,
            &copied.head,
            &changed_files,
            &req.git_home,
        )?,
        None => BTreeSet::new(),
    };

    Ok(CopiedBranchDiff {
        head_sha: copied.head,
        changed_files,
        inherited_workflow_paths,
    })
}

/// Identifies `.github/workflows/**` paths in `changed_files` that are byte-for-byte identical
/// between the verified `merge_sha` (fetched from the default branch before container start) and
/// `head_sha` inside the trusted `<session>/push.git` bare repo, only after verifying `merge_sha`
/// is an ancestor of `head_sha`.
fn inherited_workflow_paths_blocking(
    push_repo: &Path,
    merge_sha: &str,
    head_sha: &str,
    changed_files: &[GitChangedFile],
    git_home: &Path,
) -> Result<BTreeSet<String>, BackendError> {
    let workflow_candidates: Vec<String> = changed_files
        .iter()
        .filter_map(|file| {
            let rel = normalize_checkout_relative_path(&file.path).ok()?;
            is_workflow_repo_path(&rel).then(|| rel.join("/").to_ascii_lowercase())
        })
        .collect();
    if workflow_candidates.is_empty() {
        return Ok(BTreeSet::new());
    }

    prepare_isolated_git_home(git_home)?;
    let ancestor = isolated_git_command(git_home, &[("protocol.allow", OsStr::new("never"))])
        .current_dir(push_repo)
        .arg("--git-dir")
        .arg(push_repo)
        .args(["merge-base", "--is-ancestor", merge_sha, head_sha])
        .stdin(Stdio::null())
        .output()
        .map_err(|err| BackendError::Git(format!("git merge-base on push.git failed: {err}")))?;
    if !ancestor.status.success() {
        return Ok(BTreeSet::new());
    }

    let from_merge = diff_push_repo_blocking(push_repo, merge_sha, head_sha, git_home)?;
    let modified_since_merge: BTreeSet<String> = from_merge
        .iter()
        .filter_map(|file| {
            normalize_checkout_relative_path(&file.path)
                .ok()
                .map(|rel| rel.join("/").to_ascii_lowercase())
        })
        .collect();

    Ok(workflow_candidates
        .into_iter()
        .filter(|path| !modified_since_merge.contains(path))
        .collect())
}

/// Computes the exact tree diff between `base_commit` and `head_sha` inside the trusted bare
/// `<session>/push.git` repository (which the agent never mounts or sees). Fails closed on any
/// non-zero git exit status, malformed diff output, or committed symlink escaping the repo root.
fn diff_push_repo_blocking(
    push_repo: &Path,
    base_commit: &str,
    head_sha: &str,
    git_home: &Path,
) -> Result<Vec<GitChangedFile>, BackendError> {
    prepare_isolated_git_home(git_home)?;

    let diff_out = isolated_git_command(git_home, &[("protocol.allow", OsStr::new("never"))])
        .current_dir(push_repo)
        .arg("--git-dir")
        .arg(push_repo)
        .args([
            "diff-tree",
            "-r",
            "--no-commit-id",
            "--raw",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "-z",
            base_commit,
            head_sha,
        ])
        .stdin(Stdio::null())
        .output()
        .map_err(|err| BackendError::Git(format!("git diff-tree on push.git failed: {err}")))?;
    if !diff_out.status.success() {
        let stderr = String::from_utf8_lossy(&diff_out.stderr);
        return Err(BackendError::Git(format!(
            "git diff-tree on push.git failed: {}",
            stderr.trim()
        )));
    }

    let raw = diff_out
        .stdout
        .strip_suffix(b"\0")
        .unwrap_or(&diff_out.stdout);
    if raw.is_empty() {
        return Ok(Vec::new());
    }

    let mut gix_push: Option<gix::Repository> = None;
    let mut changed: HashMap<String, String> = HashMap::new();
    let mut parts = raw.split(|&b| b == 0);
    while let Some(meta_bytes) = parts.next() {
        let Some(path_bytes) = parts.next() else {
            return Err(BackendError::Git(
                "malformed git diff-tree --raw -z output: missing path".to_owned(),
            ));
        };
        let meta = std::str::from_utf8(meta_bytes).map_err(|_| {
            BackendError::Git("malformed git diff-tree --raw -z header (non-UTF-8)".to_owned())
        })?;
        let Some(rest) = meta.strip_prefix(':') else {
            return Err(BackendError::Git(format!(
                "malformed git diff-tree --raw header: {meta:?}"
            )));
        };
        let fields: Vec<&str> = rest.split_whitespace().collect();
        if fields.len() != 5 {
            return Err(BackendError::Git(format!(
                "malformed git diff-tree --raw header fields: {meta:?}"
            )));
        }
        let new_mode = fields[1];
        let new_oid_hex = fields[3];
        let status = fields[4].to_owned();
        let path = String::from_utf8_lossy(path_bytes).into_owned();

        // Validate any added or modified symlink target directly from the verified blob in
        // `<session>/push.git` so escaping symlinks in committed trees are blocked even if absent
        // from the worktree.
        if new_mode == "120000" {
            let repo = match gix_push.as_ref() {
                Some(repo) => repo,
                None => {
                    let opened = gix::open::Options::isolated()
                        .open(push_repo)
                        .map_err(|err| {
                            BackendError::Git(format!("could not open push.git: {err}"))
                        })?;
                    gix_push.insert(opened)
                }
            };
            let oid = gix::ObjectId::from_hex(new_oid_hex.as_bytes()).map_err(|_| {
                BackendError::Git(format!("invalid symlink blob oid {new_oid_hex:?}"))
            })?;
            let obj = repo.find_object(oid).map_err(|err| {
                BackendError::Git(format!("could not read symlink blob {oid}: {err}"))
            })?;
            validate_committed_symlink_target(&path, &obj.data)
                .map_err(BackendError::ForbiddenPathModified)?;
        }

        changed.insert(path, status);
    }

    let mut list: Vec<GitChangedFile> = changed
        .into_iter()
        .map(|(path, status)| GitChangedFile { path, status })
        .collect();
    list.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(list)
}

fn validate_committed_symlink_target(link_path: &str, target_bytes: &[u8]) -> Result<(), String> {
    let target = std::str::from_utf8(target_bytes)
        .map_err(|_| format!("committed symlink {link_path:?} has non-UTF-8 target"))?;
    if target.is_empty() || target.contains('\0') {
        return Err(format!(
            "committed symlink {link_path:?} has empty or NUL target"
        ));
    }
    if target.starts_with('/') || target.starts_with('\\') {
        return Err(format!(
            "committed symlink {link_path:?} points to absolute path {target:?}"
        ));
    }
    for comp in Path::new(target).components() {
        if matches!(comp, Component::Prefix(_) | Component::RootDir) {
            return Err(format!(
                "committed symlink {link_path:?} points to absolute/drive path {target:?}"
            ));
        }
    }
    let rel_segments = normalize_checkout_relative_path(link_path)?;
    let mut depth: isize = rel_segments.len().saturating_sub(1) as isize;
    for seg in target.replace('\\', "/").split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                depth -= 1;
                if depth < 0 {
                    return Err(format!(
                        "committed symlink {link_path:?} target {target:?} escapes repository root"
                    ));
                }
            }
            other if other.contains(':') => {
                return Err(format!(
                    "committed symlink {link_path:?} target {target:?} contains drive prefix"
                ));
            }
            _ => {
                depth += 1;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
