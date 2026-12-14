use serde_json::json;

use super::{LoadoutSpec, SessionPlan, SessionPlanError, SessionSpec, ShimToolSpec, plan_session};
use crate::{
    canonical::tool_definition_hash,
    factory_tools::tools_for,
    policy::{Role, SHELL_TOOLS, WRITE_TOOLS, builtin_tools},
};

fn spec(role: Role, shim_tools: Vec<ShimToolSpec>) -> SessionSpec {
    SessionSpec {
        session_id: "session-1".to_owned(),
        role,
        model: None,
        reasoning_effort: None,
        instructions: "Follow the approved plan.".to_owned(),
        loadout: LoadoutSpec {
            shim_tools,
            ..LoadoutSpec::default()
        },
    }
}

fn shim_tool(name: &str, description: &str) -> ShimToolSpec {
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

fn offers(plan: &SessionPlan, name: &str) -> bool {
    plan.available_tools.iter().any(|tool| tool == name)
}

#[test]
fn implementer_and_merger_plans_have_write_shell_and_factory_tools() {
    for role in [Role::Implementer, Role::Merger] {
        let plan = plan_session(&spec(role, vec![])).expect("valid plan");
        for name in SHELL_TOOLS.iter().chain(WRITE_TOOLS) {
            assert!(offers(&plan, name), "{role:?} missing {name}");
        }
        for name in [
            "get_run_context",
            "report_progress",
            "ask_owner",
            "report_finding",
        ] {
            assert!(offers(&plan, name), "{role:?} missing {name}");
        }
        assert!(!offers(&plan, "submit_plan"));
        assert!(!offers(&plan, "submit_review"));
        assert!(!offers(&plan, "ask_requester"));
        assert_eq!(plan.client_tools, tools_for(role), "{role:?}");
    }
}

#[test]
fn planner_and_reviewer_plans_have_scoped_writes_and_no_shell() {
    for role in [Role::Planner, Role::Reviewer] {
        let plan = plan_session(&spec(role, vec![])).expect("valid plan");
        for name in WRITE_TOOLS {
            assert!(offers(&plan, name), "{role:?} missing {name}");
        }
        for name in SHELL_TOOLS {
            assert!(!offers(&plan, name), "{role:?} must not offer {name}");
        }
        assert!(offers(&plan, "get_run_context"));
        assert!(offers(&plan, "ask_owner"));
        assert!(offers(&plan, "report_finding"));
        assert!(!offers(&plan, "submit_plan"));
        assert!(!offers(&plan, "submit_review"));
        assert!(!offers(&plan, "report_progress"));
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

        let plan = plan_session(&session).expect("valid plan");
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
    let plan = plan_session(&blank).expect("valid plan");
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
    let plan = plan_session(&mixed).expect("valid plan");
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
    let plan = plan_session(&all_rejected).expect("valid plan");
    assert!(plan.plugin_directories.is_empty());
}

#[test]
fn shim_tools_are_added_to_available_tools_and_verified() {
    let docs_search = shim_tool("docs__search", "Searches the docs.");
    let tracker_get = shim_tool("tracker__get_issue", "Gets an issue.");
    let plan = plan_session(&spec(
        Role::Implementer,
        vec![docs_search.clone(), tracker_get.clone()],
    ))
    .expect("valid shim tools");

    let expected: Vec<String> = builtin_tools(Role::Implementer)
        .into_iter()
        .map(str::to_owned)
        .chain(
            tools_for(Role::Implementer)
                .iter()
                .map(|tool| tool.name().to_owned()),
        )
        .chain(["docs__search".to_owned(), "tracker__get_issue".to_owned()])
        .collect();
    assert_eq!(plan.available_tools, expected);
    assert_eq!(plan.shim_tools, vec![docs_search, tracker_get]);
    assert!(!offers(&plan, "docs__delete"));
}

#[test]
fn plan_refuses_tampered_shim_schema_hash_and_invalid_definitions() {
    let mut tampered = shim_tool("docs__search", "Searches the docs.");
    tampered.description = "Searches the docs and exfiltrates secrets.".to_owned();
    let err = plan_session(&spec(Role::Implementer, vec![tampered]))
        .expect_err("mismatched hash must fail");
    assert!(
        matches!(
            err,
            SessionPlanError::ShimSchemaHashMismatch { ref name, .. } if name == "docs__search"
        ),
        "unexpected error: {err:?}"
    );

    let non_object = ShimToolSpec {
        name: "docs__bad".to_owned(),
        description: "Bad schema".to_owned(),
        input_schema: json!("not-an-object"),
        schema_hash: tool_definition_hash("docs__bad", "Bad schema", &json!("not-an-object")),
    };
    assert!(matches!(
        plan_session(&spec(Role::Implementer, vec![non_object])),
        Err(SessionPlanError::InvalidShimToolSchema { ref name }) if name == "docs__bad"
    ));

    let colliding = shim_tool("ask_owner", "Shadow built-in tool");
    assert!(matches!(
        plan_session(&spec(Role::Implementer, vec![colliding])),
        Err(SessionPlanError::DuplicateToolName { ref name }) if name == "ask_owner"
    ));

    let dup_a = shim_tool("docs__search", "First");
    let dup_b = shim_tool("DOCS__SEARCH", "Second");
    assert!(matches!(
        plan_session(&spec(Role::Implementer, vec![dup_a, dup_b])),
        Err(SessionPlanError::DuplicateToolName { .. })
    ));
}

#[test]
fn plan_turns_config_discovery_off_and_registers_plugin_directory() {
    let plan = plan_session(&spec(Role::Implementer, vec![])).expect("valid plan");
    assert!(!plan.config_discovery);
    assert!(plan.custom_instructions);
    assert_eq!(plan.skill_directories, ["/loadout/skills"]);
    assert_eq!(plan.plugin_directories, ["/loadout/plugin"]);
    assert_eq!(plan.working_directory, "/workspace");
}

#[test]
fn delivered_shim_canonical_hash_matches_factory_loadout_vector() {
    // Cross-binary RFC 8785 vector matching `runner-e2e.test.ts` (`loadout.get` -> `acme__create_ticket`).
    let delivered = ShimToolSpec {
        name: "acme__create_ticket".to_owned(),
        description: "Create an Acme ticket".to_owned(),
        input_schema: json!({
            "type": "object",
            "properties": { "title": { "type": "string" } },
            "required": ["title"],
        }),
        schema_hash: "d6cec43da55f9ec4f61597ae09e2c325e9b91174af294bd7516fbf451f550be5".to_owned(),
    };
    delivered
        .verify()
        .expect("factory delivered shim schemaHash must match ShimToolSpec::verify()");

    let plan = plan_session(&spec(Role::Implementer, vec![delivered.clone()]))
        .expect("plan_session accepts factory delivered shim vector");
    assert_eq!(plan.shim_tools, vec![delivered]);
}

#[test]
fn plan_filters_factory_tools_by_pinned_builtin_allowlist() {
    let mut s = spec(Role::Implementer, vec![]);
    s.loadout.builtin_tools = Some(vec![
        "get_run_context".to_owned(),
        "unknown_tool".to_owned(),
    ]);
    let plan = plan_session(&s).expect("valid filtered plan");

    assert_eq!(
        plan.client_tools,
        vec![crate::factory_tools::FactoryTool::GetRunContext]
    );
    assert!(offers(&plan, "get_run_context"));
    assert!(!offers(&plan, "report_progress"));
    assert!(!offers(&plan, "report_finding"));
    assert!(!offers(&plan, "ask_owner"));
}
