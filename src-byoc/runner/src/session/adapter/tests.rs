use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    path::PathBuf,
    sync::{Arc, RwLock},
    time::Duration,
};

use async_trait::async_trait;
use copilot_sdk::{
    McpServerConfig, PermissionRequestData,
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
use zeroize::Zeroizing;

use super::{
    Handlers, ToolWaitEvent, answer, create_options, is_tools_event, permissions, resume_options,
    settled_tools_until, wait_for_tools,
};
use crate::{
    factory_tools::{
        FactoryTool, ForwardError, Question, QuestionError, QuestionSink, ToolForwarder,
    },
    gate::{Blocked, ToolGate},
    policy::{Decision, Permission, Role},
    session::{LoadoutSpec, McpServerSpec, McpTransport, SessionSpec, plan_session},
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
            answer(Role::Implementer, &data, &gate),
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
    assert_eq!(
        answer(Role::Implementer, &write_through_the_link(), &gate),
        Decision::Deny(format!("{RUNTIME_CONFIG:?} is outside /workspace"))
    );

    // The same write, where the path is no link, is allowed.
    let direct = sent(PermissionRequest::Write(PermissionRequestWrite {
        file_name: LINK.to_owned(),
        resolved_path: Some(LINK.to_owned()),
        ..PermissionRequestWrite::default()
    }));
    assert_eq!(answer(Role::Implementer, &direct, &gate), Decision::Allow);
}

#[test]
fn denies_an_implementer_patch_that_edits_a_file_out_of_the_workspace() {
    let gate = ToolGate::new(Role::Implementer, vec![], vec![]);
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
        answer(Role::Implementer, &patch(RUNTIME_CONFIG), &gate),
        Decision::Deny(format!("{RUNTIME_CONFIG:?} is outside /workspace"))
    );
    assert_eq!(
        answer(Role::Implementer, &patch("/workspace/src/lib.rs"), &gate),
        Decision::Allow
    );
}

#[test]
fn denies_an_implementer_move_that_names_no_source() {
    let gate = ToolGate::new(Role::Implementer, vec![], vec![]);
    // Without file edits, as when the runtime has no complete preview, only the diff names the
    // source.
    assert_eq!(
        answer(Role::Implementer, &moved(None), &gate),
        Decision::Deny("the role's policy doesn't allow this".to_owned())
    );

    // The same move, with both of its ends among its file edits, is allowed.
    let both_ends = moved(Some(vec![edit(Some(MOVED_FROM), Some(MOVED_TO))]));
    assert_eq!(
        answer(Role::Implementer, &both_ends, &gate),
        Decision::Allow
    );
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
    async fn call(
        &self,
        _session_id: &str,
        _call_id: &str,
        _tool: FactoryTool,
        _input: Value,
    ) -> Result<Value, ForwardError> {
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
    });
    [
        create_options(&plan, handlers).hooks.handlers,
        resume_options(&plan, handlers).hooks.handlers,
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
            mcp_servers: vec![
                McpServerSpec {
                    key: "local-docs".to_owned(),
                    transport: McpTransport::Local {
                        command: "npx".to_owned(),
                        args: vec!["-y".to_owned(), "@example/docs-mcp".to_owned()],
                        env: BTreeMap::from([(
                            "API_KEY".to_owned(),
                            Zeroizing::new("local-secret".to_owned()),
                        )]),
                    },
                    tools: vec!["search".to_owned()],
                },
                McpServerSpec {
                    key: "remote-api".to_owned(),
                    transport: McpTransport::Http {
                        url: "https://mcp.example.com".to_owned(),
                        headers: BTreeMap::from([(
                            "Authorization".to_owned(),
                            Zeroizing::new("Bearer remote-secret".to_owned()),
                        )]),
                    },
                    tools: vec!["lookup".to_owned(), "list".to_owned()],
                },
            ],
            ..LoadoutSpec::default()
        },
    });
    let handlers = handlers(None);
    let create = create_options(&plan, &handlers);
    let resume = resume_options(&plan, &handlers);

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
            assert_eq!(options.working_directory, Some(PathBuf::from("/workspace")));

            let servers = options.mcp.servers.as_ref().expect("mcp servers");
            assert_eq!(servers.len(), 2);
            match servers.get("local-docs") {
                Some(McpServerConfig::Stdio(stdio)) => {
                    assert_eq!(stdio.command, "npx");
                    assert_eq!(stdio.args, vec!["-y", "@example/docs-mcp"]);
                    assert_eq!(stdio.tools, Some(vec!["search".to_owned()]));
                    assert_eq!(
                        stdio.env,
                        HashMap::from([("API_KEY".to_owned(), "local-secret".to_owned())])
                    );
                }
                other => panic!("expected stdio server for local-docs, got {other:?}"),
            }
            match servers.get("remote-api") {
                Some(McpServerConfig::Http(http)) => {
                    assert_eq!(http.url, "https://mcp.example.com");
                    assert_eq!(
                        http.tools,
                        Some(vec!["lookup".to_owned(), "list".to_owned()])
                    );
                    assert_eq!(
                        http.headers,
                        HashMap::from([(
                            "Authorization".to_owned(),
                            "Bearer remote-secret".to_owned(),
                        )])
                    );
                }
                other => panic!("expected http server for remote-api, got {other:?}"),
            }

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
            let expected_names: Vec<&str> =
                plan.client_tools.iter().map(|tool| tool.name()).collect();
            assert_eq!(definition_names, expected_names);

            let system_message = options.system_message.as_ref().expect("system message");
            assert_eq!(system_message.mode.as_deref(), Some("append"));
            assert_eq!(
                system_message.content.as_deref(),
                Some(plan.system_append.as_str())
            );

            assert_eq!(options.model, plan.model);
            assert_eq!(options.inference.reasoning_effort, plan.reasoning_effort);
            assert_eq!(options.plugins.directories, None);
            assert_eq!(options.agents.selected, None);
            assert_eq!(options.agents.local_discovery_only, None);
        }};
    }

    assert_plan_applied!(create);
    assert_plan_applied!(resume);
    assert_eq!(resume.continue_pending_work, Some(true));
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
    });
    let handlers = handlers(None);
    let create = create_options(&plan, &handlers);
    let resume = resume_options(&plan, &handlers);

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
    });
    plan.plugin_directories = vec!["".to_owned(), "   ".to_owned()];
    plan.selected_agent = Some(" \t ".to_owned());

    let handlers = handlers(None);
    let create = create_options(&plan, &handlers);
    let resume = resume_options(&plan, &handlers);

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
    });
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
    let create = create_options(&plan, &handlers);
    let resume = resume_options(&plan, &handlers);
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
    let create = create_options(&plan, &handlers);
    let resume = resume_options(&plan, &handlers);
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
