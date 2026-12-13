use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::{FactoryTool, tools_for, validate};
use crate::{canonical::tool_definition_hash, policy::Role};

const HEAD_SHA: &str = "0123456789abcdef0123456789abcdef01234567";

/// An input that `tool` accepts.
fn valid_input(tool: FactoryTool) -> Value {
    match tool {
        FactoryTool::GetRunContext => json!({}),
        FactoryTool::SubmitPlan => json!({"plan": {"summary": "Add a flag.", "pieces": []}}),
        FactoryTool::SubmitReview => json!({
            "verdict": "changes_requested",
            "headSha": HEAD_SHA,
            "findings": [{
                "severity": "high",
                "path": "src/lib.rs",
                "line": 1,
                "summary": "It panics on empty input.",
                "suggestion": "Return an error instead.",
            }],
        }),
        FactoryTool::ReportProgress => json!({"status": "The tests pass."}),
        FactoryTool::AskRequester => {
            json!({"question": "Which color?", "choices": ["red", "blue"]})
        }
        FactoryTool::ReportFinding => json!({
            "path": "README.md",
            "summary": "A dead link.",
            "suggestion": "Link the new page.",
        }),
    }
}

/// Where `validate` rejects `input`, as a JSON Pointer, or `None` when it accepts it.
fn rejected_at(tool: FactoryTool, input: &Value) -> Option<String> {
    validate(tool, input).err().map(|error| error.pointer)
}

/// `input`, with `value` at `pointer`.
fn with(mut input: Value, pointer: &str, value: Value) -> Value {
    *input.pointer_mut(pointer).expect("the pointer exists") = value;
    input
}

/// A text of `length` crabs. A crab is one character, but four bytes and two UTF-16 code units.
fn crabs(length: usize) -> Value {
    Value::String("\u{1F980}".repeat(length))
}

fn names(role: Role) -> Vec<&'static str> {
    tools_for(role).into_iter().map(FactoryTool::name).collect()
}

/// The schemas within `schema` that describe objects, with their JSON Pointers.
fn object_schemas(schema: &Value, pointer: String, found: &mut Vec<(String, Value)>) {
    if schema["type"] == "object" {
        found.push((pointer.clone(), schema.clone()));
    }
    if let Some(properties) = schema["properties"].as_object() {
        for (name, property) in properties {
            object_schemas(property, format!("{pointer}/properties/{name}"), found);
        }
    }
    if let Some(items) = schema.get("items") {
        object_schemas(items, format!("{pointer}/items"), found);
    }
}

#[test]
fn roles_get_the_design_tools() {
    assert_eq!(
        names(Role::Planner),
        [
            "get_run_context",
            "submit_plan",
            "ask_requester",
            "report_finding"
        ]
    );
    assert_eq!(
        names(Role::Implementer),
        [
            "get_run_context",
            "report_progress",
            "ask_requester",
            "report_finding"
        ]
    );
    assert_eq!(
        names(Role::Reviewer),
        [
            "get_run_context",
            "submit_review",
            "ask_requester",
            "report_finding"
        ]
    );
    assert_eq!(
        names(Role::Merger),
        [
            "get_run_context",
            "report_progress",
            "ask_requester",
            "report_finding"
        ]
    );
    for tool in FactoryTool::ALL {
        assert_eq!(FactoryTool::from_name(tool.name()), Some(tool));
    }
    assert_eq!(FactoryTool::from_name("ask_user"), None);
}

#[test]
fn limits_follow_the_design() {
    // Each text's longest value passes, and one character more or an empty text fails.
    for (tool, pointer, longest) in [
        (FactoryTool::ReportProgress, "/status", 200),
        (FactoryTool::AskRequester, "/question", 1000),
        (FactoryTool::AskRequester, "/choices/1", 200),
        (FactoryTool::ReportFinding, "/path", 300),
        (FactoryTool::ReportFinding, "/summary", 500),
        (FactoryTool::ReportFinding, "/suggestion", 1000),
        (FactoryTool::SubmitReview, "/findings/0/path", 300),
        (FactoryTool::SubmitReview, "/findings/0/summary", 500),
        (FactoryTool::SubmitReview, "/findings/0/suggestion", 1000),
    ] {
        for (length, accepted) in [(longest, true), (longest + 1, false), (0, false)] {
            let input = with(valid_input(tool), pointer, crabs(length));
            let expected = (!accepted).then(|| pointer.to_owned());
            assert_eq!(
                rejected_at(tool, &input),
                expected,
                "{pointer} with {length} characters"
            );
        }
    }

    let finding = valid_input(FactoryTool::SubmitReview)["findings"][0].clone();
    let mut unnumbered = finding.clone();
    unnumbered.as_object_mut().unwrap().remove("line");
    for (tool, pointer, value, rejected) in [
        (
            FactoryTool::AskRequester,
            "/choices",
            Value::from(vec!["a"; 6]),
            None,
        ),
        (
            FactoryTool::AskRequester,
            "/choices",
            Value::from(vec!["a"; 7]),
            Some("/choices"),
        ),
        (
            FactoryTool::SubmitReview,
            "/findings",
            Value::from(vec![finding.clone(); 20]),
            None,
        ),
        (
            FactoryTool::SubmitReview,
            "/findings",
            Value::from(vec![finding; 21]),
            Some("/findings"),
        ),
        (FactoryTool::SubmitReview, "/findings", json!([]), None),
        (FactoryTool::SubmitReview, "/findings/0", unnumbered, None),
        (
            FactoryTool::SubmitReview,
            "/findings/0/line",
            json!(0),
            Some("/findings/0/line"),
        ),
        (
            FactoryTool::SubmitReview,
            "/findings/0/line",
            json!(1.5),
            Some("/findings/0/line"),
        ),
        (
            FactoryTool::SubmitReview,
            "/findings/0/severity",
            json!("low"),
            None,
        ),
        (
            FactoryTool::SubmitReview,
            "/findings/0/severity",
            json!("critical"),
            Some("/findings/0/severity"),
        ),
        (
            FactoryTool::SubmitReview,
            "/verdict",
            json!("approve"),
            None,
        ),
        (
            FactoryTool::SubmitReview,
            "/verdict",
            json!("rejected"),
            Some("/verdict"),
        ),
        (
            FactoryTool::SubmitReview,
            "/headSha",
            json!(&HEAD_SHA[..39]),
            Some("/headSha"),
        ),
        (
            FactoryTool::SubmitReview,
            "/headSha",
            json!(HEAD_SHA.to_uppercase()),
            Some("/headSha"),
        ),
        (
            FactoryTool::SubmitPlan,
            "/plan",
            json!("Add a flag."),
            Some("/plan"),
        ),
    ] {
        let input = with(valid_input(tool), pointer, value);
        assert_eq!(
            rejected_at(tool, &input).as_deref(),
            rejected,
            "{tool:?} {pointer}"
        );
    }

    let mut without_suggestion = valid_input(FactoryTool::ReportFinding);
    without_suggestion
        .as_object_mut()
        .unwrap()
        .remove("suggestion");
    assert_eq!(
        rejected_at(FactoryTool::ReportFinding, &without_suggestion).as_deref(),
        Some("/suggestion")
    );
    let without_choices = json!({"question": "What should the flag be called?"});
    assert_eq!(
        rejected_at(FactoryTool::AskRequester, &without_choices),
        None
    );
    assert_eq!(
        rejected_at(FactoryTool::GetRunContext, &json!(null)).as_deref(),
        Some("")
    );
}

#[test]
fn definition_hashes_are_distinct_hex() {
    let hashes: BTreeSet<String> = FactoryTool::ALL
        .into_iter()
        .map(|tool| {
            let hash = tool.definition_hash();
            assert_eq!(
                hash,
                tool_definition_hash(tool.name(), tool.description(), &tool.input_schema())
            );
            assert_eq!(hash.len(), 64, "{tool:?}");
            assert!(
                hash.bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')),
                "{hash}"
            );
            hash
        })
        .collect();
    assert_eq!(hashes.len(), 6);
}

#[test]
fn definition_hashes_match_the_pinned_contract() {
    for tool in FactoryTool::ALL {
        let expected = match tool {
            FactoryTool::GetRunContext => {
                "912e87cab50c56233f26ea225cb72c8d8b1d4d8f2dad691c8856216c1ace849e"
            }
            FactoryTool::SubmitPlan => {
                "c195c14a079f2093880e1d3def30bda8db01f54aee6cbc8c889c394818ebb8c8"
            }
            FactoryTool::SubmitReview => {
                "a62fae7509b7324f6bf3795715e3237d7ea86f4fe4220b776eceb9594d185f99"
            }
            FactoryTool::ReportProgress => {
                "3cdaf7105c248ef75efa8110dd604b23f2423fe3f4c23ec680403ecb48a6f717"
            }
            FactoryTool::AskRequester => {
                "cd4efda4dd8ac871606425f128f1065e1fc44437b92197e6c1e3be65ca86188c"
            }
            FactoryTool::ReportFinding => {
                "9d78ce2e71975f43a0db0424058abde4e395d6b6402ffe851c3554736c7d1396"
            }
        };
        assert_eq!(tool.definition_hash(), expected, "{tool:?}");
    }
}

#[test]
fn schemas_forbid_extra_properties() {
    for tool in FactoryTool::ALL {
        let mut objects = Vec::new();
        object_schemas(&tool.input_schema(), String::new(), &mut objects);
        for (pointer, object) in objects {
            if pointer == "/properties/plan" {
                // The factory checks a plan against team runs' plan format.
                assert_eq!(object, json!({"type": "object"}));
            } else {
                assert_eq!(
                    object["additionalProperties"], false,
                    "{tool:?} at {pointer:?}"
                );
            }
        }

        let mut input = valid_input(tool);
        input["extra"] = json!(true);
        assert_eq!(
            rejected_at(tool, &input).as_deref(),
            Some("/extra"),
            "{tool:?}"
        );
    }

    let mut review = valid_input(FactoryTool::SubmitReview);
    review["findings"][0]["extra"] = json!(true);
    assert_eq!(
        rejected_at(FactoryTool::SubmitReview, &review).as_deref(),
        Some("/findings/0/extra")
    );
    let plan = json!({"plan": {"summary": "Add a flag.", "pieces": [], "notes": {"any": "shape"}}});
    assert_eq!(rejected_at(FactoryTool::SubmitPlan, &plan), None);
}
