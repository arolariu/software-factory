---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: []
amended_by: ["0026"]
---

# GitHub-managed runs use one draft pull request, from plan to review

> **Implementation scope.** Rules 1–6, 8, 9, 12, 14, 16, 17, 20 and 21 describe the code. These differ:
>
> - Rule 7: the [validators](../architecture/run-engine.md#plan-and-review-documents)
>   expect `docs/plans/issue-<number>/plan.md` and `adr.md`.
> - Rule 10: see the [current reason codes](../../src/server/slices/runs/capabilities.ts).
> - Rule 11: the factory unassigns Copilot and assigns it again instead of refusing.
> - Rule 13: Reject only ends the run. It writes nothing to GitHub.
> - Rules 15, 18 and 19: there are no review topics, steering or answers from the portal. A waiting
>   task links to GitHub.
> - Rule 22: see the [current effect kinds](../../src/server/slices/runs/constants.ts).
> - Rule 23: after a restart the factory looks for evidence of each interrupted write, not for everything at once.

A GitHub-managed run lives on one draft pull request that GitHub's Copilot cloud agent opens. The factory assigns the issue to Copilot with instructions to write the plan only; Copilot commits the plan files first and stops, and the owner approves the plan in the portal or asks for changes. An `@copilot` comment then has Copilot implement on the same pull request. Review starts with an `@copilot` mention; only an explicit clean verdict triggers a native Copilot code review through GitHub's API. Findings from either mechanism use the existing `@copilot` fix pass and re-enter mention review, for up to 2 fix rounds. The factory polls, writes only through the effect ledger, and never merges without an explicit owner action.

## Context

- [ADR 0037](0037-two-execution-runtimes.md) requires GitHub-managed execution through GitHub APIs, with one run contract and explicit owner confirmation for merge.
- PRs #17 and #22 built an earlier design (retired ADR 0001) whose planner and reviewer were factory-created SDK cloud sessions. The SDK refuses them, so every run failed at its first step; ADR 0037 rule 4 keeps the SDK out of this runtime. PR #22's polling, effect ledger and text neutralization still fit.
- The [GitHub-managed phases](../../src/server/slices/runs/runtimes/github-managed/) use issue
  assignment for planning and mentions for later work. Assignment and visibility
  of a task do not guarantee a usable PR, approved workflows or a valid verdict.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

Run states, Needs you kinds and effect kinds are proposed in [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md); event kinds are proposed in [ADR 0020](0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md); reason codes are illustrative until the API spec fixes them.

### Shape of a run

1. A run's plan MUST be the first commit of a draft pull request that Copilot opens, holding the plan files: specs, ADRs and diagrams, as the repository needs. _[settled]_
2. The owner MUST approve the plan in the portal, or ask for changes, before implementation; after approval, implementation MUST continue on the same pull request through an `@copilot` comment. _[settled]_
3. A run MUST have exactly one pull request, and the plan files MUST stay in the repository and merge with the change. _[default]_
4. Review MUST start with an `@copilot` mention on the current pull-request head. Only an explicit `approve` verdict with zero findings MAY start native Copilot code review through GitHub's API. Findings from the mention or API review MUST use the existing `@copilot` fix pass and return the new head to mention review. Both sources share the limit of 2 fix rounds. _[default]_
5. An issue MUST have at most one active run, on any runtime (ADR 0018). _[default]_

### Start and observe

6. The factory MUST start by assigning the issue to Copilot with `base_branch`, `custom_instructions` and, if the owner picked one, `model`. The instructions tell Copilot to write and commit the plan files only, open the draft pull request and stop. _[proposed]_
7. The plan file SHOULD be `docs/plans/issue-<number>-<slug>.md`, unless the factory detects where the repository keeps design documents (`AGENTS.md`, `docs/adr/`, `docs/superpowers/` or similar); the plan prompt names the path. ADRs and diagrams go where the repository keeps them. _[proposed]_
8. The factory MUST observe by polling the agent tasks API and the pull request: every 30 s while a task is active, 60 s otherwise, one poll in flight per run, honouring rate-limit headers. _[proposed]_
9. The factory MUST NOT depend on inbound webhooks (ADR 0020). _[default]_
10. `probe` MUST check: the repository is on GitHub (`PLATFORM_UNSUPPORTED`); the owner's grant and the App's permissions (`GRANT_MISSING`, `PERMISSION_MISSING`); Copilot in `suggestedActors` (`COPILOT_AGENT_UNAVAILABLE`); no managed user account owns it (`MANAGED_USER_REPOSITORY`); it isn't a fork, so the pull request can't come from one (`REPOSITORY_IS_FORK`). It never answers busy: GitHub queues its own tasks. _[proposed]_
11. A start on an issue that someone else assigned to Copilot MUST be refused (`COPILOT_ALREADY_ASSIGNED`). _[proposed]_

### Plan

12. A change request MUST be posted as an `@copilot` comment. A run MAY have up to 3 plan revisions, each a new commit; approval MUST bind to the plan commit's SHA. _[proposed]_
13. Reject MUST close the draft pull request with a comment and unassign Copilot; the run ends `rejected`. _[proposed]_

### Implement and review

14. The factory MUST approve, as the owner within the run (ADR 0011 rule 7), workflow runs GitHub holds for approval on the pull request's head, unless the pull request changes `.github/workflows/**` or `copilot-setup-steps`; then it MUST raise a `workflow_approval` Needs you item and wait. It MUST NOT approve a deployment review, or approve when the head changed or the file list is incomplete. _[proposed]_
15. Review topics MUST go into the fix-pass comment, because the native review API takes none; Copilot code review stays generic and reads the repository's instructions from the head branch. _[proposed]_
16. The native fallback request MUST be idempotent by pull request and head SHA. `409` observes the pending review; `422`, unavailable API results and other terminal failures record a visible warning and skip only the fallback; `429` and `503` retry with provider-aware backoff capped by the 30-minute fallback deadline. A clean, timed-out or terminally skipped fallback resumes the existing checks and readiness path. `403 ACTOR_FLAGGED` MUST be terminally skipped with a warning under this fail-open policy. No API findings skip the fix pass. _[proposed]_
    - The completed review's evidence comprises its body, inline review comments and PR-level comments from the recognized reviewer. An approved review's body alone is informational; active inline or PR-level comments still enter remediation. Evidence is validated, bounded and completely paginated; dismissed reviews, resolved or detectably outdated threads and stale-head evidence are excluded where GitHub exposes that state. GitHub's request and completed review have different identifiers, so when they cannot be matched directly the factory uses a unique Copilot review for the captured PR and head, submitted at or after the request. This does not prove who requested it; ambiguous results stay unresolved.
    - Actionable evidence starts the existing ledger-backed `@copilot` fix pass, not another native review request or a separate session launcher. The comment fences each finding as untrusted data and asks Copilot to address it, commit and push on the current PR branch, and not open another PR. The effect and session are bound to the round, PR, review reference and head; retries, restarts and uncertain effects observe or reconcile the existing request rather than posting it twice. A changed head discards the old round and returns to mention review.
    - Read failures before findings are established retain the bounded fail-open warning policy; if previously established actionable feedback cannot be reread, the piece blocks for review retry instead of declaring it clean. Remediation failure or timeout also blocks for review retry. Round and run activity report skipped, started, succeeded or failed without review prose or task transcripts; the existing task observation records the provider model and measured usage, leaving absent usage unmeasured.
    - The head is checked again immediately before posting, but GitHub's comment API offers no atomic expected-head condition; a push between the check and the write remains a known race.
17. After the last round the run MUST be `ready_for_review`; the factory MUST NOT merge or approve the pull request automatically.
    - *Amended 2026-12-03 by [ADR 0026](0026-owner-initiated-in-portal-pull-request-merge.md) (accepted):* an explicit owner click on **Merge pull request** in the portal is authorized via the `merge_pull` effect (and `mark_ready` if still draft). _[proposed]_

### Talk, stop and recover

18. Steer MUST post the owner's message as an `@copilot` comment, neutralized as in PR #22 (every other `@` broken, `<!--` escaped), so only the factory's `@copilot ` prefix stays live. _[proposed]_
19. A task in `waiting_for_user` MUST raise a `question` Needs you item linking the task; the answer is posted as an `@copilot` comment. A spike decides how the question's text is read. _[proposed]_
20. Stop MUST end the factory's own actions at once (no comments, approvals or review requests). An active remediation is observed to a terminal task state or cleanly detached without replacement work; detachment does not claim that GitHub cancelled the task. The owner can stop it on GitHub. _[proposed]_
21. Usage MUST come from the agent tasks API, as in PR #22, and unmeasured usage MUST never show as zero. _[proposed]_
22. Every write MUST be an effect in the ledger: `assign_copilot`, `post_comment` (implement, revise, fix, steer, answer, retry, reject), `request_copilot_review`, `approve_workflow_run`, `mark_ready`, `merge_pull` (owner-initiated per [ADR 0026](0026-owner-initiated-in-portal-pull-request-merge.md)), `close_pull_request`, `unassign_copilot`, and `cancel_agent_task` if the spike finds an API. Every comment MUST carry a hidden marker with the run and effect ids. _[proposed]_
23. After a restart, `reconcile` MUST re-read assignees, agent tasks, the pull request's commits, marked comments and review requests before acting again. _[proposed]_

## Considered options

- **Start through the agent tasks API.** `POST` on `/agents/repos/{owner}/{repo}/tasks`. Not chosen: no link to the issue, a preview, and harder for the team to follow.
- **Plan and review in factory-created SDK sessions (ADR 0001).** Rejected: the SDK refuses them (PR #22), and ADR 0037 rule 4 requires GitHub APIs.
- **A temporary instructions file on the head branch, so the review sees the topics.** Rejected: it changes the repository's configuration and can merge by accident.
- **Separate plan and implementation pull requests.** Not chosen: one pull request per run keeps the plan next to the change.
- **Leaving every held workflow run to the owner.** Not chosen: the run would stall at each push. The owner keeps the call when an approved run would execute the pull request's own workflows.
- **The factory merges the pull request automatically.** Rejected: ADR 0026 permits merge only through an explicit owner click. Completing review may mark the pull request ready for review automatically, but no automatic merge exists.

## Consequences

- **Good:** the team sees the whole run on one pull request that GitHub links to the issue and the task. The SDK leaves the critical path, and PR #22's polling, ledger and neutralization carry over.
- **Cost:** the plan phase exists only if Copilot honours plan-only instructions (Spike 1). Polling costs a few hundred REST calls an hour per active run against the owner's rate limit (PR #22's estimate). Questions show as links until Spike 4 finds their text.
- **Risk:** an approved workflow run executes Copilot's unreviewed code with the workflows' secrets; the guard covers only workflow and setup-steps changes. Where approving reviews are required, someone other than the owner must approve, because Copilot's pull request is attributed to the owner. Stop may not halt a running task (Spike 3).
- **Provider assumptions:** verify plan-only behavior, task-to-PR discovery, model
  selection, workflow approvals, review availability and stop behavior against a
  disposable repository. A successful SDK trial is not evidence for this API path.

## Diagrams

- [S5 · GitHub-managed run](../architecture/diagrams/s5-github-managed-run.md) · [M2 · GitHub agent-task states](../architecture/diagrams/m2-github-agent-task-states.md)

## Amendments

- 2026-12-22, owner decision: plan v2 and verdict v2 are the only formats a run uses, on
  both runtimes. [Startup and hydration](../../src/server/slices/runs/legacy-upgrade.ts)
  convert earlier plans and verdicts without asking.
  - The approval, feedback, commits and dates do not change. Fields that v1 did not record
    get neutral values: `targetPaths` is `**`, verification repeats up to six acceptance
    checks, and the risk entry says that none were recorded. Missing criteria results stay empty.
    Copied text stays within its limit after another installation neutralizes it.
  - If a v1 plan would exceed the 40,000-character storage limit after conversion, here or once
    another installation neutralizes it, verification repeats only one check of each piece. If
    that is not enough, the goal repeats only the first 200 characters of the summary. Approved
    text is never cut.
  - An owned GitHub-managed run that waited only because its plan was v1 resumes. No other
    run changes state.
  - Exception: a v2 plan that lacks any field, for example because it was shortened to fit a
    large snapshot, can be viewed but never run, because approved values are missing. After a
    takeover its run stops at `PLAN_INCOMPATIBLE`. So does a plan whose approved text exceeds a
    limit once neutralized, but it keeps its `targetPaths`.
  - Exception: a plan or verdict that would still exceed that limit stays as it is. So does a
    stored plan that matches neither v1 nor v2.
  - Text marked `legacy_free_text_redacted` stays out of the published snapshot.
    Classic Git history needs no conversion: it has only ever held complete v2 plans
    and verdicts.

## References

- [Run engine](../architecture/run-engine.md) · [Runtime capability matrix](../architecture/runtime-capability-matrix.md) · [Glossary](../../GLOSSARY.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [issue runs](../architecture/README.md#plan-implement-review-and-merge)
- GitHub, checked 29 November 2026: [Copilot cloud agent through the API](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-via-the-api) · [Copilot code review REST API](https://docs.github.com/en/rest/pulls/copilot-code-review) · [Ask Copilot to make changes to any pull request](https://github.blog/changelog/2026-03-24-ask-copilot-to-make-changes-to-any-pull-request/)
