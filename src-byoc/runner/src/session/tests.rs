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
            ..LoadoutSpec::default()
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
fn all_four_roles_get_full_workspace_and_shell_tools_with_role_factory_tools() {
    for (role, included, excluded) in [
        (
            Role::Planner,
            &[
                "submit_plan",
                "get_run_context",
                "ask_requester",
                "report_finding",
            ][..],
            &["submit_review", "report_progress"][..],
        ),
        (
            Role::Implementer,
            &[
                "report_progress",
                "get_run_context",
                "ask_requester",
                "report_finding",
            ][..],
            &["submit_plan", "submit_review"][..],
        ),
        (
            Role::Reviewer,
            &[
                "submit_review",
                "get_run_context",
                "ask_requester",
                "report_finding",
            ][..],
            &["submit_plan", "report_progress"][..],
        ),
        (
            Role::Merger,
            &[
                "report_progress",
                "get_run_context",
                "ask_requester",
                "report_finding",
            ][..],
            &["submit_plan", "submit_review"][..],
        ),
    ] {
        let plan = plan_session(&spec(role, vec![]));
        for name in SHELL_TOOLS.iter().chain(WRITE_TOOLS) {
            assert!(offers(&plan, name), "{role:?} missing {name}");
        }
        for name in included {
            assert!(offers(&plan, name), "{role:?} missing {name}");
        }
        for name in excluded {
            assert!(!offers(&plan, name), "{role:?} unexpectedly offers {name}");
        }
        assert_eq!(plan.client_tools, tools_for(role), "{role:?}");
    }
}

#[test]
fn plan_forwards_plugin_directories_and_selected_agent() {
    for role in [
        Role::Planner,
        Role::Implementer,
        Role::Reviewer,
        Role::Merger,
    ] {
        let mut session = spec(role, vec![]);
        session.loadout.plugin_directories = vec![
            format!("  {}  ", role.default_plugin_directory()),
            "   ".to_owned(),
            "/loadout/plugins/owner-custom".to_owned(),
        ];
        session.loadout.selected_agent = Some(format!(" {} ", role.default_agent_name()));

        let plan = plan_session(&session);
        assert_eq!(
            plan.plugin_directories,
            vec![
                role.default_plugin_directory().to_owned(),
                "/loadout/plugins/owner-custom".to_owned(),
            ]
        );
        assert_eq!(
            plan.selected_agent.as_deref(),
            Some(role.default_agent_name())
        );
    }

    let mut blank = spec(Role::Merger, vec![]);
    blank.loadout.plugin_directories = vec!["".to_owned(), "  \t ".to_owned()];
    blank.loadout.selected_agent = Some("   ".to_owned());
    let plan = plan_session(&blank);
    assert!(plan.plugin_directories.is_empty());
    assert_eq!(plan.selected_agent, None);
}

#[test]
fn plan_rejects_plugin_directories_outside_loadout() {
    let mut mixed = spec(Role::Planner, vec![]);
    mixed.loadout.plugin_directories = vec![
        "plugins/foo".to_owned(),
        ".".to_owned(),
        "/workspace/.copilot/plugin".to_owned(),
        "/copilot-home/.copilot/plugin".to_owned(),
        "/loadoutx/plugin".to_owned(),
        "/loadout/../workspace/plugin".to_owned(),
        "/loadout/plugins/foo\0bar".to_owned(),
        "/loadout\\..\\workspace\\plugin".to_owned(),
        "  /loadout/plugins/factory-planner  ".to_owned(),
    ];
    let plan = plan_session(&mixed);
    assert_eq!(
        plan.plugin_directories,
        vec!["/loadout/plugins/factory-planner".to_owned()]
    );

    let mut all_rejected = spec(Role::Planner, vec![]);
    all_rejected.loadout.plugin_directories = vec![
        "plugins/foo".to_owned(),
        ".".to_owned(),
        "/workspace/.copilot/plugin".to_owned(),
        "/loadoutx/plugin".to_owned(),
        "/loadout/../workspace/plugin".to_owned(),
    ];
    let plan = plan_session(&all_rejected);
    assert!(plan.plugin_directories.is_empty());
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
