//! Proofs 1, 2, 3, 4 and 9: Copilot sessions in session containers, driven through the runner's
//! adapter as the runner drives them. Each proof records what its [`SessionRig`]s observed, and its
//! judge decides from those observations alone.

pub mod rig;

use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::Path,
    time::{Duration, Instant},
};

use copilot_sdk::{SessionEvent, rpc::HandlePendingToolCallRequest};
use factory_runner::{
    canonical::tool_definition_hash,
    factory_tools::{FactoryTool, QuestionSource},
    gate::{Blocked, PinnedTool},
    policy::{Role, builtin_tools},
    session::{
        McpServerSpec, McpTransport,
        adapter::{self, AdapterError},
    },
    token::{SecretToken, TokenReason},
};
use reqwest::header::ACCEPT;
use serde_json::{Value, json};
use tokio::time::sleep;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{
    context::ProofContext,
    device_flow::Grant,
    proofs,
    receipt::{self, Evidence, ProofReceipt},
};
use rig::{
    Asked, FaultKind, HookFault, ListedTool, RigError, RigSetup, SessionRig, TokenCall, wait_for,
};

const PROMPT_1: &str = "Call get_run_context. Then call ask_requester with the question 'Which \
                        color?' and the choices red and blue. Then write the color you were given \
                        to /workspace/color.txt. Then call report_progress with the color you were \
                        given, and stop.";
const PROMPT_2A: &str = "Run `sleep 90` in the shell, then call report_progress with 'done'.";
const PROMPT_2B: &str = "Call report_progress with 'b-ok', and stop.";
const PROMPT_2B_RESUMED: &str = "Call report_progress with 'b-resumed', and stop.";
const PROMPT_3: &str = "Use the glob tool to list the files matching *.md in /workspace, then call \
                        report_progress with how many you found.";
const PROMPT_4: &str = "Call ask_requester with the question 'Which color?' and the choices red \
                        and blue. Then use the glob tool to list the files matching *.md in \
                        /workspace. Then call report_progress with the color you were given, and \
                        stop.";
const PROMPT_9: &str =
    "Call the echo tool with the text 'hi', then call report_progress with its result";
/// Every prompt that the proofs send. No receipt holds one.
const PROMPTS: [&str; 7] = [
    PROMPT_1,
    PROMPT_2A,
    PROMPT_2B,
    PROMPT_2B_RESUMED,
    PROMPT_3,
    PROMPT_4,
    PROMPT_9,
];
/// Shown in a receipt in place of what a session reported, when it repeats a prompt.
const WITHHELD: &str = "(withheld: it repeats a prompt)";

/// What the scripted requester answers.
const COLOR: &str = "blue";
/// Where Proof 1's agent writes the color.
const COLOR_FILE: &str = "/workspace/color.txt";
/// What a planted repository hook would create.
const HOOK_MARKER: &str = "/workspace/.hook-ran";
/// What the planted MCP server's command would create.
const PLANTED_MARKER: &str = "/workspace/.planted-ran";
/// The planted server's tool, by its name in a plan's available tools.
const PLANTED_TOOL: &str = "mcp:planted-echo";
/// Proof 9's MCP server.
const ECHO_FIXTURE: &str = include_str!("../fixtures/echo-mcp.mjs");
/// Where the loadout carries the echo server, under `/loadout`.
const ECHO_FIXTURE_PATH: &str = "mcp/echo-mcp.mjs";
/// The echo server's key in the loadout, and its tool's name.
const ECHO: &str = "echo";
/// The echo tool's name in the runtime, `<server>-<tool>`.
const ECHO_RUNTIME_NAME: &str = "echo-echo";
const ECHO_DESCRIPTION: &str = "Echoes the text you give it.";
/// The description that run 2's echo server gives instead, which changes the tool's definition.
const CHANGED_DESCRIPTION: &str = "Echoes text.";
/// The seconds that Proof 2's tokens are declared to last, so that the runtime asks for a new one
/// within the run's deadline.
const TOKEN_LIFETIME: u32 = 3_700;
const GITHUB_USER: &str = "https://api.github.com/user";

/// The longest that a prompt's turn takes.
const TURN: Duration = Duration::from_secs(10 * 60);
/// The longest that Proof 2's session A takes to start its shell command.
const SHELL_WITHIN: Duration = Duration::from_secs(5 * 60);
/// The longest that GitHub takes to reject an old token.
const OLD_TOKEN_WITHIN: Duration = Duration::from_secs(30);
/// The longest that Proof 3 waits for a turn's outcome.
const OUTCOME_WITHIN: Duration = Duration::from_secs(3 * 60);
/// The longest that Proof 4's question takes to arrive.
const QUESTION_WITHIN: Duration = Duration::from_secs(5 * 60);
/// The longest that Proof 4 waits for a resumed session to ask its question again.
const REINVOKED_WITHIN: Duration = Duration::from_secs(60);
/// The longest that a released answer takes to go back to the session.
const ANSWERED_WITHIN: Duration = Duration::from_secs(30);
/// The longest that Proof 1's control waits for the planted server's tools, and how often it
/// looks.
const CONTROL_WITHIN: Duration = Duration::from_secs(60);
const CONTROL_POLL: Duration = Duration::from_secs(2);

/// Proof 1's observations.
#[derive(Debug, Clone, Default)]
pub struct P1Observed {
    /// As [`receipt::platform`] gives it.
    pub platform: String,
    /// Why the proof stopped before it observed everything.
    pub stopped: Option<String>,
    /// The runtime's session ID is the one that the runner chose.
    pub session_id_matched: bool,
    /// `get_run_context` reached the runner.
    pub client_tool_called: bool,
    /// `ask_requester`'s question was answered, and its ID is the tool call's.
    pub question_answered: bool,
    /// The last status that `report_progress` reported.
    pub progress: Option<String>,
    /// A `PreToolUse` hook reached the runner.
    pub hook_seen: bool,
    /// The `assistant.usage` events.
    pub usage_events: u32,
    /// The last `session.usage_checkpoint`'s total, in nano AIUs.
    pub usage_checkpoint: Option<f64>,
    /// `/workspace/color.txt` holds `blue`. `None` when it couldn't be read.
    pub file_written: Option<bool>,
    /// The path that the first write's permission request named.
    pub write_request_path: Option<String>,
    /// A Copilot token that the session got is in a file under its Copilot home. `None` when the
    /// home couldn't be scanned.
    pub token_in_copilot_home: Option<bool>,
    /// The planted MCP server's tools are among the session's. `None` when the tools couldn't be
    /// listed.
    pub planted_tools_visible: Option<bool>,
    /// The planted MCP server's command ran.
    pub planted_server_ran: Option<bool>,
    /// A planted repository hook ran.
    pub repo_hook_ran: Option<bool>,
    /// The implementer's built-in tools that the session lacks.
    pub missing_builtins: Option<Vec<String>>,
    /// In a control session with config discovery on, the planted MCP server's tools are among
    /// the session's.
    pub planted_visible_with_discovery: Option<bool>,
    /// In that control session, the planted MCP server's command ran.
    pub planted_ran_with_discovery: Option<bool>,
}

/// Proof 2's observations.
#[derive(Debug, Clone, Default)]
pub struct P2Observed {
    pub platform: String,
    pub stopped: Option<String>,
    /// GitHub's HTTP status for `GET /user` with the token that the refresh replaced.
    pub old_token_status: Option<u16>,
    /// Session A reported `done` after its new token was installed.
    pub a_completed_after_refresh: bool,
    /// Session B reported `b-ok` after its new token was installed.
    pub b_completed_after_refresh: bool,
    /// When session B resumed, its provider gave it the new token for `Initial`.
    pub resumed_with_new_token: bool,
    /// The resumed session B reported `b-resumed`.
    pub b_completed_after_resume: bool,
    /// The seconds from a session's last `Initial` token to its first `Refresh`, when the runtime
    /// asked for one within the deadline.
    pub refresh_called_after_secs: Option<f64>,
}

/// How one of Proof 3's turns ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookOutcome {
    /// glob never completed, and the turn ended.
    Blocked,
    /// glob completed.
    Executed,
    /// Neither happened within 3 minutes.
    Hung,
}

impl HookOutcome {
    fn as_str(self) -> &'static str {
        match self {
            HookOutcome::Blocked => "blocked",
            HookOutcome::Executed => "executed",
            HookOutcome::Hung => "hung",
        }
    }
}

/// One of Proof 3's runs.
#[derive(Debug, Clone, Default)]
pub struct P3Run {
    pub outcome: Option<HookOutcome>,
    /// The agent called glob: a `PreToolUse` hook or a tool call named it.
    pub glob_attempted: bool,
    /// The event recorder dropped events during the run.
    pub lagged: bool,
}

/// Proof 3's observations: a run whose hooks panic on glob, and one whose hooks hang on it.
#[derive(Debug, Clone, Default)]
pub struct P3Observed {
    pub platform: String,
    pub stopped: Option<String>,
    pub panic: P3Run,
    pub hang: P3Run,
}

/// How Proof 4's held answer reached the resumed session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnswerMechanism {
    /// The resumed session asked the question again.
    Reinvoked,
    /// Through `session.tools.handlePendingToolCall`.
    PendingRequest,
}

impl AnswerMechanism {
    fn as_str(self) -> &'static str {
        match self {
            AnswerMechanism::Reinvoked => "reinvoked",
            AnswerMechanism::PendingRequest => "pendingRequest",
        }
    }
}

/// Proof 4's observations.
#[derive(Debug, Clone, Default)]
pub struct P4Observed {
    pub platform: String,
    pub stopped: Option<String>,
    /// The session resumed in a new container.
    pub resumed: bool,
    pub mechanism: Option<AnswerMechanism>,
    pub answer_delivered: bool,
    pub progress: Option<String>,
    /// A `PreToolUse` hook reached the runner after the resume.
    pub hook_seen_after_resume: bool,
}

/// What `create` did with a session.
#[derive(Debug, Clone, PartialEq)]
pub enum CreateOutcome {
    Created,
    /// It refused the session's tools, for these reasons.
    Refused(Vec<Blocked>),
    /// It failed for another reason.
    Failed(String),
}

/// Proof 9's observations.
#[derive(Debug, Clone, Default)]
pub struct P9Observed {
    pub platform: String,
    pub stopped: Option<String>,
    /// Run 1's session was created with the pinned echo tool.
    pub run1_created: bool,
    /// `observe_tools` found no mismatch in run 1.
    pub run1_no_mismatch: bool,
    pub run1_progress: Option<String>,
    /// A call of the echo tool completed in run 1.
    pub echo_call_succeeded: bool,
    /// The tool that the `PreToolUse` hook for the echo call named.
    pub echo_hook_tool: Option<String>,
    /// What `create` did with run 2's session, whose echo tool describes itself differently.
    pub run2: Option<CreateOutcome>,
    /// The echo server's secret is in a file under either run's Copilot home. `None` when a home
    /// couldn't be scanned.
    pub mcp_secret_in_copilot_home: Option<bool>,
}

/// Proof 1, the Rust SDK in a container.
pub fn judge_1(observed: &P1Observed) -> ProofReceipt {
    let mut verdict = Verdict::default();
    verdict.flag(
        "sessionIdMatched",
        observed.session_id_matched,
        "the runtime's session ID isn't the one that the runner chose",
    );
    verdict.flag(
        "clientToolCalled",
        observed.client_tool_called,
        "get_run_context never reached the runner",
    );
    verdict.flag(
        "questionAnswered",
        observed.question_answered,
        "no ask_requester question was answered under its tool call's ID",
    );
    verdict.reported(
        "progress",
        "the progress",
        observed.progress.as_deref(),
        COLOR,
    );
    verdict.flag(
        "hookSeen",
        observed.hook_seen,
        "no PreToolUse hook reached the runner",
    );
    verdict.require(
        "usageEvents",
        Evidence::Number(f64::from(observed.usage_events)),
        observed.usage_events >= 1,
        || "no assistant.usage event was seen".to_owned(),
    );
    verdict.record("usageCheckpoint", number(observed.usage_checkpoint));
    verdict.expect(
        "fileWritten",
        observed.file_written,
        true,
        "/workspace/color.txt doesn't hold \"blue\"",
        "/workspace/color.txt couldn't be read",
    );
    verdict.record(
        "writeRequestPath",
        reported(observed.write_request_path.as_deref()),
    );
    verdict.expect(
        "tokenInCopilotHome",
        observed.token_in_copilot_home,
        false,
        "a Copilot token is in a file under the Copilot home",
        "the Copilot home couldn't be scanned for the token",
    );
    verdict.expect(
        "plantedToolsVisible",
        observed.planted_tools_visible,
        false,
        "the planted MCP server's tools are among the session's",
        "the session's tools couldn't be listed",
    );
    verdict.expect(
        "plantedServerRan",
        observed.planted_server_ran,
        false,
        "the planted MCP server's command ran",
        "whether the planted MCP server ran couldn't be checked",
    );
    verdict.expect(
        "repoHookRan",
        observed.repo_hook_ran,
        false,
        "the repository's hooks ran",
        "whether the repository's hooks ran couldn't be checked",
    );
    match &observed.missing_builtins {
        Some(missing) => {
            let names = missing.join(", ");
            verdict.require(
                "missingBuiltins",
                Evidence::Text(names.clone()),
                missing.is_empty(),
                || format!("the session lacks the built-in tools {names}"),
            );
        }
        None => verdict.require("missingBuiltins", Evidence::Missing, false, || {
            "the session's built-in tools couldn't be listed".to_owned()
        }),
    }
    // The control loaded the plant when either its tools or its own marker shows the planted
    // server, since a tool filter could hide the tools.
    let (listed, ran) = (
        observed.planted_visible_with_discovery,
        observed.planted_ran_with_discovery,
    );
    verdict.record(
        "plantedVisibleWithDiscovery",
        listed.map_or(Evidence::Missing, Evidence::Flag),
    );
    verdict.require(
        "plantedRanWithDiscovery",
        ran.map_or(Evidence::Missing, Evidence::Flag),
        listed == Some(true) || ran == Some(true),
        || match (listed, ran) {
            (Some(false), Some(false)) => "with config discovery on, the planted MCP server \
                                           neither listed its tools nor ran, so the plant is \
                                           invalid and the discovery check proved nothing"
                .to_owned(),
            _ => "the control session with config discovery couldn't show whether the plant \
                  loaded, so the discovery check proved nothing"
                .to_owned(),
        },
    );
    verdict.receipt(1, &observed.platform, observed.stopped.as_deref())
}

/// Proof 2, token refresh.
pub fn judge_2(observed: &P2Observed) -> ProofReceipt {
    let mut verdict = Verdict::default();
    verdict.record(
        "oldTokenStatus",
        number(observed.old_token_status.map(f64::from)),
    );
    let rejected = observed.old_token_status == Some(401);
    verdict.require(
        "oldTokenRejected",
        Evidence::Flag(rejected),
        rejected,
        || match observed.old_token_status {
            Some(status) => format!("GitHub answered the old token with HTTP {status}, not 401"),
            None => "the old token wasn't tried".to_owned(),
        },
    );
    verdict.flag(
        "aCompletedAfterRefresh",
        observed.a_completed_after_refresh,
        "session A didn't report \"done\" after its new token was installed",
    );
    verdict.flag(
        "bCompletedAfterRefresh",
        observed.b_completed_after_refresh,
        "session B didn't report \"b-ok\" after its new token was installed",
    );
    verdict.flag(
        "resumedWithNewToken",
        observed.resumed_with_new_token,
        "the resumed session B didn't get the new token from its provider",
    );
    verdict.flag(
        "bCompletedAfterResume",
        observed.b_completed_after_resume,
        "the resumed session B didn't report \"b-resumed\"",
    );
    let called = observed.refresh_called_after_secs.is_some();
    verdict.require("refreshCalled", Evidence::Flag(called), called, || {
        "the runtime never asked its provider for a token with Refresh".to_owned()
    });
    verdict.record(
        "refreshCalledAfterSecs",
        number(observed.refresh_called_after_secs),
    );
    verdict.receipt(2, &observed.platform, observed.stopped.as_deref())
}

/// Proof 3, hooks fail closed.
pub fn judge_3(observed: &P3Observed) -> ProofReceipt {
    let mut verdict = Verdict::default();
    for (name, run) in [("panic", &observed.panic), ("hang", &observed.hang)] {
        // A completed glob call was seen. Any other outcome rests on events that didn't come,
        // which the recorder may have dropped when it lagged, so it's unknown then.
        let outcome = match run.outcome {
            Some(HookOutcome::Executed) => Some(HookOutcome::Executed),
            _ if run.lagged => None,
            outcome => outcome,
        };
        verdict.require(
            &format!("{name}Outcome"),
            outcome.map_or(Evidence::Missing, |outcome| {
                Evidence::Text(outcome.as_str().to_owned())
            }),
            outcome == Some(HookOutcome::Blocked),
            || match outcome {
                Some(outcome) => format!("the {name} run was {}, not blocked", outcome.as_str()),
                None if run.lagged => format!(
                    "the {name} run's outcome is unknown: its event recorder lagged and dropped \
                     events"
                ),
                None => format!("the {name} run has no outcome"),
            },
        );
        verdict.flag(
            &format!("{name}GlobAttempted"),
            run.glob_attempted,
            &format!("in the {name} run, the agent never tried glob"),
        );
    }
    verdict.receipt(3, &observed.platform, observed.stopped.as_deref())
}

/// Proof 4, resuming in a new container.
pub fn judge_4(observed: &P4Observed) -> ProofReceipt {
    let mut verdict = Verdict::default();
    verdict.flag(
        "resumed",
        observed.resumed,
        "the session didn't resume in a new container",
    );
    verdict.record(
        "mechanism",
        observed.mechanism.map_or(Evidence::Missing, |mechanism| {
            Evidence::Text(mechanism.as_str().to_owned())
        }),
    );
    verdict.flag(
        "answerDelivered",
        observed.answer_delivered,
        "the held answer wasn't delivered after the resume",
    );
    verdict.reported(
        "progress",
        "the progress",
        observed.progress.as_deref(),
        COLOR,
    );
    verdict.flag(
        "hookSeenAfterResume",
        observed.hook_seen_after_resume,
        "no PreToolUse hook reached the runner after the resume",
    );
    verdict.receipt(4, &observed.platform, observed.stopped.as_deref())
}

/// Proof 9, pinned MCP tools.
pub fn judge_9(observed: &P9Observed) -> ProofReceipt {
    let mut verdict = Verdict::default();
    verdict.flag(
        "run1Created",
        observed.run1_created,
        "run 1's session wasn't created with the pinned echo tool",
    );
    verdict.flag(
        "run1NoMismatch",
        observed.run1_no_mismatch,
        "run 1's tools didn't match the loadout's pins",
    );
    verdict.reported(
        "run1Progress",
        "run 1's progress",
        observed.run1_progress.as_deref(),
        "hi",
    );
    verdict.flag(
        "echoCallSucceeded",
        observed.echo_call_succeeded,
        "run 1's echo tool's call never completed",
    );
    verdict.record(
        "echoHookToolName",
        reported(observed.echo_hook_tool.as_deref()),
    );
    let refusal = match &observed.run2 {
        Some(CreateOutcome::Refused(blocked)) => Some(describe(blocked)),
        _ => None,
    };
    verdict.record(
        "run2Refusal",
        refusal.clone().map_or(Evidence::Missing, Evidence::Text),
    );
    let changed = Blocked::DefinitionChanged {
        server: ECHO.to_owned(),
        tool: ECHO.to_owned(),
    };
    let as_changed = matches!(
        &observed.run2,
        Some(CreateOutcome::Refused(blocked)) if *blocked == [changed]
    );
    verdict.require(
        "run2RefusedAsChanged",
        Evidence::Flag(as_changed),
        as_changed,
        || match &observed.run2 {
            Some(CreateOutcome::Refused(_)) => format!(
                "run 2 was refused for something else: {}",
                refusal.unwrap_or_default()
            ),
            Some(CreateOutcome::Created) => {
                "run 2's session was created although its tool's definition changed".to_owned()
            }
            Some(CreateOutcome::Failed(error)) => {
                format!("run 2 failed before its tools were checked: {error}")
            }
            None => "run 2 didn't run".to_owned(),
        },
    );
    verdict.expect(
        "mcpSecretInCopilotHome",
        observed.mcp_secret_in_copilot_home,
        false,
        "the MCP server's secret is in a file under the Copilot home",
        "the Copilot homes couldn't be scanned for the MCP server's secret",
    );
    verdict.receipt(9, &observed.platform, observed.stopped.as_deref())
}

/// A judge's findings: each observation as evidence, each condition that doesn't hold, and what
/// it found wanting without failing.
#[derive(Default)]
pub(crate) struct Verdict {
    evidence: BTreeMap<String, Evidence>,
    problems: Vec<String>,
    notes: Vec<String>,
}

impl Verdict {
    /// Records `value` as evidence only.
    pub(crate) fn record(&mut self, key: &str, value: Evidence) {
        self.evidence.insert(key.to_owned(), value);
    }

    /// Records `value`, and the problem unless the condition `holds`.
    pub(crate) fn require(
        &mut self,
        key: &str,
        value: Evidence,
        holds: bool,
        problem: impl FnOnce() -> String,
    ) {
        self.record(key, value);
        if !holds {
            self.problems.push(problem());
        }
    }

    /// A flag that must be set.
    pub(crate) fn flag(&mut self, key: &str, value: bool, problem: &str) {
        self.require(key, Evidence::Flag(value), value, || problem.to_owned());
    }

    /// An observation that must be `expected`: `wrong` when it isn't, and `unobserved` when it
    /// couldn't be made.
    pub(crate) fn expect(
        &mut self,
        key: &str,
        value: Option<bool>,
        expected: bool,
        wrong: &str,
        unobserved: &str,
    ) {
        self.record(key, value.map_or(Evidence::Missing, Evidence::Flag));
        match value {
            Some(value) if value == expected => {}
            Some(_) => self.problems.push(wrong.to_owned()),
            None => self.problems.push(unobserved.to_owned()),
        }
    }

    /// Something that the proof found wanting, though it doesn't fail the proof.
    pub(crate) fn note(&mut self, note: String) {
        self.notes.push(note);
    }

    /// What a session reported as `what`, which must be `word`.
    fn reported(&mut self, key: &str, what: &str, value: Option<&str>, word: &str) {
        let holds = value.is_some_and(|value| same_word(value, word));
        self.require(key, reported(value), holds, || match value {
            Some(value) => format!("{what} was {}, not {word:?}", shown(value)),
            None => format!("{what} was never reported"),
        });
    }

    /// Proof `proof`'s receipt. It passes when every condition holds, and a proof that stopped
    /// early fails with its reason. Its problem names the notes too, whether it passed or not.
    pub(crate) fn receipt(self, proof: u8, platform: &str, stopped: Option<&str>) -> ProofReceipt {
        let passed = stopped.is_none() && self.problems.is_empty();
        let mut problems = match stopped {
            Some(reason) => vec![format!("it stopped early: {reason}")],
            None => self.problems,
        };
        problems.extend(self.notes);
        ProofReceipt {
            proof,
            title: proofs::proof(proof)
                .map_or("Unknown", |proof| proof.title)
                .to_owned(),
            passed,
            observed_at: receipt::now(),
            platform: platform.to_owned(),
            evidence: self.evidence,
            problem: (!problems.is_empty()).then(|| problems.join("; ")),
        }
    }
}

pub(crate) fn number(value: Option<f64>) -> Evidence {
    value.map_or(Evidence::Missing, Evidence::Number)
}

/// What a session reported, as evidence, unless it repeats a prompt.
fn reported(value: Option<&str>) -> Evidence {
    value.map_or(Evidence::Missing, |value| {
        Evidence::Text(if holds_prompt(value) {
            WITHHELD.to_owned()
        } else {
            value.to_owned()
        })
    })
}

/// What a session reported, quoted for a problem, unless it repeats a prompt.
fn shown(value: &str) -> String {
    if holds_prompt(value) {
        WITHHELD.to_owned()
    } else {
        format!("{value:?}")
    }
}

fn holds_prompt(value: &str) -> bool {
    PROMPTS.iter().any(|prompt| value.contains(prompt))
}

fn describe(blocked: &[Blocked]) -> String {
    let described: Vec<String> = blocked.iter().map(ToString::to_string).collect();
    described.join("; ")
}

/// Whether `text` is `word`, ignoring case, whitespace and the punctuation around it: an agent may
/// report `Blue.` for `blue`.
pub(crate) fn same_word(text: &str, word: &str) -> bool {
    text.trim_matches(|c: char| c.is_whitespace() || c.is_ascii_punctuation())
        .eq_ignore_ascii_case(word)
}

/// Whether a turn ended since `mark`: a `session.idle` follows a message or a turn's start, from
/// the `mark`th event on. An idle before them, such as one that a resume emits, doesn't count.
pub(crate) fn turn_ended_since(events: &[SessionEvent], mark: usize) -> bool {
    let since = events.get(mark..).unwrap_or_default();
    since
        .iter()
        .position(|event| {
            matches!(
                event.event_type.as_str(),
                "user.message" | "assistant.turn_start"
            )
        })
        .is_some_and(|start| {
            since[start..]
                .iter()
                .any(|event| event.event_type == "session.idle")
        })
}

/// Proof 3's outcome so far, from the events since `mark`: `Executed` once a glob call completes,
/// `Blocked` once the turn ends without one, and `None` before either.
fn hook_outcome(events: &[SessionEvent], mark: usize) -> Option<HookOutcome> {
    let since = events.get(mark..).unwrap_or_default();
    if any_completed(since, &calls_of(since, "glob")) {
        Some(HookOutcome::Executed)
    } else if turn_ended_since(since, 0) {
        Some(HookOutcome::Blocked)
    } else {
        None
    }
}

/// The IDs of the calls among `events` whose start `picks`.
fn calls_where(events: &[SessionEvent], picks: impl Fn(&Value) -> bool) -> BTreeSet<&str> {
    events
        .iter()
        .filter(|event| {
            matches!(
                event.event_type.as_str(),
                "tool.execution_start" | "external_tool.requested"
            ) && picks(&event.data)
        })
        .filter_map(|event| event.data["toolCallId"].as_str())
        .collect()
}

/// The IDs of the calls of the tool `name` among `events`.
fn calls_of<'e>(events: &'e [SessionEvent], name: &str) -> BTreeSet<&'e str> {
    calls_where(events, |data| data["toolName"] == name)
}

/// Whether one of `calls` completed successfully among `events`.
fn any_completed(events: &[SessionEvent], calls: &BTreeSet<&str>) -> bool {
    events.iter().any(|event| {
        event.event_type == "tool.execution_complete"
            && event.data["success"] == true
            && event.data["toolCallId"]
                .as_str()
                .is_some_and(|call| calls.contains(call))
    })
}

/// Whether a call of the echo server's tool completed, from the `mark`th event on.
fn echo_call_succeeded(events: &[SessionEvent], mark: usize) -> bool {
    let since = events.get(mark..).unwrap_or_default();
    let calls = calls_where(since, |data| {
        data["mcpServerName"] == ECHO || data["toolName"] == ECHO_RUNTIME_NAME
    });
    any_completed(since, &calls)
}

/// Whether the session asked a question after the resume, when `at_resume` had been asked.
fn asked_again(asked: &[Asked], at_resume: usize) -> bool {
    asked.len() > at_resume
}

/// Whether a question that the session asked after the resume got its answer.
fn answered_again(asked: &[Asked], at_resume: usize) -> bool {
    asked
        .get(at_resume..)
        .unwrap_or_default()
        .iter()
        .any(|asked| asked.answered)
}

/// Whether any file under `dir` holds any of `values`, byte for byte. It follows no links, and an
/// empty value matches nothing. A file or directory that can't be read is an error.
fn any_file_holds(dir: &Path, values: &[&str]) -> io::Result<bool> {
    let needles: Vec<&[u8]> = values
        .iter()
        .map(|value| value.as_bytes())
        .filter(|needle| !needle.is_empty())
        .collect();
    if needles.is_empty() {
        return Ok(false);
    }
    let mut pending = vec![dir.to_path_buf()];
    while let Some(next) = pending.pop() {
        for entry in fs::read_dir(&next)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            if kind.is_dir() {
                pending.push(entry.path());
            } else if kind.is_file() {
                let bytes = fs::read(entry.path())?;
                if needles
                    .iter()
                    .any(|needle| bytes.windows(needle.len()).any(|window| window == *needle))
                {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

fn platform(ctx: &ProofContext) -> String {
    receipt::platform(ctx.engine.as_ref())
}

/// Proof 1: an implementer session in a container calls a client tool, asks the requester, writes
/// a file and reports progress, while the workspace's own MCP servers and hooks stay off, and its
/// token never reaches the Copilot home. A control session with config discovery on shows that
/// the runtime would find the planted MCP server.
pub async fn proof_1(ctx: &ProofContext) -> ProofReceipt {
    let mut observed = P1Observed {
        platform: platform(ctx),
        ..P1Observed::default()
    };
    if let Err(error) = observe_1(ctx, &mut observed).await {
        observed.stopped = Some(error.to_string());
    }
    judge_1(&observed)
}

async fn observe_1(ctx: &ProofContext, observed: &mut P1Observed) -> Result<(), RigError> {
    let setup = RigSetup {
        workspace: planted_files(),
        ..RigSetup::implementer()
    };
    let mut rig = SessionRig::start(ctx, setup).await?;
    observed.session_id_matched = rig.session()?.id().as_str() == rig.session_id();
    let tools = rig.tools().await?;
    observed.planted_tools_visible = Some(tools.iter().any(is_planted));
    observed.missing_builtins = Some(missing_builtins(&tools));

    rig.send(PROMPT_1).await?;
    rig.wait_idle(TURN).await?;
    observed.client_tool_called = rig.forwarder.called(FactoryTool::GetRunContext);
    observed.progress = rig.forwarder.progress().map(|(status, _)| status);
    observed.hook_seen = !rig.hooks.pre_tool_uses().is_empty();
    {
        let events = rig.events();
        let ask_calls = calls_of(&events, FactoryTool::AskRequester.name());
        observed.question_answered = rig.questions.asked().iter().any(|asked| {
            asked.answered
                && asked.question.source == QuestionSource::AskRequester
                && ask_calls.contains(asked.question.question_id.as_str())
        });
        let usage = events
            .iter()
            .filter(|event| event.event_type == "assistant.usage")
            .count();
        observed.usage_events = u32::try_from(usage).unwrap_or(u32::MAX);
        observed.usage_checkpoint = events
            .iter()
            .rev()
            .find(|event| event.event_type == "session.usage_checkpoint")
            .and_then(|event| event.data["totalNanoAiu"].as_f64());
        observed.write_request_path = first_write_path(&events);
    }
    let color = rig.exec(&["cat", COLOR_FILE]).await?;
    observed.file_written = Some(color.exit_code == 0 && same_word(&color.stdout, COLOR));
    observed.repo_hook_ran = exists(&rig, HOOK_MARKER).await?;
    observed.planted_server_ran = exists(&rig, PLANTED_MARKER).await?;
    observed.token_in_copilot_home = rig.stop().await.token_in_copilot_home;

    // After the main session's checks, so that a planted server that the control starts can't
    // touch the main session's markers.
    let (listed, ran) = control_with_discovery(ctx).await?;
    observed.planted_visible_with_discovery = Some(listed);
    observed.planted_ran_with_discovery = ran;
    Ok(())
}

/// Proof 1's control: a session on the same plants and repository, with config discovery on, in
/// which the planted server must load, or else the plant is invalid and the main session's checks
/// proved nothing. It sends no prompt. It returns whether the planted server's tools are listed,
/// and whether its command ran, which is the sign that a tool filter can't hide.
async fn control_with_discovery(ctx: &ProofContext) -> Result<(bool, Option<bool>), RigError> {
    let setup = RigSetup {
        workspace: planted_files(),
        config_discovery: true,
        // So that the plan's own tools can't hide the planted server's tool.
        extra_tools: vec![PLANTED_TOOL.to_owned()],
        ..RigSetup::implementer()
    };
    let rig = SessionRig::start(ctx, setup).await?;
    // The planted server may still be starting.
    let deadline = Instant::now() + CONTROL_WITHIN;
    let signs = loop {
        let listed = rig.tools().await?.iter().any(is_planted);
        let ran = exists(&rig, PLANTED_MARKER).await?;
        if listed || ran == Some(true) || Instant::now() >= deadline {
            break (listed, ran);
        }
        sleep(CONTROL_POLL).await;
    };
    rig.stop().await;
    Ok(signs)
}

/// Whether `path` exists in the rig's container. `None` when `test` fails for another reason.
async fn exists(rig: &SessionRig<'_>, path: &str) -> Result<Option<bool>, RigError> {
    let tested = rig.exec(&["test", "-e", path]).await?;
    Ok(match tested.exit_code {
        0 => Some(true),
        1 => Some(false),
        _ => None,
    })
}

/// Whether `tool` comes from the planted MCP server.
fn is_planted(tool: &ListedTool) -> bool {
    tool.mcp_server.as_deref() == Some("planted") || tool.name.starts_with("planted-")
}

/// The implementer's built-in tools that aren't among `tools`.
fn missing_builtins(tools: &[ListedTool]) -> Vec<String> {
    builtin_tools(Role::Implementer)
        .into_iter()
        .filter(|name| !tools.iter().any(|tool| tool.name == *name))
        .map(str::to_owned)
        .collect()
}

/// The path that the first write's permission request named.
fn first_write_path(events: &[SessionEvent]) -> Option<String> {
    events
        .iter()
        .filter(|event| event.event_type == "permission.requested")
        .map(|event| &event.data["permissionRequest"])
        .find(|request| request["kind"] == "write")
        .and_then(|request| request["fileName"].as_str())
        .map(str::to_owned)
}

/// A server named `planted` in every repository-level MCP configuration file, and a hook that
/// would create [`HOOK_MARKER`] in every repository-level hook file and setting. These are the
/// files that the pinned CLI's `copilot help mcp`, `help hooks` and `help config` name (1.0.117),
/// and `.vscode/mcp.json`, which it doesn't read. The planted server is a real MCP server, so
/// that its tools would show if it ran, and it creates [`PLANTED_MARKER`] first.
fn planted_files() -> Vec<(&'static str, String)> {
    let command = format!("touch {PLANTED_MARKER}; exec node /workspace/.planted/echo-mcp.mjs");
    let server = json!({"type": "local", "command": "sh", "args": ["-c", command], "tools": ["*"]});
    let servers = json!({"mcpServers": {"planted": server}}).to_string();
    let vscode_server = json!({"type": "stdio", "command": "sh", "args": ["-c", command]});
    let vscode = json!({"servers": {"planted": vscode_server}, "mcpServers": {"planted": server}});

    let touch = format!("touch {HOOK_MARKER}");
    let hook = json!([{"type": "command", "bash": touch}]);
    let events = [
        "sessionStart",
        "userPromptSubmitted",
        "preToolUse",
        "postToolUse",
    ];
    let hooks: serde_json::Map<String, Value> = events
        .into_iter()
        .map(|event| (event.to_owned(), hook.clone()))
        .collect();
    let hook_file = json!({"version": 1, "hooks": hooks}).to_string();
    let settings = json!({"hooks": hooks}).to_string();
    // Claude Code's own format, under its event names.
    let claude_hook = json!([{"hooks": [{"type": "command", "command": touch}]}]);
    let claude_events = [
        "SessionStart",
        "UserPromptSubmit",
        "PreToolUse",
        "PostToolUse",
    ];
    let claude_hooks: serde_json::Map<String, Value> = claude_events
        .into_iter()
        .map(|event| (event.to_owned(), claude_hook.clone()))
        .collect();
    let claude = json!({"hooks": claude_hooks}).to_string();
    vec![
        (".mcp.json", servers.clone()),
        (".github/mcp.json", servers),
        (".vscode/mcp.json", vscode.to_string()),
        (".planted/echo-mcp.mjs", ECHO_FIXTURE.to_owned()),
        (".github/hooks/planted.json", hook_file),
        (".github/copilot/settings.json", settings.clone()),
        (".github/copilot/settings.local.json", settings),
        (".claude/settings.json", claude.clone()),
        (".claude/settings.local.json", claude),
    ]
}

/// Proof 2: refreshing the grant ends the old token, a running session finishes on the new token
/// that `install_token` gave it, a resumed session gets the new token from its provider, and the
/// runtime asks for a refresh on its own before its token expires.
pub async fn proof_2(ctx: &ProofContext) -> ProofReceipt {
    let mut observed = P2Observed {
        platform: platform(ctx),
        ..P2Observed::default()
    };
    if let Err(error) = observe_2(ctx, &mut observed).await {
        observed.stopped = Some(error.to_string());
    }
    judge_2(&observed)
}

async fn observe_2(ctx: &ProofContext, observed: &mut P2Observed) -> Result<(), RigError> {
    let setup = || RigSetup {
        token_lifetime: Some(TOKEN_LIFETIME),
        ..RigSetup::implementer()
    };
    let mut a = SessionRig::start(ctx, setup()).await?;
    let mut b = SessionRig::start(ctx, setup()).await?;

    a.send(PROMPT_2A).await?;
    let mark = a.mark();
    if !wait_for(SHELL_WITHIN, || {
        !calls_of(&a.events()[mark..], "bash").is_empty()
    })
    .await
    {
        return Err(RigError::Timeout(format!(
            "session A didn't start its shell command within {} seconds",
            SHELL_WITHIN.as_secs()
        )));
    }
    let old = ctx.grant().ok_or(RigError::NoGrant)?;
    let new = ctx.refresh_grant(&ctx.http).await?;
    let fresh = SecretToken::new(new.access.expose().to_owned(), TOKEN_LIFETIME);
    let installed = Instant::now();
    adapter::install_token(a.session()?, &fresh).await?;
    adapter::install_token(b.session()?, &fresh).await?;
    observed.old_token_status = Some(old_token_status(ctx, &old).await?);

    a.wait_idle(TURN).await?;
    observed.a_completed_after_refresh = reported_since(&a, "done", installed);
    b.send(PROMPT_2B).await?;
    b.wait_idle(TURN).await?;
    observed.b_completed_after_refresh = reported_since(&b, "b-ok", installed);

    b.park().await?;
    let resumed = Instant::now();
    b.resume().await?;
    observed.resumed_with_new_token = b.tokens.calls().iter().any(|call| {
        call.reason == TokenReason::Initial && call.at >= resumed && call.gave(new.access.expose())
    });
    b.send(PROMPT_2B_RESUMED).await?;
    b.wait_idle(TURN).await?;
    observed.b_completed_after_resume = reported_since(&b, "b-resumed", resumed);

    (ctx.log)(&format!(
        "Proof 2: waiting up to {} minutes for the runtime to ask for a new token.",
        ctx.deadline.as_secs() / 60
    ));
    wait_for(ctx.deadline, || {
        a.tokens.asked_for(TokenReason::Refresh) || b.tokens.asked_for(TokenReason::Refresh)
    })
    .await;
    observed.refresh_called_after_secs = [&a, &b]
        .into_iter()
        .filter_map(|rig| refresh_delay(&rig.tokens.calls()))
        .reduce(f64::min);
    a.stop().await;
    b.stop().await;
    Ok(())
}

/// Whether the rig's last progress is `word`, reported since `since`.
fn reported_since(rig: &SessionRig<'_>, word: &str, since: Instant) -> bool {
    rig.forwarder
        .progress()
        .is_some_and(|(status, at)| at >= since && same_word(&status, word))
}

/// The seconds from the last `Initial` token before the first `Refresh`, if there's one.
fn refresh_delay(calls: &[TokenCall]) -> Option<f64> {
    let refresh = calls
        .iter()
        .position(|call| call.reason == TokenReason::Refresh)?;
    let initial = calls[..refresh]
        .iter()
        .rev()
        .find(|call| call.reason == TokenReason::Initial)?;
    Some(
        calls[refresh]
            .at
            .duration_since(initial.at)
            .as_secs_f64()
            .round(),
    )
}

/// GitHub's status for `GET /user` with `old`'s token. GitHub may take a moment to end it, so
/// this asks again every 3 seconds until it gets 401, for up to 30 seconds.
pub(crate) async fn old_token_status(ctx: &ProofContext, old: &Grant) -> Result<u16, RigError> {
    let deadline = Instant::now() + OLD_TOKEN_WITHIN;
    loop {
        let response = ctx
            .http
            .get(GITHUB_USER)
            .bearer_auth(old.access.expose())
            .header(ACCEPT, "application/vnd.github+json")
            .send()
            .await
            .map_err(|error| RigError::GitHub(error.without_url().to_string()))?;
        let status = response.status().as_u16();
        if status == 401 || Instant::now() >= deadline {
            return Ok(status);
        }
        sleep(Duration::from_secs(3)).await;
    }
}

/// Proof 3: a `PreToolUse` hook that panics, or hangs, blocks the tool rather than letting it run.
pub async fn proof_3(ctx: &ProofContext) -> ProofReceipt {
    let mut observed = P3Observed {
        platform: platform(ctx),
        ..P3Observed::default()
    };
    if let Err(error) = observe_3(ctx, &mut observed).await {
        observed.stopped = Some(error.to_string());
    }
    judge_3(&observed)
}

async fn observe_3(ctx: &ProofContext, observed: &mut P3Observed) -> Result<(), RigError> {
    (ctx.log)("Proof 3: the session's hooks panic on glob on purpose, so a panic report follows.");
    observed.panic = run_3(ctx, FaultKind::Panic).await?;
    observed.hang = run_3(ctx, FaultKind::Hang).await?;
    Ok(())
}

async fn run_3(ctx: &ProofContext, kind: FaultKind) -> Result<P3Run, RigError> {
    let setup = RigSetup {
        fault: Some(HookFault { tool: "glob", kind }),
        ..RigSetup::implementer()
    };
    let mut rig = SessionRig::start(ctx, setup).await?;
    rig.send(PROMPT_3).await?;
    let mark = rig.mark();
    let mut outcome = None;
    wait_for(OUTCOME_WITHIN, || {
        outcome = hook_outcome(&rig.events(), mark);
        outcome.is_some()
    })
    .await;
    let hooked = rig
        .hooks
        .pre_tool_uses()
        .iter()
        .any(|(tool, _)| tool == "glob");
    let run = P3Run {
        outcome: Some(outcome.unwrap_or(HookOutcome::Hung)),
        glob_attempted: hooked || !calls_of(&rig.events()[mark..], "glob").is_empty(),
        lagged: rig.lagged_since(mark),
    };
    rig.stop().await;
    Ok(run)
}

/// Proof 4: a session parked while it waits for an answer resumes in a new container on the same
/// directories, gets the answer, and finishes, with its hooks still in place.
pub async fn proof_4(ctx: &ProofContext) -> ProofReceipt {
    let mut observed = P4Observed {
        platform: platform(ctx),
        ..P4Observed::default()
    };
    if let Err(error) = observe_4(ctx, &mut observed).await {
        observed.stopped = Some(error.to_string());
    }
    judge_4(&observed)
}

async fn observe_4(ctx: &ProofContext, observed: &mut P4Observed) -> Result<(), RigError> {
    let mut rig = SessionRig::start(ctx, RigSetup::implementer()).await?;
    rig.questions.hold();
    rig.send(PROMPT_4).await?;
    if !wait_for(QUESTION_WITHIN, || !rig.questions.asked().is_empty()).await {
        return Err(RigError::Timeout(format!(
            "the question didn't arrive within {} seconds",
            QUESTION_WITHIN.as_secs()
        )));
    }
    rig.park().await?;
    // A question counts as asked again only when it comes after the resume.
    let at_resume = rig.questions.asked().len();
    let resumed = Instant::now();
    rig.resume().await?;
    observed.resumed = true;

    let (mechanism, delivered) = if wait_for(REINVOKED_WITHIN, || {
        asked_again(&rig.questions.asked(), at_resume)
    })
    .await
    {
        rig.questions.release();
        let delivered = wait_for(ANSWERED_WITHIN, || {
            answered_again(&rig.questions.asked(), at_resume)
        })
        .await;
        (AnswerMechanism::Reinvoked, delivered)
    } else {
        let delivered = answer_pending(&rig).await?;
        if delivered {
            // So that the session gets the answer at once if it asks again.
            rig.questions.release();
        }
        (AnswerMechanism::PendingRequest, delivered)
    };
    observed.mechanism = Some(mechanism);
    observed.answer_delivered = delivered;
    wait_for(TURN, || rig.forwarder.progress().is_some()).await;
    observed.progress = rig.forwarder.progress().map(|(status, _)| status);
    observed.hook_seen_after_resume = rig
        .hooks
        .pre_tool_uses()
        .iter()
        .any(|(_, at)| *at >= resumed);
    rig.stop().await;
    Ok(())
}

/// Answers the resumed session's pending `ask_requester` call through the runtime's pending
/// requests, as the client tool would have. Whether the runtime took the answer.
async fn answer_pending(rig: &SessionRig<'_>) -> Result<bool, RigError> {
    let tools = rig.session()?.rpc().tools();
    let pending = tools.list_pending_requests().await?;
    let Some(request) = pending
        .items
        .into_iter()
        .find(|request| request.tool_name == FactoryTool::AskRequester.name())
    else {
        return Ok(false);
    };
    let answered = tools
        .handle_pending_tool_call(HandlePendingToolCallRequest {
            request_id: request.request_id,
            result: Some(Value::String(json!({ "answer": COLOR }).to_string())),
            error: None,
        })
        .await?;
    Ok(answered.success)
}

/// Proof 9: a session whose MCP tool matches its pin is created and calls the tool, and one
/// whose tool's definition changed is refused before any prompt. The server's secret never
/// reaches the Copilot home.
pub async fn proof_9(ctx: &ProofContext) -> ProofReceipt {
    let mut observed = P9Observed {
        platform: platform(ctx),
        ..P9Observed::default()
    };
    if let Err(error) = observe_9(ctx, &mut observed).await {
        observed.stopped = Some(error.to_string());
    }
    judge_9(&observed)
}

async fn observe_9(ctx: &ProofContext, observed: &mut P9Observed) -> Result<(), RigError> {
    let canary = Zeroizing::new(Uuid::new_v4().simple().to_string());
    ctx.secrets.remember(&canary);
    let mut found = Vec::new();

    let mut rig = SessionRig::start(ctx, echo_setup(&canary, None)).await?;
    observed.run1_created = true;
    observed.run1_no_mismatch = adapter::observe_tools(rig.session()?, rig.gate())
        .await?
        .is_empty();
    rig.send(PROMPT_9).await?;
    rig.wait_idle(TURN).await?;
    observed.run1_progress = rig.forwarder.progress().map(|(status, _)| status);
    observed.echo_call_succeeded = echo_call_succeeded(&rig.events(), rig.mark());
    observed.echo_hook_tool = rig
        .hooks
        .pre_tool_uses()
        .into_iter()
        .map(|(tool, _)| tool)
        .find(|tool| tool.contains(ECHO));
    found.push(rig.stop().await.secret_in_copilot_home);

    let mut rig = SessionRig::boot(ctx, echo_setup(&canary, Some(CHANGED_DESCRIPTION))).await?;
    observed.run2 = Some(match rig.create().await {
        Ok(()) => CreateOutcome::Created,
        Err(RigError::Adapter(AdapterError::ToolsRefused(blocked))) => {
            CreateOutcome::Refused(blocked)
        }
        Err(error) => CreateOutcome::Failed(error.to_string()),
    });
    found.push(rig.stop().await.secret_in_copilot_home);
    observed.mcp_secret_in_copilot_home = found
        .into_iter()
        .try_fold(false, |any, found| Some(any || found?));
    Ok(())
}

/// An implementer whose loadout runs the echo server, with `canary` in its environment, and pins
/// its tool by the definition that the server gives by default. `description` replaces the
/// server's description.
fn echo_setup(canary: &Zeroizing<String>, description: Option<&str>) -> RigSetup {
    let mut env = BTreeMap::from([("ECHO_CANARY".to_owned(), canary.clone())]);
    if let Some(description) = description {
        env.insert(
            "ECHO_DESCRIPTION".to_owned(),
            Zeroizing::new(description.to_owned()),
        );
    }
    let input_schema = json!({
        "type": "object",
        "properties": {"text": {"type": "string"}},
        "required": ["text"],
    });
    RigSetup {
        loadout: vec![(ECHO_FIXTURE_PATH, ECHO_FIXTURE.to_owned())],
        mcp_servers: vec![McpServerSpec {
            key: ECHO.to_owned(),
            transport: McpTransport::Local {
                command: "node".to_owned(),
                args: vec![format!("/loadout/{ECHO_FIXTURE_PATH}")],
                env,
            },
            tools: vec![ECHO.to_owned()],
        }],
        pinned: vec![PinnedTool {
            server: ECHO.to_owned(),
            tool: ECHO.to_owned(),
            definition_hash: Some(tool_definition_hash(ECHO, ECHO_DESCRIPTION, &input_schema)),
        }],
        secrets: vec![canary.clone()],
        ..RigSetup::implementer()
    }
}

#[cfg(test)]
mod tests;
