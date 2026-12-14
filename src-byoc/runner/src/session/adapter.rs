//! The glue between the runner and copilot-sdk. It connects to the runtime in a session container,
//! creates and resumes sessions as their [`SessionPlan`] says, answers the sessions' callbacks, keeps
//! the tool gate's observation current, and installs refreshed tokens. Proofs 1 to 4 and 9 exercise
//! it against a real runtime.

use std::{
    sync::{Arc, RwLock, Weak},
    time::Duration,
};

use async_trait::async_trait;
use copilot_sdk::{
    Client, ClientMode, ClientOptions, CreateSessionOptions, ErrorKind, GitHubToken,
    GitHubTokenProvider, GitHubTokenProviderArgs, GitHubTokenProviderResult,
    GitHubTokenRequestReason, IndexMap, PermissionRequestData, PermissionRequestKind, RequestId,
    ResumeSessionOptions, RuntimeConnection, SessionId, SystemMessageConfig, TcpRuntimeOptions,
    Tool, ToolInvocation, ToolResult, ToolResultExpanded,
    handler::{PermissionHandler, PermissionResult, UserInputHandler, UserInputResponse},
    hooks::SessionHooks,
    rpc::{
        CurrentToolMetadata, SessionSetCredentialsParams, SettableAuthInfo, SettableTokenAuthInfo,
        SettableTokenAuthInfoType,
    },
    session::{PreparedSession, Session},
    session_events::SessionEventType,
    subscription::{EventSubscription, RecvErrorKind},
    tool::{ToolHandler, convert_mcp_call_tool_result, try_tool_parameters},
};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::time::{Instant, sleep_until, timeout_at};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{SessionPlan, SessionPlanError};
use crate::{
    factory_tools::{FactoryTool, Question, QuestionSink, QuestionSource, ToolForwarder, validate},
    gate::{Blocked, LoadoutHooks, ObservedTool, ToolGate},
    policy::{Decision, Permission, Role, WriteScope, decide_scoped, is_within_loadout},
    protocol::{ToolCallOutcome, ToolCallResult},
    token::{SecretToken, TokenReason, TokenSource},
};

/// How long [`connect`] waits for a new session container's runtime, unless told otherwise.
pub const READY_WITHIN: Duration = Duration::from_secs(60);
/// How long a new session waits for its MCP servers' pinned tools, which a server that's still
/// starting hasn't listed yet.
pub const MCP_READY_WITHIN: Duration = Duration::from_secs(30);
/// How often [`connect`] tries again.
const RETRY_EVERY: Duration = Duration::from_millis(500);
/// The engine publishes the runtime's port on the loopback address only.
const RUNTIME_HOST: &str = "127.0.0.1";
/// The host whose credentials [`install_token`] replaces.
const GITHUB_HOST: &str = "https://github.com";
/// The intention of a write that moves a file, as the pinned runtime asks for it (apply_patch's
/// `*** Move to:`). Its `fileName` is the destination, and only its file edits name the source.
/// The runtime emits this exact text, and its CLI's permission prompt recognizes a move by it.
const MOVE_INTENTION: &str = "Move and update file";

/// Where a session container's runtime listens: its port on the host's loopback address, and the
/// connection token it requires.
#[derive(Debug, Clone)]
pub struct RuntimeAddress {
    pub port: u16,
    pub connection_token: Zeroizing<String>,
}

/// What answers a session's callbacks.
#[derive(Clone)]
pub struct Handlers {
    pub role: Role,
    pub write_scope: WriteScope,
    pub forwarder: Arc<dyn ToolForwarder>,
    pub questions: Arc<dyn QuestionSink>,
    pub tokens: Arc<dyn TokenSource>,
    /// The session's tool gate, which its hooks and its permission handler read, and which
    /// [`observe_tools`] updates.
    pub gate: Arc<RwLock<ToolGate>>,
    /// The proofs' seam for replacing the session's hooks: Proof 3 installs hooks that wrap
    /// [`LoadoutHooks`] and fail. `None`, as in production, installs [`LoadoutHooks`] on
    /// [`gate`](Self::gate).
    pub hooks: Option<Arc<dyn SessionHooks>>,
}

#[derive(Debug, Error)]
pub enum AdapterError {
    /// The runtime didn't connect and answer a ping in time. `last` says why the last attempt
    /// failed.
    #[error("the Copilot runtime wasn't ready within {} seconds: {last}", .within.as_secs())]
    NotReady { within: Duration, last: String },
    /// The session plan failed pre-start validation (for example, a tampered MCP shim tool schema
    /// hash).
    #[error(transparent)]
    InvalidPlan(#[from] SessionPlanError),
    /// The runtime's tools don't match the loadout's pins, so the session was disconnected before
    /// any prompt.
    #[error("the session's tools don't match the loadout's pins: {}", describe(.0))]
    ToolsRefused(Vec<Blocked>),
    /// A writer panicked while it held the tool gate.
    #[error("the tool gate is unavailable")]
    GateUnavailable,
    #[error("the Copilot runtime didn't install the new token")]
    TokenNotInstalled,
    #[error(transparent)]
    Sdk(#[from] copilot_sdk::Error),
}

fn describe(blocked: &[Blocked]) -> String {
    let described: Vec<String> = blocked.iter().map(ToString::to_string).collect();
    described.join("; ")
}

/// Connects to the runtime at `address`, presenting its connection token, and pings it. A new
/// container's runtime takes a while to listen, so a failed attempt is retried every 500 ms until
/// `ready_within` has passed. The client never starts or looks for a local runtime.
pub async fn connect(
    address: &RuntimeAddress,
    ready_within: Duration,
) -> Result<Client, AdapterError> {
    let deadline = Instant::now() + ready_within;
    let mut last = None;
    loop {
        match timeout_at(deadline, start_client(address)).await {
            Ok(Ok(client)) => return Ok(client),
            Ok(Err(error)) => last = Some(error.to_string()),
            // The deadline cut the attempt short, so the last error still says the most.
            Err(_) => {}
        }
        if Instant::now() >= deadline {
            return Err(AdapterError::NotReady {
                within: ready_within,
                last: last.unwrap_or_else(|| "the runtime didn't answer".to_owned()),
            });
        }
        sleep_until(deadline.min(Instant::now() + RETRY_EVERY)).await;
    }
}

/// One attempt: the TCP connection, the handshake, which presents the connection token, and a
/// ping.
async fn start_client(address: &RuntimeAddress) -> Result<Client, copilot_sdk::Error> {
    let runtime = TcpRuntimeOptions {
        host: RUNTIME_HOST.to_owned(),
        port: address.port,
        connection_token: Some(address.connection_token.as_str().to_owned()),
    };
    let options =
        ClientOptions::new(ClientMode::Empty).with_runtime(RuntimeConnection::Tcp(runtime));
    let client = Client::start(options).await?;
    client.ping(None).await?;
    Ok(client)
}

/// Sets what `$plan` decides, and the callbacks that `$handlers` answer, on `$options`: a
/// `CreateSessionOptions` or a `ResumeSessionOptions`, whose builders share these names. So a
/// resumed session gets exactly what a created one does, its hooks included.
macro_rules! configure {
    ($options:expr, $plan:expr, $handlers:expr) => {{
        let plan: &SessionPlan = $plan;
        let handlers: &Handlers = $handlers;
        let definitions = client_tools(plan, handlers)?;
        let mut options = $options
            .with_working_directory(plan.working_directory)
            .with_skills(|skills| {
                skills
                    .with_enabled(true)
                    .with_directories(plan.skill_directories.iter().copied())
            })
            .with_mcp(|mcp| mcp.with_servers(IndexMap::new()))
            .with_tools(|tools| {
                tools
                    .with_definitions(definitions)
                    .with_available_tools(plan.available_tools.iter().cloned())
            })
            .with_system_message(
                SystemMessageConfig::new()
                    .with_mode("append")
                    .with_content(plan.system_append.as_str()),
            )
            .with_enable_config_discovery(plan.config_discovery)
            .with_instructions(|instructions| {
                instructions.with_skip_custom_instructions(!plan.custom_instructions)
            })
            .with_hooks(|hooks| {
                hooks.with_handlers(handlers.hooks.clone().unwrap_or_else(|| {
                    Arc::new(LoadoutHooks {
                        gate: Arc::clone(&handlers.gate),
                    })
                }))
            })
            .with_permissions(|permissions| {
                permissions.with_on_request(Arc::new(GatePermissions {
                    role: handlers.role,
                    write_scope: handlers.write_scope.clone(),
                    gate: Arc::clone(&handlers.gate),
                }))
            })
            .with_interaction(|interaction| {
                interaction.with_on_user_input_request(Arc::new(AskUser {
                    session_id: plan.session_id.clone(),
                    questions: Arc::clone(&handlers.questions),
                }))
            })
            .with_github(|github| {
                github.with_token_provider(Arc::new(SessionTokens {
                    session_id: plan.session_id.clone(),
                    tokens: Arc::clone(&handlers.tokens),
                }))
            });
        let plugin_directories: Vec<&str> = plan
            .plugin_directories
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|dir| is_within_loadout(dir))
            .collect();
        if !plugin_directories.is_empty() {
            options = options.with_plugins(|plugins| plugins.with_directories(plugin_directories));
        }
        if let Some(selected_agent) = plan
            .selected_agent
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
        {
            options = options.with_agents(|agents| {
                agents
                    .with_selected(selected_agent)
                    .with_local_discovery_only(true)
            });
        }
        options.model = plan.model.clone();
        options.inference.reasoning_effort = plan.reasoning_effort.clone();
        Ok::<_, AdapterError>(options)
    }};
}

/// Creates the session that `plan` describes, with `handlers` answering its callbacks. Before any
/// prompt, it verifies every [`super::ShimToolSpec`] schema hash and checks the runtime's tools
/// against the loadout's pins: on a mismatch, it disconnects and fails with
/// [`AdapterError::InvalidPlan`] or [`AdapterError::ToolsRefused`]. A task then observes the tools
/// again whenever the runtime updates them.
pub async fn create(
    client: &Client,
    plan: &SessionPlan,
    handlers: &Handlers,
) -> Result<Arc<Session>, AdapterError> {
    let prepared = client.prepare_session(create_options(plan, handlers)?)?;
    start_session(prepared, &handlers.gate).await
}

/// Resumes the session that `plan` describes, continuing the work that was pending when it was
/// parked. Everything else is as in [`create`].
pub async fn resume(
    client: &Client,
    plan: &SessionPlan,
    handlers: &Handlers,
) -> Result<Arc<Session>, AdapterError> {
    let prepared = client.prepare_resume_session(resume_options(plan, handlers)?)?;
    start_session(prepared, &handlers.gate).await
}

fn create_options(
    plan: &SessionPlan,
    handlers: &Handlers,
) -> Result<CreateSessionOptions, AdapterError> {
    configure!(
        CreateSessionOptions::default().with_session_id(plan.session_id.as_str()),
        plan,
        handlers
    )
}

fn resume_options(
    plan: &SessionPlan,
    handlers: &Handlers,
) -> Result<ResumeSessionOptions, AdapterError> {
    configure!(
        ResumeSessionOptions::new(SessionId::from(plan.session_id.as_str()))
            .with_continue_pending_work(true),
        plan,
        handlers
    )
}

/// Starts the session, checks its tools, and starts the task that watches them. The task subscribes
/// before the session starts, so it misses no update. Because of that subscription, the SDK keeps
/// no backlog of a resume's startup events for later subscriptions: they see only what follows
/// them.
async fn start_session(
    prepared: PreparedSession,
    gate: &Arc<RwLock<ToolGate>>,
) -> Result<Arc<Session>, AdapterError> {
    let mut events = prepared.subscribe();
    let session = Arc::new(prepared.start().await?);
    let refusal = match settled_tools(&session, gate, &mut events).await {
        Ok(mismatches) if mismatches.is_empty() => None,
        Ok(mismatches) => Some(AdapterError::ToolsRefused(mismatches)),
        Err(error) => Some(error),
    };
    if let Some(refusal) = refusal {
        // The refusal matters more than a failure to disconnect.
        let _ = session.disconnect().await;
        return Err(refusal);
    }
    watch_tools(Arc::downgrade(&session), Arc::clone(gate), events);
    Ok(session)
}

enum ToolWaitEvent {
    Event(SessionEventType),
    Lagged,
    Closed,
}

/// Whether `event` indicates that the session's available tools or MCP server tool lists may have
/// changed.
fn is_tools_event(event: &SessionEventType) -> bool {
    matches!(
        event,
        SessionEventType::SessionToolsUpdated
            | SessionEventType::SessionMcpServerToolsLoaded
            | SessionEventType::McpToolsListChanged
            | SessionEventType::SessionMcpServersLoaded
            | SessionEventType::SessionMcpServerRemoved
    )
}

/// Observes a new session's tools, and returns the pins that they don't match. While the only
/// mismatches are missing pinned tools, it observes them again at each tool-change or lag event,
/// for up to [`MCP_READY_WITHIN`], and once more if the deadline expires.
async fn settled_tools(
    session: &Session,
    gate: &RwLock<ToolGate>,
    events: &mut EventSubscription,
) -> Result<Vec<Blocked>, AdapterError> {
    settled_tools_until(
        MCP_READY_WITHIN,
        async || observe_tools(session, gate).await,
        async || match events.recv().await {
            Ok(event) => ToolWaitEvent::Event(event.parsed_type()),
            // Events were dropped, and an update may have been one of them.
            Err(error) if matches!(error.kind(), RecvErrorKind::Lagged(_)) => ToolWaitEvent::Lagged,
            Err(_) => ToolWaitEvent::Closed,
        },
    )
    .await
}

async fn settled_tools_until<Observe, NextEvent>(
    within: Duration,
    mut observe: Observe,
    mut next_event: NextEvent,
) -> Result<Vec<Blocked>, AdapterError>
where
    Observe: AsyncFnMut() -> Result<Vec<Blocked>, AdapterError>,
    NextEvent: AsyncFnMut() -> ToolWaitEvent,
{
    let deadline = Instant::now() + within;
    let mut mismatches = observe().await?;
    while wait_for_tools(&mismatches) {
        match timeout_at(deadline, next_event()).await {
            Ok(ToolWaitEvent::Event(ref event)) if is_tools_event(event) => {}
            Ok(ToolWaitEvent::Event(_)) => continue,
            Ok(ToolWaitEvent::Lagged) => {}
            Ok(ToolWaitEvent::Closed) => break,
            Err(_) => return observe().await,
        }
        mismatches = observe().await?;
    }
    Ok(mismatches)
}

/// Whether a new session waits for its tools before it's refused: only when every mismatch is a
/// pinned tool that's missing, as when its MCP server is still starting. A changed definition is
/// refused at once.
fn wait_for_tools(blocked: &[Blocked]) -> bool {
    !blocked.is_empty()
        && blocked
            .iter()
            .all(|blocked| matches!(blocked, Blocked::DefinitionMissing { .. }))
}

/// Observes the session's tools again whenever the runtime updates them, until the session ends.
/// It holds only a weak reference, so it never keeps the session alive.
fn watch_tools(session: Weak<Session>, gate: Arc<RwLock<ToolGate>>, mut events: EventSubscription) {
    tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(event) if is_tools_event(&event.parsed_type()) => {}
                Ok(_) => continue,
                // Events were dropped, and an update may have been one of them.
                Err(error) if matches!(error.kind(), RecvErrorKind::Lagged(_)) => {}
                Err(_) => return,
            }
            let Some(session) = session.upgrade() else {
                return;
            };
            // A failure leaves the gate blocking every MCP tool, which is all there is to do.
            let _ = observe_tools(&session, &gate).await;
        }
    });
}

/// Replaces `gate`'s observation with the runtime's current tools, and returns the pins that they
/// don't match. When the runtime hasn't built the session's tools yet, it's asked to build them
/// first. When the tools can't be read, the gate forgets its observation, so it blocks every MCP
/// tool.
pub async fn observe_tools(
    session: &Session,
    gate: &RwLock<ToolGate>,
) -> Result<Vec<Blocked>, AdapterError> {
    let listed = current_tools(session).await;
    let mut gate = gate.write().map_err(|_| AdapterError::GateUnavailable)?;
    match listed {
        Ok(tools) => {
            gate.observe(&tools);
            Ok(gate.mismatches())
        }
        Err(error) => {
            gate.observe(&[]);
            Err(error.into())
        }
    }
}

async fn current_tools(session: &Session) -> Result<Vec<ObservedTool>, copilot_sdk::Error> {
    let tools = session.rpc().tools();
    let mut current = tools.get_current_metadata().await?;
    if current.tools.is_none() {
        tools.initialize_and_validate().await?;
        current = tools.get_current_metadata().await?;
    }
    Ok(current
        .tools
        .unwrap_or_default()
        .into_iter()
        .map(observed)
        .collect())
}

fn observed(tool: CurrentToolMetadata) -> ObservedTool {
    ObservedTool {
        runtime_name: tool.name,
        mcp_server: tool.mcp_server_name,
        mcp_tool: tool.mcp_tool_name,
        description: tool.description,
        input_schema: tool
            .input_schema
            .map(|schema| Value::Object(schema.into_iter().collect())),
    }
}

/// Installs a refreshed Copilot token in a running session, for its next requests. The runtime's
/// method is experimental, and Proof 2 proves it.
pub async fn install_token(session: &Session, token: &SecretToken) -> Result<(), AdapterError> {
    let credentials = SettableAuthInfo::Token(SettableTokenAuthInfo {
        copilot_user: None,
        host: GITHUB_HOST.to_owned(),
        token: token.expose().to_owned(),
        r#type: SettableTokenAuthInfoType::Token,
    });
    let installed = session
        .rpc()
        .git_hub_auth()
        .set_credentials(SessionSetCredentialsParams {
            credentials: Some(credentials),
        })
        .await?;
    if installed.success {
        Ok(())
    } else {
        Err(AdapterError::TokenNotInstalled)
    }
}

/// The session's built-in `software-factory` tools followed by its verified MCP shim tools, each
/// registered as an SDK client tool backed by [`ToolForwarder`] (or [`QuestionSink`] for
/// `ask_owner`).
fn client_tools(plan: &SessionPlan, handlers: &Handlers) -> Result<Vec<Tool>, AdapterError> {
    plan.verify_shim_tools(handlers.role)?;

    let mut tools: Vec<Tool> = plan
        .client_tools
        .iter()
        .map(|&tool| {
            let handler = ClientTool {
                tool,
                session_id: plan.session_id.clone(),
                forwarder: Arc::clone(&handlers.forwarder),
                questions: Arc::clone(&handlers.questions),
            };
            Tool::new(tool.name())
                .with_description(tool.description())
                .with_parameters(tool.input_schema())
                .with_handler(Arc::new(handler))
        })
        .collect();

    for spec in &plan.shim_tools {
        let parameters = try_tool_parameters(spec.input_schema.clone()).map_err(|_| {
            SessionPlanError::InvalidShimToolSchema {
                name: spec.name.clone(),
            }
        })?;
        let handler = ShimTool {
            name: spec.name.clone(),
            session_id: plan.session_id.clone(),
            forwarder: Arc::clone(&handlers.forwarder),
        };
        let mut tool = Tool::new(&spec.name)
            .with_description(&spec.description)
            .with_handler(Arc::new(handler));
        tool.parameters = parameters;
        tools.push(tool);
    }

    Ok(tools)
}

/// Runs a built-in `software-factory` tool's calls. It checks each call's input, then asks the
/// owner for `ask_owner`, or forwards the call to the factory for the other tools.
struct ClientTool {
    tool: FactoryTool,
    session_id: String,
    forwarder: Arc<dyn ToolForwarder>,
    questions: Arc<dyn QuestionSink>,
}

#[async_trait]
impl ToolHandler for ClientTool {
    async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, copilot_sdk::Error> {
        if let Err(error) = validate(self.tool, &invocation.arguments) {
            return Ok(failure(error.to_string()));
        }
        if self.tool == FactoryTool::AskOwner {
            return Ok(match self.ask(&invocation).await {
                Ok(result) => ToolResult::Text(result.to_string()),
                Err(problem) => failure(problem),
            });
        }
        match self
            .forwarder
            .call_tool(
                &self.session_id,
                &invocation.tool_call_id,
                self.tool.name(),
                invocation.arguments,
            )
            .await
        {
            Ok(result) => Ok(tool_call_result_to_sdk(result)),
            Err(error) => Ok(failure(error.to_string())),
        }
    }
}

impl ClientTool {
    /// Puts an `ask_owner` call's question to the owner. The question's ID is the call's.
    async fn ask(&self, invocation: &ToolInvocation) -> Result<Value, String> {
        let input = &invocation.arguments;
        let question = Question {
            session_id: self.session_id.clone(),
            question_id: invocation.tool_call_id.clone(),
            text: input["question"].as_str().unwrap_or_default().to_owned(),
            choices: input["choices"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect(),
            source: QuestionSource::AskOwner,
        };
        let answer = self
            .questions
            .ask(question)
            .await
            .map_err(|error| error.to_string())?;
        Ok(json!({ "answer": answer }))
    }
}

/// Runs a pinned MCP shim tool's calls by forwarding `(tool_name, arguments)` through
/// [`ToolForwarder`] to the factory MCP gateway.
struct ShimTool {
    name: String,
    session_id: String,
    forwarder: Arc<dyn ToolForwarder>,
}

#[async_trait]
impl ToolHandler for ShimTool {
    async fn call(&self, invocation: ToolInvocation) -> Result<ToolResult, copilot_sdk::Error> {
        let arguments = match invocation.arguments {
            Value::Null => Value::Object(serde_json::Map::new()),
            other => other,
        };
        match self
            .forwarder
            .call_tool(
                &self.session_id,
                &invocation.tool_call_id,
                &self.name,
                arguments,
            )
            .await
        {
            Ok(result) => Ok(tool_call_result_to_sdk(result)),
            Err(error) => Ok(failure(error.to_string())),
        }
    }
}

fn is_mcp_content_blocks(value: &Value) -> bool {
    value.as_array().is_some_and(|blocks| {
        !blocks.is_empty()
            && blocks
                .iter()
                .all(|block| block.get("type").and_then(Value::as_str).is_some())
    })
}

fn format_value_content(content: Option<&Value>, structured_content: Option<&Value>) -> String {
    let effective_content = content.filter(|value| {
        !matches!(value, Value::Array(items) if items.is_empty() && structured_content.is_some())
    });
    match (effective_content, structured_content) {
        (Some(Value::String(text)), _) => text.clone(),
        (Some(value), _) => value.to_string(),
        (None, Some(Value::String(text))) => text.clone(),
        (None, Some(value)) => value.to_string(),
        (None, None) => String::new(),
    }
}

fn format_code_message(code: Option<&str>, message: Option<&str>, fallback: &str) -> String {
    match (code, message) {
        (Some(c), Some(m)) if !c.is_empty() && !m.is_empty() => format!("{c}: {m}"),
        (Some(c), _) if !c.is_empty() => c.to_owned(),
        (_, Some(m)) if !m.is_empty() => m.to_owned(),
        _ => fallback.to_owned(),
    }
}

/// Maps a factory `tool.call` [`ToolCallResult`] into a [`copilot_sdk::ToolResult`]:
/// - `ok` -> tool content (preserving MCP content blocks when present)
/// - `tool_error` -> server content marked as a failure
/// - `refused` / `failed` -> short `"<code>: <message>"` failure text
fn tool_call_result_to_sdk(result: ToolCallResult) -> ToolResult {
    match result.outcome {
        ToolCallOutcome::Ok => {
            if let Some(content) = result.content.as_ref().filter(|v| is_mcp_content_blocks(v))
                && let Some(converted) =
                    convert_mcp_call_tool_result(&json!({"content": content, "isError": false}))
            {
                return converted;
            }
            let text =
                format_value_content(result.content.as_ref(), result.structured_content.as_ref());
            if text.is_empty()
                && let Some(blob) = result.result_blob
            {
                return ToolResult::Text(format!(
                    "[result blob {} ({} bytes)]",
                    blob.sha256, blob.size
                ));
            }
            ToolResult::Text(text)
        }
        ToolCallOutcome::ToolError => {
            if let Some(content) = result.content.as_ref().filter(|v| is_mcp_content_blocks(v))
                && let Some(ToolResult::Expanded(mut expanded)) =
                    convert_mcp_call_tool_result(&json!({"content": content, "isError": true}))
            {
                if expanded.text_result_for_llm.is_empty() {
                    expanded.text_result_for_llm = format_code_message(
                        result.code.as_deref(),
                        result.message.as_deref(),
                        "tool returned an error",
                    );
                }
                expanded.error = Some(expanded.text_result_for_llm.clone());
                return ToolResult::Expanded(expanded);
            }
            let text =
                format_value_content(result.content.as_ref(), result.structured_content.as_ref());
            let problem = if !text.is_empty() {
                text
            } else {
                format_code_message(
                    result.code.as_deref(),
                    result.message.as_deref(),
                    "tool returned an error",
                )
            };
            failure(problem)
        }
        ToolCallOutcome::Refused => failure(format_code_message(
            result.code.as_deref(),
            result.message.as_deref(),
            "tool call refused",
        )),
        ToolCallOutcome::Failed => failure(format_code_message(
            result.code.as_deref(),
            result.message.as_deref(),
            "tool call failed",
        )),
    }
}

/// A failed call's result, which shows the agent `problem`. An `Err` would show it only that the
/// call failed.
fn failure(problem: String) -> ToolResult {
    ToolResult::Expanded(ToolResultExpanded::new(problem.clone(), "failure").with_error(problem))
}

/// Answers permission requests with the role's scoped policy and the session's tool gate.
struct GatePermissions {
    role: Role,
    write_scope: WriteScope,
    gate: Arc<RwLock<ToolGate>>,
}

#[async_trait]
impl PermissionHandler for GatePermissions {
    async fn handle(
        &self,
        _session_id: SessionId,
        _request_id: RequestId,
        data: PermissionRequestData,
    ) -> PermissionResult {
        let decision = match self.gate.read() {
            Ok(gate) => answer(self.role, &data, &gate, &self.write_scope),
            // A writer panicked, so the gate may be half updated.
            Err(_) => Decision::Deny("the tool gate is unavailable".to_owned()),
        };
        match decision {
            Decision::Allow => PermissionResult::approve_once(),
            Decision::Deny(reason) => PermissionResult::reject(reason),
        }
    }
}

/// The runner's answer to a permission request from a session of `role`: the first denial among
/// the permissions that it asks for, or else allowed.
fn answer(
    role: Role,
    data: &PermissionRequestData,
    gate: &ToolGate,
    scope: &WriteScope,
) -> Decision {
    permissions(data)
        .iter()
        .map(|permission| decide_scoped(role, permission, gate, scope))
        .find(|decision| *decision != Decision::Allow)
        .unwrap_or(Decision::Allow)
}

/// What a permission request asks for, in the policy's terms: one or more permissions, which must
/// all be allowed. A read or a write asks for the path it names and, when the runtime resolved
/// the path, for the file that it really is, after links. A write also asks for every path that
/// its file edits name, so both ends of a move and every file of a patch are checked. A request
/// that it can't read — including missing or unreadable primary or resolved paths, or unreadable
/// file edits — and a move whose file edits don't name both of its ends, ask for
/// [`Permission::Other`].
///
/// `data` is what copilot-sdk gives the permission handler: the request's own fields, with the
/// whole `permission.requested` event, which holds the request as `permissionRequest`, in `extra`.
fn permissions(data: &PermissionRequestData) -> Vec<Permission> {
    let request = data.extra.get("permissionRequest").unwrap_or(&data.extra);
    let text = |key: &str| request.get(key).and_then(Value::as_str).map(str::to_owned);
    let asked: Vec<Permission> = match data.kind {
        Some(PermissionRequestKind::Shell) => vec![Permission::Shell],
        Some(PermissionRequestKind::Write) => {
            match (required_paths(request, "fileName"), edited_paths(request)) {
                (Some(paths), Some(edited)) => paths
                    .into_iter()
                    .chain(edited)
                    .map(|path| Permission::Write { path })
                    .collect(),
                _ => vec![Permission::Other],
            }
        }
        Some(PermissionRequestKind::Read) => match required_paths(request, "path") {
            Some(paths) => paths
                .into_iter()
                .map(|path| Permission::Read { path })
                .collect(),
            None => vec![Permission::Other],
        },
        Some(PermissionRequestKind::Mcp) => text("serverName")
            .zip(text("toolName"))
            .map(|(server, tool)| Permission::Mcp {
                runtime_name: format!("{server}-{tool}"),
            })
            .into_iter()
            .collect(),
        Some(PermissionRequestKind::CustomTool) => text("toolName")
            .map(|name| Permission::ClientTool { name })
            .into_iter()
            .collect(),
        Some(PermissionRequestKind::Url) => vec![Permission::Url],
        _ => vec![],
    };
    if asked.is_empty() {
        vec![Permission::Other]
    } else {
        asked
    }
}

/// The primary path under `key`, and `resolvedPath` when present. `None` when the primary path
/// isn't a string or when `resolvedPath` is present and neither null nor a string.
fn required_paths(request: &Value, key: &str) -> Option<Vec<String>> {
    let primary = request.get(key).and_then(Value::as_str)?.to_owned();
    match request.get("resolvedPath") {
        None | Some(Value::Null) => Some(vec![primary]),
        Some(Value::String(resolved)) => Some(vec![primary, resolved.clone()]),
        Some(_) => None,
    }
}

/// The paths that a write's file edits name: each edit's `before`, then its `after`. A write
/// without file edits names none here. `None` when the edits can't be read, and when the write is
/// a move whose edits don't name both of its ends: the destination, `fileName`, as an edit's
/// `after`, and the source, as an edit's `before` that no edit has as its `after`. That is how the
/// runtime's own permission prompt finds a move's source.
fn edited_paths(request: &Value) -> Option<Vec<String>> {
    let edits = file_edits(request)?;
    if request.get("intention").and_then(Value::as_str) == Some(MOVE_INTENTION) {
        let destination = request.get("fileName").and_then(Value::as_str)?;
        let afters: Vec<&str> = edits
            .iter()
            .filter_map(|edit| edit.after.as_deref())
            .collect();
        let names_the_source = edits
            .iter()
            .filter_map(|edit| edit.before.as_deref())
            .any(|before| !afters.contains(&before));
        if !afters.contains(&destination) || !names_the_source {
            return None;
        }
    }
    Some(
        edits
            .into_iter()
            .flat_map(|edit| [edit.before, edit.after])
            .flatten()
            .collect(),
    )
}

/// The paths of a write's file edit. A new file has no `before`, and a deleted one no `after`.
struct FileEdit {
    before: Option<String>,
    after: Option<String>,
}

/// A write's file edits; a write without them has none. `None` when an edit, a side or a path is
/// there but can't be read.
fn file_edits(request: &Value) -> Option<Vec<FileEdit>> {
    let edits = match request.get("fileEdits") {
        None | Some(Value::Null) => return Some(Vec::new()),
        Some(edits) => edits.as_array()?,
    };
    let mut read = Vec::new();
    for edit in edits {
        let edit = edit.as_object()?;
        let mut sides = [None, None];
        for (path, side) in sides.iter_mut().zip(["before", "after"]) {
            if let Some(side) = edit.get(side).filter(|side| !side.is_null()) {
                *path = Some(side.get("path")?.as_str()?.to_owned());
            }
        }
        let [before, after] = sides;
        // Every edit has at least one side.
        if before.is_none() && after.is_none() {
            return None;
        }
        read.push(FileEdit { before, after });
    }
    Some(read)
}

/// Answers the questions of the runtime's built-in `ask_user` tool with the requester's answers.
struct AskUser {
    session_id: String,
    questions: Arc<dyn QuestionSink>,
}

#[async_trait]
impl UserInputHandler for AskUser {
    async fn handle(
        &self,
        _session_id: SessionId,
        request_id: Option<RequestId>,
        question: String,
        choices: Option<Vec<String>>,
        _allow_freeform: Option<bool>,
    ) -> Option<UserInputResponse> {
        let choices = choices.unwrap_or_default();
        let question = Question {
            session_id: self.session_id.clone(),
            question_id: request_id.map_or_else(|| Uuid::new_v4().to_string(), String::from),
            text: question,
            choices: choices.clone(),
            source: QuestionSource::AskUser,
        };
        // Without an answer, the runtime treats the question as unanswered.
        let answer = self.questions.ask(question).await.ok()?;
        Some(UserInputResponse {
            was_freeform: !choices.contains(&answer),
            answer,
        })
    }
}

/// Gets the session's Copilot tokens from the factory, when the runtime needs its first token or
/// a refreshed one.
struct SessionTokens {
    session_id: String,
    tokens: Arc<dyn TokenSource>,
}

#[async_trait]
impl GitHubTokenProvider for SessionTokens {
    async fn get_token(
        &self,
        args: GitHubTokenProviderArgs,
    ) -> Result<GitHubTokenProviderResult, copilot_sdk::Error> {
        let reason = match args.reason {
            GitHubTokenRequestReason::Initial => TokenReason::Initial,
            GitHubTokenRequestReason::Refresh => TokenReason::Refresh,
        };
        let token = self
            .tokens
            .copilot_token(&self.session_id, reason)
            .await
            .map_err(|error| {
                copilot_sdk::Error::with_message(ErrorKind::GitHubTokenProvider, error.to_string())
            })?;
        Ok(GitHubTokenProviderResult::Token(GitHubToken::new(
            token.expose(),
            i64::from(token.expires_in_secs),
        )))
    }
}

#[cfg(test)]
mod tests;
