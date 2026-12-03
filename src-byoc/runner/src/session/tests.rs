use std::collections::BTreeMap;

use zeroize::Zeroizing;

use super::{LoadoutSpec, McpServerSpec, McpTransport, SessionPlan, SessionSpec, plan_session};
use crate::{
    factory_tools::tools_for,
    policy::{Role, SHELL_TOOLS, WRITE_TOOLS, builtin_tools},
};

const ENV_SECRET: &str = "env-secret-value";
const HEADER_SECRET: &str = "header-secret-value";

fn spec(role: Role, mcp_servers: Vec<McpServerSpec>) -> SessionSpec {
    SessionSpec {
        session_id: "session-1".to_owned(),
        role,
        model: None,
        reasoning_effort: None,
        instructions: "Follow the approved plan.".to_owned(),
        loadout: LoadoutSpec {
            mcp_servers,
            pinned: vec![],
        },
    }
}

/// A local MCP server, `key`, from which the loadout chose `tools`.
fn local_server(key: &str, tools: &[&str]) -> McpServerSpec {
    McpServerSpec {
        key: key.to_owned(),
        transport: McpTransport::Local {
            command: "node".to_owned(),
            args: vec![format!("/loadout/mcp/{key}.mjs")],
            env: BTreeMap::new(),
        },
        tools: tools.iter().map(|tool| (*tool).to_owned()).collect(),
    }
}

fn offers(plan: &SessionPlan, name: &str) -> bool {
    plan.available_tools.iter().any(|tool| tool == name)
}

#[test]
fn implementer_plan_has_write_tools_and_its_factory_tools() {
    let plan = plan_session(&spec(Role::Implementer, vec![]));
    for name in ["edit", "bash", "report_progress"] {
        assert!(offers(&plan, name), "{name} is missing");
    }
    assert!(!offers(&plan, "submit_plan"));
    assert_eq!(plan.client_tools, tools_for(Role::Implementer));
}

#[test]
fn planner_plan_is_read_only() {
    let plan = plan_session(&spec(Role::Planner, vec![]));
    for name in SHELL_TOOLS.iter().chain(WRITE_TOOLS) {
        assert!(!offers(&plan, name), "{name} is offered");
    }
    assert!(offers(&plan, "submit_plan"));
}

#[test]
fn reviewer_plan_has_a_shell_but_no_writes() {
    let plan = plan_session(&spec(Role::Reviewer, vec![]));
    for name in SHELL_TOOLS {
        assert!(offers(&plan, name), "{name} is missing");
    }
    for name in WRITE_TOOLS {
        assert!(!offers(&plan, name), "{name} is offered");
    }
    assert!(offers(&plan, "submit_review"));
}

#[test]
fn mcp_tools_appear_only_when_chosen() {
    // The docs server also has a `delete` tool, which the loadout didn't choose, and the loadout
    // chose nothing from the tracker server.
    let servers = vec![
        local_server("docs", &["search"]),
        local_server("tracker", &[]),
    ];
    let plan = plan_session(&spec(Role::Implementer, servers));

    let expected: Vec<String> = builtin_tools(Role::Implementer)
        .into_iter()
        .map(str::to_owned)
        .chain(
            tools_for(Role::Implementer)
                .iter()
                .map(|tool| tool.name().to_owned()),
        )
        .chain(["mcp:docs-search".to_owned()])
        .collect();
    assert_eq!(plan.available_tools, expected);
    assert!(!offers(&plan, "mcp:docs-delete"));
    // The runtime is told to offer only the chosen tools of each server.
    let chosen: Vec<(&str, &[String])> = plan
        .mcp_servers
        .iter()
        .map(|server| (server.key.as_str(), server.tools.as_slice()))
        .collect();
    assert_eq!(
        chosen,
        [("docs", &["search".to_owned()][..]), ("tracker", &[][..])]
    );
}

#[test]
fn plan_turns_config_discovery_off() {
    let plan = plan_session(&spec(Role::Implementer, vec![]));
    assert!(!plan.config_discovery);
    assert!(plan.custom_instructions);
    assert_eq!(plan.skill_directories, ["/loadout/skills"]);
    assert_eq!(plan.working_directory, "/workspace");
}

#[test]
fn plan_debug_hides_mcp_secrets() {
    let mut local = local_server("docs", &["search"]);
    local.transport = McpTransport::Local {
        command: "node".to_owned(),
        args: vec!["/loadout/mcp/docs.mjs".to_owned()],
        env: BTreeMap::from([(
            "DOCS_TOKEN".to_owned(),
            Zeroizing::new(ENV_SECRET.to_owned()),
        )]),
    };
    let remote = McpServerSpec {
        key: "tracker".to_owned(),
        transport: McpTransport::Http {
            url: "https://tracker.example/mcp".to_owned(),
            headers: BTreeMap::from([(
                "Authorization".to_owned(),
                Zeroizing::new(format!("Bearer {HEADER_SECRET}")),
            )]),
        },
        tools: vec!["create_issue".to_owned()],
    };

    let debug = format!(
        "{:?}",
        plan_session(&spec(Role::Implementer, vec![local, remote]))
    );
    // The secrets' names are shown, so the servers are in the output.
    assert!(debug.contains("DOCS_TOKEN") && debug.contains("Authorization"));
    assert!(
        !debug.contains(ENV_SECRET),
        "the environment secret is shown"
    );
    assert!(!debug.contains(HEADER_SECRET), "the header secret is shown");
}
