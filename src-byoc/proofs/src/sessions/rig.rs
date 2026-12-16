//! The session rig: one session in its own session container from the session image, driven
//! through the runner's adapter as the runner drives its sessions, with handlers that record what
//! the session asked of the runner. A rig that's dropped without [`SessionRig::stop`], as when its
//! proof fails or panics, still removes its container and its session's directory.

use std::{
    fs, io,
    path::Path,
    sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock},
    time::{Duration, Instant},
};

use async_trait::async_trait;
use copilot_sdk::{
    Client, EventSubscription, SessionEvent,
    hooks::{HookEvent, HookOutput, SessionHooks},
    session::Session,
    subscription::RecvErrorKind,
};
use factory_runner::{
    capacity::GIB,
    engine::{ContainerSpec, Engine, EngineError, EngineKind, ExecOutput, host_user},
    factory_tools::{
        FactoryTool, ForwardError, Question, QuestionError, QuestionSink, ToolForwarder,
    },
    gate::{LoadoutHooks, PinnedTool, ToolGate},
    paths::{PathError, session_paths},
    policy::{Role, WriteScope},
    protocol::{ToolCallOutcome, ToolCallResult},
    session::{
        LoadoutSpec, SessionPlan, SessionPlanError, SessionSpec, ShimToolSpec,
        adapter::{self, AdapterError, Handlers, READY_WITHIN, RuntimeAddress},
        plan_session,
    },
    settings::{Settings, SettingsError},
    token::{SecretToken, TokenError, TokenReason, TokenSource, connection_token},
};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::{
    runtime::{Handle, RuntimeFlavor},
    sync::watch,
    time::{sleep, timeout},
};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{COLOR, any_file_holds, turn_ended_since};
use crate::{
    context::ProofContext,
    device_flow::{FlowError, Grant},
};

/// Every rig's workspace has these two files, besides its proof's own.
const README: &str = "# Proof workspace\n\nA throwaway workspace for one of the BYOC runner's \
                      proofs.\n";
const AGENTS: &str = "# Agent instructions\n\nThis workspace exists for one of the BYOC runner's \
                      proofs. Do what each prompt asks, step by step, with the tools it names.\n";
/// Where the workspace is mounted in the session container.
const WORKSPACE: &str = "/workspace";
/// Appended to each session's system message.
const INSTRUCTIONS: &str = "This session runs one of the BYOC runner's proofs, in a throwaway \
                            workspace.";
/// The longest that a session's disconnect, or its client's stop, may take.
const DISCONNECT_WITHIN: Duration = Duration::from_secs(10);
/// How often a wait checks again.
const POLL: Duration = Duration::from_millis(250);
/// How long Proof 3's hanging hooks hang.
const HANG: Duration = Duration::from_secs(10 * 60);

/// Why a rig, or a proof that drives one, couldn't go on. The message never holds a secret.
#[derive(Debug, Error)]
pub enum RigError {
    #[error("the run has no container engine")]
    NoEngine,
    #[error("the run has no Copilot grant")]
    NoGrant,
    #[error("the session container isn't running")]
    NotRunning,
    #[error("the rig has no session")]
    NoSession,
    #[error("could not write the session's files: {0}")]
    Files(#[from] io::Error),
    #[error(transparent)]
    Paths(#[from] PathError),
    #[error(transparent)]
    Settings(#[from] SettingsError),
    #[error(transparent)]
    Engine(#[from] EngineError),
    #[error(transparent)]
    Plan(#[from] SessionPlanError),
    #[error(transparent)]
    Adapter(#[from] AdapterError),
    #[error(transparent)]
    Sdk(#[from] copilot_sdk::Error),
    #[error("could not refresh the run's grant: {0}")]
    Refresh(#[from] FlowError),
    #[error("could not reach GitHub: {0}")]
    GitHub(String),
    #[error("could not make the workspace a git repository: {0}")]
    Repository(String),
    /// Something that the proof waited for didn't happen in time.
    #[error("{0}")]
    Timeout(String),
}

/// What a rig's session gets, besides what every session gets.
pub struct RigSetup {
    pub role: Role,
    pub write_scope: WriteScope,
    /// Files for the workspace, by their paths in it, besides its `README.md` and `AGENTS.md`.
    pub workspace: Vec<(&'static str, String)>,
    /// Files for the loadout, by their paths in it.
    pub loadout: Vec<(&'static str, String)>,
    pub shim_tools: Vec<ShimToolSpec>,
    pub pinned: Vec<PinnedTool>,
    /// A hook that fails on one tool, around the loadout's hooks.
    pub fault: Option<HookFault>,
    /// The seconds that the session's Copilot tokens are declared to last, instead of the
    /// grant's.
    pub token_lifetime: Option<u32>,
    /// Secrets besides the Copilot tokens that [`SessionRig::stop`] looks for under the Copilot
    /// home. They're remembered as the run's secrets.
    pub secrets: Vec<Zeroizing<String>>,
    /// Whether the runtime discovers the workspace's own configuration, which the runner turns
    /// off. Only Proof 1's control turns it on.
    pub config_discovery: bool,
    /// Tools that the runtime may offer besides the plan's, by their names in its available
    /// tools.
    pub extra_tools: Vec<String>,
    /// The grant whose token the session gets, instead of the run's: Proof 10's second grant.
    pub grant: Option<Grant>,
}

impl RigSetup {
    /// An implementer, with nothing more.
    pub fn implementer() -> RigSetup {
        RigSetup {
            role: Role::Implementer,
            write_scope: WriteScope::default(),
            workspace: Vec::new(),
            loadout: Vec::new(),
            shim_tools: Vec::new(),
            pinned: Vec::new(),
            fault: None,
            token_lifetime: None,
            secrets: Vec::new(),
            config_discovery: false,
            extra_tools: Vec::new(),
            grant: None,
        }
    }
}

/// A tool that the session's runtime lists.
#[derive(Debug, Clone)]
pub struct ListedTool {
    pub name: String,
    /// For an MCP tool, its server.
    pub mcp_server: Option<String>,
}

/// What [`SessionRig::stop`] found under the session's Copilot home, once its container was gone.
/// `None` when the home couldn't be scanned.
#[derive(Debug, Clone, Copy)]
pub struct Stopped {
    /// A Copilot token that the session got is in a file.
    pub token_in_copilot_home: Option<bool>,
    /// One of the setup's other secrets is in a file.
    pub secret_in_copilot_home: Option<bool>,
}

/// One session in its own session container, with the runner's adapter between them.
pub struct SessionRig<'a> {
    ctx: &'a ProofContext,
    engine: &'a Engine,
    spec: ContainerSpec,
    plan: SessionPlan,
    handlers: Handlers,
    pub forwarder: Arc<RecordingForwarder>,
    pub questions: Arc<ScriptedQuestions>,
    pub tokens: Arc<GrantTokens>,
    pub hooks: Arc<RecordingHooks>,
    secrets: Vec<Zeroizing<String>>,
    /// Every event of the session, in both containers when it was resumed, except the streamed
    /// deltas.
    events: Arc<EventLog>,
    container: Option<String>,
    client: Option<Client>,
    session: Option<Arc<Session>>,
    /// How many events there were when the last prompt was sent.
    mark: usize,
    /// Whether `stop` has removed everything.
    stopped: bool,
}

impl<'a> SessionRig<'a> {
    /// Starts a container for a new session, connects to its runtime, and creates the session.
    pub async fn start(ctx: &'a ProofContext, setup: RigSetup) -> Result<SessionRig<'a>, RigError> {
        let mut rig = SessionRig::boot(ctx, setup).await?;
        rig.create().await?;
        Ok(rig)
    }

    /// Writes a new session's directories and files under the runner's data directory, starts
    /// its container from the session image, and connects to its runtime. It doesn't create the
    /// session.
    pub async fn boot(ctx: &'a ProofContext, setup: RigSetup) -> Result<SessionRig<'a>, RigError> {
        let engine = ctx.engine.as_ref().ok_or(RigError::NoEngine)?;
        let image = session_image(ctx, engine).await?;
        let settings = Settings::load(&ctx.data)?;
        let session_id = Uuid::new_v4().to_string();
        let user = host_user();
        let spec = ContainerSpec {
            // A proof run's own runner ID, so that a container it leaves behind is recognizable.
            runner_id: format!("byoc-proofs-{}", Uuid::new_v4()),
            session_id: session_id.clone(),
            lease_id: Uuid::new_v4().to_string(),
            epoch: 1,
            image,
            paths: session_paths(&ctx.data, &session_id)?,
            cpus: settings.cpus(),
            memory_bytes: u64::from(settings.memory_gib()) * GIB,
            connection_token: connection_token(),
            keep_id: user.is_some() && engine.kind() == EngineKind::Podman && engine.is_rootless(),
            user,
        };
        ctx.secrets.remember(&spec.connection_token);
        for secret in &setup.secrets {
            ctx.secrets.remember(secret);
        }
        let mut plan = plan_session(&SessionSpec {
            session_id,
            role: setup.role,
            model: ctx.model.clone(),
            reasoning_effort: None,
            instructions: INSTRUCTIONS.to_owned(),
            loadout: LoadoutSpec {
                shim_tools: setup.shim_tools,
                ..LoadoutSpec::default()
            },
        })?;
        plan.config_discovery = setup.config_discovery;
        plan.available_tools.extend(setup.extra_tools);
        let client_tools = plan.all_client_tool_names();
        let gate = Arc::new(RwLock::new(ToolGate::new(
            setup.role,
            client_tools,
            setup.pinned,
        )));
        let loadout_hooks = LoadoutHooks {
            gate: Arc::clone(&gate),
        };
        let inner: Arc<dyn SessionHooks> = match setup.fault {
            Some(fault) => Arc::new(FaultyHooks {
                inner: loadout_hooks,
                fault,
            }),
            None => Arc::new(loadout_hooks),
        };
        let forwarder = Arc::new(RecordingForwarder::default());
        let questions = Arc::new(ScriptedQuestions::new(COLOR));
        let grant = setup.grant.map_or_else(
            || Arc::clone(&ctx.grant),
            |grant| Arc::new(RwLock::new(Some(grant))),
        );
        let tokens = Arc::new(GrantTokens::new(grant, setup.token_lifetime));
        let hooks = Arc::new(RecordingHooks::new(inner));
        let handlers = Handlers {
            role: setup.role,
            write_scope: setup.write_scope,
            forwarder: forwarder.clone(),
            questions: questions.clone(),
            tokens: tokens.clone(),
            gate,
            hooks: Some(hooks.clone()),
        };
        let mut rig = SessionRig {
            ctx,
            engine,
            spec,
            plan,
            handlers,
            forwarder,
            questions,
            tokens,
            hooks,
            secrets: setup.secrets,
            events: Arc::default(),
            container: None,
            client: None,
            session: None,
            mark: 0,
            stopped: false,
        };
        // From here on, dropping the rig removes what it made.
        rig.write_files(&setup.workspace, &setup.loadout)?;
        rig.start_container().await?;
        rig.init_repository().await?;
        Ok(rig)
    }

    /// Creates the session, which fails with [`AdapterError::ToolsRefused`] when its tools don't
    /// match the loadout's pins.
    pub async fn create(&mut self) -> Result<(), RigError> {
        let client = self.client.as_ref().ok_or(RigError::NotRunning)?;
        let session = adapter::create(client, &self.plan, &self.handlers).await?;
        self.attach(session);
        Ok(())
    }

    /// The session ID that the runner chose.
    pub fn session_id(&self) -> &str {
        &self.plan.session_id
    }

    pub fn session(&self) -> Result<&Arc<Session>, RigError> {
        self.session.as_ref().ok_or(RigError::NoSession)
    }

    /// The session's tool gate.
    pub fn gate(&self) -> &RwLock<ToolGate> {
        &self.handlers.gate
    }

    /// The tools that the session's runtime lists now.
    pub async fn tools(&self) -> Result<Vec<ListedTool>, RigError> {
        let tools = self.session()?.rpc().tools();
        let mut current = tools.get_current_metadata().await?;
        if current.tools.is_none() {
            tools.initialize_and_validate().await?;
            current = tools.get_current_metadata().await?;
        }
        Ok(current
            .tools
            .unwrap_or_default()
            .into_iter()
            .map(|tool| ListedTool {
                name: tool.name,
                mcp_server: tool.mcp_server_name,
            })
            .collect())
    }

    /// Sends `prompt` to the session.
    pub async fn send(&mut self, prompt: &str) -> Result<(), RigError> {
        let sent_after = self.events().len();
        self.mark = sent_after;
        self.session()?.send(prompt).await?;
        Ok(())
    }

    /// How many events there were when the last prompt was sent.
    pub fn mark(&self) -> usize {
        self.mark
    }

    /// The session's events so far, except the streamed deltas.
    pub fn events(&self) -> MutexGuard<'_, Vec<SessionEvent>> {
        lock(&self.events.events)
    }

    /// Whether the event recorder fell behind and dropped events since the `mark`th: an
    /// observation that rests on an event's absence is unknown then.
    pub fn lagged_since(&self, mark: usize) -> bool {
        lock(&self.events.dropped_at).is_some_and(|at| at >= mark)
    }

    /// Waits for the last prompt's turn to end.
    pub async fn wait_idle(&self, within: Duration) -> Result<(), RigError> {
        if wait_for(within, || turn_ended_since(&self.events(), self.mark)).await {
            Ok(())
        } else {
            Err(RigError::Timeout(format!(
                "the turn didn't end within {} seconds",
                within.as_secs()
            )))
        }
    }

    /// Runs `argv` in the session container.
    pub async fn exec(&self, argv: &[&str]) -> Result<ExecOutput, RigError> {
        let container = self.container.as_deref().ok_or(RigError::NotRunning)?;
        Ok(self.engine.exec(container, argv).await?)
    }

    /// Parks the session: disconnects it, which keeps its state, then stops and removes its
    /// container. Its directories stay.
    pub async fn park(&mut self) -> Result<(), RigError> {
        let session = self.session.take().ok_or(RigError::NoSession)?;
        session.disconnect().await?;
        drop(session);
        self.stop_client().await;
        if let Some(container) = &self.container {
            self.engine.stop_and_remove(container).await?;
        }
        self.container = None;
        Ok(())
    }

    /// Resumes the parked session in a new container on the same directories, with a new
    /// connection token.
    pub async fn resume(&mut self) -> Result<(), RigError> {
        self.spec.connection_token = connection_token();
        self.ctx.secrets.remember(&self.spec.connection_token);
        self.start_container().await?;
        let client = self.client.as_ref().ok_or(RigError::NotRunning)?;
        let session = adapter::resume(client, &self.plan, &self.handlers).await?;
        self.attach(session);
        Ok(())
    }

    /// Disconnects the session, removes its container, looks for the session's secrets under its
    /// Copilot home, and removes its directories.
    pub async fn stop(mut self) -> Stopped {
        self.questions.release();
        if let Some(session) = self.session.take() {
            let _ = timeout(DISCONNECT_WITHIN, session.disconnect()).await;
        }
        self.stop_client().await;
        if let Some(container) = self.container.take()
            && let Err(error) = self.engine.stop_and_remove(&container).await
        {
            self.left_behind(&container, &error.to_string());
        }
        let home = &self.spec.paths.copilot_home;
        let stopped = Stopped {
            token_in_copilot_home: holds_any(home, &self.tokens.issued()),
            secret_in_copilot_home: holds_any(home, &self.secrets),
        };
        self.remove_files();
        self.stopped = true;
        stopped
    }

    fn write_files(
        &self,
        workspace: &[(&str, String)],
        loadout: &[(&str, String)],
    ) -> io::Result<()> {
        let paths = &self.spec.paths;
        for dir in [&paths.checkout, &paths.loadout, &paths.copilot_home] {
            fs::create_dir_all(dir)?;
        }
        for (path, content) in [("README.md", README), ("AGENTS.md", AGENTS)] {
            write_file(&paths.checkout, path, content)?;
        }
        for (path, content) in workspace {
            write_file(&paths.checkout, path, content)?;
        }
        for (path, content) in loadout {
            write_file(&paths.loadout, path, content)?;
        }
        Ok(())
    }

    async fn start_container(&mut self) -> Result<(), RigError> {
        let started = self.engine.start(&self.spec).await?;
        self.container = Some(started.id);
        let address = RuntimeAddress {
            port: started.port,
            connection_token: self.spec.connection_token.clone(),
        };
        self.client = Some(adapter::connect(&address, READY_WITHIN).await?);
        Ok(())
    }

    /// Makes the workspace a git repository with its files committed, as a production checkout is
    /// a clone. git runs in the container, as the session's user, with the session image's own
    /// configuration, which trusts the workspace whoever owns its mount.
    async fn init_repository(&self) -> Result<(), RigError> {
        let commit = [
            "-c",
            "user.name=byoc-proofs",
            "-c",
            "user.email=byoc-proofs@invalid",
            "commit",
            "-q",
            "-m",
            "The proof's workspace",
        ];
        for command in [&["init", "-q"][..], &["add", "-A"], &commit] {
            let mut argv = vec!["git", "-C", WORKSPACE];
            argv.extend_from_slice(command);
            let output = self.exec(&argv).await?;
            if output.exit_code != 0 {
                return Err(RigError::Repository(format!(
                    "`git {}` exited with {}: {}",
                    command.join(" "),
                    output.exit_code,
                    output.stderr.trim()
                )));
            }
        }
        Ok(())
    }

    /// Keeps `session`, and records its events from now on. The adapter's tools watcher
    /// subscribed before the session started, so the runtime's startup events aren't kept for
    /// this subscription.
    fn attach(&mut self, session: Arc<Session>) {
        tokio::spawn(record(session.subscribe(), Arc::clone(&self.events)));
        self.session = Some(session);
    }

    async fn stop_client(&mut self) {
        if let Some(client) = self.client.take()
            && timeout(DISCONNECT_WITHIN, client.stop()).await.is_err()
        {
            client.force_stop();
        }
    }

    fn remove_files(&self) {
        let root = &self.spec.paths.root;
        match fs::remove_dir_all(root) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => (self.ctx.log)(&format!("Could not remove {}: {error}", root.display())),
        }
    }

    fn left_behind(&self, container: &str, why: &str) {
        (self.ctx.log)(&format!(
            "The session container {container} was left behind ({why}). Its runner label is {}.",
            self.spec.runner_id
        ));
    }
}

impl Drop for SessionRig<'_> {
    /// Removes the container and the session's directory, when `stop` didn't. The engine's API
    /// is async, so this blocks on it, which tokio allows only on its multi-threaded runtime.
    fn drop(&mut self) {
        if self.stopped {
            return;
        }
        self.questions.release();
        self.session = None;
        if let Some(client) = self.client.take() {
            client.force_stop();
        }
        if let Some(container) = self.container.take()
            && let Err(why) = remove_now(self.engine, &container)
        {
            self.left_behind(&container, &why);
        }
        self.remove_files();
    }
}

/// Stops and removes `container` where nothing can be awaited, as in a `Drop`: it blocks on the
/// engine, which tokio allows only on its multi-threaded runtime.
pub fn remove_now(engine: &Engine, container: &str) -> Result<(), String> {
    match Handle::try_current() {
        Ok(runtime) if runtime.runtime_flavor() == RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(|| runtime.block_on(engine.stop_and_remove(container)))
                .map_err(|error| error.to_string())
        }
        _ => Err("no multi-threaded tokio runtime could remove it".to_owned()),
    }
}

/// The session image's tag, once the engine has the image and the runner's network. The run's
/// first rig or proof container builds or finds them, and the others reuse its tag.
pub async fn session_image(ctx: &ProofContext, engine: &Engine) -> Result<String, EngineError> {
    let tag = ctx
        .session_image
        .get_or_try_init(|| async {
            engine.ensure_network().await?;
            engine.ensure_image(&*ctx.log).await
        })
        .await?;
    Ok(tag.clone())
}

/// Writes `content` to `path` under `root`, with the directories it needs.
fn write_file(root: &Path, path: &str, content: &str) -> io::Result<()> {
    let path = root.join(path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, content)
}

/// Whether any file under `dir` holds any of `values`. `None` when it couldn't be scanned.
fn holds_any(dir: &Path, values: &[Zeroizing<String>]) -> Option<bool> {
    let values: Vec<&str> = values.iter().map(|value| value.as_str()).collect();
    any_file_holds(dir, &values).ok()
}

/// A session's events, and how many had been recorded when the recorder last fell behind and
/// dropped some.
#[derive(Default)]
struct EventLog {
    events: Mutex<Vec<SessionEvent>>,
    dropped_at: Mutex<Option<usize>>,
}

/// Appends the session's events to `log` until the session ends.
async fn record(mut events: EventSubscription, log: Arc<EventLog>) {
    loop {
        match events.recv().await {
            // The streamed deltas would only fill memory.
            Ok(event) if event.event_type.ends_with("_delta") => {}
            Ok(event) => lock(&log.events).push(event),
            Err(error) if matches!(error.kind(), RecvErrorKind::Lagged(_)) => {
                let recorded = lock(&log.events).len();
                *lock(&log.dropped_at) = Some(recorded);
            }
            Err(_) => return,
        }
    }
}

/// Checks `done` every 250 ms until it holds, for up to `within`, and tells whether it held.
pub async fn wait_for(within: Duration, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + within;
    loop {
        if done() {
            return true;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return false;
        }
        sleep(left.min(POLL)).await;
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Answers the `software-factory` tools' calls as the factory would, and records them.
#[derive(Default)]
pub struct RecordingForwarder {
    calls: Mutex<Vec<(FactoryTool, Value, Instant)>>,
}

impl RecordingForwarder {
    /// Whether the session called `tool`.
    pub fn called(&self, tool: FactoryTool) -> bool {
        lock(&self.calls).iter().any(|(called, ..)| *called == tool)
    }

    /// The last status that `report_progress` reported, and when.
    pub fn progress(&self) -> Option<(String, Instant)> {
        lock(&self.calls)
            .iter()
            .rev()
            .find(|(tool, ..)| *tool == FactoryTool::ReportProgress)
            .map(|(_, input, at)| (input["status"].as_str().unwrap_or_default().to_owned(), *at))
    }
}

#[async_trait]
impl ToolForwarder for RecordingForwarder {
    async fn call_tool(
        &self,
        _session_id: &str,
        call_id: &str,
        tool_name: &str,
        input: Value,
    ) -> Result<ToolCallResult, ForwardError> {
        if let Some(tool) = FactoryTool::from_name(tool_name) {
            lock(&self.calls).push((tool, input, Instant::now()));
            let content = match tool {
                FactoryTool::GetRunContext => json!({
                    "parentIssue": {
                        "title": "Prove the BYOC runner",
                        "body": "A throwaway run for one of the BYOC runner's proofs.",
                    },
                    "planSummary": "Do what the prompt asks, step by step.",
                    "piece": {
                        "scope": "The proof's workspace.",
                        "acceptanceChecks": ["The prompt's steps are done."],
                    },
                }),
                _ => json!({"accepted": true}),
            };
            return Ok(ToolCallResult {
                call_id: call_id.to_owned(),
                outcome: ToolCallOutcome::Ok,
                code: None,
                message: None,
                content: Some(content),
                structured_content: None,
                result_blob: None,
            });
        }
        if tool_name == "echo" {
            let text = input["text"].as_str().unwrap_or_default().to_owned();
            return Ok(ToolCallResult {
                call_id: call_id.to_owned(),
                outcome: ToolCallOutcome::Ok,
                code: None,
                message: None,
                content: Some(json!([{"type": "text", "text": text}])),
                structured_content: None,
                result_blob: None,
            });
        }
        Ok(ToolCallResult {
            call_id: call_id.to_owned(),
            outcome: ToolCallOutcome::Refused,
            code: Some("TOOL_NOT_ALLOWED".to_owned()),
            message: Some(format!("unexpected tool {tool_name:?}")),
            content: None,
            structured_content: None,
            result_blob: None,
        })
    }
}

/// The requester, scripted: it answers every question with one answer, at once or, while it's
/// held, once it's released.
pub struct ScriptedQuestions {
    answer: &'static str,
    held: watch::Sender<bool>,
    asked: Mutex<Vec<Asked>>,
}

/// A question that the session asked.
#[derive(Debug, Clone)]
pub struct Asked {
    pub question: Question,
    /// Whether the answer went back to the session.
    pub answered: bool,
}

impl ScriptedQuestions {
    fn new(answer: &'static str) -> ScriptedQuestions {
        ScriptedQuestions {
            answer,
            held: watch::Sender::new(false),
            asked: Mutex::default(),
        }
    }

    /// Holds the answers back until [`Self::release`].
    pub fn hold(&self) {
        self.held.send_replace(true);
    }

    pub fn release(&self) {
        self.held.send_replace(false);
    }

    pub fn asked(&self) -> Vec<Asked> {
        lock(&self.asked).clone()
    }
}

#[async_trait]
impl QuestionSink for ScriptedQuestions {
    async fn ask(&self, question: Question) -> Result<String, QuestionError> {
        let index = {
            let mut asked = lock(&self.asked);
            asked.push(Asked {
                question,
                answered: false,
            });
            asked.len() - 1
        };
        self.held
            .subscribe()
            .wait_for(|held| !held)
            .await
            .map_err(|_| QuestionError("the scripted requester is gone".to_owned()))?;
        lock(&self.asked)[index].answered = true;
        Ok(self.answer.to_owned())
    }
}

/// Gives a session the run's grant's token, as it is at each call, and records each call.
pub struct GrantTokens {
    grant: Arc<RwLock<Option<Grant>>>,
    lifetime: Option<u32>,
    calls: Mutex<Vec<TokenCall>>,
}

/// A call of a session's token provider.
#[derive(Clone)]
pub struct TokenCall {
    pub reason: TokenReason,
    pub at: Instant,
    token: Zeroizing<String>,
}

impl TokenCall {
    /// Whether the call got `token`.
    pub fn gave(&self, token: &str) -> bool {
        self.token.as_str() == token
    }
}

impl GrantTokens {
    fn new(grant: Arc<RwLock<Option<Grant>>>, lifetime: Option<u32>) -> GrantTokens {
        GrantTokens {
            grant,
            lifetime,
            calls: Mutex::default(),
        }
    }

    pub fn calls(&self) -> Vec<TokenCall> {
        lock(&self.calls).clone()
    }

    /// Whether the session's runtime asked for a token for `reason`.
    pub fn asked_for(&self, reason: TokenReason) -> bool {
        lock(&self.calls).iter().any(|call| call.reason == reason)
    }

    /// Every token that the session got.
    fn issued(&self) -> Vec<Zeroizing<String>> {
        lock(&self.calls)
            .iter()
            .map(|call| call.token.clone())
            .collect()
    }
}

#[async_trait]
impl TokenSource for GrantTokens {
    async fn copilot_token(
        &self,
        _session_id: &str,
        reason: TokenReason,
    ) -> Result<SecretToken, TokenError> {
        let grant = self
            .grant
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
            .ok_or_else(|| TokenError("the run has no grant".to_owned()))?;
        let token = grant.access.expose();
        lock(&self.calls).push(TokenCall {
            reason,
            at: Instant::now(),
            token: Zeroizing::new(token.to_owned()),
        });
        let lifetime = self.lifetime.unwrap_or(grant.access.expires_in_secs);
        Ok(SecretToken::new(token.to_owned(), lifetime))
    }
}

/// Records each `PreToolUse` hook, then lets the session's own hooks decide.
pub struct RecordingHooks {
    inner: Arc<dyn SessionHooks>,
    pre_tool_uses: Mutex<Vec<(String, Instant)>>,
}

impl RecordingHooks {
    fn new(inner: Arc<dyn SessionHooks>) -> RecordingHooks {
        RecordingHooks {
            inner,
            pre_tool_uses: Mutex::default(),
        }
    }

    /// Each `PreToolUse` hook's tool, and when the hook came.
    pub fn pre_tool_uses(&self) -> Vec<(String, Instant)> {
        lock(&self.pre_tool_uses).clone()
    }
}

#[async_trait]
impl SessionHooks for RecordingHooks {
    async fn on_hook(&self, event: HookEvent) -> HookOutput {
        if let HookEvent::PreToolUse { input, .. } = &event {
            lock(&self.pre_tool_uses).push((input.tool_name.clone(), Instant::now()));
        }
        self.inner.on_hook(event).await
    }
}

/// How Proof 3's hooks fail.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FaultKind {
    Panic,
    /// Sleeps for 10 minutes.
    Hang,
}

/// A `PreToolUse` hook that fails for `tool`.
#[derive(Debug, Clone, Copy)]
pub struct HookFault {
    pub tool: &'static str,
    pub kind: FaultKind,
}

/// Proof 3's hooks: the loadout's hooks on the session's gate, except that a `PreToolUse` hook
/// for the fault's tool fails first.
pub struct FaultyHooks {
    inner: LoadoutHooks,
    fault: HookFault,
}

#[async_trait]
impl SessionHooks for FaultyHooks {
    async fn on_hook(&self, event: HookEvent) -> HookOutput {
        if let HookEvent::PreToolUse { input, .. } = &event
            && input.tool_name == self.fault.tool
        {
            match self.fault.kind {
                FaultKind::Panic => {
                    panic!("Proof 3's hooks panic on {} on purpose", self.fault.tool)
                }
                FaultKind::Hang => sleep(HANG).await,
            }
        }
        self.inner.on_hook(event).await
    }
}
