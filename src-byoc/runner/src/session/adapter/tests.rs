use std::{
    path::PathBuf,
    sync::{Arc, RwLock},
};

use async_trait::async_trait;
use copilot_sdk::{
    PermissionRequestData,
    hooks::{HookContext, HookEvent, HookOutput, PreToolUseInput, SessionHooks},
    session_events::{
        PermissionRequest, PermissionRequestCustomTool, PermissionRequestMcp,
        PermissionRequestRead, PermissionRequestShell, PermissionRequestUrl,
        PermissionRequestWrite,
    },
    types::SessionId,
};
use serde_json::{Value, json};

use super::{Handlers, answer, create_options, permissions, resume_options};
use crate::{
    factory_tools::{
        FactoryTool, ForwardError, Question, QuestionError, QuestionSink, ToolForwarder,
    },
    gate::ToolGate,
    policy::{Decision, Permission, Role},
    session::{LoadoutSpec, SessionSpec, plan_session},
    token::{SecretToken, TokenError, TokenReason, TokenSource},
};

const LINK: &str = "/workspace/link";
/// Where the link leads: the runtime's own configuration, outside the workspace.
const RUNTIME_CONFIG: &str = "/copilot-home/.copilot/config.json";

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
    ] {
        assert_eq!(
            permissions(&asked(request.clone())),
            [Permission::Other],
            "{request}"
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
        loadout: LoadoutSpec {
            mcp_servers: vec![],
            pinned: vec![],
        },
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
    let failing: Arc<dyn SessionHooks> = Arc::new(LetEverythingThrough);
    for installed in installed_hooks(&handlers(Some(Arc::clone(&failing)))) {
        assert!(Arc::ptr_eq(&installed, &failing));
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
