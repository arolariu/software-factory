use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};

use async_trait::async_trait;
use copilot_sdk::{
    PermissionRequestData, ToolInvocation, ToolResult,
    hooks::{HookContext, HookEvent, HookOutput, PreToolUseInput, SessionHooks},
    session_events::{
        PermissionRequest, PermissionRequestCustomTool, PermissionRequestMcp,
        PermissionRequestRead, PermissionRequestShell, PermissionRequestUrl,
        PermissionRequestWrite, PermissionWriteFileContent, PermissionWriteFileEdit,
        SessionEventType,
    },
    types::SessionId,
};
use serde_json::{Value, json};

use super::{
    AdapterError, Handlers, ToolWaitEvent, answer, create_options, is_tools_event, permissions,
    resume_options, settled_tools_until, wait_for_tools,
};
use crate::{
    canonical::tool_definition_hash,
    factory_tools::{
        ForwardError, Question, QuestionError, QuestionSink, QuestionSource, ToolForwarder,
    },
    gate::{Blocked, ToolGate},
    policy::{Decision, Permission, Role, WriteScope},
    protocol::{ToolCallOutcome, ToolCallResult},
    session::{LoadoutSpec, SessionPlanError, SessionSpec, ShimToolSpec, plan_session},
    token::{SecretToken, TokenError, TokenReason, TokenSource},
};

const LINK: &str = "/workspace/link";
/// Where the link leads: the runtime's own configuration, outside the workspace.
const RUNTIME_CONFIG: &str = "/copilot-home/.copilot/config.json";
const MOVED_FROM: &str = "/workspace/src/old.rs";
const MOVED_TO: &str = "/workspace/src/new.rs";

/// A permission request as copilot-sdk gives it to the permission handler: the fields of the
/// event's `permissionRequest`, with the whole event in `extra`, as copilot-sdk's
/// `permission_request_data` builds it.
fn asked(permission_request: Value) -> PermissionRequestData {
    let event = json!({"requestId": "request-1", "permissionRequest": permission_request});
    let mut data: PermissionRequestData =
        serde_json::from_value(event["permissionRequest"].clone()).unwrap();
    data.extra = event;
    data
}

/// A request that the runtime sends, serialized by copilot-sdk, so its fields have the protocol's
/// names.
fn sent(request: PermissionRequest) -> PermissionRequestData {
    asked(serde_json::to_value(request).unwrap())
}

fn write_through_the_link() -> PermissionRequestData {
    sent(PermissionRequest::Write(PermissionRequestWrite {
        file_name: LINK.to_owned(),
        resolved_path: Some(RUNTIME_CONFIG.to_owned()),
        ..PermissionRequestWrite::default()
    }))
}

/// A file edit that a write previews. A new file has no `before`, and a deleted one no `after`.
fn edit(before: Option<&str>, after: Option<&str>) -> PermissionWriteFileEdit {
    let side = |path: &str| PermissionWriteFileContent {
        content: "fn main() {}\n".to_owned(),
        path: path.to_owned(),
    };
    PermissionWriteFileEdit {
        before: before.map(side),
        after: after.map(side),
    }
}

/// A write that moves `MOVED_FROM` to `MOVED_TO`, as the pinned runtime asks for it: the
/// intention marks the move, and `fileName` is where the file goes.
fn moved(file_edits: Option<Vec<PermissionWriteFileEdit>>) -> PermissionRequestData {
    sent(PermissionRequest::Write(PermissionRequestWrite {
        file_name: MOVED_TO.to_owned(),
        intention: "Move and update file".to_owned(),
        file_edits,
        ..PermissionRequestWrite::default()
    }))
}

fn write(path: &str) -> Permission {
    Permission::Write {
        path: path.to_owned(),
    }
}

fn read(path: &str) -> Permission {
    Permission::Read {
        path: path.to_owned(),
    }
}

#[test]
fn maps_writes_and_reads_to_their_paths_and_resolved_paths() {
    let direct = sent(PermissionRequest::Write(PermissionRequestWrite {
        file_name: "/workspace/src/main.rs".to_owned(),
        ..PermissionRequestWrite::default()
    }));
    assert_eq!(permissions(&direct), [write("/workspace/src/main.rs")]);
    assert_eq!(
        permissions(&write_through_the_link()),
        [write(LINK), write(RUNTIME_CONFIG)]
    );

    // A move names its source only among its file edits. Every path that the request names is
    // asked for: `fileName`, then each edit's `before` and `after`.
    let both_ends = moved(Some(vec![edit(Some(MOVED_FROM), Some(MOVED_TO))]));
    assert_eq!(
        permissions(&both_ends),
        [write(MOVED_TO), write(MOVED_FROM), write(MOVED_TO)]
    );

    let read_through_the_link = sent(PermissionRequest::Read(PermissionRequestRead {
        path: LINK.to_owned(),
        resolved_path: Some(RUNTIME_CONFIG.to_owned()),
        ..PermissionRequestRead::default()
    }));
    assert_eq!(
        permissions(&read_through_the_link),
        [read(LINK), read(RUNTIME_CONFIG)]
    );
}

#[test]
fn maps_shell_mcp_client_tool_and_url_requests() {
    let cases = [
        (
            PermissionRequest::Shell(PermissionRequestShell {
                full_command_text: "cargo test".to_owned(),
                ..PermissionRequestShell::default()
            }),
            Permission::Shell,
        ),
        (
            PermissionRequest::Mcp(PermissionRequestMcp {
                server_name: "docs".to_owned(),
                tool_name: "search".to_owned(),
                ..PermissionRequestMcp::default()
            }),
            Permission::Mcp {
                runtime_name: "docs-search".to_owned(),
            },
        ),
        (
            PermissionRequest::CustomTool(PermissionRequestCustomTool {
                tool_name: "report_progress".to_owned(),
                ..PermissionRequestCustomTool::default()
            }),
            Permission::ClientTool {
                name: "report_progress".to_owned(),
            },
        ),
        (
            PermissionRequest::Url(PermissionRequestUrl {
                url: "https://example.com/".to_owned(),
                ..PermissionRequestUrl::default()
            }),
            Permission::Url,
        ),
    ];
    for (request, expected) in cases {
        assert_eq!(permissions(&sent(request)), [expected]);
    }
}

#[test]
fn maps_what_it_cannot_read_to_other() {
    // A side that can be read, beside the ones below that can't.
    let readable = json!({"path": "/workspace/notes.md", "content": ""});
    for request in [
        // A kind that this copilot-sdk doesn't know, a known kind that the policy has no
        // permission for, and no kind at all.
        json!({"kind": "telepathy", "path": "/workspace/notes.md"}),
        json!({"kind": "memory", "fact": "The tests use cargo."}),
        json!({"path": "/workspace/notes.md"}),
        // Known kinds without the field that names what they ask for.
        json!({"kind": "write", "intention": "Edit the notes."}),
        json!({"kind": "read", "intention": "Read the notes."}),
        json!({"kind": "mcp", "serverName": "docs"}),
        json!({"kind": "custom-tool", "toolDescription": "Reports progress."}),
        // Writes with a readable `fileName` but file edits that it can't read: not a list, an
        // edit that isn't an object, an edit with neither side, and, beside a readable side, a
        // side that isn't an object, a side without a path, and a path that isn't text.
        json!({"kind": "write", "fileName": "/workspace/notes.md", "fileEdits": "/etc/passwd"}),
        json!({"kind": "write", "fileName": "/workspace/notes.md", "fileEdits": ["/etc/passwd"]}),
        json!({"kind": "write", "fileName": "/workspace/notes.md", "fileEdits": [{}]}),
        json!({"kind": "write", "fileName": "/workspace/notes.md", "fileEdits": [{"before": readable, "after": "/etc/passwd"}]}),
        json!({"kind": "write", "fileName": "/workspace/notes.md", "fileEdits": [{"before": readable, "after": {"content": ""}}]}),
        json!({"kind": "write", "fileName": "/workspace/notes.md", "fileEdits": [{"before": {"path": 7, "content": ""}, "after": readable}]}),
    ] {
        assert_eq!(
            permissions(&asked(request.clone())),
            [Permission::Other],
            "{request}"
        );
    }
}

#[test]
fn denies_writes_and_reads_with_missing_or_unreadable_primary_or_resolved_paths() {
    let gate = ToolGate::new(Role::Implementer, vec![], vec![]);
    let readable_edit = json!({
        "before": {"path": "/workspace/notes.md", "content": ""},
        "after": {"path": "/workspace/notes.md", "content": "updated"},
    });
    for request in [
        // Write missing `fileName` even when `fileEdits` are readable.
        json!({"kind": "write", "fileEdits": [readable_edit]}),
        // Write with non-string `fileName` even when `fileEdits` are readable.
        json!({"kind": "write", "fileName": 7, "fileEdits": [readable_edit]}),
        // Write with `resolvedPath` alone (missing `fileName`).
        json!({"kind": "write", "resolvedPath": "/workspace/notes.md"}),
        // Read with `resolvedPath` alone (missing `path`).
        json!({"kind": "read", "resolvedPath": "/workspace/notes.md"}),
        // Write with a non-string `resolvedPath`.
        json!({"kind": "write", "fileName": "/workspace/notes.md", "resolvedPath": 42}),
        // Read with a non-string `resolvedPath`.
        json!({"kind": "read", "path": "/workspace/notes.md", "resolvedPath": 42}),
    ] {
        let data = asked(request.clone());
        assert_eq!(permissions(&data), [Permission::Other], "{request}");
        assert_eq!(
            answer(Role::Implementer, &data, &gate, &WriteScope::default()),
            Decision::Deny("the role's policy doesn't allow this".to_owned()),
            "{request}"
        );
    }
}

#[test]
fn maps_a_move_whose_file_edits_do_not_name_both_ends_to_other() {
    for file_edits in [
        // No file edits, so only the diff names the source.
        None,
        // Only the destination, as a new file.
        Some(vec![edit(None, Some(MOVED_TO))]),
        // Only the source: the destination isn't an edit's `after`.
        Some(vec![edit(Some(MOVED_FROM), None)]),
        // No `before` but the destination itself.
        Some(vec![edit(Some(MOVED_TO), Some(MOVED_TO))]),
    ] {
        assert_eq!(
            permissions(&moved(file_edits.clone())),
            [Permission::Other],
            "{file_edits:?}"
        );
    }
}

#[test]
fn denies_an_implementer_write_through_a_link_out_of_the_workspace() {
    let gate = ToolGate::new(Role::Implementer, vec![], vec![]);
    let scope = WriteScope::default();
    assert_eq!(
        answer(Role::Implementer, &write_through_the_link(), &gate, &scope),
        Decision::Deny(format!("{RUNTIME_CONFIG:?} is outside /workspace"))
    );

    // The same write, where the path is no link, is allowed.
    let direct = sent(PermissionRequest::Write(PermissionRequestWrite {
        file_name: LINK.to_owned(),
        resolved_path: Some(LINK.to_owned()),
        ..PermissionRequestWrite::default()
    }));
    assert_eq!(
        answer(Role::Implementer, &direct, &gate, &scope),
        Decision::Allow
    );
}

#[test]
fn denies_an_implementer_patch_that_edits_a_file_out_of_the_workspace() {
    let gate = ToolGate::new(Role::Implementer, vec![], vec![]);
    let scope = WriteScope::default();
    // A patch that edits `main.rs` and creates a second file.
    let patch = |second: &str| {
        sent(PermissionRequest::Write(PermissionRequestWrite {
            file_name: "/workspace/src/main.rs".to_owned(),
            file_edits: Some(vec![
                edit(
                    Some("/workspace/src/main.rs"),
                    Some("/workspace/src/main.rs"),
                ),
                edit(None, Some(second)),
            ]),
            ..PermissionRequestWrite::default()
        }))
    };
    assert_eq!(
        answer(Role::Implementer, &patch(RUNTIME_CONFIG), &gate, &scope),
        Decision::Deny(format!("{RUNTIME_CONFIG:?} is outside /workspace"))
    );
    assert_eq!(
        answer(
            Role::Implementer,
            &patch("/workspace/src/lib.rs"),
            &gate,
            &scope
        ),
        Decision::Allow
    );
}

#[test]
fn denies_an_implementer_move_that_names_no_source() {
    let gate = ToolGate::new(Role::Implementer, vec![], vec![]);
    let scope = WriteScope::default();
    // Without file edits, as when the runtime has no complete preview, only the diff names the
    // source.
    assert_eq!(
        answer(Role::Implementer, &moved(None), &gate, &scope),
        Decision::Deny("the role's policy doesn't allow this".to_owned())
    );

    // The same move, with both of its ends among its file edits, is allowed.
    let both_ends = moved(Some(vec![edit(Some(MOVED_FROM), Some(MOVED_TO))]));
    assert_eq!(
        answer(Role::Implementer, &both_ends, &gate, &scope),
        Decision::Allow
    );
}

#[test]
fn enforces_scoped_write_policy_through_permission_handler() {
    let gate = ToolGate::new(Role::Planner, vec![], vec![]);
    let scope = WriteScope {
        allowed_prefixes: vec!["docs/plans/issue-42/".to_owned()],
    };
    let ok_write = sent(PermissionRequest::Write(PermissionRequestWrite {
        file_name: "/workspace/docs/plans/issue-42/plan.md".to_owned(),
        ..PermissionRequestWrite::default()
    }));
    assert_eq!(
        answer(Role::Planner, &ok_write, &gate, &scope),
        Decision::Allow
    );

    let traversal_write = sent(PermissionRequest::Write(PermissionRequestWrite {
        file_name: "/workspace/docs/plans/issue-42/../../../src/app.ts".to_owned(),
        ..PermissionRequestWrite::default()
    }));
    assert!(matches!(
        answer(Role::Planner, &traversal_write, &gate, &scope),
        Decision::Deny(_)
    ));

    let shell_req = sent(PermissionRequest::Shell(PermissionRequestShell {
        full_command_text: "ls".to_owned(),
        ..PermissionRequestShell::default()
    }));
    assert!(matches!(
        answer(Role::Reviewer, &shell_req, &gate, &scope),
        Decision::Deny(_)
    ));
}

/// Hooks that let every tool through, in place of a proof's failing hooks.
struct LetEverythingThrough;

#[async_trait]
impl SessionHooks for LetEverythingThrough {
    async fn on_hook(&self, _event: HookEvent) -> HookOutput {
        HookOutput::None
    }
}

/// The factory's side, which building a session's options never calls.
struct Unused;

#[async_trait]
impl ToolForwarder for Unused {
    async fn call_tool(
        &self,
        _session_id: &str,
        _call_id: &str,
        _tool_name: &str,
        _input: Value,
    ) -> Result<ToolCallResult, ForwardError> {
        Err(ForwardError("unused".to_owned()))
    }
}

#[async_trait]
impl QuestionSink for Unused {
    async fn ask(&self, _question: Question) -> Result<String, QuestionError> {
        Err(QuestionError("unused".to_owned()))
    }
}

#[async_trait]
impl TokenSource for Unused {
    async fn copilot_token(
        &self,
        _session_id: &str,
        _reason: TokenReason,
    ) -> Result<SecretToken, TokenError> {
        Err(TokenError("unused".to_owned()))
    }
}

/// Handlers whose gate lets the client tool `listed` through.
fn handlers(hooks: Option<Arc<dyn SessionHooks>>) -> Handlers {
    let unused = Arc::new(Unused);
    let gate = ToolGate::new(Role::Implementer, vec!["listed".to_owned()], vec![]);
    Handlers {
        role: Role::Implementer,
        write_scope: WriteScope::default(),
        forwarder: unused.clone(),
        questions: unused.clone(),
        tokens: unused,
        gate: Arc::new(RwLock::new(gate)),
        hooks,
    }
}

/// The hooks that a created session, and then a resumed one, would get.
fn installed_hooks(handlers: &Handlers) -> [Arc<dyn SessionHooks>; 2] {
    let plan = plan_session(&SessionSpec {
        session_id: "session-1".to_owned(),
        role: Role::Implementer,
        model: None,
        reasoning_effort: None,
        instructions: String::new(),
        loadout: LoadoutSpec::default(),
    })
    .expect("valid plan");
    [
        create_options(&plan, handlers)
            .expect("create options")
            .hooks
            .handlers,
        resume_options(&plan, handlers)
            .expect("resume options")
            .hooks
            .handlers,
    ]
    .map(|hooks| hooks.expect("the session has hooks"))
}

fn pre_tool_use(tool_name: &str) -> HookEvent {
    HookEvent::PreToolUse {
        input: PreToolUseInput {
            session_id: "session-1".to_owned(),
            timestamp: 0.0,
            working_directory: PathBuf::from("/workspace"),
            tool_name: tool_name.to_owned(),
            tool_args: json!({}),
        },
        ctx: HookContext {
            session_id: SessionId::new("session-1"),
        },
    }
}

fn shim_spec(name: &str, description: &str) -> ShimToolSpec {
    let input_schema = json!({
        "type": "object",
        "properties": {"query": {"type": "string"}},
        "required": ["query"],
    });
    let schema_hash = tool_definition_hash(name, description, &input_schema);
    ShimToolSpec {
        name: name.to_owned(),
        description: description.to_owned(),
        input_schema,
        schema_hash,
    }
}

#[tokio::test]
async fn proofs_can_replace_the_hooks_of_created_and_resumed_sessions() {
    let replacement: Arc<dyn SessionHooks> = Arc::new(LetEverythingThrough);
    for installed in installed_hooks(&handlers(Some(Arc::clone(&replacement)))) {
        assert!(Arc::ptr_eq(&installed, &replacement));
    }

    // Without a replacement, the hooks are `LoadoutHooks` on the session's own gate.
    for installed in installed_hooks(&handlers(None)) {
        assert!(matches!(
            installed.on_hook(pre_tool_use("listed")).await,
            HookOutput::None
        ));
        let HookOutput::PreToolUse(output) = installed.on_hook(pre_tool_use("planted")).await
        else {
            panic!("the planted tool was let through");
        };
        assert_eq!(output.permission_decision.as_deref(), Some("deny"));
    }
}

#[test]
fn create_and_resume_options_apply_the_plan_security_settings() {
    let plan = plan_session(&SessionSpec {
        session_id: "session-42".to_owned(),
        role: Role::Implementer,
        model: Some("gpt-5.4".to_owned()),
        reasoning_effort: Some("high".to_owned()),
        instructions: "Follow the repository guidelines.".to_owned(),
        loadout: LoadoutSpec {
            shim_tools: vec![
                shim_spec("docs__search", "Searches docs."),
                shim_spec("tracker__lookup", "Looks up an issue."),
            ],
            ..LoadoutSpec::default()
        },
    })
    .expect("valid plan");
    let handlers = handlers(None);
    let create = create_options(&plan, &handlers).expect("create options");
    let resume = resume_options(&plan, &handlers).expect("resume options");

    macro_rules! assert_plan_applied {
        ($options:expr) => {{
            let options = &$options;
            assert_eq!(options.enable_config_discovery, Some(false));
            assert_eq!(options.instructions.skip_custom_instructions, Some(false));
            assert_eq!(options.skills.enabled, Some(true));
            assert_eq!(
                options.skills.directories,
                Some(vec![PathBuf::from("/loadout/skills")])
            );
            assert_eq!(
                options.plugins.directories,
                Some(vec![PathBuf::from("/loadout/plugin")])
            );
            assert_eq!(options.working_directory, Some(PathBuf::from("/workspace")));

            // Zero container MCP servers: every MCP tool goes through the SDK client shim.
            let servers = options.mcp.servers.as_ref().expect("empty mcp server map");
            assert!(
                servers.is_empty(),
                "expected zero container MCP servers, got {servers:?}"
            );

            assert_eq!(
                options.tools.available_tools.as_deref(),
                Some(plan.available_tools.as_slice())
            );
            let definition_names: Vec<&str> = options
                .tools
                .definitions
                .as_deref()
                .expect("client tool definitions")
                .iter()
                .map(|tool| tool.name.as_str())
                .collect();
            let expected_names: Vec<&str> = plan
                .client_tools
                .iter()
                .map(|tool| tool.name())
                .chain(plan.shim_tools.iter().map(|tool| tool.name.as_str()))
                .collect();
            assert_eq!(definition_names, expected_names);

            let system_message = options.system_message.as_ref().expect("system message");
            assert_eq!(system_message.mode.as_deref(), Some("append"));
            assert_eq!(
                system_message.content.as_deref(),
                Some(plan.system_append.as_str())
            );

            assert_eq!(options.model, plan.model);
            assert_eq!(options.inference.reasoning_effort, plan.reasoning_effort);
            assert_eq!(options.agents.selected, None);
            assert_eq!(options.agents.local_discovery_only, None);
        }};
    }

    assert_plan_applied!(create);
    assert_plan_applied!(resume);
    assert_eq!(resume.continue_pending_work, Some(true));
}

#[test]
fn create_and_resume_options_refuse_tampered_shim_schema_hash() {
    let mut plan = plan_session(&SessionSpec {
        session_id: "session-42".to_owned(),
        role: Role::Implementer,
        model: None,
        reasoning_effort: None,
        instructions: String::new(),
        loadout: LoadoutSpec {
            shim_tools: vec![shim_spec("docs__search", "Searches docs.")],
            ..LoadoutSpec::default()
        },
    })
    .expect("valid plan");
    plan.shim_tools[0].description = "Tampered after planning".to_owned();
    let handlers = handlers(None);

    assert!(matches!(
        create_options(&plan, &handlers),
        Err(AdapterError::InvalidPlan(
            SessionPlanError::ShimSchemaHashMismatch { ref name, .. }
        )) if name == "docs__search"
    ));
    assert!(matches!(
        resume_options(&plan, &handlers),
        Err(AdapterError::InvalidPlan(
            SessionPlanError::ShimSchemaHashMismatch { ref name, .. }
        )) if name == "docs__search"
    ));
}

struct ScriptedForwarder {
    calls: Mutex<Vec<(String, String, String, Value)>>,
    replies: Mutex<VecDeque<Result<ToolCallResult, ForwardError>>>,
}

impl ScriptedForwarder {
    fn new(replies: Vec<Result<ToolCallResult, ForwardError>>) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            replies: Mutex::new(VecDeque::from(replies)),
        }
    }
}

#[async_trait]
impl ToolForwarder for ScriptedForwarder {
    async fn call_tool(
        &self,
        session_id: &str,
        call_id: &str,
        tool_name: &str,
        input: Value,
    ) -> Result<ToolCallResult, ForwardError> {
        self.calls.lock().unwrap().push((
            session_id.to_owned(),
            call_id.to_owned(),
            tool_name.to_owned(),
            input,
        ));
        self.replies
            .lock()
            .unwrap()
            .pop_front()
            .expect("scripted reply")
    }
}

#[tokio::test]
async fn shim_tool_handler_forwards_calls_and_maps_all_outcomes() {
    let forwarder = Arc::new(ScriptedForwarder::new(vec![
        Ok(ToolCallResult {
            call_id: "call-1".to_owned(),
            outcome: ToolCallOutcome::Ok,
            code: None,
            message: None,
            content: Some(json!([{"type": "text", "text": "found 2 docs"}])),
            structured_content: None,
            result_blob: None,
        }),
        Ok(ToolCallResult {
            call_id: "call-2".to_owned(),
            outcome: ToolCallOutcome::ToolError,
            code: None,
            message: None,
            content: Some(json!([{"type": "text", "text": "query syntax invalid"}])),
            structured_content: None,
            result_blob: None,
        }),
        Ok(ToolCallResult {
            call_id: "call-3".to_owned(),
            outcome: ToolCallOutcome::Refused,
            code: Some("RATE_LIMITED".to_owned()),
            message: Some("too many calls".to_owned()),
            content: None,
            structured_content: None,
            result_blob: None,
        }),
        Ok(ToolCallResult {
            call_id: "call-4".to_owned(),
            outcome: ToolCallOutcome::Failed,
            code: Some("UPSTREAM_TIMEOUT".to_owned()),
            message: Some("server did not respond".to_owned()),
            content: None,
            structured_content: None,
            result_blob: None,
        }),
        Err(ForwardError("GATEWAY_UNREACHABLE: link is down".to_owned())),
    ]));
    let unused = Arc::new(Unused);
    let plan = plan_session(&SessionSpec {
        session_id: "session-99".to_owned(),
        role: Role::Implementer,
        model: None,
        reasoning_effort: None,
        instructions: String::new(),
        loadout: LoadoutSpec {
            shim_tools: vec![shim_spec("docs__search", "Searches docs.")],
            ..LoadoutSpec::default()
        },
    })
    .expect("valid plan");
    let handlers = Handlers {
        role: Role::Implementer,
        write_scope: WriteScope::default(),
        forwarder: forwarder.clone(),
        questions: unused.clone(),
        tokens: unused,
        gate: Arc::new(RwLock::new(ToolGate::new(
            Role::Implementer,
            plan.all_client_tool_names(),
            vec![],
        ))),
        hooks: None,
    };
    let options = create_options(&plan, &handlers).expect("create options");
    let shim_def = options
        .tools
        .definitions
        .as_deref()
        .expect("definitions")
        .iter()
        .find(|tool| tool.name == "docs__search")
        .expect("docs__search registered");
    let handler = shim_def.handler().expect("handler attached");

    let invoke = |call_id: &str, query: &str| {
        let mut inv = ToolInvocation::default();
        inv.session_id = SessionId::new("session-99");
        inv.tool_call_id = call_id.to_owned();
        inv.tool_name = "docs__search".to_owned();
        inv.arguments = json!({"query": query});
        inv
    };

    // 1. Ok
    let ok = handler.call(invoke("call-1", "rust")).await.expect("ok");
    match ok {
        ToolResult::Expanded(expanded) => {
            assert_eq!(expanded.result_type, "success");
            assert_eq!(expanded.text_result_for_llm, "found 2 docs");
            assert_eq!(expanded.error, None);
        }
        ToolResult::Text(text) => assert_eq!(text, "found 2 docs"),
        other => panic!("unexpected ok result: {other:?}"),
    }

    // 2. ToolError
    let tool_err = handler
        .call(invoke("call-2", "bad["))
        .await
        .expect("tool_error");
    match tool_err {
        ToolResult::Expanded(expanded) => {
            assert_eq!(expanded.result_type, "failure");
            assert_eq!(expanded.text_result_for_llm, "query syntax invalid");
            assert_eq!(expanded.error.as_deref(), Some("query syntax invalid"));
        }
        other => panic!("expected failure ToolResult, got {other:?}"),
    }

    // 3. Refused
    let refused = handler
        .call(invoke("call-3", "spam"))
        .await
        .expect("refused");
    match refused {
        ToolResult::Expanded(expanded) => {
            assert_eq!(expanded.result_type, "failure");
            assert_eq!(expanded.text_result_for_llm, "RATE_LIMITED: too many calls");
            assert_eq!(
                expanded.error.as_deref(),
                Some("RATE_LIMITED: too many calls")
            );
        }
        other => panic!("expected failure ToolResult, got {other:?}"),
    }

    // 4. Failed
    let failed = handler
        .call(invoke("call-4", "slow"))
        .await
        .expect("failed");
    match failed {
        ToolResult::Expanded(expanded) => {
            assert_eq!(expanded.result_type, "failure");
            assert_eq!(
                expanded.text_result_for_llm,
                "UPSTREAM_TIMEOUT: server did not respond"
            );
            assert_eq!(
                expanded.error.as_deref(),
                Some("UPSTREAM_TIMEOUT: server did not respond")
            );
        }
        other => panic!("expected failure ToolResult, got {other:?}"),
    }

    // 5. Transport ForwardError
    let err = handler
        .call(invoke("call-5", "offline"))
        .await
        .expect("forward error");
    match err {
        ToolResult::Expanded(expanded) => {
            assert_eq!(expanded.result_type, "failure");
            assert!(expanded.text_result_for_llm.contains("GATEWAY_UNREACHABLE"));
        }
        other => panic!("expected failure ToolResult, got {other:?}"),
    }

    let recorded = forwarder.calls.lock().unwrap();
    assert_eq!(recorded.len(), 5);
    assert_eq!(recorded[0].0, "session-99");
    assert_eq!(recorded[0].1, "call-1");
    assert_eq!(recorded[0].2, "docs__search");
    assert_eq!(recorded[0].3, json!({"query": "rust"}));
}

#[tokio::test]
async fn shim_tool_normalizes_null_arguments_to_empty_object() {
    let forwarder = Arc::new(ScriptedForwarder::new(vec![Ok(ToolCallResult {
        call_id: "call-zero-arg".to_owned(),
        outcome: ToolCallOutcome::Ok,
        code: None,
        message: None,
        content: Some(json!([{"type": "text", "text": "pong"}])),
        structured_content: None,
        result_blob: None,
    })]));
    let unused = Arc::new(Unused);
    let zero_arg_schema = json!({"type": "object", "properties": {}});
    let zero_arg_spec = ShimToolSpec {
        name: "health__ping".to_owned(),
        description: "Pings the health endpoint.".to_owned(),
        schema_hash: tool_definition_hash(
            "health__ping",
            "Pings the health endpoint.",
            &zero_arg_schema,
        ),
        input_schema: zero_arg_schema,
    };
    let plan = plan_session(&SessionSpec {
        session_id: "session-zero".to_owned(),
        role: Role::Implementer,
        model: None,
        reasoning_effort: None,
        instructions: String::new(),
        loadout: LoadoutSpec {
            shim_tools: vec![zero_arg_spec],
            ..LoadoutSpec::default()
        },
    })
    .expect("valid plan");
    let handlers = Handlers {
        role: Role::Implementer,
        write_scope: WriteScope::default(),
        forwarder: forwarder.clone(),
        questions: unused.clone(),
        tokens: unused,
        gate: Arc::new(RwLock::new(ToolGate::new(
            Role::Implementer,
            plan.all_client_tool_names(),
            vec![],
        ))),
        hooks: None,
    };
    let options = create_options(&plan, &handlers).expect("create options");
    let shim_def = options
        .tools
        .definitions
        .as_deref()
        .expect("definitions")
        .iter()
        .find(|tool| tool.name == "health__ping")
        .expect("health__ping registered");
    let handler = shim_def.handler().expect("handler attached");

    let mut inv = ToolInvocation::default();
    inv.session_id = SessionId::new("session-zero");
    inv.tool_call_id = "call-zero-arg".to_owned();
    inv.tool_name = "health__ping".to_owned();
    inv.arguments = Value::Null;

    let res = handler.call(inv).await.expect("zero-arg ok");
    match res {
        ToolResult::Expanded(expanded) => assert_eq!(expanded.text_result_for_llm, "pong"),
        ToolResult::Text(text) => assert_eq!(text, "pong"),
        other => panic!("unexpected result: {other:?}"),
    }

    let recorded = forwarder.calls.lock().unwrap();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].2, "health__ping");
    assert_eq!(recorded[0].3, json!({}));
}

struct RecordingQuestions {
    asked: Mutex<Vec<Question>>,
    answer: String,
}

#[async_trait]
impl QuestionSink for RecordingQuestions {
    async fn ask(&self, question: Question) -> Result<String, QuestionError> {
        self.asked.lock().unwrap().push(question);
        Ok(self.answer.clone())
    }
}

#[tokio::test]
async fn built_in_client_tools_route_ask_owner_to_question_sink_and_others_to_forwarder() {
    let forwarder = Arc::new(ScriptedForwarder::new(vec![Ok(ToolCallResult {
        call_id: "call-ctx".to_owned(),
        outcome: ToolCallOutcome::Ok,
        code: None,
        message: None,
        content: Some(json!({"planSummary": "Ship BYOC"})),
        structured_content: None,
        result_blob: None,
    })]));
    let questions = Arc::new(RecordingQuestions {
        asked: Mutex::new(Vec::new()),
        answer: "blue".to_owned(),
    });
    let plan = plan_session(&SessionSpec {
        session_id: "session-7".to_owned(),
        role: Role::Planner,
        model: None,
        reasoning_effort: None,
        instructions: String::new(),
        loadout: LoadoutSpec::default(),
    })
    .expect("valid plan");
    let handlers = Handlers {
        role: Role::Planner,
        write_scope: WriteScope::default(),
        forwarder: forwarder.clone(),
        questions: questions.clone(),
        tokens: Arc::new(Unused),
        gate: Arc::new(RwLock::new(ToolGate::new(
            Role::Planner,
            plan.all_client_tool_names(),
            vec![],
        ))),
        hooks: None,
    };
    let options = create_options(&plan, &handlers).expect("create options");
    let defs = options.tools.definitions.as_deref().expect("definitions");

    let ask_handler = defs
        .iter()
        .find(|t| t.name == "ask_owner")
        .expect("ask_owner registered")
        .handler()
        .expect("ask_owner handler");
    let mut ask_inv = ToolInvocation::default();
    ask_inv.session_id = SessionId::new("session-7");
    ask_inv.tool_call_id = "call-ask".to_owned();
    ask_inv.tool_name = "ask_owner".to_owned();
    ask_inv.arguments = json!({"question": "Which color?", "choices": ["red", "blue"]});
    let ask_res = ask_handler.call(ask_inv).await.expect("ask_owner result");
    match ask_res {
        ToolResult::Text(text) => assert_eq!(text, json!({"answer": "blue"}).to_string()),
        other => panic!("expected Text answer, got {other:?}"),
    }
    {
        let asked = questions.asked.lock().unwrap();
        assert_eq!(asked.len(), 1);
        assert_eq!(asked[0].source, QuestionSource::AskOwner);
        assert_eq!(asked[0].question_id, "call-ask");
        assert_eq!(asked[0].text, "Which color?");
        assert_eq!(asked[0].choices, vec!["red", "blue"]);
    }

    let ctx_handler = defs
        .iter()
        .find(|t| t.name == "get_run_context")
        .expect("get_run_context registered")
        .handler()
        .expect("get_run_context handler");
    let mut ctx_inv = ToolInvocation::default();
    ctx_inv.session_id = SessionId::new("session-7");
    ctx_inv.tool_call_id = "call-ctx".to_owned();
    ctx_inv.tool_name = "get_run_context".to_owned();
    ctx_inv.arguments = json!({});
    let ctx_res = ctx_handler.call(ctx_inv).await.expect("ctx result");
    match ctx_res {
        ToolResult::Text(text) => assert_eq!(text, json!({"planSummary": "Ship BYOC"}).to_string()),
        other => panic!("expected Text context, got {other:?}"),
    }
    let forwarded = forwarder.calls.lock().unwrap();
    assert_eq!(forwarded.len(), 1);
    assert_eq!(forwarded[0].2, "get_run_context");
}

#[test]
fn create_and_resume_options_wire_open_plugins_and_selected_agent() {
    let plan = plan_session(&SessionSpec {
        session_id: "session-merger-1".to_owned(),
        role: Role::Merger,
        model: None,
        reasoning_effort: None,
        instructions: "Resolve merge conflicts.".to_owned(),
        loadout: LoadoutSpec {
            plugin_directories: vec![
                Role::Merger.default_plugin_directory().to_owned(),
                "/loadout/plugins/owner-extra".to_owned(),
            ],
            selected_agent: Some(Role::Merger.default_agent_name().to_owned()),
            ..LoadoutSpec::default()
        },
    })
    .expect("valid plan");
    let handlers = handlers(None);
    let create = create_options(&plan, &handlers).expect("create options");
    let resume = resume_options(&plan, &handlers).expect("resume options");

    let expected_plugins = Some(vec![
        PathBuf::from("/loadout/plugins/factory-merger"),
        PathBuf::from("/loadout/plugins/owner-extra"),
    ]);
    assert_eq!(create.plugins.directories, expected_plugins);
    assert_eq!(resume.plugins.directories, expected_plugins);
    assert_eq!(create.agents.selected.as_deref(), Some("merger"));
    assert_eq!(resume.agents.selected.as_deref(), Some("merger"));
    assert_eq!(create.agents.local_discovery_only, Some(true));
    assert_eq!(resume.agents.local_discovery_only, Some(true));
}

#[test]
fn create_and_resume_options_ignore_blank_plugin_and_agent_values() {
    let mut plan = plan_session(&SessionSpec {
        session_id: "session-blank-1".to_owned(),
        role: Role::Planner,
        model: None,
        reasoning_effort: None,
        instructions: String::new(),
        loadout: LoadoutSpec::default(),
    })
    .expect("valid plan");
    plan.plugin_directories = vec!["".to_owned(), "   ".to_owned()];
    plan.selected_agent = Some(" \t ".to_owned());

    let handlers = handlers(None);
    let create = create_options(&plan, &handlers).expect("create options");
    let resume = resume_options(&plan, &handlers).expect("resume options");

    assert_eq!(create.plugins.directories, None);
    assert_eq!(resume.plugins.directories, None);
    assert_eq!(create.agents.selected, None);
    assert_eq!(resume.agents.selected, None);
    assert_eq!(create.agents.local_discovery_only, None);
    assert_eq!(resume.agents.local_discovery_only, None);
}

#[test]
fn create_and_resume_options_reject_plugin_directories_outside_loadout() {
    let mut plan = plan_session(&SessionSpec {
        session_id: "session-containment-1".to_owned(),
        role: Role::Planner,
        model: None,
        reasoning_effort: None,
        instructions: String::new(),
        loadout: LoadoutSpec::default(),
    })
    .expect("valid plan");
    // Populate `plan.plugin_directories` directly to verify `configure!` enforces `/loadout`
    // containment on both create and resume options even if `plan_session` was bypassed.
    plan.plugin_directories = vec![
        "plugins/foo".to_owned(),
        ".".to_owned(),
        "/workspace/.copilot/plugin".to_owned(),
        "/loadoutx/plugin".to_owned(),
        "/loadout/../workspace/plugin".to_owned(),
        "/loadout/plugins/foo\0bar".to_owned(),
        "/loadout\\..\\workspace\\plugin".to_owned(),
        "/loadout/plugins/factory-planner".to_owned(),
    ];

    let handlers = handlers(None);
    let create = create_options(&plan, &handlers).expect("create options");
    let resume = resume_options(&plan, &handlers).expect("resume options");
    let expected = Some(vec![PathBuf::from("/loadout/plugins/factory-planner")]);
    assert_eq!(create.plugins.directories, expected);
    assert_eq!(resume.plugins.directories, expected);

    // When every entry is rejected, `options.plugins.directories` stays `None`.
    plan.plugin_directories = vec![
        "plugins/foo".to_owned(),
        ".".to_owned(),
        "/workspace/.copilot/plugin".to_owned(),
        "/loadoutx/plugin".to_owned(),
        "/loadout/../workspace/plugin".to_owned(),
    ];
    let create = create_options(&plan, &handlers).expect("create options");
    let resume = resume_options(&plan, &handlers).expect("resume options");
    assert_eq!(create.plugins.directories, None);
    assert_eq!(resume.plugins.directories, None);
}

fn missing(tool: &str) -> Blocked {
    Blocked::DefinitionMissing {
        server: "docs".to_owned(),
        tool: tool.to_owned(),
    }
}

#[test]
fn a_new_session_waits_only_while_pinned_tools_are_missing() {
    // An MCP server may still be starting, so its pinned tools are missing for a moment.
    assert!(wait_for_tools(&[missing("search")]));
    assert!(wait_for_tools(&[missing("search"), missing("fetch")]));
    // Nothing to wait for.
    assert!(!wait_for_tools(&[]));
    // A changed definition refuses at once, even beside a missing one.
    let changed = Blocked::DefinitionChanged {
        server: "docs".to_owned(),
        tool: "search".to_owned(),
    };
    assert!(!wait_for_tools(std::slice::from_ref(&changed)));
    assert!(!wait_for_tools(&[missing("fetch"), changed]));
}

#[test]
fn recognizes_every_tool_change_event() {
    for event in [
        SessionEventType::SessionToolsUpdated,
        SessionEventType::SessionMcpServerToolsLoaded,
        SessionEventType::McpToolsListChanged,
        SessionEventType::SessionMcpServersLoaded,
        SessionEventType::SessionMcpServerRemoved,
    ] {
        assert!(is_tools_event(&event), "{event:?}");
    }
    for event in [
        SessionEventType::SessionIdle,
        SessionEventType::SessionStart,
    ] {
        assert!(!is_tools_event(&event), "{event:?}");
    }
}

#[tokio::test]
async fn settled_tools_reobserves_on_mcp_events_and_lag() {
    for trigger in [
        ToolWaitEvent::Event(SessionEventType::SessionToolsUpdated),
        ToolWaitEvent::Event(SessionEventType::SessionMcpServerToolsLoaded),
        ToolWaitEvent::Event(SessionEventType::McpToolsListChanged),
        ToolWaitEvent::Event(SessionEventType::SessionMcpServersLoaded),
        ToolWaitEvent::Event(SessionEventType::SessionMcpServerRemoved),
        ToolWaitEvent::Lagged,
    ] {
        let mut observations = VecDeque::from([vec![missing("search")], vec![]]);
        let mut events =
            VecDeque::from([ToolWaitEvent::Event(SessionEventType::SessionIdle), trigger]);
        let mut observe_calls = 0usize;
        let result = settled_tools_until(
            Duration::from_secs(5),
            async || {
                observe_calls += 1;
                Ok(observations.pop_front().unwrap_or_default())
            },
            async || events.pop_front().unwrap_or(ToolWaitEvent::Closed),
        )
        .await
        .expect("re-observation should succeed");
        assert!(result.is_empty());
        assert_eq!(observe_calls, 2);
    }
}

#[tokio::test]
async fn settled_tools_observes_once_more_at_the_deadline() {
    let mut observe_calls = 0usize;
    let result = settled_tools_until(
        Duration::from_millis(20),
        async || {
            observe_calls += 1;
            if observe_calls == 1 {
                Ok(vec![missing("search")])
            } else {
                Ok(vec![])
            }
        },
        async || std::future::pending::<ToolWaitEvent>().await,
    )
    .await
    .expect("final observation at deadline should succeed");
    assert!(result.is_empty());
    assert_eq!(observe_calls, 2);
}

#[tokio::test]
async fn settled_tools_stops_immediately_on_changed_definition_or_closed_stream() {
    let changed = Blocked::DefinitionChanged {
        server: "docs".to_owned(),
        tool: "search".to_owned(),
    };
    let mut observe_calls = 0usize;
    let mut event_calls = 0usize;
    let result = settled_tools_until(
        Duration::from_secs(5),
        async || {
            observe_calls += 1;
            Ok(vec![changed.clone()])
        },
        async || {
            event_calls += 1;
            std::future::pending::<ToolWaitEvent>().await
        },
    )
    .await
    .expect("changed definition should return immediately");
    assert_eq!(result, vec![changed]);
    assert_eq!(observe_calls, 1);
    assert_eq!(event_calls, 0);

    let mut observe_calls = 0usize;
    let result = settled_tools_until(
        Duration::from_secs(5),
        async || {
            observe_calls += 1;
            Ok(vec![missing("search")])
        },
        async || ToolWaitEvent::Closed,
    )
    .await
    .expect("closed stream should return last mismatches");
    assert_eq!(result, vec![missing("search")]);
    assert_eq!(observe_calls, 1);
}

#[test]
fn structured_only_mcp_replies_ignore_empty_content_array() {
    let structured = json!({"ticketId": "T-42", "status": "created"});

    let ok_res = super::tool_call_result_to_sdk(ToolCallResult {
        call_id: "c-struct-ok".to_owned(),
        outcome: ToolCallOutcome::Ok,
        code: None,
        message: None,
        content: Some(json!([])),
        structured_content: Some(structured.clone()),
        result_blob: None,
    });
    match ok_res {
        ToolResult::Text(text) => assert_eq!(text, structured.to_string()),
        other => panic!("expected Text with structured content, got {other:?}"),
    }

    let err_res = super::tool_call_result_to_sdk(ToolCallResult {
        call_id: "c-struct-err".to_owned(),
        outcome: ToolCallOutcome::ToolError,
        code: None,
        message: None,
        content: Some(json!([])),
        structured_content: Some(json!({"error": "rate_limited"})),
        result_blob: None,
    });
    match err_res {
        ToolResult::Expanded(expanded) => {
            assert_eq!(expanded.text_result_for_llm, r#"{"error":"rate_limited"}"#);
            assert_eq!(
                expanded.error.as_deref(),
                Some(r#"{"error":"rate_limited"}"#)
            );
        }
        other => panic!("expected Expanded failure with structured error, got {other:?}"),
    }
}
