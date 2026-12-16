use super::{
    Decision, Permission, READ_TOOLS, Role, SHARED_TOOLS, SHELL_TOOLS, WRITE_TOOLS, WriteScope,
    builtin_tools, decide, decide_scoped, is_within_loadout,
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
    let scoped = [READ_TOOLS, WRITE_TOOLS, SHARED_TOOLS].concat();
    let full = [READ_TOOLS, SHELL_TOOLS, WRITE_TOOLS, SHARED_TOOLS].concat();
    assert_eq!(builtin_tools(Role::Planner), scoped);
    assert_eq!(builtin_tools(Role::Reviewer), scoped);
    assert_eq!(builtin_tools(Role::Implementer), full);
    assert_eq!(builtin_tools(Role::Merger), full);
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
        (Role::Reviewer, Permission::Shell, false),
        (Role::Implementer, Permission::Shell, true),
        (Role::Merger, Permission::Shell, true),
        (Role::Implementer, write("/workspace/src/a.rs"), true),
        (Role::Implementer, write("/workspace"), true),
        (
            Role::Implementer,
            write("/workspace/./src//b/../a.rs"),
            true,
        ),
        (Role::Merger, write("/workspace/src/a.rs"), true),
        (Role::Merger, write("/workspace"), true),
        (Role::Merger, write("/workspace/./src//b/../a.rs"), true),
        (Role::Reviewer, write("/workspace/a"), false),
        (Role::Planner, write("/workspace/a"), false),
        (Role::Implementer, write("/workspace/.git/config"), false),
        (Role::Implementer, write("/workspace/.git"), false),
        (Role::Merger, write("/workspace/.git/config"), false),
        (Role::Merger, write("/workspace/.git"), false),
        (
            Role::Implementer,
            write("/workspace/sub/.git/hooks/pre-commit"),
            false,
        ),
        (
            Role::Implementer,
            write("/workspace/.github/workflows/ci.yml"),
            false,
        ),
        (
            Role::Implementer,
            write("/workspace/.github/workflows"),
            false,
        ),
        (
            Role::Merger,
            write("/workspace/.github/workflows/ci.yml"),
            false,
        ),
        (
            Role::Implementer,
            write("/workspace/docs/../../workspace/.git/HEAD"),
            false,
        ),
        (Role::Implementer, write("/workspace/../etc/passwd"), false),
        (Role::Implementer, write("/workspace/../workspace/a"), false),
        (Role::Implementer, write("/x/../workspace/a"), false),
        (Role::Implementer, write("/workspacex/a"), false),
        (Role::Implementer, write("/loadout/a"), false),
        (
            Role::Merger,
            write("/loadout/plugins/factory-merger/plugin.json"),
            false,
        ),
        (Role::Implementer, write("src/a.rs"), false),
        (Role::Planner, read("/loadout/skills/x/SKILL.md"), true),
        (
            Role::Merger,
            read("/loadout/plugins/factory-merger/com.github.copilot/agents/merger.agent.md"),
            true,
        ),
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
        (Role::Merger, Permission::Url, false),
        (Role::Merger, Permission::Other, false),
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

#[test]
fn planner_and_reviewer_can_write_only_inside_allowed_prefixes() {
    let write = |path: &str| Permission::Write {
        path: path.to_owned(),
    };
    let scope = WriteScope {
        allowed_prefixes: vec!["docs/plans/issue-42/".to_owned()],
    };
    let abs_scope = WriteScope {
        allowed_prefixes: vec!["/workspace/docs/plans/issue-42/".to_owned()],
    };

    for role in [Role::Planner, Role::Reviewer] {
        let g = gate(role);

        // Shell is always denied for Planner and Reviewer.
        assert!(
            matches!(
                decide_scoped(role, &Permission::Shell, &g, &scope),
                Decision::Deny(_)
            ),
            "{role:?} must not run shell"
        );

        // Writes inside allowed_prefixes are allowed (both relative and /workspace-prefixed forms).
        for active_scope in [&scope, &abs_scope] {
            for allowed_path in [
                "/workspace/docs/plans/issue-42/plan.md",
                "/workspace/docs/plans/issue-42/adr.md",
                "/workspace/docs/plans/issue-42/reviews/piece-1-round-1.md",
                "/workspace/docs/plans/issue-42/sub/../plan.md",
            ] {
                assert_eq!(
                    decide_scoped(role, &write(allowed_path), &g, active_scope),
                    Decision::Allow,
                    "{role:?} {allowed_path}"
                );
            }

            // Review Focus #1: path traversal, sibling prefix, outside prefix, .git, .github/workflows.
            for denied_path in [
                "/workspace/docs/plans/issue-42/../../../src/app.ts",
                "/workspace/docs/plans/issue-42/../issue-43/plan.md",
                "/workspace/docs/plans/issue-420/plan.md",
                "/workspace/docs/plans/issue-42",
                "/workspace/src/main.rs",
                "/workspace/.git/config",
                "/workspace/docs/plans/issue-42/.git/config",
                "/workspace/.github/workflows/ci.yml",
                "/workspace/docs/plans/issue-42/../../../.github/workflows/ci.yml",
                "/workspace/docs/plans/issue-42/../../../../etc/passwd",
                "docs/plans/issue-42/plan.md",
            ] {
                assert!(
                    matches!(
                        decide_scoped(role, &write(denied_path), &g, active_scope),
                        Decision::Deny(_)
                    ),
                    "{role:?} must deny {denied_path}"
                );
            }
        }

        // Empty scope denies every write for Planner and Reviewer.
        assert!(matches!(
            decide_scoped(
                role,
                &write("/workspace/docs/plans/issue-42/plan.md"),
                &g,
                &WriteScope::default()
            ),
            Decision::Deny(_)
        ));
    }

    // Unsafe prefixes in WriteScope are ignored and cannot widen access.
    let unsafe_scope = WriteScope {
        allowed_prefixes: vec![
            "docs/../src/".to_owned(),
            ".git/".to_owned(),
            ".github/workflows/".to_owned(),
            "/etc/".to_owned(),
            "/workspace/".to_owned(),
            "".to_owned(),
        ],
    };
    let planner_gate = gate(Role::Planner);
    for path in [
        "/workspace/src/main.rs",
        "/workspace/.git/config",
        "/workspace/.github/workflows/ci.yml",
        "/etc/passwd",
        "/workspace/README.md",
    ] {
        assert!(
            matches!(
                decide_scoped(Role::Planner, &write(path), &planner_gate, &unsafe_scope),
                Decision::Deny(_)
            ),
            "unsafe prefix must not allow {path}"
        );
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
