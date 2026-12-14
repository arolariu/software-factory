use super::{
    Decision, Permission, READ_TOOLS, Role, SHARED_TOOLS, SHELL_TOOLS, WRITE_TOOLS, builtin_tools,
    decide, is_within_loadout,
};
use crate::gate::{ObservedTool, PinnedTool, ToolGate};

#[test]
fn role_metadata_and_serde_cover_all_four_roles() {
    for (role, expected_name, expected_plugin_dir) in [
        (Role::Planner, "planner", "/loadout/plugins/factory-planner"),
        (
            Role::Implementer,
            "implementer",
            "/loadout/plugins/factory-implementer",
        ),
        (
            Role::Reviewer,
            "reviewer",
            "/loadout/plugins/factory-reviewer",
        ),
        (Role::Merger, "merger", "/loadout/plugins/factory-merger"),
    ] {
        assert_eq!(role.default_agent_name(), expected_name);
        assert_eq!(role.default_plugin_directory(), expected_plugin_dir);
        let serialized = serde_json::to_string(&role).unwrap();
        assert_eq!(serialized, format!("\"{expected_name}\""));
        let deserialized: Role = serde_json::from_str(&serialized).unwrap();
        assert_eq!(deserialized, role);
    }
}

#[test]
fn role_tool_lists() {
    let expected = [READ_TOOLS, SHELL_TOOLS, WRITE_TOOLS, SHARED_TOOLS].concat();
    for role in [
        Role::Planner,
        Role::Implementer,
        Role::Reviewer,
        Role::Merger,
    ] {
        assert_eq!(builtin_tools(role), expected, "{role:?}");
    }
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
    let all_roles = [
        Role::Planner,
        Role::Implementer,
        Role::Reviewer,
        Role::Merger,
    ];
    for role in all_roles {
        for (permission, allowed) in [
            (Permission::Shell, true),
            (write("/workspace/src/a.rs"), true),
            (write("/workspace"), true),
            (write("/workspace/./src//b/../a.rs"), true),
            (write("/workspace/../etc/passwd"), false),
            (write("/workspace/../workspace/a"), false),
            (write("/x/../workspace/a"), false),
            (write("/workspacex/a"), false),
            (write("/loadout/a"), false),
            (write("/loadout/plugins/factory-merger/plugin.json"), false),
            (write("src/a.rs"), false),
            (read("/loadout/skills/x/SKILL.md"), true),
            (
                read("/loadout/plugins/factory-merger/com.github.copilot/agents/merger.agent.md"),
                true,
            ),
            (read("/workspace/README.md"), true),
            (read("/copilot-home/.copilot/config.json"), false),
            (read("/loadout/../copilot-home/x"), false),
            (client_tool("get_run_context"), true),
            (client_tool("submit_plan"), false),
            (mcp("docs-search"), true),
            (mcp("planted-x"), false),
            (Permission::Url, false),
            (Permission::Other, false),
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
}

#[test]
fn is_within_loadout_enforces_loadout_containment() {
    for valid in [
        "/loadout",
        "/loadout/",
        "/loadout/plugins/factory-planner",
        "/loadout/plugins/a/../factory-planner",
    ] {
        assert!(is_within_loadout(valid), "expected valid: {valid:?}");
    }
    for invalid in [
        "",
        ".",
        "plugins/foo",
        "loadout/plugins/foo",
        "/workspace/.copilot/plugin",
        "/copilot-home/.copilot/plugin",
        "/loadoutx/plugin",
        "/loadout/../workspace/plugin",
        "/loadout/plugins/../../workspace/plugin",
        "/loadout/..",
        "/loadout/plugins/foo\0bar",
        "/loadout\\..\\workspace\\plugin",
        "/loadout/plugins\\..\\..\\workspace",
        "//loadout/plugins/factory-planner",
    ] {
        assert!(!is_within_loadout(invalid), "expected invalid: {invalid:?}");
    }
}
