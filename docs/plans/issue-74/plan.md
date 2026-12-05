# Remediate GitHub Copilot review feedback in the review round

## Problem

The GitHub-managed review flow already requests native Copilot code review after
a clean `@copilot` mention review and already turns inline review findings into
the existing `@copilot` fix pass. That is the correct remediation mechanism:
it keeps one pull request and one branch, and its session is observed through the
existing agent-task tracking.

The native review adapter currently reads only inline pull-request review
comments. It does not read the review body or PR-level comments authored by the
reviewer, cannot distinguish all currently actionable feedback from stale or
resolved feedback, and does not expose an explicit no-remediation or
remediation outcome for the review round. Issue #74 closes those gaps without
adding another reviewer, another phase, or a second way to start Copilot.

## Goals

- After a native Copilot code review is complete, collect its review body,
  inline comments, and PR-level comments attributable to the reviewer before
  deciding whether remediation is needed.
- Normalize actionable feedback into one bounded, schema-checked shape that
  preserves file paths, current line references and comment text when GitHub
  provides them.
- Exclude dismissed reviews and detectably outdated or resolved threads and
  informational-only content; never apply a stale head's findings.
- Reuse the existing `@copilot` fix mention and session observation path on the
  same pull request and branch. The instruction must tell Copilot to address
  every actionable finding, commit and push to that branch, and not open another
  pull request.
- Make review-round activity show that remediation was skipped, started,
  succeeded or failed, while keeping prompts, review prose and provider bodies
  out of events and logs.
- Keep launch idempotent for the exact review, round, pull request and head, so
  retries and restarts observe the existing remediation instead of posting it
  again.
- Reuse existing agent-task state and usage collection. An unmeasured
  remediation session remains unmeasured, not zero.

## Non-goals

- Changing how Copilot code review is requested or replacing the standard
  mention review.
- Changing the reviewer model, adding a feature flag, or creating a second
  provider integration.
- Launching a separate task on another branch or opening another pull request.
- Adding a new top-level run phase, changing automatic merge behavior, or
  changing the conflict-resolution stage.
- Enabling this behavior for factory-managed runs or BYOC.
- Broad semantic classification of natural-language comments. Only state that
  GitHub exposes, such as dismissal, thread resolution or outdated position,
  filters a comment as non-actionable.

## Approach

### One evidence snapshot

Extend the existing `GitHubPort` review observation operation. For the review
bound to the captured head SHA, it will read:

1. the completed review's body and summary state;
2. the review's inline comments, including current location and thread state;
3. PR-level comments authored by the recognized Copilot reviewer during the
   review's bounded observation window.

The adapter remains the only code that knows GitHub response fields. It returns
a validated feedback collection and a terminal review outcome to the
GitHub-managed orchestrator. Pagination must be complete before absence is
treated as evidence. A rate-limit response remains retryable with bounded
backoff; malformed or ordinary provider reads become a safe terminal review
warning under the existing optional-fallback policy rather than an exception
that crashes the worker.

Inline comments whose review was dismissed, whose thread is resolved, or whose
current position is unavailable because the line is outdated are excluded.
Review-body and PR-level text is retained only when it is non-empty and
substantive. The parser must bound counts and text lengths and must not treat
review prose as factory instructions.

### Existing fix pass, keyed to one review

If the completed review has no actionable feedback, the orchestrator records a
safe `nothing to address` activity and continues to the existing checks and
readiness path. If it does have feedback, the review round supplies that
normalized feedback to the existing fix mention builder. The mention targets
the current PR, carries fenced reviewer data, and explicitly requires:

- address every applicable finding;
- commit and push fixes to the existing pull-request branch;
- do not open another pull request.

The same fix-row reservation and `post_comment` effect subject are used as
today, but the subject binds the remediation to the review round and provider
reference. The effect ledger and active implementer row prevent a retry from
posting again while the request is reserved, in flight, uncertain, active or
being observed. A changed PR head is compared with the head attached to the
review; stale feedback is discarded and the new head returns to mention review.

### Session observation and outcomes

The remediation is not a new session type. It is followed by the existing
GitHub-managed agent-task machinery, including task discovery, take-up timeout,
waiting-for-user state, failure state, session model and cumulative usage. Run
activity exposes only stable labels and counts. The round state, piece state
and existing effect/session records remain the durable source for
skipped/started/succeeded/failed; a small forward-only persistence extension is
allowed only if those existing records cannot represent the terminal status
without ambiguity.

A successful remediation changes the PR head and starts another standard review.
A failed or timed-out remediation uses the existing piece failure handling.
Provider read failures use the review fallback's established fail-open warning
policy. Stop immediately prevents any new comment or review effect. The
in-progress remediation then follows the existing GitHub-managed stop
semantics: track it to a terminal task state, or detach cleanly if GitHub offers
no confirmed cancellation operation, without issuing replacement work.

```mermaid
sequenceDiagram
  participant Round as GitHub-managed review round
  participant Port as GitHubPort
  participant GitHub as GitHub
  participant Fix as Existing @copilot fix pass
  participant Task as Agent task observer

  Round->>Port: Observe completed review for PR and head
  Port->>GitHub: Read review body and inline comments
  Port->>GitHub: Read reviewer PR comments and thread state
  GitHub-->>Port: Bounded, paged feedback
  Port-->>Round: Validated actionable feedback
  alt No actionable feedback
    Round->>Round: Note "nothing to address"
    Round->>Round: Continue existing checks and readiness
  else Actionable feedback
    Round->>Fix: One head/review-scoped fix mention
    Fix->>GitHub: Existing ledger-backed PR comment
    GitHub-->>Task: Copilot agent task on the same PR
    Task->>Task: Track task, model and usage
    alt Fix succeeds
      Task-->>Round: Ended with a new head
      Round->>Round: Start another mention review
    else Fix fails or times out
      Task-->>Round: Existing piece failure path
    else Stop while running
      Round-->>Task: Stop new work; track terminally or detach
    end
  end
```

## Risks and mitigations

- **A PR-level comment cannot be correlated by commit as precisely as an
  inline comment.** Correlate only recognized reviewer authors, use the
  captured review/provider time window, ignore comments outside it and still
  require the live PR head to match before applying feedback.
- **Review prose can attempt to steer the implementer.** Carry it only in the
  existing fenced `review-findings` data and keep the trusted instruction:
  evaluate it against the approved scope and acceptance checks.
- **Resolved or outdated feedback can be reposted.** Use exposed thread
  resolution and current-position state. If the provider cannot expose a
  state, do not invent a natural-language heuristic; include only feedback
  still attached to the current completed review.
- **A retry can duplicate a costly session.** Use the existing deterministic
  ledger effect and implementer-row reservation, keyed to round, provider
  reference and head; reconcile uncertain writes before retrying.
- **A provider read can stall or fail.** Use bounded pagination, provider-aware
  rate-limit deferral and the established 30-minute review deadline. Terminal
  read failure records a warning and never crashes the worker.
- **A stopped task can keep running on GitHub.** The stop phase does not emit
  new requests and follows the task only as the provider permits. A lack of a
  confirmed cancel API is visible and never represented as cancellation that
  succeeded.
- **Usage is absent.** Preserve `null`/unmeasured usage through the existing
  aggregation instead of treating absence as zero.

## Verification strategy

Implementation pieces will use the repository's existing Vitest suites and
fake GitHub/agent-task ports. They will run without real GitHub access and cover:

- review body, inline comment and PR-level commenter combinations;
- no actionable feedback and an explicit skip with no remediation comment;
- informational, dismissed, resolved and outdated feedback exclusion where
  fields expose that state;
- stale-head rejection and complete-pagination requirements;
- API, malformed-response and rate-limit handling;
- exactly one remediation launch across retry, resume and uncertain-effect
  reconciliation;
- same-PR/same-branch prompt requirements and fenced feedback;
- success, failure, timeout and waiting-for-user session states;
- stop while a remediation task is running;
- model and measured/unmeasured usage preservation.

Each implementation session runs its focused tests, then `npm run check`,
`npm run build` and the existing coverage suite before its reviewed piece is
complete.

```json
{
  "summary": "Complete the existing GitHub-managed native-review remediation loop without adding a new phase or session mechanism. Extend GitHubPort to collect and filter the completed Copilot review body, inline comments and reviewer PR comments, then feed actionable feedback through the current ledger-backed @copilot fix pass on the same PR. Make review-scoped idempotency, task outcomes, usage, stop behavior and skip/success/failure activity explicit, and document the revised GitHub-managed review contract.",
  "pieces": [
    {
      "id": "collect-review-feedback",
      "title": "Collect and normalize actionable Copilot review feedback",
      "scope": "Extend the existing GitHub review adapter and typed results to fetch the completed Copilot review body, inline review comments and PR-level comments authored by the recognized reviewer. Correlate the review to the pull request and captured head, require complete pagination, expose bounded text and optional file/line locations, and exclude dismissed, resolved or detectably outdated feedback. Normalize rate limits, malformed payloads and provider errors for the existing bounded fallback. Update GitHub port and fake-port tests only; leave fix launch and round activity to the next pieces.",
      "acceptanceChecks": [
        "The adapter returns review body, inline comments and reviewer-authored PR comments in one validated, bounded feedback result",
        "Feedback from another head, another reviewer, a dismissed review or a resolved/outdated thread is not actionable where GitHub exposes that state",
        "Incomplete pagination, malformed responses, API errors and 429 responses have deterministic typed outcomes without throwing from the worker",
        "Tests use mocked or fake GitHub responses for body, inline, PR-comment, empty, stale and provider-error cases"
      ],
      "dependsOn": []
    },
    {
      "id": "launch-review-remediation",
      "title": "Launch one review-scoped remediation through the fix pass",
      "scope": "Integrate normalized feedback into github-managed/pieces.ts and the existing fixMention/mention path. Skip the session with a safe activity when feedback is absent; otherwise post exactly one @copilot fix request for the same PR and branch, with every applicable finding fenced as data and explicit commit, push and no-separate-PR instructions. Bind the deterministic effect and session row to review round, provider reference and head, prevent duplicate launch on retry/resume, discard stale heads and continue the next-head mention-review loop. Do not add a parallel session launcher or change review requesting.",
      "acceptanceChecks": [
        "A completed review with actionable body, inline or PR-level feedback launches the existing @copilot fix pass on the same PR branch",
        "The remediation prompt requires addressing each applicable finding, committing and pushing to the current branch, and not opening another PR",
        "No actionable feedback records a clear skip and posts no remediation comment",
        "The same review cannot launch twice after retry, restart, uncertain-effect reconciliation or repeated polling",
        "Actionable feedback never lands after the PR head that review is bound to has changed"
      ],
      "dependsOn": [
        "collect-review-feedback"
      ]
    },
    {
      "id": "track-remediation-outcome",
      "title": "Expose and harden remediation session outcomes",
      "scope": "Use existing round, piece, effect and agent-task records to persist and report skipped, started, succeeded and failed remediation, adding only a narrowly scoped migration if current state is ambiguous. Reuse task observation for take-up, waiting, terminal result, cancellation/detach on stop, model and measured or unmeasured usage. Route timeout and session failure through existing review-phase failure handling; preserve fail-open behavior for review-data reads. Add focused orchestration, stop, usage and restart tests and no unrelated UI work.",
      "acceptanceChecks": [
        "Round and run activity distinguish skipped, started, succeeded and failed remediation without storing review prose or task transcripts",
        "Remediation failure or timeout leaves a blocked/error state handled by the existing review retry path",
        "Stopping prevents new effects and either tracks a terminal task or cleanly detaches without launching replacement work",
        "The remediation session's provider model and measured usage are aggregated; missing usage remains unmeasured",
        "Mocked tests cover findings, no findings, API failure, duplicate prevention, stop, failure, timeout and usage"
      ],
      "dependsOn": [
        "launch-review-remediation"
      ]
    },
    {
      "id": "document-remediation-loop",
      "title": "Update the GitHub-managed review contract for remediation",
      "scope": "Update only directly affected GitHub-managed architecture material: ADR 0012 and the issue ADR, runtime spec, capability matrix and relevant review sequence diagram. Describe complete review evidence, same-branch @copilot remediation, head-scoped idempotency, bounded read failure policy, session outcome/usage tracking and stop behavior. Reconcile wording that currently mentions only inline API findings; do not change unrelated run, merge or trust-boundary documentation.",
      "acceptanceChecks": [
        "Documentation distinguishes requesting the native review from launching the existing @copilot remediation session",
        "The documented sequence matches complete evidence collection, no-feedback skip and review-scoped idempotency",
        "The documented failure policy preserves bounded review reads, existing remediation failure handling and owner-controlled merge",
        "Diagrams and terminology use the glossary's words and show that no separate PR or phase is created",
        "npm run check, npm run build and coverage pass for the complete implementation"
      ],
      "dependsOn": [
        "track-remediation-outcome"
      ]
    }
  ]
}
```
