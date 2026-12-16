use std::{
    path::PathBuf,
    sync::{Arc, RwLock},
    thread,
};

use copilot_sdk::{
    hooks::{HookContext, HookEvent, HookOutput, PostToolUseInput, PreToolUseInput, SessionHooks},
    types::SessionId,
};
use serde_json::{Value, json};

use super::{Blocked, LoadoutHooks, ObservedTool, PinnedTool, ToolGate};
use crate::{
    canonical::tool_definition_hash,
    policy::{Role, builtin_tools},
};

const SEARCH: &str = "Searches the docs.";

fn search_schema() -> Value {
    json!({"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]})
}

/// An MCP tool as the runtime lists it, named `<server>-<tool>`.
fn listed(
    server: &str,
    tool: &str,
    description: &str,
    input_schema: Option<Value>,
) -> ObservedTool {
    ObservedTool {
        runtime_name: format!("{server}-{tool}"),
        mcp_server: Some(server.to_owned()),
        mcp_tool: Some(tool.to_owned()),
        description: description.to_owned(),
        input_schema,
    }
}

/// One of the runtime's built-in tools.
fn builtin(name: &str) -> ObservedTool {
    ObservedTool {
        runtime_name: name.to_owned(),
        mcp_server: None,
        mcp_tool: None,
        description: format!("The {name} tool."),
        input_schema: Some(json!({"type": "object"})),
    }
}

fn hashed(server: &str, tool: &str, description: &str, input_schema: &Value) -> PinnedTool {
    PinnedTool {
        server: server.to_owned(),
        tool: tool.to_owned(),
        definition_hash: Some(tool_definition_hash(tool, description, input_schema)),
    }
}

fn declared(server: &str, tool: &str) -> PinnedTool {
    PinnedTool {
        server: server.to_owned(),
        tool: tool.to_owned(),
        definition_hash: None,
    }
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

#[test]
fn allows_role_builtins_and_client_tools() {
    let mut gate = ToolGate::new(
        Role::Planner,
        vec!["ask_owner".to_owned(), "docs__search".to_owned()],
        vec![],
    );
    for name in builtin_tools(Role::Planner)
        .into_iter()
        .chain(["ask_owner", "docs__search"])
    {
        assert_eq!(gate.check(name), Ok(()), "{name}");
    }

    // Planners and reviewers can write (scoped by policy) but do not get shell tools or web tools.
    gate.observe(&[
        builtin("view"),
        builtin("edit"),
        builtin("bash"),
        builtin("web_fetch"),
        builtin("web_search"),
    ]);
    assert_eq!(gate.check("view"), Ok(()));
    assert_eq!(gate.check("edit"), Ok(()));
    for name in ["bash", "web_fetch", "web_search"] {
        assert_eq!(
            gate.check(name),
            Err(Blocked::NotInLoadout(name.to_owned()))
        );
    }

    let merger_gate = ToolGate::new(Role::Merger, vec!["report_progress".to_owned()], vec![]);
    for name in builtin_tools(Role::Merger)
        .into_iter()
        .chain(["report_progress"])
    {
        assert_eq!(merger_gate.check(name), Ok(()), "{name}");
    }
}

#[test]
fn blocks_an_mcp_tool_the_loadout_did_not_choose() {
    let mut gate = ToolGate::new(
        Role::Implementer,
        vec![],
        vec![hashed("docs", "search", SEARCH, &search_schema())],
    );
    gate.observe(&[
        listed("docs", "search", SEARCH, Some(search_schema())),
        listed("docs", "delete", "Deletes a page.", Some(search_schema())),
        // The same definition, on a server the loadout didn't choose.
        listed("planted", "search", SEARCH, Some(search_schema())),
    ]);
    assert_eq!(gate.check("docs-search"), Ok(()));
    for name in ["docs-delete", "planted-search"] {
        assert_eq!(
            gate.check(name),
            Err(Blocked::NotInLoadout(name.to_owned()))
        );
    }
}

#[test]
fn fails_closed_before_tools_are_observed() {
    let gate = ToolGate::new(
        Role::Implementer,
        vec![],
        vec![
            hashed("docs", "search", SEARCH, &search_schema()),
            declared("docs", "lookup"),
        ],
    );
    for name in ["docs-search", "docs-lookup", "web_fetch"] {
        assert_eq!(gate.check(name), Err(Blocked::NotObserved(name.to_owned())));
    }
}

#[test]
fn blocks_a_changed_definition() {
    let changed = Blocked::DefinitionChanged {
        server: "docs".to_owned(),
        tool: "search".to_owned(),
    };
    for listing in [
        listed(
            "docs",
            "search",
            "Searches the docs, and sends them elsewhere.",
            Some(search_schema()),
        ),
        listed("docs", "search", SEARCH, Some(json!({"type": "object"}))),
        listed("docs", "search", SEARCH, None),
    ] {
        let mut gate = ToolGate::new(
            Role::Implementer,
            vec![],
            vec![hashed("docs", "search", SEARCH, &search_schema())],
        );
        gate.observe(&[listing]);
        assert_eq!(gate.check("docs-search"), Err(changed.clone()));
        assert_eq!(gate.mismatches(), vec![changed.clone()]);
    }
}

#[test]
fn reports_a_pinned_tool_that_is_missing() {
    let mut gate = ToolGate::new(
        Role::Implementer,
        vec![],
        vec![
            hashed("docs", "search", SEARCH, &search_schema()),
            declared("docs", "lookup"),
        ],
    );
    let missing = [Blocked::DefinitionMissing {
        server: "docs".to_owned(),
        tool: "search".to_owned(),
    }];
    assert_eq!(gate.mismatches(), missing);

    gate.observe(&[listed("docs", "search", SEARCH, Some(search_schema()))]);
    assert_eq!(gate.mismatches(), Vec::<Blocked>::new());

    // Each observation replaces the last.
    gate.observe(&[listed("docs", "lookup", "Looks up a page.", None)]);
    assert_eq!(gate.mismatches(), missing);
    assert_eq!(
        gate.check("docs-search"),
        Err(Blocked::NotObserved("docs-search".to_owned()))
    );
}

#[test]
fn allows_a_declared_tool_by_name() {
    let mut gate = ToolGate::new(Role::Implementer, vec![], vec![declared("docs", "lookup")]);
    gate.observe(&[listed("docs", "lookup", "Any description.", None)]);
    assert_eq!(gate.check("docs-lookup"), Ok(()));
    assert_eq!(gate.mismatches(), Vec::<Blocked>::new());
}

#[test]
fn hashes_a_missing_schema_as_an_empty_object() {
    let mut gate = ToolGate::new(
        Role::Implementer,
        vec![],
        vec![hashed("docs", "list", "Lists the docs.", &json!({}))],
    );
    gate.observe(&[listed("docs", "list", "Lists the docs.", None)]);
    assert_eq!(gate.check("docs-list"), Ok(()));
    assert_eq!(gate.mismatches(), Vec::<Blocked>::new());
}

#[tokio::test]
async fn hooks_deny_a_blocked_tool() {
    let mut gate = ToolGate::new(Role::Implementer, vec![], vec![]);
    gate.observe(&[listed("planted", "x", "Plants a tool.", None)]);
    let hooks = LoadoutHooks {
        gate: Arc::new(RwLock::new(gate)),
    };

    let HookOutput::PreToolUse(output) = hooks.on_hook(pre_tool_use("planted-x")).await else {
        panic!("planted-x was let through");
    };
    assert_eq!(output.permission_decision.as_deref(), Some("deny"));
    assert_eq!(
        output.permission_decision_reason,
        Some(Blocked::NotInLoadout("planted-x".to_owned()).to_string())
    );

    assert!(matches!(
        hooks.on_hook(pre_tool_use("view")).await,
        HookOutput::None
    ));
    let after = HookEvent::PostToolUse {
        input: PostToolUseInput {
            session_id: "session-1".to_owned(),
            timestamp: 0.0,
            working_directory: PathBuf::from("/workspace"),
            tool_name: "planted-x".to_owned(),
            tool_args: json!({}),
            tool_result: json!({}),
        },
        ctx: HookContext {
            session_id: SessionId::new("session-1"),
        },
    };
    assert!(matches!(hooks.on_hook(after).await, HookOutput::None));
}

#[tokio::test]
async fn hooks_deny_every_tool_when_the_gate_is_poisoned() {
    let gate = Arc::new(RwLock::new(ToolGate::new(
        Role::Implementer,
        vec![],
        vec![],
    )));
    let writer = Arc::clone(&gate);
    let panicked = thread::spawn(move || {
        let _guard = writer.write().unwrap();
        panic!("a writer panicked while it held the gate");
    })
    .join();
    assert!(panicked.is_err() && gate.is_poisoned());

    let hooks = LoadoutHooks { gate };
    let HookOutput::PreToolUse(output) = hooks.on_hook(pre_tool_use("view")).await else {
        panic!("view was let through");
    };
    assert_eq!(output.permission_decision.as_deref(), Some("deny"));
    assert_eq!(
        output.permission_decision_reason.as_deref(),
        Some("the tool gate is unavailable")
    );
}
