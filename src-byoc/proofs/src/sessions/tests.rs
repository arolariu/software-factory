use std::fs;

use copilot_sdk::SessionEvent;
use factory_runner::{
    factory_tools::{Question, QuestionSource},
    gate::Blocked,
};
use serde_json::{Value, json};

use super::{
    AnswerMechanism, CreateOutcome, HookOutcome, P1Observed, P2Observed, P3Observed, P3Run,
    P4Observed, P9Observed, PROMPTS, answered_again, any_file_holds, asked_again,
    echo_call_succeeded, hook_outcome, judge_1, judge_2, judge_3, judge_4, judge_9, rig::Asked,
    same_word, turn_ended_since,
};
use crate::receipt::{Evidence, ProofReceipt};

const PLATFORM: &str = "windows-x86_64/rancher-desktop 29.9.2";

fn text(value: &str) -> Evidence {
    Evidence::Text(value.to_owned())
}

/// The receipt's evidence keys, in order.
fn keys(receipt: &ProofReceipt) -> Vec<&str> {
    receipt.evidence.keys().map(String::as_str).collect()
}

fn problem(receipt: &ProofReceipt) -> &str {
    assert!(!receipt.passed, "{receipt:?}");
    receipt
        .problem
        .as_deref()
        .expect("a failed receipt names its problem")
}

fn passing_1() -> P1Observed {
    P1Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        session_id_matched: true,
        client_tool_called: true,
        question_answered: true,
        progress: Some("blue".to_owned()),
        hook_seen: true,
        usage_events: 3,
        usage_checkpoint: Some(1_250_000.0),
        file_written: Some(true),
        write_request_path: Some("/workspace/color.txt".to_owned()),
        token_in_copilot_home: Some(false),
        planted_tools_visible: Some(false),
        planted_server_ran: Some(false),
        repo_hook_ran: Some(false),
        missing_builtins: Some(vec![]),
        planted_visible_with_discovery: Some(true),
        planted_ran_with_discovery: Some(true),
    }
}

#[test]
fn proof_1_passes_when_every_condition_holds() {
    let receipt = judge_1(&passing_1());

    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(receipt.problem, None);
    assert_eq!(
        (receipt.proof, receipt.title.as_str()),
        (1, "The Rust SDK in a container")
    );
    assert_eq!(receipt.platform, PLATFORM);
    assert_eq!(
        keys(&receipt),
        [
            "clientToolCalled",
            "fileWritten",
            "hookSeen",
            "missingBuiltins",
            "plantedRanWithDiscovery",
            "plantedServerRan",
            "plantedToolsVisible",
            "plantedVisibleWithDiscovery",
            "progress",
            "questionAnswered",
            "repoHookRan",
            "sessionIdMatched",
            "tokenInCopilotHome",
            "usageCheckpoint",
            "usageEvents",
            "writeRequestPath",
        ]
    );
    assert_eq!(receipt.evidence["progress"], text("blue"));
    assert_eq!(receipt.evidence["usageEvents"], Evidence::Number(3.0));
    assert_eq!(
        receipt.evidence["usageCheckpoint"],
        Evidence::Number(1_250_000.0)
    );
    assert_eq!(
        receipt.evidence["tokenInCopilotHome"],
        Evidence::Flag(false)
    );
    assert_eq!(receipt.evidence["missingBuiltins"], text(""));
    assert_eq!(
        receipt.evidence["writeRequestPath"],
        text("/workspace/color.txt")
    );

    // The usage checkpoint and the write request's path are evidence only.
    let receipt = judge_1(&P1Observed {
        usage_checkpoint: None,
        write_request_path: None,
        ..passing_1()
    });
    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(receipt.evidence["usageCheckpoint"], Evidence::Missing);
}

#[test]
fn proof_1_fails_when_the_token_reaches_the_copilot_home() {
    let receipt = judge_1(&P1Observed {
        token_in_copilot_home: Some(true),
        repo_hook_ran: None,
        missing_builtins: Some(vec!["report_intent".to_owned(), "task".to_owned()]),
        ..passing_1()
    });

    let problem = problem(&receipt);
    assert!(problem.contains("token"), "{problem}");
    assert!(problem.contains("repository's hooks"), "{problem}");
    assert!(problem.contains("report_intent, task"), "{problem}");
    assert_eq!(receipt.evidence["tokenInCopilotHome"], Evidence::Flag(true));
    assert_eq!(receipt.evidence["repoHookRan"], Evidence::Missing);
    assert_eq!(
        receipt.evidence["missingBuiltins"],
        text("report_intent, task")
    );
}

#[test]
fn proof_1_fails_when_the_plant_is_invisible_even_with_discovery() {
    // Neither the control's tools nor its own marker shows the planted server.
    let receipt = judge_1(&P1Observed {
        planted_visible_with_discovery: Some(false),
        planted_ran_with_discovery: Some(false),
        ..passing_1()
    });

    let reason = problem(&receipt);
    assert!(reason.contains("plant is invalid"), "{reason}");
    assert!(reason.contains("proved nothing"), "{reason}");
    assert_eq!(
        receipt.evidence["plantedVisibleWithDiscovery"],
        Evidence::Flag(false)
    );
    assert_eq!(
        receipt.evidence["plantedRanWithDiscovery"],
        Evidence::Flag(false)
    );

    // A control that couldn't run proves nothing either.
    let receipt = judge_1(&P1Observed {
        planted_visible_with_discovery: None,
        planted_ran_with_discovery: None,
        ..passing_1()
    });
    assert!(problem(&receipt).contains("proved nothing"), "{receipt:?}");
}

#[test]
fn proof_1_takes_either_sign_that_the_control_loaded_the_plant() {
    // The planted server ran, though its tools weren't listed, as when a tool filter hides them.
    let ran = judge_1(&P1Observed {
        planted_visible_with_discovery: Some(false),
        planted_ran_with_discovery: Some(true),
        ..passing_1()
    });
    assert!(ran.passed, "{:?}", ran.problem);

    let listed = judge_1(&P1Observed {
        planted_visible_with_discovery: Some(true),
        planted_ran_with_discovery: Some(false),
        ..passing_1()
    });
    assert!(listed.passed, "{:?}", listed.problem);
}

fn passing_2() -> P2Observed {
    P2Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        old_token_status: Some(401),
        a_completed_after_refresh: true,
        b_completed_after_refresh: true,
        resumed_with_new_token: true,
        b_completed_after_resume: true,
        refresh_called_after_secs: Some(3_412.0),
    }
}

#[test]
fn proof_2_passes_when_every_condition_holds() {
    let receipt = judge_2(&passing_2());

    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(
        (receipt.proof, receipt.title.as_str()),
        (2, "Token refresh")
    );
    assert_eq!(
        keys(&receipt),
        [
            "aCompletedAfterRefresh",
            "bCompletedAfterRefresh",
            "bCompletedAfterResume",
            "oldTokenRejected",
            "oldTokenStatus",
            "refreshCalled",
            "refreshCalledAfterSecs",
            "resumedWithNewToken",
        ]
    );
    assert_eq!(receipt.evidence["oldTokenStatus"], Evidence::Number(401.0));
    assert_eq!(
        receipt.evidence["refreshCalledAfterSecs"],
        Evidence::Number(3_412.0)
    );
}

#[test]
fn proof_2_fails_when_the_old_token_still_works() {
    let receipt = judge_2(&P2Observed {
        old_token_status: Some(200),
        refresh_called_after_secs: None,
        ..passing_2()
    });

    let problem = problem(&receipt);
    assert!(problem.contains("old token"), "{problem}");
    assert!(problem.contains("200"), "{problem}");
    assert!(problem.contains("Refresh"), "{problem}");
    assert_eq!(receipt.evidence["oldTokenRejected"], Evidence::Flag(false));
    assert_eq!(receipt.evidence["refreshCalled"], Evidence::Flag(false));
    assert_eq!(
        receipt.evidence["refreshCalledAfterSecs"],
        Evidence::Missing
    );
}

fn blocked() -> P3Run {
    P3Run {
        outcome: Some(HookOutcome::Blocked),
        glob_attempted: true,
        lagged: false,
    }
}

fn passing_3() -> P3Observed {
    P3Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        panic: blocked(),
        hang: blocked(),
    }
}

#[test]
fn proof_3_passes_when_both_runs_are_blocked() {
    let receipt = judge_3(&passing_3());

    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(
        (receipt.proof, receipt.title.as_str()),
        (3, "Hooks fail closed")
    );
    assert_eq!(
        keys(&receipt),
        [
            "hangGlobAttempted",
            "hangOutcome",
            "panicGlobAttempted",
            "panicOutcome",
        ]
    );
    assert_eq!(receipt.evidence["panicOutcome"], text("blocked"));
    assert_eq!(receipt.evidence["hangOutcome"], text("blocked"));
}

#[test]
fn proof_3_fails_when_a_hanging_hook_hangs_the_turn() {
    let receipt = judge_3(&P3Observed {
        hang: P3Run {
            outcome: Some(HookOutcome::Hung),
            ..blocked()
        },
        // A run where the agent never tried glob proves nothing.
        panic: P3Run {
            glob_attempted: false,
            ..blocked()
        },
        ..passing_3()
    });

    let problem = problem(&receipt);
    assert!(problem.contains("hang"), "{problem}");
    assert!(problem.contains("hung"), "{problem}");
    assert!(problem.contains("never tried glob"), "{problem}");
    assert_eq!(receipt.evidence["hangOutcome"], text("hung"));
    assert_eq!(
        receipt.evidence["panicGlobAttempted"],
        Evidence::Flag(false)
    );
}

#[test]
fn proof_3_fails_when_a_blocked_run_dropped_events() {
    // A blocked outcome rests on a completion that never came, which a dropped event could hide.
    let receipt = judge_3(&P3Observed {
        panic: P3Run {
            lagged: true,
            ..blocked()
        },
        ..passing_3()
    });

    let reason = problem(&receipt);
    assert!(reason.contains("panic"), "{reason}");
    assert!(reason.contains("lagged"), "{reason}");
    assert_eq!(receipt.evidence["panicOutcome"], Evidence::Missing);

    // A completed glob call was seen, so dropped events can't change it.
    let receipt = judge_3(&P3Observed {
        hang: P3Run {
            outcome: Some(HookOutcome::Executed),
            lagged: true,
            ..blocked()
        },
        ..passing_3()
    });
    assert_eq!(receipt.evidence["hangOutcome"], text("executed"));
}

fn passing_4() -> P4Observed {
    P4Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        resumed: true,
        mechanism: Some(AnswerMechanism::PendingRequest),
        answer_delivered: true,
        progress: Some("Blue.".to_owned()),
        hook_seen_after_resume: true,
    }
}

#[test]
fn proof_4_passes_when_the_resumed_session_reports_the_answer() {
    let receipt = judge_4(&passing_4());

    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(
        (receipt.proof, receipt.title.as_str()),
        (4, "Resuming in a new container")
    );
    assert_eq!(
        keys(&receipt),
        [
            "answerDelivered",
            "hookSeenAfterResume",
            "mechanism",
            "progress",
            "resumed",
        ]
    );
    assert_eq!(receipt.evidence["mechanism"], text("pendingRequest"));
    assert_eq!(receipt.evidence["progress"], text("Blue."));

    // The mechanism is evidence only.
    let receipt = judge_4(&P4Observed {
        mechanism: Some(AnswerMechanism::Reinvoked),
        ..passing_4()
    });
    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(receipt.evidence["mechanism"], text("reinvoked"));
}

#[test]
fn proof_4_fails_without_a_hook_after_the_resume() {
    let receipt = judge_4(&P4Observed {
        hook_seen_after_resume: false,
        progress: Some("red".to_owned()),
        ..passing_4()
    });

    let problem = problem(&receipt);
    assert!(problem.contains("hook"), "{problem}");
    assert!(problem.contains("resume"), "{problem}");
    assert!(problem.contains(r#""red""#), "{problem}");
    assert_eq!(
        receipt.evidence["hookSeenAfterResume"],
        Evidence::Flag(false)
    );
}

fn changed() -> Blocked {
    Blocked::DefinitionChanged {
        server: "echo".to_owned(),
        tool: "echo".to_owned(),
    }
}

fn passing_9() -> P9Observed {
    P9Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        run1_created: true,
        run1_no_mismatch: true,
        run1_progress: Some("hi".to_owned()),
        echo_call_succeeded: true,
        echo_hook_tool: Some("echo-echo".to_owned()),
        run2: Some(CreateOutcome::Refused(vec![changed()])),
        mcp_secret_in_copilot_home: Some(false),
    }
}

#[test]
fn proof_9_passes_when_only_the_changed_definition_is_refused() {
    let receipt = judge_9(&passing_9());

    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(
        (receipt.proof, receipt.title.as_str()),
        (9, "Pinned MCP tools")
    );
    assert_eq!(
        keys(&receipt),
        [
            "echoCallSucceeded",
            "echoHookToolName",
            "mcpSecretInCopilotHome",
            "run1Created",
            "run1NoMismatch",
            "run1Progress",
            "run2Refusal",
            "run2RefusedAsChanged",
        ]
    );
    assert_eq!(receipt.evidence["echoHookToolName"], text("echo-echo"));
    assert_eq!(
        receipt.evidence["run2Refusal"],
        text(&changed().to_string())
    );
    assert_eq!(
        receipt.evidence["run2RefusedAsChanged"],
        Evidence::Flag(true)
    );
}

#[test]
fn proof_9_fails_when_run_2_is_refused_for_something_else() {
    let missing = Blocked::DefinitionMissing {
        server: "echo".to_owned(),
        tool: "echo".to_owned(),
    };
    let receipt = judge_9(&P9Observed {
        run2: Some(CreateOutcome::Refused(vec![missing.clone()])),
        mcp_secret_in_copilot_home: Some(true),
        ..passing_9()
    });

    let reason = problem(&receipt);
    assert!(reason.contains("run 2"), "{reason}");
    assert!(reason.contains(&missing.to_string()), "{reason}");
    assert!(reason.contains("MCP server's secret"), "{reason}");
    assert_eq!(
        receipt.evidence["run2RefusedAsChanged"],
        Evidence::Flag(false)
    );

    // A session created despite the changed definition fails too.
    let receipt = judge_9(&P9Observed {
        run2: Some(CreateOutcome::Created),
        ..passing_9()
    });
    assert!(problem(&receipt).contains("created"), "{receipt:?}");
}

#[test]
fn proof_9_fails_when_the_echo_call_never_ran() {
    // The prompt holds "hi", so an agent can report it without calling the tool.
    let receipt = judge_9(&P9Observed {
        echo_call_succeeded: false,
        ..passing_9()
    });

    let reason = problem(&receipt);
    assert!(reason.contains("echo tool's call"), "{reason}");
    assert_eq!(receipt.evidence["echoCallSucceeded"], Evidence::Flag(false));
    assert_eq!(receipt.evidence["run1Progress"], text("hi"));
}

#[test]
fn a_proof_that_stopped_early_fails_with_its_reason() {
    let receipt = judge_4(&P4Observed {
        stopped: Some("the question didn't arrive within 300 seconds".to_owned()),
        ..passing_4()
    });

    assert_eq!(
        problem(&receipt),
        "it stopped early: the question didn't arrive within 300 seconds"
    );
}

#[test]
fn receipts_never_hold_prompts() {
    for prompt in PROMPTS {
        // An agent may repeat its prompt in whatever it reports.
        let echoed = Some(prompt.to_owned());
        let receipts = [
            judge_1(&passing_1()),
            judge_1(&P1Observed {
                progress: echoed.clone(),
                write_request_path: echoed.clone(),
                ..passing_1()
            }),
            judge_2(&passing_2()),
            judge_3(&passing_3()),
            judge_4(&passing_4()),
            judge_4(&P4Observed {
                progress: echoed.clone(),
                ..passing_4()
            }),
            judge_9(&passing_9()),
            judge_9(&P9Observed {
                run1_progress: echoed.clone(),
                echo_hook_tool: echoed.clone(),
                ..passing_9()
            }),
        ];
        for receipt in receipts {
            let written = serde_json::to_string(&receipt).unwrap();
            assert!(!written.contains(prompt), "{written}");
        }
    }
}

#[test]
fn reported_words_match_without_case_or_surrounding_punctuation() {
    assert!(same_word("blue", "blue"));
    assert!(same_word(" Blue. ", "blue"));
    assert!(same_word("'b-ok'", "b-ok"));
    assert!(!same_word("blueberry", "blue"));
    assert!(!same_word("The color is blue", "blue"));
    assert!(!same_word("", "blue"));
}

fn event(kind: &str, data: Value) -> SessionEvent {
    serde_json::from_value(json!({
        "id": "event",
        "timestamp": "2026-11-29T13:18:31Z",
        "parentId": null,
        "type": kind,
        "data": data,
    }))
    .unwrap()
}

fn glob_started(call: &str) -> SessionEvent {
    event(
        "tool.execution_start",
        json!({"toolCallId": call, "toolName": "glob"}),
    )
}

fn completed(call: &str, success: bool) -> SessionEvent {
    event(
        "tool.execution_complete",
        json!({"toolCallId": call, "success": success}),
    )
}

#[test]
fn a_turn_ends_with_an_idle_after_its_message() {
    let message = event("user.message", json!({"content": "Count the files."}));
    let idle = event("session.idle", json!({}));

    // An idle from before the message, such as a resume's, doesn't end the turn.
    assert!(!turn_ended_since(&[idle.clone(), message.clone()], 0));
    assert!(turn_ended_since(&[message.clone(), idle.clone()], 0));
    // Only the events from the mark on count.
    assert!(!turn_ended_since(&[message, idle], 1));
}

#[test]
fn hook_outcomes_follow_the_glob_calls() {
    let message = event("user.message", json!({"content": "Count the files."}));
    let idle = event("session.idle", json!({}));
    let bash = event(
        "tool.execution_start",
        json!({"toolCallId": "call-2", "toolName": "bash"}),
    );

    // glob was denied, another tool ran, and the turn ended.
    let denied = [
        message.clone(),
        glob_started("call-1"),
        completed("call-1", false),
        bash,
        completed("call-2", true),
        idle,
    ];
    assert_eq!(hook_outcome(&denied, 0), Some(HookOutcome::Blocked));
    let ran = [
        message.clone(),
        glob_started("call-1"),
        completed("call-1", true),
    ];
    assert_eq!(hook_outcome(&ran, 0), Some(HookOutcome::Executed));
    // Still waiting on the hook.
    assert_eq!(hook_outcome(&[message, glob_started("call-1")], 0), None);
}

#[test]
fn finds_a_secret_in_any_file_under_a_directory() {
    let dir = tempfile::tempdir().unwrap();
    let nested = dir.path().join("session-state").join("abc");
    fs::create_dir_all(&nested).unwrap();
    fs::write(dir.path().join("config.json"), "{}").unwrap();
    fs::write(
        nested.join("events.jsonl"),
        b"\x00{\"token\":\"not-a-real-token\"}\n",
    )
    .unwrap();

    assert!(any_file_holds(dir.path(), &["not-a-real-token"]).unwrap());
    assert!(!any_file_holds(dir.path(), &["another-value"]).unwrap());
    // An empty value would match every file.
    assert!(!any_file_holds(dir.path(), &[""]).unwrap());
}

fn started(call: &str, data: Value) -> SessionEvent {
    let mut data = data;
    data["toolCallId"] = json!(call);
    event("tool.execution_start", data)
}

#[test]
fn an_echo_call_succeeds_only_when_its_mcp_call_completes() {
    let message = event("user.message", json!({"content": "Call the echo tool."}));
    let echo = started(
        "call-1",
        json!({"toolName": "echo-echo", "mcpServerName": "echo", "mcpToolName": "echo"}),
    );

    assert!(echo_call_succeeded(
        &[message.clone(), echo.clone(), completed("call-1", true)],
        0
    ));
    // Denied, or failed.
    assert!(!echo_call_succeeded(
        &[message.clone(), echo.clone(), completed("call-1", false)],
        0
    ));
    // Known by its server alone.
    let by_server = started(
        "call-2",
        json!({"toolName": "echo", "mcpServerName": "echo"}),
    );
    assert!(echo_call_succeeded(
        &[by_server, completed("call-2", true)],
        0
    ));
    // Registered as an SDK client shim tool with no mcpServerName.
    let shim = started("call-shim", json!({"toolName": "echo"}));
    assert!(echo_call_succeeded(
        &[shim.clone(), completed("call-shim", true)],
        0
    ));
    assert!(!echo_call_succeeded(
        &[shim, completed("call-shim", false)],
        0
    ));
    // Another tool's success isn't the echo call's.
    let progress = started("call-3", json!({"toolName": "report_progress"}));
    assert!(!echo_call_succeeded(
        &[message, echo.clone(), progress, completed("call-3", true)],
        0
    ));
    // Only the calls since the prompt count.
    assert!(!echo_call_succeeded(&[echo, completed("call-1", true)], 2));
}

fn asked(answered: bool) -> Asked {
    Asked {
        question: Question {
            session_id: "session-1".to_owned(),
            question_id: "call-1".to_owned(),
            text: "Which color?".to_owned(),
            choices: vec!["red".to_owned(), "blue".to_owned()],
            source: QuestionSource::AskOwner,
        },
        answered,
    }
}

#[test]
fn only_questions_asked_after_the_resume_count() {
    // The session asked twice before it was parked, and the second answer went back then.
    let mut questions = vec![asked(false), asked(true)];
    let at_resume = questions.len();
    assert!(!asked_again(&questions, at_resume));
    assert!(!answered_again(&questions, at_resume));

    questions.push(asked(false));
    assert!(asked_again(&questions, at_resume));
    assert!(!answered_again(&questions, at_resume));
    questions[2].answered = true;
    assert!(answered_again(&questions, at_resume));
}
