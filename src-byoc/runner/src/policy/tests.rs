use super::{
    Decision, Permission, READ_TOOLS, Role, SHARED_TOOLS, SHELL_TOOLS, WRITE_TOOLS, builtin_tools,
    decide,
};
use crate::gate::{ObservedTool, PinnedTool, ToolGate};

#[test]
fn role_tool_lists() {
    assert_eq!(
        builtin_tools(Role::Planner),
        [READ_TOOLS, SHARED_TOOLS].concat()
    );
    assert_eq!(
        builtin_tools(Role::Reviewer),
        [READ_TOOLS, SHELL_TOOLS, SHARED_TOOLS].concat()
    );
    assert_eq!(
        builtin_tools(Role::Implementer),
        [READ_TOOLS, SHELL_TOOLS, WRITE_TOOLS, SHARED_TOOLS].concat()
    );
}

/// A gate for `role` with the client tool `get_run_context` and the declared MCP tool
/// `docs-search`, after the runtime listed that tool and a planted one.
fn gate(role: Role) -> ToolGate {
    let mut gate = ToolGate::new(
        role,
        vec!["get_run_context".to_owned()],
        vec![PinnedTool {
            server: "docs".to_owned(),
            tool: "search".to_owned(),
            definition_hash: None,
        }],
    );
    let listed = |server: &str, tool: &str| ObservedTool {
        runtime_name: format!("{server}-{tool}"),
        mcp_server: Some(server.to_owned()),
        mcp_tool: Some(tool.to_owned()),
        description: String::new(),
        input_schema: None,
    };
    gate.observe(&[listed("docs", "search"), listed("planted", "x")]);
    gate
}

#[test]
fn role_decisions() {
    let write = |path: &str| Permission::Write {
        path: path.to_owned(),
    };
    let read = |path: &str| Permission::Read {
        path: path.to_owned(),
    };
    let mcp = |name: &str| Permission::Mcp {
        runtime_name: name.to_owned(),
    };
    let client_tool = |name: &str| Permission::ClientTool {
        name: name.to_owned(),
    };
    for (role, permission, allowed) in [
        (Role::Planner, Permission::Shell, false),
        (Role::Reviewer, Permission::Shell, true),
        (Role::Implementer, Permission::Shell, true),
        (Role::Implementer, write("/workspace/src/a.rs"), true),
        (Role::Implementer, write("/workspace"), true),
        (
            Role::Implementer,
            write("/workspace/./src//b/../a.rs"),
            true,
        ),
        (Role::Reviewer, write("/workspace/a"), false),
        (Role::Planner, write("/workspace/a"), false),
        (Role::Implementer, write("/workspace/../etc/passwd"), false),
        (Role::Implementer, write("/workspace/../workspace/a"), false),
        (Role::Implementer, write("/x/../workspace/a"), false),
        (Role::Implementer, write("/workspacex/a"), false),
        (Role::Implementer, write("/loadout/a"), false),
        (Role::Implementer, write("src/a.rs"), false),
        (Role::Planner, read("/loadout/skills/x/SKILL.md"), true),
        (Role::Planner, read("/workspace/README.md"), true),
        (
            Role::Planner,
            read("/copilot-home/.copilot/config.json"),
            false,
        ),
        (Role::Planner, read("/loadout/../copilot-home/x"), false),
        (Role::Reviewer, client_tool("get_run_context"), true),
        (Role::Reviewer, client_tool("submit_plan"), false),
        (Role::Reviewer, mcp("docs-search"), true),
        (Role::Reviewer, mcp("planted-x"), false),
        (Role::Implementer, Permission::Url, false),
        (Role::Implementer, Permission::Other, false),
    ] {
        let decision = decide(role, &permission, &gate(role));
        if allowed {
            assert_eq!(decision, Decision::Allow, "{role:?} {permission:?}");
        } else {
            assert!(
                matches!(&decision, Decision::Deny(reason) if !reason.is_empty()),
                "{role:?} {permission:?} gave {decision:?}"
            );
        }
    }
}
